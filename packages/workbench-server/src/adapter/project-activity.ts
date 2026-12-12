/**
 * `@dsh-workbench/workbench-server` 执行活动轨迹与工作日历/时间线投影函数。
 */
import type { GateRunRecord } from '@dsh-workbench/quality-gate';
import type { EpicNodeRun, EpicRecord } from '@dsh-workbench/roles-epic';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import {
  dutyForRoleName,
  presetSessionId,
  type UiRequestThread,
} from './shared.js';

/** 将 `EpicNodeRun` 映射为时间轴展示结果字符串。 */
function outcomeWordForRun(run: EpicNodeRun): string {
  if (run.status === 'running') return 'running';
  if (run.status === 'passed') return 'completed';
  if (run.status === 'cancelled') return 'cancelled';
  return 'failed';
}

/**
 * 构建 `activity/track`（时间轴甘特条）与 `activity/calendar`（小时/天格子）。
 */
export function projectActivityForEpic(params: {
  scope: CoreScope;
  epic: EpicRecord;
  gateRuns: readonly GateRunRecord[];
  requests: readonly UiRequestThread[];
  from: string;
  to: string;
  recordedTotals?: (runId: string, root: string) => { steps: number; edits: number } | null;
  granularity?: 'hour' | 'day';
}) {
  const { scope, epic, gateRuns, requests, from, to, granularity = 'hour' } = params;
  const fromMs = Number.isFinite(Date.parse(from)) ? Date.parse(from) : Date.now() - 86_400_000;
  const toMs = Number.isFinite(Date.parse(to)) ? Date.parse(to) : Date.now() + 3_600_000;
  const bars: Array<Record<string, unknown>> = [];

  for (const node of epic.nodes) {
    const sid = node.sessionId || node.lineRef || presetSessionId(dutyForRoleName(node.assigneeRole));
    const storedAttempts = node.attempts ?? [];
    const fallbackRuns: EpicNodeRun[] =
      storedAttempts.length > 0
        ? storedAttempts
        : node.status === 'active' || node.status === 'done' || node.status === 'failed'
          ? [
              {
                runId: `run-${epic.id}-${node.id}-1`,
                attempt: 1,
                sessionId: sid,
                startedAt: epic.createdAt,
                finishedAt: node.status === 'active' ? null : epic.updatedAt,
                status:
                  node.status === 'active'
                    ? 'running'
                    : node.status === 'failed'
                      ? 'failed'
                      : 'passed',
                summary: undefined,
              },
            ]
          : [];

    for (const att of fallbackRuns) {
      const startMs = Date.parse(att.startedAt);
      if (Number.isNaN(startMs)) continue;
      const totals = params.recordedTotals?.(att.runId, node.workspaceRoot ?? '');
      bars.push({
        kind: 'run',
        runRef: {
          aggregateType: 'Run',
          projectId: scope.projectId,
          goalId: epic.id,
          runId: att.runId || `run-${epic.id}-${node.id}-${att.attempt}`,
        },
        taskId: node.id,
        sessionRef: { projectId: scope.projectId, sessionId: node.sessionId || node.lineRef || att.sessionId || sid },
        startAt: att.startedAt,
        endAt: att.finishedAt,
        result: outcomeWordForRun(att),
        reason: att.summary ?? '',
        via: 'dispatch',
        pauses: [],
        attempt: {
          via: 'dispatch',
          ordinal: att.attempt,
          requeue: null,
        },
        activity: {
          totals: totals ?? { steps: 0, edits: 0 },
          complete: totals != null,
          changedFiles: {
            definite: totals?.edits ?? 0,
            possible: 0,
            possiblyIncomplete: totals == null,
          },
        },
      });
    }
  }

  for (const gate of gateRuns) {
    bars.push({
      kind: 'check',
      roundRef: {
        aggregateType: 'VerificationRound',
        projectId: scope.projectId,
        goalId: epic.id,
        roundId: gate.id,
      },
      taskId: '__epic_gate__',
      ordinal: gate.attempt,
      checksBegun: 1,
      ownerSessionRefs: [{ projectId: scope.projectId, sessionId: presetSessionId('reviewer') }],
      sessionRef: { projectId: scope.projectId, sessionId: presetSessionId('reviewer') },
      startAt: gate.createdAt,
      endAt: gate.createdAt,
      result: gate.verdict === 'pass' ? 'PASS' : 'FAIL',
    });
  }

  for (const req of requests) {
    if (req.goalId !== null && req.goalId !== epic.id) continue;
    for (const r of req.rounds) {
      bars.push({
        kind: 'query',
        queryRunRef: {
          aggregateType: 'QueryRun',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId: r.queryJobId,
          runId: r.runId,
        },
        sessionRef: { projectId: scope.projectId, sessionId: r.sessionId },
        startAt: r.createdAt,
        endAt: r.finishedAt ?? r.createdAt,
        result: r.answer ? 'completed' : 'running',
        via: 'direct',
        activity: { totals: { steps: 1, edits: 0 } },
      });
    }
  }

  const cellMap = new Map<
    string,
    {
      localDate: string;
      localHour?: number;
      startAt: string;
      endAt: string;
      steps: number;
      edits: number;
      checks: number;
      unknownRuns: number;
      sessions: Set<string>;
      tasks: Map<string, { goalId: string; taskId: string }>;
    }
  >();

  for (const bar of bars) {
    const startAt = String(bar.startAt);
    const ms = Date.parse(startAt);
    if (Number.isNaN(ms) || ms < fromMs || ms >= toMs) continue;
    const d = new Date(ms);
    const localDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const localHour = granularity === 'hour' ? d.getHours() : undefined;
    const cellKey = localHour !== undefined ? `${localDate}#${localHour}` : localDate;

    let cell = cellMap.get(cellKey);
    if (!cell) {
      const slotStart =
        localHour !== undefined
          ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), localHour, 0, 0)
          : new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0);
      const slotEnd = new Date(slotStart.getTime() + (localHour !== undefined ? 3_600_000 : 86_400_000));
      cell = {
        localDate,
        ...(localHour !== undefined ? { localHour } : {}),
        startAt: slotStart.toISOString(),
        endAt: slotEnd.toISOString(),
        steps: 0,
        edits: 0,
        checks: 0,
        unknownRuns: 0,
        sessions: new Set<string>(),
        tasks: new Map(),
      };
      cellMap.set(cellKey, cell);
    }

    const act = bar.activity as { complete?: boolean; totals?: { steps?: number; edits?: number } } | undefined;
    if (act?.complete === false) cell.unknownRuns += 1;
    cell.steps += act?.totals?.steps ?? 0;
    cell.edits += act?.totals?.edits ?? 0;
    if (bar.kind === 'check') cell.checks += 1;
    const sr = bar.sessionRef as { projectId: string; sessionId: string } | undefined;
    if (sr?.sessionId) cell.sessions.add(`${sr.projectId}/${sr.sessionId}`);
    if (typeof bar.taskId === 'string' && bar.taskId) {
      cell.tasks.set(bar.taskId, { goalId: epic.id, taskId: bar.taskId });
    }
  }

  const cells = [...cellMap.values()].map((c) => ({
    localDate: c.localDate,
    ...(c.localHour !== undefined ? { localHour: c.localHour } : {}),
    startAt: c.startAt,
    endAt: c.endAt,
    steps: c.steps,
    edits: c.edits,
    checks: c.checks,
    complete: c.unknownRuns === 0,
    future: false,
    tasks: [...c.tasks.values()].map((t) => ({ ref: { projectId: scope.projectId, ...t } })),
    moreTasks: 0,
    sessions: [...c.sessions].map((id) => {
      const [pid, sid] = id.split('/');
      return { projectId: pid, sessionId: sid };
    }),
    moreSessions: 0,
    uncountedRuns: c.unknownRuns,
    unknown: { runs: c.unknownRuns, queries: 0, checks: 0 },
  }));

  return {
    track: {
      bars,
      hostRestarts: [],
      queriesIncluded: true,
      from,
      to,
      next: null,
      unplaced: { runs: 0, rounds: 0, gateRounds: 0 },
    },
    calendar: {
      granularity,
      cells,
      totals: {
        steps: cells.reduce((sum, cell) => sum + cell.steps, 0),
        edits: cells.reduce((sum, cell) => sum + cell.edits, 0),
        checks: cells.reduce((sum, cell) => sum + cell.checks, 0),
        complete: cells.every((cell) => cell.complete),
      },
      windows: [{ granularity, from, to }],
    },
  };
}

