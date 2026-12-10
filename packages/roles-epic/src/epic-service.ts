import { randomUUID } from 'node:crypto';
import { isValidWorktreeBaseRef } from './worktree-manager.js';
import {
  createStandaloneSqlStore,
  ensureWorkbenchSchema,
  type RoleKind,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';

export type EpicStatus = 'draft' | 'awaiting_confirm' | 'active' | 'done' | 'cancelled';
export type EpicMode = 'plan_only' | 'execute';
export type EpicNodeMergePolicy = 'auto_merge' | 'keep_branch' | 'discard';
export type EpicNodeStatus =
  | 'pending'
  | 'ready'
  | 'active'
  | 'verifying'
  | 'awaiting_decision'
  | 'paused'
  | 'done'
  | 'failed'
  | 'blocked';
/** 节点正交处置状态（与执行阶段 `status` 正交）：支持未来意图、延后、取消或被后续节点替代。 */
export type EpicNodeDisposition = 'active' | 'future_intent' | 'deferred' | 'cancelled' | 'superseded';
export type EpicNodeRunOutcome = 'passed' | 'retry' | 'failed' | 'escalated' | 'cancelled';

/** Epic 阶段定义：支持将长程 DAG 分组为有序阶段（Phase）。 */
export interface EpicPhase {
  id: string;
  title: string;
  order: number;
  description?: string;
}

/** 单次任务节点执行尝试记录：绑定会话、工作线、架构快照、门禁流水与真实起止时间戳。 */
export interface EpicNodeRun {
  runId: string;
  parentCommitOid?: string | null;
  metrics?: Record<string, number>;
  worktreeMerged?: boolean;
  /** Effective settlement policy, including a per-run override. */
  mergePolicy?: EpicNodeMergePolicy;
  attempt: number;
  sessionId: string | null;
  lineRef?: string;
  /** 隔离工作树所属主仓库根路径（持久化于 dag_json，用于进程重启后恢复合并/清理）。 */
  repoRoot?: string;
  /** 隔离工作树标识（持久化于 dag_json，对应分支 `wb/<worktreeId>`）。 */
  worktreeId?: string;
  /** 隔离工作树磁盘路径（持久化于 dag_json，用于重启后定位未提交变更与工作区状态）。 */
  worktreePath?: string;
  commitOid?: string | null;
  startTreeOid?: string | null;
  endTreeOid?: string | null;
  archSnapshotId?: string | null;
  gateRunId?: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | EpicNodeRunOutcome;
  /** 显式标记纯启动失败审计记录；不得用 sessionId 是否为空推断 attempt 是否真实执行。 */
  isLaunchFailureAudit?: true;
  summary?: string;
}

/** 计划修订摘要：记录每次变更受影响的节点范围，便于 Plan/Decide 展示改动影响。 */
export interface EpicRevisionRecord {
  revision: number;
  reason: string;
  updatedAt: string;
  addedNodes: string[];
  modifiedNodes: string[];
  removedNodes: string[];
}

export interface EpicNodeInput {
  baseRef?: string;
  mergePolicy?: EpicNodeMergePolicy;
  id: string;
  title: string;
  description?: string;
  moduleId?: string;
  phaseId?: string;
  batchId?: string;
  claimPaths?: readonly string[];
  assigneeRole?: RoleKind;
  dependsOn?: readonly string[];
  status?: EpicNodeStatus;
  disposition?: EpicNodeDisposition;
  dispositionReason?: string;
  replacedByTaskId?: string | null;
  statusReason?: string;
  ticketId?: string | null;
  sessionId?: string | null;
  lineRef?: string;
  workspaceRoot?: string;
  archSnapshotId?: string | null;
  acceptanceCriteria?: readonly string[];
  attempts?: readonly EpicNodeRun[];
}

export interface EpicDagNode {
  baseRef?: string;
  mergePolicy?: EpicNodeMergePolicy;
  id: string;
  title: string;
  description?: string;
  moduleId?: string;
  phaseId?: string;
  batchId?: string;
  claimPaths?: string[];
  assigneeRole?: RoleKind;
  dependsOn: string[];
  status: EpicNodeStatus;
  disposition?: EpicNodeDisposition;
  dispositionReason?: string;
  replacedByTaskId?: string | null;
  statusReason?: string;
  ticketId: string | null;
  sessionId?: string | null;
  lineRef?: string;
  workspaceRoot?: string;
  archSnapshotId?: string | null;
  acceptanceCriteria?: string[];
  attempts?: EpicNodeRun[];
}

export interface EpicContract {
  id: string;
  moduleId: string;
  summary: string;
  paths?: string[];
  /** 契约递增版本号（由 `upsertEpicContract` 自动维护）。 */
  version?: number;
  /** 契约最近更新时间戳（ISO 8601）。 */
  updatedAt?: string;
  /** 契约最近更新者（如 `advisor` / `coordinator`）。 */
  updatedBy?: string;
}

export interface CreateEpicInput {
  repoKey: string;
  title: string;
  objective?: string;
  acceptanceCriteria?: readonly string[];
  lineRef?: string;
  baseCommitOid?: string | null;
  baseArchSnapshotId?: string | null;
  rootTicketId?: string | null;
  phases?: readonly EpicPhase[];
  nodes: readonly EpicNodeInput[];
  contracts?: readonly EpicContract[];
  mode?: EpicMode;
}

export interface ReviseEpicInput {
  title?: string;
  objective?: string;
  acceptanceCriteria?: readonly string[];
  phases?: readonly EpicPhase[];
  nodes?: readonly EpicNodeInput[];
  contracts?: readonly EpicContract[];
  reason: string;
}

export interface StartNodeAttemptInput {
  parentCommitOid?: string | null;
  runId?: string;
  sessionId: string | null;
  ticketId?: string | null;
  lineRef?: string;
  workspaceRoot?: string;
  /** 隔离工作树所属主仓库根路径（仅 worktree 隔离模式传入并持久化）。 */
  repoRoot?: string;
  /** 隔离工作树标识（仅 worktree 隔离模式传入并持久化）。 */
  worktreeId?: string;
  /** 隔离工作树磁盘路径（仅 worktree 隔离模式传入并持久化）。 */
  worktreePath?: string;
  commitOid?: string | null;
  startTreeOid?: string | null;
  archSnapshotId?: string | null;
  assigneeRole?: RoleKind;
}

type AttemptSettlementPatch = Pick<EpicNodeRun, 'commitOid' | 'worktreeMerged' | 'mergePolicy' | 'metrics' | 'summary'>;

export interface FinishNodeAttemptInput extends AttemptSettlementPatch {
  outcome: EpicNodeRunOutcome;
  gateRunId?: string | null;
  endTreeOid?: string | null;
  archSnapshotId?: string | null;
}

export interface ClaimOverlapWarning {
  nodeA: string;
  nodeB: string;
  reason: 'same_module_unserialized' | 'overlapping_claim_path';
  target: string;
}

export interface EpicRecord {
  id: string;
  repoKey: string;
  rootTicketId: string | null;
  title: string;
  objective?: string;
  acceptanceCriteria?: string[];
  lineRef?: string;
  baseCommitOid?: string | null;
  baseArchSnapshotId?: string | null;
  status: EpicStatus;
  mode: EpicMode;
  phases?: EpicPhase[];
  nodes: EpicDagNode[];
  contracts: EpicContract[];
  revision?: number;
  revisions?: EpicRevisionRecord[];
  createdAt: string;
  updatedAt: string;
}

/** 保持 `workbench_epics.dag_json` 零表结构变更的前向兼容封装格式。 */
interface StoredDagEnvelopeV2 {
  version: 2;
  objective?: string;
  acceptanceCriteria?: string[];
  lineRef?: string;
  baseCommitOid?: string | null;
  baseArchSnapshotId?: string | null;
  phases?: EpicPhase[];
  nodes: EpicDagNode[];
  revision?: number;
  revisions?: EpicRevisionRecord[];
}

interface RawEpicRow {
  id: string;
  repo_key: string;
  root_ticket_id: string | null;
  title: string;
  status: EpicStatus;
  mode: EpicMode;
  dag_json: string;
  contracts_json: string;
  created_at: string;
  updated_at: string;
}

const VALID_NODE_STATUSES = new Set<EpicNodeStatus>([
  'pending',
  'ready',
  'active',
  'verifying',
  'awaiting_decision',
  'paused',
  'done',
  'failed',
  'blocked',
]);

const VALID_NODE_DISPOSITIONS = new Set<EpicNodeDisposition>([
  'active',
  'future_intent',
  'deferred',
  'cancelled',
  'superseded',
]);

function isDispositionDropped(disposition: EpicNodeDisposition | undefined): boolean {
  return disposition === 'deferred' || disposition === 'cancelled' || disposition === 'superseded';
}

function areAllRunnableNodesDone(nodes: readonly EpicDagNode[]): boolean {
  return nodes.every(
    node =>
      isDispositionDropped(node.disposition)
      || (node.disposition !== 'future_intent' && node.status === 'done'),
  );
}

function normalizePathsList(paths: readonly string[] | undefined): string[] | undefined {
  if (!paths || paths.length === 0) return undefined;
  const cleaned = paths
    .map(p => p.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter(Boolean);
  return cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

function validatePhases(rawPhases: readonly EpicPhase[] | undefined): EpicPhase[] | undefined {
  if (!rawPhases || rawPhases.length === 0) return undefined;
  const seen = new Set<string>();
  const out: EpicPhase[] = [];
  for (const raw of rawPhases) {
    const id = raw.id?.trim();
    const title = raw.title?.trim();
    if (!id) throw new Error('Epic phase id must be a non-empty string');
    if (!title) throw new Error(`Epic phase "${id}" must have a non-empty title`);
    if (seen.has(id)) throw new Error(`Duplicate epic phase id: ${id}`);
    seen.add(id);
    out.push({
      id,
      title,
      order: Number.isFinite(raw.order) ? raw.order : out.length,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
    });
  }
  out.sort((a, b) => a.order - b.order);
  return out;
}

function isMergePolicy(value: unknown): value is EpicNodeMergePolicy {
  return value === 'auto_merge' || value === 'keep_branch' || value === 'discard';
}

export function normalizeNodeBranchOptions(baseRef: unknown, mergePolicy: unknown): Pick<EpicNodeInput, 'baseRef' | 'mergePolicy'> {
  const options: Pick<EpicNodeInput, 'baseRef' | 'mergePolicy'> = {};
  if (baseRef !== undefined) {
    if (!isValidWorktreeBaseRef(baseRef)) {
      throw new Error('baseRef must contain 1–256 characters, with no leading dash, whitespace or control characters');
    }
    options.baseRef = baseRef;
  }
  if (mergePolicy !== undefined) {
    if (!isMergePolicy(mergePolicy)) {
      throw new Error(`Invalid mergePolicy: ${String(mergePolicy)}`);
    }
    options.mergePolicy = mergePolicy;
  }
  return options;
}

export function normalizeAttemptMetrics(metrics: unknown, legacy = false): Record<string, number> | undefined {
  if (metrics === undefined) return undefined;
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
    if (legacy) return undefined;
    throw new Error('metrics must be an object');
  }
  const entries = Object.entries(metrics);
  if (!legacy && entries.length > 64) throw new Error('metrics supports at most 64 entries');
  const valid: Array<[string, number]> = [];
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
      if (legacy) continue;
      throw new Error(`Invalid metrics key: ${JSON.stringify(key)}`);
    }
    if (typeof value === 'number' && Number.isFinite(value)) valid.push([key, value]);
    if (legacy && valid.length === 64) break;
  }
  return valid.length ? Object.fromEntries(valid) : undefined;
}

function normalizeRun(run: EpicNodeRun): EpicNodeRun {
  const { metrics, ...rest } = run;
  const normalized = normalizeAttemptMetrics(metrics);
  return normalized ? { ...rest, metrics: normalized } : rest;
}

function applySettlementPatch(run: EpicNodeRun, patch: AttemptSettlementPatch): EpicNodeRun {
  return normalizeRun({
    ...run,
    ...(patch.commitOid !== undefined ? { commitOid: patch.commitOid } : {}),
    ...(patch.worktreeMerged !== undefined ? { worktreeMerged: patch.worktreeMerged } : {}),
    ...(patch.mergePolicy !== undefined ? normalizeNodeBranchOptions(undefined, patch.mergePolicy) : {}),
    ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
    ...(patch.metrics !== undefined ? { metrics: patch.metrics } : {}),
  });
}

function hydrateNode(node: EpicDagNode): EpicDagNode {
  const { baseRef, mergePolicy, attempts, ...rest } = node;
  return {
    ...rest,
    ...(isValidWorktreeBaseRef(baseRef) ? { baseRef } : {}),
    ...(isMergePolicy(mergePolicy) ? { mergePolicy } : {}),
    ...(Array.isArray(attempts) ? { attempts: attempts.map(({ metrics, mergePolicy: policy, ...run }) => {
      const normalized = normalizeAttemptMetrics(metrics, true);
      return { ...run, ...(isMergePolicy(policy) ? { mergePolicy: policy } : {}), ...(normalized ? { metrics: normalized } : {}) };
    }) } : {}),
  };
}

function validateDag(
  rawNodes: readonly EpicNodeInput[],
  phases?: readonly EpicPhase[],
): EpicDagNode[] {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    throw new Error('Epic DAG must include at least one node');
  }

  const phaseIds = phases ? new Set(phases.map(p => p.id)) : null;
  const normalized: EpicDagNode[] = [];
  const idSet = new Set<string>();

  for (const raw of rawNodes) {
    const id = raw.id?.trim();
    const title = raw.title?.trim();
    if (!id) throw new Error('Epic node id must be a non-empty string');
    if (!title) throw new Error(`Epic node "${id}" must have a non-empty title`);
    if (idSet.has(id)) throw new Error(`Duplicate epic node id: ${id}`);
    idSet.add(id);

    const status: EpicNodeStatus = raw.status ?? 'pending';
    if (!VALID_NODE_STATUSES.has(status)) {
      throw new Error(`Invalid node status "${String(status)}" for node "${id}"`);
    }

    const disposition: EpicNodeDisposition | undefined = raw.disposition;
    if (disposition !== undefined && !VALID_NODE_DISPOSITIONS.has(disposition)) {
      throw new Error(`Invalid node disposition "${String(disposition)}" for node "${id}"`);
    }

    const phaseId = raw.phaseId?.trim() || undefined;
    if (phaseId && phaseIds && !phaseIds.has(phaseId)) {
      throw new Error(`Epic node "${id}" references missing phaseId "${phaseId}"`);
    }

    const claimPaths = normalizePathsList(raw.claimPaths);
    const acceptanceCriteria = raw.acceptanceCriteria
      ?.map((s: string) => s.trim())
      .filter(Boolean);

    normalized.push({
      id,
      title,
      ...normalizeNodeBranchOptions(raw.baseRef, raw.mergePolicy),
      ...(raw.description !== undefined ? { description: raw.description } : {}),
      ...(raw.moduleId !== undefined ? { moduleId: raw.moduleId } : {}),
      ...(phaseId !== undefined ? { phaseId } : {}),
      ...(raw.batchId?.trim() ? { batchId: raw.batchId.trim() } : {}),
      ...(claimPaths ? { claimPaths } : {}),
      ...(raw.assigneeRole !== undefined ? { assigneeRole: raw.assigneeRole } : {}),
      dependsOn: [...new Set<string>(raw.dependsOn ?? [])],
      status,
      ...(disposition !== undefined ? { disposition } : {}),
      ...(raw.dispositionReason !== undefined ? { dispositionReason: raw.dispositionReason } : {}),
      ...(raw.replacedByTaskId !== undefined ? { replacedByTaskId: raw.replacedByTaskId } : {}),
      ...(raw.statusReason !== undefined ? { statusReason: raw.statusReason } : {}),
      ticketId: raw.ticketId ?? null,
      ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
      ...(raw.lineRef?.trim() ? { lineRef: raw.lineRef.trim() } : {}),
      ...(raw.workspaceRoot?.trim() ? { workspaceRoot: raw.workspaceRoot.trim() } : {}),
      ...(raw.archSnapshotId !== undefined ? { archSnapshotId: raw.archSnapshotId } : {}),
      ...(acceptanceCriteria && acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
      ...(raw.attempts && raw.attempts.length > 0 ? { attempts: raw.attempts.map(normalizeRun) } : {}),
    });
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of normalized) {
    indegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of normalized) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        throw new Error(`Epic DAG contains a self-dependency on node "${node.id}"`);
      }
      if (!idSet.has(dep)) {
        throw new Error(`Epic node "${node.id}" depends on missing node "${dep}"`);
      }
      indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
      dependents.get(dep)!.push(node.id);
    }
  }

  // Kahn 拓扑排序严格拒绝任何环依赖。
  const queue: string[] = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const nextId of dependents.get(current) ?? []) {
      const nextDeg = (indegree.get(nextId) ?? 0) - 1;
      indegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }

  if (visited !== normalized.length) {
    throw new Error('Epic DAG contains a dependency cycle');
  }

  return normalized;
}

function buildReachability(nodes: readonly EpicDagNode[]): Map<string, Set<string>> {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const acc = new Set<string>();
    const node = byId.get(id);
    if (node) {
      for (const dep of node.dependsOn) {
        acc.add(dep);
        for (const anc of visit(dep)) acc.add(anc);
      }
    }
    memo.set(id, acc);
    return acc;
  };
  for (const node of nodes) visit(node.id);
  return memo;
}

function pathsPrefixOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * 检测无前后序依赖却声明了重叠模块或路径的并发节点对（用于计划风险预警与并发派发隔离）。
 */
export function detectClaimOverlaps(nodes: readonly EpicDagNode[]): ClaimOverlapWarning[] {
  const ancestors = buildReachability(nodes);
  const warnings: ClaimOverlapWarning[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      if (a.status === 'done' || b.status === 'done') continue;
      // 存在明确先后依赖时允许先后触摸相同模块/文件。
      if (ancestors.get(a.id)?.has(b.id) || ancestors.get(b.id)?.has(a.id)) continue;

      const aPaths = a.claimPaths ?? [];
      const bPaths = b.claimPaths ?? [];
      let overlappedPath: string | null = null;
      for (const pa of aPaths) {
        for (const pb of bPaths) {
          if (pathsPrefixOverlap(pa, pb)) {
            overlappedPath = pa.length >= pb.length ? pa : pb;
            break;
          }
        }
        if (overlappedPath) break;
      }

      if (overlappedPath) {
        warnings.push({
          nodeA: a.id,
          nodeB: b.id,
          reason: 'overlapping_claim_path',
          target: overlappedPath,
        });
      } else if (a.moduleId && b.moduleId && a.moduleId === b.moduleId) {
        warnings.push({
          nodeA: a.id,
          nodeB: b.id,
          reason: 'same_module_unserialized',
          target: a.moduleId,
        });
      }
    }
  }
  return warnings;
}

function serializeDagPayload(epic: {
  objective?: string;
  acceptanceCriteria?: string[];
  lineRef?: string;
  baseCommitOid?: string | null;
  baseArchSnapshotId?: string | null;
  phases?: EpicPhase[];
  nodes: EpicDagNode[];
  revision?: number;
  revisions?: EpicRevisionRecord[];
}): string {
  const hasExtended =
    epic.objective !== undefined
    || epic.acceptanceCriteria !== undefined
    || epic.lineRef !== undefined
    || epic.baseCommitOid !== undefined
    || epic.baseArchSnapshotId !== undefined
    || epic.phases !== undefined
    || epic.revision !== undefined
    || epic.revisions !== undefined;

  if (!hasExtended) {
    return JSON.stringify(epic.nodes);
  }
  const envelope: StoredDagEnvelopeV2 = {
    version: 2,
    ...(epic.objective !== undefined ? { objective: epic.objective } : {}),
    ...(epic.acceptanceCriteria !== undefined ? { acceptanceCriteria: epic.acceptanceCriteria } : {}),
    ...(epic.lineRef !== undefined ? { lineRef: epic.lineRef } : {}),
    ...(epic.baseCommitOid !== undefined ? { baseCommitOid: epic.baseCommitOid } : {}),
    ...(epic.baseArchSnapshotId !== undefined ? { baseArchSnapshotId: epic.baseArchSnapshotId } : {}),
    ...(epic.phases !== undefined ? { phases: epic.phases } : {}),
    nodes: epic.nodes,
    ...(epic.revision !== undefined ? { revision: epic.revision } : {}),
    ...(epic.revisions !== undefined ? { revisions: epic.revisions } : {}),
  };
  return JSON.stringify(envelope);
}

function hydrateRow(row: RawEpicRow): EpicRecord {
  const parsed = JSON.parse(row.dag_json) as EpicDagNode[] | StoredDagEnvelopeV2;
  if (Array.isArray(parsed)) {
    return {
      id: row.id,
      repoKey: row.repo_key,
      rootTicketId: row.root_ticket_id,
      title: row.title,
      status: row.status,
      mode: row.mode,
      nodes: parsed.map(hydrateNode),
      contracts: JSON.parse(row.contracts_json) as EpicContract[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  return {
    id: row.id,
    repoKey: row.repo_key,
    rootTicketId: row.root_ticket_id,
    title: row.title,
    ...(parsed.objective !== undefined ? { objective: parsed.objective } : {}),
    ...(parsed.acceptanceCriteria !== undefined ? { acceptanceCriteria: parsed.acceptanceCriteria } : {}),
    ...(parsed.lineRef !== undefined ? { lineRef: parsed.lineRef } : {}),
    ...(parsed.baseCommitOid !== undefined ? { baseCommitOid: parsed.baseCommitOid } : {}),
    ...(parsed.baseArchSnapshotId !== undefined ? { baseArchSnapshotId: parsed.baseArchSnapshotId } : {}),
    status: row.status,
    mode: row.mode,
    ...(parsed.phases !== undefined ? { phases: parsed.phases } : {}),
    nodes: parsed.nodes.map(hydrateNode),
    contracts: JSON.parse(row.contracts_json) as EpicContract[],
    ...(parsed.revision !== undefined ? { revision: parsed.revision } : {}),
    ...(parsed.revisions !== undefined ? { revisions: parsed.revisions } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * M3 Epic DAG 分解、`plan_only -> execute` 状态机、多阶段分组、工作线/架构版本锚点与长程尝试流水服务。
 */
export class EpicDagService {
  private readonly store: WorkbenchSqlStore;
  private readonly closeOwnedStore: (() => void) | null;

  constructor(store?: WorkbenchSqlStore) {
    if (store) {
      this.store = store;
      this.closeOwnedStore = null;
      ensureWorkbenchSchema(this.store);
    } else {
      const standalone = createStandaloneSqlStore(':memory:');
      this.store = standalone;
      this.closeOwnedStore = () => standalone.close();
    }
  }

  createEpic(input: CreateEpicInput): EpicRecord {
    const repoKey = input.repoKey.trim();
    const title = input.title.trim();
    if (!repoKey) throw new Error('repoKey must be a non-empty string');
    if (!title) throw new Error('title must be a non-empty string');

    const phases = validatePhases(input.phases);
    const nodes = validateDag(input.nodes, phases);
    const contracts = [...(input.contracts ?? [])];
    const mode: EpicMode = input.mode ?? 'plan_only';
    const status: EpicStatus = mode === 'execute' ? 'active' : 'awaiting_confirm';
    const id = `epic_${randomUUID()}`;
    const now = new Date().toISOString();
    const objective = input.objective?.trim() || undefined;
    const acceptanceCriteria = input.acceptanceCriteria?.map(s => s.trim()).filter(Boolean);
    const lineRef = input.lineRef?.trim() || undefined;

    const record: EpicRecord = {
      id,
      repoKey,
      rootTicketId: input.rootTicketId ?? null,
      title,
      ...(objective !== undefined ? { objective } : {}),
      ...(acceptanceCriteria && acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
      ...(lineRef !== undefined ? { lineRef } : {}),
      ...(input.baseCommitOid !== undefined ? { baseCommitOid: input.baseCommitOid } : {}),
      ...(input.baseArchSnapshotId !== undefined ? { baseArchSnapshotId: input.baseArchSnapshotId } : {}),
      status,
      mode,
      ...(phases !== undefined ? { phases } : {}),
      nodes,
      contracts,
      revision: 1,
      revisions: [
        {
          revision: 1,
          reason: '初始规划基线',
          updatedAt: now,
          addedNodes: nodes.map(n => n.id),
          modifiedNodes: [],
          removedNodes: [],
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.store.atomic(() => {
      this.store.db
        .prepare(
          `INSERT INTO workbench_epics (id, repo_key, root_ticket_id, title, status, mode, dag_json, contracts_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.repoKey,
          record.rootTicketId,
          record.title,
          record.status,
          record.mode,
          serializeDagPayload(record),
          JSON.stringify(record.contracts),
          now,
          now,
        );
    });

    return record;
  }

  /**
   * 修订既有 Epic 计划（保留既有已完成节点及运行历史，计算精确影响面并递增修订版本）。
   */
  reviseEpic(epicId: string, input: ReviseEpicInput): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot revise cancelled epic "${epicId}"`);
      }

      const reason = input.reason.trim();
      if (!reason) throw new Error('reviseEpic requires a non-empty reason');

      const nextTitle = input.title?.trim() || existing.title;
      const nextPhases = input.phases !== undefined ? validatePhases(input.phases) : existing.phases;
      const nextContracts = input.contracts !== undefined ? [...input.contracts] : existing.contracts;

      let nextNodes = existing.nodes;
      const prevById = new Map(existing.nodes.map(n => [n.id, n]));
      const addedNodes: string[] = [];
      const modifiedNodes: string[] = [];
      const removedNodes: string[] = [];

      if (input.nodes !== undefined) {
        const mergedInputs: EpicNodeInput[] = input.nodes.map(candidate => {
          const prev = prevById.get(candidate.id.trim());
          if (!prev) return candidate;
          return {
            ...candidate,
            status: candidate.status ?? prev.status,
            disposition: candidate.disposition ?? prev.disposition,
            dispositionReason: candidate.dispositionReason ?? prev.dispositionReason,
            replacedByTaskId: candidate.replacedByTaskId !== undefined ? candidate.replacedByTaskId : prev.replacedByTaskId,
            statusReason: candidate.statusReason ?? prev.statusReason,
            ticketId: candidate.ticketId !== undefined ? candidate.ticketId : prev.ticketId,
            sessionId: candidate.sessionId !== undefined ? candidate.sessionId : prev.sessionId,
            attempts: candidate.attempts ?? prev.attempts,
            baseRef: candidate.baseRef !== undefined ? candidate.baseRef : prev.baseRef,
            mergePolicy: candidate.mergePolicy !== undefined ? candidate.mergePolicy : prev.mergePolicy,
            lineRef: candidate.lineRef ?? prev.lineRef,
            workspaceRoot: candidate.workspaceRoot ?? prev.workspaceRoot,
            archSnapshotId: candidate.archSnapshotId !== undefined ? candidate.archSnapshotId : prev.archSnapshotId,
          };
        });
        nextNodes = validateDag(mergedInputs, nextPhases);
        const nextIds = new Set(nextNodes.map(n => n.id));
        for (const node of nextNodes) {
          const prev = prevById.get(node.id);
          if (!prev) {
            addedNodes.push(node.id);
          } else if (JSON.stringify(prev) !== JSON.stringify(node)) {
            modifiedNodes.push(node.id);
          }
        }
        for (const prev of existing.nodes) {
          if (!nextIds.has(prev.id)) removedNodes.push(prev.id);
        }
      }

      const now = new Date().toISOString();
      const nextRevision = (existing.revision ?? 1) + 1;
      const revisions: EpicRevisionRecord[] = [
        ...(existing.revisions ?? []),
        {
          revision: nextRevision,
          reason,
          updatedAt: now,
          addedNodes,
          modifiedNodes,
          removedNodes,
        },
      ].slice(-20);

      const allDone = areAllRunnableNodesDone(nextNodes);
      const nextStatus: EpicStatus =
        allDone && existing.mode === 'execute'
          ? 'done'
          : existing.status === 'done' && !allDone
            ? 'active'
            : existing.status;

      const updated: EpicRecord = {
        ...existing,
        title: nextTitle,
        status: nextStatus,
        ...(input.objective !== undefined ? { objective: input.objective.trim() || undefined } : {}),
        ...(input.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: input.acceptanceCriteria.map(s => s.trim()).filter(Boolean) }
          : {}),
        ...(nextPhases !== undefined ? { phases: nextPhases } : {}),
        nodes: nextNodes,
        contracts: nextContracts,
        revision: nextRevision,
        revisions,
        updatedAt: now,
      };

      this.store.db
        .prepare(
          `UPDATE workbench_epics
           SET title = ?, status = ?, dag_json = ?, contracts_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          updated.title,
          updated.status,
          serializeDagPayload(updated),
          JSON.stringify(updated.contracts),
          now,
          epicId,
        );

      return updated;
    });
  }

  /**
   * 在 SQLite 事务内仅当 Epic 尚未记录 `baseCommitOid` 时写入阶段/目标基准提交 OID，
   * 并直接返回数据库中的最终权威 OID（复用 `workbench_epics.dag_json`，零新增表，支持重启恢复）。
   */
  setBaseCommitOidIfUnset(epicId: string, baseCommitOid: string): string | null {
    const trimmed = baseCommitOid.trim();
    return this.store.atomic(() => {
      if (!trimmed) {
        return this.getEpic(epicId)?.baseCommitOid?.trim() || null;
      }

      // 第一条语句直接尝试条件写，避免外部 store.atomic() 使用延迟 SAVEPOINT 时
      // 先 SELECT 建立旧快照、再 UPDATE 触发 SQLITE_BUSY_SNAPSHOT。JSON1 仅 patch
      // 现有 dag_json 的 baseCommitOid 字段；历史数组格式无损升级为 v2 envelope。
      const now = new Date().toISOString();
      this.store.db
        .prepare(
          `UPDATE workbench_epics
           SET dag_json = CASE
                 WHEN json_type(dag_json) = 'array'
                   THEN json_object('version', 2, 'nodes', json(dag_json), 'baseCommitOid', ?)
                 ELSE json_set(dag_json, '$.baseCommitOid', ?)
               END,
               updated_at = ?
           WHERE id = ?
             AND COALESCE(trim(json_extract(dag_json, '$.baseCommitOid')), '') = ''`,
        )
        .run(trimmed, trimmed, now, epicId);
      return this.getEpic(epicId)?.baseCommitOid?.trim() || null;
    });
  }

  /**
   * 新增或更新指定 Epic 的模块接口契约（严格复用 `workbench_epics.contracts_json` 列，零新增表）：
   * 自动递增契约 `version` 并写入 `updatedAt` / `updatedBy`。
   */
  upsertEpicContract(
    epicId: string,
    contract: Omit<EpicContract, 'version' | 'updatedAt'> & { version?: number },
    opts?: { updatedBy?: string },
  ): EpicRecord {
    const id = contract.id?.trim();
    const moduleId = contract.moduleId?.trim();
    const summary = contract.summary?.trim();
    if (!id) throw new Error('Contract id must be a non-empty string');
    if (!moduleId) throw new Error(`Contract "${id}" must have a non-empty moduleId`);
    if (!summary) throw new Error(`Contract "${id}" must have a non-empty summary`);

    const paths = normalizePathsList(contract.paths);
    const updatedBy = opts?.updatedBy?.trim() || contract.updatedBy?.trim() || undefined;

    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot update contract on cancelled epic "${epicId}"`);
      }

      const idx = existing.contracts.findIndex(c => c.id === id);
      const prev = idx >= 0 ? existing.contracts[idx] : undefined;
      // 已有无版本号契约视为基线 v1，首次更新递增至 v2；全新契约从 v1 起步。
      const prevVersion = prev ? (prev.version ?? 1) : 0;
      const nextVersion =
        typeof contract.version === 'number' && Number.isFinite(contract.version) && contract.version > prevVersion
          ? Math.floor(contract.version)
          : prevVersion + 1;
      const now = new Date().toISOString();

      const nextContract: EpicContract = {
        id,
        moduleId,
        summary,
        ...(paths ? { paths } : {}),
        version: nextVersion,
        updatedAt: now,
        ...(updatedBy !== undefined ? { updatedBy } : {}),
      };

      const nextContracts = [...existing.contracts];
      if (idx >= 0) {
        nextContracts[idx] = nextContract;
      } else {
        nextContracts.push(nextContract);
      }

      this.store.db
        .prepare('UPDATE workbench_epics SET contracts_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextContracts), now, epicId);

      return {
        ...existing,
        contracts: nextContracts,
        updatedAt: now,
      };
    });
  }

  confirmEpic(epicId: string): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled' || existing.status === 'done') {
        throw new Error(`Cannot confirm epic "${epicId}" in status "${existing.status}"`);
      }
      if (existing.status === 'active' && existing.mode === 'execute') {
        return existing;
      }
      const now = new Date().toISOString();
      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, mode = ?, updated_at = ? WHERE id = ?')
        .run('active', 'execute', now, epicId);
      return {
        ...existing,
        status: 'active',
        mode: 'execute',
        updatedAt: now,
      };
    });
  }

  updateNodeStatus(
    epicId: string,
    nodeId: string,
    status: EpicNodeStatus,
    ticketIdOrOpts?: string | null | { ticketId?: string | null; statusReason?: string },
  ): EpicRecord {
    if (!VALID_NODE_STATUSES.has(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const opts =
      ticketIdOrOpts !== undefined && ticketIdOrOpts !== null && typeof ticketIdOrOpts === 'object'
        ? ticketIdOrOpts
        : { ticketId: ticketIdOrOpts };
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot update cancelled epic: ${epicId}`);
      }

      let found = false;
      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        found = true;
        return {
          ...node,
          status,
          ...(opts.ticketId !== undefined ? { ticketId: opts.ticketId } : {}),
          ...(opts.statusReason !== undefined ? { statusReason: opts.statusReason } : {}),
        };
      });
      if (!found) {
        throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      }

      const allDone = areAllRunnableNodesDone(updatedNodes);
      const nextEpicStatus: EpicStatus = allDone
        ? 'done'
        : existing.status === 'done'
          ? 'active'
          : existing.status;
      const now = new Date().toISOString();

      const updated: EpicRecord = {
        ...existing,
        status: nextEpicStatus,
        nodes: updatedNodes,
        updatedAt: now,
      };

      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, dag_json = ?, updated_at = ? WHERE id = ?')
        .run(nextEpicStatus, serializeDagPayload(updated), now, epicId);

      return updated;
    });
  }

  /**
   * 变更单个节点的正交处置状态（`active` / `future_intent` / `deferred` / `cancelled` / `superseded`）。
   * 仅更新 `StoredDagEnvelopeV2` `dag_json` 与 `revision`，不修改 SQLite 6 表结构。
   */
  setNodeDisposition(
    epicId: string,
    nodeId: string,
    disposition: EpicNodeDisposition,
    options?: { reason?: string; replacedByTaskId?: string | null },
  ): EpicRecord {
    if (!VALID_NODE_DISPOSITIONS.has(disposition)) {
      throw new Error(`Invalid node disposition: ${String(disposition)}`);
    }
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot update cancelled epic: ${epicId}`);
      }

      let found = false;
      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        found = true;
        return {
          ...node,
          disposition,
          ...(options?.reason !== undefined ? { dispositionReason: options.reason } : {}),
          ...(options?.replacedByTaskId !== undefined ? { replacedByTaskId: options.replacedByTaskId } : {}),
        };
      });
      if (!found) {
        throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      }

      const now = new Date().toISOString();
      const nextRevision = (existing.revision ?? 1) + 1;
      const allDone = areAllRunnableNodesDone(updatedNodes);
      const nextEpicStatus: EpicStatus = allDone && existing.mode === 'execute'
        ? 'done'
        : existing.status === 'done' && !allDone
          ? 'active'
          : existing.status;

      const updated: EpicRecord = {
        ...existing,
        status: nextEpicStatus,
        nodes: updatedNodes,
        revision: nextRevision,
        updatedAt: now,
      };

      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, dag_json = ?, updated_at = ? WHERE id = ?')
        .run(nextEpicStatus, serializeDagPayload(updated), now, epicId);

      return updated;
    });
  }

  /**
   * 为节点开启一条新的长程执行尝试：记录精确时间与 Agent 会话/分支/架构快照锚点，驱动任务图与工作线直达联动。
   */
  recordNodeAttemptStart(
    epicId: string,
    nodeId: string,
    input: StartNodeAttemptInput,
  ): { epic: EpicRecord; run: EpicNodeRun } {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot start attempt on cancelled epic "${epicId}"`);
      }

      const now = new Date().toISOString();
      const runId = input.runId?.trim() || `run_${randomUUID().slice(0, 12)}`;
      let createdRun: EpicNodeRun | null = null;

      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        const prevAttempts = node.attempts ?? [];
        const attempt = prevAttempts.length + 1;
        const lineRef = input.lineRef ?? node.lineRef ?? existing.lineRef;
        const repoRoot = input.repoRoot?.trim() || undefined;
        const worktreeId = input.worktreeId?.trim() || undefined;
        const worktreePath = input.worktreePath?.trim() || undefined;
        const archSnapshotId =
          input.archSnapshotId !== undefined
            ? input.archSnapshotId
            : node.archSnapshotId !== undefined
              ? node.archSnapshotId
              : existing.baseArchSnapshotId ?? null;

        createdRun = {
          runId,
          attempt,
          sessionId: input.sessionId,
          ...(lineRef !== undefined ? { lineRef } : {}),
          ...(repoRoot !== undefined ? { repoRoot } : {}),
          ...(worktreeId !== undefined ? { worktreeId } : {}),
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(input.commitOid !== undefined ? { commitOid: input.commitOid } : {}),
          ...(input.parentCommitOid !== undefined ? { parentCommitOid: input.parentCommitOid } : {}),
          ...(input.startTreeOid !== undefined ? { startTreeOid: input.startTreeOid } : {}),
          ...(archSnapshotId !== undefined ? { archSnapshotId } : {}),
          gateRunId: null,
          startedAt: now,
          finishedAt: null,
          status: 'running',
        };

        return {
          ...node,
          status: 'active' as const,
          ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
          sessionId: input.sessionId,
          ...(input.assigneeRole !== undefined ? { assigneeRole: input.assigneeRole } : {}),
          ...(lineRef !== undefined ? { lineRef } : {}),
          ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
          ...(archSnapshotId !== undefined ? { archSnapshotId } : {}),
          attempts: [...prevAttempts, createdRun],
        };
      });

      if (!createdRun) {
        throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      }

      const updated: EpicRecord = {
        ...existing,
        status: existing.status === 'done' ? 'active' : existing.status,
        nodes: updatedNodes,
        updatedAt: now,
      };

      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, dag_json = ?, updated_at = ? WHERE id = ?')
        .run(updated.status, serializeDagPayload(updated), now, epicId);

      return { epic: updated, run: createdRun };
    });
  }

  /**
   * 追加一条已结束的启动失败诊断，不改写节点状态、sessionId、workspaceRoot 或既有活跃 attempt。
   * 诊断复用 attempts JSON（零新增表），用于重启后审计工作树残留与清理失败。
   */
  recordNodeLaunchFailure(
    epicId: string,
    nodeId: string,
    diagnostic: {
      repoRoot: string;
      worktreeId: string;
      worktreePath: string;
      summary: string;
    },
  ): EpicNodeRun {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      const now = new Date().toISOString();
      let createdRun: EpicNodeRun | null = null;
      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        const prevAttempts = node.attempts ?? [];
        createdRun = {
          runId: `run_${randomUUID().slice(0, 12)}`,
          attempt: prevAttempts.length + 1,
          sessionId: null,
          lineRef: `wb/${diagnostic.worktreeId}`,
          repoRoot: diagnostic.repoRoot,
          worktreeId: diagnostic.worktreeId,
          worktreePath: diagnostic.worktreePath,
          commitOid: existing.baseCommitOid ?? null,
          gateRunId: null,
          startedAt: now,
          finishedAt: now,
          status: 'failed',
          isLaunchFailureAudit: true,
          summary: diagnostic.summary,
        };
        return { ...node, attempts: [...prevAttempts, createdRun] };
      });
      if (!createdRun) throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      const updated: EpicRecord = { ...existing, nodes: updatedNodes, updatedAt: now };
      this.store.db
        .prepare('UPDATE workbench_epics SET dag_json = ?, updated_at = ? WHERE id = ?')
        .run(serializeDagPayload(updated), now, epicId);
      return createdRun;
    });
  }

  /**
   * 结算节点当次执行尝试：先回写该 attempt 的门禁/架构快照结论；仅在没有其他真实执行 attempt
   * 仍在运行时，才按编号最大的实际执行 attempt 结局更新父节点，避免旧结算覆盖运行中的新 attempt，
   * 同时确保乱序结束后最后一个运行中的 attempt 能释放父节点。启动失败审计记录不参与执行状态判定。
   */
  recordNodeAttemptFinish(
    epicId: string,
    nodeId: string,
    runId: string,
    input: FinishNodeAttemptInput,
  ): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot finish attempt on cancelled epic "${epicId}"`);
      }

      const now = new Date().toISOString();
      let matchedNode = false;
      let matchedRun = false;

      const nextStatusForOutcome: Record<EpicNodeRunOutcome, EpicNodeStatus> = {
        passed: 'done',
        retry: 'active',
        failed: 'failed',
        escalated: 'blocked',
        cancelled: 'pending',
      };

      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        matchedNode = true;
        const attempts = (node.attempts ?? []).map(run => {
          if (run.runId !== runId) return run;
          matchedRun = true;
          return {
            ...applySettlementPatch(run, input),
            finishedAt: now,
            status: input.outcome,
            ...(input.gateRunId !== undefined ? { gateRunId: input.gateRunId } : {}),
            ...(input.endTreeOid !== undefined ? { endTreeOid: input.endTreeOid } : {}),
            ...(input.archSnapshotId !== undefined ? { archSnapshotId: input.archSnapshotId } : {}),
          };
        });
        // 仅按显式标记排除启动失败审计；真实执行即使 sessionId 为 null 也必须参与收尾判定。
        const executionAttempts = attempts.filter(run => run.isLaunchFailureAudit !== true);
        const hasOtherRunningAttempt = executionAttempts.some(
          run => run.runId !== runId && run.status === 'running',
        );
        const latestExecutionAttempt = executionAttempts.reduce<EpicNodeRun | undefined>(
          (latest, run) => !latest || run.attempt > latest.attempt ? run : latest,
          undefined,
        );
        const latestOutcome = latestExecutionAttempt?.status;
        return {
          ...node,
          ...(hasOtherRunningAttempt
            ? { status: 'active' as const }
            : latestOutcome !== undefined && latestOutcome !== 'running'
              ? {
                  status: nextStatusForOutcome[latestOutcome],
                  ...(latestExecutionAttempt?.archSnapshotId !== undefined
                    ? { archSnapshotId: latestExecutionAttempt.archSnapshotId }
                    : {}),
                }
              : {}),
          attempts,
        };
      });

      if (!matchedNode) {
        throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      }
      if (!matchedRun) {
        throw new Error(`Run "${runId}" not found on node "${nodeId}" in epic "${epicId}"`);
      }

      const allDone = areAllRunnableNodesDone(updatedNodes);
      const nextEpicStatus: EpicStatus = allDone
        ? 'done'
        : existing.status === 'done'
          ? 'active'
          : existing.status;

      const updated: EpicRecord = {
        ...existing,
        status: nextEpicStatus,
        nodes: updatedNodes,
        updatedAt: now,
      };

      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, dag_json = ?, updated_at = ? WHERE id = ?')
        .run(updated.status, serializeDagPayload(updated), now, epicId);

      return updated;
    });
  }

  updateNodeAttemptSettlement(epicId: string, nodeId: string, runId: string, patch: AttemptSettlementPatch): EpicRecord {
    return this.store.atomic(() => {
      const epic = this.getEpic(epicId);
      const attempts = epic?.nodes.find(node => node.id === nodeId)?.attempts;
      const index = attempts?.findIndex(run => run.runId === runId) ?? -1;
      if (!epic || !attempts || index < 0) throw new Error(`Run ${runId} not found on ${epicId}/${nodeId}`);
      attempts[index] = applySettlementPatch(attempts[index]!, patch);
      epic.updatedAt = new Date().toISOString();
      this.store.db.prepare('UPDATE workbench_epics SET dag_json = ?, updated_at = ? WHERE id = ?')
        .run(serializeDagPayload(epic), epic.updatedAt, epicId);
      return epic;
    });
  }

  /**
   * 架构图反向“找 Agent”查询：按模块或文件路径定位所有归属于此处的任务节点及其绑定的 Agent 会话与分支版本。
   */
  findNodesByModuleOrPath(
    repoKey: string,
    query: { moduleId?: string; path?: string; includeCompleted?: boolean },
  ): Array<{ epicId: string; epicTitle: string; node: EpicDagNode }> {
    const cleanPath = query.path?.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    const results: Array<{ epicId: string; epicTitle: string; node: EpicDagNode }> = [];
    for (const epic of this.listEpics(repoKey)) {
      if (epic.status === 'cancelled') continue;
      for (const node of epic.nodes) {
        if (!query.includeCompleted && node.status === 'done') continue;
        const modMatch = query.moduleId !== undefined && node.moduleId === query.moduleId;
        const pathMatch =
          cleanPath !== undefined
          && cleanPath.length > 0
          && (node.claimPaths ?? []).some(cp => pathsPrefixOverlap(cp, cleanPath));
        if (modMatch || pathMatch) {
          results.push({ epicId: epic.id, epicTitle: epic.title, node });
        }
      }
    }
    return results;
  }

  /** 工作线反向定位：通过 Agent sessionId 反查其当前或最近执行的 Epic 任务节点与架构锚点。 */
  findNodeBySession(
    sessionId: string,
    repoKey?: string,
  ): { epicId: string; epicTitle: string; node: EpicDagNode } | null {
    const target = sessionId.trim();
    if (!target) return null;
    for (const epic of this.listEpics(repoKey)) {
      for (const node of epic.nodes) {
        if (node.sessionId === target) {
          return { epicId: epic.id, epicTitle: epic.title, node };
        }
        if ((node.attempts ?? []).some(a => a.sessionId === target)) {
          return { epicId: epic.id, epicTitle: epic.title, node };
        }
      }
    }
    return null;
  }

  /** 返回上游依赖已全部完成（或已延后/取消/替代）、且自身处于 `active` 处置状态的待运行 `pending` 节点。 */
  getRunnableNodes(epicId: string): EpicDagNode[] {
    const epic = this.getEpic(epicId);
    if (!epic) throw new Error(`Epic not found: ${epicId}`);
    if (epic.status === 'cancelled') return [];
    const byId = new Map(epic.nodes.map(node => [node.id, node]));
    return epic.nodes.filter(
      node =>
        (node.disposition ?? 'active') === 'active'
        && node.status === 'pending'
        && node.dependsOn.every(depId => {
          const dep = byId.get(depId);
          return dep ? dep.status === 'done' || isDispositionDropped(dep.disposition) : false;
        }),
    );
  }

  /** 向后兼容保留方法，内部转发到 {@link getRunnableNodes}。 */
  getReadyNodes(epicId: string): EpicDagNode[] {
    return this.getRunnableNodes(epicId);
  }

  getEpic(epicId: string): EpicRecord | null {
    const row = this.store.db
      .prepare('SELECT * FROM workbench_epics WHERE id = ?')
      .get(epicId) as RawEpicRow | undefined;
    return row ? hydrateRow(row) : null;
  }

  listEpics(repoKey?: string): EpicRecord[] {
    const rows = (
      repoKey
        ? this.store.db
            .prepare('SELECT * FROM workbench_epics WHERE repo_key = ? ORDER BY updated_at DESC, id ASC')
            .all(repoKey)
        : this.store.db.prepare('SELECT * FROM workbench_epics ORDER BY updated_at DESC, id ASC').all()
    ) as unknown as RawEpicRow[];
    return rows.map(hydrateRow);
  }

  cancelEpic(epicId: string): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') return existing;
      const now = new Date().toISOString();
      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, updated_at = ? WHERE id = ?')
        .run('cancelled', now, epicId);
      return {
        ...existing,
        status: 'cancelled',
        updatedAt: now,
      };
    });
  }

  close(): void {
    this.closeOwnedStore?.();
  }
}
