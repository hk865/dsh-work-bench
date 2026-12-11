/**
 * P0 后端 Adapter 真实副作用单元测试：
 * 1. `nodes/commit` 真实 Worktree 合并与 `main/read` 真实 Commit SHA；
 * 2. 门禁复验不再吞异常；
 * 3. `commands/stop` 真正终止子进程；
 * 4. `queries/*` 共享真实查询状态；
 * 5. `workflow/driver-*` 共享真实驱动状态与 `controls/submit` 未知节点拒绝。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectClaimOverlaps as detectClaimOverlapsPure,
  EpicDagService,
  EpicDispatcher,
  GitWorktreeManager,
  type EpicNodeStatus,
  type RolesEpicService,
} from '@dsh-workbench/roles-epic';
import { WorkbenchHostAdapter } from '../src/adapter.js';

const scope = { projectId: 'proj-1', workspaceId: 'main' };
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createGitRepo(): { root: string; baseline: string } {
  const root = createTempDir('workbench-p0-adapter-');
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Workbench Tests');
  git(root, 'config', 'user.email', 'tests@local');
  git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'seed'), 'baseline\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  return { root, baseline: git(root, 'rev-parse', 'HEAD') };
}

function makeRolesService(epics: EpicDagService, dispatcher: EpicDispatcher): RolesEpicService {
  cleanups.push(() => epics.close());
  return {
    getEpic: (id: string) => epics.getEpic(id),
    listEpics: (key?: string) => epics.listEpics(key),
    dispatcher,
    updateNodeStatus: (epicId: string, nodeId: string, status: EpicNodeStatus) =>
      epics.updateNodeStatus(epicId, nodeId, status),
    detectClaimOverlaps: (nodes: Parameters<typeof detectClaimOverlapsPure>[0]) =>
      detectClaimOverlapsPure(nodes),
    interveneSafepoint: async () => ({ status: 'delivered' }),
  } as unknown as RolesEpicService;
}

function makeDispatcher(epics: EpicDagService): EpicDispatcher {
  return new EpicDispatcher(epics, {
    worktreeManager: new GitWorktreeManager(),
    isolationMode: 'worktree',
    captureTreeOid: async () => null,
    launcher: { launch: async (request) => ({ sessionId: `session-${request.node.id}` }) },
  });
}

function makeAdapter(
  root: string,
  options: { rolesEpic?: RolesEpicService; qualityGate?: unknown; command?: string } = {},
): WorkbenchHostAdapter {
  return new WorkbenchHostAdapter({
    workspaces: [
      {
        ...scope,
        root,
        ...(options.command
          ? { checks: [{ checkId: 'chk-delay', command: options.command }] }
          : {}),
      },
    ],
    ...(options.rolesEpic ? { rolesEpic: options.rolesEpic } : {}),
    ...(options.qualityGate ? { qualityGate: options.qualityGate as never } : {}),
  });
}

async function launchKeepBranchNode(epics: EpicDagService, dispatcher: EpicDispatcher, repo: string, baseline: string) {
  const epic = epics.createEpic({
    repoKey: repo,
    baseCommitOid: baseline,
    title: 'P0 commit wiring',
    mode: 'execute',
    nodes: [{ id: 'n1', title: 'Keep branch node', mergePolicy: 'keep_branch' }],
  });
  const dispatch = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo });
  expect(dispatch.status).toBe('dispatched');
  const launched = dispatch.launched[0]!;
  return { epic, launched };
}

function commitInput(goalId: string, taskId = 'n1') {
  return {
    goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId },
    taskRef: { aggregateType: 'Task', projectId: scope.projectId, goalId, taskId },
  };
}

describe('P0 Adapter 真实副作用接线', () => {
  it('nodes/commit 真实合并 keep_branch 工作树，main/read 返回真实 commit SHA', async () => {
    const { root, baseline } = createGitRepo();
    const epics = new EpicDagService();
    const dispatcher = makeDispatcher(epics);
    const roles = makeRolesService(epics, dispatcher);
    const { epic, launched } = await launchKeepBranchNode(epics, dispatcher, root, baseline);

    writeFileSync(join(launched.worktreePath!, 'feature.txt'), 'merged\n');
    await dispatcher.handleNodeOutcome(epic.id, 'n1', launched.runId, { outcome: 'passed' });

    const adapter = makeAdapter(root, { rolesEpic: roles });
    const res = await adapter.handleCorePost('nodes/commit', { scope, input: commitInput(epic.id) });
    expect(res.httpStatus).toBe(200);
    expect(res.body).toMatchObject({ status: 'committed', value: { updated: true } });
    const commitOid = (res.body as { value: { commitOid: string } }).value.commitOid;
    expect(commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'show', `${commitOid}:feature.txt`)).toBe('merged');
    // 直接检查主分支 HEAD 与工作树真实文件，而不只看 commit 对象。
    expect(git(root, 'rev-parse', 'HEAD')).toBe(commitOid);
    expect(existsSync(join(root, 'feature.txt'))).toBe(true);
    expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe('merged\n');
    expect(epics.getEpic(epic.id)!.nodes[0]!.status).toBe('done');

    const main = await adapter.handleCorePost('main/read', { scope, input: {} });
    expect(main.httpStatus).toBe(200);
    const receipts = (main.body as { value: { nodeReceipts: Array<{ taskRef: { taskId: string }; sha: string | null }> } })
      .value.nodeReceipts;
    expect(receipts.find((r) => r.taskRef.taskId === 'n1')?.sha).toBe(commitOid.slice(0, 7));
  });

  it('nodes/commit 遇 Worktree 合并冲突返回 409 且节点不标记为 done', async () => {
    const { root, baseline } = createGitRepo();
    const epics = new EpicDagService();
    const dispatcher = makeDispatcher(epics);
    const roles = makeRolesService(epics, dispatcher);
    const { epic, launched } = await launchKeepBranchNode(epics, dispatcher, root, baseline);

    // 工作树与主分支同时修改 seed，制造真实 Git 合并冲突。
    writeFileSync(join(launched.worktreePath!, 'seed'), 'trial\n');
    writeFileSync(join(root, 'seed'), 'main\n');
    git(root, 'add', 'seed');
    git(root, 'commit', '-m', 'main change');
    const mainHeadBefore = git(root, 'rev-parse', 'HEAD');
    await dispatcher.handleNodeOutcome(epic.id, 'n1', launched.runId, { outcome: 'passed' });

    const adapter = makeAdapter(root, { rolesEpic: roles });
    const res = await adapter.handleCorePost('nodes/commit', { scope, input: commitInput(epic.id) });
    expect(res.httpStatus).toBe(409);
    expect(res.body).toMatchObject({ status: 'rejected', code: 'conflict' });
    expect((res.body as { conflictingPaths: string[] }).conflictingPaths).toContain('seed');
    // 冲突后主分支未变、工作树保留、节点非 done。
    expect(git(root, 'rev-parse', 'HEAD')).toBe(mainHeadBefore);
    expect(existsSync(join(launched.worktreePath!, 'seed'))).toBe(true);
    expect(readFileSync(join(launched.worktreePath!, 'seed'), 'utf8')).toBe('trial\n');
    expect(epics.getEpic(epic.id)!.nodes[0]!.status).not.toBe('done');

    // nodes/rework 真实把节点退回 pending，同时保留隔离工作树现场。
    const rework = await adapter.handleCorePost('nodes/rework', { scope, input: commitInput(epic.id) });
    expect(rework.httpStatus).toBe(200);
    expect(rework.body).toMatchObject({ status: 'committed', value: { status: 'pending' } });
    expect(epics.getEpic(epic.id)!.nodes[0]!.status).toBe('pending');
    expect(existsSync(join(launched.worktreePath!, 'seed'))).toBe(true);
  });

  it('verification/reverify 在门禁抛错时返回 500，缺服务时返回 503', async () => {
    const root = createTempDir('workbench-p0-gate-');
    const predecessorRoundRef = {
      aggregateType: 'VerificationRound',
      projectId: scope.projectId,
      workspaceId: scope.workspaceId,
      goalId: 'g1',
      taskId: 'n1',
      runId: 'round-1',
    };
    const throwingAdapter = makeAdapter(root, {
      qualityGate: {
        evaluatePrePrGate: async () => {
          throw new Error('gate boom');
        },
      },
    });
    const failed = await throwingAdapter.handleCorePost('verification/reverify', {
      scope,
      input: { predecessorRoundRef },
    });
    expect(failed.httpStatus).toBe(500);
    expect(failed.body).toMatchObject({ status: 'rejected', code: 'gate_error' });

    const missingAdapter = makeAdapter(root);
    const unavailable = await missingAdapter.handleCorePost('verification/reverify', {
      scope,
      input: { predecessorRoundRef },
    });
    expect(unavailable.httpStatus).toBe(503);
    expect(unavailable.body).toMatchObject({ status: 'rejected', code: 'unavailable' });
  });

  it('decisions/answer(reverify_gate) 门禁抛错时返回失败并保留待处理卡', async () => {
    const root = createTempDir('workbench-p0-decide-gate-');
    const epics = new EpicDagService();
    const dispatcher = makeDispatcher(epics);
    const roles = makeRolesService(epics, dispatcher);
    const epic = epics.createEpic({
      repoKey: root,
      title: 'Gate card target',
      mode: 'execute',
      nodes: [{ id: 'n1', title: 'Node' }],
    });
    const gate = {
      id: 'gate-1',
      ticketId: epic.id,
      prNumber: null,
      attempt: 1,
      verdict: 'retry' as const,
      k3Effects: {},
      reviewerSessionId: null,
      evidence: {},
      createdAt: new Date().toISOString(),
    };
    const qualityGate = {
      listGateRuns: (ticketId: string) => (ticketId === epic.id ? [gate] : []),
      listUnknownCallReviews: () => [],
      evaluatePrePrGate: async () => {
        throw new Error('gate boom');
      },
    };
    const adapter = makeAdapter(root, { rolesEpic: roles, qualityGate });

    const queueBefore = await adapter.handleCorePost('decisions/queue', { scope, input: {} });
    const cardsBefore = (queueBefore.body as { value: { waitingAnswer: Array<Record<string, unknown>> } }).value
      .waitingAnswer;
    const gateCard = cardsBefore.find(
      (card) => (card['source'] as { key?: string } | undefined)?.key?.startsWith('goal-cause:'),
    );
    expect(gateCard).toBeDefined();

    const answered = await adapter.handleCorePost('decisions/answer', {
      scope,
      input: {
        source: (gateCard as { source: unknown }).source,
        selection: { optionId: 'reverify_gate' },
        text: 'rerun',
      },
    });
    expect(answered.httpStatus).toBe(500);
    expect(answered.body).toMatchObject({ status: 'rejected', code: 'gate_error' });

    const queueAfter = await adapter.handleCorePost('decisions/queue', { scope, input: {} });
    const cardsAfter = (queueAfter.body as { value: { waitingAnswer: Array<Record<string, unknown>> } }).value
      .waitingAnswer;
    expect(
      cardsAfter.some(
        (card) => (card['source'] as { key?: string } | undefined)?.key === (gateCard as { source: { key: string } }).source.key,
      ),
    ).toBe(true);
  });

  it('commands/stop 真正终止整个进程组并返回 cancelled/signal，未知 ID 返回 404', async () => {
    const root = createTempDir('workbench-p0-cmd-');
    // `sh` 作为进程组组长，`sleep 5 & wait` 让真实子进程也落在同一进程组里。
    const adapter = makeAdapter(root, { command: 'sleep 5 & wait' });

    const started = await adapter.handleCorePost('commands/start', {
      scope,
      input: { checkId: 'chk-delay' },
    });
    expect(started.httpStatus).toBe(200);
    const startedValue = (started.body as { value: { commandId: string; pid: number | null } }).value;
    const commandId = startedValue.commandId;
    const pid = startedValue.pid;
    expect(typeof pid).toBe('number');

    const stopped = await adapter.handleCorePost('commands/stop', { scope, input: { commandId } });
    expect(stopped.httpStatus).toBe(200);
    expect(stopped.body).toMatchObject({ status: 'ready', value: { stopped: true, cancelled: true } });

    // 整个进程组（含后台子进程）确实已退出：process.kill(-pid, 0) 抛 ESRCH。
    let groupAlive = true;
    try {
      process.kill(-(pid as number), 0);
    } catch {
      groupAlive = false;
    }
    expect(groupAlive).toBe(false);

    const read = await adapter.handleCorePost('commands/read', { scope, input: { commandId } });
    const readValue = (read.body as { value: { state: string; cancelled: boolean; signal: string | null; timedOut: boolean } }).value;
    expect(readValue).toMatchObject({ state: 'settled', cancelled: true, timedOut: false });
    expect(readValue.signal).toBeTruthy();

    const unknown = await adapter.handleCorePost('commands/stop', {
      scope,
      input: { commandId: 'cmd-missing' },
    });
    expect(unknown.httpStatus).toBe(404);
    expect(unknown.body).toMatchObject({ status: 'rejected', code: 'not_found' });
  });

  it('queries/ask → read → cancel 共享真实对象并返回嵌套 QueryExecutionRecord，未知 ID 返回 404', async () => {
    const root = createTempDir('workbench-p0-query-');
    const adapter = makeAdapter(root);

    const asked = await adapter.handleCorePost('queries/ask', {
      scope,
      input: { sessionRef: { projectId: scope.projectId, sessionId: 's1' }, question: '为什么失败？' },
    });
    expect(asked.httpStatus).toBe(200);
    const queryId = (asked.body as { value: { queryId: string } }).value.queryId;
    expect(queryId).toBeTruthy();

    const read = await adapter.handleCorePost('queries/read', { scope, input: { queryId } });
    const value = (read.body as { value: Record<string, unknown> }).value;
    const job = value['job'] as { job: { queryJobId: string; intent: { question: string }; answerRefs: unknown[] } };
    const run = value['run'] as { run: { runId: string; startedAt: string; status: string } };
    expect(job.job.queryJobId).toBe(queryId);
    expect(job.job.intent.question).toBe('为什么失败？');
    expect(job.job.answerRefs).toEqual([]);
    expect(run.run.runId).toEqual(expect.any(String));
    expect(run.run.startedAt).toEqual(expect.any(String));
    expect(run.run.status).toBe('pending');

    // `queries/answer` 是只读快照读取：尚无答案时回 404，且不改状态。
    const noAnswer = await adapter.handleCorePost('queries/answer', { scope, input: { queryId } });
    expect(noAnswer.httpStatus).toBe(404);
    expect(noAnswer.body).toMatchObject({ status: 'rejected', code: 'not_found' });

    const cancelled = await adapter.handleCorePost('queries/cancel', { scope, input: { queryId } });
    expect((cancelled.body as { value: Record<string, unknown> }).value).toMatchObject({
      queryId,
      status: 'cancelled',
    });

    const readAfter = await adapter.handleCorePost('queries/read', { scope, input: { queryJobId: queryId } });
    const after = (readAfter.body as { value: Record<string, unknown> }).value;
    expect((after['job'] as { job: { status: string } }).job.status).toBe('closed');
    expect((after['run'] as { run: { outcome: string | null } }).run.outcome).toBe('cancelled');

    const unknownRead = await adapter.handleCorePost('queries/read', { scope, input: { queryId: 'q-missing' } });
    expect(unknownRead.httpStatus).toBe(404);
    const unknownCancel = await adapter.handleCorePost('queries/cancel', { scope, input: { queryId: 'q-missing' } });
    expect(unknownCancel.httpStatus).toBe(404);
  });

  it('内存查询状态按工作区隔离：跨工作区读取/取消回 404', async () => {
    const root = createTempDir('workbench-p0-query-scope-');
    const otherScope = { projectId: scope.projectId, workspaceId: 'other' };
    const adapter = new WorkbenchHostAdapter({
      workspaces: [
        { ...scope, root },
        { ...otherScope, root },
      ],
    });
    const asked = await adapter.handleCorePost('queries/ask', {
      scope,
      input: { sessionRef: { projectId: scope.projectId, sessionId: 's1' }, question: '隔离检查' },
    });
    const queryId = (asked.body as { value: { queryId: string } }).value.queryId;

    const crossRead = await adapter.handleCorePost('queries/read', { scope: otherScope, input: { queryId } });
    expect(crossRead.httpStatus).toBe(404);
    const crossCancel = await adapter.handleCorePost('queries/cancel', { scope: otherScope, input: { queryId } });
    expect(crossCancel.httpStatus).toBe(404);
  });

  it('workflow/driver-start 缺服务返回 503，有真实 Epic 时实时推进并同步等待态', async () => {
    const root = createTempDir('workbench-p0-driver-');
    const noService = makeAdapter(root);
    const unavailable = await noService.handleCorePost('workflow/driver-start', {
      scope,
      input: { advance: { goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: 'g-none' } } },
    });
    expect(unavailable.httpStatus).toBe(503);

    const epics = new EpicDagService();
    const dispatcher = makeDispatcher(epics);
    const roles = makeRolesService(epics, dispatcher);
    const epic = epics.createEpic({
      repoKey: root,
      title: 'Driver live goal',
      mode: 'execute',
      nodes: [{ id: 'n1', title: 'Blocked step', status: 'blocked', statusReason: 'waiting_review' }],
    });
    const adapter = makeAdapter(root, { rolesEpic: roles });

    const started = await adapter.handleCorePost('workflow/driver-start', {
      scope,
      input: { advance: { goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: epic.id } } },
    });
    expect(started.httpStatus).toBe(200);
    const driverId = (started.body as { value: { driverId: string } }).value.driverId;

    const read = await adapter.handleCorePost('workflow/driver-read', { scope, input: { driverId } });
    expect(read.httpStatus).toBe(200);
    expect((read.body as { value: Record<string, unknown> }).value).toMatchObject({
      driverId,
      goalId: epic.id,
      state: 'waiting_for_reply',
      last: { status: 'ready', value: { state: 'waiting', waitBasis: { reasons: ['waiting_review'] } } },
    });

    const waitsBefore = await adapter.handleCorePost('workflow/waits', { scope, input: { driverId } });
    expect((waitsBefore.body as { value: { waits: Array<{ taskId: string; reason: string }> } }).value.waits).toEqual([
      { taskId: 'n1', reason: 'waiting_review' },
    ]);

    // 节点完成后再次读取，必须感知最新实时状态而非冻结快照。
    epics.updateNodeStatus(epic.id, 'n1', 'done');
    const readAfter = await adapter.handleCorePost('workflow/driver-read', { scope, input: { driverId } });
    expect((readAfter.body as { value: Record<string, unknown> }).value).toMatchObject({
      driverId,
      state: 'completed',
      last: { status: 'ready', value: { state: 'done', waitBasis: { reasons: [] } } },
    });
    const waitsAfter = await adapter.handleCorePost('workflow/waits', { scope, input: { driverId } });
    expect((waitsAfter.body as { value: { waits: unknown[] } }).value.waits).toEqual([]);

    const unknown = await adapter.handleCorePost('workflow/driver-read', {
      scope,
      input: { driverId: 'driver-missing' },
    });
    expect(unknown.httpStatus).toBe(404);
  });

  it('controls/submit 对未知节点返回 404，已提交控制可被 controls/read 读回', async () => {
    const root = createTempDir('workbench-p0-control-');
    const epics = new EpicDagService();
    const dispatcher = makeDispatcher(epics);
    const roles = makeRolesService(epics, dispatcher);
    const epic = epics.createEpic({
      repoKey: root,
      title: 'Control target',
      mode: 'execute',
      nodes: [{
        id: 'known',
        title: 'Known node',
        status: 'active',
        attempts: [{
          runId: 'run-1',
          attempt: 1,
          status: 'running',
          sessionId: 'sess-known',
          startedAt: new Date().toISOString(),
          finishedAt: null,
        }],
      }],
    });
    const adapter = makeAdapter(root, { rolesEpic: roles });

    const unknown = await adapter.handleCorePost('controls/submit', {
      scope,
      input: {
        runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: epic.id, taskId: 'missing', runId: 'run-x' },
        kind: 'pause',
        reason: null,
      },
    });
    expect(unknown.httpStatus).toBe(404);
    expect(unknown.body).toMatchObject({ status: 'rejected', code: 'not_found' });

    const submitted = await adapter.handleCorePost('controls/submit', {
      scope,
      input: {
        runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: epic.id, taskId: 'known', runId: 'run-1' },
        kind: 'pause',
        reason: '人工暂停',
      },
    });
    expect(submitted.httpStatus).toBe(200);
    expect(submitted.body).toMatchObject({ status: 'committed', value: { accepted: true } });
    const intentId =
      (submitted.body as { value: { intent: { ref: { intentId: string } } } }).value.intent.ref.intentId;

    const read = await adapter.handleCorePost('controls/read', { scope, input: { intentId } });
    expect(read.httpStatus).toBe(200);
    expect((read.body as { value: Record<string, unknown> }).value).toMatchObject({
      ref: { intentId },
      kind: 'pause',
      status: 'queued',
    });

    const missingRead = await adapter.handleCorePost('controls/read', {
      scope,
      input: { intentId: 'intent-missing' },
    });
    expect(missingRead.httpStatus).toBe(404);
  });
});
