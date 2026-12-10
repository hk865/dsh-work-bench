/**
 * `@dsh-workbench/workbench-ui` 宿主适配器共享接口、常量与基础工具函数。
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


export const MAX_LIST_FILES = 1200;
export const MAX_READ_FILE_BYTES = 512 * 1024;
export const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'dist', '.turbo', '.vite', '.next']);

export interface AdapterResponse {
  httpStatus: number;
  body: unknown;
}

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function reject(httpStatus: number, code: string, reason: string, extra?: Record<string, unknown>): AdapterResponse {
  return {
    httpStatus,
    body: { status: 'rejected', code, reason, ...(extra ?? {}) },
  };
}

export function okReady(value: unknown): AdapterResponse {
  return { httpStatus: 200, body: { status: 'ready', value } };
}

export function okCommitted(value: unknown, extra?: Record<string, unknown>): AdapterResponse {
  return { httpStatus: 200, body: { status: 'committed', value, ...(extra ?? {}) } };
}

export function asRec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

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
  if (latestGate?.verdict === 'escalated') return 'FAILED';
  if (epic.nodes.some((n) => n.status === 'active' || n.status === 'ready')) return 'RUNNING';
  if (latestGate?.verdict === 'retry') return 'BLOCKED';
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

