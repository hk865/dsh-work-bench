import type { FreshnessMode } from '@dsh-workbench/code-analysis';
import {
  computeKnowledgeDirFingerprint,
  isTrackedKnowledgePath,
  probeGitStatusV2,
  type GitKnowledgeProbeResult,
} from './git-probe.js';
import type { ReconcileReport, ReconcileTrigger } from './service.js';

export type ReconcileRunner = (
  workspaceRoot: string,
  opts: { lineRef?: string; trigger?: ReconcileTrigger },
  signal?: AbortSignal,
) => Promise<ReconcileReport>;

export type KnowledgeProbeFn = (
  realRoot: string,
  signal?: AbortSignal,
) => Promise<GitKnowledgeProbeResult>;

type ProbeBaseline =
  | { kind: 'git'; oid: string | null; head: string | null; dirtyPaths: Set<string> }
  | { kind: 'dir'; fingerprint: string | null };

interface ScopeState {
  realRoot: string;
  repoKey: string;
  lineRef: string;
  requestedGen: number;
  appliedGen: number;
  inFlight: Promise<ReconcileReport> | null;
  inFlightStartedGen: number;
  baseline: ProbeBaseline | null;
  lastError: string | null;
}

const MAX_CONSECUTIVE_FOLLOWUP_FAILURES = 3;

function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * M2 知识库对账调度器：按 `(repoKey, lineRef)` 合并并发刷新请求、处理补跑闭环、
 * 跟踪 Git / 目录探测基线，并支持平滑停机等待。
 */
export class ReconcileScheduler {
  private readonly scopes = new Map<string, ScopeState>();
  private readonly lifecycle = new AbortController();
  private readonly probeFn: KnowledgeProbeFn;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: { probeFn?: KnowledgeProbeFn } = {}) {
    this.probeFn = options.probeFn ?? probeGitStatusV2;
  }

  private scopeKey(repoKey: string, lineRef: string): string {
    return `${repoKey}\0${lineRef}`;
  }

  private getOrCreateScope(realRoot: string, repoKey: string, lineRef: string): ScopeState {
    const key = this.scopeKey(repoKey, lineRef);
    let state = this.scopes.get(key);
    if (!state) {
      state = {
        realRoot,
        repoKey,
        lineRef,
        requestedGen: 0,
        appliedGen: 0,
        inFlight: null,
        inFlightStartedGen: 0,
        baseline: null,
        lastError: null,
      };
      this.scopes.set(key, state);
    } else {
      state.realRoot = realRoot;
    }
    return state;
  }

  /** 同步推进写请求代数，标明该工作树知识库有待核对变更。 */
  markDirty(realRoot: string, repoKey: string, lineRef: string): void {
    if (this.closing) return;
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    state.requestedGen += 1;
  }

  hasPending(repoKey: string, lineRef: string): boolean {
    const state = this.scopes.get(this.scopeKey(repoKey, lineRef));
    return state !== undefined && state.appliedGen < state.requestedGen;
  }

  getLastError(repoKey: string, lineRef: string): string | null {
    return this.scopes.get(this.scopeKey(repoKey, lineRef))?.lastError ?? null;
  }

  listTrackedScopes(): Array<{ realRoot: string; repoKey: string; lineRef: string }> {
    return [...this.scopes.values()].map(s => ({
      realRoot: s.realRoot,
      repoKey: s.repoKey,
      lineRef: s.lineRef,
    }));
  }

  /**
   * 合并启动一轮（并在需要时连续补跑直至收敛到最新代数）的 reconcile 任务。
   * 即使补跑期间再次收到 markDirty，也会继续闭环覆盖最后一次写入，直到达到失败上限或关闭。
   */
  runCoalesced(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    trigger: ReconcileTrigger,
    runReconcile: ReconcileRunner,
    opts: { markDirtyBeforeRun?: boolean } = {},
  ): Promise<ReconcileReport> {
    if (this.closing) {
      return Promise.reject(new Error('ReconcileScheduler is closing'));
    }
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    if (opts.markDirtyBeforeRun) {
      state.requestedGen += 1;
    }
    if (state.inFlight) {
      return state.inFlight;
    }

    const runner = (async (): Promise<ReconcileReport> => {
      let lastReport!: ReconcileReport;
      let consecutiveFailures = 0;

      while (!this.closing) {
        const targetGen = state.requestedGen;
        state.inFlightStartedGen = targetGen;
        try {
          lastReport = await runReconcile(
            state.realRoot,
            { lineRef: state.lineRef, trigger },
            this.lifecycle.signal,
          );
          consecutiveFailures = 0;
          state.lastError = null;
          if (state.appliedGen < targetGen) {
            state.appliedGen = targetGen;
          }
          // 若运行期间无新增写入代次，则本轮已完全覆盖；否则立即补跑下一代。
          if (state.requestedGen <= state.appliedGen) {
            return lastReport;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          state.lastError = message;
          consecutiveFailures += 1;
          if (this.closing || state.requestedGen <= targetGen || consecutiveFailures >= MAX_CONSECUTIVE_FOLLOWUP_FAILURES) {
            throw error;
          }
        }
      }

      throw new Error('ReconcileScheduler closed before reconcile completed');
    })();

    let wrapped!: Promise<ReconcileReport>;
    wrapped = runner.finally(() => {
      if (state.inFlight === wrapped) {
        state.inFlight = null;
      }
    });
    state.inFlight = wrapped;

    // 为纯后台调用防止未处理的 Promise Rejection；等待方仍可显式捕获。
    wrapped.catch(() => undefined);
    return wrapped;
  }

  /** 按外部事件探测变化（Git porcelain v2 或非 Git 目录指纹），仅在有线索或探测未知时触发对账。 */
  async probeAndScheduleIfChanged(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    trigger: ReconcileTrigger,
    runReconcile: ReconcileRunner,
    signal?: AbortSignal,
  ): Promise<{ triggered: boolean; report?: ReconcileReport }> {
    if (this.closing) return { triggered: false };
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    const probe = await this.probeFn(realRoot, signal ?? this.lifecycle.signal);

    if (probe.kind === 'git') {
      const currentDirtyKnowledge = new Set(probe.dirtyPaths.filter(isTrackedKnowledgePath));
      const prev = state.baseline;
      const unionHasKnowledge =
        currentDirtyKnowledge.size > 0
        || (prev?.kind === 'git' && prev.dirtyPaths.size > 0);
      const changed =
        probe.truncated
        || !prev
        || prev.kind !== 'git'
        || prev.oid !== probe.oid
        || prev.head !== probe.head
        || unionHasKnowledge
        || !sameStringSet(prev.dirtyPaths, currentDirtyKnowledge);

      if (!changed) {
        return { triggered: false };
      }

      const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
        markDirtyBeforeRun: true,
      });
      if (!probe.truncated) {
        state.baseline = {
          kind: 'git',
          oid: probe.oid,
          head: probe.head,
          dirtyPaths: currentDirtyKnowledge,
        };
      }
      return { triggered: true, report };
    }

    if (probe.kind === 'not_git') {
      const fingerprint = await computeKnowledgeDirFingerprint(realRoot, signal ?? this.lifecycle.signal);
      if (fingerprint === null) {
        // 目录异常时仅标脏并执行一次受保护对账，不推进基线。
        const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
          markDirtyBeforeRun: true,
        });
        return { triggered: true, report };
      }
      const prev = state.baseline;
      if (prev && prev.kind === 'dir' && prev.fingerprint === fingerprint && !this.hasPending(repoKey, lineRef)) {
        return { triggered: false };
      }
      const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
        markDirtyBeforeRun: true,
      });
      state.baseline = { kind: 'dir', fingerprint };
      return { triggered: true, report };
    }

    // 探测失败/超限时保底标脏并尝试一次对账，但不覆盖旧基线。
    const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
      markDirtyBeforeRun: true,
    });
    return { triggered: true, report };
  }

  /**
   * 按请求的新鲜度模式确保查询前的数据视图满足一致性约定：
   * - `cache_first`: 绝不阻塞等待，即使 pending 也立刻返回；
   * - `hybrid`: 仅在已有明确 pending 线索时等待合并后的对账；无 pending 时 0 磁盘/Git I/O；
   * - `strict`: 等待先前已开始的扫描结束后，再启动一轮覆盖本次请求时间点的新扫描。
   */
  async ensureFresh(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    mode: FreshnessMode,
    runReconcile: ReconcileRunner,
    signal?: AbortSignal,
  ): Promise<void> {
    if (mode === 'cache_first') {
      return;
    }

    if (mode === 'hybrid') {
      const state = this.scopes.get(this.scopeKey(repoKey, lineRef));
      if (!state || (state.appliedGen >= state.requestedGen && !state.inFlight)) {
        return;
      }
      if (state.inFlight) {
        await awaitWithCallerSignal(state.inFlight, signal);
        if (state.appliedGen >= state.requestedGen) {
          return;
        }
      }
      await awaitWithCallerSignal(
        this.runCoalesced(realRoot, repoKey, lineRef, 'manual', runReconcile),
        signal,
      );
      return;
    }

    // strict: 若存在早于本次请求启动的在途任务，先等其落盘再启动新一轮实盘验证。
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    if (state.inFlight) {
      await awaitWithCallerSignal(state.inFlight.catch(() => undefined), signal);
    }
    signal?.throwIfAborted();
    await awaitWithCallerSignal(
      this.runCoalesced(realRoot, repoKey, lineRef, 'manual', runReconcile, { markDirtyBeforeRun: true }),
      signal,
    );
  }

  /** 启动后台周期探测定时器（使用 unref 防止阻塞进程正常退出）。 */
  startInterval(intervalMs: number, runReconcile: ReconcileRunner): void {
    if (this.closing || intervalMs <= 0) return;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    const timer = setInterval(() => {
      if (this.closing) return;
      for (const scope of this.listTrackedScopes()) {
        void this.probeAndScheduleIfChanged(
          scope.realRoot,
          scope.repoKey,
          scope.lineRef,
          'manual',
          runReconcile,
        ).catch(() => undefined);
      }
    }, intervalMs);
    timer.unref();
    this.intervalTimer = timer;
  }

  stopTimers(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  /** 幂等停机：禁止新任务 -> 清定时器 -> 中止探针 -> 等待已启动的在途任务全部落定。 */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.stopTimers();
    this.lifecycle.abort(new Error('ReconcileScheduler closed'));

    const pendingPromises = [...this.scopes.values()]
      .map(s => s.inFlight)
      .filter((p): p is Promise<ReconcileReport> => p !== null);

    this.closePromise = Promise.allSettled(pendingPromises).then(() => undefined);
    return this.closePromise;
  }
}
