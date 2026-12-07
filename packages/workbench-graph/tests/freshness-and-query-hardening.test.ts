import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { CodeAnalysisService, gitBlobId } from '@dsh-workbench/code-analysis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as workbenchGraphPlugin from '../src/index.js';
import {
  ReconcileScheduler,
  WorkbenchGraphService,
  encodeNoteFile,
  ensureWorkbenchSchema,
  probeGitIgnoredPaths,
  probeGitStatusV2,
  wrapDatabaseSync,
  type GitKnowledgeProbeResult,
  type ReconcileReport,
} from '../src/index.js';
import { listNotesLinkedToFile, listNotesLinkedToModule } from '../src/knowledge-store-ops.js';
import { anchorMatchesModuleId, evaluateNoteBasisFreshness, repoKeyFor } from '../src/note-helpers.js';
import type { GraphServiceHost } from '../src/service-types.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

async function initGitRepo(prefix = 'dsh-wb-harden-'): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), prefix));
  await runGit(repo, ['init']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@example.com']);
  return repo;
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (val: T) => void;
  reject: (err: Error) => void;
} {
  let resolve!: (val: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeReconcileReport(trigger: ReconcileReport['trigger'] = 'manual'): ReconcileReport {
  return {
    repoKey: 'rk',
    lineRef: 'main',
    trigger,
    scanned: 0,
    changed: 0,
    removed: 0,
    staleCount: 0,
    stalePaths: [],
    issues: [],
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('workbench-graph freshness, caching & query hardening (Points A/B/C/D)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function trackService(db: DatabaseSync, service: WorkbenchGraphService): void {
    cleanups.push(async () => {
      await service.close();
      db.close();
    });
  }

  function createTestService(): { db: DatabaseSync; svc: WorkbenchGraphService } {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    const svc = new WorkbenchGraphService({ store });
    trackService(db, svc);
    return { db, svc };
  }

  async function seedSimpleRepo(repo: string): Promise<void> {
    await mkdir(join(repo, 'src/core'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' } }),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/unrelated.ts'),
      'export function noop(): void {}\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'seed']);
  }

  it('Group 1: tools/result 写工具/bash/pwsh/idle 捕获未提交 basisFiles，区分签名变更与纯实现改动且忽略无关路径', async () => {
    const repo = await initGitRepo('dsh-wb-g1-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);

    const ctx = new Context();
    const forkGraph = await ctx.plugin(workbenchGraphPlugin, {
      dbPath: ':memory:',
      reconcileOnIdle: true,
      reconcileIntervalMs: 0,
    });
    cleanups.push(async () => {
      await forkGraph.dispose();
    });

    const svc = ctx.workbenchGraph;
    await svc.writeArchitecture(repo, { modules: ['core'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core calc',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    const rec = await svc.recordNote(repo, {
      noteId: 'calc-note',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Calc contract',
      conclusion: 'add(a, b) returns sum',
      basisPaths: ['src/core/calc.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Details.',
    });
    expect(rec.status).toBe('recorded');
    await svc.reconcile(repo, { trigger: 'manual' });

    const workerAgent = { id: 'worker-1', session: { header: { cwd: repo } } };
    const emit = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);
    const reconcileSpy = vi.spyOn(svc, 'reconcile');

    // 1) 无关文件写入不触发对账（0 reconcile）。
    await writeFile(join(repo, 'src/unrelated.ts'), 'export function noop(): number { return 1; }\n', 'utf8');
    emit('tools/result', { name: 'write_file', arguments: { path: 'src/unrelated.ts' }, agent: workerAgent }, { isError: false });
    await new Promise(r => setTimeout(r, 40));
    expect(reconcileSpy).not.toHaveBeenCalled();

    // 2) 纯实现体改动经 edit_file 钩子触发：记入 implOnlyChangedPaths 且保持 verifyState=null。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  // impl comment\n  return (a + b) | 0;\n}\n',
      'utf8',
    );
    emit(
      'tools/result',
      { name: 'multi_edit', arguments: { cwd: 'src', edits: [{ file_path: 'core/calc.ts' }] }, agent: workerAgent },
      { isError: false },
    );
    await waitUntil(() => {
      const lookedSync = svc.getSqlStore().db
        .prepare("SELECT meta_json, verify_state FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { meta_json: string; verify_state: string | null } | undefined;
      return lookedSync !== undefined && lookedSync.meta_json.includes('implOnlyChangedPaths');
    });
    const implLook = await svc.look(repo, 'note:calc-note', { freshnessMode: 'hybrid' });
    expect(implLook.data['implOnlyChangedPaths']).toEqual(['src/core/calc.ts']);
    expect(implLook.data['effectiveVerifyState']).toBeNull();

    // 3) 公开签名变更经 write_file 钩子触发：标为 basis_changed。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number, c = 0): number {\n  return a + b + c;\n}\n',
      'utf8',
    );
    emit('tools/result', { name: 'write_file', arguments: { path: './src\\core\\calc.ts' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_changed';
    });

    // 4) 恢复源码后由 bash、pwsh、写工具失败 (isError: true)、agent/status=idle 均可探测。
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    emit('tools/result', { name: 'bash', arguments: { command: 'git checkout -- src/core/calc.ts' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_state: string | null } | undefined;
      return row?.verify_state === null;
    });

    // pwsh 与写工具 isError: true 均走 probeFirst 兜底捕获盘面变化。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number): number { return a; }\n',
      'utf8',
    );
    emit('tools/result', { name: 'pwsh', arguments: { command: 'echo edited' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_changed';
    });

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    emit('tools/result', { name: 'write_file', arguments: { path: 'src/unrelated.ts' }, agent: workerAgent }, { isError: true });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_state: string | null } | undefined;
      return row?.verify_state === null;
    });

    // 通过 patch / rename / delete_file 写工具也能捕获 basisFiles 变更。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number): number { return a; }\n',
      'utf8',
    );
    emit('tools/result', { name: 'patch', arguments: { patch: '...' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_changed';
    });

    await unlink(join(repo, 'src/core/calc.ts'));
    emit('tools/result', { name: 'delete_file', arguments: { path: 'src/core/calc.ts' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_missing';
    });

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    emit('tools/result', { name: 'rename', arguments: { old_path: 'src/core/calc.tmp.ts', new_path: 'src/core/calc.ts' }, agent: workerAgent }, { isError: false });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_state: string | null } | undefined;
      return row?.verify_state === null;
    });

    // 通过 agent/status=idle 捕获绕过写钩子的外部磁盘修改。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: string, b: string): string { return a + b; }\n',
      'utf8',
    );
    emit('agent/status', { agent: workerAgent, status: 'idle' });
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'calc-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_changed';
    });
  }, 20_000);

  it('Group 1b: reconcileIntervalMs 周期定时器独立捕获外部 basisFiles 变更并可收敛停机', async () => {
    const repo = await initGitRepo('dsh-wb-g1b-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);

    const ctx = new Context();
    const forkGraph = await ctx.plugin(workbenchGraphPlugin, {
      dbPath: ':memory:',
      reconcileOnIdle: false,
      reconcileIntervalMs: 50,
    });
    cleanups.push(async () => {
      await forkGraph.dispose();
    });

    const svc = ctx.workbenchGraph;
    await svc.recordNote(repo, {
      noteId: 'timer-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'Timer check',
      conclusion: 'Tracks calc',
      basisPaths: ['src/core/calc.ts'],
      body: 'Body',
    });
    // 经 probeFirst 建立作用域跟踪，让周期定时器开始巡检该作用域。
    await svc.scheduleReconcile(repo, { trigger: 'manual', probeFirst: true });

    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: string): string { return a; }\n',
      'utf8',
    );
    await waitUntil(() => {
      const row = svc.getSqlStore().db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'timer-note'")
        .get() as { verify_reason: string | null } | undefined;
      return row?.verify_reason === 'basis_changed';
    });
  }, 20_000);

  it('Group 2: M->M 连续改写、删除重建、重命名新旧路径、目录删除/移动前缀命中与回退恢复保留 external_edit/merged', async () => {
    const repo = await initGitRepo('dsh-wb-g2-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);

    const { db, svc } = createTestService();

    await svc.recordNote(repo, {
      noteId: 'g2-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'G2 basis lifecycle',
      conclusion: 'Tracks calc.ts',
      basisPaths: ['src/core/calc.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Body',
    });
    await svc.reconcile(repo, { trigger: 'manual' });

    // 1) M -> M 连续多次修改同一脏路径，probeAndScheduleIfChanged 每次都必须触发。
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(x: number): number { return x; }\n', 'utf8');
    const p1 = await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(p1.triggered).toBe(true);
    expect(p1.report?.stalePaths).toContain('.workbench/notes/core/g2-note.md');

    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(x: number, y: number, z: number): number { return x + y + z; }\n', 'utf8');
    const p2 = await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(p2.triggered).toBe(true);

    // 2) 删除并重建依据文件：先标 basis_missing，重建原内容后自动恢复干净。
    await unlink(join(repo, 'src/core/calc.ts'));
    const delProbe = await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(delProbe.triggered).toBe(true);
    expect(
      (db.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'g2-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_missing');

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    const recProbe = await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(recProbe.triggered).toBe(true);
    expect(
      (db.prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'g2-note'").get() as { verify_state: string | null }).verify_state,
    ).toBeNull();

    // 3) 真实目录重命名/删除（basis 父目录与 .workbench/notes/<bucket> 目录）相关性判定与标脏。
    expect(await svc.isRelevantWriteTarget(repo, ['src/core'])).toBe('matched');
    expect(await svc.isRelevantWriteTarget(repo, ['src/core/'])).toBe('matched');
    expect(await svc.isRelevantWriteTarget(repo, ['.workbench/notes/core'])).toBe('matched');
    expect(await svc.isRelevantWriteTarget(repo, ['src/core/other.ts'])).toBe('unmatched');
    expect(await svc.isRelevantWriteTarget(repo, ['src/core/moved.ts', 'src/core/calc.ts'])).toBe('matched');

    await rename(join(repo, 'src/core'), join(repo, 'src/core-renamed'));
    const dirMovedProbe = await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(dirMovedProbe.triggered).toBe(true);
    expect(
      (db.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'g2-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_missing');
    await rename(join(repo, 'src/core-renamed'), join(repo, 'src/core'));
    await svc.scheduleReconcile(repo, { trigger: 'run_end', probeFirst: true });
    expect(
      (db.prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'g2-note'").get() as { verify_state: string | null }).verify_state,
    ).toBeNull();

    // 4) 合并 external_edit 与 merged 后发生 basis 漂移再恢复，均不得抹掉 external_edit / merged。
    const noteDiskPath = join(repo, '.workbench/notes/core/g2-note.md');
    const origNoteBytes = await (await import('node:fs/promises')).readFile(noteDiskPath, 'utf8');
    await writeFile(noteDiskPath, origNoteBytes.replace('Body', 'Edited externally'), 'utf8');
    await svc.reconcile(repo, { trigger: 'run_end' });
    expect(
      (db.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'g2-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('external_edit');

    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(): number { return 0; }\n', 'utf8');
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowExtDrift = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'g2-note'")
      .get() as { verify_reason: string; meta_json: string };
    expect(rowExtDrift.verify_reason).toBe('basis_changed');
    expect(JSON.parse(rowExtDrift.meta_json).verifyReasons).toEqual(['basis_changed', 'external_edit']);

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowExtRecovered = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'g2-note'")
      .get() as { verify_reason: string; meta_json: string };
    expect(rowExtRecovered.verify_reason).toBe('external_edit');
    expect(JSON.parse(rowExtRecovered.meta_json).verifyReasons).toEqual(['external_edit']);

    // 再叠加 merged 并重测 basis 漂移与恢复。
    await writeFile(noteDiskPath, origNoteBytes.replace('Body', 'Edited externally & merged'), 'utf8');
    await svc.reconcile(repo, { trigger: 'line_merged' });

    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(): number { return 1; }\n', 'utf8');
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowDrifted = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'g2-note'")
      .get() as { verify_reason: string; meta_json: string };
    expect(rowDrifted.verify_reason).toBe('basis_changed');
    expect(JSON.parse(rowDrifted.meta_json).verifyReasons).toEqual(expect.arrayContaining(['basis_changed', 'external_edit', 'merged']));

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowRecovered = db
      .prepare("SELECT verify_state, verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'g2-note'")
      .get() as { verify_state: string | null; verify_reason: string; meta_json: string };
    expect(rowRecovered.verify_state).toBe('needs_verification');
    expect(rowRecovered.verify_reason).toBe('external_edit');
    expect(JSON.parse(rowRecovered.meta_json).verifyReasons).toEqual(['external_edit', 'merged']);

    // 删除 .workbench/notes/core 目录后对账必须移除该笔记行。
    await rm(join(repo, '.workbench/notes/core'), { recursive: true, force: true });
    const delBucket = await svc.reconcile(repo, { trigger: 'manual' });
    expect(delBucket.removed).toBe(1);
  }, 20_000);

  it('Group 3: 非 Git 同字节外部改写、Git .gitignore 忽略的 basis、truncated/unknown 探针与失败重试 hasPending', async () => {
    // 1) 非 Git 仓库外部改写同字节长度源码 -> probeAndScheduleIfChanged 精准捕获并可恢复。
    const nonGitDir = await mkdtemp(join(tmpdir(), 'dsh-wb-g3-nongit-'));
    tempDirs.push(nonGitDir);
    await mkdir(join(nonGitDir, 'src'), { recursive: true });
    await writeFile(join(nonGitDir, 'src/mod.ts'), 'export const VAL = 111;\n', 'utf8');
    const { db: ngDb, svc: ngSvc } = createTestService();

    await ngSvc.recordNote(nonGitDir, {
      noteId: 'ng-note',
      bucket: 'core',
      anchor: 'file:src/mod.ts',
      kind: 'decision',
      topic: 'NonGit Basis',
      conclusion: 'VAL is 111',
      basisPaths: ['src/mod.ts'],
      body: 'Body',
    });
    const ngInit = await ngSvc.scheduleReconcile(nonGitDir, { trigger: 'run_end', probeFirst: true });
    expect(ngInit.triggered).toBe(true);
    const ngSteady = await ngSvc.scheduleReconcile(nonGitDir, { trigger: 'run_end', probeFirst: true });
    expect(ngSteady.triggered).toBe(false);

    // 同字节长度（'111' -> '222'）替换内容，验证非 Git 探针通过 basisFingerprint 检出而非只看 size。
    await writeFile(join(nonGitDir, 'src/mod.ts'), 'export const VAL = 222;\n', 'utf8');
    const ngChanged = await ngSvc.scheduleReconcile(nonGitDir, { trigger: 'run_end', probeFirst: true });
    expect(ngChanged.triggered).toBe(true);
    expect(
      (ngDb.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'ng-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_changed');

    await writeFile(join(nonGitDir, 'src/mod.ts'), 'export const VAL = 111;\n', 'utf8');
    const ngReverted = await ngSvc.scheduleReconcile(nonGitDir, { trigger: 'run_end', probeFirst: true });
    expect(ngReverted.triggered).toBe(true);
    expect(
      (ngDb.prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'ng-note'").get() as { verify_state: string | null }).verify_state,
    ).toBeNull();

    // 2) Git 仓库中被 .gitignore 忽略的 basisFile：git status 不报错但 probeGitIgnoredPaths + ignoredBasisFingerprint 捕获修改。
    const gitRepo = await initGitRepo('dsh-wb-g3-ignored-');
    tempDirs.push(gitRepo);
    await mkdir(join(gitRepo, 'generated'), { recursive: true });
    await writeFile(join(gitRepo, '.gitignore'), 'generated/\n', 'utf8');
    await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 1;\n', 'utf8');
    await runGit(gitRepo, ['add', '.gitignore']);
    await runGit(gitRepo, ['commit', '-m', 'init gitignore']);

    const ignCheck = await probeGitIgnoredPaths(gitRepo, ['generated/schema.ts', '.gitignore']);
    expect(ignCheck.kind).toBe('ok');
    if (ignCheck.kind === 'ok') {
      expect(ignCheck.ignored.has('generated/schema.ts')).toBe(true);
      expect(ignCheck.ignored.has('.gitignore')).toBe(false);
    }

    const { db: gDb, svc: gSvc } = createTestService();

    await gSvc.recordNote(gitRepo, {
      noteId: 'ign-note',
      bucket: 'core',
      anchor: 'file:generated/schema.ts',
      kind: 'decision',
      topic: 'Ignored schema',
      conclusion: 'SCHEMA_V = 1',
      basisPaths: ['generated/schema.ts'],
      body: 'Body',
    });
    // 先将 .workbench/ 笔记提交进 Git，使 git status dirtyPaths 为空，从而严格验证 .gitignore 路径变动触发探针。
    await runGit(gitRepo, ['add', '.workbench']);
    await runGit(gitRepo, ['commit', '-m', 'commit workbench note']);
    expect((await gSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(true);
    expect((await gSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(false);

    await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 2;\n', 'utf8');
    const ignTrig = await gSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true });
    expect(ignTrig.triggered).toBe(true);
    expect(
      (gDb.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'ign-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_changed');

    // 2.5) 包装后的 git 探针（非同一函数引用）仍需执行 probeGitIgnoredPaths 捕获 .gitignore 依据改动，且 A->B->A 抖动不得发布陈旧基线。
    const { db: wDb, svc: wSvc } = (() => {
      const dbW = new DatabaseSync(':memory:');
      const storeW = wrapDatabaseSync(dbW);
      ensureWorkbenchSchema(storeW);
      let wrappedProbeCalls = 0;
      const wrappedSvc = new WorkbenchGraphService({
        store: storeW,
        probeFn: async (r, s) => {
          wrappedProbeCalls += 1;
          return probeGitStatusV2(r, s);
        },
      });
      trackService(dbW, wrappedSvc);
      void wrappedProbeCalls;
      return { db: dbW, svc: wrappedSvc };
    })();

    await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 1;\n', 'utf8');
    await wSvc.reconcile(gitRepo, { trigger: 'manual' });
    expect((await wSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(true);
    expect((await wSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(false);

    // 模拟 A -> B -> A 竞态：探针观测到 A（SCHEMA_V = 2），扫描期间文件已变为 B（SCHEMA_V = 3），随后又改回 A（SCHEMA_V = 2）；
    // 调度器必须核对实盘观察指纹，因 B != A 而拒绝把 A 发布成稳态基线。
    await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 2;\n', 'utf8');
    const origScanW = (wSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles.bind(wSvc);
    let injectedAba = false;
    (wSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = async (...a: unknown[]) => {
      const scanRes = await origScanW(...a);
      if (!injectedAba) {
        injectedAba = true;
        await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 3;\n', 'utf8');
      }
      return scanRes;
    };
    const abaTrigger1 = await wSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true });
    expect(abaTrigger1.triggered).toBe(true);
    expect(injectedAba).toBe(true);
    (wSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = origScanW;

    // 外部又改回 A（SCHEMA_V = 2）：因上次对账观测到的是 B（3）而非 A（2），基线未发布，本次探针必须再次触发对账以追平 A！
    await writeFile(join(gitRepo, 'generated/schema.ts'), 'export const SCHEMA_V = 2;\n', 'utf8');
    const abaTrigger2 = await wSvc.scheduleReconcile(gitRepo, { trigger: 'run_end', probeFirst: true });
    expect(abaTrigger2.triggered).toBe(true);
    expect(
      (wDb.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'ign-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_changed');

    // 2.6) 受跟踪 Git 依据（非 .gitignore）的 A -> B -> A 竞态：探测与结束时皆为 clean(A)，但扫描窗口期间实际读到 B 标脏；
    // postBasisFp !== reconciledBasisFp 必须阻止发布稳态基线，使后续无钩子探针自动追平回 A。
    const trackedRepo = await initGitRepo('dsh-wb-g3-tracked-');
    tempDirs.push(trackedRepo);
    const trackedOrigContent = 'export const TRACKED = 1;\n';
    await writeFile(join(trackedRepo, 'src-tracked.ts'), trackedOrigContent, 'utf8');
    await runGit(trackedRepo, ['add', 'src-tracked.ts']);
    await runGit(trackedRepo, ['commit', '-m', 'add tracked basis']);
    let injectRevertStep = 0;
    let armedRevert = false;
    const tDb = new DatabaseSync(':memory:');
    const tStore = wrapDatabaseSync(tDb);
    ensureWorkbenchSchema(tStore);
    const tSvc = new WorkbenchGraphService({
      store: tStore,
      probeFn: async (r, s) => {
        if (armedRevert) {
          injectRevertStep += 1;
          // 第 3 次探针调用对应 runReconcile 尾部的 afterKnowledgeAnchor：返回前将磁盘从 B 还原回 A。
          if (injectRevertStep === 3) {
            await writeFile(join(trackedRepo, 'src-tracked.ts'), trackedOrigContent, 'utf8');
          }
        }
        return probeGitStatusV2(r, s);
      },
    });
    trackService(tDb, tSvc);

    await tSvc.recordNote(trackedRepo, {
      noteId: 'tracked-note',
      bucket: 'core',
      anchor: 'file:src-tracked.ts',
      kind: 'decision',
      topic: 'Tracked basis',
      conclusion: 'TRACKED = 1',
      basisPaths: ['src-tracked.ts'],
      body: 'Body',
    });
    await runGit(trackedRepo, ['add', '.workbench']);
    await runGit(trackedRepo, ['commit', '-m', 'commit tracked note']);
    expect((await tSvc.scheduleReconcile(trackedRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(true);
    expect((await tSvc.scheduleReconcile(trackedRepo, { trigger: 'run_end', probeFirst: true })).triggered).toBe(false);

    // 提交一笔无关提交触发新 OID 探针（此时看到 dirtyPaths=[]），扫描读出瞬间改成 B，尾部再还原回 A。
    await writeFile(join(trackedRepo, 'unrelated.txt'), 'u1\n', 'utf8');
    await runGit(trackedRepo, ['add', 'unrelated.txt']);
    await runGit(trackedRepo, ['commit', '-m', 'unrelated commit']);
    armedRevert = true;
    injectRevertStep = 0;
    const origScanT = (tSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles.bind(tSvc);
    (tSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = async (...a: unknown[]) => {
      const res = await origScanT(...a);
      await writeFile(join(trackedRepo, 'src-tracked.ts'), 'export const TRACKED = 2;\n', 'utf8');
      return res;
    };
    const trackedAba1 = await tSvc.scheduleReconcile(trackedRepo, { trigger: 'run_end', probeFirst: true });
    expect(trackedAba1.triggered).toBe(true);
    armedRevert = false;
    (tSvc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = origScanT;
    expect(
      (tDb.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'tracked-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_changed');

    // 下次探针（磁盘已是 clean A）因上次未发布陈旧基线而必须再次触发对账并收敛回干净。
    const trackedAba2 = await tSvc.scheduleReconcile(trackedRepo, { trigger: 'run_end', probeFirst: true });
    expect(trackedAba2.triggered).toBe(true);
    expect(
      (tDb.prepare("SELECT verify_state FROM workbench_knowledge_files WHERE entity_id = 'tracked-note'").get() as { verify_state: string | null }).verify_state,
    ).toBeNull();

    // 3) truncated / unknown 探针与运行失败后的 hasPending 重试。
    let nextProbe: GitKnowledgeProbeResult = { kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: true };
    const sched = new ReconcileScheduler({ probeFn: async () => nextProbe });
    cleanups.push(() => sched.close());

    let shouldFail = false;
    let calls = 0;
    const runner = async () => {
      calls += 1;
      if (shouldFail) throw new Error('transient-db-err');
      return makeReconcileReport('run_end');
    };

    // truncated=true 触发对账且绝不发布稳态基线。
    await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner);
    nextProbe = { kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: false };
    const afterTruncated = await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner);
    expect(afterTruncated.triggered).toBe(true);
    expect((await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner)).triggered).toBe(false);

    // unknown 探针触发对账并清基线。
    nextProbe = { kind: 'unknown', reason: 'git_timeout' };
    expect((await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner)).triggered).toBe(true);
    nextProbe = { kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: false };
    expect((await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner)).triggered).toBe(true);
    expect((await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner)).triggered).toBe(false);

    // 运行失败后 hasPending 必须保持 true，即使 Git 状态未变，下次探针仍需补跑。
    nextProbe = { kind: 'git', oid: 'oid-2', head: 'main', dirtyPaths: [], truncated: false };
    shouldFail = true;
    await expect(sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner)).rejects.toThrow('transient-db-err');
    expect(sched.hasPending('rk', 'main')).toBe(true);

    shouldFail = false;
    const retry = await sched.probeAndScheduleIfChanged(gitRepo, 'rk', 'main', 'run_end', runner);
    expect(retry.triggered).toBe(true);
    expect(sched.hasPending('rk', 'main')).toBe(false);
    expect(calls).toBe(6);
  }, 20_000);

  it('Group 4: graph_look(note) 与索引投影对齐、读修复（漂移/纯实现/缺失/无基线/访问异常保留旧漂移/恢复/笔记头改写/冷库回退/幂等）', async () => {
    const repo = await initGitRepo('dsh-wb-g4-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);
    await writeFile(join(repo, 'src/core/helper.ts'), 'export function helper(): number { return 7; }\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add helper']);

    const { db, svc } = createTestService();

    await svc.recordNote(repo, {
      noteId: 'dual-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'Dual basis note',
      conclusion: 'Tracks calc and helper',
      basisPaths: ['src/core/calc.ts', 'src/core/helper.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Original note body.',
    });
    await svc.reconcile(repo, { trigger: 'manual' });

    // 1) 一致状态下重复 look 不产生 pending 代次。
    const l0 = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(l0.data['effectiveFreshness']).toBe('verified');
    expect(await svc.hasPendingReconcile(repo)).toBe(false);
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(await svc.hasPendingReconcile(repo)).toBe(false);

    // 2) 绕过钩子修改 calc.ts 签名 -> look 立即识别 basis_changed 并异步标脏；cache_first 不阻塞，hybrid 立刻修复落库。
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(a: number, b: number, c: number): number { return a + b + c; }\n', 'utf8');
    const lookDrift = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookDrift.data['effectiveVerifyState']).toBe('needs_verification');
    expect(lookDrift.data['effectiveVerifyReason']).toBe('basis_changed');
    expect(lookDrift.data['effectiveFreshness']).toBe('stale:basis_changed');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);

    // cache_first 查询不阻塞，但下次 hybrid 查询立即触发 ensureFresh 完成落库。
    const cfLook = await svc.look(repo, 'note:dual-note', { freshnessMode: 'cache_first' });
    expect(cfLook.data['verifyState']).toBeNull();
    const hybAfter = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(hybAfter.data['verifyState']).toBe('needs_verification');
    expect(hybAfter.data['verifyReason']).toBe('basis_changed');
    expect(await svc.hasPendingReconcile(repo)).toBe(false);

    // 3) helper.ts 超过 4 MiB 触发 basis_access_error：必须持久化 basis_access_error 且绝不清除已有 basis_changed！
    await writeFile(join(repo, 'src/core/helper.ts'), 'x'.repeat(4 * 1024 * 1024 + 64), 'utf8');
    const lookAccessErr = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect((lookAccessErr.data['basisStatus'] as Record<string, string>)['src/core/helper.ts']).toBe('error');
    expect(lookAccessErr.data['effectiveVerifyReason']).toBe('basis_changed');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);

    // 触发 hybrid 收敛并检查 SQLite verifyReasons 同时包含 basis_changed 与 basis_access_error。
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    const rowWithErr = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'dual-note'")
      .get() as { verify_reason: string; meta_json: string };
    expect(rowWithErr.verify_reason).toBe('basis_changed');
    expect(JSON.parse(rowWithErr.meta_json).verifyReasons).toEqual(['basis_changed', 'basis_access_error']);

    // 验证 lintKnowledge 与 detectSuspectNotes 在 basis_access_error 下均 Fail-Closed 告警。
    const lintWithErr = await svc.lintKnowledge(repo);
    expect(lintWithErr.p1Drift.basisAccessErrors).toHaveLength(1);
    expect(lintWithErr.triggeredRules).toContain('p1:basis_access_error');
    const suspectWithErr = await svc.detectSuspectNotes(repo);
    expect(suspectWithErr.suspectNotes.some(s => s.noteId === 'dual-note')).toBe(true);

    // 独立验证 evaluateNoteBasisFreshness 对“无基线 + 缺失”组合保留 basis_unbaselined。
    const unbaselinedMissing = await evaluateNoteBasisFreshness({
      basisFiles: ['src/missing.ts'],
      basisHashes: {},
      liveBasis: { hashes: {}, missing: ['src/missing.ts'], errors: [] },
      existingReasons: new Set(),
    });
    expect(unbaselinedMissing.verifyReasons).toEqual(['basis_missing', 'basis_unbaselined']);

    // 如果此时将 calc.ts 改回干净，但 helper.ts 仍 too_large：不清除已有 basis_changed，确保访问错误不掩盖旧漂移。
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowStillPreserved = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'dual-note'")
      .get() as { verify_reason: string; meta_json: string };
    expect(JSON.parse(rowStillPreserved.meta_json).verifyReasons).toEqual(['basis_changed', 'basis_access_error']);

    // 恢复 helper.ts 后，basis_access_error 与已恢复的 basis_changed 一并清脏。
    await runGit(repo, ['checkout', '--', 'src/core/helper.ts']);
    const lookRecover = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookRecover.data['effectiveVerifyState']).toBeNull();
    expect(lookRecover.data['effectiveFreshness']).toBe('verified');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    const lookSteady = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookSteady.data['verifyState']).toBeNull();
    expect(await svc.hasPendingReconcile(repo)).toBe(false);

    // 3.5) 纯实现改动经 graph_look(note) 触发读修复（需在保留 basisSymbolDigests 时检验）。
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  // only comment changed\n  return a + b;\n}\n',
      'utf8',
    );
    const lookImplRepair = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookImplRepair.data['implOnlyChangedPaths']).toEqual(['src/core/calc.ts']);
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(await svc.hasPendingReconcile(repo)).toBe(false);
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.reconcile(repo, { trigger: 'manual' });

    // 4) 仅改笔记正文/头部（blob_sha 变化）时不得拼接旧行 basisHashes，并立即透出 stale:external_edit（且保留既有 merged）。
    const calcSha = gitBlobId(Buffer.from('export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'utf8'), 'sha1');
    const diskNotePath = join(repo, '.workbench/notes/core/dual-note.md');
    db.prepare(
      `UPDATE workbench_knowledge_files
       SET verify_state = 'needs_verification', verify_reason = 'merged', meta_json = json_set(meta_json, '$.verifyReasons', json('["merged"]'))
       WHERE entity_id = 'dual-note'`,
    ).run();
    await writeFile(
      diskNotePath,
      encodeNoteFile({
        anchor: { kind: 'file', path: 'src/core/calc.ts' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Edited on disk',
        conclusion: 'New conclusion',
        basisFiles: ['src/core/calc.ts'],
        basisHashes: { 'src/core/calc.ts': calcSha },
        trustState: 'verified',
        body: 'Edited disk body.',
      }),
    );
    const lookBlobDrift = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect((lookBlobDrift.data['note'] as { topic: string }).topic).toBe('Edited on disk');
    expect(lookBlobDrift.data['effectiveFreshness']).toBe('stale:external_edit');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    // 连续 cache_first 查询同一观测状态时不得重复递增 requestedGen。
    const scopeKey = `${repoKeyFor(await (await import('node:fs/promises')).realpath(repo))}\0main`;
    const scopeMap = (svc.getScheduler() as unknown as { scopes: Map<string, { requestedGen: number }> }).scopes;
    const genBeforeRepeat = scopeMap.get(scopeKey)!.requestedGen;
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'cache_first' });
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'cache_first' });
    expect(scopeMap.get(scopeKey)!.requestedGen).toBe(genBeforeRepeat);

    const lookBlobFixed = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookBlobFixed.data['verifyReason']).toBe('external_edit');
    const fixedMeta = JSON.parse(
      (db.prepare("SELECT meta_json FROM workbench_knowledge_files WHERE entity_id = 'dual-note'").get() as { meta_json: string }).meta_json,
    );
    expect(fixedMeta.verifyReasons).toEqual(['external_edit', 'merged']);
    expect(await svc.hasPendingReconcile(repo)).toBe(false);

    // 4.2) 移除笔记全部 basisFiles 后，reconcile 必须同时清除历史 basis_* 待核验原因与 implOnlyChangedPaths。
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(): number { return 0; }\n', 'utf8');
    await svc.reconcile(repo, { trigger: 'manual' });
    await writeFile(
      diskNotePath,
      encodeNoteFile({
        anchor: { kind: 'file', path: 'src/core/calc.ts' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'No basis anymore',
        conclusion: 'Detached',
        basisFiles: [],
        trustState: 'verified',
        body: 'No basis body.',
      }),
    );
    await svc.reconcile(repo, { trigger: 'manual' });
    const rowNoBasis = db
      .prepare("SELECT verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'dual-note'")
      .get() as { verify_reason: string; meta_json: string };
    const noBasisMeta = JSON.parse(rowNoBasis.meta_json);
    expect(noBasisMeta.verifyReasons).toEqual(['external_edit', 'merged']);
    expect(noBasisMeta.implOnlyChangedPaths).toBeUndefined();

    // 恢复带 basisFiles 的笔记用于后续 missing / corrupt / unbaselined 测试。
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await writeFile(
      diskNotePath,
      encodeNoteFile({
        anchor: { kind: 'file', path: 'src/core/calc.ts' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Edited on disk',
        conclusion: 'New conclusion',
        basisFiles: ['src/core/calc.ts'],
        basisHashes: { 'src/core/calc.ts': calcSha },
        trustState: 'verified',
        body: 'Edited disk body.',
      }),
    );
    await svc.reconcile(repo, { trigger: 'manual' });
    db.prepare(
      `UPDATE workbench_knowledge_files
       SET verify_reason = 'external_edit', meta_json = json_set(meta_json, '$.verifyReasons', json('["external_edit"]'))
       WHERE entity_id = 'dual-note'`,
    ).run();

    // 4.5) basis_missing 与损坏/已删笔记均经 graph_look(note) 触发读修复，且恢复时保留 external_edit。
    await unlink(join(repo, 'src/core/calc.ts'));
    const lookMissingRepair = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookMissingRepair.data['effectiveFreshness']).toBe('stale:basis_missing');
    expect((lookMissingRepair.data['basisStatus'] as Record<string, string>)['src/core/calc.ts']).toBe('missing');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(await svc.hasPendingReconcile(repo)).toBe(false);

    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    const lookPreservesExt = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookPreservesExt.data['effectiveFreshness']).toBe('stale:external_edit');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    const lookAfterExt = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookAfterExt.data['verifyReason']).toBe('external_edit');

    // 4.7) 笔记文件被破坏或从磁盘删除时，look(note) 返回 not_found 并触发读修复清理 FTS 幽灵命中。
    const savedValidNote = await (await import('node:fs/promises')).readFile(diskNotePath, 'utf8');
    await writeFile(diskNotePath, 'corrupt frontmatter without header', 'utf8');
    const lookCorrupt = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookCorrupt.status).toBe('not_found');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    await svc.find(repo, 'New conclusion', { kind: 'note', freshnessMode: 'hybrid' }).then(r => {
      expect(r.hits).toHaveLength(0);
    });
    const corruptRow = db
      .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE path = '.workbench/notes/core/dual-note.md'")
      .get() as { verify_reason: string };
    expect(corruptRow.verify_reason).toBe('decode_error');

    // 先恢复有效笔记并入库，再删除磁盘文件，验证 look(note) 对已删笔记的读修复与行清理。
    await writeFile(diskNotePath, savedValidNote, 'utf8');
    await svc.reconcile(repo, { trigger: 'manual' });
    await unlink(diskNotePath);
    const lookDeletedNote = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookDeletedNote.status).toBe('not_found');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);
    await svc.find(repo, 'dual-note', { kind: 'note', freshnessMode: 'hybrid' });
    expect(db.prepare("SELECT 1 FROM workbench_knowledge_files WHERE path = '.workbench/notes/core/dual-note.md'").get()).toBeUndefined();
    await writeFile(diskNotePath, savedValidNote, 'utf8');

    // 5) 无 basisHashes 的笔记 -> basis_unbaselined（先清掉 external_edit 以验证 basis_unbaselined 直接透出）。
    await writeFile(
      diskNotePath,
      encodeNoteFile({
        anchor: { kind: 'file', path: 'src/core/calc.ts' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Unbaselined',
        conclusion: 'No hash',
        basisFiles: ['src/core/calc.ts'],
        trustState: 'verified',
        body: 'Unbaselined body.',
      }),
    );
    await svc.reconcile(repo, { trigger: 'manual' });
    // 清除索引中的 external_edit 模拟历史上由无基线旧工具同步入库的笔记行。
    db.prepare(
      `UPDATE workbench_knowledge_files
       SET verify_reason = 'basis_unbaselined', meta_json = json_set(meta_json, '$.verifyReasons', json('["basis_unbaselined"]'))
       WHERE entity_id = 'dual-note'`,
    ).run();
    const lookUnbaselined = await svc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(lookUnbaselined.data['effectiveFreshness']).toBe('stale:basis_unbaselined');
    expect((lookUnbaselined.data['basisStatus'] as Record<string, string>)['src/core/calc.ts']).toBe('unbaselined');

    // 6) 冷库回退：清空数据库索引后 look(note) 直接扫盘并同步标脏。
    const { svc: coldSvc } = createTestService();

    const coldLook = await coldSvc.look(repo, 'note:dual-note', { freshnessMode: 'hybrid' });
    expect(coldLook.status).toBe('ready');
    expect(await coldSvc.hasPendingReconcile(repo)).toBe(true);
    await coldSvc.find(repo, 'Unbaselined', { kind: 'note', freshnessMode: 'hybrid' });
    expect(await coldSvc.hasPendingReconcile(repo)).toBe(false);

    // 7) 扫描途中到达的新 markDirtyForObservation 观测必须推进代次触发补跑，绝不丢失中盘漂移信号。
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await writeFile(diskNotePath, savedValidNote, 'utf8');
    await svc.reconcile(repo, { trigger: 'manual' });

    const scanBarrier = createDeferred<void>();
    const scanEntered = createDeferred<void>();
    const origScanMid = (svc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles.bind(svc);
    let midScanCount = 0;
    (svc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = async (...a: unknown[]) => {
      midScanCount += 1;
      if (midScanCount === 1) {
        scanEntered.resolve();
        await scanBarrier.promise;
      }
      return origScanMid(...a);
    };
    const coalescedRun = svc.scheduleReconcile(repo, { trigger: 'manual' });
    await scanEntered.promise;

    // 在第 1 轮对账挂起于 scanKnowledgeFiles 期间修改源码并触发 cache_first look（调用 markDirtyForObservation）。
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(mid: boolean): boolean { return mid; }\n', 'utf8');
    const midLook = await svc.look(repo, 'note:dual-note', { freshnessMode: 'cache_first' });
    expect(midLook.data['effectiveVerifyReason']).toBe('basis_changed');
    expect(await svc.hasPendingReconcile(repo)).toBe(true);

    scanBarrier.resolve();
    await coalescedRun;
    (svc as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = origScanMid;

    expect(midScanCount).toBe(2);
    expect(await svc.hasPendingReconcile(repo)).toBe(false);
    expect(
      (db.prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE entity_id = 'dual-note'").get() as { verify_reason: string }).verify_reason,
    ).toBe('basis_changed');
  }, 20_000);

  it('Group 5: Promise 屏障并发安全（扫描期写入、完成窗口写入、探针期写失效基线、CAS 竞争不覆盖与 close() 双排空）', async () => {
    const repo = await initGitRepo('dsh-wb-g5-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);

    // 1) probeInFlight 与 inFlight 并发屏障 + close() 双排空。
    const probeBarrier = createDeferred<GitKnowledgeProbeResult>();
    const runBarrier = createDeferred<ReconcileReport>();
    const sched = new ReconcileScheduler({
      probeFn: async () => probeBarrier.promise,
    });
    let runCount = 0;
    const runner = async (): Promise<ReconcileReport> => {
      runCount += 1;
      if (runCount === 1) return runBarrier.promise;
      return makeReconcileReport('run_end');
    };

    const probeCall = sched.probeAndScheduleIfChanged(repo, 'rk', 'main', 'run_end', runner);
    // 探针尚未返回时标脏，推进 baselineEpoch。
    sched.markDirty(repo, 'rk', 'main');
    probeBarrier.resolve({ kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: false });
    await waitUntil(() => runCount === 1);

    // 在 runner 运行期间再次标脏，保证补跑闭环覆盖最新代数且探测基线不误发布。
    sched.markDirty(repo, 'rk', 'main');
    runBarrier.resolve(makeReconcileReport('run_end'));
    const probeRes = await probeCall;
    expect(probeRes.triggered).toBe(true);
    expect(runCount).toBe(2);
    // 因探测窗口期间 baselineEpoch 发生漂移，不得发布脏窗口上的稳态基线。
    expect((await sched.probeAndScheduleIfChanged(repo, 'rk', 'main', 'run_end', runner)).triggered).toBe(true);

    // 2) close() 必须同时等待 inFlight 与 probeInFlight 收敛。
    const slowProbe = createDeferred<GitKnowledgeProbeResult>();
    const schedClose = new ReconcileScheduler({ probeFn: async () => slowProbe.promise });
    const pPending = schedClose.probeAndScheduleIfChanged(repo, 'rk2', 'main', 'run_end', runner);
    const slowInFlight = createDeferred<ReconcileReport>();
    const pRunPending = schedClose.runCoalesced(repo, 'rk3', 'main', 'manual', async () => slowInFlight.promise);
    let closedResolved = false;
    const closePromise = schedClose.close().then(() => {
      closedResolved = true;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(closedResolved).toBe(false);
    slowProbe.resolve({ kind: 'git', oid: 'oid-x', head: 'main', dirtyPaths: [], truncated: false });
    await new Promise(r => setTimeout(r, 20));
    expect(closedResolved).toBe(false);
    slowInFlight.resolve(makeReconcileReport('manual'));
    await Promise.all([closePromise, pPending, pRunPending]);
    expect(closedResolved).toBe(true);

    // 2.5) getRegisteredBasisFiles 同步抛错与并发探针首次失败后 probePending 自动重探，均不得卡死 probeInFlight 槽位。
    let throwBasisSync = true;
    const syncThrowSched = new ReconcileScheduler({
      probeFn: async () => ({ kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: false }),
      getRegisteredBasisFiles: () => {
        if (throwBasisSync) {
          throwBasisSync = false;
          throw new Error('sync-basis-boom');
        }
        return new Set();
      },
    });
    cleanups.push(() => syncThrowSched.close());
    await expect(
      syncThrowSched.probeAndScheduleIfChanged(repo, 'rk-sync', 'main', 'run_end', async () => makeReconcileReport('run_end')),
    ).rejects.toThrow('sync-basis-boom');
    const recoveredProbe = await syncThrowSched.probeAndScheduleIfChanged(
      repo,
      'rk-sync',
      'main',
      'run_end',
      async () => makeReconcileReport('run_end'),
    );
    expect(recoveredProbe.triggered).toBe(true);

    const firstProbeWait = createDeferred<GitKnowledgeProbeResult>();
    let failFirstProbe = true;
    let queuedProbeCalls = 0;
    const retryProbeSched = new ReconcileScheduler({
      probeFn: async () => {
        queuedProbeCalls += 1;
        if (failFirstProbe) {
          failFirstProbe = false;
          return firstProbeWait.promise;
        }
        return { kind: 'git', oid: 'oid-2', head: 'main', dirtyPaths: [], truncated: false };
      },
    });
    cleanups.push(() => retryProbeSched.close());
    const firstCaller = retryProbeSched.probeAndScheduleIfChanged(repo, 'rk-q', 'main', 'run_end', async () => makeReconcileReport('run_end'));
    const secondCaller = retryProbeSched.probeAndScheduleIfChanged(repo, 'rk-q', 'main', 'run_end', async () => makeReconcileReport('run_end'));
    firstProbeWait.reject(new Error('first-probe-failed'));
    const [r1, r2] = await Promise.all([firstCaller, secondCaller]);
    expect(r1.triggered).toBe(true);
    expect(r2.triggered).toBe(true);
    expect(queuedProbeCalls).toBe(2);

    // 2.6) runReconcile 内部同步调用 close() 时，inFlight 必须已发布并被 close() 等待。
    const syncCloseSched = new ReconcileScheduler();
    const runHold = createDeferred<ReconcileReport>();
    let closeFromRun!: Promise<void>;
    let syncCloseDone = false;
    const pSyncCloseRun = syncCloseSched.runCoalesced(repo, 'rk-sc', 'main', 'manual', () => {
      closeFromRun = syncCloseSched.close().then(() => {
        syncCloseDone = true;
      });
      return runHold.promise;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(syncCloseDone).toBe(false);
    runHold.resolve(makeReconcileReport('manual'));
    await Promise.all([closeFromRun, pSyncCloseRun]);
    expect(syncCloseDone).toBe(true);

    // 3) runner 完成微任务边界上的 runCoalesced 立即重入（无 finally 空窗漏掉新启动）。
    const microSched = new ReconcileScheduler();
    cleanups.push(() => microSched.close());
    const d1 = createDeferred<ReconcileReport>();
    let microRuns = 0;
    const pA = microSched.runCoalesced(repo, 'rk-m', 'main', 'run_end', async () => {
      microRuns += 1;
      if (microRuns === 1) return d1.promise;
      return makeReconcileReport('run_end');
    });
    const pBPromise = pA.then(() =>
      microSched.runCoalesced(repo, 'rk-m', 'main', 'manual', async () => {
        microRuns += 1;
        return makeReconcileReport('manual');
      }),
    );
    d1.resolve(makeReconcileReport('run_end'));
    await pBPromise;
    expect(microRuns).toBe(2);

    // 4) reconcile pass 2 与并发 verifyNote 的 write_rev CAS 竞争：reconcile 不得覆盖 verifyNote 成果，且行仍存在时标脏复核。
    const { db, svc } = createTestService();

    await svc.recordNote(repo, {
      noteId: 'cas-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'CAS test',
      conclusion: 'Calc check',
      basisPaths: ['src/core/calc.ts'],
      body: 'Body',
    });
    await svc.reconcile(repo, { trigger: 'manual' });
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(a: number): number { return a; }\n', 'utf8');

    const origComputeSym = CodeAnalysisService.prototype.computeSymbolSignatureMap;
    // 在 computeBasisHashes 完成之后、CAS 写库之前拦截，模拟并发 verifyNote 抢先提交。
    const rowBefore = db
      .prepare("SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE entity_id = 'cas-note'")
      .get() as { doc_id: number; write_rev: number };
    const origPrepare = db.prepare.bind(db);
    let injectedConcurrentCommit = false;
    const dbRecord = db as unknown as { prepare: typeof db.prepare };
    dbRecord.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (!injectedConcurrentCommit && sql.includes('UPDATE workbench_knowledge_files') && sql.includes('WHERE doc_id = ? AND write_rev = ?')) {
        injectedConcurrentCommit = true;
        // 模拟并发写入方已将源码回滚并成功 verifyNote（write_rev + 1，verify_state = NULL）。
        origPrepare('UPDATE workbench_knowledge_files SET verify_state = NULL, verify_reason = NULL, write_rev = write_rev + 1 WHERE doc_id = ?')
          .run(rowBefore.doc_id);
      }
      return stmt;
    }) as typeof db.prepare;

    try {
      const casReport = await svc.reconcile(repo, { trigger: 'manual' });
      expect(injectedConcurrentCommit).toBe(true);
      // CAS 竞争失败后，reconcile 不得覆写并发提交行，且会同步标脏待后续复核。
      expect(casReport.stalePaths).not.toContain('.workbench/notes/core/cas-note.md');
      expect(await svc.hasPendingReconcile(repo)).toBe(true);
      const afterCas = origPrepare("SELECT write_rev, verify_state FROM workbench_knowledge_files WHERE entity_id = 'cas-note'")
        .get() as { write_rev: number; verify_state: string | null };
      expect(afterCas.write_rev).toBe(rowBefore.write_rev + 1);
      expect(afterCas.verify_state).toBeNull();
    } finally {
      dbRecord.prepare = origPrepare;
      void origComputeSym;
    }

    // 5) reconcile pass 2 与并发 archiveNote 竞争：行被删除时不得复活且不得抛出异常。
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.reconcile(repo, { trigger: 'manual' });
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(): number { return 99; }\n', 'utf8');
    let injectedArchive = false;
    dbRecord.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (!injectedArchive && sql.includes('UPDATE workbench_knowledge_files') && sql.includes('WHERE doc_id = ? AND write_rev = ?')) {
        injectedArchive = true;
        origPrepare("DELETE FROM workbench_knowledge_files WHERE entity_id = 'cas-note'").run();
      }
      return stmt;
    }) as typeof db.prepare;
    try {
      const archReport = await svc.reconcile(repo, { trigger: 'manual' });
      expect(injectedArchive).toBe(true);
      expect(archReport.stalePaths).not.toContain('.workbench/notes/core/cas-note.md');
      expect(origPrepare("SELECT 1 FROM workbench_knowledge_files WHERE entity_id = 'cas-note'").get()).toBeUndefined();
    } finally {
      dbRecord.prepare = origPrepare;
    }
  }, 20_000);

  it('Group 6: Worktree lineRef 隔离、Reviewer tools/result 零读库、干净 hybrid 零 I/O 与严格 6 张表不变量', async () => {
    const repoMain = await initGitRepo('dsh-wb-g6-main-');
    const repoWt = await initGitRepo('dsh-wb-g6-wt-');
    tempDirs.push(repoMain, repoWt);
    await seedSimpleRepo(repoMain);
    await seedSimpleRepo(repoWt);

    const ctx = new Context();
    const forkGraph = await ctx.plugin(workbenchGraphPlugin, { dbPath: ':memory:' });
    cleanups.push(async () => {
      await forkGraph.dispose();
    });
    const svc = ctx.workbenchGraph;
    const db = svc.getSqlStore().db;

    // 1) 严格 6 张表校验。
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name NOT LIKE 'workbench_notes_fts_%'
           AND name != 'kv'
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

    // 2) 同仓库两条 lineRef 完全隔离，且通过真实 tools/result + agent.lineRef + 工作区符号链接别名路由互不串线。
    await svc.recordNote(repoMain, {
      noteId: 'main-line-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      topic: 'Line isolation main',
      conclusion: 'Main line',
      basisPaths: ['src/core/calc.ts'],
      body: 'Body',
    }, { lineRef: 'main' });
    await svc.reconcile(repoMain, { lineRef: 'main', trigger: 'manual' });

    await svc.recordNote(repoMain, {
      noteId: 'wt-line-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      topic: 'Line isolation wt',
      conclusion: 'WT line same repo',
      basisPaths: ['src/core/calc.ts'],
      body: 'Body',
    }, { lineRef: 'wb/node-1' });
    await svc.reconcile(repoMain, { lineRef: 'wb/node-1', trigger: 'manual' });

    // 在 repoMain 内建立指向 src/core 的工作区符号链接 alias，经 agent.lineRef='wb/node-1' 的 write_file 事件只标脏 wb/node-1 而不污染 main。
    await symlink(join(repoMain, 'src/core'), join(repoMain, 'src/alias'));
    expect(await svc.isRelevantWriteTarget(repoMain, ['src/alias/calc.ts'], { lineRef: 'wb/node-1' })).toBe('matched');
    expect(await svc.isRelevantWriteTarget(repoMain, ['src/alias/nested/new.ts'], { lineRef: 'wb/node-1' })).toBe('unmatched');

    const emitG6 = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);
    const wtAgent = { id: 'worker-wt', lineRef: 'wb/node-1', session: { header: { cwd: repoMain, lineRef: 'wb/node-1' } } };
    await writeFile(join(repoMain, 'src/core/calc.ts'), 'export function add(): string { return "x"; }\n', 'utf8');
    emitG6('tools/result', { name: 'write_file', arguments: { path: 'src/alias/calc.ts' }, agent: wtAgent }, { isError: false });
    await waitUntil(() => {
      const wtRow = db
        .prepare("SELECT verify_reason FROM workbench_knowledge_files WHERE line_ref = 'wb/node-1' AND entity_id = 'wt-line-note'")
        .get() as { verify_reason: string | null } | undefined;
      return wtRow?.verify_reason === 'basis_changed';
    });
    // main 线既无 pending 代次，其数据库行也保持干净（未受 wb/node-1 写入事件误标脏）。
    expect(await svc.hasPendingReconcile(repoMain, 'main')).toBe(false);
    const mainRow = db
      .prepare("SELECT verify_state FROM workbench_knowledge_files WHERE line_ref = 'main' AND entity_id = 'main-line-note'")
      .get() as { verify_state: string | null };
    expect(mainRow.verify_state).toBeNull();

    // 另一独立工作树目录 repoWt 也保持独立隔离，且通过 agent/created 注册的工具闭包按会话 lineRef 端到端隔离。
    await svc.recordNote(repoWt, {
      noteId: 'line-note',
      bucket: 'core',
      anchor: 'file:src/core/calc.ts',
      topic: 'Line isolation',
      conclusion: 'WT line',
      basisPaths: ['src/core/calc.ts'],
      body: 'Body',
    }, { lineRef: 'wb/node-2' });
    await svc.reconcile(repoWt, { lineRef: 'wb/node-2', trigger: 'manual' });
    expect((await svc.look(repoWt, 'note:line-note', { lineRef: 'wb/node-2' })).data['effectiveVerifyState']).toBeNull();

    const lineTools: Array<{ name: string; execute: (args: Record<string, unknown>, exec: { signal: AbortSignal; agent?: unknown }) => Promise<Record<string, unknown>> }> = [];
    const lineBoundAgent = {
      id: 'worker-line-tool',
      lineRef: 'wb/node-2',
      session: { header: { cwd: repoWt, lineRef: 'wb/node-2' } },
      ctx: {
        tools: {
          register: (tool: (typeof lineTools)[number]) => {
            lineTools.push(tool);
            return () => undefined;
          },
        },
      },
    };
    const emitToolTest = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);
    emitToolTest('agent/created', { agent: lineBoundAgent });
    const execCtx = { signal: new AbortController().signal, agent: lineBoundAgent };
    const noteRecTool = lineTools.find(t => t.name === 'note_record')!;
    const graphFindTool = lineTools.find(t => t.name === 'graph_find')!;
    const graphLookTool = lineTools.find(t => t.name === 'graph_look')!;
    expect(noteRecTool).toBeDefined();
    const recRes = await noteRecTool.execute(
      {
        note_id: 'tool-line-scoped',
        anchor: 'file:src/core/calc.ts',
        kind: 'decision',
        topic: 'ToolScopedLineTopic',
        conclusion: 'Recorded in wb/node-2 only',
        basis_paths: ['src/core/calc.ts'],
        body: 'Tool scoped body.',
      },
      execCtx,
    );
    expect(recRes['status']).toBe('recorded');
    const findWt = await graphFindTool.execute({ query: 'ToolScopedLineTopic', kind: 'note' }, execCtx);
    expect((findWt['hits'] as unknown[]).length).toBe(1);
    const lookWt = await graphLookTool.execute({ target: 'note:tool-line-scoped' }, execCtx);
    expect(lookWt['status']).toBe('ready');
    expect((await svc.find(repoWt, 'ToolScopedLineTopic', { kind: 'note', lineRef: 'main' })).hits).toHaveLength(0);

    // 3) Reviewer 触发 tools/result 必须 0 次 DB 查询、0 次调度。
    const reviewerAgent = { id: 'reviewer-1', preset: 'dsh-workbench-reviewer', session: { header: { cwd: repoMain } } };
    const emit = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);
    const prepareSpy = vi.spyOn(db, 'prepare');
    const isRelSpy = vi.spyOn(svc, 'isRelevantWriteTarget');
    const schedSpy = vi.spyOn(svc, 'scheduleReconcile');

    emit('tools/result', { name: 'write_file', arguments: { path: 'src/core/calc.ts' }, agent: reviewerAgent }, { isError: false });
    emit('tools/result', { name: 'bash', arguments: { command: 'echo hi' }, agent: reviewerAgent }, { isError: false });
    emit('agent/status', { agent: reviewerAgent, status: 'idle' });
    await new Promise(r => setTimeout(r, 30));

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(isRelSpy).not.toHaveBeenCalled();
    expect(schedSpy).not.toHaveBeenCalled();
    prepareSpy.mockRestore();
    isRelSpy.mockRestore();
    schedSpy.mockRestore();

    // 4) 干净状态下 hybrid ensureFresh 必须 0 Git / 0 fs / 0 reconcile 调用。
    let probeCalls = 0;
    const cleanSched = new ReconcileScheduler({
      probeFn: async () => {
        probeCalls += 1;
        return { kind: 'git', oid: 'o1', head: 'main', dirtyPaths: [], truncated: false };
      },
    });
    cleanups.push(() => cleanSched.close());
    let reconcileCalls = 0;
    await cleanSched.ensureFresh(repoMain, repoKeyFor(repoMain), 'main', 'hybrid', async () => {
      reconcileCalls += 1;
      return makeReconcileReport('manual');
    });
    expect(probeCalls).toBe(0);
    expect(reconcileCalls).toBe(0);
  }, 20_000);

  it('Group 7: Point C & D — SQL 下推差分等价性（含特殊字符/坏 JSON/缺 FTS/>36 条）与 depth=1 零 codeAnalysis 调用', async () => {
    const repo = await initGitRepo('dsh-wb-g7-');
    tempDirs.push(repo);
    await seedSimpleRepo(repo);

    const { db, svc } = createTestService();

    const realRoot = await (await import('node:fs/promises')).realpath(repo);
    const repoKey = repoKeyFor(realRoot);
    const host = (svc as unknown as { asHost(): GraphServiceHost }).asHost();

    // 构造复杂异构行集合，用于对比 listNotesLinkedToModule / listNotesLinkedToFile 与 listIndexedNotes().filter(...)。
    const insertNoteRow = (opts: {
      path: string;
      noteId: string;
      anchor: string;
      extraAnchors?: unknown;
      basisFiles?: unknown;
      kind?: string;
      rawMetaJson?: string;
      withFts?: boolean;
      ftsAnchor?: string;
    }) => {
      const metaJson =
        opts.rawMetaJson
        ?? JSON.stringify({
          noteId: opts.noteId,
          noteKind: opts.kind ?? 'understanding',
          anchor: opts.anchor,
          extraAnchors: opts.extraAnchors ?? [],
          topic: `Topic ${opts.noteId}`,
          conclusion: `Conclusion ${opts.noteId}`,
          basisFiles: opts.basisFiles ?? [],
          basisHashes: {},
          bodyBytes: 12,
        });
      const res = db
        .prepare(
          `INSERT INTO workbench_knowledge_files
            (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
           VALUES (?, 'main', ?, 'note', 'sha', NULL, NULL, ?, '2026-01-01T00:00:00Z', ?, 5, 1)
           RETURNING doc_id`,
        )
        .get(repoKey, opts.path, metaJson, opts.noteId) as { doc_id: number | bigint };
      if (opts.withFts !== false) {
        db.prepare(
          'INSERT INTO workbench_notes_fts (rowid, repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(
          Number(res.doc_id),
          repoKey,
          opts.noteId,
          opts.ftsAnchor ?? opts.anchor,
          `Topic ${opts.noteId}`,
          `Conclusion ${opts.noteId}`,
          'Body mentioning module:auth file:src/core/calc.ts interface:auth_core/v1',
        );
      }
    };

    // 相似模块名 + 通配字符 % / _ + extraAnchor-only + body-only + 缺 FTS + 畸形 meta_json + decodeError + 非数组字段。
    insertNoteRow({ path: '.workbench/notes/a/n01.md', noteId: 'n01', anchor: 'module:auth', kind: 'decision' });
    insertNoteRow({ path: '.workbench/notes/a/n02.md', noteId: 'n02', anchor: 'interface:auth/login', kind: 'flow' });
    insertNoteRow({ path: '.workbench/notes/a/n03.md', noteId: 'n03', anchor: 'module:auth-v2', extraAnchors: ['module:auth'], kind: 'tradeoff' });
    insertNoteRow({ path: '.workbench/notes/a/n04.md', noteId: 'n04', anchor: 'module:auth_core', basisFiles: ['src/core/calc.ts'] });
    insertNoteRow({ path: '.workbench/notes/a/n05.md', noteId: 'n05', anchor: 'module:auth%core', extraAnchors: ['interface:auth_core/api'] });
    insertNoteRow({ path: '.workbench/notes/a/n06.md', noteId: 'n06', anchor: 'module:other', basisFiles: ['src/core/calc.ts'] }); // body-only for auth
    insertNoteRow({ path: '.workbench/notes/a/n07.md', noteId: 'n07', anchor: 'file:src/core/calc.ts', withFts: false }); // missing FTS row
    insertNoteRow({ path: '.workbench/notes/a/n08.md', noteId: 'n08', anchor: 'file:src/core/calc.ts', rawMetaJson: '{not valid json', withFts: true }); // corrupt meta_json + valid FTS
    insertNoteRow({ path: '.workbench/notes/a/n09.md', noteId: 'n09', anchor: 'module:auth', rawMetaJson: JSON.stringify({ decodeError: 'bad frontmatter', anchor: 'module:auth' }) });
    insertNoteRow({ path: '.workbench/notes/a/n10.md', noteId: 'n10', anchor: 'module:auth', extraAnchors: 'module:auth_core', basisFiles: { bad: 'src/core/calc.ts' } });
    insertNoteRow({ path: '.workbench/notes/a/n11.md', noteId: 'n11', anchor: 'module:other', basisFiles: ['../escape.ts'] });

    // 重复 JSON 键、FTS vs meta 冲突、Unicode 标识等极端边界样本。
    insertNoteRow({
      path: '.workbench/notes/a/n12-dup-win.md',
      noteId: 'n12',
      anchor: 'module:auth',
      rawMetaJson: '{"noteId":"n12","anchor":"module:other","anchor":"module:auth","extraAnchors":[],"basisFiles":[],"bodyBytes":10}',
      withFts: false,
    });
    insertNoteRow({
      path: '.workbench/notes/a/n13-dup-lose.md',
      noteId: 'n13',
      anchor: 'module:other',
      rawMetaJson: '{"noteId":"n13","anchor":"module:auth","anchor":"module:other","extraAnchors":[],"basisFiles":[],"bodyBytes":10}',
      withFts: false,
    });
    insertNoteRow({
      path: '.workbench/notes/a/n14-dup-basis.md',
      noteId: 'n14',
      anchor: 'module:other',
      rawMetaJson: '{"noteId":"n14","anchor":"module:other","extraAnchors":[],"basisFiles":[],"basisFiles":["src/core/calc.ts"],"bodyBytes":10}',
      withFts: false,
    });
    insertNoteRow({
      path: '.workbench/notes/a/n15-fts-override.md',
      noteId: 'n15',
      anchor: 'module:other',
      ftsAnchor: 'module:auth',
      rawMetaJson: '{"noteId":"n15","anchor":"module:other","extraAnchors":[],"basisFiles":[],"bodyBytes":10}',
      withFts: true,
    });
    insertNoteRow({
      path: '.workbench/notes/a/n16-fts-empty.md',
      noteId: 'n16',
      anchor: 'module:auth',
      ftsAnchor: '',
      rawMetaJson: '{"noteId":"n16","anchor":"module:auth","extraAnchors":[],"basisFiles":[],"bodyBytes":10}',
      withFts: true,
    });
    insertNoteRow({
      path: '.workbench/notes/a/n17-unicode.md',
      noteId: 'n17',
      anchor: 'module:模块_α%',
      extraAnchors: ['interface:模块_α%/v1'],
      basisFiles: ['src/core/calc.ts'],
    });

    // 插入超过 36 条（覆盖 decisions / flows / others 三组）以验证不提前截断 LIMIT 36 且返回精确 total。
    for (let i = 1; i <= 40; i += 1) {
      const kind = i <= 14 ? 'decision' : i <= 28 ? 'flow' : 'pitfall';
      insertNoteRow({
        path: `.workbench/notes/bulk/bulk-${String(i).padStart(2, '0')}.md`,
        noteId: `bulk-${String(i).padStart(2, '0')}`,
        anchor: 'module:auth',
        extraAnchors: i % 2 === 0 ? ['file:src/core/calc.ts'] : [],
        basisFiles: i % 3 === 0 ? ['src/core/calc.ts'] : [],
        kind,
      });
    }

    const allNotes = host.listIndexedNotes(repoKey, 'main');

    // 差分等价性校验：moduleId
    for (const modId of ['auth', 'auth-v2', 'auth_core', 'auth%core', '模块_α%', 'other', 'nonexistent']) {
      const expected = allNotes.filter(
        n => anchorMatchesModuleId(n.anchorStr, modId) || n.extraAnchors.some(e => anchorMatchesModuleId(e, modId)),
      );
      const actual = listNotesLinkedToModule(host, repoKey, 'main', modId);
      expect(actual).toEqual(expected);
    }

    // 差分等价性校验：filePath
    for (const fp of ['src/core/calc.ts', 'src/unrelated.ts', '../escape.ts']) {
      const fileAnchor = `file:${fp}`;
      const expected = allNotes.filter(
        n => n.basisFiles.includes(fp) || n.anchorStr === fileAnchor || n.extraAnchors.includes(fileAnchor),
      );
      const actual = listNotesLinkedToFile(host, repoKey, 'main', fp);
      expect(actual).toEqual(expected);
    }

    // 准备真实模块，验证 look('module:auth', { depth: 1 }) 0 次 codeAnalysis 调用，三组各展示 top-12，strict 单次对账与 signal 透传。
    await svc.writeArchitecture(repo, { modules: ['auth'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, {
      id: 'auth',
      name: 'Auth',
      responsibility: 'Auth module',
      paths: ['src/core'],
      interfaces: [{ id: 'login', description: 'Login iface', paths: ['src/core/calc.ts'] }],
      dependsOn: [],
    });

    const ca = host.getCodeAnalysis();
    const symSpy = vi.spyOn(ca, 'querySymbols');
    const fgSpy = vi.spyOn(ca, 'captureFileGraph');
    const sigSpy = vi.spyOn(ca, 'computeSymbolSignatureMap');
    const reconcileSpy = vi.spyOn(svc, 'reconcile');

    const d1 = await svc.look(repo, 'module:auth', { depth: 1, freshnessMode: 'hybrid' });
    expect(d1.status).toBe('ready');
    expect(d1.data['totalLinkedNotes']).toBe(47); // n01+n02+n03+n10+n12+n15+n16 + 40 bulk notes
    const pageIds = d1.data['pageNoteIds'] as string[];
    const linked = d1.data['linkedNotes'] as Array<{ noteId: string }>;
    expect(pageIds.length).toBeGreaterThan(10);
    expect(linked.length).toBeGreaterThan(10);
    expect(linked.every(card => pageIds.includes(card.noteId))).toBe(true);
    expect(d1.summary).toContain('### 概览');
    expect(d1.summary).toContain('### 设计取舍');
    expect(d1.summary).toContain('### 约定与行为');
    expect(d1.summary).toContain('### 相关说明');
    expect(symSpy).not.toHaveBeenCalled();
    expect(fgSpy).not.toHaveBeenCalled();
    expect(sigSpy).not.toHaveBeenCalled();

    // depth=1 即使在 strict 模式下也仅执行外层 1 次对账且 0 次 codeAnalysis 调用。
    reconcileSpy.mockClear();
    const d1Strict = await svc.look(repo, 'module:auth', { depth: 1, freshnessMode: 'strict' });
    expect(d1Strict.status).toBe('ready');
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(symSpy).not.toHaveBeenCalled();

    const ac = new AbortController();
    ac.abort(new Error('caller-aborted'));
    await expect(svc.look(repo, 'module:auth', { depth: 1, freshnessMode: 'strict' }, ac.signal)).rejects.toThrow();

    const d2 = await svc.look(repo, 'module:auth', { depth: 2, freshnessMode: 'hybrid' });
    expect(d2.status).toBe('ready');
    expect(symSpy).toHaveBeenCalledTimes(1);
    expect(d2.data['observed']).toBeDefined();
  }, 20_000);
});
