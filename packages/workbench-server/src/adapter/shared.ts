/**
 * `@dsh-workbench/workbench-server` 宿主适配器共享接口、常量与基础工具函数。
 */
import type { ChildProcess } from 'node:child_process';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { EvaluatePrePrGateInput, GateCheckEnforcementMode, GateRunRecord, QualityGateService } from '@dsh-workbench/quality-gate';
import type { EpicDagNode, EpicNodeStatus, EpicRecord } from '@dsh-workbench/roles-epic';
import type { Phase } from '@dsh-workbench/workbench-contracts/plan';
import type { PlatformDutyV1 } from '@dsh-workbench/workbench-contracts/platform-duty';
import type { QueryRoundKind } from '@dsh-workbench/workbench-contracts/query-job';
import {
  ROLE_LINE_DEFAULT_LIMITS,
  ROLE_LINE_DUTIES,
  type RoleLineDutyV1,
} from '@dsh-workbench/workbench-contracts/role-line-duties';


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
  selectedIdeaId?: string;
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
  approvedFrom: { cardKey: string; answerMessageRef: unknown } | null;
  state: 'active' | 'revoked';
}

export interface UiCommandRun {
  commandId: string;
  projectId: string;
  workspaceId: string;
  checkId: string;
  command: string;
  cwd: string;
  state: 'running' | 'stopping' | 'settled';
  stdout: string;
  stderr: string;
  exitCode: number | null;
  startedAt: string;
  executionMs: number | null;
  /** 是否被 `commands/stop` 主动终止（自然结束保持 false）。 */
  cancelled: boolean;
  /** 超时终止标记（`commands/read.timedOut`）。 */
  timedOut?: boolean;
  /** 子进程退出信号（真实 `close` 事件的 signal）。 */
  signal?: string | null;
  /** 启动或执行期的真实错误信息（`commands/read.error`）。 */
  error?: string | null;
  /** 共用、可重入、可重复等待的进程组终止 promise（超时与手动 stop 只结算一次）。 */
  termination?: Promise<void>;
  /** 保存真实子进程句柄，供 `commands/stop` 终止进程组（不参与序列化）。 */
  child?: ChildProcess;
  /** 子进程 PID，便于终止独立进程组。 */
  pid?: number;
}

/** 一次 `queries/ask` 创建的真实查询任务记录。 */
export interface UiQueryJobRecord {
  queryId: string;
  projectId: string;
  workspaceId: string;
  runId: string;
  sessionRef: Record<string, unknown> | null;
  question: string;
  status: 'queued' | 'answered' | 'cancelled' | 'resolved';
  createdAt: string;
  updatedAt: string;
  answer: string | null;
  answerId?: string;
  result?: unknown;
}

/** 工作区内自动驱动器的真实运行状态。 */
export interface UiWorkflowDriverRecord {
  driverId: string;
  projectId: string;
  workspaceId: string;
  goalId: string | null;
  status: 'running' | 'stopped' | 'completed';
  /** 与前端 `driverWaitOf` 对齐的真实调度状态。 */
  state?: 'running' | 'waiting_for_reply' | 'completed' | 'stopped';
  last?: {
    status: 'ready';
    value: { state: 'waiting' | 'running' | 'done'; waitBasis: { reasons: string[] } };
  };
  startedAt: string;
  updatedAt: string;
  waits: Array<Record<string, unknown>>;
  goalBlocked?: Record<string, string>;
}

/** 人工节点审核结算的真实提交回执（仅由 `nodes/commit` 成功时写入）。 */
export interface NodeCommitReceipt {
  projectId: string;
  workspaceId: string;
  goalId: string;
  taskId: string;
  title: string;
  decision: 'committed' | 'acknowledged';
  commitOid: string | null;
  decisionAt: string;
  files: number;
}

/** 按 `(projectId, workspaceId, id)` 隔离内存状态的组合键。 */
export function scopedRecordKey(projectId: string, workspaceId: string, id: string): string {
  return `${projectId}\u0000${workspaceId}\u0000${id}`;
}

/** 真实 Git commit OID（SHA-1 40 位或 SHA-256 64 位），拒绝任何伪造/占位值。 */
export function realCommitOid(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value.trim())
    ? value.trim()
    : null;
}

/** `verification/reverify` / `decisions/answer(reverify_gate)` 共用解析结果。 */
export interface ResolvedReverifyTarget {
  ticketId: string;
  workspaceRoot: string;
  commands: string[];
  runFormalDiff: boolean;
  runDuplicateCheck: boolean;
  formalDiffMode?: GateCheckEnforcementMode;
  duplicateCheckMode?: GateCheckEnforcementMode;
  repoKey?: string;
  epicId?: string;
  nodeId?: string;
  predecessorRunId: string | null;
}

export interface ReverifyResolution {
  target?: ResolvedReverifyTarget;
  error?: AdapterResponse;
  hint?: { epicId: string; nodeId?: string };
}

function enforcementMode(value: unknown): GateCheckEnforcementMode | undefined {
  return value === 'advisory' || value === 'blocking' ? value : undefined;
}

/**
 * 解析前端真实请求（`predecessorRoundRef`，兼容旧 `goalRef` / `taskRef`），
 * 按当前工作区从 `QualityGateService` 找回原验证轮次，并沿用其 ticketId、检查命令与配置。
 */
export function resolveReverifyTarget(
  qualityGate: QualityGateService | undefined,
  ws: WorkspaceRegistration,
  input: Record<string, unknown>,
): ReverifyResolution {
  if (!qualityGate) {
    return { error: reject(503, 'unavailable', '质量门禁服务不可用，无法复验') };
  }
  const predecessor = asRec(input.predecessorRoundRef ?? input.roundRef);
  const goalRef = asRec(input.goalRef);
  const taskRef = asRec(input.taskRef);
  const epicId =
    asStr(predecessor.goalId)
    || asStr(predecessor.epicId)
    || asStr(goalRef.goalId)
    || asStr(taskRef.goalId);
  const rawNodeId = asStr(predecessor.taskId) || asStr(taskRef.taskId);
  const nodeId = rawNodeId && rawNodeId !== '__epic_gate__' ? rawNodeId : undefined;
  const predecessorRunId = asStr(predecessor.runId) || asStr(asRec(input.roundRef).runId) || null;
  let ticketId = asStr(predecessor.ticketId);
  if (!epicId && !ticketId) {
    return { error: reject(400, 'invalid', '缺少 goalId 或 ticketId，无法定位原验证轮次') };
  }

  let resolvedTicketId = ticketId || epicId;
  let matchedExplicit = predecessorRunId === null;
  const gate = qualityGate;
  if (typeof gate.listVerificationChain === 'function') {
    const filter = {
      ...(ticketId ? { ticketId } : {}),
      ...(epicId ? { epicId } : {}),
      ...(nodeId ? { nodeId } : {}),
      workspaceRoot: ws.root,
    };
    const rounds = gate.listVerificationChain(filter).rounds;
    const matched = predecessorRunId
      ? rounds.find((r) => r.runId === predecessorRunId)
      : rounds.at(-1);
    if (matched) {
      resolvedTicketId = matched.ticketId;
      matchedExplicit = true;
    }
  }

  let evidence: Record<string, unknown> = {};
  if (typeof gate.listGateRuns === 'function') {
    // 仅在当前工作区归属的门禁记录里定位原轮次，禁止跨工作区命中。
    const runs = gate.listGateRuns(resolvedTicketId).filter((r) => {
      const evRoot = asStr(asRec(r.evidence).workspaceRoot);
      return evRoot === '' || evRoot === ws.root;
    });
    const record = predecessorRunId
      ? runs.find((r) => r.id === predecessorRunId)
      : runs.at(-1);
    if (record) {
      evidence = record.evidence ?? {};
      matchedExplicit = true;
    }
  }

  // 若显式传入了 predecessorRunId 且有可查询的链/历史记录却完全未命中，拒绝静默回退到无关轮次。
  if (
    predecessorRunId !== null
    && !matchedExplicit
    && (typeof gate.listVerificationChain === 'function' || typeof gate.listGateRuns === 'function')
  ) {
    return { error: reject(404, 'not_found', `当前工作区未找到原验证轮次 ${predecessorRunId}`) };
  }

  const hasExplicitCommands = Array.isArray(evidence.commands);
  const explicitCommands = hasExplicitCommands
    ? (evidence.commands as unknown[]).filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    : [];
  const scopedCommands = ws.checks
    .filter((c) => c.taskIds === 'all' || (nodeId !== undefined && Array.isArray(c.taskIds) && c.taskIds.includes(nodeId)))
    .map((c) => c.command);
  // 若原轮次已显式记录 commands（包括空数组），原样复用该轮配置；仅在无记录时回退工作区检查列表。
  const commands = hasExplicitCommands
    ? explicitCommands
    : scopedCommands.length > 0
      ? scopedCommands
      : ws.checks.map((c) => c.command);

  const formalDiffCheck = asRec(evidence.formalDiffCheck);
  const duplicateCheck = asRec(evidence.duplicateCheck);
  const repoKey = asStr(evidence.repoKey) || undefined;
  const evidenceEpicId = asStr(evidence.epicId) || epicId || undefined;
  const evidenceNodeId = asStr(evidence.nodeId) || nodeId;

  return {
    target: {
      ticketId: resolvedTicketId,
      workspaceRoot: ws.root,
      commands,
      runFormalDiff: typeof formalDiffCheck.status === 'string' && formalDiffCheck.status !== 'disabled',
      runDuplicateCheck: typeof duplicateCheck.status === 'string' && duplicateCheck.status !== 'disabled',
      ...(enforcementMode(evidence.formalDiffMode) ? { formalDiffMode: enforcementMode(evidence.formalDiffMode)! } : {}),
      ...(enforcementMode(evidence.duplicateCheckMode) ? { duplicateCheckMode: enforcementMode(evidence.duplicateCheckMode)! } : {}),
      ...(repoKey ? { repoKey } : {}),
      ...(evidenceEpicId ? { epicId: evidenceEpicId } : {}),
      ...(evidenceNodeId ? { nodeId: evidenceNodeId } : {}),
      predecessorRunId,
    },
    hint: { epicId: evidenceEpicId || epicId, ...(evidenceNodeId ? { nodeId: evidenceNodeId } : {}) },
  };
}

/** 把解析结果投影为 `evaluatePrePrGate` 的完整入参。 */
export function reverifyGateInput(target: ResolvedReverifyTarget): EvaluatePrePrGateInput {
  return {
    ticketId: target.ticketId,
    workspaceRoot: target.workspaceRoot,
    commands: target.commands,
    runFormalDiff: target.runFormalDiff,
    runDuplicateCheck: target.runDuplicateCheck,
    ...(target.formalDiffMode ? { formalDiffMode: target.formalDiffMode } : {}),
    ...(target.duplicateCheckMode ? { duplicateCheckMode: target.duplicateCheckMode } : {}),
    ...(target.repoKey ? { repoKey: target.repoKey } : {}),
    ...(target.epicId ? { epicId: target.epicId } : {}),
    ...(target.nodeId ? { nodeId: target.nodeId } : {}),
  };
}

/** 一次已提交的执行控制记录，供 `controls/read` 回读。 */
export interface UiControlRecord {
  intentId: string;
  projectId: string;
  workspaceId: string;
  goalId: string | null;
  taskId: string | null;
  runId: string | null;
  kind: string;
  status: 'queued' | 'applied';
  requestedAt: string;
  reason: string | null;
}

/** 生成稳定短 SHA-256 哈希串（复用 contracts 唯一正本）。 */
export { sha256Hex } from '@dsh-workbench/workbench-contracts/fingerprint';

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

