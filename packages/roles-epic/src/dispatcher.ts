import { randomUUID } from 'node:crypto';
import type {
  EpicDagNode,
  EpicDagService,
  EpicNodeRun,
  EpicNodeRunOutcome,
  EpicRecord,
} from './epic-service.js';
import type { StructuralContextLike } from './interaction.js';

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

export interface DispatchRunnableResult {
  status: 'dispatched' | 'awaiting_confirm' | 'idle' | 'blocked_by_overlap' | 'unavailable';
  epicId: string;
  launched: Array<{ nodeId: string; runId: string; sessionId: string | null; ticketId: string }>;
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

function claimConflictWithActive(candidate: EpicDagNode, activeNodes: readonly EpicDagNode[]): boolean {
  const candPaths = candidate.claimPaths ?? [];
  for (const active of activeNodes) {
    if (candidate.moduleId && active.moduleId && candidate.moduleId === active.moduleId) {
      return true;
    }
    for (const pa of candPaths) {
      for (const pb of active.claimPaths ?? []) {
        if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Epic 长程任务调度器：
 * 1) 严格仅在 `status === 'active' && mode === 'execute'` 时按并发上限派发可运行节点；
 * 2) 防止同模块或声明路径重叠的两个节点并发踩踏；
 * 3) 上游节点 `passed` 后自动解锁并派发下游节点；`escalated` 时仅挂起当前分支并维持其余分支独立推进。
 */
export class EpicDispatcher {
  private readonly listeners = new Set<(event: EpicLifecycleEvent) => void>();
  private launcher: WorkerLauncherPort | null;
  private readonly maxConcurrency: number;

  constructor(
    private readonly epics: EpicDagService,
    opts: { launcher?: WorkerLauncherPort | null; maxConcurrency?: number } = {},
  ) {
    this.launcher = opts.launcher ?? null;
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? 2);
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
    opts: { workspaceRoot?: string; signal?: AbortSignal } = {},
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
    const availableSlots = Math.max(0, this.maxConcurrency - activeNodes.length);
    const candidates = this.epics.getRunnableNodes(epicId);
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

    const runningGroup = [...activeNodes];
    const launched: DispatchRunnableResult['launched'] = [];
    let overlapSkipped = false;

    for (const node of candidates) {
      if (launched.length >= availableSlots) break;
      if (claimConflictWithActive(node, runningGroup)) {
        overlapSkipped = true;
        continue;
      }

      const ticketId = node.ticketId ?? `${epic.id.slice(0, 12)}-${node.id}`;
      const workspaceRoot = node.workspaceRoot ?? opts.workspaceRoot ?? process.cwd();
      const lineRef = node.lineRef ?? epic.lineRef;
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
      const receipt = await this.launcher.launch(
        {
          ...baseReq,
          prompt: buildWorkerTaskPrompt(baseReq),
        },
        opts.signal,
      );
      const started = this.epics.recordNodeAttemptStart(epic.id, node.id, {
        sessionId: receipt.sessionId,
        ticketId,
        lineRef: receipt.lineRef ?? lineRef,
        workspaceRoot: receipt.workspaceRoot ?? workspaceRoot,
        commitOid: receipt.commitOid ?? epic.baseCommitOid ?? null,
        archSnapshotId: receipt.archSnapshotId ?? node.archSnapshotId ?? epic.baseArchSnapshotId ?? null,
      });

      runningGroup.push({ ...node, status: 'active' });
      launched.push({
        nodeId: node.id,
        runId: started.run.runId,
        sessionId: started.run.sessionId,
        ticketId,
      });
      this.emitEvent({
        type: 'node_dispatched',
        epicId: epic.id,
        nodeId: node.id,
        run: started.run,
      });
    }

    return {
      status: launched.length > 0 ? 'dispatched' : overlapSkipped ? 'blocked_by_overlap' : 'idle',
      epicId,
      launched,
      ...(launched.length === 0 && overlapSkipped ? { skippedReason: 'candidate nodes overlap active modules/paths' } : {}),
    };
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
      archSnapshotId?: string | null;
      summary?: string;
      workspaceRoot?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ epic: EpicRecord; dispatchedNext: DispatchRunnableResult | null }> {
    const updated = this.epics.recordNodeAttemptFinish(epicId, nodeId, runId, {
      outcome: input.outcome,
      ...(input.gateRunId !== undefined ? { gateRunId: input.gateRunId } : {}),
      ...(input.commitOid !== undefined ? { commitOid: input.commitOid } : {}),
      ...(input.archSnapshotId !== undefined ? { archSnapshotId: input.archSnapshotId } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
    });

    this.emitEvent({
      type: 'node_settled',
      epicId,
      nodeId,
      runId,
      outcome: input.outcome,
    });

    if (input.outcome === 'escalated') {
      this.emitEvent({
        type: 'node_escalated',
        epicId,
        nodeId,
        runId,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      });
    }

    let dispatchedNext: DispatchRunnableResult | null = null;
    if (updated.status === 'done') {
      this.emitEvent({ type: 'epic_completed', epicId });
    } else if (input.outcome === 'passed' && updated.status === 'active' && updated.mode === 'execute') {
      dispatchedNext = await this.dispatchRunnable(epicId, {
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }

    return { epic: this.epics.getEpic(epicId) ?? updated, dispatchedNext };
  }
}
