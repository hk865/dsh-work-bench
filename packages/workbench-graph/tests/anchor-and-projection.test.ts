import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorkbenchGraphService,
  captureWorkspaceAnchor,
  ensureWorkbenchSchema,
  evaluateAnchorFreshness,
  reconcileCaptureWindowAnchor,
  wrapDatabaseSync,
  type KnowledgeMemorySource,
  type KnowledgeProbeFn,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('M2 Phase 1: WorkspaceAnchor 分支锚点与 RoleContextProvider 只读投影', () => {
  let repo: string;
  let db: DatabaseSync;
  let codeAnalysis: CodeAnalysisService;
  let graph: WorkbenchGraphService;
  const extraDirs: string[] = [];

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-p1-anchor-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }),
      'utf8',
    );
    await writeFile(join(repo, 'src/core.ts'), 'export function ping(): number { return 1; }\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    codeAnalysis = new CodeAnalysisService();
    graph = new WorkbenchGraphService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
    });
  });

  afterEach(async () => {
    await graph.close();
    await codeAnalysis.close();
    db.close();
    await rm(repo, { recursive: true, force: true });
    while (extraDirs.length > 0) {
      await rm(extraDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('WorkspaceAnchor 严格遵循分支/OID 绑定、truncated/non-git 保守判定与扫描窗口一致性', async () => {
    // 1) 同分支同 OID 均干净 -> current；切分支即便 OID 相同 -> stale。
    const baseBranch = await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const aClean1 = await captureWorkspaceAnchor(repo, 'workspace');
    const aClean2 = await captureWorkspaceAnchor(repo, 'workspace');
    expect(aClean1.kind).toBe('git');
    expect(aClean1.branch).toBe(baseBranch);
    expect(aClean1.worktreeDirty).toBe(false);
    expect(evaluateAnchorFreshness(aClean1, aClean2)).toBe('current');

    await runGit(repo, ['checkout', '-b', 'feature/alt-branch']);
    const aBranchSwitched = await captureWorkspaceAnchor(repo, 'workspace');
    expect(aBranchSwitched.headOid).toBe(aClean1.headOid);
    expect(evaluateAnchorFreshness(aClean1, aBranchSwitched)).toBe('stale');

    // 2) clean <-> dirty 判定为 stale；workspace 均脏无全仓指纹时必须保守判为 unknown。
    await writeFile(join(repo, 'src/core.ts'), 'export function ping(): number { return 2; }\n', 'utf8');
    const aWsDirty1 = await captureWorkspaceAnchor(repo, 'workspace');
    expect(aWsDirty1.worktreeDirty).toBe(true);
    expect(evaluateAnchorFreshness(aBranchSwitched, aWsDirty1)).toBe('stale');
    expect(evaluateAnchorFreshness(aWsDirty1, aBranchSwitched)).toBe('stale');

    await writeFile(join(repo, 'src/core.ts'), 'export function ping(): number { return 3; }\n', 'utf8');
    const aWsDirty2 = await captureWorkspaceAnchor(repo, 'workspace');
    expect(evaluateAnchorFreshness(aWsDirty1, aWsDirty2)).toBe('unknown');

    // 3) 提交后 OID 变化 -> stale。
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'c2']);
    const aCommitted = await captureWorkspaceAnchor(repo, 'workspace');
    expect(evaluateAnchorFreshness(aBranchSwitched, aCommitted)).toBe('stale');

    // 4) knowledge 作用域均脏时复用目录指纹区分同/异内容。
    await graph.writeArchitecture(repo, { modules: ['core'], crossWorkspace: { dependsOn: [], contains: [] } });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core module',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    });
    const kDirty1 = await captureWorkspaceAnchor(repo, 'knowledge');
    const kDirty1Copy = await captureWorkspaceAnchor(repo, 'knowledge');
    expect(kDirty1.worktreeDirty).toBe(true);
    expect(evaluateAnchorFreshness(kDirty1, kDirty1Copy)).toBe('current');

    await writeFile(join(repo, '.workbench/notes-extra.txt'), 'not tracked note', 'utf8');
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core V2',
      responsibility: 'Core module updated',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    });
    const kDirty2 = await captureWorkspaceAnchor(repo, 'knowledge');
    expect(evaluateAnchorFreshness(kDirty1, kDirty2)).toBe('stale');

    // 5) compareArchitecture 将 anchors 写入快照 summary_json/payload_json，旧格式缺锚点安全返回 null。
    const cmp = await graph.compareArchitecture(repo, { freshnessMode: 'strict', persistSnapshot: true });
    expect(cmp.status).toBe('ready');
    expect(cmp.anchors?.workspace.branch).toBe('feature/alt-branch');
    expect(cmp.anchors?.knowledge.worktreeDirty).toBe(true);
    const latestAnchors = await graph.getLatestArchSnapshotAnchors(repo);
    expect(latestAnchors?.workspace.headOid).toBe(cmp.anchors?.workspace.headOid);

    const legacyRow = { id: 'arch_legacy', total: 0 };
    db.prepare(
      `INSERT INTO workbench_arch_snapshots (id, repo_key, commit_oid, kind, summary_json, payload_json, created_at)
       VALUES (?, ?, ?, 'formal_diff', ?, ?, ?)`,
    ).run('arch_legacy', latestAnchors ? (db.prepare('SELECT repo_key FROM workbench_arch_snapshots LIMIT 1').get() as { repo_key: string }).repo_key : 'rk', 'oid0', JSON.stringify(legacyRow), '{}', '9999-12-31T00:00:00.000Z');
    expect(await graph.getLatestArchSnapshotAnchors(repo)).toBeNull();

    // 6) Git truncated 输出必须保持 worktreeDirty=null -> unknown。
    const truncatedProbe: KnowledgeProbeFn = async () => ({
      kind: 'git',
      oid: 'oid-x',
      head: 'main',
      dirtyPaths: ['src/core.ts'],
      truncated: true,
    });
    const aTrunc = await captureWorkspaceAnchor(repo, 'workspace', { probeFn: truncatedProbe });
    expect(aTrunc.worktreeDirty).toBeNull();
    expect(evaluateAnchorFreshness(aTrunc, aTrunc)).toBe('unknown');

    // 7) 非 Git 目录仅 knowledge 使用目录指纹，workspace 必须保守返回 unknown。
    const nonGit = await mkdtemp(join(tmpdir(), 'dsh-wb-p1-nongit-'));
    extraDirs.push(nonGit);
    await mkdir(join(nonGit, '.workbench'), { recursive: true });
    await writeFile(join(nonGit, '.workbench/architecture.json'), '{"modules":[]}', 'utf8');
    await writeFile(join(nonGit, 'kernel.cpp'), 'int f(){return 1;}\n', 'utf8');

    const ngWs = await captureWorkspaceAnchor(nonGit, 'workspace');
    expect(ngWs.kind).toBe('unknown');
    expect(evaluateAnchorFreshness(ngWs, ngWs)).toBe('unknown');

    const ngKb1 = await captureWorkspaceAnchor(nonGit, 'knowledge');
    const ngKb2 = await captureWorkspaceAnchor(nonGit, 'knowledge');
    expect(ngKb1.kind).toBe('dir');
    expect(evaluateAnchorFreshness(ngKb1, ngKb2)).toBe('current');

    // 8) 扫描窗口前后发生工作树变化时，reconcileCaptureWindowAnchor 及 compareArchitecture 实盘窗口必须降级为 unknown。
    expect(reconcileCaptureWindowAnchor(aClean1, aBranchSwitched).kind).toBe('unknown');
    expect(reconcileCaptureWindowAnchor(aClean1, aClean2).kind).toBe('git');

    let switchProbeStep = 0;
    const racingProbe: KnowledgeProbeFn = async () => {
      switchProbeStep += 1;
      // 前半程（compareArchitecture 捕获 before）返回分支 A，后半程（捕获 after）变成另一个 commit OID。
      return switchProbeStep <= 2
        ? { kind: 'git', oid: 'oid-window-1', head: 'main', dirtyPaths: [], truncated: false }
        : { kind: 'git', oid: 'oid-window-2', head: 'main', dirtyPaths: [], truncated: false };
    };
    const racingDb = new DatabaseSync(':memory:');
    try {
      const rStore = wrapDatabaseSync(racingDb);
      ensureWorkbenchSchema(rStore);
      const rGraph = new WorkbenchGraphService({
        store: rStore,
        resolveCodeAnalysis: () => codeAnalysis,
        probeFn: racingProbe,
      });
      try {
        const racingCmp = await rGraph.compareArchitecture(repo, { freshnessMode: 'strict', persistSnapshot: false });
        expect(racingCmp.status).toBe('ready');
        expect(racingCmp.anchors?.workspace.kind).toBe('unknown');
      } finally {
        await rGraph.close();
      }
    } finally {
      racingDb.close();
    }
  });

  it('RoleContextProvider 物理隔离 Reviewer、校验外部源双白名单、支持 UTF-8 游标与异常摘要', async () => {
    await graph.writeArchitecture(repo, {
      modules: ['alpha', 'beta'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'alpha',
      name: 'Alpha 模块',
      responsibility: '核心业务模块 Alpha 的职责说明',
      paths: ['src'],
      interfaces: [],
      dependsOn: [{ to: 'beta', reason: 'depends' }],
    });
    await graph.writeModule(repo, {
      id: 'beta',
      name: 'Beta 模块',
      responsibility: '基础支撑模块 Beta 的职责说明',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    });
    const cjkNoteRes = await graph.recordNote(repo, {
      noteId: 'note-cjk',
      anchor: 'module:alpha',
      topic: '中文性能约束',
      conclusion: '算子内存必须严格对齐 128 字节边界以防止缓存行撕裂',
      body: '详细说明',
    });
    expect(cjkNoteRes.status).toBe('recorded');

    // 制造一条外部编辑标脏记录以测试 stale_knowledge。
    await writeFile(join(repo, '.workbench/modules/alpha.json'), JSON.stringify({
      id: 'alpha',
      name: 'Alpha 修改版',
      responsibility: '被外部改写',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    }), 'utf8');
    await graph.reconcile(repo, { trigger: 'manual' });

    const repoKey = (db.prepare('SELECT repo_key FROM workbench_knowledge_files LIMIT 1').get() as { repo_key: string }).repo_key;

    // 注册 3 个外部领域知识 / 记忆源：
    // (a) 允许 reviewer，但未显式声明 containsKnowledgeAssumptions: false -> 对 reviewer 必须屏蔽！
    // (b) 显式声明 containsKnowledgeAssumptions: false 且允许 reviewer -> 对 reviewer 放行，并测试多批游标；
    // (c) project_memory 源。
    let leakySourceCalledForReviewer = 0;
    const leakyOperatorSource: KnowledgeMemorySource = {
      id: 'op-leaky',
      slice: 'domain_knowledge',
      allowedRoles: ['reviewer', 'advisor'],
      query: async () => {
        leakySourceCalledForReviewer += 1;
        return {
          status: 'ready',
          sourceVersion: 'v1',
          items: [{ id: 'secret', title: 'Secret', summary: 'Should never reach reviewer' }],
        };
      },
    };
    graph.registerKnowledgeSource(leakyOperatorSource);

    const reviewerProvider = graph.createRoleContextProvider({
      role: 'reviewer',
      repoKey,
      workspaceRoot: repo,
      lineRef: 'main',
    });

    // Reviewer 访问内置 .workbench/ 切片 -> 固定受限空响应，不泄露总数或异常。
    for (const forbidden of ['architecture_summary', 'stale_knowledge', 'notes_digest'] as const) {
      const res = await reviewerProvider.project({ slice: forbidden, maxBytes: 4096 });
      expect(res).toEqual({
        slice: forbidden,
        availability: 'restricted',
        text: '',
        byteLength: 0,
        sourceVersion: 'restricted',
        truncated: false,
      });
    }

    // 仅有 leaky 源时，reviewer 访问 domain_knowledge 仍被物理拦截且不调用 query。
    const revDomainDenied = await reviewerProvider.project({ slice: 'domain_knowledge', maxBytes: 4096 });
    expect(revDomainDenied.availability).toBe('restricted');
    expect(revDomainDenied.text).toBe('');
    expect(leakySourceCalledForReviewer).toBe(0);

    // 注册安全可审阅领域规范源（支持多批 nextCursor），并模拟 sourceVersion 变化。
    let safeSourceVer = 'op-spec-v1';
    const safeSpecSource: KnowledgeMemorySource = {
      id: 'op-safe',
      slice: 'domain_knowledge',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['reviewer', 'advisor', 'worker'],
      query: async req => {
        if (!req.cursor) {
          return {
            status: 'ready',
            sourceVersion: safeSourceVer,
            items: [{ id: 'atol', title: '精度红线', summary: 'FP16 算子误差界 atol <= 1e-3' }],
            nextCursor: 'batch-2',
          };
        }
        if (req.cursor === 'batch-2') {
          return {
            status: 'ready',
            sourceVersion: safeSourceVer,
            items: [{ id: 'roofline', title: '性能红线', summary: '算子延时不得高于基线 5%', anomaly: true }],
          };
        }
        return { status: 'empty', sourceVersion: safeSourceVer, items: [] };
      },
    };
    graph.registerKnowledgeSource(safeSpecSource);

    const revSafeP1 = await reviewerProvider.project({ slice: 'domain_knowledge', maxBytes: 55 });
    expect(revSafeP1.availability).toBe('ready');
    expect(revSafeP1.byteLength).toBeLessThanOrEqual(55);
    expect(revSafeP1.truncated).toBe(true);
    expect(revSafeP1.nextCursor).toBeTruthy();

    const revSafeP2 = await reviewerProvider.project({
      slice: 'domain_knowledge',
      maxBytes: 512,
      cursor: revSafeP1.nextCursor,
    });
    expect(revSafeP2.availability).toBe('ready');
    expect(revSafeP2.text + revSafeP1.text).toContain('atol');
    expect(revSafeP2.text).toContain('性能红线');
    expect(revSafeP2.truncated).toBe(false);

    // maxBytes 过小（在仅剩 3 字节中文字符前传 maxBytes=2）绝不能发死循环 cursor。
    const preCjk = await reviewerProvider.project({ slice: 'domain_knowledge', maxBytes: 9 });
    expect(preCjk.availability).toBe('ready');
    expect(preCjk.text).toBe('- [atol] ');
    expect(preCjk.nextCursor).toBeTruthy();
    const tooSmall = await reviewerProvider.project({
      slice: 'domain_knowledge',
      maxBytes: 2,
      cursor: preCjk.nextCursor,
    });
    expect(tooSmall.availability).toBe('unavailable');
    expect(tooSmall.nextCursor).toBeUndefined();

    // 更换 query 或 sourceVersion 变更后复用旧游标必须返回 stale。
    const queryMismatch = await reviewerProvider.project({
      slice: 'domain_knowledge',
      maxBytes: 512,
      query: 'different',
      cursor: revSafeP1.nextCursor,
    });
    expect(queryMismatch.availability).toBe('stale');

    safeSourceVer = 'op-spec-v2';
    const verMismatch = await reviewerProvider.project({
      slice: 'domain_knowledge',
      maxBytes: 512,
      cursor: revSafeP1.nextCursor,
    });
    expect(verMismatch.availability).toBe('stale');

    // Advisor 访问 architecture_summary 与 notes_digest：折叠裁剪时必须在首屏保留异常摘要。
    const advisorProvider = graph.createRoleContextProvider({
      role: 'advisor',
      repoKey,
      workspaceRoot: repo,
      lineRef: 'main',
    });

    const archTiny = await advisorProvider.project({ slice: 'architecture_summary', maxBytes: 60 });
    expect(archTiny.availability).toBe('ready');
    expect(archTiny.truncated).toBe(true);
    expect(archTiny.byteLength).toBeLessThanOrEqual(60);
    expect(archTiny.text).not.toContain('\uFFFD');

    const staleSlice = await advisorProvider.project({ slice: 'stale_knowledge', maxBytes: 4096 });
    expect(staleSlice.availability).toBe('ready');
    expect(staleSlice.text).toContain('.workbench/modules/alpha.json');

    // 新增一条靠后的笔记并保留 frontmatter 追加外部编辑使其标脏，验证 notes_digest 在首屏裁剪后仍输出 hiddenAnomalySummary。
    const extraNote = await graph.recordNote(repo, {
      noteId: 'zzz-stale-note',
      anchor: 'module:beta',
      topic: '并发队列踩坑',
      conclusion: '多线程共享句柄必须走单飞锁',
      body: '详细并发说明',
    });
    expect(extraNote.status).toBe('recorded');
    const prevExtra = await readFile(join(repo, extraNote.path!), 'utf8');
    await writeFile(join(repo, extraNote.path!), `${prevExtra}\n外部手动补充一行\n`, 'utf8');
    await graph.reconcile(repo, { trigger: 'manual' });

    const notesP1 = await advisorProvider.project({ slice: 'notes_digest', maxBytes: 45 });
    expect(notesP1.availability).toBe('ready');
    expect(notesP1.truncated).toBe(true);
    expect(notesP1.hiddenAnomalySummary).toContain('异常或待核验');
    expect(notesP1.text).not.toContain('\uFFFD');
    const notesP2 = await advisorProvider.project({
      slice: 'notes_digest',
      maxBytes: 512,
      cursor: notesP1.nextCursor,
    });
    expect(notesP2.availability).toBe('ready');
    const combinedNotes = `${notesP1.text}${notesP2.text}`;
    expect(combinedNotes).toContain('算子内存必须严格对齐 128 字节边界以防止缓存行撕裂');

    // project_memory 未注册任何 provider 时返回 unavailable，不伪装成 empty。
    const unregMem = await advisorProvider.project({ slice: 'project_memory', maxBytes: 1024 });
    expect(unregMem.availability).toBe('unavailable');
  });
});
