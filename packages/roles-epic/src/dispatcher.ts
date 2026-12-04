import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { captureWorktreeTreeOid } from '@dsh-workbench/code-analysis';
import type {
  EpicDagNode,
  EpicDagService,
  EpicNodeRun,
  EpicNodeRunOutcome,
  EpicRecord,
} from './epic-service.js';
import type { StructuralContextLike } from './interaction.js';
import { GitWorktreeManager } from './worktree-manager.js';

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

export type EpicLifecycleEvent =
  | { type: 'epic_created'; epicId: string; status: EpicRecord['status'] }
  | { type: 'epic_confirmed'; epicId: string }
  | { type: 'epic_revised'; epicId: string; revision: number }
  | { type: 'node_dispatched'; epicId: string; nodeId: string; run: EpicNodeRun }
  | { type: 'node_settled'; epicId: string; nodeId: string; runId: string; outcome: EpicNodeRunOutcome }
  | { type: 'node_escalated'; epicId: string; nodeId: string; runId: string; summary?: string }
  | { type: 'epic_completed'; epicId: string };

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

interface DshSessionControllerCreateLike {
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
  const controller = ctx.get?.('sessionController') as DshSessionControllerCreateLike | undefined;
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
  private readonly overlapGates = new Map<string, OverlapGateRecord[]>();
  // 进程内原子认领集合（key: `${epicId}\0${nodeId}`），在首个 await 前占位避免并发重复派发。
  private readonly claimedNodeKeys = new Set<string>();
  // 记录通过 worktree 模式派发的 runId 对应的主仓根、工作树路径与 ID，供结算期自动合并/清理。
  private readonly worktreeBindingsByRun = new Map<string, { repoRoot: string; worktreeId: string; worktreePath: string }>();

  constructor(
    private readonly epics: EpicDagService,
    opts: {
      launcher?: WorkerLauncherPort | null;
      maxConcurrency?: number;
      isolationMode?: EpicIsolationMode;
      captureTreeOid?: (workspaceRoot: string) => Promise<string | null>;
      worktreeManager?: GitWorktreeManager;
    } = {},
  ) {
    this.launcher = opts.launcher ?? null;
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? 2);
    this.isolationMode = opts.isolationMode ?? 'overlap_gate';
    this.captureTreeOid = opts.captureTreeOid ?? captureWorktreeTreeOid;
    this.worktreeManager = opts.worktreeManager ?? new GitWorktreeManager();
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
    const epic = this.epics.getEpic(epicId);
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
      const baseWorkspaceRoot = node.workspaceRoot ?? opts.workspaceRoot ?? process.cwd();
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

    const launched: DispatchRunnableResult['launched'] = [];
    let worktreeFailureReason: string | undefined;

    for (const item of reserved) {
      const { node, claimKey, baseWorkspaceRoot, ticketId } = item;
      let workspaceRoot = baseWorkspaceRoot;
      let lineRef = node.lineRef ?? epic.lineRef;
      let allocatedWorktreeId: string | undefined;
      let allocatedWorktreePath: string | undefined;
      let allocatedBranchName: string | undefined;
      let worktreePreexisted = false;

      try {
        if (effectiveIsolation === 'worktree') {
          const wtId = `${epic.id.slice(0, 8)}-${node.id}`;
          worktreePreexisted = this.worktreeManager.getLease(wtId, baseWorkspaceRoot) !== null;
          try {
            const lease = await this.worktreeManager.ensureWorktree(baseWorkspaceRoot, wtId);
            allocatedWorktreeId = wtId;
            workspaceRoot = lease.worktreePath;
            lineRef = lease.branchName;
            allocatedWorktreePath = lease.worktreePath;
            allocatedBranchName = lease.branchName;
          } catch (error) {
            // 显式 worktree 隔离模式下创建失败不得静默回退到共享工作区，跳过该节点并保留错误信息。
            worktreeFailureReason = error instanceof Error ? error.message : String(error);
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
          ...(epic.baseCommitOid !== undefined ? { baseCommitOid: epic.baseCommitOid } : {}),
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
          if (allocatedWorktreeId && !worktreePreexisted) {
            await this.worktreeManager.removeWorktree(baseWorkspaceRoot, allocatedWorktreeId, { deleteBranch: true }).catch(() => {});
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
          commitOid: receipt.commitOid ?? epic.baseCommitOid ?? null,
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
      } finally {
        this.claimedNodeKeys.delete(claimKey);
      }
    }

    return {
      status: launched.length > 0 ? 'dispatched' : overlapSkipped ? 'blocked_by_overlap' : 'idle',
      epicId,
      launched,
      ...(launched.length === 0 && overlapSkipped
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
    const cached = this.worktreeBindingsByRun.get(runId);
    if (cached) return cached;

    const matchedNode = epic?.nodes.find(n => n.id === nodeId);
    const matchedRun = matchedNode?.attempts?.find(a => a.runId === runId);

    if (matchedRun?.repoRoot && matchedRun.worktreeId && matchedRun.worktreePath) {
      return {
        repoRoot: matchedRun.repoRoot,
        worktreeId: matchedRun.worktreeId,
        worktreePath: matchedRun.worktreePath,
      };
    }

    if (matchedRun?.repoRoot && matchedRun.worktreeId) {
      return {
        repoRoot: matchedRun.repoRoot,
        worktreeId: matchedRun.worktreeId,
        worktreePath: resolve(matchedRun.repoRoot, '.workbench', 'local', 'worktrees', matchedRun.worktreeId),
      };
    }

    const lineRef = matchedRun?.lineRef ?? matchedNode?.lineRef;
    if (!lineRef || !lineRef.startsWith('wb/')) {
      return null;
    }

    const worktreeId = lineRef.slice(3).trim();
    if (!worktreeId || worktreeId === '.' || worktreeId === '..' || worktreeId.includes('/') || worktreeId.includes('\\')) {
      return null;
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
      const worktreePath = resolvedCandidate.slice(0, afterIdx);
      return { repoRoot, worktreeId, worktreePath };
    };

    const persistedPath = matchedRun?.worktreePath ?? matchedNode?.workspaceRoot;
    if (persistedPath) {
      const parsed = parseManagedPath(persistedPath);
      if (parsed) return parsed;
    }

    if (fallbackWorkspaceRoot) {
      const parsedFallback = parseManagedPath(fallbackWorkspaceRoot);
      if (parsedFallback) return parsedFallback;
      const resolvedFallback = resolve(fallbackWorkspaceRoot);
      return {
        repoRoot: resolvedFallback,
        worktreeId,
        worktreePath: resolve(resolvedFallback, '.workbench', 'local', 'worktrees', worktreeId),
      };
    }

    return null;
  }

  /**
   * 处理节点单轮执行与门禁结果：`passed` 时自动推进入队下游节点；`escalated` 时冻结当前分支等待人工决定。
   */
  async handleNodeOutcome(
    epicId: string,
    nodeId: string,
    runId: string,
    input: {
      outcome: EpicNodeRunOutcome;
      gateRunId?: string | null;
      commitOid?: string | null;
      endTreeOid?: string | null;
      archSnapshotId?: string | null;
      summary?: string;
      workspaceRoot?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ epic: EpicRecord; dispatchedNext: DispatchRunnableResult | null }> {
    const existingEpic = this.epics.getEpic(epicId);
    const matchedNode = existingEpic?.nodes.find(n => n.id === nodeId);
    const binding = this.resolveWorktreeBindingForSettlement(existingEpic, nodeId, runId, input.workspaceRoot);
    const effectiveWorkspace = binding?.worktreePath ?? input.workspaceRoot ?? matchedNode?.workspaceRoot;
    const endTreeOid = input.endTreeOid !== undefined
      ? input.endTreeOid
      : effectiveWorkspace && existsSync(effectiveWorkspace)
        ? await this.captureTreeOid(effectiveWorkspace).catch(() => null)
        : undefined;

    let mergeSummaryNote: string | undefined;
    let effectiveOutcome: EpicNodeRunOutcome = input.outcome;
    if (binding) {
      if (input.outcome === 'passed') {
        if (existsSync(binding.worktreePath)) {
          const mergeRes = await this.worktreeManager.mergeWorktree(binding.repoRoot, binding.worktreeId);
          if (mergeRes.status === 'merged') {
            await this.worktreeManager.removeWorktree(binding.repoRoot, binding.worktreeId, { deleteBranch: true }).catch(() => {});
            this.worktreeBindingsByRun.delete(runId);
          } else {
            // 合并冲突或出错时保留隔离工作树与分支现场，并升级节点状态等待处理，不静默丢弃成果。
            effectiveOutcome = 'escalated';
            mergeSummaryNote = `worktree merge ${mergeRes.status}: ${mergeRes.reason ?? mergeRes.conflictingPaths?.join(', ') ?? 'conflict'}`;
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
            this.worktreeBindingsByRun.delete(runId);
          }
        }
      } else if (input.outcome === 'cancelled') {
        await this.worktreeManager.removeWorktree(binding.repoRoot, binding.worktreeId, { deleteBranch: true }).catch(() => {});
        this.worktreeBindingsByRun.delete(runId);
      }
    }

    const summary = mergeSummaryNote
      ? [input.summary, mergeSummaryNote].filter(Boolean).join('\n')
      : input.summary;

    const updated = this.epics.recordNodeAttemptFinish(epicId, nodeId, runId, {
      outcome: effectiveOutcome,
      ...(input.gateRunId !== undefined ? { gateRunId: input.gateRunId } : {}),
      ...(input.commitOid !== undefined ? { commitOid: input.commitOid } : {}),
      ...(endTreeOid !== undefined ? { endTreeOid } : {}),
      ...(input.archSnapshotId !== undefined ? { archSnapshotId: input.archSnapshotId } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });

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

    let dispatchedNext: DispatchRunnableResult | null = null;
    if (updated.status === 'done') {
      this.emitEvent({ type: 'epic_completed', epicId });
    } else if (effectiveOutcome === 'passed' && updated.status === 'active' && updated.mode === 'execute') {
      const dispatchRoot = binding?.repoRoot ?? input.workspaceRoot;
      dispatchedNext = await this.dispatchRunnable(epicId, {
        ...(dispatchRoot ? { workspaceRoot: dispatchRoot } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }

    return { epic: this.epics.getEpic(epicId) ?? updated, dispatchedNext };
  }
}
