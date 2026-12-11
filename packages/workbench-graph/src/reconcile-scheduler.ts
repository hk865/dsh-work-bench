import { createHash } from 'node:crypto';
import type { FreshnessMode } from '@dsh-workbench/code-analysis';
import {
  computeKnowledgeDirFingerprint,
  isTrackedKnowledgePath,
  probeGitIgnoredPaths,
  probeGitStatusV2,
  type GitIgnoredProbeResult,
  type GitKnowledgeProbeResult,
} from './git-probe.js';
import { computeBasisHashes } from './note-helpers.js';
import type { ReconcileReport, ReconcileTrigger } from './service-types.js';

export type ReconcileRunner = (
  workspaceRoot: string,
  opts: { lineRef?: string; trigger?: ReconcileTrigger },
  signal?: AbortSignal,
) => Promise<ReconcileReport>;

export type KnowledgeProbeFn = (
  realRoot: string,
  signal?: AbortSignal,
) => Promise<GitKnowledgeProbeResult>;

export type GitIgnoredProbeFn = (
  realRoot: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
) => Promise<GitIgnoredProbeResult>;

export type BasisFingerprintFn = (
  realRoot: string,
  paths: readonly string[],
  signal?: AbortSignal,
) => Promise<string | null>;

export interface ReconcileSchedulerOptions {
  probeFn?: KnowledgeProbeFn;
  probeIgnoredPathsFn?: GitIgnoredProbeFn;
  getRegisteredBasisFiles?: (repoKey: string, lineRef: string) => ReadonlySet<string>;
  computeBasisFingerprint?: BasisFingerprintFn;
}

export interface ReconciledProbeObservation {
  basisTokens: ReadonlyMap<string, string>;
  knowledgeDirFingerprint: string | null;
}

const reconciledProbeObservations = new WeakMap<ReconcileReport, ReconciledProbeObservation>();

/** 将本轮 `runReconcile` 实际读取到的依据指纹与目录指纹绑定到报告对象（不污染 ReconcileReport 可枚举字段）。 */
export function recordReconciledProbeObservation(
  report: ReconcileReport,
  observation: ReconciledProbeObservation,
): void {
  reconciledProbeObservations.set(report, observation);
}

export function getReconciledProbeObservation(
  report: ReconcileReport,
): ReconciledProbeObservation | undefined {
  return reconciledProbeObservations.get(report);
}

type ProbeBaseline =
  | {
      kind: 'git';
      oid: string | null;
      head: string | null;
      dirtyPaths: Set<string>;
      dirtyPathsFingerprint: string | null;
      ignoredBasisFingerprint: string | null;
    }
  | {
      kind: 'dir';
      fingerprint: string | null;
      basisFingerprint: string | null;
    };

interface ScopeState {
  realRoot: string;
  repoKey: string;
  lineRef: string;
  requestedGen: number;
  appliedGen: number;
  baselineEpoch: number;
  inFlight: Promise<ReconcileReport> | null;
  inFlightStartedGen: number;
  probeInFlight: Promise<{ triggered: boolean; report?: ReconcileReport }> | null;
  probePending: boolean;
  baseline: ProbeBaseline | null;
  observedRepairKeys: Set<string>;
  lastError: string | null;
}

const MAX_CONSECUTIVE_FOLLOWUP_FAILURES = 3;
const EMPTY_BASIS_SET: ReadonlySet<string> = new Set<string>();

function fingerprintBasisTokens(
  tokens: ReadonlyMap<string, string>,
  paths: readonly string[],
): string | null {
  const uniquePaths = [...new Set(paths)].sort();
  if (uniquePaths.length === 0) return '';
  const parts: string[] = [];
  for (const p of uniquePaths) {
    const token = tokens.get(p);
    if (token === undefined) return null;
    parts.push(`${p}=${token}`);
  }
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex').slice(0, 24);
}

async function defaultComputeBasisFingerprint(
  realRoot: string,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const uniquePaths = [...new Set(paths)].sort();
  if (uniquePaths.length === 0) return '';
  try {
    const res = await computeBasisHashes(realRoot, uniquePaths);
    if (signal?.aborted) return null;
    const errMap = new Map(res.errors.map(e => [e.path, e.reason]));
    const missingSet = new Set(res.missing);
    const tokens = new Map<string, string>();
    for (const p of uniquePaths) {
      if (res.hashes[p] !== undefined) {
        tokens.set(p, `hash:${res.hashes[p]}`);
      } else if (missingSet.has(p)) {
        tokens.set(p, 'missing');
      } else if (errMap.has(p)) {
        tokens.set(p, `error:${errMap.get(p)}`);
      } else {
        tokens.set(p, 'unknown');
      }
    }
    return fingerprintBasisTokens(tokens, uniquePaths);
  } catch {
    return null;
  }
}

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
  private readonly probeIgnoredPathsFn: GitIgnoredProbeFn;
  private readonly getRegisteredBasisFiles?: (repoKey: string, lineRef: string) => ReadonlySet<string>;
  private readonly computeBasisFingerprint: BasisFingerprintFn;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: ReconcileSchedulerOptions = {}) {
    this.probeFn = options.probeFn ?? probeGitStatusV2;
    this.probeIgnoredPathsFn = options.probeIgnoredPathsFn ?? probeGitIgnoredPaths;
    this.getRegisteredBasisFiles = options.getRegisteredBasisFiles;
    this.computeBasisFingerprint = options.computeBasisFingerprint ?? defaultComputeBasisFingerprint;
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
        baselineEpoch: 0,
        inFlight: null,
        inFlightStartedGen: 0,
        probeInFlight: null,
        probePending: false,
        baseline: null,
        observedRepairKeys: new Set<string>(),
        lastError: null,
      };
      this.scopes.set(key, state);
    } else {
      state.realRoot = realRoot;
    }
    return state;
  }

  /** 同步推进写请求代数并失效旧探针基线，确保后续查询与探针不会误信陈旧状态。 */
  markDirty(realRoot: string, repoKey: string, lineRef: string): void {
    if (this.closing) return;
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    state.observedRepairKeys.clear();
    state.requestedGen += 1;
    state.baselineEpoch += 1;
    state.baseline = null;
  }

  /** 按观测状态指纹去重标脏：同一待修复观测在未收敛前重复查看不会反复推进代次。 */
  markDirtyForObservation(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    observationKey: string,
  ): void {
    if (this.closing) return;
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    if (state.observedRepairKeys.has(observationKey)) {
      return;
    }
    state.observedRepairKeys.add(observationKey);
    state.requestedGen += 1;
    state.baselineEpoch += 1;
    state.baseline = null;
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
   * 在首次调用 `runReconcile` 前即同步发布 `state.inFlight`，保证早发 `close()` 与同步抛错均受跟踪。
   */
  runCoalesced(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    trigger: ReconcileTrigger,
    runReconcile: ReconcileRunner,
    opts: { markDirtyBeforeRun?: boolean; invalidateBaseline?: boolean } = {},
  ): Promise<ReconcileReport> {
    if (this.closing) {
      return Promise.reject(new Error('ReconcileScheduler is closing'));
    }
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    if (opts.markDirtyBeforeRun) {
      state.observedRepairKeys.clear();
      state.requestedGen += 1;
    }
    if (opts.invalidateBaseline !== false) {
      // 直接触发对账/刷新时推进基线纪元，防止并发探针在旧窗口上发布过期基线。
      state.baselineEpoch += 1;
      state.baseline = null;
    }
    if (state.inFlight) {
      return state.inFlight;
    }

    let resolveInFlight!: (report: ReconcileReport) => void;
    let rejectInFlight!: (error: unknown) => void;
    const inFlightPromise = new Promise<ReconcileReport>((res, rej) => {
      resolveInFlight = res;
      rejectInFlight = rej;
    });
    // 为纯后台调用防止未处理的 Promise Rejection；等待方仍可显式捕获。
    inFlightPromise.catch(() => undefined);
    // 先于任何 runner 执行发布 inFlight，防止同步 close() 或同步抛错漏出跟踪窗口。
    state.inFlight = inFlightPromise;

    void (async () => {
      let lastReport!: ReconcileReport;
      let consecutiveFailures = 0;

      try {
        while (!this.closing) {
          const targetGen = state.requestedGen;
          state.inFlightStartedGen = targetGen;
          // 在调用 runReconcile 前先清空观测去重键，确保扫描中途新到达的读修复观测能立即推进代数触发补跑。
          state.observedRepairKeys.clear();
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
            if (state.requestedGen <= state.appliedGen) {
              if (state.inFlight === inFlightPromise) {
                state.inFlight = null;
              }
              resolveInFlight(lastReport);
              return;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            state.lastError = message;
            consecutiveFailures += 1;
            if (this.closing || state.requestedGen <= targetGen || consecutiveFailures >= MAX_CONSECUTIVE_FOLLOWUP_FAILURES) {
              state.observedRepairKeys.clear();
              if (state.inFlight === inFlightPromise) {
                state.inFlight = null;
              }
              rejectInFlight(error);
              return;
            }
          }
        }

        state.observedRepairKeys.clear();
        if (state.inFlight === inFlightPromise) {
          state.inFlight = null;
        }
        rejectInFlight(new Error('ReconcileScheduler closed before reconcile completed'));
      } catch (unexpected) {
        state.observedRepairKeys.clear();
        if (state.inFlight === inFlightPromise) {
          state.inFlight = null;
        }
        rejectInFlight(unexpected);
      }
    })();

    return inFlightPromise;
  }

  /** 按外部事件探测变化（Git porcelain v2 + 受忽略 basis / 非 Git 目录与依据指纹），每作用域串行闭环防并发覆盖。 */
  async probeAndScheduleIfChanged(
    realRoot: string,
    repoKey: string,
    lineRef: string,
    trigger: ReconcileTrigger,
    runReconcile: ReconcileRunner,
    signal?: AbortSignal,
  ): Promise<{ triggered: boolean; report?: ReconcileReport }> {
    if (this.closing) return { triggered: false };
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
    }
    const state = this.getOrCreateScope(realRoot, repoKey, lineRef);
    if (state.probeInFlight) {
      // 同作用域已有探针在途时仅置待补探标志并复用同一 Promise，避免并发探针交错覆写基线。
      state.probePending = true;
      return awaitWithCallerSignal(state.probeInFlight, signal);
    }

    let resolveProbe!: (res: { triggered: boolean; report?: ReconcileReport }) => void;
    let rejectProbe!: (err: unknown) => void;
    const probePromise = new Promise<{ triggered: boolean; report?: ReconcileReport }>((res, rej) => {
      resolveProbe = res;
      rejectProbe = rej;
    });
    probePromise.catch(() => undefined);
    // 先于任何同步/异步探针逻辑发布 probeInFlight，确保同步抛错与早发 close() 均不会漏出或卡死该槽位。
    state.probeInFlight = probePromise;

    void (async () => {
      let anyTriggered = false;
      let lastReport: ReconcileReport | undefined;
      let consecutiveFailures = 0;

      try {
        do {
          state.probePending = false;
          if (this.closing) break;
          try {
            const probeStartEpoch = state.baselineEpoch;
            const registeredBasis = this.getRegisteredBasisFiles?.(repoKey, lineRef) ?? EMPTY_BASIS_SET;
            const probe = await this.probeFn(realRoot, this.lifecycle.signal);
            if (this.closing) break;

            if (probe.kind === 'git') {
              const currentRelevantDirty = new Set(
                probe.dirtyPaths.filter(p => isTrackedKnowledgePath(p) || registeredBasis.has(p)),
              );
              let uncoveredBasis = false;
              let ignoredPaths = new Set<string>();
              let ignoredBasisFingerprint: string | null = '';

              if (registeredBasis.size > 0) {
                const ignoredRes = await this.probeIgnoredPathsFn(
                  realRoot,
                  [...registeredBasis],
                  this.lifecycle.signal,
                );
                if (this.closing) break;
                if (ignoredRes.kind === 'unknown') {
                  uncoveredBasis = true;
                  ignoredBasisFingerprint = null;
                } else if (ignoredRes.kind === 'ok' && ignoredRes.ignored.size > 0) {
                  ignoredPaths = ignoredRes.ignored;
                  ignoredBasisFingerprint = await this.computeBasisFingerprint(
                    realRoot,
                    [...ignoredPaths],
                    this.lifecycle.signal,
                  );
                  if (this.closing) break;
                  if (ignoredBasisFingerprint === null) {
                    uncoveredBasis = true;
                  }
                }
              }

              let dirtyPathsFingerprint: string | null = '';
              if (currentRelevantDirty.size > 0) {
                dirtyPathsFingerprint = await this.computeBasisFingerprint(
                  realRoot,
                  [...currentRelevantDirty],
                  this.lifecycle.signal,
                );
                if (this.closing) break;
              }

              const prev = state.baseline;
              const hasPending = this.hasPending(repoKey, lineRef);
              const changed =
                hasPending
                || uncoveredBasis
                || probe.truncated
                || !prev
                || prev.kind !== 'git'
                || prev.oid !== probe.oid
                || prev.head !== probe.head
                || dirtyPathsFingerprint === null
                || prev.dirtyPathsFingerprint !== dirtyPathsFingerprint
                || !sameStringSet(prev.dirtyPaths, currentRelevantDirty)
                || prev.ignoredBasisFingerprint !== ignoredBasisFingerprint;

              if (!changed) {
                consecutiveFailures = 0;
                continue;
              }

              if (uncoveredBasis || probe.truncated) {
                state.baseline = null;
              }

              const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
                markDirtyBeforeRun: true,
                invalidateBaseline: false,
              });
              anyTriggered = true;
              lastReport = report;
              consecutiveFailures = 0;

              // 校验 runReconcile 实读的依据指纹与对账结束时磁盘依据指纹一致，防止受忽略或受跟踪 basis 发生 A->B->A 抖动后误发稳态基线。
              const obs = getReconciledProbeObservation(report);
              const ignoredMatched =
                ignoredPaths.size === 0
                || (
                  obs !== undefined
                  && fingerprintBasisTokens(obs.basisTokens, [...ignoredPaths]) === ignoredBasisFingerprint
                );

              let trackedBasisMatched = true;
              const basisPaths = [...registeredBasis];
              const canPublishCandidate =
                !this.closing
                && !probe.truncated
                && !uncoveredBasis
                && ignoredMatched
                && state.baselineEpoch === probeStartEpoch
                && !this.hasPending(repoKey, lineRef);

              if (canPublishCandidate && basisPaths.length > 0) {
                const postBasisFp = await this.computeBasisFingerprint(
                  realRoot,
                  basisPaths,
                  this.lifecycle.signal,
                );
                if (this.closing) break;
                const reconciledBasisFp = obs ? fingerprintBasisTokens(obs.basisTokens, basisPaths) : null;
                trackedBasisMatched =
                  obs !== undefined
                  && postBasisFp !== null
                  && reconciledBasisFp !== null
                  && postBasisFp === reconciledBasisFp;
              }

              if (
                canPublishCandidate
                && trackedBasisMatched
                && state.baselineEpoch === probeStartEpoch
                && !this.hasPending(repoKey, lineRef)
              ) {
                state.baseline = {
                  kind: 'git',
                  oid: probe.oid,
                  head: probe.head,
                  dirtyPaths: currentRelevantDirty,
                  dirtyPathsFingerprint,
                  ignoredBasisFingerprint,
                };
              } else {
                state.baseline = null;
              }
              continue;
            }

            if (probe.kind === 'not_git') {
              const fingerprint = await computeKnowledgeDirFingerprint(realRoot, this.lifecycle.signal);
              if (this.closing) break;
              const basisPaths = [...registeredBasis];
              const basisFingerprint =
                basisPaths.length > 0
                  ? await this.computeBasisFingerprint(realRoot, basisPaths, this.lifecycle.signal)
                  : '';
              if (this.closing) break;

              if (fingerprint === null || basisFingerprint === null) {
                state.baseline = null;
                const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
                  markDirtyBeforeRun: true,
                  invalidateBaseline: false,
                });
                anyTriggered = true;
                lastReport = report;
                consecutiveFailures = 0;
                continue;
              }

              const prev = state.baseline;
              if (
                prev
                && prev.kind === 'dir'
                && prev.fingerprint === fingerprint
                && prev.basisFingerprint === basisFingerprint
                && !this.hasPending(repoKey, lineRef)
              ) {
                consecutiveFailures = 0;
                continue;
              }

              const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
                markDirtyBeforeRun: true,
                invalidateBaseline: false,
              });
              anyTriggered = true;
              lastReport = report;
              consecutiveFailures = 0;

              const obs = getReconciledProbeObservation(report);
              const dirMatched =
                obs !== undefined
                  ? obs.knowledgeDirFingerprint !== null && obs.knowledgeDirFingerprint === fingerprint
                  : basisPaths.length === 0;
              const basisMatched =
                basisPaths.length === 0
                || (obs !== undefined && fingerprintBasisTokens(obs.basisTokens, basisPaths) === basisFingerprint);

              if (
                !this.closing
                && dirMatched
                && basisMatched
                && state.baselineEpoch === probeStartEpoch
                && !this.hasPending(repoKey, lineRef)
              ) {
                state.baseline = { kind: 'dir', fingerprint, basisFingerprint };
              } else {
                state.baseline = null;
              }
              continue;
            }

            // 探测失败/未知时清除旧基线并执行保底对账。
            state.baseline = null;
            const report = await this.runCoalesced(realRoot, repoKey, lineRef, trigger, runReconcile, {
              markDirtyBeforeRun: true,
              invalidateBaseline: false,
            });
            anyTriggered = true;
            lastReport = report;
            consecutiveFailures = 0;
          } catch (error) {
            consecutiveFailures += 1;
            if (this.closing || !state.probePending || consecutiveFailures >= MAX_CONSECUTIVE_FOLLOWUP_FAILURES) {
              if (state.probeInFlight === probePromise) {
                state.probeInFlight = null;
              }
              state.probePending = false;
              rejectProbe(error);
              return;
            }
          }
        } while (state.probePending && !this.closing);

        if (state.probeInFlight === probePromise) {
          state.probeInFlight = null;
        }
        state.probePending = false;
        resolveProbe(anyTriggered ? { triggered: true, report: lastReport } : { triggered: false });
      } catch (unexpected) {
        if (state.probeInFlight === probePromise) {
          state.probeInFlight = null;
        }
        state.probePending = false;
        rejectProbe(unexpected);
      }
    })();

    return awaitWithCallerSignal(probePromise, signal);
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

  /** 幂等停机：禁止新任务 -> 清定时器 -> 中止探针 -> 迭代等待所有在途扫描与探针全部落定。 */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.stopTimers();
    this.lifecycle.abort(new Error('ReconcileScheduler closed'));

    this.closePromise = (async () => {
      while (true) {
        const pendingPromises: Promise<unknown>[] = [];
        for (const s of this.scopes.values()) {
          if (s.inFlight) pendingPromises.push(s.inFlight);
          if (s.probeInFlight) pendingPromises.push(s.probeInFlight);
        }
        if (pendingPromises.length === 0) break;
        await Promise.allSettled(pendingPromises);
      }
    })();
    return this.closePromise;
  }
}
