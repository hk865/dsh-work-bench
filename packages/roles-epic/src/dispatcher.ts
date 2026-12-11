import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { captureWorktreeTreeOid } from '@dsh-workbench/code-analysis';
import {
  normalizeAttemptMetrics,
  type EpicDagNode,
  type EpicDagService,
  type EpicNodeMergePolicy,
  type EpicNodeRun,
  type EpicNodeRunOutcome,
  type EpicRecord,
} from './epic-service.js';
import type { StructuralContextLike } from './interaction.js';
import { GitWorktreeManager, sanitizeWorktreeId, type GitWorktreeRebaseResult } from './worktree-manager.js';

const execFileAsync = promisify(execFile);
const REPO_DIGEST_16_RE = /^[0-9a-f]{16}$/i;

function resolveCanonicalWorkspaceRoot(inputPath: string): string {
  const abs = resolve(inputPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function repoDigest16ForCanonicalRoot(canonicalRoot: string): string {
  return createHash('sha256').update(canonicalRoot, 'utf8').digest('hex').slice(0, 16);
}

function matchesWorkspaceRepo(epicRepoKey: string, canonicalRoot: string): boolean {
  const key = epicRepoKey.trim();
  if (!key) return false;
  // 先显式区分 16 位十六进制摘要键与历史路径键，禁止将摘要键按相对路径 resolve 后与目录路径混比。
  if (REPO_DIGEST_16_RE.test(key)) {
    return key.toLowerCase() === repoDigest16ForCanonicalRoot(canonicalRoot);
  }
  return resolveCanonicalWorkspaceRoot(key) === canonicalRoot;
}

interface WorktreeBinding {
  repoRoot: string;
  worktreeId: string;
  worktreePath: string;
}

export interface PromoteNodeWorktreeResult {
  status: 'promoted' | 'conflict' | 'error';
  commitOid?: string;
  conflictingPaths?: string[];
  reason?: string;
}

export interface DiscardNodeWorktreeResult {
  status: 'discarded' | 'error';
  commitOid?: string;
  reason?: string;
}

export interface SettleNodeAttemptInput {
  outcome: EpicNodeRunOutcome;
  mergePolicy?: EpicNodeMergePolicy;
  metrics?: Record<string, number>;
  gateRunId?: string | null;
  commitOid?: string | null;
  endTreeOid?: string | null;
  archSnapshotId?: string | null;
  summary?: string;
  workspaceRoot?: string;
  signal?: AbortSignal;
}

async function readRepoHead(root: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root, timeout: 3000, maxBuffer: 16 * 1024,
    env: { ...process.env, LC_ALL: 'C' }, ...(signal ? { signal } : {}),
  });
  const oid = stdout.trim();
  if (!oid) throw new Error('git rev-parse HEAD 返回空 OID');
  return oid;
}

async function readWorktreeBranchTip(binding: WorktreeBinding, signal?: AbortSignal): Promise<string> {
  const ref = `refs/heads/wb/${sanitizeWorktreeId(binding.worktreeId)}^{commit}`;
  const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', ref], {
    cwd: binding.repoRoot, timeout: 3000, ...(signal ? { signal } : {}),
  });
  return stdout.trim();
}

function upstreamBaseRef(node: EpicDagNode, epic: EpicRecord): string | undefined {
  const tips = new Set<string>();
  for (const depId of node.dependsOn) {
    const dep = epic.nodes.find(candidate => candidate.id === depId);
    const passed = dep?.attempts?.reduce<EpicNodeRun | undefined>((latest, run) =>
      run.status === 'passed' && (!latest || run.attempt > latest.attempt) ? run : latest, undefined);
    if (passed?.worktreeMerged === false && (passed.mergePolicy ?? dep?.mergePolicy) === 'keep_branch' && passed.commitOid?.trim()) {
      tips.add(passed.commitOid.trim());
    }
  }
  if (tips.size > 1) throw new Error(`Node ${node.id} has ambiguous unmerged upstream branches. Set base_ref to select a commit.`);
  return tips.values().next().value;
}

function laterWorktreeAttempt(attempts: readonly EpicNodeRun[], current: EpicNodeRun, binding: WorktreeBinding): EpicNodeRun | undefined {
  const path = resolveCanonicalWorkspaceRoot(binding.worktreePath);
  return attempts.find(a => a.attempt > current.attempt && (
    a.worktreeId === binding.worktreeId || (a.worktreePath && resolveCanonicalWorkspaceRoot(a.worktreePath) === path)
  ));
}

export interface WorkerLaunchRequest {
  readonly epicId: string;
  readonly epicTitle: string;
  readonly node: EpicDagNode;
  readonly ticketId: string;
  readonly workspaceRoot: string;
  readonly lineRef?: string;
  readonly baseCommitOid?: string | null;
  readonly baseArchSnapshotId?: string | null;
  readonly prompt: string;
}

export interface WorkerLaunchReceipt {
  readonly sessionId: string;
  readonly lineRef?: string;
  readonly workspaceRoot?: string;
  readonly commitOid?: string | null;
  readonly archSnapshotId?: string | null;
}

/** 可插拔 Worker 会话派发端口：隔离真实 DSH 会话创建与单测替身。 */
export interface WorkerLauncherPort {
  launch(request: WorkerLaunchRequest, signal?: AbortSignal): Promise<WorkerLaunchReceipt>;
}

/** 覆盖层冲突项类型（与 `workbench-graph` 锁定形状保持结构兼容）。 */
export type OverlayCollisionKind =
  | 'exported_symbol_conflict'
  | 'boundary_file_conflict'
  | 'undeclared_cross_module_edge';

/** 跨工作树覆盖层冲突详情条目。 */
export interface OverlayCollisionItem {
  readonly kind: OverlayCollisionKind;
  readonly lineRefs: readonly string[];
  readonly nodeIds: readonly string[];
  readonly target: string;
  readonly symbolName?: string;
  readonly reason: string;
}

/**
 * 窄结构化的工作树覆盖层端口：
 * 通过 TypeScript 结构类型直接对齐 `WorkbenchGraphService`，保证并行开发期与集成后无缝绑定。
 */
export interface WorktreeOverlayServicePort {
  projectWorktreeOverlay?(
    input: {
      workspaceRoot: string;
      lineRef: string;
      worktreePath?: string;
      epicId?: string;
      nodeId?: string;
      moduleId?: string;
      claimPaths?: readonly string[];
      changedPaths?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
  detectOverlayCollisions?(
    workspaceRoot: string,
    filter?: { epicId?: string },
  ): {
    epicId?: string;
    overlays: readonly unknown[];
    collisions: readonly OverlayCollisionItem[];
    detectedAt: string;
  };
  clearWorktreeOverlay?(workspaceRoot: string, lineRef: string): { cleared: number };
  publishSharedContractNote?(input: {
    workspaceRoot: string;
    contractId: string;
    moduleId: string;
    summary: string;
    paths?: readonly string[];
    epicId?: string;
    lineRef?: string;
    version?: number;
    authorRole?: string;
  }): unknown;
  reconcile?(
    workspaceRoot: string,
    opts?: { lineRef?: string; trigger?: string },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

/** 覆盖层冲突雷达事件：在边界变更、契约更新或工作树合入冲突时事件驱动触发（零轮询定时器）。 */
export interface OverlayCollisionEvent {
  readonly type: 'overlay_collision';
  readonly epicId: string;
  readonly trigger: 'boundary_changed' | 'contract_changed' | 'worktree_merge_conflict';
  readonly affectedNodeIds: readonly string[];
  readonly collisions: readonly OverlayCollisionItem[];
  readonly detectedAt: string;
}

/** 窄结构化 Scribe 阶段收口 / Pre-PR 批整理端口（与 `WorkbenchGraphService.buildScribeInvalidationBatch` 对齐）。 */
export type ScribeBatchTrigger =
  | 'phase_completed'
  | 'epic_completed'
  | 'pre_pr'
  | 'backlog_threshold'
  | 'p0_contract_break'
  | 'manual';

export interface ScribeInvalidationBatchSummary {
  readonly trigger: ScribeBatchTrigger;
  readonly shouldWakeScribe: boolean;
  readonly reason: string;
  readonly lineRef: string;
  readonly phaseId?: string;
  readonly epicId?: string;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly truncated: boolean;
  readonly totalDeltaCount?: number;
  readonly totalSuspectCount?: number;
  readonly totalObservedCount?: number;
  readonly symbolSignatureDeltas: readonly unknown[];
  readonly suspectNotes: readonly unknown[];
  readonly observedDrafts: readonly unknown[];
  readonly promptText: string;
  readonly createdAt: string;
}

export interface ScribeInvalidationServicePort {
  buildScribeInvalidationBatch?(
    workspaceRoot: string,
    opts?: {
      trigger?: ScribeBatchTrigger;
      lineRef?: string;
      phaseId?: string;
      epicId?: string;
      maxBytes?: number;
      baseRef?: string;
      scanWorkspaceRoot?: string;
    },
    signal?: AbortSignal,
  ): Promise<ScribeInvalidationBatchSummary>;
  recordEpicReflection?(
    workspaceRoot: string,
    input: {
      epicId: string;
      epicTitle: string;
      basisPaths?: readonly string[];
      failureSummaries?: readonly string[];
      overlapConflicts?: readonly string[];
      contractAdjustments?: readonly string[];
      completedNodeCount?: number;
      totalNodeCount?: number;
      trustState?: 'observed' | 'verified';
      actorRole?: string;
      updatedBy?: string;
    },
  ): Promise<unknown>;
}

/** 仅在阶段完成、Epic 结算、Pre-PR 或阈值命中时广播的 Scribe 批整理就绪事件（不对单文件或小节点高频唤醒）。 */
export interface ScribeBatchReadyEvent {
  readonly type: 'scribe_batch_ready';
  readonly epicId: string;
  readonly phaseId?: string;
  readonly trigger: ScribeBatchTrigger;
  readonly batch: ScribeInvalidationBatchSummary;
  readonly createdAt: string;
}

export type EpicLifecycleEvent =
  | { type: 'epic_created'; epicId: string; status: EpicRecord['status'] }
  | { type: 'epic_confirmed'; epicId: string }
  | { type: 'epic_revised'; epicId: string; revision: number }
  | { type: 'node_dispatched'; epicId: string; nodeId: string; run: EpicNodeRun }
  | { type: 'node_settled'; epicId: string; nodeId: string; runId: string; outcome: EpicNodeRunOutcome }
  | { type: 'node_escalated'; epicId: string; nodeId: string; runId: string; summary?: string }
  | { type: 'worker_launch_failed'; epicId: string; nodeId: string; runId?: string; diagnostic: WorktreeLaunchFailureDiagnostic }
  | WorktreeCleanupFailureDiagnostic
  | { type: 'epic_completed'; epicId: string }
  | OverlayCollisionEvent
  | ScribeBatchReadyEvent;

/** `EpicDispatcher` 构造配置项。 */
export interface EpicDispatcherOptions {
  launcher?: WorkerLauncherPort | null;
  maxConcurrency?: number;
  isolationMode?: EpicIsolationMode;
  captureTreeOid?: (workspaceRoot: string) => Promise<string | null>;
  worktreeManager?: GitWorktreeManager;
  /** 可选工作树覆盖层服务端口（默认由插件层自动注入 `workbenchGraph`）。 */
  overlayService?: WorktreeOverlayServicePort | null;
  /** 检测到覆盖层冲突或合入冲突时触发的回调（异常会被隔离）。 */
  onOverlayCollision?: (event: OverlayCollisionEvent) => void | Promise<void>;
  /** 可选 Scribe 阶段收口/Pre-PR 失效批组装端口（默认由插件层注入 `workbenchGraph`）。 */
  scribeInvalidationService?: ScribeInvalidationServicePort | null;
  /** 当阶段收口或 Pre-PR 生成需要 Scribe 介入的 `<= 16 KiB` 批清单时触发（异常会被隔离）。 */
  onScribeBatchReady?: (event: ScribeBatchReadyEvent) => void | Promise<void>;
}

export type EpicIsolationMode = 'overlap_gate' | 'worktree';

export interface OverlapGateRecord {
  gateId: string;
  epicId: string;
  candidateNodeId: string;
  conflictingNodeIds: string[];
  reason: 'module_or_path_overlap';
  status: 'open' | 'released';
  workspaceRoot?: string;
  createdAt: string;
  releasedAt?: string | null;
  releasedBy?: string;
  resolution?: string;
}

export interface DispatchRunnableResult {
  status: 'dispatched' | 'awaiting_confirm' | 'idle' | 'blocked_by_overlap' | 'unavailable';
  epicId: string;
  launched: Array<{ nodeId: string; runId: string; sessionId: string | null; ticketId: string; worktreePath?: string; branchName?: string }>;
  skippedReason?: string;
}

/** Worker 启动失败时的结构化工作树残留诊断，供日志与调用方恢复审计。 */
export interface WorktreeLaunchFailureDiagnostic {
  readonly type: 'worker_launch_failed';
  readonly epicId: string;
  readonly nodeId: string;
  readonly leaseId: string;
  readonly worktreeId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly cleanupStatus: 'succeeded' | 'failed' | 'skipped_protected';
  readonly cleanupError?: string;
  readonly persistenceError?: string;
}

/** 合入或取消后的工作树清理失败诊断，不回滚已经完成的主结果。 */
export interface WorktreeCleanupFailureDiagnostic {
  readonly type: 'worktree_cleanup_failed';
  readonly epicId: string;
  readonly nodeId: string;
  readonly runId: string;
  readonly leaseId: string;
  readonly worktreeId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly error: string;
}

const worktreeLaunchFailureDiagnostics = new WeakMap<object, WorktreeLaunchFailureDiagnostic>();

/** 读取附着在原始启动错误上的结构化工作树诊断，不改变错误身份或消息。 */
export function getWorktreeLaunchFailureDiagnostic(error: unknown): WorktreeLaunchFailureDiagnostic | null {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return null;
  return worktreeLaunchFailureDiagnostics.get(error) ?? null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function summarizeError(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : String(error);
    return message.length > 500 ? `${message.slice(0, 497)}...` : message;
  } catch {
    // 错误对象自身序列化失败时仍须保留原始启动错误。
    return '未知错误';
  }
}

// 同进程所有 Dispatcher 共享的工作树互斥锁：从复用检查、创建到 attempt 落库
// 必须作为一段临界区，回滚清理才能在锁内再次确认没有活跃 attempt 后删除。
const worktreeOperationTails = new Map<string, Promise<void>>();

function acquireWorktreeOperationLock(repoRoot: string, worktreeId: string): Promise<() => void> {
  // 与 GitWorktreeManager 的租约身份一致：符号链接入口与物理仓库必须共享同一把锁。
  const key = `${resolveCanonicalWorkspaceRoot(repoRoot)}\0${worktreeId}`;
  const previous = worktreeOperationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveRelease => {
    release = resolveRelease;
  });
  const tail = previous.then(() => current);
  worktreeOperationTails.set(key, tail);
  return previous.then(() => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      void tail.then(() => {
        if (worktreeOperationTails.get(key) === tail) worktreeOperationTails.delete(key);
      });
    };
  });
}

function isMissingGitHeadError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ETIMEDOUT' || code === 'EACCES' || code === 'EPERM') return false;
    if ((error as { killed?: unknown }).killed === true) return false;
    const signal = (error as { signal?: unknown }).signal;
    if (signal === 'SIGTERM' || signal === 'SIGKILL') return false;
  }
  const detail = summarizeError(error);
  return /fatal:\s*(not a git repository|needed a single revision|ambiguous argument ['"]HEAD['"]|bad revision ['"]HEAD['"]|invalid object name ['"]HEAD['"])|unknown revision ['"]HEAD['"]/i
    .test(detail);
}

function buildWorkerTaskPrompt(req: Omit<WorkerLaunchRequest, 'prompt'>): string {
  const deps = req.node.dependsOn.length > 0 ? req.node.dependsOn.join(', ') : '无';
  const claims = (req.node.claimPaths ?? []).length > 0 ? req.node.claimPaths!.join(', ') : '按模块职责核对';
  const criteria = (req.node.acceptanceCriteria ?? []).length > 0
    ? req.node.acceptanceCriteria!.join('；')
    : '完成实现并保持构建与测试通过';
  return [
    `[Epic 任务节点派发] Epic: ${req.epicTitle} (${req.epicId})`,
    `- 节点: ${req.node.id} — ${req.node.title}`,
    ...(req.node.moduleId ? [`- 归属模块: ${req.node.moduleId}`] : []),
    `- 声明路径范围: ${claims}`,
    `- 前置已完成节点: ${deps}`,
    `- 验收要求: ${criteria}`,
    ...(req.node.description ? [`- 详细说明: ${req.node.description}`] : []),
    '请先用 code_symbols / graph_look 核对影响范围再修改，不要改弱断言；结束后直接回报结果并触发门禁验收。',
  ].join('\n');
}

/**
 * 基于真实 DSH `sessionController.create + prompt` 构造默认 Worker 会话派发器。
 */
export function createDshWorkerLauncher(ctx: StructuralContextLike): WorkerLauncherPort | null {
  const controller = ctx.get?.('sessionController') as
    | {
        create?: (
          request: { cwd?: string; sessionId?: string; agentPreset?: string },
        ) => Promise<{ sessionId: string }>;
        prompt?: (
          request: {
            requestId: string;
            sessionId: string;
            mode: 'queue' | 'steer';
            content: readonly { type: 'text'; text: string }[];
          },
          signal: AbortSignal,
        ) => Promise<unknown>;
      }
    | undefined;
  if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
    return null;
  }
  return {
    async launch(request, signal) {
      const created = await controller.create!({
        cwd: request.workspaceRoot,
        sessionId: `worker-${request.ticketId}`,
      });
      const ctrl = new AbortController();
      const effSignal = signal ?? ctrl.signal;
      await controller.prompt!(
        {
          requestId: `req_${randomUUID().slice(0, 12)}`,
          sessionId: created.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: request.prompt }],
        },
        effSignal,
      );
      return {
        sessionId: created.sessionId,
        lineRef: request.lineRef,
        workspaceRoot: request.workspaceRoot,
        commitOid: request.baseCommitOid ?? null,
        archSnapshotId: request.baseArchSnapshotId ?? null,
      };
    },
  };
}

function claimConflictNodeIds(candidate: EpicDagNode, activeNodes: readonly EpicDagNode[]): string[] {
  const conflicts: string[] = [];
  const candPaths = candidate.claimPaths ?? [];
  for (const active of activeNodes) {
    let matched = false;
    if (candidate.moduleId && active.moduleId && candidate.moduleId === active.moduleId) {
      matched = true;
    }
    if (!matched) {
      for (const pa of candPaths) {
        for (const pb of active.claimPaths ?? []) {
          if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
    if (matched) conflicts.push(active.id);
  }
  return conflicts;
}

function overlapGateFile(workspaceRoot: string, epicId: string): string {
  const safeId = epicId.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return join(resolve(workspaceRoot), '.workbench', 'local', 'overlap-gates', `${safeId}.json`);
}

/**
 * Epic 长程任务调度器：
 * 1) 严格仅在 `status === 'active' && mode === 'execute'` 时按并发上限派发可运行节点；
 * 2) 在 `'overlap_gate'` 模式下阻断并记录同模块或路径重叠冲突，直到人工放行；在 `'worktree'` 模式下自动分配独立 Git 工作树；
 * 3) 上游节点 `passed` 后自动解锁并派发下游节点；`escalated` 时仅挂起当前分支并维持其余分支独立推进。
 */
export class EpicDispatcher {
  private readonly listeners = new Set<(event: EpicLifecycleEvent) => void>();
  private launcher: WorkerLauncherPort | null;
  private readonly maxConcurrency: number;
  private readonly isolationMode: EpicIsolationMode;
  private readonly captureTreeOid: (workspaceRoot: string) => Promise<string | null>;
  private readonly worktreeManager: GitWorktreeManager;
  private overlayService: WorktreeOverlayServicePort | null;
  private readonly onOverlayCollision: ((event: OverlayCollisionEvent) => void | Promise<void>) | null;
  private scribeInvalidationService: ScribeInvalidationServicePort | null;
  private readonly onScribeBatchReady: ((event: ScribeBatchReadyEvent) => void | Promise<void>) | null;
  private readonly overlapGates = new Map<string, OverlapGateRecord[]>();
  private readonly overlayCollisionsByEpic = new Map<string, OverlayCollisionEvent[]>();
  private readonly lastCollisionFingerprintByEpic = new Map<string, string>();
  // 未解决的 worktree 合入冲突独立受保护存储，直至对应节点通过或 Epic 结束才清理，绝不被其他 Epic 的历史淘汰挤出。
  private readonly activeMergeConflictsByEpic = new Map<string, Map<string, OverlayCollisionEvent>>();
  // 记录阶段收口 / Pre-PR 生成且需唤醒 Scribe 的紧凑批事件（受单 Epic 20 / 全局 100 上限约束）。
  private readonly scribeBatchesByEpic = new Map<string, ScribeBatchReadyEvent[]>();
  private readonly emittedPhaseBatches = new Set<string>();
  // 全局保留的覆盖层碰撞历史上限与单 Epic 保留条数上限，避免长时间驻留进程内存无限增长。
  private static readonly MAX_EVENTS_PER_EPIC = 50;
  private static readonly MAX_GLOBAL_COLLISION_EVENTS = 200;
  private static readonly MAX_SCRIBE_BATCHES_PER_EPIC = 20;
  private static readonly MAX_GLOBAL_SCRIBE_BATCHES = 100;
  // 进程内原子认领集合（key: `${epicId}\0${nodeId}`），在首个 await 前占位避免并发重复派发。
  private readonly claimedNodeKeys = new Set<string>();
  // 记录通过 worktree 模式派发的 runId 对应的主仓根、工作树路径与 ID，供结算期自动合并/清理。
  private readonly worktreeBindingsByRun = new Map<string, WorktreeBinding>();

  constructor(
    private readonly epics: EpicDagService,
    opts: EpicDispatcherOptions = {},
  ) {
    this.launcher = opts.launcher ?? null;
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? 2);
    this.isolationMode = opts.isolationMode ?? 'overlap_gate';
    this.captureTreeOid = opts.captureTreeOid ?? captureWorktreeTreeOid;
    this.worktreeManager = opts.worktreeManager ?? new GitWorktreeManager();
    this.overlayService = opts.overlayService ?? null;
    this.onOverlayCollision = opts.onOverlayCollision ?? null;
    this.scribeInvalidationService = opts.scribeInvalidationService ?? null;
    this.onScribeBatchReady = opts.onScribeBatchReady ?? null;
  }

  /** 动态挂载或替换工作树覆盖层服务端口。 */
  setOverlayService(overlayService: WorktreeOverlayServicePort | null): void {
    this.overlayService = overlayService;
  }

  /** 读取当前已绑定的工作树覆盖层服务端口。 */
  getOverlayService(): WorktreeOverlayServicePort | null {
    return this.overlayService;
  }

  /** 动态挂载或替换阶段收口 Scribe 批组装服务端口。 */
  setScribeInvalidationService(svc: ScribeInvalidationServicePort | null): void {
    this.scribeInvalidationService = svc;
  }

  /** 读取当前已绑定的 Scribe 批组装服务端口。 */
  getScribeInvalidationService(): ScribeInvalidationServicePort | null {
    return this.scribeInvalidationService;
  }

  /** 查询已生成的阶段收口 / Pre-PR Scribe 批整理事件（可按 Epic 过滤）。 */
  listScribeBatches(epicId?: string): readonly ScribeBatchReadyEvent[] {
    if (epicId !== undefined) {
      return [...(this.scribeBatchesByEpic.get(epicId) ?? [])];
    }
    const all: ScribeBatchReadyEvent[] = [];
    for (const list of this.scribeBatchesByEpic.values()) {
      all.push(...list);
    }
    return all;
  }

  /** Pre-PR 收口点显式请求为指定 Epic 组装一次 `<= 16 KiB` Scribe 批整理上下文；支持将未合入前的 Worker worktree 传入 `scanWorkspaceRoot`。 */
  async requestPrePrScribeBatch(
    epicId: string,
    workspaceRoot: string,
    signalOrOpts?: AbortSignal | { scanWorkspaceRoot?: string; signal?: AbortSignal },
  ): Promise<ScribeBatchReadyEvent | null> {
    const isSignal = Boolean(
      signalOrOpts && (signalOrOpts instanceof AbortSignal || 'aborted' in signalOrOpts),
    );
    const signal = isSignal ? (signalOrOpts as AbortSignal) : (signalOrOpts as { signal?: AbortSignal } | undefined)?.signal;
    const scanWorkspaceRoot = isSignal
      ? undefined
      : (signalOrOpts as { scanWorkspaceRoot?: string } | undefined)?.scanWorkspaceRoot;
    const res = await this.triggerScribeInvalidationBatchCore(
      epicId,
      workspaceRoot,
      { trigger: 'pre_pr', ...(scanWorkspaceRoot ? { scanWorkspaceRoot } : {}) },
      signal,
    );
    return res.event;
  }

  private isTrustedEpicScanRoot(
    epic: EpicRecord,
    canonicalRepoRoot: string,
    canonicalScanRoot: string,
  ): boolean {
    if (canonicalScanRoot === canonicalRepoRoot) return true;
    const epicRunIds = new Set<string>();
    for (const node of epic.nodes) {
      for (const attempt of node.attempts ?? []) {
        epicRunIds.add(attempt.runId);
        if (typeof attempt.worktreePath === 'string' && attempt.worktreePath.trim()) {
          if (
            resolveCanonicalWorkspaceRoot(attempt.worktreePath) === canonicalScanRoot
            && (!attempt.repoRoot || resolveCanonicalWorkspaceRoot(attempt.repoRoot) === canonicalRepoRoot)
          ) {
            return true;
          }
        }
      }
    }
    for (const [runId, binding] of this.worktreeBindingsByRun.entries()) {
      if (
        epicRunIds.has(runId)
        && resolveCanonicalWorkspaceRoot(binding.worktreePath) === canonicalScanRoot
        && resolveCanonicalWorkspaceRoot(binding.repoRoot) === canonicalRepoRoot
      ) {
        return true;
      }
    }
    return false;
  }

  private async triggerScribeInvalidationBatchCore(
    epicId: string,
    workspaceRoot: string,
    opts: { trigger: ScribeBatchTrigger; phaseId?: string; scanWorkspaceRoot?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; event: ScribeBatchReadyEvent | null }> {
    if (!this.scribeInvalidationService || typeof this.scribeInvalidationService.buildScribeInvalidationBatch !== 'function') {
      return { ok: false, event: null };
    }
    const epic = this.epics.getEpic(epicId);
    if (!epic) {
      return { ok: false, event: null };
    }
    const canonicalRoot = resolveCanonicalWorkspaceRoot(workspaceRoot);
    if (!matchesWorkspaceRepo(epic.repoKey, canonicalRoot)) {
      return { ok: false, event: null };
    }
    let effectiveScanRoot: string | undefined;
    if (opts.scanWorkspaceRoot && opts.scanWorkspaceRoot.trim().length > 0) {
      const canonicalScanRoot = resolveCanonicalWorkspaceRoot(opts.scanWorkspaceRoot);
      if (canonicalScanRoot !== canonicalRoot) {
        // 严禁任意工作区外目录借 `scanWorkspaceRoot` 绕过仓库归属校验，必须命中本 Epic 的可信 worktree 绑定。
        if (!this.isTrustedEpicScanRoot(epic, canonicalRoot, canonicalScanRoot)) {
          return { ok: false, event: null };
        }
        effectiveScanRoot = canonicalScanRoot;
      }
    }
    const baseRef = epic.baseCommitOid?.trim() || undefined;
    try {
      const batch = await this.scribeInvalidationService.buildScribeInvalidationBatch(
        canonicalRoot,
        {
          trigger: opts.trigger,
          epicId,
          ...(opts.phaseId ? { phaseId: opts.phaseId } : {}),
          ...(baseRef ? { baseRef } : {}),
          ...(effectiveScanRoot ? { scanWorkspaceRoot: effectiveScanRoot } : {}),
          maxBytes: 16 * 1024,
        },
        signal,
      );
      if (!batch || !batch.shouldWakeScribe) {
        return { ok: true, event: null };
      }
      const event: ScribeBatchReadyEvent = {
        type: 'scribe_batch_ready',
        epicId,
        ...(opts.phaseId ? { phaseId: opts.phaseId } : {}),
        trigger: opts.trigger,
        batch,
        createdAt: batch.createdAt || new Date().toISOString(),
      };
      const prev = this.scribeBatchesByEpic.get(epicId) ?? [];
      this.scribeBatchesByEpic.delete(epicId);
      this.scribeBatchesByEpic.set(
        epicId,
        [...prev, event].slice(-EpicDispatcher.MAX_SCRIBE_BATCHES_PER_EPIC),
      );
      let total = 0;
      for (const list of this.scribeBatchesByEpic.values()) total += list.length;
      while (total > EpicDispatcher.MAX_GLOBAL_SCRIBE_BATCHES) {
        const oldestKey = this.scribeBatchesByEpic.keys().next().value;
        if (oldestKey === undefined) break;
        const list = this.scribeBatchesByEpic.get(oldestKey);
        if (!list || list.length <= 1) {
          this.scribeBatchesByEpic.delete(oldestKey);
          total -= list?.length ?? 0;
        } else {
          list.shift();
          total -= 1;
        }
      }
      this.emitEvent(event);
      if (this.onScribeBatchReady) {
        try {
          await this.onScribeBatchReady(event);
        } catch {
          // 回调异常不得逆向阻断主流程。
        }
      }
      return { ok: true, event };
    } catch {
      return { ok: false, event: null };
    }
  }

  private static collisionFingerprint(event: OverlayCollisionEvent): string {
    const items = event.collisions
      .map(c => `${c.kind}:${c.target}:${c.symbolName ?? ''}:${c.lineRefs.join(',')}:${c.nodeIds.join(',')}`)
      .sort()
      .join('|');
    return `${event.trigger}\0${items}`;
  }

  private recordAndEmitOverlayCollision(event: OverlayCollisionEvent): void {
    if (event.trigger === 'worktree_merge_conflict') {
      const nodeKey = event.affectedNodeIds[0] ?? event.collisions[0]?.nodeIds[0] ?? 'epic';
      let bucket = this.activeMergeConflictsByEpic.get(event.epicId);
      if (!bucket) {
        bucket = new Map<string, OverlayCollisionEvent>();
        this.activeMergeConflictsByEpic.set(event.epicId, bucket);
      }
      bucket.set(nodeKey, event);
    } else {
      const fp = EpicDispatcher.collisionFingerprint(event);
      const prevFp = this.lastCollisionFingerprintByEpic.get(event.epicId);
      const prev = this.overlayCollisionsByEpic.get(event.epicId) ?? [];
      if (prevFp === fp && prev.length > 0) {
        // 连续相同报告指纹直接合并更新时间戳，避免重复占满历史缓冲。
        const updated = [...prev.slice(0, -1), event];
        this.overlayCollisionsByEpic.set(event.epicId, updated);
      } else {
        this.lastCollisionFingerprintByEpic.set(event.epicId, fp);
        this.overlayCollisionsByEpic.set(
          event.epicId,
          [...prev, event].slice(-EpicDispatcher.MAX_EVENTS_PER_EPIC),
        );
      }

      // 维护非 merge 历史事件全局总上限（LRU/FIFO 剔除最旧 Epic 条目）。
      let totalCount = 0;
      for (const list of this.overlayCollisionsByEpic.values()) {
        totalCount += list.length;
      }
      while (totalCount > EpicDispatcher.MAX_GLOBAL_COLLISION_EVENTS) {
        const oldestEpicKey = this.overlayCollisionsByEpic.keys().next().value;
        if (oldestEpicKey === undefined) break;
        const list = this.overlayCollisionsByEpic.get(oldestEpicKey);
        if (!list || list.length <= 1) {
          this.overlayCollisionsByEpic.delete(oldestEpicKey);
          this.lastCollisionFingerprintByEpic.delete(oldestEpicKey);
          totalCount -= list?.length ?? 0;
        } else {
          list.shift();
          totalCount -= 1;
        }
      }
    }

    this.emitEvent(event);
    if (this.onOverlayCollision) {
      try {
        Promise.resolve(this.onOverlayCollision(event)).catch(() => undefined);
      } catch {
        // 冲突回调异常不得阻断调度主流程。
      }
    }
  }

  /**
   * 事件驱动执行一次覆盖层冲突雷达检测（严禁轮询定时器）：
   * 仅当存在真实跨工作树冲突时记录并派发 `OverlayCollisionEvent`，否则返回 `null`。
   */
  checkOverlayCollisions(
    epicId: string,
    workspaceRoot: string,
    opts: { trigger?: OverlayCollisionEvent['trigger'] } = {},
  ): OverlayCollisionEvent | null {
    if (!this.overlayService || typeof this.overlayService.detectOverlayCollisions !== 'function') {
      return null;
    }
    const report = this.overlayService.detectOverlayCollisions(workspaceRoot, { epicId });
    if (!report || !Array.isArray(report.collisions) || report.collisions.length === 0) {
      return null;
    }

    const affectedSet = new Set<string>();
    for (const collision of report.collisions) {
      for (const nid of collision.nodeIds ?? []) {
        if (nid) affectedSet.add(nid);
      }
    }
    if (affectedSet.size === 0) {
      const epic = this.epics.getEpic(epicId);
      const lineRefSet = new Set(report.collisions.flatMap(c => c.lineRefs ?? []));
      for (const node of epic?.nodes ?? []) {
        const nodeLines = new Set<string>([
          ...(node.lineRef ? [node.lineRef] : []),
          ...(node.attempts ?? []).map(a => a.lineRef).filter((lr): lr is string => Boolean(lr)),
        ]);
        for (const lr of lineRefSet) {
          if (nodeLines.has(lr)) {
            affectedSet.add(node.id);
            break;
          }
        }
      }
    }

    const event: OverlayCollisionEvent = {
      type: 'overlay_collision',
      epicId,
      trigger: opts.trigger ?? 'boundary_changed',
      affectedNodeIds: [...affectedSet],
      collisions: [...report.collisions],
      detectedAt: report.detectedAt || new Date().toISOString(),
    };
    this.recordAndEmitOverlayCollision(event);
    return event;
  }

  /** 按 Epic 当前节点状态清理已结算节点的合入冲突受保护记录，并返回仍活跃的合入冲突列表。 */
  private collectActiveMergeConflicts(epicId?: string): OverlayCollisionEvent[] {
    const targetEpicIds = epicId !== undefined ? [epicId] : [...this.activeMergeConflictsByEpic.keys()];
    const active: OverlayCollisionEvent[] = [];
    for (const eid of targetEpicIds) {
      const bucket = this.activeMergeConflictsByEpic.get(eid);
      if (!bucket) continue;
      const epic = this.epics.getEpic(eid);
      if (!epic || epic.status === 'done' || epic.status === 'cancelled') {
        this.activeMergeConflictsByEpic.delete(eid);
        continue;
      }
      for (const [nodeKey, ev] of bucket.entries()) {
        const affected = ev.affectedNodeIds.length > 0 ? ev.affectedNodeIds : ev.collisions.flatMap(c => c.nodeIds);
        const stillUnsettled = affected.length === 0
          ? false
          : affected.some(nid => {
              const node = epic.nodes.find(n => n.id === nid);
              return Boolean(node && (node.status === 'blocked' || node.status === 'active'));
            });
        if (!stillUnsettled) {
          bucket.delete(nodeKey);
        } else {
          active.push(ev);
        }
      }
      if (bucket.size === 0) {
        this.activeMergeConflictsByEpic.delete(eid);
      }
    }
    return active;
  }

  /** 查询已记录的覆盖层冲突事件历史与受保护合入冲突（可按 Epic 过滤）。 */
  listOverlayCollisions(epicId?: string): readonly OverlayCollisionEvent[] {
    const activeMerge = this.collectActiveMergeConflicts(epicId);
    if (epicId !== undefined) {
      return [...(this.overlayCollisionsByEpic.get(epicId) ?? []), ...activeMerge];
    }
    const all: OverlayCollisionEvent[] = [];
    for (const events of this.overlayCollisionsByEpic.values()) {
      all.push(...events);
    }
    all.push(...activeMerge);
    return all;
  }

  /** 重启恢复时以持久化运行记录识别仍有效的工作树租约，避免回滚清理误删活跃成果。 */
  private hasActiveWorktreeAttempt(epicId: string, worktreeId: string, exceptRunId?: string): boolean {
    try {
      const epic = this.epics.getEpic(epicId);
      return epic?.nodes.some(node =>
        (node.attempts ?? []).some(attempt =>
          attempt.status === 'running'
          && attempt.worktreeId === worktreeId
          && attempt.runId !== exceptRunId,
        ),
      ) ?? false;
    } catch {
      // 活跃租约状态读取失败时按受保护处理，宁可残留也不误删。
      return true;
    }
  }

  /**
   * 在共享工作树锁内复查持久化租约：同一 ID 或路径被其他活跃 attempt 复用时保护现场。
   * 读取失败同样返回保护原因，宁可保留工作树也不误合入或误删新派发成果。
   */
  private getActiveWorktreeAttemptProtectionReason(
    input: { worktreeId: string; worktreePath: string },
    exceptRunId?: string,
  ): string | undefined {
    try {
      const canonicalWorktreePath = resolveCanonicalWorkspaceRoot(input.worktreePath);
      const activeAttempt = this.epics.listEpics()
        .flatMap(epic => epic.nodes.flatMap(node => node.attempts ?? []))
        .find(attempt =>
          attempt.status === 'running'
          && attempt.runId !== exceptRunId
          && (
            attempt.worktreeId === input.worktreeId
            || (Boolean(attempt.worktreePath)
              && resolveCanonicalWorkspaceRoot(attempt.worktreePath!) === canonicalWorktreePath)
          ),
        );
      return activeAttempt
        ? `同一工作树已被活跃 attempt ${activeAttempt.runId} 复用`
        : undefined;
    } catch {
      return '活跃租约状态读取失败，按保守策略保留工作树';
    }
  }

  /** 仅追加失败审计记录，绝不通过 attempt 启动流程改写节点会话、工作区或活跃租约。 */
  private persistWorktreeLaunchFailureDiagnostic(
    epic: EpicRecord,
    node: EpicDagNode,
    diagnostic: WorktreeLaunchFailureDiagnostic,
  ): { runId?: string; persistenceError?: string } {
    try {
      const run = this.epics.recordNodeLaunchFailure(epic.id, node.id, {
        repoRoot: diagnostic.repoRoot,
        worktreeId: diagnostic.worktreeId,
        worktreePath: diagnostic.worktreePath,
        summary: JSON.stringify(diagnostic),
      });
      return { runId: run.runId };
    } catch (error) {
      return { persistenceError: summarizeError(error) };
    }
  }

  /**
   * 调用方必须已持有同一工作树互斥锁；活跃租约检查与删除不得拆到锁外。
   * 返回可并入 attempt.summary 的故障摘要，绝不覆盖合入或取消主结果。
   */
  private async removeWorktreeAfterSettlementLocked(input: {
    epicId: string;
    nodeId: string;
    runId: string;
    repoRoot: string;
    worktreeId: string;
    worktreePath: string;
  }): Promise<string | undefined> {
    const protectionReason = this.getActiveWorktreeAttemptProtectionReason(input, input.runId);
    if (protectionReason) {
      return `工作树清理跳过: ${protectionReason}`;
    }
    try {
      await this.worktreeManager.removeWorktree(input.repoRoot, input.worktreeId, { deleteBranch: true });
      this.worktreeBindingsByRun.delete(input.runId);
      this.clearOverlay(input);
      return undefined;
    } catch (error) {
      if (isAbortError(error)) throw error;
      const diagnostic: WorktreeCleanupFailureDiagnostic = {
        type: 'worktree_cleanup_failed',
        epicId: input.epicId,
        nodeId: input.nodeId,
        runId: input.runId,
        leaseId: input.worktreeId,
        worktreeId: input.worktreeId,
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        error: summarizeError(error),
      };
      try {
        console.error('[roles-epic] 工作树清理失败', diagnostic);
      } catch {
        // 诊断日志故障不得覆盖已经完成的合入或取消结果。
      }
      this.emitEvent(diagnostic);
      return `工作树清理失败: ${diagnostic.error}`;
    }
  }

  getWorktreeManager(): GitWorktreeManager {
    return this.worktreeManager;
  }

  private persistOverlapGates(epicId: string, records: OverlapGateRecord[], workspaceRoot?: string): void {
    this.overlapGates.set(epicId, records);
    const ws = workspaceRoot ?? records.find(r => r.workspaceRoot)?.workspaceRoot;
    if (!ws) return;
    try {
      const dir = join(resolve(ws), '.workbench', 'local', 'overlap-gates');
      mkdirSync(dir, { recursive: true });
      writeFileSync(overlapGateFile(ws, epicId), JSON.stringify(records, null, 2), 'utf8');
    } catch {
      // 只读环境下退化为内存保存。
    }
  }

  /** 读取 Epic 当前重叠冲突门禁记录（优先读取并合并磁盘持久化文件）。 */
  listOverlapGates(epicId: string, workspaceRoot?: string): OverlapGateRecord[] {
    const cached = this.overlapGates.get(epicId);
    if (cached && cached.length > 0) return [...cached];
    if (workspaceRoot) {
      const file = overlapGateFile(workspaceRoot, epicId);
      if (existsSync(file)) {
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          if (Array.isArray(parsed)) {
            this.overlapGates.set(epicId, parsed as OverlapGateRecord[]);
            return [...(parsed as OverlapGateRecord[])];
          }
        } catch {
          // 忽略损坏文件。
        }
      }
    }
    return cached ? [...cached] : [];
  }

  /** 人工放行指定的重叠冲突门禁，解锁候选节点进入后续派发。 */
  releaseOverlapGate(
    epicId: string,
    gateId: string,
    opts: { releasedBy?: string; resolution?: string; workspaceRoot?: string } = {},
  ): OverlapGateRecord | null {
    const records = this.listOverlapGates(epicId, opts.workspaceRoot);
    const idx = records.findIndex(r => r.gateId === gateId);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    const next: OverlapGateRecord = {
      ...records[idx]!,
      status: 'released',
      releasedAt: now,
      ...(opts.releasedBy !== undefined ? { releasedBy: opts.releasedBy } : {}),
      ...(opts.resolution !== undefined ? { resolution: opts.resolution } : {}),
    };
    const updated = [...records];
    updated[idx] = next;
    this.persistOverlapGates(epicId, updated, opts.workspaceRoot ?? next.workspaceRoot);
    return next;
  }

  private recordOverlapConflict(
    epicId: string,
    candidateNodeId: string,
    conflictingNodeIds: string[],
    workspaceRoot?: string,
  ): void {
    const existing = this.listOverlapGates(epicId, workspaceRoot);
    const openMatch = existing.find(g => g.candidateNodeId === candidateNodeId && g.status === 'open');
    if (openMatch) {
      const merged = [...new Set([...openMatch.conflictingNodeIds, ...conflictingNodeIds])];
      openMatch.conflictingNodeIds = merged;
      this.persistOverlapGates(epicId, existing, workspaceRoot);
      return;
    }
    const created: OverlapGateRecord = {
      gateId: `ogate_${randomUUID().slice(0, 12)}`,
      epicId,
      candidateNodeId,
      conflictingNodeIds,
      reason: 'module_or_path_overlap',
      status: 'open',
      ...(workspaceRoot ? { workspaceRoot } : {}),
      createdAt: new Date().toISOString(),
      releasedAt: null,
    };
    this.persistOverlapGates(epicId, [...existing, created], workspaceRoot);
  }

  setLauncher(launcher: WorkerLauncherPort | null): void {
    this.launcher = launcher;
  }

  onEvent(listener: (event: EpicLifecycleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitEvent(event: EpicLifecycleEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // 调度事件订阅方（例如 UI SSE）异常不得阻断任务推进。
      }
    }
  }

  async dispatchRunnable(
    epicId: string,
    opts: { workspaceRoot?: string; isolationMode?: EpicIsolationMode; signal?: AbortSignal } = {},
  ): Promise<DispatchRunnableResult> {
    let epic = this.epics.getEpic(epicId);
    if (!epic) throw new Error(`Epic not found: ${epicId}`);
    if (epic.mode !== 'execute' || epic.status === 'awaiting_confirm' || epic.status === 'draft') {
      return { status: 'awaiting_confirm', epicId, launched: [] };
    }
    if (epic.status !== 'active') {
      return { status: 'idle', epicId, launched: [] };
    }

    const activeNodes = epic.nodes.filter(n => n.status === 'active');
    const claimedPrefix = `${epicId}\0`;
    let inFlightClaimedCount = 0;
    const claimedNodesForEpic: EpicDagNode[] = [];
    for (const key of this.claimedNodeKeys) {
      if (!key.startsWith(claimedPrefix)) continue;
      inFlightClaimedCount += 1;
      const nid = key.slice(claimedPrefix.length);
      const found = epic.nodes.find(n => n.id === nid);
      if (found) claimedNodesForEpic.push({ ...found, status: 'active' });
    }
    const availableSlots = Math.max(0, this.maxConcurrency - activeNodes.length - inFlightClaimedCount);
    const candidates = this.epics.getRunnableNodes(epicId).filter(n => !this.claimedNodeKeys.has(`${claimedPrefix}${n.id}`));
    if (availableSlots === 0 || candidates.length === 0) {
      return { status: 'idle', epicId, launched: [] };
    }

    if (!this.launcher) {
      return {
        status: 'unavailable',
        epicId,
        launched: [],
        skippedReason: 'no WorkerLauncherPort configured',
      };
    }

    const effectiveIsolation = opts.isolationMode ?? this.isolationMode;
    const runningGroup = [...activeNodes, ...claimedNodesForEpic];
    const reserved: Array<{ node: EpicDagNode; claimKey: string; baseWorkspaceRoot: string; ticketId: string }> = [];
    let overlapSkipped = false;

    // 在首个 await 前同步完成冲突检查与原子认领，防止并发调用 dispatchRunnable 重复启动同一节点。
    for (const node of candidates) {
      if (reserved.length >= availableSlots) break;
      const claimKey = `${claimedPrefix}${node.id}`;
      if (this.claimedNodeKeys.has(claimKey)) continue;
      const previous = effectiveIsolation === 'worktree' && node.workspaceRoot
        ? [...(node.attempts ?? [])].reverse().find(a => a.repoRoot && a.worktreePath
          && resolveCanonicalWorkspaceRoot(a.worktreePath) === resolveCanonicalWorkspaceRoot(node.workspaceRoot!))
        : undefined;
      const baseWorkspaceRoot = previous?.repoRoot ?? node.workspaceRoot ?? opts.workspaceRoot ?? process.cwd();
      const conflicts = claimConflictNodeIds(node, runningGroup);
      if (effectiveIsolation !== 'worktree' && conflicts.length > 0) {
        const gates = this.listOverlapGates(epic.id, baseWorkspaceRoot);
        const released = gates.some(g => g.candidateNodeId === node.id && g.status === 'released');
        if (!released) {
          this.recordOverlapConflict(epic.id, node.id, conflicts, baseWorkspaceRoot);
          overlapSkipped = true;
          continue;
        }
      }
      this.claimedNodeKeys.add(claimKey);
      runningGroup.push({ ...node, status: 'active' });
      reserved.push({
        node,
        claimKey,
        baseWorkspaceRoot,
        ticketId: node.ticketId ?? `${epic.id.slice(0, 12)}-${node.id}`,
      });
    }

    if (reserved.length === 0) {
      return {
        status: overlapSkipped ? 'blocked_by_overlap' : 'idle',
        epicId,
        launched: [],
        ...(overlapSkipped ? { skippedReason: 'candidate nodes overlap active modules/paths' } : {}),
      };
    }

    // 即使内存快照没有 OID，也必须先重读 DB：另一并发调用方可能已经写入权威基准。
    try {
      opts.signal?.throwIfAborted();
      epic = this.epics.getEpic(epic.id) ?? epic;
      if (!epic.baseCommitOid?.trim()) {
        const baseRoot = resolveCanonicalWorkspaceRoot(reserved[0]!.baseWorkspaceRoot);
        let oid = '';
        try {
          oid = await readRepoHead(baseRoot, opts.signal);
        } catch (error) {
          if (opts.signal?.aborted || isAbortError(error)) throw error;
          // 必须先分类：ENOENT/超时/权限等基础设施失败即使并发方已写入 DB OID，
          // 也绝不能被数据库中的已有值掩盖后继续派发。
          if (!isMissingGitHeadError(error)) throw error;
          // 仅“非 Git 仓库/尚无 HEAD”允许重读 DB，覆盖等待 git 期间另一调用方已提交 OID 的竞态。
          epic = this.epics.getEpic(epic.id) ?? epic;
        }
        if (!epic.baseCommitOid?.trim() && oid) {
          const authoritativeOid = this.epics.setBaseCommitOidIfUnset(epic.id, oid);
          if (authoritativeOid) {
            epic = { ...epic, baseCommitOid: authoritativeOid };
          }
        }
      }
    } catch (error) {
      for (const item of reserved) {
        this.claimedNodeKeys.delete(item.claimKey);
      }
      throw error;
    }

    const launched: DispatchRunnableResult['launched'] = [];
    const checkedCollisionRoots = new Set<string>();
    let worktreeFailureReason: string | undefined;

    for (const [index, item] of reserved.entries()) {
      const { node, claimKey, baseWorkspaceRoot, ticketId } = item;
      let workspaceRoot = baseWorkspaceRoot;
      let lineRef = node.lineRef ?? epic.lineRef;
      let allocatedWorktreeId: string | undefined;
      let allocatedWorktreePath: string | undefined;
      let allocatedBranchName: string | undefined;
      let parentCommitOid: string | undefined;
      let worktreePreexisted = false;
      let releaseWorktreeLock: (() => void) | undefined;

      try {
        if (effectiveIsolation === 'worktree') {
          try {
            const wtId = sanitizeWorktreeId(`${epic.id.slice(0, 8)}-${node.id}`);
            releaseWorktreeLock = await acquireWorktreeOperationLock(baseWorkspaceRoot, wtId);
            opts.signal?.throwIfAborted();
            epic = this.epics.getEpic(epic.id) ?? epic;
            const worktreesRoot = this.worktreeManager.getWorktreesDir(baseWorkspaceRoot);
            worktreePreexisted = this.worktreeManager.getLease(wtId, baseWorkspaceRoot) !== null
              || existsSync(resolve(worktreesRoot, wtId));
            let effectiveBaseRef = node.baseRef?.trim();
            if (!effectiveBaseRef && node.dependsOn.length) {
              try {
                effectiveBaseRef = upstreamBaseRef(node, epic) ?? await readRepoHead(baseWorkspaceRoot, opts.signal);
              } catch (error) {
                if (!isMissingGitHeadError(error)) throw error;
              }
            }
            effectiveBaseRef ??= epic.baseCommitOid?.trim() || undefined;
            const lease = await this.worktreeManager.ensureWorktree(baseWorkspaceRoot, wtId, {
              ...(effectiveBaseRef ? { baseRef: effectiveBaseRef } : {}),
            });
            parentCommitOid = lease.baseCommit;
            allocatedWorktreeId = wtId;
            workspaceRoot = lease.worktreePath;
            lineRef = lease.branchName;
            allocatedWorktreePath = lease.worktreePath;
            allocatedBranchName = lease.branchName;
          } catch (error) {
            const failure = error as NodeJS.ErrnoException & { killed?: boolean } | null;
            if (opts.signal?.aborted || isAbortError(error) || failure?.killed
              || ['ENOENT', 'ETIMEDOUT', 'EACCES', 'EPERM'].includes(failure?.code ?? '')) throw error;
            const detail = summarizeError(error);
            worktreeFailureReason = worktreeFailureReason ? `${worktreeFailureReason}; ${detail}` : detail;
            overlapSkipped = true;
            continue;
          }
        }

        const baseReq = {
          epicId: epic.id,
          epicTitle: epic.title,
          node,
          ticketId,
          workspaceRoot,
          ...(lineRef ? { lineRef } : {}),
          ...(parentCommitOid !== undefined || epic.baseCommitOid !== undefined
            ? { baseCommitOid: parentCommitOid ?? epic.baseCommitOid } : {}),
          ...(epic.baseArchSnapshotId !== undefined ? { baseArchSnapshotId: epic.baseArchSnapshotId } : {}),
        };
        const startTreeOid = await this.captureTreeOid(workspaceRoot).catch(() => null);
        let receipt: WorkerLaunchReceipt;
        try {
          receipt = await this.launcher.launch(
            {
              ...baseReq,
              prompt: buildWorkerTaskPrompt(baseReq),
            },
            opts.signal,
          );
        } catch (launchError) {
          if (allocatedWorktreeId && allocatedWorktreePath) {
            const protectedWorktree = worktreePreexisted || this.hasActiveWorktreeAttempt(epic.id, allocatedWorktreeId);
            let cleanupStatus: WorktreeLaunchFailureDiagnostic['cleanupStatus'] = 'skipped_protected';
            let cleanupErrorSummary: string | undefined;
            if (!protectedWorktree) {
              try {
                await this.worktreeManager.removeWorktree(baseWorkspaceRoot, allocatedWorktreeId, { deleteBranch: true });
                cleanupStatus = 'succeeded';
              } catch (cleanupError) {
                cleanupStatus = 'failed';
                cleanupErrorSummary = summarizeError(cleanupError);
              }
            }
            const baseDiagnostic: WorktreeLaunchFailureDiagnostic = {
              type: 'worker_launch_failed',
              epicId: epic.id,
              nodeId: node.id,
              leaseId: allocatedWorktreeId,
              worktreeId: allocatedWorktreeId,
              repoRoot: baseWorkspaceRoot,
              worktreePath: allocatedWorktreePath,
              cleanupStatus,
              ...(cleanupErrorSummary !== undefined ? { cleanupError: cleanupErrorSummary } : {}),
            };
            const persisted = this.persistWorktreeLaunchFailureDiagnostic(epic, node, baseDiagnostic);
            const diagnostic: WorktreeLaunchFailureDiagnostic = {
              ...baseDiagnostic,
              ...(persisted.persistenceError !== undefined ? { persistenceError: persisted.persistenceError } : {}),
            };
            if ((typeof launchError === 'object' && launchError !== null) || typeof launchError === 'function') {
              worktreeLaunchFailureDiagnostics.set(launchError, diagnostic);
            }
            try {
              console.error('[roles-epic] Worker 启动失败', diagnostic);
            } catch {
              // 诊断日志故障不得覆盖原始启动错误。
            }
            this.emitEvent({
              type: 'worker_launch_failed',
              epicId: epic.id,
              nodeId: node.id,
              ...(persisted.runId !== undefined ? { runId: persisted.runId } : {}),
              diagnostic,
            });
          }
          throw launchError;
        }

        const started = this.epics.recordNodeAttemptStart(epic.id, node.id, {
          sessionId: receipt.sessionId,
          ticketId,
          lineRef: receipt.lineRef ?? lineRef,
          workspaceRoot: receipt.workspaceRoot ?? workspaceRoot,
          ...(allocatedWorktreeId && allocatedWorktreePath
            ? {
                repoRoot: baseWorkspaceRoot,
                worktreeId: allocatedWorktreeId,
                worktreePath: allocatedWorktreePath,
              }
            : {}),
          ...(parentCommitOid !== undefined ? { parentCommitOid } : {}),
          commitOid: receipt.commitOid ?? parentCommitOid ?? epic.baseCommitOid ?? null,
          startTreeOid,
          archSnapshotId: receipt.archSnapshotId ?? node.archSnapshotId ?? epic.baseArchSnapshotId ?? null,
        });

        if (allocatedWorktreeId && allocatedWorktreePath) {
          this.worktreeBindingsByRun.set(started.run.runId, {
            repoRoot: baseWorkspaceRoot,
            worktreeId: allocatedWorktreeId,
            worktreePath: allocatedWorktreePath,
          });
        }
        // attempt 已落库后其他调度器才能复用；清理方会在同一锁内看到该活跃记录。
        releaseWorktreeLock?.();
        releaseWorktreeLock = undefined;

        launched.push({
          nodeId: node.id,
          runId: started.run.runId,
          sessionId: started.run.sessionId,
          ticketId,
          ...(allocatedWorktreePath ? { worktreePath: allocatedWorktreePath } : {}),
          ...(allocatedBranchName ? { branchName: allocatedBranchName } : {}),
        });
        this.emitEvent({
          type: 'node_dispatched',
          epicId: epic.id,
          nodeId: node.id,
          run: started.run,
        });

        // Worktree 隔离模式下，若注入了覆盖层服务，则在派发后立即投影工作树覆盖层并在循环收尾时扫描冲突。
        if (
          allocatedWorktreeId
          && allocatedWorktreePath
          && lineRef
          && typeof this.overlayService?.projectWorktreeOverlay === 'function'
        ) {
          checkedCollisionRoots.add(baseWorkspaceRoot);
          await this.overlayService
            .projectWorktreeOverlay(
              {
                workspaceRoot: baseWorkspaceRoot,
                lineRef,
                worktreePath: allocatedWorktreePath,
                epicId: epic.id,
                nodeId: node.id,
                ...(node.moduleId ? { moduleId: node.moduleId } : {}),
                ...(node.claimPaths ? { claimPaths: node.claimPaths } : {}),
              },
              opts.signal,
            )
            .catch(() => undefined);
        }
      } catch (error) {
        for (const pending of reserved.slice(index + 1)) this.claimedNodeKeys.delete(pending.claimKey);
        throw error;
      } finally {
        releaseWorktreeLock?.();
        this.claimedNodeKeys.delete(claimKey);
      }
    }

    for (const collisionRoot of checkedCollisionRoots) {
      this.checkOverlayCollisions(epic.id, collisionRoot, { trigger: 'boundary_changed' });
    }

    return {
      status: launched.length > 0 ? 'dispatched' : overlapSkipped ? 'blocked_by_overlap' : 'idle',
      epicId,
      launched,
      ...(worktreeFailureReason || (launched.length === 0 && overlapSkipped)
        ? { skippedReason: worktreeFailureReason ? `worktree isolation failed: ${worktreeFailureReason}` : 'candidate nodes overlap active modules/paths' }
        : {}),
    };
  }

  /**
   * 结算前解析工作树绑定信息：
   * 1) 优先命中进程内 `worktreeBindingsByRun`；
   * 2) 进程重启后内存映射为空时，优先从持久化 `EpicNodeRun` 的 `repoRoot`/`worktreeId`/`worktreePath` 还原；
   * 3) 向后兼容旧格式记录，结合 `wb/<id>` 分支前缀与受管工作树路径（或回退工作区根）确定性恢复绑定。
   */
  private resolveWorktreeBindingForSettlement(
    epic: EpicRecord | null,
    nodeId: string,
    runId: string,
    fallbackWorkspaceRoot?: string,
  ): { repoRoot: string; worktreeId: string; worktreePath: string } | null {
    const matchedNode = epic?.nodes.find(n => n.id === nodeId);
    const matchedRun = matchedNode?.attempts?.find(a => a.runId === runId);
    if (!matchedRun) return null;
    const cached = this.worktreeBindingsByRun.get(runId);
    const lineRef = matchedRun.lineRef ?? matchedNode?.lineRef;
    const rawId = matchedRun.worktreeId ?? cached?.worktreeId ?? (lineRef?.startsWith('wb/') ? lineRef.slice(3) : undefined);
    if (!rawId) return null;
    const worktreeId = sanitizeWorktreeId(rawId);
    const fromRoot = (repoRoot: string): WorktreeBinding => {
      try {
        return { repoRoot, worktreeId, worktreePath: this.worktreeManager.getWorktreePath(repoRoot, worktreeId) };
      } catch (error) {
        throw new Error(`Cannot resolve worktree storage for ${runId} at ${repoRoot}: ${summarizeError(error)}`, { cause: error });
      }
    };
    const knownRoot = matchedRun.repoRoot ?? cached?.repoRoot;
    if (knownRoot) {
      const path = matchedRun.worktreePath ?? cached?.worktreePath;
      return path ? { repoRoot: knownRoot, worktreeId, worktreePath: path } : fromRoot(knownRoot);
    }

    const marker = `${sep}.workbench${sep}local${sep}worktrees${sep}${worktreeId}`;
    const parseManagedPath = (candidate: string): { repoRoot: string; worktreeId: string; worktreePath: string } | null => {
      const resolvedCandidate = resolve(candidate);
      const idx = resolvedCandidate.lastIndexOf(marker);
      if (idx < 0) return null;
      const afterIdx = idx + marker.length;
      if (afterIdx !== resolvedCandidate.length && resolvedCandidate[afterIdx] !== sep) {
        return null;
      }
      const repoRoot = idx === 0 ? sep : resolvedCandidate.slice(0, idx);
      if (!existsSync(join(repoRoot, '.git'))) throw new Error(`Missing persisted repoRoot for worktree ${worktreeId} at ${candidate}`);
      const worktreePath = resolvedCandidate.slice(0, afterIdx);
      return { repoRoot, worktreeId, worktreePath };
    };

    const persistedPath = matchedRun?.worktreePath ?? matchedNode?.workspaceRoot;
    if (persistedPath) {
      const parsed = parseManagedPath(persistedPath);
      if (parsed) return parsed;
      if (matchedRun.worktreePath) throw new Error(`Cannot infer repoRoot from persisted worktree path ${persistedPath}`);
    }

    if (fallbackWorkspaceRoot) {
      const parsedFallback = parseManagedPath(fallbackWorkspaceRoot);
      if (parsedFallback) return parsedFallback;
      return fromRoot(resolve(fallbackWorkspaceRoot));
    }

    return null;
  }

  private worktreeBindingProblem(binding: WorktreeBinding): string | undefined {
    try {
      const expected = this.worktreeManager.getWorktreePath(binding.repoRoot, binding.worktreeId);
      if (resolveCanonicalWorkspaceRoot(expected) !== resolveCanonicalWorkspaceRoot(binding.worktreePath)) {
        return `Worktree storage no longer matches the binding: expected ${expected}, recorded ${binding.worktreePath}`;
      }
    } catch (error) {
      return `Cannot resolve worktree storage at ${binding.repoRoot}: ${summarizeError(error)}`;
    }
    return undefined;
  }

  private clearOverlay(binding: WorktreeBinding): void {
    try {
      this.overlayService?.clearWorktreeOverlay?.(binding.repoRoot, `wb/${binding.worktreeId}`);
    } catch {
      // Overlay maintenance is best effort after Git settlement.
    }
  }

  private async finishMergedWorktreeLocked(
    epicId: string, nodeId: string, runId: string, binding: WorktreeBinding, signal?: AbortSignal,
  ): Promise<string | undefined> {
    const diagnostic = await this.removeWorktreeAfterSettlementLocked({ epicId, nodeId, runId, ...binding });
    await this.overlayService?.reconcile?.(binding.repoRoot, { lineRef: `wb/${binding.worktreeId}`, trigger: 'line_merged' }, signal)
      .catch(error => { if (isAbortError(error)) throw error; });
    return diagnostic;
  }

  private async withNodeWorktree<T extends GitWorktreeRebaseResult | PromoteNodeWorktreeResult | DiscardNodeWorktreeResult>(
    epicId: string, nodeId: string, opts: { runId?: string; workspaceRoot?: string; signal?: AbortSignal },
    operation: (binding: WorktreeBinding, run: EpicNodeRun, node: EpicDagNode) => Promise<T>,
  ): Promise<T | { status: 'error'; reason: string }> {
    try {
      opts.signal?.throwIfAborted();
      const epic = this.epics.getEpic(epicId);
      const attempts = epic?.nodes.find(n => n.id === nodeId)?.attempts ?? [];
      const run = opts.runId !== undefined ? attempts.find(a => a.runId === opts.runId)
        : [...attempts].reverse().find(a => !a.isLaunchFailureAudit);
      if (!run || run.isLaunchFailureAudit) throw new Error(`No execution attempt for ${epicId}/${nodeId}`);
      const binding = this.resolveWorktreeBindingForSettlement(epic, nodeId, run.runId, opts.workspaceRoot);
      if (!binding) throw new Error(`No worktree binding for ${run.runId}`);
      const id = sanitizeWorktreeId(binding.worktreeId);
      const release = await acquireWorktreeOperationLock(binding.repoRoot, id);
      try {
        const latest = this.epics.getEpic(epicId);
        opts.signal?.throwIfAborted();
        const node = latest?.nodes.find(n => n.id === nodeId);
        const history = node?.attempts ?? [];
        const current = history.find(a => a.runId === run.runId);
        if (!node || !current || latest?.status === 'cancelled') throw new Error(`Inactive worktree binding for ${run.runId}`);
        if (current.status === 'running') throw new Error(`Attempt ${current.runId} is running in worktree ${id}`);
        if (laterWorktreeAttempt(history, current, binding)) throw new Error(`A later attempt owns worktree ${id}`);
        const problem = this.worktreeBindingProblem(binding);
        if (problem) throw new Error(problem);
        const protection = this.getActiveWorktreeAttemptProtectionReason(binding, current.runId);
        if (protection) throw new Error(protection);
        return await operation(binding, current, node);
      } finally {
        release();
      }
    } catch (error) {
      if (opts.signal?.aborted || isAbortError(error)) throw error;
      return { status: 'error', reason: summarizeError(error) };
    }
  }

  async rebaseNodeWorktree(
    epicId: string, nodeId: string, targetRef: string,
    opts: { runId?: string; workspaceRoot?: string; abortOnConflict?: boolean; signal?: AbortSignal } = {},
  ): Promise<GitWorktreeRebaseResult> {
    return this.withNodeWorktree<GitWorktreeRebaseResult>(epicId, nodeId, opts, async (binding, run) => {
      if (run.worktreeMerged || run.mergePolicy === 'discard') throw new Error(`Worktree already settled for ${run.runId}`);
      const result = await this.worktreeManager.rebaseWorktree(binding.repoRoot, binding.worktreeId, targetRef, opts);
      if (result.status === 'rebased' && result.commitOid) {
        this.epics.updateNodeAttemptSettlement(epicId, nodeId, run.runId, { commitOid: result.commitOid });
      }
      return result;
    });
  }

  async discardNodeWorktree(
    epicId: string, nodeId: string,
    opts: { runId?: string; workspaceRoot?: string; signal?: AbortSignal } = {},
  ): Promise<DiscardNodeWorktreeResult> {
    return this.withNodeWorktree<DiscardNodeWorktreeResult>(epicId, nodeId, opts, async (binding, run) => {
      if (run.worktreeMerged) throw new Error(`Worktree already merged for ${run.runId}`);
      if (run.mergePolicy === 'discard' && run.worktreeMerged === false) {
        return { status: 'discarded', commitOid: run.commitOid ?? undefined };
      }
      const commitOid = existsSync(binding.worktreePath)
        ? await readRepoHead(binding.worktreePath, opts.signal)
        : await readWorktreeBranchTip(binding, opts.signal);
      opts.signal?.throwIfAborted();
      this.epics.updateNodeAttemptSettlement(epicId, nodeId, run.runId, { commitOid });
      const reason = await this.removeWorktreeAfterSettlementLocked({ epicId, nodeId, runId: run.runId, ...binding });
      if (reason) return { status: 'error', commitOid, reason };
      this.epics.updateNodeAttemptSettlement(epicId, nodeId, run.runId, { commitOid, mergePolicy: 'discard', worktreeMerged: false });
      return { status: 'discarded', commitOid };
    });
  }

  async promoteNodeWorktree(
    epicId: string, nodeId: string,
    opts: { runId?: string; workspaceRoot?: string; commitMessage?: string; signal?: AbortSignal } = {},
  ): Promise<PromoteNodeWorktreeResult> {
    return this.withNodeWorktree<PromoteNodeWorktreeResult>(epicId, nodeId, opts, async (binding, run, node) => {
      if (run.status !== 'passed' || (run.mergePolicy ?? node.mergePolicy) !== 'keep_branch') throw new Error(`No kept branch for ${run.runId}`);
      if (run.worktreeMerged) {
        const branch = await this.worktreeManager.isBranchMergedOrAbsent(binding.repoRoot, binding.worktreeId);
        if (!branch.mergedOrAbsent) throw new Error(branch.reason ?? 'Worktree branch contains new unmerged commits');
        const reason = branch.branchExists || existsSync(binding.worktreePath)
          ? await this.finishMergedWorktreeLocked(epicId, nodeId, run.runId, binding, opts.signal) : undefined;
        return { status: 'promoted', commitOid: run.commitOid ?? undefined, ...(reason ? { reason } : {}) };
      }
      const merge = await this.worktreeManager.mergeWorktree(binding.repoRoot, binding.worktreeId, opts);
      if (merge.status !== 'merged') return { ...merge, status: merge.status };
      this.epics.updateNodeAttemptSettlement(epicId, nodeId, run.runId, { worktreeMerged: true, commitOid: merge.commitOid });
      const reason = await this.finishMergedWorktreeLocked(epicId, nodeId, run.runId, binding, opts.signal);
      return { status: 'promoted', commitOid: merge.commitOid, ...(reason ? { reason } : {}) };
    });
  }

  /**
   * 处理节点单轮执行与门禁结果：`passed` 时自动推进入队下游节点；`escalated` 时冻结当前分支等待人工决定。
   */
  handleNodeOutcome(epicId: string, nodeId: string, runId: string, input: SettleNodeAttemptInput) {
    return this.settleNodeAttempt(epicId, nodeId, runId, input);
  }

  async settleNodeAttempt(
    epicId: string,
    nodeId: string,
    runId: string,
    input: SettleNodeAttemptInput,
  ): Promise<{ epic: EpicRecord; dispatchedNext: DispatchRunnableResult | null }> {
    const existingEpic = this.epics.getEpic(epicId);
    const matchedNode = existingEpic?.nodes.find(n => n.id === nodeId);
    const metrics = normalizeAttemptMetrics(input.metrics);
    let binding: WorktreeBinding | null = null;
    let bindingError: string | undefined;
    try {
      binding = this.resolveWorktreeBindingForSettlement(existingEpic, nodeId, runId, input.workspaceRoot);
    } catch (error) {
      bindingError = summarizeError(error);
    }
    const effectiveWorkspace = binding?.worktreePath ?? input.workspaceRoot ?? matchedNode?.workspaceRoot;
    const endTreeOid = input.endTreeOid !== undefined
      ? input.endTreeOid
      : effectiveWorkspace && existsSync(effectiveWorkspace)
        ? await this.captureTreeOid(effectiveWorkspace).catch(() => null)
        : undefined;

    let effectiveMergePolicy: EpicNodeMergePolicy = input.mergePolicy ?? 'auto_merge';
    let commitOid = input.commitOid;
    let worktreeMerged: boolean | undefined;
    let mergeSummaryNote = bindingError;
    let worktreeCleanupSummary: string | undefined;
    let effectiveOutcome: EpicNodeRunOutcome = bindingError ? 'escalated' : input.outcome;
    let pendingMergeCollision: OverlayCollisionEvent | null = null;
    let updated: EpicRecord;
    let summary: string | undefined;
    const releaseSettlementLock = binding ? await acquireWorktreeOperationLock(binding.repoRoot, sanitizeWorktreeId(binding.worktreeId)) : undefined;
    try {
      if (binding) {
        const current = this.epics.getEpic(epicId);
        const lockedNode = current?.nodes.find(n => n.id === nodeId);
        effectiveMergePolicy = input.mergePolicy ?? lockedNode?.mergePolicy ?? 'auto_merge';
        const attempts = lockedNode?.attempts ?? [];
        const run = attempts.find(a => a.runId === runId);
        if (!current || !run || run.isLaunchFailureAudit || current.status === 'cancelled') throw new Error(`Invalid settlement for ${runId}`);
        if (run.status === 'passed' && run.worktreeMerged !== undefined) return { epic: current, dispatchedNext: null };
        const worktreeLineRef = `wb/${binding.worktreeId}`;
        const later = laterWorktreeAttempt(attempts, run, binding);
        const problem = this.worktreeBindingProblem(binding) ?? (later
          ? `同一工作树已被${later.status === 'running' ? '活跃' : '后续'} attempt ${later.runId} 复用 (superseded by attempt ${later.attempt})`
          : undefined);
        if (problem) {
          effectiveOutcome = 'escalated';
          mergeSummaryNote = `${input.outcome === 'cancelled' ? '工作树清理跳过' : '工作树合入跳过'}: ${problem}`;
        } else if (input.outcome === 'passed') {
          const protectionReason = this.getActiveWorktreeAttemptProtectionReason(binding, runId);
          if (protectionReason) {
            // 复用派发可能先在锁内落库新活跃 attempt；旧结算随后获锁时必须让出工作树。
            effectiveOutcome = 'escalated';
            mergeSummaryNote = `工作树合入跳过: ${protectionReason}`;
          } else if (effectiveMergePolicy === 'keep_branch') {
            const cp = await this.worktreeManager.checkpointWorktree(binding.repoRoot, binding.worktreeId);
            if (cp.status === 'error') {
              effectiveOutcome = 'escalated';
              mergeSummaryNote = `worktree checkpoint failed: ${cp.reason ?? 'unknown error'}`;
            } else {
              commitOid = cp.commitOid ?? input.commitOid;
              worktreeMerged = false;
            }
          } else if (effectiveMergePolicy === 'discard') {
            try {
              commitOid = await readWorktreeBranchTip(binding, input.signal);
            } catch (error) {
              if (input.signal?.aborted || isAbortError(error)) throw error;
            }
            worktreeCleanupSummary = await this.removeWorktreeAfterSettlementLocked({ epicId, nodeId, runId, ...binding });
            if (worktreeCleanupSummary) {
              effectiveOutcome = 'escalated';
            } else {
              worktreeMerged = false;
            }
          } else if (existsSync(binding.worktreePath)) {
            const mergeRes = await this.worktreeManager.mergeWorktree(binding.repoRoot, binding.worktreeId);
            if (mergeRes.status === 'merged') {
              worktreeMerged = true;
              commitOid = mergeRes.commitOid ?? input.commitOid;
              worktreeCleanupSummary = await this.finishMergedWorktreeLocked(epicId, nodeId, runId, binding, input.signal);
            } else {
              // 合并冲突或出错时保留隔离工作树与分支现场，并升级节点状态等待处理，不静默丢弃成果。
              effectiveOutcome = 'escalated';
              mergeSummaryNote = `worktree merge ${mergeRes.status}: ${mergeRes.reason ?? mergeRes.conflictingPaths?.join(', ') ?? 'conflict'}`;
              if (mergeRes.status === 'conflict' || (mergeRes.conflictingPaths && mergeRes.conflictingPaths.length > 0)) {
                const conflictTargets =
                  mergeRes.conflictingPaths && mergeRes.conflictingPaths.length > 0
                    ? mergeRes.conflictingPaths
                    : [worktreeLineRef];
                pendingMergeCollision = {
                  type: 'overlay_collision',
                  epicId,
                  trigger: 'worktree_merge_conflict',
                  affectedNodeIds: [nodeId],
                  collisions: conflictTargets.map(target => ({
                    kind: 'boundary_file_conflict' as const,
                    lineRefs: [worktreeLineRef],
                    nodeIds: [nodeId],
                    target,
                    reason: mergeRes.reason ?? `worktree merge conflict on ${target}`,
                  })),
                  detectedAt: new Date().toISOString(),
                };
              }
            }
          } else {
            // 工作树目录缺失时必须核验对应分支是否已合入或已不存在，严禁静默标记为 done。
            const branchStatus = await this.worktreeManager.isBranchMergedOrAbsent(binding.repoRoot, binding.worktreeId);
            if (!branchStatus.mergedOrAbsent) {
              effectiveOutcome = 'escalated';
              mergeSummaryNote = branchStatus.reason
                ? `工作树缺失且分支尚未合入主干（${branchStatus.reason}）`
                : '工作树缺失且分支尚未合入主干';
            } else {
              worktreeMerged = branchStatus.branchExists ? true : undefined;
              this.worktreeBindingsByRun.delete(runId);
              this.clearOverlay(binding);
            }
          }
        } else if (input.outcome === 'cancelled') {
          worktreeCleanupSummary = await this.removeWorktreeAfterSettlementLocked({
            epicId,
            nodeId,
            runId,
            repoRoot: binding.repoRoot,
            worktreeId: binding.worktreeId,
            worktreePath: binding.worktreePath,
          });

        }
      }
      const summaryParts = [input.summary, mergeSummaryNote, worktreeCleanupSummary].filter(Boolean);
      summary = summaryParts.length ? summaryParts.join('\n') : undefined;
      updated = this.epics.recordNodeAttemptFinish(epicId, nodeId, runId, {
        outcome: effectiveOutcome,
        ...(binding && input.outcome === 'passed' ? { mergePolicy: effectiveMergePolicy } : {}),
        ...(input.metrics !== undefined ? { metrics: metrics ?? {} } : {}),
        ...(worktreeMerged !== undefined ? { worktreeMerged } : {}),
        ...(input.gateRunId !== undefined ? { gateRunId: input.gateRunId } : {}),
        ...(commitOid !== undefined ? { commitOid } : {}),
        ...(endTreeOid !== undefined ? { endTreeOid } : {}),
        ...(input.archSnapshotId !== undefined ? { archSnapshotId: input.archSnapshotId } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    } finally {
      releaseSettlementLock?.();
    }

    this.emitEvent({
      type: 'node_settled',
      epicId,
      nodeId,
      runId,
      outcome: effectiveOutcome,
    });

    if (effectiveOutcome === 'escalated') {
      this.emitEvent({
        type: 'node_escalated',
        epicId,
        nodeId,
        runId,
        ...(summary !== undefined ? { summary } : {}),
      });
    }

    if (pendingMergeCollision) {
      this.recordAndEmitOverlayCollision(pendingMergeCollision);
    } else if (effectiveOutcome === 'passed' || effectiveOutcome === 'cancelled') {
      const bucket = this.activeMergeConflictsByEpic.get(epicId);
      if (bucket) {
        bucket.delete(nodeId);
        if (bucket.size === 0) {
          this.activeMergeConflictsByEpic.delete(epicId);
        }
      }
    }

    let dispatchedNext: DispatchRunnableResult | null = null;
    const effectiveScribeRoot = binding?.repoRoot ?? input.workspaceRoot;
    if (updated.status === 'done' || updated.status === 'cancelled') {
      // Epic 完成后回收进程内碰撞历史与受保护合入冲突，避免长期驻留内存堆积。
      this.overlayCollisionsByEpic.delete(epicId);
      this.lastCollisionFingerprintByEpic.delete(epicId);
      this.activeMergeConflictsByEpic.delete(epicId);
      for (const phaseKey of [...this.emittedPhaseBatches]) {
        if (phaseKey.startsWith(`${epicId}\0`)) {
          this.emittedPhaseBatches.delete(phaseKey);
        }
      }
      if (updated.status === 'cancelled') {
        this.scribeBatchesByEpic.delete(epicId);
      }
      if (updated.status === 'done') {
        this.emitEvent({ type: 'epic_completed', epicId });
        // 最终收口由 `epic_completed` 统一汇总全量增量，不再对同一次收口重复派发冗余 `phase_completed` 批。
        if (effectiveScribeRoot) {
          await this.triggerScribeInvalidationBatchCore(
            epicId,
            effectiveScribeRoot,
            { trigger: 'epic_completed' },
            input.signal,
          );
          if (typeof this.scribeInvalidationService?.recordEpicReflection === 'function') {
            try {
              const failureSummaries = updated.nodes
                .flatMap(n => (n.attempts ?? []).filter(a => a.status === 'failed').map(a => `${n.id}: ${a.summary || 'attempt failed'}`));
              const overlapConflicts = this
                .listOverlapGates(epicId, effectiveScribeRoot)
                .map((g: OverlapGateRecord) => `${g.candidateNodeId} <-> [${g.conflictingNodeIds.join(', ')}]`);
              const contractAdjustments = (updated.contracts ?? []).map(c => `${c.moduleId} v${c.version}: ${c.summary}`);
              const completedNodeCount = updated.nodes.filter(n => n.status === 'done').length;
              await this.scribeInvalidationService.recordEpicReflection(effectiveScribeRoot, {
                epicId,
                epicTitle: updated.title,
                failureSummaries,
                overlapConflicts,
                contractAdjustments,
                completedNodeCount,
                totalNodeCount: updated.nodes.length,
                trustState: 'verified',
                actorRole: 'scribe',
                updatedBy: 'scribe',
              });
            } catch {
              // 周期反思写入失败绝不阻断 Epic 完成收口。
            }
          }
        }
      }
    } else if (effectiveOutcome === 'passed' && updated.status === 'active') {
      // 收集本 Epic 全部待收口 Phase（优先当前结算节点所在阶段，并顺带重算此前因短暂失败尚未锁定 emittedPhaseBatches 的已完成阶段）。
      const settledNode = updated.nodes.find(n => n.id === nodeId);
      const settledPhaseId = settledNode?.phaseId?.trim();
      const orderedPhaseIds: string[] = [];
      if (settledPhaseId) orderedPhaseIds.push(settledPhaseId);
      for (const n of updated.nodes) {
        const pid = n.phaseId?.trim();
        if (pid && !orderedPhaseIds.includes(pid)) {
          orderedPhaseIds.push(pid);
        }
      }
      for (const pid of orderedPhaseIds) {
        const phaseNodes = updated.nodes.filter(n => n.phaseId === pid);
        const phaseDone = phaseNodes.length > 0 && phaseNodes.every(n => n.status === 'done');
        const phaseKey = `${epicId}\0${pid}`;
        if (phaseDone && !this.emittedPhaseBatches.has(phaseKey) && effectiveScribeRoot) {
          // 首个 await 前同步占位防止并发结算重复派发，构批失败时回滚释放以保留重试机会。
          this.emittedPhaseBatches.add(phaseKey);
          const res = await this.triggerScribeInvalidationBatchCore(
            epicId,
            effectiveScribeRoot,
            { trigger: 'phase_completed', phaseId: pid },
            input.signal,
          );
          if (!res.ok) {
            this.emittedPhaseBatches.delete(phaseKey);
          }
        }
      }
      if (updated.mode === 'execute') {
        const dispatchRoot = binding?.repoRoot ?? input.workspaceRoot;
        dispatchedNext = await this.dispatchRunnable(epicId, {
          ...(dispatchRoot ? { workspaceRoot: dispatchRoot } : {}),
          ...(binding ? { isolationMode: 'worktree' as const } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      }
    }

    return { epic: this.epics.getEpic(epicId) ?? updated, dispatchedNext };
  }
}
