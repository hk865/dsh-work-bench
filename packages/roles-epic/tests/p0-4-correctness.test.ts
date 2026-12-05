import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createStandaloneSqlStore, ensureWorkbenchSchema, wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import {
  EpicDispatcher,
  getWorktreeLaunchFailureDiagnostic,
  type EpicLifecycleEvent,
  type WorkerLauncherPort,
} from '../src/dispatcher.js';
import { EpicDagService } from '../src/epic-service.js';
import { GitWorktreeManager } from '../src/worktree-manager.js';

const execFileAsync = promisify(execFile);

function createEpicStore() {
  const db = new DatabaseSync(':memory:');
  const store = wrapDatabaseSync(db);
  ensureWorkbenchSchema(store);
  return { db, epics: new EpicDagService(store) };
}

async function createGitRepo(prefix: string, content: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await execFileAsync('git', ['init'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  await writeFile(join(root, 'app.ts'), content, 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root });
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root });
  return { root, oid: stdout.trim() };
}

describe('P0-4 Epic 调度正确性', () => {
  it('基准 OID 在事务内只写一次并返回数据库权威值', () => {
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: 'repo-base-oid',
        title: '基准 OID 事务测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });

      expect(epics.setBaseCommitOidIfUnset(epic.id, '  oid-first  ')).toBe('oid-first');
      expect(epics.setBaseCommitOidIfUnset(epic.id, 'oid-second')).toBe('oid-first');
      expect(epics.setBaseCommitOidIfUnset(epic.id, '   ')).toBe('oid-first');
      expect(epics.getEpic(epic.id)?.baseCommitOid).toBe('oid-first');
      expect(epics.setBaseCommitOidIfUnset('epic_missing', 'oid-other')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('真实临时 WAL 双独立 SQLite 连接并发竞争返回同一权威 OID', async () => {
    const repoA = await createGitRepo('dsh-wb-p04-wal-a-', 'export const value = "a";\n');
    const repoB = await createGitRepo('dsh-wb-p04-wal-b-', 'export const value = "b";\n');
    const dir = await mkdtemp(join(tmpdir(), 'dsh-wb-p04-wal-db-'));
    const dbPath = join(dir, 'orchestrator.sqlite');
    const store = createStandaloneSqlStore(dbPath);
    const epic = new EpicDagService(store).createEpic({
      repoKey: repoA.root,
      title: 'WAL 双连接竞争测试',
      mode: 'execute',
      nodes: [{ id: 'only', title: '唯一节点' }],
    });
    store.close();

    const control = new SharedArrayBuffer(8);
    const sync = new Int32Array(control);
    const workers = [repoA.oid, repoB.oid].map(oid => new Worker(
      new URL('./wal-base-oid-worker.mjs', import.meta.url),
      { execArgv: [], workerData: { dbPath, epicId: epic.id, oid, control } },
    ));
    try {
      const ready = workers.map(worker => new Promise<void>((resolve, reject) => {
        worker.once('message', message => {
          if (message?.ready === true) resolve();
          else reject(new Error(`WAL worker 在 ready 前发送了意外消息: ${JSON.stringify(message)}`));
        });
        worker.once('error', reject);
        worker.once('exit', code => {
          if (code !== 0) reject(new Error(`WAL worker exited with code ${code}`));
        });
      }));
      let readyTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(ready),
          new Promise<never>((_, reject) => {
            readyTimeout = setTimeout(() => reject(new Error('WAL worker 启动超时')), 10_000);
          }),
        ]);
      } finally {
        if (readyTimeout) clearTimeout(readyTimeout);
      }

      const results = workers.map(worker => new Promise<{ authoritativeOid?: string; error?: { message: string; code?: string } }>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', code => {
          if (code !== 0) reject(new Error(`WAL worker exited with code ${code}`));
        });
      }));
      Atomics.store(sync, 0, 1);
      Atomics.notify(sync, 0);
      const settled = await Promise.all(results);
      expect(settled.every(result => result.error === undefined)).toBe(true);
      expect(settled[0]?.authoritativeOid).toBe(settled[1]?.authoritativeOid);
      expect([repoA.oid, repoB.oid]).toContain(settled[0]?.authoritativeOid);

      const verification = createStandaloneSqlStore(dbPath);
      try {
        expect(new EpicDagService(verification).getEpic(epic.id)?.baseCommitOid).toBe(settled[0]?.authoritativeOid);
      } finally {
        verification.close();
      }
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
      await rm(dir, { recursive: true, force: true });
      await Promise.all([
        rm(repoA.root, { recursive: true, force: true }),
        rm(repoB.root, { recursive: true, force: true }),
      ]);
    }
  });

  it('并发陈旧内存快照统一使用事务返回的权威基准 OID', async () => {
    const repoA = await createGitRepo('dsh-wb-p04-base-a-', 'export const value = "a";\n');
    const repoB = await createGitRepo('dsh-wb-p04-base-b-', 'export const value = "b";\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repoA.root,
        title: '并发陈旧快照测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const requestedOids: Array<string | null | undefined> = [];
      const makeLauncher = (): WorkerLauncherPort => ({
        async launch(request) {
          requestedOids.push(request.baseCommitOid);
          return { sessionId: 'sess-concurrent', workspaceRoot: request.workspaceRoot };
        },
      });
      const dispatcherA = new EpicDispatcher(epics, { launcher: makeLauncher(), maxConcurrency: 1 });
      const dispatcherB = new EpicDispatcher(epics, { launcher: makeLauncher(), maxConcurrency: 1 });

      const results = await Promise.all([
        dispatcherA.dispatchRunnable(epic.id, { workspaceRoot: repoA.root }),
        dispatcherB.dispatchRunnable(epic.id, { workspaceRoot: repoB.root }),
      ]);

      expect(results.map(result => result.status)).toEqual(['dispatched', 'dispatched']);
      const persistedOid = epics.getEpic(epic.id)?.baseCommitOid;
      expect([repoA.oid, repoB.oid]).toContain(persistedOid);
      expect(requestedOids).toHaveLength(2);
      expect(requestedOids.every(oid => oid === persistedOid)).toBe(true);
    } finally {
      db.close();
      await Promise.all([
        rm(repoA.root, { recursive: true, force: true }),
        rm(repoB.root, { recursive: true, force: true }),
      ]);
    }
  });

  it('工作树新分支显式基于数据库权威 OID 而非当前 HEAD', async () => {
    const repo = await createGitRepo('dsh-wb-p04-worktree-base-', 'export const value = "base";\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '工作树权威基准测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      await writeFile(join(repo.root, 'app.ts'), 'export const value = "new-head";\n', 'utf8');
      await execFileAsync('git', ['add', 'app.ts'], { cwd: repo.root });
      await execFileAsync('git', ['commit', '-m', 'advance head'], { cwd: repo.root });

      let requestedOid: string | null | undefined;
      let worktreeContent = '';
      let worktreeHead = '';
      const dispatcher = new EpicDispatcher(epics, {
        isolationMode: 'worktree',
        launcher: {
          async launch(request) {
            requestedOid = request.baseCommitOid;
            worktreeContent = await readFile(join(request.workspaceRoot, 'app.ts'), 'utf8');
            worktreeHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: request.workspaceRoot })).stdout.trim();
            return { sessionId: 'sess-worktree-base', workspaceRoot: request.workspaceRoot };
          },
        },
      });

      const result = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });

      expect(result.status).toBe('dispatched');
      expect(requestedOid).toBe(repo.oid);
      expect(worktreeHead).toBe(repo.oid);
      expect(worktreeContent).toBe('export const value = "base";\n');
      expect(epics.getEpic(epic.id)?.nodes[0]?.attempts?.[0]?.commitOid).toBe(repo.oid);
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('git 缺失等基础设施错误必须释放认领并向上传播', async () => {
    const repo = await createGitRepo('dsh-wb-p04-git-missing-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const originalPath = process.env.PATH;
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: 'Git 基础设施错误测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-git-missing',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { launcher: { launch } });

      process.env.PATH = '';
      const error = await dispatcher
        .dispatchRunnable(epic.id, { workspaceRoot: repo.root })
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'ENOENT' });
      expect(launch).not.toHaveBeenCalled();

      process.env.PATH = originalPath;
      const retried = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      expect(retried.status).toBe('dispatched');
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      process.env.PATH = originalPath;
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('并发方已写入 baseCommitOid 时 Git ENOENT 仍必须抛出并释放认领', async () => {
    const repo = await createGitRepo('dsh-wb-p04-git-oid-race-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const originalPath = process.env.PATH;
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: 'Git 错误不得被并发 OID 掩盖',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-git-oid-race',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { launcher: { launch } });

      process.env.PATH = '';
      const pending = dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      // rev-parse 已进入异步调用；模拟另一并发方在失败返回前写入权威 OID。
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      const error = await pending.catch((caught: unknown) => caught);

      expect(error).toMatchObject({ code: 'ENOENT' });
      expect(launch).not.toHaveBeenCalled();
      expect(epics.getEpic(epic.id)?.baseCommitOid).toBe(repo.oid);

      process.env.PATH = originalPath;
      const retried = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      expect(retried.status).toBe('dispatched');
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      process.env.PATH = originalPath;
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('并发方已写入 baseCommitOid 时 Git 超时仍必须抛出并释放认领', async () => {
    const repo = await createGitRepo('dsh-wb-p04-git-timeout-race-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const fixtureDir = await mkdtemp(join(tmpdir(), 'dsh-wb-p04-git-timeout-config-'));
    const fifoConfig = join(fixtureDir, 'blocked-config');
    const originalGitConfig = process.env.GIT_CONFIG_GLOBAL;
    try {
      // Git 读取全局配置会阻塞在 FIFO，稳定触发 rev-parse 的 3 秒超时，且不依赖文件执行权限。
      await execFileAsync('mkfifo', [fifoConfig]);
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: 'Git 超时不得被并发 OID 掩盖',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-git-timeout-race',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { launcher: { launch } });

      process.env.GIT_CONFIG_GLOBAL = fifoConfig;
      const pending = dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      const error = await pending.catch((caught: unknown) => caught);

      expect(error).toMatchObject({ killed: true, signal: 'SIGTERM' });
      expect(launch).not.toHaveBeenCalled();
      expect(epics.getEpic(epic.id)?.baseCommitOid).toBe(repo.oid);

      if (originalGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = originalGitConfig;
      const retried = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      expect(retried.status).toBe('dispatched');
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      if (originalGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = originalGitConfig;
      db.close();
      await rm(fixtureDir, { recursive: true, force: true });
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('等待工作树锁期间写入的权威 OID 必须用于 baseRef 与构建请求', async () => {
    const repo = await createGitRepo('dsh-wb-p04-lock-oid-', 'export const value = "base";\n');
    const { db, epics } = createEpicStore();
    try {
      // 保留初始提交对象，但让 HEAD 暂时不存在，确保捕获基准不会抢先写入 DB。
      await writeFile(join(repo.root, '.git', 'HEAD'), 'ref: refs/heads/intentionally-missing\n', 'utf8');
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '锁内权威 OID 测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const manager = new GitWorktreeManager();
      const originalEnsure = manager.ensureWorktree.bind(manager);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      let markFirstEntered!: () => void;
      const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
      let ensureCalls = 0;
      vi.spyOn(manager, 'ensureWorktree').mockImplementation(async (...args) => {
        ensureCalls += 1;
        if (ensureCalls === 1) {
          markFirstEntered();
          await firstGate;
        }
        return originalEnsure(...args);
      });
      const requestedOids: Array<string | null | undefined> = [];
      const makeLauncher = (): WorkerLauncherPort => ({
        async launch(request) {
          requestedOids.push(request.baseCommitOid);
          return { sessionId: 'sess-lock-oid', workspaceRoot: request.workspaceRoot };
        },
      });
      const dispatcherA = new EpicDispatcher(epics, {
        isolationMode: 'worktree', worktreeManager: manager, launcher: makeLauncher(),
      });
      const dispatcherB = new EpicDispatcher(epics, {
        isolationMode: 'worktree', worktreeManager: manager, launcher: makeLauncher(),
      });

      const pendingA = dispatcherA.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      await firstEntered;
      const pendingB = dispatcherB.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(ensureCalls).toBe(1);
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      releaseFirst();

      const [resultA, resultB] = await Promise.all([pendingA, pendingB]);
      expect(resultA.status).toBe('blocked_by_overlap');
      expect(resultB.status).toBe('dispatched');
      expect(requestedOids).toEqual([repo.oid]);
      const worktreeHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: resultB.launched[0]!.worktreePath,
      })).stdout.trim();
      expect(worktreeHead).toBe(repo.oid);
    } finally {
      vi.restoreAllMocks();
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('捕获基准前中断必须原样抛出 AbortError 并释放认领', async () => {
    const repo = await createGitRepo('dsh-wb-p04-abort-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '基准捕获中断测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-after-abort',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { launcher: { launch } });
      const controller = new AbortController();
      controller.abort();

      const error = await dispatcher
        .dispatchRunnable(epic.id, { workspaceRoot: repo.root, signal: controller.signal })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({ name: 'AbortError' });
      expect(launch).not.toHaveBeenCalled();
      expect(epics.getEpic(epic.id)?.baseCommitOid).toBeUndefined();

      const retried = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      expect(retried.status).toBe('dispatched');
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('仓库缺少 HEAD 时仍可派发且不会伪造基准 OID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-wb-p04-no-head-'));
    const { db, epics } = createEpicStore();
    try {
      await execFileAsync('git', ['init'], { cwd: root });
      const epic = epics.createEpic({
        repoKey: root,
        title: '缺少 HEAD 派发测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const launcher: WorkerLauncherPort = {
        async launch(request) {
          return { sessionId: 'sess-no-head', workspaceRoot: request.workspaceRoot };
        },
      };
      const dispatcher = new EpicDispatcher(epics, { launcher });

      const result = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: root });

      expect(result.status).toBe('dispatched');
      expect(result.launched).toHaveLength(1);
      expect(epics.getEpic(epic.id)?.baseCommitOid).toBeUndefined();
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('启动与回滚清理双失败时保留原错误并持久化结构化诊断', async () => {
    const repo = await createGitRepo('dsh-wb-p04-double-fail-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '启动清理双失败测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const worktreeId = `${epic.id.slice(0, 8)}-only`;
      const worktreePath = join(repo.root, '.workbench', 'local', 'worktrees', worktreeId);
      const launchError = new Error('Worker 启动失败');
      const cleanupError = new Error('工作树清理失败');
      const manager = new GitWorktreeManager();
      const removeWorktree = vi.spyOn(manager, 'removeWorktree').mockRejectedValue(cleanupError);
      const events: EpicLifecycleEvent[] = [];
      const dispatcher = new EpicDispatcher(epics, {
        isolationMode: 'worktree',
        worktreeManager: manager,
        launcher: {
          async launch() {
            throw launchError;
          },
        },
      });
      dispatcher.onEvent(event => events.push(event));

      const error = await dispatcher
        .dispatchRunnable(epic.id, { workspaceRoot: repo.root })
        .catch((caught: unknown) => caught);

      expect(error).toBe(launchError);
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      const diagnostic = getWorktreeLaunchFailureDiagnostic(error);
      expect(diagnostic).toMatchObject({
        type: 'worker_launch_failed',
        epicId: epic.id,
        nodeId: 'only',
        leaseId: worktreeId,
        worktreeId,
        repoRoot: repo.root,
        worktreePath,
        cleanupStatus: 'failed',
        cleanupError: '工作树清理失败',
      });
      expect(consoleError).toHaveBeenCalledWith('[roles-epic] Worker 启动失败', diagnostic);
      expect(events).toContainEqual(expect.objectContaining({
        type: 'worker_launch_failed',
        epicId: epic.id,
        nodeId: 'only',
        diagnostic,
      }));

      const persistedEpic = epics.getEpic(epic.id);
      expect(persistedEpic?.nodes[0]?.status).toBe('pending');
      expect(persistedEpic?.nodes[0]?.attempts).toHaveLength(1);
      expect(persistedEpic?.nodes[0]?.attempts?.[0]?.status).toBe('failed');
      expect(JSON.parse(persistedEpic!.nodes[0]!.attempts![0]!.summary!)).toEqual(diagnostic);
      expect(existsSync(worktreePath)).toBe(true);
    } finally {
      consoleError.mockRestore();
      vi.restoreAllMocks();
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('重启后启动失败不得删除仍有效的活跃工作树租约', async () => {
    const repo = await createGitRepo('dsh-wb-p04-restart-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '重启活跃租约保护测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const worktreeId = `${epic.id.slice(0, 8)}-only`;
      const originalManager = new GitWorktreeManager();
      const lease = await originalManager.ensureWorktree(repo.root, worktreeId);
      const markerPath = join(lease.worktreePath, 'active-result.txt');
      await writeFile(markerPath, '必须保留的活跃成果', 'utf8');
      epics.recordNodeAttemptStart(epic.id, 'only', {
        sessionId: 'sess-before-restart',
        repoRoot: repo.root,
        worktreeId,
        worktreePath: lease.worktreePath,
        workspaceRoot: repo.root,
      });
      epics.updateNodeStatus(epic.id, 'only', 'pending');

      const restartedManager = new GitWorktreeManager();
      expect(restartedManager.getLease(worktreeId, repo.root)).toBeNull();
      const removeWorktree = vi.spyOn(restartedManager, 'removeWorktree');
      const launchError = new Error('重启后 Worker 启动失败');
      const dispatcher = new EpicDispatcher(epics, {
        isolationMode: 'worktree',
        worktreeManager: restartedManager,
        launcher: {
          async launch() {
            throw launchError;
          },
        },
      });

      const error = await dispatcher
        .dispatchRunnable(epic.id, { workspaceRoot: repo.root })
        .catch((caught: unknown) => caught);

      expect(error).toBe(launchError);
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(getWorktreeLaunchFailureDiagnostic(error)).toMatchObject({
        epicId: epic.id,
        nodeId: 'only',
        worktreeId,
        worktreePath: lease.worktreePath,
        cleanupStatus: 'skipped_protected',
      });
      expect(await readFile(markerPath, 'utf8')).toBe('必须保留的活跃成果');
      const { stdout: worktreeList } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo.root });
      expect(worktreeList).toContain(lease.worktreePath);
      const persistedNode = epics.getEpic(epic.id)?.nodes[0];
      const persistedAttempts = persistedNode?.attempts ?? [];
      expect(persistedAttempts.some(attempt => attempt.status === 'running' && attempt.sessionId === 'sess-before-restart')).toBe(true);
      expect(persistedAttempts.at(-1)?.status).toBe('failed');
      expect(persistedNode?.sessionId).toBe('sess-before-restart');
      expect(persistedNode?.workspaceRoot).toBe(repo.root);
    } finally {
      consoleError.mockRestore();
      vi.restoreAllMocks();
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('工作树 prune 失败必须作为清理错误向上传播', async () => {
    const repo = await createGitRepo('dsh-wb-p04-prune-fail-', 'export const value = 1;\n');
    const { db } = createEpicStore();
    const originalPath = process.env.PATH;
    const fakeBin = await mkdtemp(join(tmpdir(), 'dsh-wb-p04-fake-git-'));
    try {
      const manager = new GitWorktreeManager();
      const lease = await manager.ensureWorktree(repo.root, 'prune-fail');
      await rm(lease.worktreePath, { recursive: true, force: true });
      await symlink('/bin/false', join(fakeBin, 'git'));
      process.env.PATH = fakeBin;

      await expect(manager.removeWorktree(repo.root, 'prune-fail', { deleteBranch: true }))
        .rejects.toThrow('Git worktree prune failed');
      expect(manager.getLease('prune-fail', repo.root)).not.toBeNull();
    } finally {
      process.env.PATH = originalPath;
      db.close();
      await rm(fakeBin, { recursive: true, force: true });
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('分支仍被其他工作树使用时删除失败不得伪报清理成功', async () => {
    const repo = await createGitRepo('dsh-wb-p04-branch-fail-', 'export const value = 1;\n');
    const { db } = createEpicStore();
    try {
      const manager = new GitWorktreeManager();
      const lease = await manager.ensureWorktree(repo.root, 'branch-fail');
      await execFileAsync('git', ['checkout', '--detach'], { cwd: lease.worktreePath });
      const otherPath = join(repo.root, 'other-worktree');
      await execFileAsync('git', ['worktree', 'add', otherPath, lease.branchName], { cwd: repo.root });

      await expect(manager.removeWorktree(repo.root, 'branch-fail', { deleteBranch: true }))
        .rejects.toThrow('Git branch delete failed');
      expect(manager.getLease('branch-fail', repo.root)).not.toBeNull();
      const { stdout } = await execFileAsync('git', ['branch', '--list', lease.branchName], { cwd: repo.root });
      expect(stdout).toContain(lease.branchName);
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('合入成功但清理失败时保留通过结果并持久化清理诊断', async () => {
    const repo = await createGitRepo('dsh-wb-p04-settle-cleanup-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '合入后清理失败测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      const worktreeId = `${epic.id.slice(0, 8)}-only`;
      const manager = new GitWorktreeManager();
      const lease = await manager.ensureWorktree(repo.root, worktreeId);
      await writeFile(join(lease.worktreePath, 'result.txt'), '已通过的 worker 成果', 'utf8');
      const started = epics.recordNodeAttemptStart(epic.id, 'only', {
        sessionId: 'sess-settle-cleanup',
        repoRoot: repo.root,
        worktreeId,
        worktreePath: lease.worktreePath,
      });
      const cleanupError = new Error('合入后卸载工作树失败');
      const removeWorktree = vi.spyOn(manager, 'removeWorktree').mockRejectedValue(cleanupError);
      const events: EpicLifecycleEvent[] = [];
      const dispatcher = new EpicDispatcher(epics, { worktreeManager: manager });
      dispatcher.onEvent(event => events.push(event));

      const result = await dispatcher.handleNodeOutcome(epic.id, 'only', started.run.runId, {
        outcome: 'passed',
        summary: '门禁通过',
        endTreeOid: 'tree-end',
      });

      expect(result.epic.status).toBe('done');
      expect(result.epic.nodes[0]?.status).toBe('done');
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      const diagnostic = expect.objectContaining({
        type: 'worktree_cleanup_failed',
        epicId: epic.id,
        nodeId: 'only',
        runId: started.run.runId,
        leaseId: worktreeId,
        worktreeId,
        repoRoot: repo.root,
        worktreePath: lease.worktreePath,
        error: '合入后卸载工作树失败',
      });
      expect(events).toContainEqual(diagnostic);
      expect(consoleError).toHaveBeenCalledWith('[roles-epic] 工作树清理失败', diagnostic);
      const persistedAttempt = epics.getEpic(epic.id)?.nodes[0]?.attempts?.find(attempt => attempt.runId === started.run.runId);
      expect(persistedAttempt?.status).toBe('passed');
      expect(persistedAttempt?.summary).toContain('门禁通过');
      expect(persistedAttempt?.summary).toContain('工作树清理失败: 合入后卸载工作树失败');
    } finally {
      consoleError.mockRestore();
      vi.restoreAllMocks();
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('结算合入与清理检查共享同一工作树锁，复用派发必须等待两者完成', async () => {
    const repo = await createGitRepo('dsh-wb-p04-settle-lock-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '结算工作树锁测试',
        mode: 'execute',
        nodes: [{ id: 'only', title: '唯一节点' }],
      });
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      const worktreeId = `${epic.id.slice(0, 8)}-only`;
      const manager = new GitWorktreeManager();
      const lease = await manager.ensureWorktree(repo.root, worktreeId);
      const started = epics.recordNodeAttemptStart(epic.id, 'only', {
        sessionId: 'sess-settle-lock',
        repoRoot: repo.root,
        worktreeId,
        worktreePath: lease.worktreePath,
      });

      let releaseMerge!: () => void;
      const mergeGate = new Promise<void>(resolve => { releaseMerge = resolve; });
      let markMergeEntered!: () => void;
      const mergeEntered = new Promise<void>(resolve => { markMergeEntered = resolve; });
      vi.spyOn(manager, 'mergeWorktree').mockImplementation(async () => {
        markMergeEntered();
        await mergeGate;
        return { status: 'merged' };
      });
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>(resolve => { releaseRemove = resolve; });
      let markRemoveEntered!: () => void;
      const removeEntered = new Promise<void>(resolve => { markRemoveEntered = resolve; });
      const originalRemove = manager.removeWorktree.bind(manager);
      vi.spyOn(manager, 'removeWorktree').mockImplementation(async (...args) => {
        markRemoveEntered();
        await removeGate;
        await originalRemove(...args);
      });
      const ensureWorktree = vi.spyOn(manager, 'ensureWorktree');
      const dispatcher = new EpicDispatcher(epics, {
        isolationMode: 'worktree',
        worktreeManager: manager,
        launcher: {
          async launch(request) {
            return { sessionId: 'sess-settle-lock-next', workspaceRoot: request.workspaceRoot };
          },
        },
      });

      const settlement = dispatcher.handleNodeOutcome(epic.id, 'only', started.run.runId, {
        outcome: 'passed', endTreeOid: 'tree-end',
      });
      await mergeEntered;
      // 模拟同一节点被重新排队；旧 attempt 不再活跃，但节点仍保持可派发。
      epics.recordNodeAttemptFinish(epic.id, 'only', started.run.runId, { outcome: 'retry' });
      epics.updateNodeStatus(epic.id, 'only', 'pending');
      const competingDispatch = dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(ensureWorktree).not.toHaveBeenCalled();

      releaseMerge();
      await removeEntered;
      // 清理检查/删除仍在临界区内，复用派发仍不得进入 ensureWorktree。
      expect(ensureWorktree).not.toHaveBeenCalled();
      releaseRemove();

      const [, competingResult] = await Promise.all([settlement, competingDispatch]);
      expect(competingResult.status).toBe('dispatched');
      expect(ensureWorktree).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  }, 15_000);

  it('符号链接入口复用派发先获锁落库新活跃 attempt 后旧结算不得合入、删除或覆盖节点状态', async () => {
    const repo = await createGitRepo('dsh-wb-p04-reuse-before-settle-', 'export const value = 1;\n');
    const symlinkRoot = `${repo.root}-link`;
    await symlink(repo.root, symlinkRoot, 'dir');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '复用先于旧结算测试',
        mode: 'execute',
        nodes: [
          { id: 'only', title: '唯一节点' },
          { id: 'next', title: '受并发额度约束的后续节点' },
        ],
      });
      epics.setBaseCommitOidIfUnset(epic.id, repo.oid);
      const worktreeId = `${epic.id.slice(0, 8)}-only`;
      const manager = new GitWorktreeManager();
      const lease = await manager.ensureWorktree(repo.root, worktreeId);
      const oldRun = epics.recordNodeAttemptStart(epic.id, 'only', {
        sessionId: 'sess-old-settlement',
        repoRoot: repo.root,
        worktreeId,
        worktreePath: lease.worktreePath,
      });
      // 模拟旧 attempt 已被重试流程结束并重新排队，但它的迟到结算仍会抵达。
      epics.recordNodeAttemptFinish(epic.id, 'only', oldRun.run.runId, { outcome: 'retry' });
      epics.updateNodeStatus(epic.id, 'only', 'pending');

      let releaseEnsure!: () => void;
      const ensureGate = new Promise<void>(resolve => { releaseEnsure = resolve; });
      let markEnsureEntered!: () => void;
      const ensureEntered = new Promise<void>(resolve => { markEnsureEntered = resolve; });
      const originalEnsure = manager.ensureWorktree.bind(manager);
      const ensureWorktree = vi.spyOn(manager, 'ensureWorktree').mockImplementation(async (...args) => {
        markEnsureEntered();
        await ensureGate;
        return originalEnsure(...args);
      });
      const mergeWorktree = vi.spyOn(manager, 'mergeWorktree');
      const removeWorktree = vi.spyOn(manager, 'removeWorktree');
      const reusedResultPath = join(lease.worktreePath, 'reused-result.txt');
      const launch = vi.fn(async (request: { workspaceRoot: string }) => {
        await writeFile(reusedResultPath, '新活跃 attempt 的已提交成果', 'utf8');
        await execFileAsync('git', ['add', 'reused-result.txt'], { cwd: request.workspaceRoot });
        await execFileAsync('git', ['commit', '-m', 'reused attempt result'], { cwd: request.workspaceRoot });
        return { sessionId: 'sess-reused-before-settle', workspaceRoot: request.workspaceRoot };
      });
      const dispatcher = new EpicDispatcher(epics, {
        isolationMode: 'worktree',
        maxConcurrency: 1,
        worktreeManager: manager,
        launcher: { launch },
      });

      // 符号链接入口必须先与真实入口共享锁，新 attempt 落库后旧结算才竞争锁。
      const competingDispatch = dispatcher.dispatchRunnable(epic.id, { workspaceRoot: symlinkRoot });
      await ensureEntered;
      const oldSettlement = dispatcher.handleNodeOutcome(epic.id, 'only', oldRun.run.runId, {
        outcome: 'passed', endTreeOid: 'tree-old',
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mergeWorktree).not.toHaveBeenCalled();
      releaseEnsure();

      const [dispatchResult] = await Promise.all([competingDispatch, oldSettlement]);
      expect(dispatchResult.status).toBe('dispatched');
      expect(ensureWorktree).toHaveBeenCalledTimes(1);
      expect(mergeWorktree).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();

      const newRunId = dispatchResult.launched[0]!.runId;
      const persistedAttempt = epics.getEpic(epic.id)?.nodes[0]?.attempts
        ?.find(attempt => attempt.runId === newRunId);
      expect(persistedAttempt).toMatchObject({
        status: 'running',
        sessionId: 'sess-reused-before-settle',
        worktreeId,
        worktreePath: lease.worktreePath,
      });
      expect(existsSync(lease.worktreePath)).toBe(true);
      expect(manager.getLease(worktreeId, repo.root)).not.toBeNull();
      expect(await readFile(reusedResultPath, 'utf8')).toBe('新活跃 attempt 的已提交成果');
      const { stdout: worktreeList } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo.root });
      expect(worktreeList).toContain(lease.worktreePath);
      const oldAttempt = epics.getEpic(epic.id)?.nodes[0]?.attempts
        ?.find(attempt => attempt.runId === oldRun.run.runId);
      expect(oldAttempt).toMatchObject({ status: 'escalated' });
      expect(oldAttempt?.summary).toContain(`工作树合入跳过: 同一工作树已被活跃 attempt ${newRunId} 复用`);
      expect(epics.getEpic(epic.id)?.nodes[0]?.status).toBe('active');
      // active 节点仍占满 maxConcurrency=1，后续节点不得被额外派发。
      const afterOldSettlement = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: symlinkRoot });
      expect(afterOldSettlement).toMatchObject({ status: 'idle', launched: [] });
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      db.close();
      await rm(symlinkRoot, { force: true });
      await rm(repo.root, { recursive: true, force: true });
    }
  }, 15_000);

  it('新 attempt 先结束、旧 attempt 后结束时按最新实际执行结局收尾并释放并发额度', async () => {
    const repo = await createGitRepo('dsh-wb-p04-out-of-order-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: 'attempt 乱序收尾测试',
        mode: 'execute',
        nodes: [
          { id: 'only', title: '乱序执行节点' },
          { id: 'next', title: '等待并发额度的后续节点' },
        ],
      });
      const oldRun = epics.recordNodeAttemptStart(epic.id, 'only', { sessionId: 'sess-old' });
      const newRun = epics.recordNodeAttemptStart(epic.id, 'only', { sessionId: 'sess-new' });
      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-next',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { maxConcurrency: 1, launcher: { launch } });

      const afterNew = epics.recordNodeAttemptFinish(epic.id, 'only', newRun.run.runId, {
        outcome: 'passed',
        archSnapshotId: 'arch-new',
        summary: '新 attempt 已通过',
      });
      expect(afterNew.nodes[0]).toMatchObject({ status: 'active', sessionId: 'sess-new' });
      expect(afterNew.nodes[0]?.archSnapshotId).toBeNull();
      expect(afterNew.nodes[0]?.attempts).toEqual([
        expect.objectContaining({ runId: oldRun.run.runId, status: 'running' }),
        expect.objectContaining({ runId: newRun.run.runId, status: 'passed' }),
      ]);
      expect(await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root }))
        .toMatchObject({ status: 'idle', launched: [] });

      const afterOld = epics.recordNodeAttemptFinish(epic.id, 'only', oldRun.run.runId, {
        outcome: 'escalated',
        archSnapshotId: 'arch-old',
        summary: '旧 attempt 迟到升级',
      });
      expect(afterOld.status).toBe('active');
      expect(afterOld.nodes[0]).toMatchObject({ status: 'done', archSnapshotId: 'arch-new' });
      expect(afterOld.nodes[0]?.attempts).toEqual([
        expect.objectContaining({ runId: oldRun.run.runId, status: 'escalated', archSnapshotId: 'arch-old' }),
        expect.objectContaining({ runId: newRun.run.runId, status: 'passed', archSnapshotId: 'arch-new' }),
      ]);
      expect(epics.getEpic(epic.id)?.nodes[0]).toMatchObject({ status: 'done', archSnapshotId: 'arch-new' });

      // 最后一个真实 running attempt 结束后必须释放 maxConcurrency=1，后续节点才可派发。
      expect(await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root }))
        .toMatchObject({ status: 'dispatched', launched: [expect.objectContaining({ nodeId: 'next' })] });
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('更大编号的启动失败审计不得阻断真实 running attempt 收尾与并发额度释放', async () => {
    const repo = await createGitRepo('dsh-wb-p04-launch-audit-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '启动失败审计隔离测试',
        mode: 'execute',
        nodes: [
          { id: 'only', title: '真实执行节点' },
          { id: 'next', title: '等待并发额度的后续节点' },
        ],
      });
      const running = epics.recordNodeAttemptStart(epic.id, 'only', { sessionId: 'sess-real' });
      const diagnostic = epics.recordNodeLaunchFailure(epic.id, 'only', {
        repoRoot: repo.root,
        worktreeId: 'failed-worktree',
        worktreePath: join(repo.root, 'failed-worktree'),
        summary: '后续启动失败仅为审计记录',
      });
      expect(diagnostic.attempt).toBeGreaterThan(running.run.attempt);
      expect(diagnostic).toMatchObject({ sessionId: null, status: 'failed', isLaunchFailureAudit: true });

      const settled = epics.recordNodeAttemptFinish(epic.id, 'only', running.run.runId, {
        outcome: 'passed',
        archSnapshotId: 'arch-real',
      });
      expect(settled.nodes[0]).toMatchObject({ status: 'done', archSnapshotId: 'arch-real' });
      expect(settled.nodes[0]?.attempts).toEqual([
        expect.objectContaining({ runId: running.run.runId, status: 'passed', archSnapshotId: 'arch-real' }),
        expect.objectContaining({ runId: diagnostic.runId, status: 'failed', sessionId: null, isLaunchFailureAudit: true }),
      ]);
      expect(epics.getEpic(epic.id)?.nodes[0]).toMatchObject({ status: 'done', archSnapshotId: 'arch-real' });

      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-next',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { maxConcurrency: 1, launcher: { launch } });
      expect(await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root }))
        .toMatchObject({ status: 'dispatched', launched: [expect.objectContaining({ nodeId: 'next' })] });
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });

  it('sessionId 为 null 的真实 running attempt 通过后完成父节点并派发后继，启动失败审计不阻塞收尾', async () => {
    const repo = await createGitRepo('dsh-wb-p04-null-session-', 'export const value = 1;\n');
    const { db, epics } = createEpicStore();
    try {
      const epic = epics.createEpic({
        repoKey: repo.root,
        title: '空会话真实执行收尾测试',
        mode: 'execute',
        nodes: [
          { id: 'only', title: '空会话真实执行节点' },
          { id: 'next', title: '等待派发的后继节点', dependsOn: ['only'] },
        ],
      });
      const running = epics.recordNodeAttemptStart(epic.id, 'only', { sessionId: null });
      expect(running.run).toMatchObject({ sessionId: null, status: 'running' });
      expect(epics.getEpic(epic.id)?.nodes[0]?.status).toBe('active');

      const diagnostic = epics.recordNodeLaunchFailure(epic.id, 'only', {
        repoRoot: repo.root,
        worktreeId: 'null-session-failed-worktree',
        worktreePath: join(repo.root, 'null-session-failed-worktree'),
        summary: '更高编号的启动失败审计不得覆盖真实执行结局',
      });
      expect(diagnostic.attempt).toBeGreaterThan(running.run.attempt);
      expect(diagnostic).toMatchObject({ sessionId: null, status: 'failed', isLaunchFailureAudit: true });

      const settled = epics.recordNodeAttemptFinish(epic.id, 'only', running.run.runId, {
        outcome: 'passed',
        archSnapshotId: 'arch-null-session-real',
      });
      expect(settled.nodes[0]).toMatchObject({ status: 'done', archSnapshotId: 'arch-null-session-real' });
      expect(epics.getEpic(epic.id)?.nodes[0]).toMatchObject({
        status: 'done',
        archSnapshotId: 'arch-null-session-real',
      });

      const launch = vi.fn(async (request: { workspaceRoot: string }) => ({
        sessionId: 'sess-after-null-session',
        workspaceRoot: request.workspaceRoot,
      }));
      const dispatcher = new EpicDispatcher(epics, { maxConcurrency: 1, launcher: { launch } });
      expect(await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo.root }))
        .toMatchObject({ status: 'dispatched', launched: [expect.objectContaining({ nodeId: 'next' })] });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(epics.getEpic(epic.id)?.nodes[1]).toMatchObject({ status: 'active', sessionId: 'sess-after-null-session' });
    } finally {
      db.close();
      await rm(repo.root, { recursive: true, force: true });
    }
  });
});
