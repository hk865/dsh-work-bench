import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorkbenchGraphService,
  ensureWorkbenchSchema,
  wrapDatabaseSync,
} from '../src/index.js';
import { repoKeyFor } from '../src/note-helpers.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('Worktree 叠加层、零 Token 碰撞雷达与共享契约切片', () => {
  let repo: string;
  let wtA: string;
  let wtB: string;
  let db: DatabaseSync;
  let codeAnalysis: CodeAnalysisService;
  let graph: WorkbenchGraphService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-overlay-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src/auth'), { recursive: true });
    await mkdir(join(repo, 'src/billing'), { recursive: true });
    await mkdir(join(repo, 'src/consumer'), { recursive: true });

    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        include: ['src/**/*.ts'],
      }),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/auth/session.ts'),
      'export interface SessionToken { id: string }\nexport function issueToken(userId: string): SessionToken {\n  return { id: userId };\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/billing/invoice.ts'),
      'export function calcInvoiceTotal(amount: number): number {\n  return amount;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/consumer/app.ts'),
      "import { issueToken } from '../auth/session.js';\nexport function runApp(): string {\n  return issueToken('u1').id;\n}\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init base workspace']);

    db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    codeAnalysis = new CodeAnalysisService();
    graph = new WorkbenchGraphService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
    });

    await graph.writeArchitecture(repo, {
      modules: ['auth', 'billing', 'consumer'],
      crossWorkspace: {
        dependsOn: [{ from: 'consumer', to: 'auth', reason: '消费端校验登录令牌' }],
        contains: [],
      },
    });
    await graph.writeModule(repo, {
      id: 'auth',
      name: 'Auth Module',
      responsibility: '认证与令牌签发',
      paths: ['src/auth'],
      interfaces: [{ id: 'token-api', description: '令牌签发接口', paths: ['src/auth/session.ts'] }],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'billing',
      name: 'Billing Module',
      responsibility: '计费与账单计算',
      paths: ['src/billing'],
      interfaces: [{ id: 'invoice-api', description: '账单计算接口', paths: ['src/billing/invoice.ts'] }],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'consumer',
      name: 'Consumer Module',
      responsibility: '应用入口消费端',
      paths: ['src/consumer'],
      interfaces: [],
      dependsOn: [{ to: 'auth', reason: '消费端调用令牌接口' }],
    });

    wtA = `${repo}-wt-a`;
    wtB = `${repo}-wt-b`;
    await runGit(repo, ['worktree', 'add', '-b', 'wb/epic1-nodeA', wtA]);
    await runGit(repo, ['worktree', 'add', '-b', 'wb/epic1-nodeB', wtB]);
  });

  afterEach(async () => {
    await graph.close();
    await codeAnalysis.close();
    db.close();
    await rm(wtA, { recursive: true, force: true });
    await rm(wtB, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('1 Base + N Worktree Overlays 严格复用 workbench_knowledge_files 且不建新表、不写磁盘 .workbench/', async () => {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'workbench_%'
         AND name NOT LIKE 'workbench_notes_fts_%'
         ORDER BY name ASC`,
      )
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual([
      'workbench_arch_snapshots',
      'workbench_code_files',
      'workbench_epics',
      'workbench_gate_runs',
      'workbench_knowledge_files',
      'workbench_notes_fts',
    ]);

    const overlayA = await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeA',
      worktreePath: wtA,
      epicId: 'epic-1',
      nodeId: 'nodeA',
      moduleId: 'auth',
      claimPaths: ['src/auth/session.ts'],
      changedPaths: ['src/auth/session.ts'],
    });
    const overlayB = await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeB',
      worktreePath: wtB,
      epicId: 'epic-1',
      nodeId: 'nodeB',
      moduleId: 'billing',
      claimPaths: ['src/billing/invoice.ts'],
      changedPaths: ['src/billing/invoice.ts'],
    });

    expect(overlayA.lineRef).toBe('wb/epic1-nodeA');
    expect(overlayA.touchedSymbols.some(s => s.symbolName === 'issueToken' && s.isExported && (s.callersCount ?? 0) >= 1)).toBe(true);
    expect(overlayB.lineRef).toBe('wb/epic1-nodeB');

    // 验证 SQLite 行键与 kind 严格符合 (repoKey, lineRef, '.workbench/overlay/state.json') + kind='overlay'
    const repoKey = repoKeyFor(await realpath(repo));
    const dbRows = db
      .prepare(
        `SELECT line_ref, path, kind, meta_json
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND kind = 'overlay'
         ORDER BY line_ref ASC`,
      )
      .all(repoKey) as Array<{ line_ref: string; path: string; kind: string; meta_json: string }>;
    expect(dbRows).toHaveLength(2);
    expect(dbRows.map(r => [r.line_ref, r.path, r.kind])).toEqual([
      ['wb/epic1-nodeA', '.workbench/overlay/state.json', 'overlay'],
      ['wb/epic1-nodeB', '.workbench/overlay/state.json', 'overlay'],
    ]);
    expect(JSON.parse(dbRows[0]!.meta_json)).toMatchObject({
      lineRef: 'wb/epic1-nodeA',
      epicId: 'epic-1',
      nodeId: 'nodeA',
    });

    // 严禁向主工作区或 worktree 磁盘 .workbench/ 写入任何 overlay 临时文件。
    expect(existsSync(join(repo, '.workbench', 'overlay'))).toBe(false);
    expect(existsSync(join(wtA, '.workbench', 'overlay'))).toBe(false);
    expect(existsSync(join(wtB, '.workbench', 'overlay'))).toBe(false);

    expect(graph.listWorktreeOverlays(repo, { epicId: 'epic-1' })).toHaveLength(2);
    expect(graph.listWorktreeOverlays(repo, { epicId: 'other-epic' })).toHaveLength(0);

    const lintReport = await graph.lintKnowledge(repo);
    expect(lintReport.severity).toBe('clean');
  });

  it('两个并发 Worktree 修改同一导出符号 100% 检出 exported_symbol_conflict，并识别 boundary_file_conflict 与 undeclared_cross_module_edge', async () => {
    // Worktree A 与 Worktree B 并发修改同一导出符号 issueToken（所在文件 src/auth/session.ts）。
    await writeFile(
      join(wtA, 'src/auth/session.ts'),
      'export interface SessionToken { id: string; scope: string }\nexport function issueToken(userId: string): SessionToken {\n  return { id: userId, scope: "read" };\n}\n',
      'utf8',
    );
    await writeFile(
      join(wtB, 'src/auth/session.ts'),
      'export interface SessionToken { id: string; ttl: number }\nexport function issueToken(userId: string): SessionToken {\n  return { id: userId, ttl: 60 };\n}\n',
      'utf8',
    );
    // 同时让 Worktree B 在 billing 模块中引入一条未在 .workbench/ 声明的跨模块导入 billing -> auth。
    await writeFile(
      join(wtB, 'src/billing/invoice.ts'),
      "import { issueToken } from '../auth/session.js';\nexport function calcInvoiceTotal(amount: number): number {\n  void issueToken('billing');\n  return amount;\n}\n",
      'utf8',
    );

    await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeA',
      worktreePath: wtA,
      epicId: 'epic-1',
      nodeId: 'nodeA',
      moduleId: 'auth',
      claimPaths: ['src/auth/session.ts'],
      changedPaths: ['src/auth/session.ts'],
    });
    await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeB',
      worktreePath: wtB,
      epicId: 'epic-1',
      nodeId: 'nodeB',
      moduleId: 'billing',
      claimPaths: ['src/billing/invoice.ts'],
      changedPaths: ['src/auth/session.ts', 'src/billing/invoice.ts'],
    });

    const report = graph.detectOverlayCollisions(repo, { epicId: 'epic-1' });
    expect(report.overlays).toHaveLength(2);

    const symbolConflict = report.collisions.find(
      c => c.kind === 'exported_symbol_conflict' && c.symbolName === 'issueToken',
    );
    expect(symbolConflict).toBeDefined();
    expect(symbolConflict?.target).toBe('src/auth/session.ts');
    expect(symbolConflict?.lineRefs).toEqual(['wb/epic1-nodeA', 'wb/epic1-nodeB']);
    expect(symbolConflict?.nodeIds).toEqual(['nodeA', 'nodeB']);

    const boundaryConflict = report.collisions.find(
      c => c.kind === 'boundary_file_conflict' && c.target === 'src/auth/session.ts',
    );
    expect(boundaryConflict).toBeDefined();

    const undeclaredEdge = report.collisions.find(
      c => c.kind === 'undeclared_cross_module_edge' && c.target === 'billing -> auth',
    );
    expect(undeclaredEdge).toBeDefined();
    expect(undeclaredEdge?.lineRefs).toEqual(['wb/epic1-nodeB']);
    expect(undeclaredEdge?.nodeIds).toEqual(['nodeB']);

    // 已在 .workbench/ 声明的跨模块边 consumer -> auth 不应被误报为未声明跨模块边。
    await writeFile(
      join(wtA, 'src/consumer/app.ts'),
      "import { issueToken } from '../auth/session.js';\nexport function runApp(): string {\n  return issueToken('declared').id;\n}\n",
      'utf8',
    );
    await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeA',
      worktreePath: wtA,
      epicId: 'epic-1',
      nodeId: 'nodeA',
      moduleId: 'consumer',
      claimPaths: ['src/consumer/app.ts'],
      changedPaths: ['src/consumer/app.ts'],
    });
    const declaredCheck = graph.detectOverlayCollisions(repo, { epicId: 'epic-1' });
    expect(declaredCheck.collisions.some(c => c.target === 'consumer -> auth')).toBe(false);

    // 单个 Worktree 越界修改另一模块的接口边界文件时，应单边检出 boundary_file_conflict。
    await graph.clearWorktreeOverlay(repo, 'wb/epic1-nodeA');
    const singleSideCheck = graph.detectOverlayCollisions(repo, { epicId: 'epic-1' });
    expect(
      singleSideCheck.collisions.some(
        c => c.kind === 'boundary_file_conflict' && c.target === 'src/auth/session.ts' && c.lineRefs.includes('wb/epic1-nodeB'),
      ),
    ).toBe(true);
  });

  it('clearWorktreeOverlay 与 reconcile(trigger=line_merged) 自动清理 wb/ 叠加层且保留共享契约与主线知识', async () => {
    await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeA',
      worktreePath: wtA,
      epicId: 'epic-1',
      nodeId: 'nodeA',
      changedPaths: ['src/auth/session.ts'],
    });
    await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeB',
      worktreePath: wtB,
      epicId: 'epic-1',
      nodeId: 'nodeB',
      changedPaths: ['src/billing/invoice.ts'],
    });
    const contract = graph.publishSharedContractNote({
      workspaceRoot: repo,
      contractId: 'token-v2',
      moduleId: 'auth',
      epicId: 'epic-1',
      summary: 'issueToken 返回值增加 scope 字段',
      paths: ['src/auth/session.ts'],
      authorRole: 'advisor',
    });
    expect(contract.version).toBe(1);

    // 显式清理 nodeA 叠加层，仅清除 1 条且不影响 nodeB。
    const clearedA = graph.clearWorktreeOverlay(repo, 'wb/epic1-nodeA');
    expect(clearedA).toEqual({ cleared: 1 });
    expect(graph.listWorktreeOverlays(repo).map(o => o.lineRef)).toEqual(['wb/epic1-nodeB']);

    // 主线对账（manual）不应误删 shared_contract 行。
    const manualReconcile = await graph.reconcile(repo, { trigger: 'manual' });
    expect(manualReconcile.removed).toBe(0);
    expect(graph.listSharedContractNotes(repo)).toHaveLength(1);

    // 合入 wb/epic1-nodeB（trigger='line_merged'）时自动清理对应叠加层行。
    await graph.reconcile(repo, { lineRef: 'wb/epic1-nodeB', trigger: 'line_merged' });
    expect(graph.listWorktreeOverlays(repo)).toHaveLength(0);
    expect(graph.listSharedContractNotes(repo)).toHaveLength(1);
    expect(existsSync(join(repo, '.workbench', 'overlay'))).toBe(false);
  });

  it('shared_contracts 上下文切片对 Worker/Advisor 正常输出格式化契约，对 Reviewer 严格返回 restricted 零泄露', async () => {
    const v1 = graph.publishSharedContractNote({
      workspaceRoot: repo,
      contractId: 'auth-contract',
      moduleId: 'auth',
      epicId: 'epic-1',
      summary: 'issueToken 必须兼容旧版字符串入参',
      paths: ['src/auth/session.ts'],
      authorRole: 'advisor',
    });
    const v2 = graph.publishSharedContractNote({
      workspaceRoot: repo,
      contractId: 'auth-contract',
      moduleId: 'auth',
      epicId: 'epic-1',
      summary: 'issueToken 新增过期时间 ttl 可选参数',
      paths: ['src/auth/session.ts'],
      authorRole: 'advisor',
    });
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);

    const repoKey = repoKeyFor(await realpath(repo));

    // Worker（即便身处 wb/epic1-nodeB 分支线）与 Advisor 均可读取最新共享契约。
    const workerProvider = graph.createRoleContextProvider({
      role: 'worker',
      repoKey,
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeB',
      allowedSlices: ['shared_contracts'],
    });
    const workerSlice = await workerProvider.project({ slice: 'shared_contracts', maxBytes: 4096 });
    expect(workerSlice.availability).toBe('ready');
    expect(workerSlice.text).toContain('[auth-contract]');
    expect(workerSlice.text).toContain('auth v2');
    expect(workerSlice.text).toContain('ttl 可选参数');
    expect(workerSlice.text).toContain('src/auth/session.ts');

    const advisorProvider = graph.createRoleContextProvider({
      role: 'advisor',
      repoKey,
      workspaceRoot: repo,
    });
    const advisorSlice = await advisorProvider.project({ slice: 'shared_contracts', maxBytes: 4096, query: 'ttl' });
    expect(advisorSlice.availability).toBe('ready');
    expect(advisorSlice.text).toContain('auth-contract');

    // Reviewer 即使显式传入 allowedSlices: ['shared_contracts'] 也必须被 REVIEWER_FORBIDDEN_SLICES 强制拦截。
    const reviewerProvider = graph.createRoleContextProvider({
      role: 'reviewer',
      repoKey,
      workspaceRoot: repo,
      lineRef: 'main',
      allowedSlices: ['shared_contracts', 'domain_knowledge'],
    });
    const reviewerSlice = await reviewerProvider.project({ slice: 'shared_contracts', maxBytes: 4096 });
    expect(reviewerSlice).toEqual({
      slice: 'shared_contracts',
      availability: 'restricted',
      text: '',
      byteLength: 0,
      sourceVersion: 'restricted',
      truncated: false,
    });

    // 验证小字节预算下的 UTF-8 游标翻页完整性。
    const paged1 = await workerProvider.project({ slice: 'shared_contracts', maxBytes: 48 });
    expect(paged1.availability).toBe('ready');
    expect(paged1.truncated).toBe(true);
    expect(paged1.nextCursor).toBeTruthy();
    const paged2 = await workerProvider.project({
      slice: 'shared_contracts',
      maxBytes: 4096,
      cursor: paged1.nextCursor,
    });
    expect(paged2.availability).toBe('ready');
    expect(paged1.text + paged2.text).toContain('ttl 可选参数');
  });

  it('即使节点声明了 claimPaths，未显式传 changedPaths 时仍自动探测越界 Git 改动并复用 M1 Base 图与符号缓存', async () => {
    // Worktree B 仅在调度层认领 src/billing/invoice.ts，但实际施工越界改了 src/auth/session.ts 且未传 changedPaths。
    await writeFile(
      join(wtA, 'src/auth/session.ts'),
      'export interface SessionToken { id: string; tag: string }\nexport function issueToken(userId: string): SessionToken {\n  return { id: userId, tag: "a" };\n}\n',
      'utf8',
    );
    await writeFile(
      join(wtB, 'src/auth/session.ts'),
      'export interface SessionToken { id: string; tag: number }\nexport function issueToken(userId: string): SessionToken {\n  return { id: userId, tag: 2 };\n}\n',
      'utf8',
    );

    const ovA = await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeA',
      worktreePath: wtA,
      epicId: 'epic-1',
      nodeId: 'nodeA',
      moduleId: 'auth',
      claimPaths: ['src/auth/session.ts'],
    });
    const ovB = await graph.projectWorktreeOverlay({
      workspaceRoot: repo,
      lineRef: 'wb/epic1-nodeB',
      worktreePath: wtB,
      epicId: 'epic-1',
      nodeId: 'nodeB',
      moduleId: 'billing',
      claimPaths: ['src/billing/invoice.ts'],
    });

    expect(ovA.changedPaths).toContain('src/auth/session.ts');
    // 关键防漏报断言：虽只声明了 src/billing/invoice.ts，仍必须自动扫到越界修改的 src/auth/session.ts。
    expect(ovB.changedPaths).toContain('src/auth/session.ts');
    expect(ovB.touchedSymbols.some(s => s.symbolName === 'issueToken')).toBe(true);

    // 验证第二次投影主仓 Base 文件图与共享符号事实缓存命中。
    expect(codeAnalysis.getFileGraphCacheStats().hits).toBeGreaterThanOrEqual(1);
    expect(codeAnalysis.getExternalSymbolCacheStats().hits).toBeGreaterThanOrEqual(1);

    const report = graph.detectOverlayCollisions(repo, { epicId: 'epic-1' });
    expect(
      report.collisions.some(c => c.kind === 'exported_symbol_conflict' && c.symbolName === 'issueToken'),
    ).toBe(true);
    expect(
      report.collisions.some(c => c.kind === 'boundary_file_conflict' && c.target === 'src/auth/session.ts'),
    ).toBe(true);
  });
});
