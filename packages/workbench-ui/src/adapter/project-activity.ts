/**
 * `@dsh-workbench/workbench-ui` 执行活动轨迹与工作日历/时间线投影函数。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, UnknownCallReviewRecord } from '@dsh-workbench/quality-gate';
import type {
  EpicDagNode,
  EpicNodeDisposition,
  EpicNodeRun,
  EpicNodeStatus,
  EpicRecord,
  EpicStatus,
  RolesEpicService,
} from '@dsh-workbench/roles-epic';
import type {
  KnowledgeDriftReport,
  LoadedArchitectureCatalog,
  ModuleFileV1,
  SemanticFlowRecord,
  SemanticLinkRecord,
} from '@dsh-workbench/workbench-graph';
import type {
  AdoptedArchitecture,
  ModuleDefinition,
} from '../contracts/architecture-catalog.js';
import type {
  CodeGraphEdge,
  CodeGraphNode,
  ObservedCaptureRef,
} from '../contracts/architecture-inspection.js';
import type { ArchitectureObservationStateV1 } from '../contracts/architecture-observation.js';
import type {
  ArchitectureFileHitV1,
  ArchitectureFindResultV1,
  ArchitectureGroupV1,
  ArchitectureModuleHitV1,
  ArchitectureWorkScopeV1,
} from '../contracts/architecture-search.js';
import type { VersionPin } from '../contracts/core/identity.js';
import type {
  DecisionOptionV1,
  DecisionSourceV1,
  DecisionSubjectV1,
  NoticeCategoryV1,
  NoticePositionV1,
} from '../contracts/goal-decisions.js';
import type { CoreScope } from '../contracts/host-http.js';
import type { KnowledgeCommitStatus } from '../contracts/knowledge.js';
import {
  isSemanticRelation,
  type LinkEndRequestV1,
  type LinkEvidenceStoredV1,
  type LinkVerificationV1,
  type NoteAnchorV1,
  type SemanticRelationV1,
} from '../contracts/note.js';
import type {
  AcceptanceObligation,
  Disposition,
  Phase,
  PlanRevisionSnapshot,
  PlanStage,
  PlanTaskAssignment,
  RuntimeTask,
  TaskDispositionChangeV1,
} from '../contracts/plan.js';
import type { PlatformDutyV1 } from '../contracts/platform-duty.js';
import type { QueryJobRef, QueryRoundKind } from '../contracts/query-job.js';
import type { RoleLineDutyV1 } from '../contracts/role-line-duties.js';
import { ROLE_LINE_DEFAULT_LIMITS, ROLE_LINE_DUTIES } from '../contracts/role-line-duties.js';
import type { SemanticEndV1, SemanticFlowStepV1, SemanticFlowV1, SemanticLinkV1 } from '../contracts/semantic-layer.js';
import type { TaskGraph, TaskRow } from '../contracts/task-graph.js';
import type {
  LineControlV1,
  LineNameV1,
  LineOwnStateV1,
  LineRowV1,
  LineStatusV1,
  WorkLineDetailV1,
  WorkLineListV1,
} from '../contracts/work-line.js';
import type { UncommittedFileV1 } from '../contracts/workspace-files.js';

import {
  buildDefaultRoleLimits,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  gateFeedbackText,
  makeGoalRef,
  mapEpicToDisplayPhase,
  mapNodeStatusToPhase,
  MAX_LIST_FILES,
  MAX_READ_FILE_BYTES,
  nodeSummaryText,
  presetSessionId,
  sha256Hex,
  SKIP_WALK_DIRS,
  type CachedFileGraph,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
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
      bars.push({
        kind: 'run',
        runRef: {
          aggregateType: 'Run',
          projectId: scope.projectId,
          goalId: epic.id,
          runId: att.runId || `run-${epic.id}-${node.id}-${att.attempt}`,
        },
        taskId: node.id,
        sessionRef: { projectId: scope.projectId, sessionId: att.sessionId || sid },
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
          totals: {
            steps: att.status === 'passed' ? 4 : 2,
            edits: (node.claimPaths ?? []).length,
          },
          changedFiles: {
            definite: (node.claimPaths ?? []).length,
            possible: 0,
            possiblyIncomplete: false,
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
      sessions: Set<string>;
      tasks: Map<string, { goalId: string; taskId: string }>;
    }
  >();

  for (const bar of bars) {
    const startAt = String(bar.startAt);
    const ms = Date.parse(startAt);
    if (Number.isNaN(ms) || ms < fromMs - 86_400_000 || ms > toMs + 86_400_000) continue;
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
        sessions: new Set<string>(),
        tasks: new Map(),
      };
      cellMap.set(cellKey, cell);
    }

    const act = bar.activity as { totals?: { steps?: number; edits?: number } } | undefined;
    cell.steps += act?.totals?.steps ?? 1;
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
    complete: true,
    future: false,
    tasks: [...c.tasks.values()].map((t) => ({ ref: { projectId: scope.projectId, ...t } })),
    moreTasks: 0,
    sessions: [...c.sessions].map((id) => {
      const [pid, sid] = id.split('/');
      return { projectId: pid, sessionId: sid };
    }),
    moreSessions: 0,
    unknown: { runs: 0, queries: 0, checks: 0 },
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
      windows: [{ granularity, from, to }],
    },
  };
}

