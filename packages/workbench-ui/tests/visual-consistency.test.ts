import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import { WorkbenchHostAdapter } from '@dsh-workbench/workbench-server/adapter';
import { projectWorkLinesList, projectEpicToGoalRow, projectEpicToGoalDisplay, projectEpicToTaskGraph } from '@dsh-workbench/workbench-server/adapter/project-tasks';
import { projectActivityForEpic } from '@dsh-workbench/workbench-server/adapter/project-activity';
import { emptyDiffNoteOf } from '../src/web/components/AuxPanel/queries.js';
import { adaptNav, goalCandidatesOf, railCardOf } from '../src/web/view-model/nav.js';
import { adaptTaskMap, adaptTaskMapTime, localShortAt, type TaskMapHoverRead } from '../src/web/view-model/task-map.js';
import { conversationOf, type MainRequestRead } from '../src/web/view-model/main.js';
import { lineViewOf } from '../src/web/components/LineView/line-view.js';
import { adaptDone, usageSectionOf, type DoneDeliveryRead, type DoneRunActivity } from '../src/web/view-model/done.js';
import { runStepsHeadOf } from '../src/web/view-model/run-steps.js';
import { trackModel, trackUnits, trackWindow, workLines } from '../src/web/maps/track.js';
import { trackRows } from '../src/web/pages/TaskMap/track-view.js';

const scope = { projectId: 'proj', workspaceId: 'ws' };
const startedAt = '2026-12-12T07:09:00Z';
const finishedAt = '2026-12-12T07:13:00Z';
const epic: EpicRecord = {
  id: 'g', repoKey: scope.projectId, rootTicketId: null, title: '探索', status: 'done', mode: 'execute',
  contracts: [], createdAt: startedAt, updatedAt: finishedAt,
  nodes: [{ id: 'task', title: '第二轮探索', status: 'done', dependsOn: [], ticketId: null,
    assigneeRole: 'executor', sessionId: 'worker', attempts: [
      { runId: 'r1', attempt: 1, status: 'retry', sessionId: 'earlier', startedAt, finishedAt, metrics: { inputTokens: 100, outputTokens: 15 } },
      { runId: 'r2', attempt: 2, status: 'passed', sessionId: 'worker', startedAt, finishedAt, metrics: { totalTokens: 50, inputTokens: 45, outputTokens: 5 } },
    ] }],
};
const { list, archivedRows } = projectWorkLinesList(scope, [epic], new Set());
const nav = adaptNav({ goals: { goals: [projectEpicToGoalRow(scope, epic, 1, [], 0)] },
  display: projectEpicToGoalDisplay(scope, epic, []), lines: list, archived: { rows: archivedRows } }, epic.id, scope);

it('按每轮真实时间合并跨页请求和追问，同一时刻先展示提问再展示回答', () => {
  const request = (id: string, at: string): MainRequestRead => {
    const ref = { ...scope, aggregateType: 'QueryJob' as const, queryJobId: id };
    return { requestRoot: ref, owner: null, effectiveGoalId: epic.id, rounds: [{
      ref, createdAt: at, finishedAt: at, input: id, answer: id + '回执', runRef: null, runSteps: null,
      kind: 'request', references: [], ideas: [], status: 'completed', session: null, absorbedInto: null, closeCode: null, closeMessage: null,
    }] };
  };
  const older = request('最早', startedAt);
  older.rounds.push({ ...request('追问', finishedAt).rounds[0]!, kind: 'followup' });
  const middle = request('中间', '2026-12-12T07:11:00Z');
  for (const requests of [[older, middle], [middle, older]]) {
    const rows = conversationOf([{ requests, notices: [], next: null }, { requests: [older], notices: [], next: null }], nav);
    expect(rows.map((r) => r.text)).toEqual(['最早', '最早回执', '中间', '中间回执', '追问', '追问回执']);
    expect(rows.every((r) => r.t)).toBe(true);
    expect(rows.at(-1)?.t).toBe(localShortAt(finishedAt));
  }
});

it('归档时间、工作线悬浮卡、用时和轨道采用相同的执行记录', () => {
  const row = nav.archived[0]!;
  expect(archivedRows[0]?.status.readOnly).toBe(true);
  expect(railCardOf(row).rows).toEqual(expect.arrayContaining([
    { k: '负责', v: '执行者' }, { k: '原因', v: '已完成并归档（历史记录只读）' }, { k: '最近一步', v: localShortAt(finishedAt) },
  ]));
  const start = localShortAt(startedAt);
  const view = lineViewOf({ row, archivedBucket: true, branched: false, line: null,
    record: { entries: [], acts: [], segs: [], attempt: 2, sessions: 1, first: start, last: start } });
  expect(view.facts).toContainEqual({ k: '工作记录', v: start + '–' + localShortAt(finishedAt).slice(6) });
  expect(runStepsHeadOf({ startedAt, lastAt: finishedAt, live: false, reads: 0, commands: 0,
    changedFiles: { definite: 0, possible: 0, possiblyIncomplete: false } })).toContain('用时 4 分');
  const { track, calendar } = projectActivityForEpic({ scope, epic, gateRuns: [], requests: [], from: startedAt, to: finishedAt,
    recordedTotals: () => ({ steps: 3, edits: 1 }) });
  const data = adaptTaskMapTime([track], calendar, null, [...list.rows, ...archivedRows], finishedAt);
  expect(data.rows.find((r) => r.archived)?.bars).toHaveLength(2);
  expect(calendar.totals).toMatchObject({ steps: 6, edits: 2 });
});

it('交付按运行去重累加，未上报不显示零，确认后停止提供确认动作', async () => {
  const root = await mkdtemp(join(tmpdir(), 'visual-delivery-'));
  try {
    const adapter = new WorkbenchHostAdapter({ workspaces: [{ ...scope, root }],
      rolesEpic: { listEpics: () => [epic], getEpic: () => epic } as RolesEpicService });
    const goalRef = { aggregateType: 'Goal' as const, projectId: scope.projectId, goalId: epic.id };
    const runRefs = ['r1', 'r2', 'missing'].map((runId) => ({ ...goalRef, aggregateType: 'Run' as const, runId }));
    const response = await adapter.handleCorePost('activity/runs', { scope, input: { runRefs } });
    const { runs } = (response.body as { value: { runs: DoneRunActivity[] } }).value;
    expect(usageSectionOf({ runs: [], activity: [runs[2]!] }).wired.sum).toBe('未上报');
    expect(usageSectionOf({ runs: [], activity: [...runs, runs[0]!] }).wired.sum).toBe('165 token（部分上报）');
    await adapter.handleCorePost('goals/accept-delivery', { scope, input: { goalRef } });
    const result = await adapter.handleCorePost('goals/delivery', { scope, input: { goalRef } });
    const { card } = adaptDone({ nav, aux: null, deliveryState: 'no_round', round: null, policy: null,
      changeScope: { goalRef, files: [], modules: [], counts: { files: 0, changed: 0, possible: 0 }, complete: true, sourceCursor: null },
      taskFiles: {}, taskFilesIncomplete: false, files: null, runs: [], briefs: {}, activity: runs,
      delivery: (result.body as { value: DoneDeliveryRead }).value, deliveryError: null, reports: {}, reportError: null });
    expect(card).toMatchObject({ acked: true, level: '已确认', primary: { off: true, label: '已确认' } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('优先聚焦执行中的目标，其次为最近完成的目标，且不改变原来的侧栏顺序', () => {
  const old = { updatedAt: startedAt, display: { phase: 'COMPLETED' } };
  const latest = { updatedAt: finishedAt, display: { phase: 'COMPLETED' } };
  const active = { updatedAt: startedAt, display: { phase: 'RUNNING' } };
  const goals = [old, latest];
  expect(goalCandidatesOf(goals)[0]).toBe(latest);
  expect(goalCandidatesOf([...goals, active])[0]).toBe(active);
  expect(goals[0]).toBe(old);
});

it('空 Diff 区分未提交和交付改动，只检查部分文件时说明范围', () => {
  const diff = { files: null, checkedFirst: null, rows: [] };
  const note = emptyDiffNoteOf({ list: null, diff, error: null });
  expect(note).toContain('当前工作区没有未提交的改动');
  expect(note).toContain('git show');
  expect(emptyDiffNoteOf({ list: null, diff: { ...diff, checkedFirst: 100 }, error: null })).toContain('前 100 个文件');
  expect(emptyDiffNoteOf({ list: null, diff: null, error: '读取失败' })).toBe('读取失败');
});

it('轨道合并行明确写出已结束工作线名称，且静默折叠行注明待命角色', () => {
  const twoRoundEpic: EpicRecord = {
    id: 'g-track', repoKey: scope.projectId, rootTicketId: null, title: '两轮探索', status: 'active', mode: 'execute',
    contracts: [], createdAt: '2026-12-12T08:00:00Z', updatedAt: '2026-12-12T08:40:00Z',
    nodes: [
      { id: 't1', title: '第 1 轮（阶段 1）', status: 'done', dependsOn: [], ticketId: null,
        assigneeRole: 'executor', sessionId: 'worker-r1', attempts: [
          { runId: 'run-r1', attempt: 1, status: 'passed', sessionId: 'worker-r1', startedAt: '2026-12-12T08:05:00Z', finishedAt: '2026-12-12T08:10:00Z' },
        ] },
      { id: 't2', title: '第 2 轮（阶段 2）', status: 'failed', dependsOn: ['t1'], ticketId: null,
        assigneeRole: 'executor', sessionId: 'worker-r2', attempts: [
          { runId: 'run-r2', attempt: 1, status: 'failed', sessionId: 'worker-r2', startedAt: '2026-12-12T08:20:00Z', finishedAt: '2026-12-12T08:30:00Z' },
        ] },
    ],
  };
  const projected = projectWorkLinesList(scope, [twoRoundEpic], new Set());
  const act = projectActivityForEpic({
    scope, epic: twoRoundEpic, gateRuns: [], requests: [],
    from: '2026-12-12T00:00:00Z', to: '2026-12-12T23:59:59Z',
    recordedTotals: () => ({ steps: 10, edits: 0 }),
  });
  const time = adaptTaskMapTime([act.track], act.calendar, null, [...projected.list.rows, ...projected.archivedRows], '2026-12-12T08:45:00Z');
  const std = new Map([
    ['task:t1', { id: 'task:t1', name: '第 1 轮（阶段 1）', st: 'satisfied', why: '', stageId: null, reworkCap: null }],
    ['task:t2', { id: 'task:t2', name: '第 2 轮（阶段 2）', st: 'failed', why: '', stageId: null, reworkCap: null }],
  ]);
  const M = trackModel(time);
  const WL = workLines(time, M, std);
  const U = trackUnits('role', WL, M, std, [], {});
  const Wn = trackWindow(time, M, 'today', null, null);
  const S = { map: new Map(), t: M.now, now: M.now, live: true };
  const result = trackRows({
    M, WL, U, Wn, S, std, time, by: 'role', full: true, tCur: M.now, win: 'today', day: null, cell: null,
    st: { wlArch: true, wlAttn: false, wlClosed: {}, wlSel: null, wHover: null, sel: null, relHover: null, wlSort: 0 },
  }, { current: null });
  const execLineRow = result.rows.find((r) => r.kind === 'line' && r.group === 'executor');
  const execFoldRow = result.rows.find((r) => r.kind === 'fold' && r.group === 'executor');
  expect(execLineRow?.name).toBe('第 2 轮（阶段 2） + 第 1 轮（阶段 1）（已结束）');
  expect(execFoldRow?.name).toContain('（执行者）');
});

it('adaptTaskMap 从 graph/hover 解析 duty_only 负责人为中文角色名', () => {
  const goalRow = projectEpicToGoalRow(scope, epic, 1, [], 0);
  const display = projectEpicToGoalDisplay(scope, epic, []);
  const graph = projectEpicToTaskGraph(scope, epic, []);
  const hover: TaskMapHoverRead = {
    goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: epic.id },
    groups: [],
    tasks: [{
      task: { projectId: scope.projectId, goalId: epic.id, taskId: 'task' },
      owners: [{
        key: { projectId: scope.projectId, sessionId: 'worker' },
        duty: 'executor',
        name: { source: 'duty_only', primary: 'executor', extraCount: 0, ordinal: null, tasks: [], goalRef: null, complete: true },
      }],
    }],
    modules: [],
    files: { availability: 'available', value: [], possiblyIncomplete: false, sourceCursor: null },
  } as unknown as TaskMapHoverRead;
  const adapted = adaptTaskMap({ goal: goalRow, ordinal: 1 }, graph, display, { hover });
  expect(adapted.dag.owners['task']).toBe('执行者，第 2 次尝试');
});
