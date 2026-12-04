/**
 * `@dsh-workbench/workbench-ui` 任务图、目标状态与工作线列表投影函数。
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

/** 将单个 Epic（含 Phase 与 GateRun）投影为标准 `TaskGraph`。 */
export function projectEpicToTaskGraph(
  scope: CoreScope,
  epic: EpicRecord,
  gateRuns: readonly GateRunRecord[],
): TaskGraph {
  const { projectId } = scope;
  const planRef = { aggregateType: 'PlanRevision' as const, projectId, planId: `plan-${epic.id}` };

  const rawPhases = epic.phases ?? [];
  const sortedPhases = [...rawPhases].sort((a, b) => a.order - b.order);
  const stages: PlanStage[] =
    sortedPhases.length > 0
      ? sortedPhases.map((p) => {
          const count = epic.nodes.filter((n) => n.phaseId === p.id).length;
          return {
            stageId: p.id,
            title: p.title,
            description: p.description || `阶段 #${p.order} · ${count} 个任务`,
          };
        })
      : [{ stageId: 'stage-main', title: '主执行阶段', description: '核心实现与验收' }];

  const defaultStageId = stages[0]!.stageId;
  const latestGate = gateRuns.at(-1) ?? null;
  const isDraft = epic.status === 'draft' || epic.status === 'awaiting_confirm';
  const executionIntent = isDraft ? ('plan_only' as const) : ('request_execution' as const);

  const runtimeTasks: RuntimeTask[] = [];
  const taskRows: TaskRow[] = [];
  const assignments: PlanTaskAssignment[] = [];
  const dependsOn: PlanRevisionSnapshot['executionDag']['dependsOn'] = [];
  const proposalId = `prop-${epic.id}-r${Math.max(1, epic.revision ?? 1)}`;

  for (const node of epic.nodes) {
    const stageId = node.phaseId || defaultStageId;
    const mappedPhase = mapNodeStatusToPhase(node.status);
    const taskRef = { projectId, goalId: epic.id, taskId: node.id };
    const scopeVal: RuntimeTask['scope'] = node.moduleId
      ? { kind: 'module', stageId, moduleRef: node.moduleId }
      : { kind: 'goal' };

    const plannedFiles = [...new Set((node.claimPaths ?? []).filter(Boolean))];
    const attempts = node.attempts ?? [];
    const lastAttempt = attempts.at(-1);

    // 处置语义映射到前端正交 Disposition + executionIntent：
    // - future_intent -> active + plan_only（虚框待启用未来计划）
    // - deferred / cancelled / superseded -> 对应 Disposition 与变更追踪记录
    const rawDisp: EpicNodeDisposition = node.disposition ?? 'active';
    const rowDisposition: Disposition =
      rawDisp === 'future_intent' ? 'active' : rawDisp;
    const nodeExecutionIntent =
      rawDisp === 'future_intent' ? ('plan_only' as const) : executionIntent;

    const definition: RuntimeTask = {
      taskId: node.id,
      stageId,
      title: node.title,
      requirementLevel: 'required',
      taskKind: 'work',
      disposition: rowDisposition,
      phase: mappedPhase,
      scope: scopeVal,
      executionIntent: nodeExecutionIntent,
      ...(plannedFiles.length > 0 ? { plannedFiles } : {}),
    };
    runtimeTasks.push(definition);

    // 将任务语义说明（description + acceptanceCriteria）写入 plan.assignments，供 NodeDetail 的「语义」栏渲染。
    const semanticParts: string[] = [];
    if (node.description && node.description.trim().length > 0) {
      semanticParts.push(node.description.trim());
    }
    const acList = (node.acceptanceCriteria ?? []).map((s) => s.trim()).filter(Boolean);
    if (acList.length > 0) {
      semanticParts.push(`验收标准：\n- ${acList.join('\n- ')}`);
    }
    if (semanticParts.length > 0) {
      assignments.push({
        taskId: node.id,
        role: node.assigneeRole || 'executor',
        instruction: semanticParts.join('\n\n'),
      });
    }

    const runId = lastAttempt?.runId || (node.sessionId ? `run-${epic.id}-${node.id}-${attempts.length || 1}` : null);
    const runRef = runId
      ? { aggregateType: 'Run' as const, projectId, goalId: epic.id, runId }
      : null;

    const currentAttempt =
      attempts.length > 0
        ? {
            aggregateType: 'TaskAttempt' as const,
            projectId,
            goalId: epic.id,
            taskId: node.id,
            attemptId: `att-${epic.id}-${node.id}-${attempts.length}`,
          }
        : null;

    const isEligible =
      node.status === 'ready' &&
      !isDraft &&
      rowDisposition === 'active' &&
      nodeExecutionIntent !== 'plan_only';

    const statusDetail = node.statusReason || nodeSummaryText(node);
    const phaseCause: TaskRow['phaseCause'] | undefined =
      node.status === 'paused'
        ? {
            code: 'paused_interrupted',
            detail: { kernelPaused: true },
          }
        : node.status === 'awaiting_decision'
          ? { code: 'run_outcome_unknown' }
          : node.status === 'verifying'
            ? { code: 'verification_running' }
            : undefined;

    const dispositionChange: TaskDispositionChangeV1 | undefined =
      rowDisposition !== 'active'
        ? {
            taskId: node.id,
            from: 'active',
            to: rowDisposition,
            replacedByTaskId: node.replacedByTaskId ?? null,
            traced: attempts.length > 0,
            setIn: planRef,
            proposalRef: {
              aggregateType: 'PlanProposal',
              projectId,
              workspaceId: scope.workspaceId,
              proposalId,
            },
            reason: {
              text:
                node.dispositionReason ||
                (rowDisposition === 'deferred'
                  ? '已暂缓到后续轮次处理'
                  : rowDisposition === 'superseded'
                    ? '已被新规划任务替代'
                    : '规划调整已取消'),
              sources: [],
              affectedTaskIds: node.replacedByTaskId ? [node.id, node.replacedByTaskId] : [node.id],
            },
            actor: { kind: 'human', id: 'user' },
          }
        : undefined;

    taskRows.push({
      ref: taskRef,
      definition,
      effectivePhase: mappedPhase,
      disposition: rowDisposition,
      currentAttempt,
      execution: runRef,
      eligibilityScope: 'task_state',
      eligibility: isEligible
        ? { eligible: true, reasons: [] }
        : {
            eligible: false,
            reasons: [
              isDraft || nodeExecutionIntent === 'plan_only'
                ? {
                    code: 'task_planning_only',
                    taskId: node.id,
                    message:
                      rawDisp === 'future_intent'
                        ? '未来规划任务，尚未进入当前执行'
                        : `当前处于规划草案状态 (${node.status})`,
                  }
                : {
                    code: 'task_phase_not_dispatchable',
                    taskId: node.id,
                    phase: mappedPhase,
                    blocked:
                      node.status === 'blocked' ||
                      node.status === 'paused' ||
                      node.status === 'awaiting_decision',
                    message: statusDetail || `当前状态 ${node.status}`,
                  },
            ],
          },
      relations: [],
      inputRequirements: [],
      legacyDependencies: [],
      ...(attempts.length > 0 ? { attemptOrdinal: attempts.length } : {}),
      ...(attempts.length >= 2
        ? {
            rework: {
              entries: [],
              requeueAutoCount: attempts.length - 1,
              cap: 5,
            },
          }
        : {}),
      ...(dispositionChange ? { dispositionChange } : {}),
      ...(node.status === 'failed'
        ? {
            failure: {
              category: 'execution_failed',
              summary: statusDetail || '节点执行失败',
              requeueActors: ['human', 'system'],
            } as unknown as TaskRow['failure'],
          }
        : {}),
      ...(phaseCause ? { phaseCause } : {}),
    });

    for (const depId of node.dependsOn) {
      dependsOn.push({
        taskId: node.id,
        dependsOnId: depId,
        requires: { kind: 'output-contract', label: `前置节点 ${depId}` },
      });
    }
  }

  // 若存在门控检查记录（或 Epic 已完成 / 存在节点），补充真实 Gate 节点，供 Done / TaskMap 展示门禁验收
  if (gateRuns.length > 0 || epic.status === 'done' || epic.nodes.length > 0) {
    const gateTaskId = '__epic_gate__';
    const gatePhase: Phase =
      latestGate === null
        ? epic.status === 'done'
          ? 'satisfied'
          : 'pending'
        : latestGate.verdict === 'pass'
          ? 'satisfied'
          : 'failed';
    const gateDef: RuntimeTask = {
      taskId: gateTaskId,
      stageId: stages.at(-1)!.stageId,
      title: 'Pre-PR 质量门禁检查',
      requirementLevel: 'required',
      taskKind: 'gate',
      disposition: 'active',
      phase: gatePhase,
      scope: { kind: 'goal' },
      executionIntent,
    };
    runtimeTasks.push(gateDef);
    taskRows.push({
      ref: { projectId, goalId: epic.id, taskId: gateTaskId },
      definition: gateDef,
      effectivePhase: gatePhase,
      disposition: 'active',
      currentAttempt: latestGate
        ? {
            aggregateType: 'TaskAttempt' as const,
            projectId,
            goalId: epic.id,
            taskId: gateTaskId,
            attemptId: `att-gate-${latestGate.attempt}`,
          }
        : null,
      execution: latestGate
        ? {
            aggregateType: 'Run' as const,
            projectId,
            goalId: epic.id,
            runId: latestGate.id,
          }
        : null,
      eligibilityScope: 'task_state',
      eligibility: {
        eligible: false,
        reasons: [{ code: 'task_kind_not_work', taskId: gateTaskId, taskKind: 'gate', message: '门禁自动评估' }],
      },
      relations: [],
      inputRequirements: [],
      legacyDependencies: [],
      ...(latestGate ? { attemptOrdinal: latestGate.attempt } : {}),
    });
    const nonLeaf = new Set(epic.nodes.flatMap((n) => n.dependsOn));
    for (const n of epic.nodes) {
      if (!nonLeaf.has(n.id)) {
        dependsOn.push({
          taskId: gateTaskId,
          dependsOnId: n.id,
          requires: { kind: 'gate-result', label: '前置实现交付' },
        });
      }
    }
  }

  const workTaskIds = epic.nodes.map((n) => n.id);
  const obligations: AcceptanceObligation[] = [
    {
      obligationId: `obl-${epic.id}-core`,
      title: `${epic.title} 交付与测试门禁`,
      requirementLevel: 'required',
      taskIds: workTaskIds.length > 0 ? [...workTaskIds, '__epic_gate__'] : ['__epic_gate__'],
      verificationRequirements: [
        {
          requirementId: `req-${epic.id}-gate`,
          requirementLevel: 'required',
          kind: 'command',
          description: '运行工作区构建与自动化测试并无严重架构漂移',
        },
      ],
    },
  ];

  const planSnapshot: PlanRevisionSnapshot & { acceptedAt?: string; assignments?: PlanTaskAssignment[] } = {
    schemaVersion: 2,
    planId: planRef.planId,
    planRevision: Math.max(1, epic.revision ?? 1),
    goalId: epic.id,
    stages,
    tasks: runtimeTasks,
    ...(assignments.length > 0 ? { assignments } : {}),
    obligations,
    taskHierarchy: { parentOf: [] },
    executionDag: { dependsOn },
    ref: planRef,
    planHash: sha256Hex(`${epic.id}:${epic.revision ?? 1}:${epic.nodes.map((n) => n.id).join(',')}`),
    acceptedBy: { kind: 'human', actorId: 'user' },
    acceptedAt: epic.updatedAt,
  } as unknown as PlanRevisionSnapshot & { acceptedAt?: string; assignments?: PlanTaskAssignment[] };

  return {
    plan: planSnapshot,
    tasks: taskRows,
    sourceCursor: cursorFromIso(epic.updatedAt) as unknown as TaskGraph['sourceCursor'],
  };
}

/** 构造 `goals/list` 的单行投影。 */
export function projectEpicToGoalRow(
  scope: CoreScope,
  epic: EpicRecord,
  ordinal: number,
  gateRuns: readonly GateRunRecord[],
  order: number,
) {
  const phase = mapEpicToDisplayPhase(epic, gateRuns);
  const objective = epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title;
  const rev = Math.max(1, epic.revision ?? 1);
  return {
    ref: makeGoalRef(scope.projectId, epic.id),
    ordinal,
    revision: rev,
    objective,
    autonomy: 'after_plan_confirmation' as const,
    order,
    waitForGoalRef: null,
    followsCompletedGoal: null,
    activePlanRevision: epic.status === 'draft' || epic.status === 'awaiting_confirm' ? null : rev,
    workspaceRef: { aggregateType: 'Workspace' as const, projectId: scope.projectId, workspaceId: scope.workspaceId },
    display: { phase },
    createdAt: epic.createdAt,
    updatedAt: epic.updatedAt,
  };
}

/** 构造 `goals/display` 的完整展示载荷。 */
export function projectEpicToGoalDisplay(
  scope: CoreScope,
  epic: EpicRecord,
  gateRuns: readonly GateRunRecord[],
) {
  const phase = mapEpicToDisplayPhase(epic, gateRuns);
  const runningNodes = epic.nodes.filter((n) => n.status === 'active');
  const latestGate = gateRuns.at(-1) ?? null;
  const causes: Array<Record<string, unknown>> = [];
  if (phase === 'PLANNING') {
    causes.push({ code: 'awaiting_plan_confirmation', reason: '草案已提交，等待你确认并开始派工' });
  } else if (phase === 'FAILED' && latestGate && latestGate.verdict !== 'pass') {
    causes.push({ code: 'gate_needs_fix', reason: gateFeedbackText(latestGate) });
  } else if (phase === 'BLOCKED') {
    causes.push({ code: 'task_blocked', reason: '存在阻塞节点或等待人工决定' });
  }

  return {
    goal: {
      ref: makeGoalRef(scope.projectId, epic.id),
      objective: epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title,
      revision: Math.max(1, epic.revision ?? 1),
    },
    display: {
      phase,
      causes,
      runStops: [],
      liveRuns: runningNodes.map((n) => ({
        projectId: scope.projectId,
        goalId: epic.id,
        runId: n.attempts?.at(-1)?.runId || `run-${epic.id}-${n.id}-${Math.max(1, n.attempts?.length ?? 1)}`,
      })),
      resumePending: [],
      reentryFailures: [],
      continuedFrom: null,
      followsCompletedGoal: null,
      succeededBy: [],
      queuePosition: null,
    },
  };
}

/** 构造空原因对象（符合 `LineReasonV1` 规范）。 */
function makeLineStatus(
  own: LineOwnStateV1,
  bucket: 'working' | 'standby' | 'archived',
  code: LineStatusV1['ownReason']['code'],
  attentionCode?: 'decide' | 'failed' | 'blocked',
): LineStatusV1 {
  const counts = { decide: 0, failed: 0, blocked: 0, unknown: 0 };
  if (attentionCode) counts[attentionCode] = 1;
  return {
    own,
    ownReason: { code, params: {}, refs: [] },
    attention: attentionCode
      ? { code: attentionCode, reason: { code: 'card', params: {}, refs: [] } }
      : null,
    attentionCounts: counts,
    attentionComplete: true,
    doneEvidence: bucket === 'archived' ? 'complete' : 'not_applicable',
    partialParts: [],
    markers: [],
    bucket,
    archivedTag: bucket === 'archived' ? 'done' : null,
    readOnly: false,
  };
}

/**
 * 将 `RolesEpicService` 的 5 个固定预设角色与活跃/已归档 Epic 节点工作线投影为 `WorkLineListV1` 与 `archivedRows`。
 */
export function projectWorkLinesList(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  pinnedSessions: ReadonlySet<string>,
  rolesEpic?: RolesEpicService,
): { list: WorkLineListV1; archivedRows: LineRowV1[]; detailsBySessionId: Map<string, WorkLineDetailV1> } {
  const rows: LineRowV1[] = [];
  const archivedRows: LineRowV1[] = [];
  const detailsBySessionId = new Map<string, WorkLineDetailV1>();
  const nowIso = new Date().toISOString();

  const activeEpics = epics.filter((e) => e.status === 'active' || e.status === 'draft' || e.status === 'awaiting_confirm');
  const primaryGoal = activeEpics[0] ?? epics[0] ?? null;

  const baseDuties: PlatformDutyV1[] = ['secretary', 'adviser', 'scribe', 'reviewer', 'executor'];
  for (const duty of baseDuties) {
    const sessionId = presetSessionId(duty);
    const key = { projectId: scope.projectId, sessionId };
    const matchedRunningNodes = epics.flatMap((epic) =>
      epic.nodes
        .filter((n) => n.status === 'active' && dutyForRoleName(n.assigneeRole) === duty)
        .map((n) => ({ epic, node: n })),
    );

    const isWorking = matchedRunningNodes.length > 0;
    const firstMatch = matchedRunningNodes[0] ?? null;
    const ownState: LineOwnStateV1 = isWorking ? 'working' : 'standby';
    const status = makeLineStatus(
      ownState,
      isWorking ? 'working' : 'standby',
      isWorking ? 'running_task' : 'idle',
    );

    const name: LineNameV1 =
      duty === 'secretary'
        ? {
            source: 'secretary_ordinal',
            primary: '秘书',
            extraCount: 0,
            ordinal: 1,
            tasks: [],
            goalRef: primaryGoal ? makeGoalRef(scope.projectId, primaryGoal.id) : null,
            complete: true,
          }
        : {
            source: firstMatch ? 'running_task' : 'duty_only',
            primary: firstMatch ? firstMatch.node.title : duty,
            extraCount: Math.max(0, matchedRunningNodes.length - 1),
            ordinal: null,
            tasks: matchedRunningNodes.map((m) => ({
              projectId: scope.projectId,
              goalId: m.epic.id,
              taskId: m.node.id,
            })),
            goalRef: firstMatch
              ? makeGoalRef(scope.projectId, firstMatch.epic.id)
              : primaryGoal
                ? makeGoalRef(scope.projectId, primaryGoal.id)
                : null,
            complete: true,
          };

    const responsibleNow = matchedRunningNodes.map((m) => ({
      task: { projectId: scope.projectId, goalId: m.epic.id, taskId: m.node.id },
      title: m.node.title,
      phase: mapNodeStatusToPhase(m.node.status),
      disposition: 'active' as const,
      phaseCause: null,
      attention: null,
    }));

    const firstRunRef = firstMatch
      ? {
          aggregateType: 'Run' as const,
          projectId: scope.projectId,
          goalId: firstMatch.epic.id,
          runId:
            firstMatch.node.attempts?.at(-1)?.runId ||
            `run-${firstMatch.epic.id}-${firstMatch.node.id}-${Math.max(1, firstMatch.node.attempts?.length ?? 1)}`,
        }
      : undefined;

    const controls: LineControlV1[] = [
      {
        kind: 'ask',
        availability: 'available',
        reason: null,
        reasonCode: null,
        route: 'messages/send',
        target: { sessionRef: key },
        pins: [],
      },
      {
        kind: 'pause',
        availability: firstRunRef ? 'available' : 'unavailable',
        reason: firstRunRef ? null : '当前没有运行中的任务',
        reasonCode: firstRunRef ? null : 'invalid',
        route: 'controls/submit',
        target: firstRunRef ? { runRef: firstRunRef, sessionRef: key } : { sessionRef: key },
        pins: [],
      },
      {
        kind: 'cancel',
        availability: firstRunRef ? 'available' : 'unavailable',
        reason: firstRunRef ? null : '当前没有运行中的任务',
        reasonCode: firstRunRef ? null : 'invalid',
        route: 'controls/submit',
        target: firstRunRef ? { runRef: firstRunRef, sessionRef: key } : { sessionRef: key },
        pins: [],
      },
    ];

    const presetDesc =
      rolesEpic?.presets?.find((p) => dutyForRoleName(p.id) === duty)?.id ?? `dsh-workbench-${duty}`;

    const row: LineRowV1 = {
      key,
      duty,
      name,
      status,
      runningCap: null,
      responsibleNow,
      doneTasks: { tasks: [], omitted: { status: 'exact', value: 0 } },
      retired: null,
      groups: {
        duty,
        module: firstMatch?.node.moduleId
          ? { projectId: scope.projectId, moduleId: firstMatch.node.moduleId }
          : null,
        task: firstMatch
          ? { projectId: scope.projectId, goalId: firstMatch.epic.id, taskId: firstMatch.node.id }
          : null,
        alsoMaintains: [],
      },
      sessionCount: { status: 'exact', value: 1 },
      chainSessions: [key],
      pinned: pinnedSessions.has(sessionId),
      pinnedBy: [],
      lastActivityAt: primaryGoal?.updatedAt ?? nowIso,
      sortKey: `${isWorking ? '0' : '1'}-${duty}-${presetDesc}`,
      wokenBy: null,
      controls,
      problem: null,
    };
    rows.push(row);
    detailsBySessionId.set(sessionId, {
      kind: 'line',
      row,
      chain: [
        {
          session: key,
          provenance: null,
          lifecycle: 'active',
          health: 'available',
          healthConclusion: null,
          createdAt: primaryGoal?.createdAt ?? nowIso,
          archivedAt: null,
          responsibleOpen: responsibleNow.map((r) => r.task),
        },
      ],
      omitted: { status: 'exact', value: 0 },
      attentionAll: [],
      responsibility: responsibleNow.length > 0 ? 'has_responsibility' : 'none',
      gateChecks: [],
      sourceCursor: cursorFromIso(nowIso) as unknown as WorkLineDetailV1['sourceCursor'],
    });
  }

  // 为拥有显式 sessionId / lineRef 的 Epic 节点额外投影具体执行工作线
  const seenSessions = new Set(rows.map((r) => r.key.sessionId));
  for (const epic of epics) {
    for (const node of epic.nodes) {
      const sid = node.sessionId || node.lineRef;
      if (!sid || seenSessions.has(sid)) continue;
      seenSessions.add(sid);
      const key = { projectId: scope.projectId, sessionId: sid };
      const duty = dutyForRoleName(node.assigneeRole);
      const isWorking = node.status === 'active';
      const isDone = node.status === 'done';
      const own: LineOwnStateV1 = isWorking
        ? 'working'
        : node.status === 'blocked'
          ? 'paused'
          : isDone
            ? 'done'
            : 'standby';
      const bucket = isWorking ? 'working' : isDone ? 'archived' : 'standby';
      const attentionCode = node.status === 'failed' ? 'failed' : node.status === 'blocked' ? 'blocked' : undefined;
      const status = makeLineStatus(
        own,
        bucket,
        isWorking ? 'running_task' : isDone ? 'done_tasks' : 'idle',
        attentionCode,
      );
      const taskTriple = { projectId: scope.projectId, goalId: epic.id, taskId: node.id };
      const attempts = node.attempts ?? [];
      const lastAttempt = attempts.at(-1);
      const runRef = {
        aggregateType: 'Run' as const,
        projectId: scope.projectId,
        goalId: epic.id,
        runId: lastAttempt?.runId || `run-${epic.id}-${node.id}-${Math.max(1, attempts.length)}`,
      };
      const row: LineRowV1 = {
        key,
        duty,
        name: {
          source: 'running_task',
          primary: node.title,
          extraCount: 0,
          ordinal: null,
          tasks: [taskTriple],
          goalRef: makeGoalRef(scope.projectId, epic.id),
          complete: true,
        },
        status,
        runningCap: null,
        responsibleNow: isDone
          ? []
          : [
              {
                task: taskTriple,
                title: node.title,
                phase: mapNodeStatusToPhase(node.status),
                disposition: 'active',
                phaseCause: null,
                attention: attentionCode ?? null,
              },
            ],
        doneTasks: {
          tasks: isDone
            ? [
                {
                  task: taskTriple,
                  title: node.title,
                  phase: 'satisfied',
                  disposition: 'active',
                  phaseCause: null,
                  attention: null,
                },
              ]
            : [],
          omitted: { status: 'exact', value: 0 },
        },
        retired: null,
        groups: {
          duty,
          module: node.moduleId ? { projectId: scope.projectId, moduleId: node.moduleId } : null,
          task: taskTriple,
          alsoMaintains: [],
        },
        sessionCount: { status: 'exact', value: Math.max(1, attempts.length) },
        chainSessions: [key],
        pinned: pinnedSessions.has(sid),
        pinnedBy: [],
        lastActivityAt: lastAttempt?.finishedAt ?? lastAttempt?.startedAt ?? epic.updatedAt,
        sortKey: `${bucket === 'working' ? '0' : '1'}-${sid}`,
        wokenBy: null,
        controls: [
          {
            kind: 'ask',
            availability: 'available',
            reason: null,
            reasonCode: null,
            route: 'messages/send',
            target: { sessionRef: key },
            pins: [],
          },
          {
            kind: 'pause',
            availability: isWorking ? 'available' : 'unavailable',
            reason: isWorking ? null : '当前未在执行中',
            reasonCode: isWorking ? null : 'invalid',
            route: 'controls/submit',
            target: { runRef, sessionRef: key },
            pins: [],
          },
          {
            kind: 'cancel',
            availability: isWorking ? 'available' : 'unavailable',
            reason: isWorking ? null : '当前未在执行中',
            reasonCode: isWorking ? null : 'invalid',
            route: 'controls/submit',
            target: { runRef, sessionRef: key },
            pins: [],
          },
        ],
        problem: null,
      };
      if (bucket !== 'archived') {
        rows.push(row);
      } else {
        archivedRows.push(row);
      }
      detailsBySessionId.set(sid, {
        kind: 'line',
        row,
        chain: [
          {
            session: key,
            provenance: null,
            lifecycle: bucket === 'archived' ? 'archived' : 'active',
            health: 'available',
            healthConclusion: null,
            createdAt: attempts[0]?.startedAt ?? epic.createdAt,
            archivedAt: isDone ? lastAttempt?.finishedAt ?? epic.updatedAt : null,
            responsibleOpen: row.responsibleNow.map((t) => t.task),
          },
        ],
        omitted: { status: 'exact', value: 0 },
        attentionAll: [],
        responsibility: row.responsibleNow.length > 0 ? 'has_responsibility' : 'none',
        gateChecks: [],
        sourceCursor: cursorFromIso(epic.updatedAt) as unknown as WorkLineDetailV1['sourceCursor'],
      });
    }
  }

  // 已归档工作线按 lastActivityAt 降序、再按 sessionId 升序稳定排序，保证分页游标切片确定。
  archivedRows.sort((a, b) => {
    const timeA = Date.parse(a.lastActivityAt);
    const timeB = Date.parse(b.lastActivityAt);
    const validA = Number.isFinite(timeA);
    const validB = Number.isFinite(timeB);
    if (validA && validB && timeA !== timeB) {
      return timeB - timeA;
    }
    if (validA !== validB) {
      return validB ? 1 : -1;
    }
    if (a.lastActivityAt !== b.lastActivityAt) {
      return a.lastActivityAt < b.lastActivityAt ? 1 : -1;
    }
    if (a.key.sessionId !== b.key.sessionId) {
      return a.key.sessionId < b.key.sessionId ? -1 : 1;
    }
    return 0;
  });

  const workingCount = rows.filter((r) => r.status.bucket === 'working').length;
  const standbyCount = rows.filter((r) => r.status.bucket === 'standby').length;
  // 当前工作台仅投影本仓库 Epic DAG 中的已完成节点工作线，counts.archived 与 lines/archived 列表保持一致，
  // 确保前端 Rail 与 TaskMap 时间线（track-view.ts）在 0 条与 N 条时都能准确展示。
  const archivedCount = archivedRows.length;

  return {
    list: {
      rows,
      counts: {
        working: { status: 'exact', value: workingCount },
        standby: { status: 'exact', value: standbyCount },
        archived: {
          status: 'exact',
          value: archivedCount,
          asOf: cursorFromIso(nowIso) as unknown as WorkLineListV1['counts']['archived']['asOf'],
        },
      },
      legacyUnchecked: { status: 'exact', value: 0 },
      attentionComplete: true,
      attentionProblem: null,
      readWindow: {
        from: cursorFromIso(nowIso) as unknown as WorkLineListV1['readWindow']['from'],
        to: cursorFromIso(nowIso) as unknown as WorkLineListV1['readWindow']['to'],
      },
    },
    archivedRows,
    detailsBySessionId,
  };
}

