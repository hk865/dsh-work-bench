/**
 * M4 宿主适配器的纯投影辅助函数与工作区 git/文件操作封装。
 *
 * 将 `@dsh-workbench/*` 领域对象（EpicRecord、LoadedArchitectureCatalog、
 * GateRunRecord、KnowledgeDriftReport、角色预设等）精确投影为前端 React 19 UI
 * 消费的标准化 DTO，同时提供受工作区边界保护的 git diff 与文件读写工具。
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
} from './contracts/architecture-catalog.js';
import type {
  CodeGraphEdge,
  CodeGraphNode,
  ObservedCaptureRef,
} from './contracts/architecture-inspection.js';
import type { ArchitectureObservationStateV1 } from './contracts/architecture-observation.js';
import type {
  ArchitectureFileHitV1,
  ArchitectureFindResultV1,
  ArchitectureGroupV1,
  ArchitectureModuleHitV1,
  ArchitectureWorkScopeV1,
} from './contracts/architecture-search.js';
import type { VersionPin } from './contracts/core/identity.js';
import type {
  DecisionOptionV1,
  DecisionSourceV1,
  DecisionSubjectV1,
  NoticeCategoryV1,
  NoticePositionV1,
} from './contracts/goal-decisions.js';
import type { CoreScope } from './contracts/host-http.js';
import type { KnowledgeCommitStatus } from './contracts/knowledge.js';
import {
  isSemanticRelation,
  type LinkEndRequestV1,
  type LinkEvidenceStoredV1,
  type LinkVerificationV1,
  type NoteAnchorV1,
  type SemanticRelationV1,
} from './contracts/note.js';
import type {
  AcceptanceObligation,
  Disposition,
  Phase,
  PlanRevisionSnapshot,
  PlanStage,
  PlanTaskAssignment,
  RuntimeTask,
  TaskDispositionChangeV1,
} from './contracts/plan.js';
import type { PlatformDutyV1 } from './contracts/platform-duty.js';
import type { QueryJobRef, QueryRoundKind } from './contracts/query-job.js';
import type { RoleLineDutyV1 } from './contracts/role-line-duties.js';
import { ROLE_LINE_DEFAULT_LIMITS, ROLE_LINE_DUTIES } from './contracts/role-line-duties.js';
import type { SemanticEndV1, SemanticFlowStepV1, SemanticFlowV1, SemanticLinkV1 } from './contracts/semantic-layer.js';
import type { TaskGraph, TaskRow } from './contracts/task-graph.js';
import type {
  LineControlV1,
  LineNameV1,
  LineOwnStateV1,
  LineRowV1,
  LineStatusV1,
  WorkLineDetailV1,
  WorkLineListV1,
} from './contracts/work-line.js';
import type { UncommittedFileV1 } from './contracts/workspace-files.js';

const execFileAsync = promisify(execFile);

/** 最大工作区文件扫描数量与单文件读取上限（512 KiB）。 */
const MAX_LIST_FILES = 1200;
const MAX_READ_FILE_BYTES = 512 * 1024;
const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'dist', '.turbo', '.vite', '.next']);

/** 注册到适配器中的工作区描述符。 */
export interface WorkspaceRegistration {
  projectId: string;
  workspaceId: string;
  name: string;
  root: string;
  revision: number;
  writeAllowed: boolean;
  commandsAllowed: boolean;
  knowledgeLocalOnly: boolean;
  checks: Array<{ checkId: string; command: string; taskIds: 'all' | string[] }>;
  checkApprovals: Array<{ checkId: string }>;
  withdrawnChecks: Array<{ checkId: string; withdrawnAt: string }>;
}

/** 缓存在适配器中的观测文件依赖图快照。 */
export interface CachedFileGraph {
  graph: ProjectFileGraphV1;
  capturedAt: string;
}

/** 内存/本地态中的一次对话请求轮次。 */
export interface UiRequestRound {
  queryJobId: string;
  runId: string;
  kind: QueryRoundKind;
  input: string;
  answer: string | null;
  ideas: Array<{ title: string; detail: string }>;
  selectedIdeaIndex: number | null;
  goalCardDrafts: Array<{
    index: number;
    draft: { objective: string; completion: string[]; autonomy: 'every_step' | 'after_plan_confirmation' };
    confirmedGoalRef: { aggregateType: 'Goal'; projectId: string; goalId: string } | null;
  }>;
  sessionId: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  references: Array<{ path: string; startLine: number | null; endLine: number | null; snapshot: string | null }>;
}

/** 一次完整对话请求树（Main / Plan 页消费）。 */
export interface UiRequestThread {
  requestId: string;
  goalId: string | null;
  ownerSessionId: string;
  rounds: UiRequestRound[];
  createdAt: string;
}

/** 工作台局部自治规则与设置状态（不新增第 7 张 SQLite 表）。 */
export interface UiRuleRecord {
  ruleId: string;
  revision: number;
  actions: readonly string[];
  scope: readonly ({ kind: 'project' } | { kind: 'goal'; goalRef: { projectId: string; goalId: string } })[];
  limits: { open?: Partial<Record<RoleLineDutyV1, number>> } | null;
  expiresAt: string | null;
  approvedFrom: null;
  state: 'active' | 'revoked';
}

export interface UiCommandRun {
  commandId: string;
  checkId: string;
  command: string;
  cwd: string;
  state: 'running' | 'stopping' | 'settled';
  stdout: string;
  stderr: string;
  exitCode: number | null;
  startedAt: string;
  executionMs: number | null;
}

/** 生成稳定短 SHA-256 哈希串。 */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 提取门控记录可读摘要（`GateRunRecord.evidence.feedback` 或回退 verdict 文案）。 */
export function gateFeedbackText(gate: GateRunRecord): string {
  const fb = gate.evidence?.feedback;
  if (typeof fb === 'string' && fb.trim().length > 0) return fb;
  return `门禁结论：${gate.verdict}`;
}

/** 提取节点最后一次尝试的摘要信息。 */
export function nodeSummaryText(node: EpicDagNode): string {
  const attempts = node.attempts ?? [];
  const last = attempts.at(-1);
  return last?.summary?.trim() || '';
}

/** 构造提交游标标签。 */
export function cursorFromIso(iso: string): { kind: 'timestamp'; value: string } {
  return { kind: 'timestamp', value: iso };
}

/** 将 RoleKind / RolePreset 映射到前端统一工作线职责枚举 `PlatformDutyV1`（注意参谋用 `adviser`）。 */
export function dutyForRoleName(roleOrPreset: string | undefined): PlatformDutyV1 {
  const normalized = (roleOrPreset ?? '').toLowerCase();
  if (normalized.includes('secretary')) return 'secretary';
  if (normalized.includes('advisor') || normalized.includes('adviser')) return 'adviser';
  if (normalized.includes('scribe')) return 'scribe';
  if (normalized.includes('reviewer')) return 'reviewer';
  return 'executor';
}

/** 返回预设角色对应的固定工作线 SessionId。 */
export function presetSessionId(duty: PlatformDutyV1): string {
  return `role-${duty}-head`;
}

/** 角色中文显示名。 */
export function dutyTitleCn(duty: PlatformDutyV1): string {
  switch (duty) {
    case 'secretary':
      return '秘书';
    case 'adviser':
      return '参谋';
    case 'scribe':
      return '书记员';
    case 'reviewer':
      return '审阅者';
    case 'executor':
      return '执行者';
  }
}

/** 将 M3 `EpicStatus` (`'draft' | 'awaiting_confirm' | 'active' | 'done' | 'cancelled'`) 映射为 UI 规范展示阶段。 */
export function mapEpicToDisplayPhase(
  epic: EpicRecord,
  gateRuns: readonly GateRunRecord[],
): 'PLANNING' | 'RUNNING' | 'BLOCKED' | 'FAILED' | 'COMPLETED' | 'CANCELLED' {
  if (epic.status === 'cancelled') return 'CANCELLED';
  if (epic.status === 'done') return 'COMPLETED';
  if (epic.status === 'draft' || epic.status === 'awaiting_confirm') return 'PLANNING';
  const latestGate = gateRuns.at(-1);
  if (latestGate && (latestGate.verdict === 'escalated' || latestGate.verdict === 'retry')) {
    return latestGate.verdict === 'escalated' ? 'FAILED' : 'BLOCKED';
  }
  const hasFailed = epic.nodes.some((n) => n.status === 'failed');
  if (hasFailed) return 'FAILED';
  const hasBlocked = epic.nodes.some((n) => n.status === 'blocked');
  if (hasBlocked) return 'BLOCKED';
  return 'RUNNING';
}

/** 将 M3 全部 `EpicNodeStatus`（9 种运行时节点状态）映射为前端正交 `Phase`。 */
export function mapNodeStatusToPhase(status: EpicNodeStatus): Phase {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'ready':
      return 'ready';
    case 'active':
      return 'running';
    case 'verifying':
      return 'verifying';
    case 'done':
      return 'satisfied';
    case 'failed':
      return 'failed';
    case 'blocked':
    case 'awaiting_decision':
    case 'paused':
      return 'blocked';
  }
}

/** 构建单个 `GoalRef`。 */
export function makeGoalRef(projectId: string, goalId: string) {
  return { aggregateType: 'Goal' as const, projectId, goalId };
}

/** 从 LoadedArchitectureCatalog 提取正式 ModuleDefinition 列表与前端所需的 AdoptedArchitecture。 */
export function projectCatalogToAdopted(
  projectId: string,
  loaded: LoadedArchitectureCatalog,
): { catalog: { catalog: AdoptedArchitecture } } | null {
  if (loaded.status === 'missing' || !loaded.adopted) {
    return null;
  }
  const mods: ModuleDefinition[] = loaded.adopted.modules.map((m) => ({
    ref: { projectId, moduleId: m.id },
    name: m.name || m.id,
    responsibility: m.responsibility || `${m.id} 模块`,
    paths: [...m.paths],
    interfaces: (m.interfaces ?? []).map((ifc) => ({
      id: ifc.id,
      description: ifc.description || '',
      paths: ifc.paths && ifc.paths.length > 0 ? [...ifc.paths] : m.paths.length > 0 ? [m.paths[0]!] : [],
    })),
  }));

  const dependencies = loaded.adopted.dependencies.map((edge) => ({
    from: { projectId, moduleId: edge.from },
    to: { projectId, moduleId: edge.to },
    reason: edge.reason || '模块依赖',
  }));

  const parentOf = loaded.adopted.containment.map((edge) => ({
    parent: { projectId, moduleId: edge.parent },
    child: { projectId, moduleId: edge.child },
  }));

  return {
    catalog: {
      catalog: {
        modules: mods,
        dependencies,
        requireDag: loaded.adopted.requireDag,
        ...(parentOf.length > 0 ? { containment: { parentOf } } : {}),
      },
    },
  };
}

/** 将 `ProjectFileGraphV1` 转换为前端 ArchOverview 消费的观测状态、CodeGraphNode[] 与 CodeGraphEdge[]。 */
export function projectFileGraphToObserved(
  scope: CoreScope,
  cached: CachedFileGraph | null,
  loadedCatalog: LoadedArchitectureCatalog | null,
): {
  observation: ArchitectureObservationStateV1;
  observed: {
    nodes: CodeGraphNode[];
    edges: CodeGraphEdge[];
    unresolved: string[];
    nextCursor: string | null;
  };
} | null {
  if (!cached) return null;
  const { graph, capturedAt } = cached;
  const captureId = sha256Hex(`${scope.projectId}:${scope.workspaceId}:${capturedAt}`).slice(0, 16);
  const captureRef: ObservedCaptureRef = {
    aggregateType: 'ObservedArchitecture',
    projectId: scope.projectId,
    workspaceId: scope.workspaceId,
    captureId,
  };
  const persistedRef = {
    capture: {
      projectId: scope.projectId,
      workspaceId: scope.workspaceId,
      captureId,
      workspaceRevision: 1,
      sourceDigest: captureId,
      configDigest: captureId,
      indexVersion: 'dsh-workbench-m4',
    },
    material: {
      kind: 'artifact' as const,
      contentType: 'application/json',
      digest: captureId.padEnd(64, '0'),
      sizeBytes: 128,
      source: {
        kind: 'workspace' as const,
        refId: captureId,
        revision: '1',
      },
    },
  };

  const nodes: CodeGraphNode[] = [];
  const edges: CodeGraphEdge[] = [];

  for (const mod of loadedCatalog?.modules ?? []) {
    nodes.push({
      nodeId: `module:${mod.id}`,
      kind: 'module',
      name: mod.name || mod.id,
      path: mod.paths[0] ?? '',
      structuralKey: `module:${mod.id}`,
      contentDigest: sha256Hex(mod.id),
    });
  }

  for (const file of graph.nodes) {
    nodes.push({
      nodeId: `file:${file.path}`,
      kind: 'file',
      name: path.posix.basename(file.path),
      path: file.path,
      structuralKey: `file:${file.path}`,
      contentDigest: file.digest,
    });
  }

  for (const edge of graph.edges) {
    const structuralKey = JSON.stringify([edge.from, edge.to]);
    edges.push({
      edgeId: sha256Hex(structuralKey).slice(0, 16),
      fromNode: `file:${edge.from}`,
      toNode: `file:${edge.to}`,
      kind: 'interface_uses',
      structuralKey,
      count: edge.count,
    });
  }

  return {
    observation: {
      current: {
        captureRef,
        persistedRef,
        observedAt: capturedAt,
      },
      previous: null,
      previousPersistedRef: null,
      autoCapture: null,
    },
    observed: {
      nodes,
      edges,
      unresolved: graph.unresolved.map((u) => `${u.from}: ${u.specifier}`),
      nextCursor: null,
    },
  };
}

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
 * 将 `RolesEpicService` 的 5 个固定预设角色与活跃 Epic 节点工作线投影为 `WorkLineListV1`。
 */
export function projectWorkLinesList(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  pinnedSessions: ReadonlySet<string>,
  rolesEpic?: RolesEpicService,
): { list: WorkLineListV1; detailsBySessionId: Map<string, WorkLineDetailV1> } {
  const rows: LineRowV1[] = [];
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

  const workingCount = rows.filter((r) => r.status.bucket === 'working').length;
  const standbyCount = rows.filter((r) => r.status.bucket === 'standby').length;
  const archivedCount = Math.max(0, detailsBySessionId.size - rows.length);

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
    detailsBySessionId,
  };
}

/**
 * 构建真实待决策卡队列与知识通知列表（涵盖草案确认、声明重叠、Gate 失败与知识漂移笔记）。
 */
export function projectDecisionQueue(params: {
  scope: CoreScope;
  epics: readonly EpicRecord[];
  gateRunsByEpic: ReadonlyMap<string, readonly GateRunRecord[]>;
  lintReport: KnowledgeDriftReport | null;
  rolesEpic?: RolesEpicService;
  unknownReviews?: readonly UnknownCallReviewRecord[];
  answeredCards: ReadonlyMap<string, { optionId: string; text: string; respondedAt: string }>;
  seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
}): {
  waitingAnswer: Array<Record<string, unknown>>;
  answeredPendingApplication: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  counts: {
    waitingAnswer: number;
    answeredPendingApplication: number;
    notices: Partial<Record<NoticeCategoryV1, number>>;
  };
  countsComplete: boolean;
  nextCursor: string | null;
  sourceCursor: unknown;
  seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
  displayToken: string | null;
  capabilities: Array<{ source: string; availability: 'available' }>;
} {
  const { scope, epics, gateRunsByEpic, lintReport, rolesEpic, unknownReviews = [], answeredCards, seenThrough } = params;
  const waitingAnswer: Array<Record<string, unknown>> = [];
  const history: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  const nowIso = new Date().toISOString();

  const buildCard = (card: {
    cardKey: string;
    source: DecisionSourceV1;
    subject: DecisionSubjectV1;
    openedAt: string;
    options: DecisionOptionV1[];
    objects: Array<Record<string, unknown>>;
    taskRef?: { projectId: string; goalId: string; taskId: string } | null;
    runRef?: { aggregateType: 'Run'; projectId: string; goalId: string; runId: string } | null;
    requestRef?: QueryJobRef | null;
    actions?: string[];
  }) => {
    const answered = answeredCards.get(card.cardKey);
    const base = {
      cardKey: card.cardKey,
      source: card.source,
      state: answered ? 'applied' : 'waiting_answer',
      subject: card.subject,
      senderSessionRef: { projectId: scope.projectId, sessionId: presetSessionId('adviser') },
      requestRef: card.requestRef ?? null,
      objects: card.objects,
      options: card.options,
      answer: answered
        ? {
            decision: {
              selection:
                answered.optionId === 'other'
                  ? { kind: 'other' }
                  : { kind: 'option', optionId: answered.optionId },
            },
            respondedAt: answered.respondedAt,
            bodyRef: null,
          }
        : null,
      answerMessageRef: null,
      application: answered ? { appliedAt: answered.respondedAt } : null,
      openedAt: card.openedAt,
      taskRef: card.taskRef ?? null,
      runRef: card.runRef ?? null,
      readOnly: false,
      actions: card.actions ?? [],
    };
    if (answered) history.push(base);
    else waitingAnswer.push(base);
  };

  for (const epic of epics) {
    const goalRef = makeGoalRef(scope.projectId, epic.id);
    const subject: DecisionSubjectV1 = { kind: 'goal', goalRef };
    const goalPin: VersionPin = { ref: goalRef, revision: Math.max(1, epic.revision ?? 1) };

    // 1. 草案 Epic 等待人确认并派工
    if (epic.status === 'draft' || epic.status === 'awaiting_confirm') {
      const proposalRef = {
        aggregateType: 'PlanProposal' as const,
        projectId: scope.projectId,
        workspaceId: scope.workspaceId,
        proposalId: `proposal-${epic.id}`,
      };
      buildCard({
        cardKey: `epic-draft:${epic.id}`,
        source: {
          kind: 'candidate',
          key: `candidate:${epic.id}`,
          subject,
          pins: [goalPin, { ref: proposalRef, revision: Math.max(1, epic.revision ?? 1) }],
        },
        subject,
        openedAt: epic.updatedAt,
        requestRef: {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId: `q-${epic.id}-plan`,
        },
        objects: [
          {
            kind: 'aggregate',
            pin: { ref: proposalRef, revision: Math.max(1, epic.revision ?? 1) },
            label: `计划草案 · ${epic.title}（${epic.nodes.length} 个任务）`,
          },
        ],
        options: [
          { id: 'confirm_epic', label: '确认草案并准备派工', effect: 'apply' },
          { id: 'cancel_epic', label: '退回/取消草案', effect: 'reject' },
        ],
      });
    }

    // 2. 同批节点声明路径重叠预警
    const overlaps = rolesEpic ? rolesEpic.detectClaimOverlaps(epic.nodes) : [];
    if (overlaps.length > 0 && epic.status !== 'cancelled' && epic.status !== 'done') {
      const overlapTargets = [...new Set(overlaps.map((o) => o.target))];
      buildCard({
        cardKey: `epic-overlap:${epic.id}`,
        source: {
          kind: 'goal_conflict',
          key: `goal-conflict:${epic.id}`,
          subject,
          pins: [goalPin],
        },
        subject,
        openedAt: epic.updatedAt,
        objects: overlapTargets.slice(0, 6).map((t) => ({
          kind: 'file',
          workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
          path: t,
          digest: null,
          label: `并发声明冲突：${t}`,
        })),
        options: [
          { id: 'serialize_batches', label: '串行化重叠批次', effect: 'apply' },
          { id: 'ack_overlap', label: '忽略并继续执行', effect: 'defer' },
        ],
      });
    }

    // 3. QualityGate 失败、自动返工封顶或升级卡
    const gates = gateRunsByEpic.get(epic.id) ?? [];
    const latestGate = gates.at(-1);
    if (latestGate && (latestGate.verdict === 'retry' || latestGate.verdict === 'escalated')) {
      const gateTask = { projectId: scope.projectId, goalId: epic.id, taskId: '__epic_gate__' };
      const runRef = {
        aggregateType: 'Run' as const,
        projectId: scope.projectId,
        goalId: epic.id,
        runId: latestGate.id,
      };
      const isReworkCap = latestGate.evidence['stopReason'] === 'auto_rework_cap_reached';
      buildCard({
        cardKey: `gate-fail:${epic.id}:${latestGate.id}`,
        source: {
          kind: 'goal_cause',
          key: `goal-cause:${epic.id}:${latestGate.attempt}`,
          subject,
          pins: [goalPin, { ref: runRef, revision: latestGate.attempt }],
        },
        subject,
        openedAt: latestGate.createdAt,
        taskRef: gateTask,
        runRef,
        actions: ['reverify', 'requeue'],
        objects: [
          {
            kind: 'aggregate',
            pin: { ref: runRef, revision: latestGate.attempt },
            label: isReworkCap
              ? `自动返工达上限（第 ${latestGate.attempt} 轮）：${gateFeedbackText(latestGate)}`
              : `质量门禁未通过（第 ${latestGate.attempt} 次）：${gateFeedbackText(latestGate)}`,
            ...(isReworkCap ? { stopReason: 'auto_rework_cap_reached' } : {}),
          },
        ],
        options: [
          { id: 'reverify_gate', label: '重新运行 Pre-PR 检查', effect: 'apply' },
          { id: 'defer_gate', label: '暂缓处理', effect: 'defer' },
        ],
      });
    }
  }

  // 3b. 未知副作用复核卡（open / held / resolved）
  for (const rev of unknownReviews) {
    const gid = rev.epicId ?? epics[0]?.id ?? 'default';
    const goalRef = makeGoalRef(scope.projectId, gid);
    const subject: DecisionSubjectV1 = { kind: 'goal', goalRef };
    const runRef = {
      aggregateType: 'Run' as const,
      projectId: scope.projectId,
      goalId: gid,
      runId: rev.runId,
    };
    const isResolvedOnStore = rev.status === 'resolved';
    const cardKey = `unknown-review:${rev.runId}`;
    if (isResolvedOnStore && !answeredCards.has(cardKey)) {
      // 持久化层已被直接裁决（如经 executions/resolve-unknown），归入历史列表避免继续滞留待答。
      history.push({
        cardKey,
        source: { kind: 'goal_cause', key: cardKey, subject, pins: [{ ref: runRef, revision: 1 }] },
        state: 'applied',
        subject,
        senderSessionRef: { projectId: scope.projectId, sessionId: presetSessionId('adviser') },
        requestRef: null,
        objects: rev.observations.map((o) => ({ kind: 'observation', label: `${o.kind}: ${o.summary}` })),
        options: [
          { id: 'approve', label: '确认无副作用并批准放行', effect: 'apply' },
          { id: 'rework', label: '打回返工清理副作用', effect: 'apply' },
          { id: 'hold', label: '暂缓处理（Hold）', effect: 'defer' },
        ],
        answer: {
          decision: { selection: { kind: 'option', optionId: rev.decision ?? 'approve' } },
          respondedAt: rev.resolvedAt ?? rev.updatedAt,
          bodyRef: null,
        },
        answerMessageRef: null,
        application: { appliedAt: rev.resolvedAt ?? rev.updatedAt },
        openedAt: rev.createdAt,
        taskRef: rev.nodeId ? { projectId: scope.projectId, goalId: gid, taskId: rev.nodeId } : null,
        runRef,
        readOnly: false,
        actions: ['resolve_unknown'],
      });
      continue;
    }

    buildCard({
      cardKey,
      source: {
        kind: 'goal_cause',
        key: cardKey,
        subject,
        pins: [{ ref: runRef, revision: 1 }],
      },
      subject,
      openedAt: rev.createdAt,
      taskRef: rev.nodeId ? { projectId: scope.projectId, goalId: gid, taskId: rev.nodeId } : null,
      runRef,
      actions: ['resolve_unknown'],
      objects: [
        ...rev.observations.map((o) => ({
          kind: 'observation',
          label: `${o.kind}: ${o.summary}`,
        })),
        {
          kind: 'status',
          label: rev.status === 'held' ? '当前已暂缓（Hold），仍阻塞最终放行' : '等待人工确认 K3 未知副作用',
        },
      ],
      options: [
        { id: 'approve', label: '确认无副作用并批准放行', effect: 'apply' },
        { id: 'rework', label: '打回返工清理副作用', effect: 'apply' },
        { id: 'hold', label: '暂缓处理（Hold）', effect: 'defer' },
      ],
    });
  }

  // 4. 知识库漂移 / 陈旧笔记复核卡与通知
  if (lintReport) {
    const projectSubject: DecisionSubjectV1 = {
      kind: 'project',
      projectRef: { projectId: scope.projectId },
    };
    const seenStaleIds = new Set<string>();
    for (const issue of lintReport.p1Drift.changedBasisNotes) {
      if (seenStaleIds.has(issue.noteId)) continue;
      seenStaleIds.add(issue.noteId);
      const notePin: VersionPin = {
        ref: { aggregateType: 'NoteHead' as const, projectId: scope.projectId, noteId: issue.noteId },
        revision: 1,
      };
      buildCard({
        cardKey: `note-stale:${issue.noteId}`,
        source: {
          kind: 'note_review',
          key: `note-review:${issue.noteId}`,
          subject: projectSubject,
          pins: [notePin],
        },
        subject: projectSubject,
        openedAt: nowIso,
        objects: [
          {
            kind: 'file',
            workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
            path: issue.path,
            digest: null,
            label: `笔记依据文件变更（${issue.changedPaths.join(', ')}）`,
          },
        ],
        options: [
          { id: 'verify_note', label: '确认笔记仍有效并刷新基线', effect: 'apply' },
          { id: 'defer_note', label: '稍后交由书记员更新', effect: 'defer' },
        ],
      });
      notices.push({
        itemKey: `note_review:${issue.noteId}`,
        summary: `笔记「${issue.noteId}」所依据的源码已发生变更（${issue.changedPaths.join('、')}）`,
        subject: projectSubject,
        category: 'note_review',
        noticeKind: 'knowledge_reverted',
        actions: [{ kind: 'verify' }],
        objects: [],
        rework: null,
        memberViews: [],
      });
    }

    for (const broken of lintReport.p0Broken.brokenAnchors) {
      notices.push({
        itemKey: `note_broken:${broken.noteId}`,
        summary: `笔记「${broken.noteId}」锚点异常：${broken.reason}`,
        subject: projectSubject,
        category: 'project_notice',
        noticeKind: 'knowledge_conflict',
        actions: [],
        objects: [],
        rework: null,
        memberViews: [],
      });
    }
  }

  return {
    waitingAnswer,
    answeredPendingApplication: [],
    history,
    notices,
    counts: {
      waitingAnswer: waitingAnswer.length,
      answeredPendingApplication: 0,
      notices: notices.length > 0 ? { note_review: notices.length } : {},
    },
    countsComplete: true,
    nextCursor: null,
    sourceCursor: cursorFromIso(nowIso),
    seenThrough,
    displayToken: `tok-${Date.now()}`,
    capabilities: [
      { source: 'candidate', availability: 'available' },
      { source: 'goal_conflict', availability: 'available' },
      { source: 'goal_cause', availability: 'available' },
      { source: 'note_review', availability: 'available' },
      { source: 'action_release', availability: 'available' },
    ],
  };
}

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

/** 安全解析并校验相对路径严格位于工作区真实根目录内。 */
export async function resolveWorkspacePathSafe(
  workspaceRoot: string,
  relPath: string,
): Promise<{ realRoot: string; targetPath: string; relPosix: string }> {
  const realRoot = await realpath(path.resolve(workspaceRoot));
  const normalized = path.posix.normalize(relPath.replaceAll('\\', '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error('非法工作区相对路径');
  }
  const candidate = path.resolve(realRoot, normalized);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (candidate !== realRoot && !candidate.startsWith(rootWithSep)) {
    throw new Error('路径超出工作区根目录');
  }
  return { realRoot, targetPath: candidate, relPosix: normalized };
}

/** 递归枚举工作区代码/知识文件清单（受大小和跳过目录限制，永不越界）。 */
export async function listWorkspaceFilesSafe(
  workspaceRoot: string,
): Promise<{ paths: string[]; partial: boolean }> {
  const realRoot = await realpath(path.resolve(workspaceRoot));
  const paths: string[] = [];
  let partial = false;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    if (paths.length >= MAX_LIST_FILES) {
      partial = true;
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (paths.length >= MAX_LIST_FILES) {
        partial = true;
        return;
      }
      if (SKIP_WALK_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(abs, rel);
      } else if (ent.isFile()) {
        paths.push(rel);
      }
    }
  };

  await walk(realRoot, '');
  return { paths, partial };
}

/** 读取单个工作区文件内容及摘要。 */
export async function readWorkspaceFileSafe(
  workspaceRoot: string,
  relPath: string,
): Promise<{
  path: string;
  content: string;
  digest: string;
  digestBasis: 'decoded_utf8';
  sizeBytes: number;
  readAt: string;
}> {
  const { realRoot, targetPath, relPosix } = await resolveWorkspacePathSafe(workspaceRoot, relPath);
  const st = await lstat(targetPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('目标不是普通文件');
  }
  const targetReal = await realpath(targetPath);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!targetReal.startsWith(rootWithSep)) {
    throw new Error('路径符号链接越界');
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new Error(`文件过大（超过 ${MAX_READ_FILE_BYTES} 字节）`);
  }
  const raw = await readFile(targetReal);
  const content = raw.toString('utf8');
  return {
    path: relPosix,
    content,
    digest: sha256Hex(content),
    digestBasis: 'decoded_utf8',
    sizeBytes: raw.byteLength,
    readAt: new Date().toISOString(),
  };
}

/** 安全保存工作区文件（支持乐观摘要校验 `expectedDigest`）。 */
export async function saveWorkspaceFileSafe(
  workspaceRoot: string,
  relPath: string,
  content: string,
  expectedDigest?: string | null,
): Promise<{ path: string; digest: string; sizeBytes: number; savedAt: string }> {
  const { targetPath, relPosix } = await resolveWorkspacePathSafe(workspaceRoot, relPath);
  if (typeof expectedDigest === 'string' && expectedDigest.length > 0) {
    try {
      const prev = await readFile(targetPath, 'utf8');
      if (sha256Hex(prev) !== expectedDigest) {
        const err = new Error('文件已被外部修改，请重新加载');
        (err as Error & { code?: string }).code = 'revision_conflict';
        throw err;
      }
    } catch (e) {
      if ((e as Error & { code?: string }).code === 'revision_conflict') throw e;
    }
  }
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, 'utf8');
  return {
    path: relPosix,
    digest: sha256Hex(content),
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    savedAt: new Date().toISOString(),
  };
}

/** 运行只读或提交型 git 命令。 */
export async function execGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '' };
  }
}

/** 查询工作区未提交文件增删行数，构造符合 `UncommittedFilesV1` 的结果。 */
export async function collectGitUncommitted(
  workspaceRoot: string,
  requestedPaths?: readonly string[],
): Promise<
  | { repository: 'not_git' }
  | { repository: 'git'; head: string; files: UncommittedFileV1[] }
> {
  const headRes = await execGit(workspaceRoot, ['rev-parse', 'HEAD']);
  if (!headRes.ok) {
    return { repository: 'not_git' };
  }
  const head = headRes.stdout.trim();
  const numstatRes = await execGit(workspaceRoot, ['diff', '--numstat', 'HEAD']);
  const statusRes = await execGit(workspaceRoot, ['status', '--porcelain=v1']);
  const countsByPath = new Map<string, { added: number; deleted: number } | null>();

  if (numstatRes.ok) {
    for (const line of numstatRes.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? null : Number.parseInt(parts[0]!, 10);
      const deleted = parts[1] === '-' ? null : Number.parseInt(parts[1]!, 10);
      const filePath = parts[2]!;
      countsByPath.set(
        filePath,
        added !== null && deleted !== null ? { added, deleted } : null,
      );
    }
  }

  if (statusRes.ok) {
    for (const line of statusRes.stdout.split('\n')) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3).trim();
      if (code === '??' && rel && !countsByPath.has(rel)) {
        countsByPath.set(rel, { added: 1, deleted: 0 });
      }
    }
  }

  const targetList =
    requestedPaths && requestedPaths.length > 0
      ? requestedPaths
      : [...countsByPath.keys()];

  const files: UncommittedFileV1[] = targetList.map((p) => {
    if (countsByPath.has(p)) {
      return { path: p, state: 'uncommitted', lines: countsByPath.get(p)! };
    }
    return { path: p, state: 'clean' };
  });

  return { repository: 'git', head, files };
}

/** 读取 `.workbench` 知识目录在 git 中的提交状态，投影为 `KnowledgeCommitStatus`。 */
export async function collectKnowledgeGitStatus(
  workspaceRoot: string,
  localOnly: boolean,
): Promise<KnowledgeCommitStatus> {
  const branchRes = await execGit(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'local';
  const statusRes = await execGit(workspaceRoot, ['status', '--porcelain=v1', '--', '.workbench']);
  if (!statusRes.ok) {
    return { branch, dirty: 0, files: 0, localOnly };
  }
  const lines = statusRes.stdout
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 3 && !l.includes('.workbench/local/'));
  return {
    branch,
    dirty: lines.length,
    files: lines.length,
    localOnly,
  };
}

/** 构造标准系统默认角色容量配额（使用前端 RoleLineDutyV1 四类岗位）。 */
export function buildDefaultRoleLimits() {
  const running = {} as Record<RoleLineDutyV1, number>;
  const open = {} as Record<RoleLineDutyV1, number>;
  for (const duty of ROLE_LINE_DUTIES) {
    running[duty] = ROLE_LINE_DEFAULT_LIMITS.running[duty];
    open[duty] = ROLE_LINE_DEFAULT_LIMITS.open[duty];
  }
  return { running, open };
}

/** 按路径查找所属形式化模块分组。 */
export function buildModuleGroupForPath(
  projectId: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  relPath: string,
): ArchitectureGroupV1 | null {
  if (!loadedCatalog) return null;
  let best: ModuleFileV1 | null = null;
  let bestLen = -1;
  for (const mod of loadedCatalog.modules) {
    for (const mp of mod.paths) {
      const clean = mp.replace(/\/+$/, '');
      if (relPath === clean || relPath.startsWith(`${clean}/`)) {
        if (clean.length > bestLen) {
          bestLen = clean.length;
          best = mod;
        }
      }
    }
  }
  if (!best) return null;
  return {
    ref: { projectId, moduleId: best.id },
    name: best.name || best.id,
    path: best.paths.length === 1 ? best.paths[0]! : null,
    paths: [...best.paths],
    ancestor: [],
  };
}

/** 投影 `architecture/find` 检索结果。 */
export function buildArchitectureFindResult(
  scope: CoreScope,
  needleRaw: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  cachedGraph: CachedFileGraph | null,
): ArchitectureFindResultV1 {
  const needle = needleRaw.trim().toLowerCase();
  const items: Array<ArchitectureFileHitV1 | ArchitectureModuleHitV1> = [];

  for (const mod of loadedCatalog?.modules ?? []) {
    const matchName = mod.id.toLowerCase().includes(needle) || (mod.name || '').toLowerCase().includes(needle);
    const matchPath = mod.paths.some((p) => p.toLowerCase().includes(needle));
    if (matchName || matchPath) {
      const group: ArchitectureGroupV1 = {
        ref: { projectId: scope.projectId, moduleId: mod.id },
        name: mod.name || mod.id,
        path: mod.paths.length === 1 ? mod.paths[0]! : null,
        paths: [...mod.paths],
        ancestor: [],
      };
      items.push({
        kind: 'module',
        nodeRef: { kind: 'module', ref: group.ref },
        label: mod.name || mod.id,
        path: group.path,
        paths: [...mod.paths],
        module: group,
        matchedOn: matchName ? ['name'] : ['path'],
      });
    }
  }

  let fileCount = 0;
  for (const file of cachedGraph?.graph.nodes ?? []) {
    if (
      file.path.toLowerCase().includes(needle) ||
      path.posix.basename(file.path).toLowerCase().includes(needle)
    ) {
      fileCount += 1;
      items.push({
        kind: 'file',
        nodeRef: { kind: 'file', path: file.path },
        label: path.posix.basename(file.path),
        path: file.path,
        paths: [file.path],
        module: buildModuleGroupForPath(scope.projectId, loadedCatalog, file.path),
        language: file.language,
        nonBlankLines: file.nonBlankLines,
        matchedOn: ['path'],
      });
    }
  }

  const modCount = items.length - fileCount;
  return {
    needle: needleRaw.trim(),
    items: items.slice(0, 40),
    counts: { files: fileCount, modules: modCount, total: items.length },
    nextCursor: null,
    sources: {
      fileGraph: { availability: cachedGraph ? 'available' : 'not_observed', captureRef: null },
      catalog: {
        availability: loadedCatalog?.status === 'ready' ? 'available' : 'not_adopted',
        revision: loadedCatalog?.status === 'ready' ? 1 : null,
      },
    },
    readThrough: null,
  };
}

/** 投影 `architecture/work-scope` 当前活跃运行与声明文件范围。 */
export function buildArchitectureWorkScope(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  loadedCatalog: LoadedArchitectureCatalog | null,
): ArchitectureWorkScopeV1 {
  const runs: ArchitectureWorkScopeV1['runs'] = [];
  const fileMap = new Map<string, Set<string>>();
  const moduleClaims = new Map<string, { tasks: Array<{ goalId: string; taskId: string }>; files: string[] }>();

  for (const epic of epics) {
    if (epic.status !== 'active' && epic.status !== 'draft' && epic.status !== 'awaiting_confirm') continue;
    for (const node of epic.nodes) {
      if (node.status !== 'active' && node.status !== 'pending' && node.status !== 'ready') continue;
      const claimPaths = [...new Set((node.claimPaths ?? []).filter(Boolean))];
      if (node.status === 'active') {
        runs.push({
          ref: {
            aggregateType: 'Run',
            projectId: scope.projectId,
            goalId: epic.id,
            runId: node.attempts?.at(-1)?.runId || `run-${epic.id}-${node.id}-${Math.max(1, node.attempts?.length ?? 1)}`,
          },
          task: { projectId: scope.projectId, goalId: epic.id, taskId: node.id },
          planRef: { aggregateType: 'PlanRevision', projectId: scope.projectId, planId: `plan-${epic.id}` },
          status: 'running',
          writeScope: claimPaths,
        });
      }
      for (const fp of claimPaths) {
        const set = fileMap.get(fp) ?? new Set<string>();
        set.add(`${epic.id}/${node.id}`);
        fileMap.set(fp, set);
      }
      if (node.moduleId) {
        const prev = moduleClaims.get(node.moduleId) ?? { tasks: [], files: [] };
        prev.tasks.push({ goalId: epic.id, taskId: node.id });
        for (const fp of claimPaths) {
          if (!prev.files.includes(fp)) prev.files.push(fp);
        }
        moduleClaims.set(node.moduleId, prev);
      }
    }
  }

  const files: ArchitectureWorkScopeV1['files'] = [...fileMap.entries()].map(([p, keys]) => ({
    kind: 'file',
    nodeRef: { kind: 'file', path: p },
    label: path.posix.basename(p),
    path: p,
    module: buildModuleGroupForPath(scope.projectId, loadedCatalog, p),
    tasks: [...keys].map((k) => {
      const [goalId, taskId] = k.split('/');
      return { goalId: goalId!, taskId: taskId! };
    }),
  }));

  const modules: ArchitectureWorkScopeV1['modules'] = [...moduleClaims.entries()].map(([modId, info]) => ({
    kind: 'module',
    nodeRef: { kind: 'module', ref: { projectId: scope.projectId, moduleId: modId } },
    label: modId,
    module: {
      ref: { projectId: scope.projectId, moduleId: modId },
      name: loadedCatalog?.modules.find((m) => m.id === modId)?.name || modId,
      path: null,
      paths: loadedCatalog?.modules.find((m) => m.id === modId)?.paths ?? [],
      ancestor: [],
    },
    files: info.files,
    tasks: info.tasks,
    claimedWithoutFiles: info.files.length === 0,
  }));

  return {
    workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
    runs,
    files,
    modules,
    counts: { runs: runs.length, files: files.length, modules: modules.length },
    sources: { catalog: loadedCatalog?.status === 'ready' ? 'available' : 'not_adopted' },
  };
}

/** 根据文件后缀推断语言标识，供 SymbolRequestV1 / SymbolLocatorV1 使用。 */
function inferLanguageFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  return 'unknown';
}

/** 将 M2 语义端点投影为前端契约 `SemanticEndV1`。 */
function projectSemanticEndToDto(end: SemanticLinkRecord['from']): SemanticEndV1 {
  const retiredReasons: SemanticEndV1['anchorRetiredReasons'] = [];
  if (end.anchorStatus === 'retired') {
    if (end.anchor.kind === 'module') retiredReasons.push('module_removed');
    else if (end.anchor.kind === 'interface') retiredReasons.push('interface_removed');
    else if (end.symbolName) retiredReasons.push('symbol_missing');
    else retiredReasons.push('file_deleted');
  }

  let anchor: NoteAnchorV1;
  let request: LinkEndRequestV1;
  if (end.anchor.kind === 'module') {
    anchor = { kind: 'module', moduleId: end.anchor.moduleId };
    request = { kind: 'module', moduleId: end.anchor.moduleId };
  } else if (end.anchor.kind === 'interface') {
    anchor = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
    request = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
  } else {
    const lang = inferLanguageFromPath(end.anchor.path);
    const symbolLocator = end.symbolName
      ? {
          qualifiedName: end.symbolName,
          language: lang,
          signatureDigest: '',
          fileDigest: '',
          range: end.range ?? { startLine: 1, endLine: 1 },
        }
      : undefined;
    anchor = {
      kind: 'file',
      path: end.anchor.path,
      ...(symbolLocator ? { symbol: symbolLocator } : {}),
    };
    request = {
      kind: 'file',
      path: end.anchor.path,
      ...(end.symbolName ? { symbolRequest: { language: lang, name: end.symbolName } } : {}),
    };
  }

  return {
    anchor,
    request,
    moduleId: end.moduleId,
    unresolved: end.moduleId ? null : 'not_owned',
    anchorStatus: end.anchorStatus,
    anchorRetiredReasons: retiredReasons,
  };
}

/** 将 M2 实时语义核对结果投影为前端 `LinkVerificationV1`。 */
export function projectSemanticLinkVerification(
  verification: SemanticLinkRecord['verification'],
): LinkVerificationV1 {
  switch (verification.status) {
    case 'verified':
      return { status: 'verified' };
    case 'broken':
      return { status: 'broken', missing: [0] };
    case 'suspect':
      return { status: 'unchecked', reason: 'refs_pending' };
  }
}

/** 从端点解析结果提取符合契约的证据定位列表。 */
function buildSemanticEvidence(rec: SemanticLinkRecord): Array<Omit<LinkEvidenceStoredV1, 'fileDigest' | 'digestBasis'>> {
  const out: Array<Omit<LinkEvidenceStoredV1, 'fileDigest' | 'digestBasis'>> = [];
  const addEnd = (end: SemanticLinkRecord['from'], role: 'use' | 'entry') => {
    const filePath = end.filePath ?? (end.anchor.kind === 'file' ? end.anchor.path : null);
    if (!filePath) return;
    const lang = inferLanguageFromPath(filePath);
    out.push({
      role,
      at: {
        path: filePath,
        ...(end.symbolName ? { symbolRequest: { language: lang, name: end.symbolName } } : {}),
        ...(end.range ? { range: end.range } : {}),
        ...(end.symbolName && end.range
          ? {
              symbol: {
                qualifiedName: end.symbolName,
                language: lang,
                signatureDigest: '',
                fileDigest: '',
                range: end.range,
              },
            }
          : {}),
      },
    });
  };
  addEnd(rec.from, 'use');
  addEnd(rec.to, 'entry');
  return out;
}

/** 将 M2 `SemanticLinkRecord` 投影为前端 React 消费的 `SemanticLinkV1`。 */
export function projectSemanticLinkToDto(rec: SemanticLinkRecord): SemanticLinkV1 {
  const relation: SemanticRelationV1 = isSemanticRelation(rec.relation) ? rec.relation : 'calls';
  return {
    noteId: rec.noteId,
    version: rec.version,
    state: 'accepted',
    relation,
    from: projectSemanticEndToDto(rec.from),
    to: projectSemanticEndToDto(rec.to),
    via: null,
    key: null,
    evidence: buildSemanticEvidence(rec),
    verification: projectSemanticLinkVerification(rec.verification),
    currentEligible: rec.currentEligible,
    topic: rec.topic,
    conclusion: rec.conclusion,
    source: { kind: 'platform' },
    goalId: null,
    confirmedByUser: false,
    freshness: rec.freshness,
  };
}

/** 将 M2 `SemanticFlowRecord` 投影为前端 React 消费的 `SemanticFlowV1`。 */
export function projectSemanticFlowToDto(rec: SemanticFlowRecord): SemanticFlowV1 {
  const steps: SemanticFlowStepV1[] = rec.steps.map((s) => {
    const item = s.item ? projectSemanticLinkToDto(s.item) : null;
    let problem: SemanticFlowStepV1['problem'] = null;
    if (!item) {
      problem = 'not_current';
    } else if (item.verification.status === 'broken') {
      problem = 'broken';
    } else if (item.freshness === 'stale') {
      problem = 'stale';
    } else if (item.verification.status === 'unchecked' || item.freshness === 'unchecked') {
      problem = 'unchecked';
    } else if (s.problem) {
      problem = 'stale';
    }
    return {
      link: s.linkNoteId,
      item,
      problem,
    };
  });

  return {
    noteId: rec.noteId,
    version: rec.version,
    state: 'accepted',
    topic: rec.topic,
    conclusion: rec.conclusion,
    source: { kind: 'platform' },
    goalId: null,
    steps,
    gapsAfter: rec.gapsAfter,
    currentEligible: rec.currentEligible,
    freshness: rec.freshness,
  };
}
