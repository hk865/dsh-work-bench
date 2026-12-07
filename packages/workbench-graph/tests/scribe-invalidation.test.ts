import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_SCRIBE_BATCH_BYTES,
  WorkbenchGraphService,
  ensureWorkbenchSchema,
  wrapDatabaseSync,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('符号指纹漂移降级、1-hop Suspect 账本与 <= 16 KiB Scribe 批整理', () => {
  let repo: string;
  let db: DatabaseSync;
  let codeAnalysis: CodeAnalysisService;
  let graph: WorkbenchGraphService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-scribe-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src/core'), { recursive: true });
    await mkdir(join(repo, 'src/service'), { recursive: true });
    await mkdir(join(repo, 'src/ui'), { recursive: true });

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
      join(repo, 'src/core/auth.ts'),
      [
        'export interface AuthResult { ok: boolean; userId: string }',
        'export function authenticate(token: string): AuthResult {',
        '  return { ok: token.length > 0, userId: token };',
        '}',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/session.ts'),
      [
        "import { authenticate } from '../core/auth.js';",
        'export function createSession(token: string): string {',
        '  return authenticate(token).userId;',
        '}',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/ui/page.ts'),
      [
        "import { createSession } from '../service/session.js';",
        'export function renderLogin(token: string): string {',
        '  return createSession(token);',
        '}',
      ].join('\n'),
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init three-layer ts workspace']);

    db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    codeAnalysis = new CodeAnalysisService();
    graph = new WorkbenchGraphService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
    });

    await graph.writeArchitecture(repo, {
      modules: ['core', 'service', 'ui'],
      crossWorkspace: {
        dependsOn: [
          { from: 'service', to: 'core', reason: '服务层调用认证模块' },
          { from: 'ui', to: 'service', reason: '页面层调用会话服务' },
        ],
        contains: [],
      },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: '底层认证',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'service',
      name: 'Service',
      responsibility: '会话编排',
      paths: ['src/service'],
      interfaces: [],
      dependsOn: [{ to: 'core', reason: '调用认证函数' }],
    });
    await graph.writeModule(repo, {
      id: 'ui',
      name: 'UI',
      responsibility: '界面渲染',
      paths: ['src/ui'],
      interfaces: [],
      dependsOn: [{ to: 'service', reason: '创建会话' }],
    });
  });

  afterEach(async () => {
    await graph.close();
    db.close();
    await rm(repo, { recursive: true, force: true });
  });

  it('纯实现体/注释修改降级为 impl_only_changed 免疫强标脏，破坏性导出签名变更触发 0-hop + 1-hop Suspect', async () => {
    await graph.recordNote(repo, {
      noteId: 'note-auth-contract',
      kind: 'decision',
      anchor: 'file:src/core/auth.ts',
      topic: '认证函数返回契约',
      conclusion: 'authenticate 统一返回 AuthResult。',
      basisPaths: ['src/core/auth.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '核心不变量：不要抛出未捕获异常。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-session-hop1',
      kind: 'understanding',
      anchor: 'file:src/service/session.ts',
      topic: '1-hop 会话依赖心智模型',
      conclusion: 'createSession 直接透传 auth.ts 的 userId。',
      basisPaths: ['src/service/session.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '仅依赖 0-hop authenticate 输出结构。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-ui-hop2',
      kind: 'understanding',
      anchor: 'file:src/ui/page.ts',
      topic: '2-hop 页面不应被误扩散',
      conclusion: 'renderLogin 仅调用 createSession。',
      basisPaths: ['src/ui/page.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '与 auth.ts 相隔两跳，不应进入 1-hop 账本。',
    });

    // 1) 仅改动 src/core/auth.ts 注释与函数体实现（签名未变）：不标脏、lintKnowledge 保持 clean、不唤醒 Scribe。
    await writeFile(
      join(repo, 'src/core/auth.ts'),
      [
        '/** 补充注释不应引起文档失效 */',
        'export interface AuthResult { ok: boolean; userId: string }',
        'export function authenticate(token: string): AuthResult {',
        '  const trimmed = token.trim();',
        '  return { ok: trimmed.length > 0, userId: trimmed };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const recImpl = await graph.reconcile(repo, { trigger: 'manual' });
    expect(recImpl.stalePaths).toEqual([]);

    const lintImpl = await graph.lintKnowledge(repo);
    expect(lintImpl.severity).toBe('clean');
    expect(lintImpl.p1Drift.changedBasisNotes).toEqual([]);
    expect(lintImpl.p1Drift.implOnlyBasisNotes?.map(n => n.noteId)).toEqual(['note-auth-contract']);

    const implBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed' });
    expect(implBatch.shouldWakeScribe).toBe(false);

    // 2) 修改 authenticate 导出签名（破坏性变更）：0-hop note-auth-contract 与 1-hop note-session-hop1 命中，2-hop note-ui-hop2 不误报。
    await writeFile(
      join(repo, 'src/core/auth.ts'),
      [
        'export interface AuthResult { ok: boolean; userId: string }',
        'export function authenticate(token: string, strictMode: boolean): AuthResult {',
        '  return { ok: strictMode ? token.length > 3 : token.length > 0, userId: token };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const recBreaking = await graph.reconcile(repo, { trigger: 'manual' });
    expect(recBreaking.stalePaths).toContain('.workbench/notes/files/note-auth-contract.md');

    const ledger = await graph.detectSuspectNotes(repo);
    expect(ledger.symbolSignatureDeltas).toEqual([
      expect.objectContaining({ filePath: 'src/core/auth.ts', modified: ['authenticate'] }),
    ]);
    expect(ledger.suspectNotes.find(s => s.noteId === 'note-auth-contract')).toMatchObject({
      hopDistance: 0,
      reason: 'direct_signature_change',
    });
    expect(ledger.suspectNotes.find(s => s.noteId === 'note-session-hop1')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/auth.ts',
    });
    expect(ledger.suspectNotes.some(s => s.noteId === 'note-ui-hop2')).toBe(false);

    const breakingBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p1' });
    expect(breakingBatch.shouldWakeScribe).toBe(true);
    expect(breakingBatch.totalBytes).toBeLessThanOrEqual(MAX_SCRIBE_BATCH_BYTES);
    expect(breakingBatch.promptText).toContain('note-auth-contract');
    expect(breakingBatch.promptText).toContain('note-session-hop1');
  });

  it('大量 Suspect 与 observed 草稿积压时严格控制在 <= 16 KiB 预算且维持 6 张 SQLite 表约束', async () => {
    for (let i = 0; i < 120; i += 1) {
      await graph.recordNote(repo, {
        noteId: `worker-observed-${String(i).padStart(3, '0')}`,
        kind: 'understanding',
        anchor: 'module:service',
        topic: `一线观察草稿 ${i} — 长标题用于检验字节预算裁剪能力`,
        conclusion: `这是第 ${i} 条在一线施工热上下文顺手写下的 observed 结论，包含若干跨模块行为与边界说明，用于验证批处理截断预算上限。`,
        actorRole: 'worker',
        body: '上下文草稿正文。',
      });
    }

    const batch = await graph.buildScribeInvalidationBatch(repo, {
      trigger: 'backlog_threshold',
      observedThreshold: 16,
    });
    expect(batch.shouldWakeScribe).toBe(true);
    expect(batch.truncated).toBe(true);
    expect(Buffer.byteLength(batch.promptText, 'utf8')).toBeLessThanOrEqual(MAX_SCRIBE_BATCH_BYTES);
    expect(batch.totalBytes).toBe(Buffer.byteLength(batch.promptText, 'utf8'));

    // 验证全过程严格复用既有 6 张逻辑表，绝不新增第 7 张表。
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual([
      'workbench_arch_snapshots',
      'workbench_code_files',
      'workbench_epics',
      'workbench_gate_runs',
      'workbench_knowledge_files',
      'workbench_notes_fts',
    ]);
  });

  it('超过 12 个导出的 barrel 文件压缩存储 surf1 指纹，且清空全部导出时仍触发 0-hop 与 1-hop 扩散', async () => {
    // 1) Barrel (> 12 exports) 压缩为 '*': 'surf1:...'，纯实现修改免疫，破坏性修改检出。
    const exportLines = Array.from({ length: 15 }, (_, idx) =>
      `export function fn${idx}(v: number): number { return v + ${idx}; }`,
    );
    await writeFile(join(repo, 'src/core/barrel.ts'), `${exportLines.join('\n')}\n`, 'utf8');
    await graph.reconcile(repo, { trigger: 'manual' });
    const recBarrel = await graph.recordNote(repo, {
      noteId: 'note-barrel-contract',
      kind: 'decision',
      anchor: 'file:src/core/barrel.ts',
      topic: 'barrel 导出面稳定',
      conclusion: 'barrel.ts 对外暴露 15 个纯计算函数。',
      basisPaths: ['src/core/barrel.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 >12 导出文件采用紧凑 * 指纹。',
    });
    const barrelFrontmatter = await readFile(join(repo, recBarrel.path), 'utf8');
    expect(barrelFrontmatter).toMatch(/"\*":\s*"surf1:[0-9a-f]{16}"/);
    expect(barrelFrontmatter).not.toContain('"fn14"');

    // 验证 surf1 指纹写入后重建全新内存库 + reconcile / lintKnowledge 往返解码无 decode_error。
    const freshDb = new DatabaseSync(':memory:');
    const freshGraph = new WorkbenchGraphService({
      store: wrapDatabaseSync(freshDb),
      resolveCodeAnalysis: () => codeAnalysis,
    });
    ensureWorkbenchSchema(wrapDatabaseSync(freshDb));
    try {
      const freshRec = await freshGraph.reconcile(repo, { trigger: 'manual' });
      expect(freshRec.issues).toEqual([]);
      const freshLint = await freshGraph.lintKnowledge(repo);
      expect(freshLint.p0Broken.decodeErrors).toEqual([]);
      expect(freshLint.severity).toBe('clean');
    } finally {
      await freshGraph.close();
      freshDb.close();
    }

    // 修改 fn0 内部实现但不改签名：保持 clean，记入 implOnlyBasisNotes
    const implEditedLines = [
      'export function fn0(v: number): number { /* impl tweak */ const x = v; return x; }',
      ...exportLines.slice(1),
    ];
    await writeFile(join(repo, 'src/core/barrel.ts'), `${implEditedLines.join('\n')}\n`, 'utf8');
    const lintBarrelImpl = await graph.lintKnowledge(repo);
    expect(lintBarrelImpl.severity).toBe('clean');
    expect(lintBarrelImpl.p1Drift.implOnlyBasisNotes?.some(n => n.noteId === 'note-barrel-contract')).toBe(true);

    // 破坏性修改 fn0 参数签名：detectSuspectNotes 应标记为 direct_signature_change
    const breakingBarrelLines = [
      'export function fn0(v: number, scale: number): number { return v * scale; }',
      ...exportLines.slice(1),
    ];
    await writeFile(join(repo, 'src/core/barrel.ts'), `${breakingBarrelLines.join('\n')}\n`, 'utf8');
    const barrelLedger = await graph.detectSuspectNotes(repo);
    expect(barrelLedger.suspectNotes.find(s => s.noteId === 'note-barrel-contract')).toMatchObject({
      hopDistance: 0,
      reason: 'direct_signature_change',
      symbolDelta: { filePath: 'src/core/barrel.ts', modified: ['*'] },
    });

    // 2) 为 src/core/auth.ts 与 src/service/session.ts 建基线后，彻底删除 auth.ts 全部导出符号，应触发 0-hop 破坏变更 + 1-hop 扩散。
    await graph.recordNote(repo, {
      noteId: 'note-auth-delete',
      kind: 'decision',
      anchor: 'file:src/core/auth.ts',
      topic: 'auth 导出约束',
      conclusion: 'authenticate 与 AuthResult 对 session 提供契约。',
      basisPaths: ['src/core/auth.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验清空导出边界。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-session-delete-hop1',
      kind: 'understanding',
      anchor: 'file:src/service/session.ts',
      topic: 'session 依赖 auth',
      conclusion: 'createSession 依赖 auth 导出的 authenticate。',
      basisPaths: ['src/service/session.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 1-hop 传播。',
    });

    await writeFile(
      join(repo, 'src/core/auth.ts'),
      'function internalOnly(token: string): boolean {\n  return token.length > 0;\n}\nvoid internalOnly;\n',
      'utf8',
    );
    const deleteLedger = await graph.detectSuspectNotes(repo);
    expect(deleteLedger.suspectNotes.find(s => s.noteId === 'note-auth-delete')).toMatchObject({
      hopDistance: 0,
      reason: 'direct_signature_change',
    });
    expect(deleteLedger.suspectNotes.find(s => s.noteId === 'note-session-delete-hop1')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/auth.ts',
    });
  });

  it('无 0-hop 笔记的上游依赖发生签名破坏时仍触发 1-hop 传播，且断锚笔记不会静默跳过 Scribe', async () => {
    // 重建干净的 upstream api.ts -> consumer.ts（仅 consumer.ts 有笔记，api.ts 无 0-hop 笔记）。
    await writeFile(
      join(repo, 'src/core/solo_api.ts'),
      'export function computeValue(n: number): number {\n  return n + 1;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/solo_consumer.ts'),
      "import { computeValue } from '../core/solo_api.js';\nexport function runSolo(n: number): number {\n  return computeValue(n);\n}\n",
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/anchor_only.ts'),
      'export const ANCHOR_FLAG = 1;\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add solo upstream and anchor target']);

    await graph.recordNote(repo, {
      noteId: 'note-solo-consumer',
      kind: 'understanding',
      anchor: 'file:src/service/solo_consumer.ts',
      topic: 'solo consumer 理解',
      conclusion: 'runSolo 直接委托给 solo_api.computeValue。',
      basisPaths: ['src/service/solo_consumer.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '上游 solo_api.ts 无任何 0-hop 笔记。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-broken-anchor-only',
      kind: 'decision',
      anchor: 'file:src/core/anchor_only.ts',
      topic: '独立锚点测试',
      conclusion: 'anchor_only.ts 存在时约定成立。',
      basisPaths: ['src/core/auth.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 anchor 文件删除而 basisFiles 仍完整时必须进入 broken_anchor。',
    });
    await graph.reconcile(repo, { trigger: 'manual' });

    // 1) 仅修改 solo_api.ts 实现体：相对 HEAD 签名未变，phase_completed 保持安静。
    await writeFile(
      join(repo, 'src/core/solo_api.ts'),
      'export function computeValue(n: number): number {\n  // 仅实现优化\n  const x = n;\n  return x + 1;\n}\n',
      'utf8',
    );
    const quietBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-solo' });
    expect(quietBatch.shouldWakeScribe).toBe(false);

    // 2) 修改 solo_api.ts 公开参数签名：即使没有任何 0-hop 笔记覆盖它，阶段批也应检出并沿 1-hop 唤醒 Scribe。
    await writeFile(
      join(repo, 'src/core/solo_api.ts'),
      'export function computeValue(n: number, taxRate: number): number {\n  return n + taxRate;\n}\n',
      'utf8',
    );
    const upstreamBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-solo' });
    expect(upstreamBatch.shouldWakeScribe).toBe(true);
    expect(upstreamBatch.suspectNotes.find(n => n.noteId === 'note-solo-consumer')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/solo_api.ts',
    });

    // 3) 恢复 solo_api.ts 后删除 note-broken-anchor-only 的 file: 锚点（basisFiles 保持完整）：必须产出 broken_anchor 并唤醒。
    await writeFile(
      join(repo, 'src/core/solo_api.ts'),
      'export function computeValue(n: number): number {\n  return n + 1;\n}\n',
      'utf8',
    );
    await rm(join(repo, 'src/core/anchor_only.ts'));
    const anchorBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-anchor' });
    expect(anchorBatch.shouldWakeScribe).toBe(true);
    expect(anchorBatch.suspectNotes.find(n => n.noteId === 'note-broken-anchor-only')).toMatchObject({
      hopDistance: 0,
      reason: 'broken_anchor',
      changedPaths: ['src/core/anchor_only.ts'],
    });
  });

  it('兼容合法 "*" 字符串导出键、阶段内已提交中文路径 1-hop 扩散、NaN 预算兜底与截断前全量计数', async () => {
    // 1) 导出名为 "*" 且总数 <= 12 时也应压缩为 surf1，且全新 store 重建解码无 decode_error。
    await writeFile(
      join(repo, 'src/core/star_alias.ts'),
      'const inner = () => 1;\nexport { inner as "*" };\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/接口.ts'),
      'export function pingCn(code: number): number {\n  return code;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/cn_consumer.ts'),
      "import { pingCn } from '../core/接口.js';\nexport function callCn(c: number): number {\n  return pingCn(c);\n}\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add star alias and chinese path']);
    const startOid = await runGit(repo, ['rev-parse', 'HEAD']);

    await graph.recordNote(repo, {
      noteId: 'note-star-alias',
      kind: 'decision',
      anchor: 'file:src/core/star_alias.ts',
      topic: '星号别名字面量导出',
      conclusion: 'star_alias.ts 对外重导出字符串符号 *。',
      basisPaths: ['src/core/star_alias.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验合法导出名 "*" 不触发 codec 保留键冲突。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-cn-consumer',
      kind: 'understanding',
      anchor: 'file:src/service/cn_consumer.ts',
      topic: '中文路径上游依赖',
      conclusion: 'callCn 直接转发 pingCn。',
      basisPaths: ['src/service/cn_consumer.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验先提交再收口与含中文路径 1-hop 扩散。',
    });

    const starFreshDb = new DatabaseSync(':memory:');
    const starFreshGraph = new WorkbenchGraphService({
      store: wrapDatabaseSync(starFreshDb),
      resolveCodeAnalysis: () => codeAnalysis,
    });
    ensureWorkbenchSchema(wrapDatabaseSync(starFreshDb));
    try {
      const starLint = await starFreshGraph.lintKnowledge(repo);
      expect(starLint.p0Broken.decodeErrors).toEqual([]);
      expect(starLint.severity).toBe('clean');
    } finally {
      await starFreshGraph.close();
      starFreshDb.close();
    }

    // 2) 先提交含中文路径的上游签名变更（保持工作区完全干净），传入 baseRef=startOid 时阶段收口仍须检出 1-hop 扩散。
    await writeFile(
      join(repo, 'src/core/接口.ts'),
      'export function pingCn(code: number, strict: boolean): number {\n  return strict ? code : 0;\n}\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'commit breaking change on chinese path']);

    const committedBatch = await graph.buildScribeInvalidationBatch(repo, {
      trigger: 'phase_completed',
      phaseId: 'p-committed',
      baseRef: startOid,
    });
    expect(committedBatch.shouldWakeScribe).toBe(true);
    expect(committedBatch.suspectNotes.find(n => n.noteId === 'note-cn-consumer')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/接口.ts',
    });

    // 3) maxBytes: NaN 仍严格兜底 <= 16 KiB，且截断时 totalSuspectCount/totalObservedCount 反映截断前全量计数。
    for (let i = 0; i < 120; i += 1) {
      await graph.recordNote(repo, {
        noteId: `nan-observed-${String(i).padStart(3, '0')}`,
        kind: 'understanding',
        anchor: 'module:service',
        topic: `NaN 截断测试草稿 ${i}`,
        conclusion: `这是用于验证截断前全量计数的长文本观察记录 ${i}，确保前端展示不会误报 0。`,
        actorRole: 'worker',
        body: '正文内容。',
      });
    }
    const nanBatch = await graph.buildScribeInvalidationBatch(repo, {
      trigger: 'phase_completed',
      maxBytes: Number.NaN,
    });
    expect(nanBatch.maxBytes).toBe(MAX_SCRIBE_BATCH_BYTES);
    expect(nanBatch.totalBytes).toBeLessThanOrEqual(MAX_SCRIBE_BATCH_BYTES);
    expect(nanBatch.truncated).toBe(true);
    expect(nanBatch.totalObservedCount).toBeGreaterThanOrEqual(120);
    expect(nanBatch.totalSuspectCount).toBeGreaterThanOrEqual(0);
  });

  it('已核验 A 自己的笔记不会屏蔽 B 对 A 阶段变更的 1-hop 漂移，且 __proto__ 导出基线往返解码正常', async () => {
    await writeFile(
      join(repo, 'src/core/upstream_a.ts'),
      'export function helperA(x: number): number {\n  return x;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/consumer_b.ts'),
      "import { helperA } from '../core/upstream_a.js';\nexport function runB(x: number): number {\n  return helperA(x);\n}\n",
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/proto_exp.ts'),
      'const p = () => 1;\nexport { p as "__proto__" };\nexport const ok = 1;\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add A, B, and __proto__ export']);
    const phaseStartOid = await runGit(repo, ['rev-parse', 'HEAD']);

    await graph.recordNote(repo, {
      noteId: 'note-upstream-a',
      kind: 'decision',
      anchor: 'file:src/core/upstream_a.ts',
      topic: 'A 契约',
      conclusion: 'helperA(x: number) 为核心输入。',
      basisPaths: ['src/core/upstream_a.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: 'A 初始基线。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-consumer-b',
      kind: 'understanding',
      anchor: 'file:src/service/consumer_b.ts',
      topic: 'B 依赖 A',
      conclusion: 'runB 透传 helperA。',
      basisPaths: ['src/service/consumer_b.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: 'B 初始基线。',
    });
    const protoRec = await graph.recordNote(repo, {
      noteId: 'note-proto-exp',
      kind: 'decision',
      anchor: 'file:src/core/proto_exp.ts',
      topic: '__proto__ 字面量导出',
      conclusion: '兼容 __proto__ 导出符号往返。',
      basisPaths: ['src/core/proto_exp.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '验证 JSON 与 codec 自有属性保护。',
    });
    const protoFrontmatter = await readFile(join(repo, protoRec.path), 'utf8');
    expect(protoFrontmatter).toContain('"__proto__":');

    // 全新 store 解码验证 __proto__ 往返无 decodeError，且修改 __proto__ 导出体时仍触发 direct_signature_change。
    const protoFreshDb = new DatabaseSync(':memory:');
    const protoFreshGraph = new WorkbenchGraphService({
      store: wrapDatabaseSync(protoFreshDb),
      resolveCodeAnalysis: () => codeAnalysis,
    });
    ensureWorkbenchSchema(wrapDatabaseSync(protoFreshDb));
    try {
      const recProto = await protoFreshGraph.reconcile(repo, { trigger: 'manual' });
      expect(recProto.issues).toEqual([]);
      const lintProto = await protoFreshGraph.lintKnowledge(repo);
      expect(lintProto.p0Broken.decodeErrors).toEqual([]);
      const protoRow = protoFreshDb
        .prepare("SELECT meta_json FROM workbench_knowledge_files WHERE entity_id = 'note-proto-exp'")
        .get() as { meta_json: string } | undefined;
      expect(protoRow).toBeDefined();
      const protoMeta = JSON.parse(protoRow!.meta_json) as {
        basisSymbolDigests?: Record<string, Record<string, string>>;
      };
      expect(protoMeta.basisSymbolDigests?.['src/core/proto_exp.ts']).toBeDefined();
      expect(Object.hasOwn(protoMeta.basisSymbolDigests!['src/core/proto_exp.ts']!, '__proto__')).toBe(true);
    } finally {
      await protoFreshGraph.close();
      protoFreshDb.close();
    }

    await writeFile(
      join(repo, 'src/core/proto_exp.ts'),
      'const p = () => 999;\nexport { p as "__proto__" };\nexport const ok = 1;\n',
      'utf8',
    );
    const protoDeltaLedger = await graph.detectSuspectNotes(repo);
    expect(protoDeltaLedger.suspectNotes.find(n => n.noteId === 'note-proto-exp')).toMatchObject({
      hopDistance: 0,
      reason: 'direct_signature_change',
      symbolDelta: { filePath: 'src/core/proto_exp.ts', modified: ['__proto__'] },
    });

    // 阶段内先改 B 并核验 B 的笔记，再改 A 并核验 A 的笔记（两侧均有阶段 delta）：B 仍必须感知对 A 的 1-hop 漂移。
    await writeFile(
      join(repo, 'src/service/consumer_b.ts'),
      "import { helperA } from '../core/upstream_a.js';\nexport function runB(x: number, mode: string): number {\n  return helperA(x);\n}\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'breaking B within phase']);
    await graph.verifyNote(repo, 'note-consumer-b', { actorRole: 'scribe', updatedBy: 'scribe' });

    await writeFile(
      join(repo, 'src/core/upstream_a.ts'),
      'export function helperA(x: number, strict: boolean): number {\n  return strict ? x : 0;\n}\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'breaking A within phase']);
    await graph.verifyNote(repo, 'note-upstream-a', { actorRole: 'scribe', updatedBy: 'scribe' });

    const stageBatch = await graph.buildScribeInvalidationBatch(repo, {
      trigger: 'phase_completed',
      phaseId: 'p-mask',
      baseRef: phaseStartOid,
    });
    expect(stageBatch.shouldWakeScribe).toBe(true);
    expect(stageBatch.suspectNotes.find(n => n.noteId === 'note-consumer-b')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/upstream_a.ts',
    });

    // 空字符串字面量导出名 `export { value as "" }`：自动压缩为 `surf1:`，重建解码零报错，改声明后检出漂移。
    await writeFile(
      join(repo, 'src/core/empty_alias.ts'),
      'const value = (n: number): number => n;\nexport { value as "" };\n',
      'utf8',
    );
    await graph.recordNote(repo, {
      noteId: 'note-empty-alias',
      kind: 'decision',
      anchor: 'file:src/core/empty_alias.ts',
      topic: '空字符串字面量导出键压缩往返',
      conclusion: 'empty_alias 导出空字符串键，须折叠为 surf1 避免解码拒收。',
      basisPaths: ['src/core/empty_alias.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 recordNote -> decodeNoteFile -> detectSuspectNotes 全链路。',
    });

    const emptyFreshDb = new DatabaseSync(':memory:');
    const emptyFreshGraph = new WorkbenchGraphService({
      store: wrapDatabaseSync(emptyFreshDb),
      resolveCodeAnalysis: () => codeAnalysis,
    });
    ensureWorkbenchSchema(wrapDatabaseSync(emptyFreshDb));
    try {
      const recEmpty = await emptyFreshGraph.reconcile(repo, { trigger: 'manual' });
      expect(recEmpty.issues).toEqual([]);
      const emptyLint = await emptyFreshGraph.lintKnowledge(repo);
      expect(emptyLint.p0Broken.decodeErrors).toEqual([]);
      const emptyRow = emptyFreshDb
        .prepare("SELECT meta_json FROM workbench_knowledge_files WHERE entity_id = 'note-empty-alias'")
        .get() as { meta_json: string } | undefined;
      expect(emptyRow).toBeDefined();
      const emptyMeta = JSON.parse(emptyRow!.meta_json) as {
        basisSymbolDigests?: Record<string, Record<string, string>>;
      };
      expect(emptyMeta.basisSymbolDigests?.['src/core/empty_alias.ts']).toEqual({
        '*': expect.stringMatching(/^surf1:[0-9a-f]{16}$/),
      });
      await writeFile(
        join(repo, 'src/core/empty_alias.ts'),
        'const value = (n: number, strict: boolean): number => (strict ? n : 0);\nexport { value as "" };\n',
        'utf8',
      );
      const emptyLedger = await emptyFreshGraph.detectSuspectNotes(repo);
      expect(emptyLedger.suspectNotes.find(n => n.noteId === 'note-empty-alias')).toMatchObject({
        hopDistance: 0,
        reason: 'direct_signature_change',
        symbolDelta: { filePath: 'src/core/empty_alias.ts', modified: ['*'] },
      });
    } finally {
      await emptyFreshGraph.close();
      emptyFreshDb.close();
    }
  });

  it('Python __all__ 导入切换不降级为 implOnly，且直接依赖删除或改写为 export = 时仍触发 1-hop Suspect', async () => {
    await writeFile(join(repo, 'src/core/py_all_mod.py'), 'from .v1 import Client\n__all__ = ["Client"]\n', 'utf8');
    await writeFile(
      join(repo, 'src/core/del_dep.ts'),
      'export function helperDel(n: number): number {\n  return n;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/del_consumer.ts'),
      "import { helperDel } from '../core/del_dep.js';\nexport function useDel(n: number): number {\n  return helperDel(n);\n}\n",
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/cjs_dep.ts'),
      'export function helperCjs(n: number): number {\n  return n;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/cjs_consumer.ts'),
      "import { helperCjs } from '../core/cjs_dep.js';\nexport function useCjs(n: number): number {\n  return helperCjs(n);\n}\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add r7 fixtures']);

    await graph.recordNote(repo, {
      noteId: 'note-py-all',
      kind: 'decision',
      anchor: 'file:src/core/py_all_mod.py',
      topic: 'Python __all__ 导入绑定',
      conclusion: '模块对外导出 Client。',
      basisPaths: ['src/core/py_all_mod.py'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验切换 __all__ 绑定导入源不被降级为 implOnlyBasisNotes。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-del-consumer',
      kind: 'understanding',
      anchor: 'file:src/service/del_consumer.ts',
      topic: '已删除直接依赖 1-hop 感知',
      conclusion: 'useDel 依赖 helperDel。',
      basisPaths: ['src/service/del_consumer.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '仅有消费方笔记时删掉上游依赖文件仍触发 1-hop 复核。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-cjs-consumer',
      kind: 'understanding',
      anchor: 'file:src/service/cjs_consumer.ts',
      topic: 'export = 降级直接依赖 1-hop 感知',
      conclusion: 'useCjs 依赖 helperCjs。',
      basisPaths: ['src/service/cjs_consumer.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '仅有消费方笔记且上游改为 export = 时仍触发 1-hop 复核。',
    });

    // 1) Python __all__ 导入切换：不得落入 implOnlyBasisNotes，必须在 changedBasisNotes 且触发批唤醒。
    await writeFile(join(repo, 'src/core/py_all_mod.py'), 'from .v2 import Client\n__all__ = ["Client"]\n', 'utf8');
    const lintPy = await graph.lintKnowledge(repo);
    expect(lintPy.p1Drift.changedBasisNotes.map(n => n.noteId)).toContain('note-py-all');
    expect((lintPy.p1Drift.implOnlyBasisNotes ?? []).map(n => n.noteId)).not.toContain('note-py-all');
    const batchPy = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-py' });
    expect(batchPy.shouldWakeScribe).toBe(true);
    expect(batchPy.suspectNotes.find(n => n.noteId === 'note-py-all')?.reason).toBe('direct_signature_change');

    // 恢复 py_all_mod.py 并核验，消除干扰后再测已删/不可解析 1-hop 依赖。
    await writeFile(join(repo, 'src/core/py_all_mod.py'), 'from .v1 import Client\n__all__ = ["Client"]\n', 'utf8');
    await graph.verifyNote(repo, 'note-py-all', { actorRole: 'scribe', updatedBy: 'scribe' });

    // 2) 上游 del_dep.ts 直接从磁盘删除（仅消费方 del_consumer.ts 有笔记，且消费方自身未改）。
    await rm(join(repo, 'src/core/del_dep.ts'));
    // 3) 上游 cjs_dep.ts 改写为 CommonJS `export = ...`（status: 'unsupported'）。
    await writeFile(join(repo, 'src/core/cjs_dep.ts'), 'const impl = { ok: true };\nexport = impl;\n', 'utf8');

    const depBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-del-cjs' });
    expect(depBatch.shouldWakeScribe).toBe(true);
    expect(depBatch.suspectNotes.find(n => n.noteId === 'note-del-consumer')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/del_dep.ts',
    });
    expect(depBatch.suspectNotes.find(n => n.noteId === 'note-cjs-consumer')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/cjs_dep.ts',
    });
  });

  it('覆盖 TS private constructor、Python 条件导入 + __all__、删依赖且移除消费方导入、以及新增反向导入方 1-hop 唤醒', async () => {
    await writeFile(join(repo, 'src/core/client_cls.ts'), 'export class Client {}\n', 'utf8');
    await writeFile(
      join(repo, 'src/core/py_compat_all.py'),
      ['try:', '    from .v1 import Client', 'except ImportError:', '    from .v2 import Client', '__all__ = ["Client"]'].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/orphan_dep.ts'),
      'export function legacyFn(): number {\n  return 1;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/orphan_consumer.ts'),
      "import { legacyFn } from '../core/orphan_dep.js';\nexport function keepApi(x: number): number {\n  return legacyFn() + x;\n}\n",
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/stable_lib.ts'),
      'export function readVersion(): number {\n  return 1;\n}\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add r8 fixtures']);

    await graph.recordNote(repo, {
      noteId: 'note-client-cls',
      kind: 'decision',
      anchor: 'file:src/core/client_cls.ts',
      topic: 'Client 公共构造契约',
      conclusion: 'Client 可直接实例化。',
      basisPaths: ['src/core/client_cls.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 private constructor() 改变触发签名漂移。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-py-compat',
      kind: 'decision',
      anchor: 'file:src/core/py_compat_all.py',
      topic: 'Python 条件 compat 导入',
      conclusion: '优先从 v1 导入 Client，回退 v2。',
      basisPaths: ['src/core/py_compat_all.py'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 try/except ImportError 不得降级为 implOnlyBasisNotes。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-orphan-consumer',
      kind: 'understanding',
      anchor: 'file:src/service/orphan_consumer.ts',
      topic: '删依赖并移除导入测试',
      conclusion: 'keepApi 曾调用 legacyFn。',
      basisPaths: ['src/service/orphan_consumer.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验同步删依赖与移除消费方导入仍借基线恢复 1-hop Suspect。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-stable-lib',
      kind: 'understanding',
      anchor: 'file:src/core/stable_lib.ts',
      topic: '新增调用方 1-hop 唤醒',
      conclusion: 'stable_lib 提供版本号读取。',
      basisPaths: ['src/core/stable_lib.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验新增未跟踪/已提交调用方仍触发被调用方 1-hop 提示。',
    });

    // a) TS private constructor() + Python try/except ImportError 分支切换：均入 changedBasisNotes 且不入 implOnlyBasisNotes。
    await writeFile(join(repo, 'src/core/client_cls.ts'), 'export class Client { private constructor() {} }\n', 'utf8');
    await writeFile(
      join(repo, 'src/core/py_compat_all.py'),
      ['try:', '    from .v3 import Client', 'except ImportError:', '    from .v2 import Client', '__all__ = ["Client"]'].join('\n'),
      'utf8',
    );
    const lintR8 = await graph.lintKnowledge(repo);
    expect(lintR8.p1Drift.changedBasisNotes.map(n => n.noteId)).toEqual(
      expect.arrayContaining(['note-client-cls', 'note-py-compat']),
    );
    expect((lintR8.p1Drift.implOnlyBasisNotes ?? []).map(n => n.noteId)).not.toContain('note-client-cls');
    expect((lintR8.p1Drift.implOnlyBasisNotes ?? []).map(n => n.noteId)).not.toContain('note-py-compat');

    const directLedger = await graph.detectSuspectNotes(repo);
    expect(directLedger.suspectNotes.find(n => n.noteId === 'note-client-cls')).toMatchObject({
      hopDistance: 0,
      reason: 'direct_signature_change',
      symbolDelta: { filePath: 'src/core/client_cls.ts', modified: ['Client'] },
    });

    // b) 恢复 client_cls / py_compat_all 后核验，再测试：删掉 orphan_dep.ts 并同步移除 orphan_consumer.ts 的 import（签名不变）+ 新增 new_caller.ts 导入 stable_lib。
    await writeFile(join(repo, 'src/core/client_cls.ts'), 'export class Client {}\n', 'utf8');
    await writeFile(
      join(repo, 'src/core/py_compat_all.py'),
      ['try:', '    from .v1 import Client', 'except ImportError:', '    from .v2 import Client', '__all__ = ["Client"]'].join('\n'),
      'utf8',
    );
    await graph.verifyNote(repo, 'note-client-cls', { actorRole: 'scribe', updatedBy: 'scribe' });
    await graph.verifyNote(repo, 'note-py-compat', { actorRole: 'scribe', updatedBy: 'scribe' });

    await rm(join(repo, 'src/core/orphan_dep.ts'));
    await writeFile(
      join(repo, 'src/service/orphan_consumer.ts'),
      'export function keepApi(x: number): number {\n  return 1 + x;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/service/new_caller.ts'),
      "import { readVersion } from '../core/stable_lib.js';\nexport function callStable(): number {\n  return readVersion();\n}\n",
      'utf8',
    );

    const r8Batch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-r8' });
    expect(r8Batch.shouldWakeScribe).toBe(true);
    expect(r8Batch.suspectNotes.find(n => n.noteId === 'note-orphan-consumer')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/core/orphan_dep.ts',
    });
    expect(r8Batch.suspectNotes.find(n => n.noteId === 'note-stable-lib')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/service/new_caller.ts',
      symbolDelta: { filePath: 'src/service/new_caller.ts', added: ['callStable'] },
    });
  });

  it('超过 200 个已删文件仍恢复第 205 个已删消费方反向边，且 basis 文件不可读时 Fail-Closed 唤醒 Scribe', async () => {
    await graph.recordNote(repo, {
      noteId: 'note-auth',
      kind: 'decision',
      anchor: 'file:src/core/auth.ts',
      topic: '认证入口契约',
      conclusion: 'authenticate 校验并返回 AuthResult。',
      basisPaths: ['src/core/auth.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 >200 已删文件反向边恢复与 unreadable basis Fail-Closed。',
    });

    // 1) 创建 205 个待删文件，仅第 205 个文件导入被笔记记录的 src/core/auth.ts。
    await mkdir(join(repo, 'src/bulk'), { recursive: true });
    for (let i = 1; i <= 204; i += 1) {
      await writeFile(join(repo, `src/bulk/f${String(i).padStart(3, '0')}.ts`), `export const n${i} = ${i};\n`, 'utf8');
    }
    await writeFile(
      join(repo, 'src/bulk/z205_importer.ts'),
      "import { authenticate } from '../core/auth.js';\nexport const run205 = (t: string) => authenticate(t).ok;\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add 205 bulk files']);

    await rm(join(repo, 'src/bulk'), { recursive: true, force: true });
    const bulkBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-bulk' });
    expect(bulkBatch.shouldWakeScribe).toBe(true);
    expect(bulkBatch.suspectNotes.find(n => n.noteId === 'note-auth')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: 'src/bulk/z205_importer.ts',
    });

    // 2) 无实时图邻居的孤立模块在 Git 删文件 diff 失败时（如损坏/不存在的 baseRef），仍必须 Fail-Closed 标疑。
    await writeFile(join(repo, 'src/core/isolated.ts'), 'export const ISO = 1;\n', 'utf8');
    await runGit(repo, ['add', 'src/core/isolated.ts']);
    await runGit(repo, ['commit', '-m', 'add isolated module']);
    await graph.recordNote(repo, {
      noteId: 'note-isolated',
      kind: 'decision',
      anchor: 'file:src/core/isolated.ts',
      topic: '孤立模块契约',
      conclusion: 'ISO 导出常量 1。',
      basisPaths: ['src/core/isolated.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '检验 Git 删文件 diff 失败时仍 Fail-Closed 标疑。',
    });
    const badRefReport = await graph.detectSuspectNotes(repo, { baseRef: 'nonexistent-ref-for-fail-closed' });
    expect(badRefReport.suspectNotes.find(n => n.noteId === 'note-isolated')).toMatchObject({
      hopDistance: 1,
      reason: 'one_hop_dependency_signature_change',
      propagatedFrom: '<git-deleted-scan-failed>',
    });

    // 3) 模拟 basis 文件读取受阻（EACCES）：绝不静默判为干净，必须 Fail-Closed 标疑并唤醒 Scribe。
    const authPath = join(repo, 'src/core/auth.ts');
    await chmod(authPath, 0o000);
    try {
      const errBatch = await graph.buildScribeInvalidationBatch(repo, { trigger: 'phase_completed', phaseId: 'p-err' });
      expect(errBatch.shouldWakeScribe).toBe(true);
      expect(errBatch.suspectNotes.find(n => n.noteId === 'note-auth')?.reason).toBe('basis_changed');
    } finally {
      await chmod(authPath, 0o644);
    }
  });
});
