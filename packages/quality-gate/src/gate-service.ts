import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import {
  WORKSPACE_DENIED_PREFIXES,
  type CodeAnalysisService,
} from '@dsh-workbench/code-analysis';
import {
  captureWorkspaceAnchor,
  createStandaloneSqlStore,
  ensureWorkbenchSchema,
  gitHeadHasPath,
  parseStoredAnchor,
  reconcileCaptureWindowAnchor,
  withinKnowledgeDirectory,
  type KnowledgeProbeFn,
  type WorkbenchGraphService,
  type WorkbenchSqlStore,
  type WorkspaceAnchor,
} from '@dsh-workbench/workbench-graph';
import {
  effectsOf,
  type K3Effects,
  type RunActivityFactsLike,
} from './k3-effects.js';
import {
  canRelease,
  type CheckRunView,
  type GraderOutcome,
  type HumanApprovalRecord,
  type ReleaseDecision,
  type VerificationPolicy,
} from './status-reducer.js';
import {
  UnknownCallReviewStore,
  type UnknownCallReviewDecision,
  type UnknownCallReviewObservation,
  type UnknownCallReviewRecord,
  type UnknownCallReviewStatus,
} from './unknown-call-review.js';

export type GateVerdict = 'pass' | 'retry' | 'escalated';
export type GateCheckEnforcementMode = 'advisory' | 'blocking';
export type GateCheckStatus = 'disabled' | 'not_applicable' | 'passed' | 'advisory' | 'failed';

export interface GateCheckOutcome {
  status: GateCheckStatus;
  count: number;
  reason?: string;
}

/** 失败升级救援层级：达到阈值时由 Tier1 人工纠偏，再次失败后升级为 Tier2 交接/重置。 */
export type RescueTier = 'tier1_direction' | 'tier2_handoff';

/** 可插拔不变量检查上下文。 */
export interface InvariantCheckContext {
  readonly ticketId: string;
  readonly workspaceRoot: string;
  readonly changedPaths: readonly string[];
  readonly signal?: AbortSignal;
}

/** 单个可插拔不变量检查器的返回形态（可省略 key/tier，由服务层统一补齐为 invariants）。 */
export type InvariantCheckerResult =
  | GraderOutcome
  | {
      readonly status: GateCheckStatus;
      readonly count: number;
      readonly reason?: string;
      readonly metrics?: Readonly<Record<string, number | string | boolean>>;
    };

/** 可插拔不变量检查器接口（例如架构约束、领域契约或回归脚本）。 */
export interface InvariantChecker {
  readonly key: string;
  readonly description?: string;
  run(ctx: InvariantCheckContext): Promise<InvariantCheckerResult> | InvariantCheckerResult;
}

/** Reviewer input includes permitted changed paths and evidence from the structural checks. */
export interface ReviewerJudgeInput {
  readonly ticketId: string;
  readonly workspaceRoot: string;
  readonly changedPaths: readonly string[];
  readonly anchor: WorkspaceAnchor;
  readonly deterministicPassed: boolean;
  readonly advisoryEvidence?: {
    readonly formalDiffCheck?: GateCheckOutcome;
    readonly archFindings?: readonly { kind: string; moduleId: string | null; path: string | null; detail: string }[];
    readonly duplicateCheck?: GateCheckOutcome;
    readonly duplicateCandidates?: readonly unknown[];
  };
  readonly signal?: AbortSignal;
}

/** 独立盲审裁判结果。 */
export interface ReviewerJudgeResult {
  readonly verdict: 'pass' | 'fail';
  readonly reviewerSessionId?: string | null;
  readonly reason?: string;
  readonly findingsCount?: number;
}

/** 独立盲审裁判端口。 */
export type ReviewerJudgePort = (input: ReviewerJudgeInput) => Promise<ReviewerJudgeResult>;

export interface EvaluatePrePrGateInput {
  ticketId: string;
  workspaceRoot: string;
  prNumber?: number | null;
  reviewerSessionId?: string | null;
  commands?: readonly string[];
  changedPaths?: readonly string[];
  runFormalDiff?: boolean;
  formalDiffMode?: GateCheckEnforcementMode;
  runDuplicateCheck?: boolean;
  duplicateCheckMode?: GateCheckEnforcementMode;
  maxRetries?: number;
  reworkCap?: number;
  repoKey?: string;
  epicId?: string;
  nodeId?: string;
  k3Facts?: RunActivityFactsLike;
}

export interface GateEvaluationResult {
  id: string;
  ticketId: string;
  attempt: number;
  ordinal?: number;
  predecessorRunId?: string | null;
  verdict: GateVerdict;
  k3Effects: K3Effects;
  stopReason?: 'auto_rework_cap_reached' | null;
  unknownCallReview?: UnknownCallReviewRecord | null;
  failedCommand?: string;
  exitCode?: number;
  stderrTail?: string;
  feedback: string;
  findingsCount: number;
  duplicateCount: number;
  formalDiffCheck?: GateCheckOutcome;
  duplicateCheck?: GateCheckOutcome;
  anchor?: WorkspaceAnchor;
  outcomes?: readonly GraderOutcome[];
  rescueTier?: RescueTier;
  reviewerSessionId?: string | null;
}

export interface VerificationChainRound {
  runId: string;
  ticketId: string;
  attempt: number;
  ordinal: number;
  predecessorRunId: string | null;
  verdict: GateVerdict;
  k3Effects: K3Effects;
  stopReason: 'auto_rework_cap_reached' | null;
  escalated: boolean;
  createdAt: string;
  outcomes: GraderOutcome[];
  feedback?: string;
  review?: UnknownCallReviewRecord | null;
}

export interface GateRunRecord {
  id: string;
  ticketId: string;
  prNumber: number | null;
  attempt: number;
  verdict: GateVerdict;
  k3Effects: K3Effects;
  reviewerSessionId: string | null;
  evidence: Record<string, unknown>;
  createdAt: string;
}

export interface QualityGateServiceOptions {
  store?: WorkbenchSqlStore;
  /** 标记当前 store 是否为兜底独立库；允许后续挂载 workbenchGraph 时安全重绑共享库。 */
  ownsFallbackStore?: boolean;
  resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  resolveWorkbenchGraph?: () => WorkbenchGraphService | undefined;
  invokeReviewer?: ReviewerJudgePort;
  probeFn?: KnowledgeProbeFn;
  defaultFormalDiffMode?: GateCheckEnforcementMode;
  defaultDuplicateCheckMode?: GateCheckEnforcementMode;
  defaultReworkCap?: number;
}

interface RawGateRunRow {
  id: string;
  ticket_id: string;
  pr_number: number | null;
  attempt: number;
  verdict: GateVerdict;
  k3_effects: K3Effects;
  reviewer_session_id: string | null;
  evidence_json: string;
  created_at: string;
}

const MAX_STDERR_BYTES = 8192;
const COMMAND_TIMEOUT_MS = 120_000;
const PR_COMMAND_PATTERN = /\bgh\s+pr\s+create\b|\bgit\s+(?:-[^\s]+\s+)*push\b/i;

function truncateUtf8Tail(text: string, maxBytes = MAX_STDERR_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const slice = buf.subarray(buf.byteLength - maxBytes);
  let decoded = slice.toString('utf8');
  // Drop a potentially split leading UTF-8 codepoint replacement character.
  if (decoded.startsWith('\uFFFD')) {
    decoded = decoded.slice(1);
  }
  return decoded;
}

async function runShellCheckCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ command: string; exitCode: number; stderrTail: string }> {
  return new Promise(resolve => {
    execFile(
      '/bin/sh',
      ['-c', command],
      {
        cwd,
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        windowsHide: true,
      },
      (error, _stdout, stderr) => {
        const stderrText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!error) {
          resolve({
            command,
            exitCode: 0,
            stderrTail: truncateUtf8Tail(stderrText),
          });
          return;
        }
        const errWithCode = error as { code?: unknown; message?: string };
        const exitCode =
          typeof errWithCode.code === 'number' && Number.isSafeInteger(errWithCode.code)
            ? errWithCode.code
            : 1;
        const combined = stderrText.length > 0 ? stderrText : (errWithCode.message ?? 'command failed');
        resolve({
          command,
          exitCode,
          stderrTail: truncateUtf8Tail(combined),
        });
      },
    );
  });
}

function hydrateGateRow(row: RawGateRunRow): GateRunRecord {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    prNumber: row.pr_number,
    attempt: row.attempt,
    verdict: row.verdict,
    k3Effects: row.k3_effects,
    reviewerSessionId: row.reviewer_session_id,
    evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function parseStoredOutcomes(raw: unknown): GraderOutcome[] {
  if (!Array.isArray(raw)) return [];
  const parsed: GraderOutcome[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec['key'] !== 'string'
      || (rec['tier'] !== 'deterministic' && rec['tier'] !== 'invariants' && rec['tier'] !== 'model_judge')
      || (rec['status'] !== 'disabled'
        && rec['status'] !== 'not_applicable'
        && rec['status'] !== 'passed'
        && rec['status'] !== 'advisory'
        && rec['status'] !== 'failed')
      || typeof rec['count'] !== 'number'
    ) {
      continue;
    }
    parsed.push({
      key: rec['key'],
      tier: rec['tier'],
      status: rec['status'],
      count: rec['count'],
      ...(typeof rec['reason'] === 'string' ? { reason: rec['reason'] } : {}),
    });
  }
  return parsed;
}

/**
 * M3 pre-PR deterministic quality gate service backed by `workbench_gate_runs`.
 */
export class QualityGateService {
  private store: WorkbenchSqlStore;
  private ownsFallbackStore: boolean;
  private closed = false;
  private closeOwnedStore: (() => void) | null;
  private readonly resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  private readonly resolveWorkbenchGraph?: () => WorkbenchGraphService | undefined;
  private readonly invokeReviewer?: ReviewerJudgePort;
  private readonly probeFn?: KnowledgeProbeFn;
  private readonly invariantCheckers = new Map<string, InvariantChecker>();
  private readonly inFlightTickets = new Map<string, number>();
  private readonly unknownReviews = new UnknownCallReviewStore();
  private readonly defaultFormalDiffMode?: GateCheckEnforcementMode;
  private readonly defaultDuplicateCheckMode?: GateCheckEnforcementMode;
  private defaultReworkCap?: number;

  constructor(options: QualityGateServiceOptions = {}) {
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.resolveWorkbenchGraph = options.resolveWorkbenchGraph;
    this.invokeReviewer = options.invokeReviewer;
    this.probeFn = options.probeFn;
    this.defaultFormalDiffMode = options.defaultFormalDiffMode;
    this.defaultDuplicateCheckMode = options.defaultDuplicateCheckMode;
    if (typeof options.defaultReworkCap === 'number' && Number.isFinite(options.defaultReworkCap)) {
      this.defaultReworkCap = Math.max(0, Math.floor(options.defaultReworkCap));
    }
    if (options.store) {
      this.store = options.store;
      this.ownsFallbackStore = Boolean(options.ownsFallbackStore);
      this.closeOwnedStore = null;
      ensureWorkbenchSchema(this.store);
    } else {
      const standalone = createStandaloneSqlStore(':memory:');
      this.store = standalone;
      this.ownsFallbackStore = true;
      this.closeOwnedStore = () => standalone.close();
    }
  }

  getSqlStore(): WorkbenchSqlStore {
    return this.store;
  }

  /** 动态配置默认连续自动返工上限（供设置页 autoReworkLimit 联动真实门禁）。 */
  setDefaultReworkCap(cap: number | undefined): void {
    this.defaultReworkCap = typeof cap === 'number' && Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : undefined;
  }

  getDefaultReworkCap(): number | undefined {
    return this.defaultReworkCap;
  }

  /** 若当前仍处于未写入门禁记录的兜底独立库状态，则安全重绑至共享 SQLite 存储。 */
  rebindSqlStore(nextStore: WorkbenchSqlStore): boolean {
    if (this.closed || !this.ownsFallbackStore) {
      return false;
    }
    if (this.store === nextStore) {
      this.ownsFallbackStore = false;
      return true;
    }
    const row = this.store.db
      .prepare('SELECT COUNT(*) AS cnt FROM workbench_gate_runs')
      .get() as { cnt?: number } | undefined;
    if ((row?.cnt ?? 0) > 0) {
      return false;
    }
    ensureWorkbenchSchema(nextStore);
    const oldClose = this.closeOwnedStore;
    this.store = nextStore;
    this.ownsFallbackStore = false;
    this.closeOwnedStore = null;
    try {
      oldClose?.();
    } catch {
      // 忽略旧兜底库关闭异常。
    }
    return true;
  }

  /** 注册可插拔不变量检查器并返回注销函数；同一 key 重新注册会覆盖旧检查器。 */
  registerInvariantChecker(checker: InvariantChecker): () => void {
    const key = checker.key.trim();
    if (!key) {
      throw new Error('InvariantChecker.key must be a non-empty string');
    }
    const normalized: InvariantChecker = {
      key,
      ...(checker.description !== undefined ? { description: checker.description } : {}),
      run: checker.run.bind(checker),
    };
    this.invariantCheckers.set(key, normalized);
    return () => {
      if (this.invariantCheckers.get(key) === normalized) {
        this.invariantCheckers.delete(key);
      }
    };
  }

  /** 返回当前已注册的自定义不变量检查器列表。 */
  listInvariantCheckers(): InvariantChecker[] {
    return [...this.invariantCheckers.values()];
  }

  /** 查询指定 ticket 是否有正在执行中的门禁评估，供状态归约禁止回退到旧绿灯。 */
  hasInFlightEvaluation(ticketId: string): boolean {
    return (this.inFlightTickets.get(ticketId) ?? 0) > 0;
  }

  /**
   * Intercept ONLY `bash`/`pwsh` (`gh pr create` or `git push`) and `orchestrator_report` (`pr_number != null || state === 'ready'`).
   * Never blocks ordinary local tests, builds, or read-only commands.
   */
  isPrePrInterceptTarget(toolName: string, args: unknown): boolean {
    if (toolName === 'bash' || toolName === 'pwsh') {
      const command =
        typeof args === 'string'
          ? args
          : args && typeof args === 'object'
            ? typeof (args as { command?: unknown }).command === 'string'
              ? (args as { command: string }).command
              : typeof (args as { cmd?: unknown }).cmd === 'string'
                ? (args as { cmd: string }).cmd
                : ''
            : '';
      return PR_COMMAND_PATTERN.test(command);
    }

    if (toolName === 'orchestrator_report' && args && typeof args === 'object') {
      const record = args as { pr_number?: unknown; state?: unknown };
      return (record.pr_number !== undefined && record.pr_number !== null) || record.state === 'ready';
    }

    return false;
  }

  /** Check workspace-relative paths before exposing them to the Reviewer. */
  isReviewerPathAllowed(relPath: string, opts?: { allowKnowledgeDir?: boolean }): boolean {
    if (typeof relPath !== 'string' || relPath.trim().length === 0) return false;
    if (relPath.split('/').some(segment => segment === '.' || segment === '..')) return false;
    if (/[\\:\0]/.test(relPath) || relPath.startsWith('/')) return false;
    const normalized = posix.normalize(relPath.replace(/\/+$/, ''));
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false;
    const segments = normalized.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return false;

    if (segments.includes('.git')) return false;
    if (segments.some((segment, i) => segment === '.workbench' && segments[i + 1] === 'local')) return false;
    if (opts?.allowKnowledgeDir === false && (withinKnowledgeDirectory(normalized) || segments.includes('.workbench'))) return false;
    if (segments.some(seg => seg === '.env' || seg.startsWith('.env.'))) return false;

    for (const prefix of WORKSPACE_DENIED_PREFIXES) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return false;
    }
    return true;
  }

  async evaluatePrePrGate(
    input: EvaluatePrePrGateInput,
    signal?: AbortSignal,
  ): Promise<GateEvaluationResult> {
    signal?.throwIfAborted();
    const ticketId = input.ticketId.trim();
    if (!ticketId) throw new Error('ticketId must be a non-empty string');

    // 先标记该 ticket 正在评估中，确保并发期间 getLatestCheckRunView 绝不回退到旧的 pass 记录。
    this.inFlightTickets.set(ticketId, (this.inFlightTickets.get(ticketId) ?? 0) + 1);
    try {
      return await this.runEvaluatePrePrGate(ticketId, input, signal);
    } finally {
      const nextCount = (this.inFlightTickets.get(ticketId) ?? 1) - 1;
      if (nextCount <= 0) {
        this.inFlightTickets.delete(ticketId);
      } else {
        this.inFlightTickets.set(ticketId, nextCount);
      }
    }
  }

  private isReviewerDuplicateAllowed(candidate: unknown): boolean {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    const paths: unknown[] = [];
    for (const key of ['path', 'fileA', 'fileB']) {
      if (key in record) paths.push(record[key]);
    }
    if ('paths' in record) {
      if (!Array.isArray(record['paths'])) return false;
      paths.push(...record['paths']);
    }
    for (const key of ['first', 'second']) {
      if (!(key in record)) continue;
      const location = record[key];
      if (!location || typeof location !== 'object' || !('path' in location)) return false;
      paths.push(location.path);
    }
    return paths.length > 0 && paths.every(path => typeof path === 'string' && this.isReviewerPathAllowed(path));
  }

  private async runEvaluatePrePrGate(
    ticketId: string,
    input: EvaluatePrePrGateInput,
    signal?: AbortSignal,
  ): Promise<GateEvaluationResult> {
    const beforeAnchor = await captureWorkspaceAnchor(input.workspaceRoot, 'workspace', {
      probeFn: this.probeFn,
      signal,
    });

    const commands = [...(input.commands ?? [])];
    let failedCommand: string | undefined;
    let exitCode: number | undefined;
    let stderrTail: string | undefined;

    for (const cmd of commands) {
      signal?.throwIfAborted();
      const res = await runShellCheckCommand(cmd, input.workspaceRoot, signal);
      if (res.exitCode !== 0) {
        failedCommand = res.command;
        exitCode = res.exitCode;
        stderrTail = res.stderrTail;
        break;
      }
    }

    const commandOutcome: GraderOutcome =
      commands.length === 0
        ? {
            key: 'cmd:checks',
            tier: 'deterministic',
            status: 'not_applicable',
            count: 0,
            reason: 'no commands configured',
          }
        : failedCommand !== undefined
          ? {
              key: 'cmd:checks',
              tier: 'deterministic',
              status: 'failed',
              count: 1,
              reason: `Command failed (${exitCode ?? 1}): ${failedCommand}`,
            }
          : {
              key: 'cmd:checks',
              tier: 'deterministic',
              status: 'passed',
              count: commands.length,
            };

    const formalDiffMode: GateCheckEnforcementMode = input.formalDiffMode ?? this.defaultFormalDiffMode ?? 'advisory';
    const duplicateCheckMode: GateCheckEnforcementMode = input.duplicateCheckMode ?? this.defaultDuplicateCheckMode ?? 'advisory';
    const formalIssueStatus = formalDiffMode === 'blocking' ? 'failed' : 'advisory';
    const duplicateIssueStatus = duplicateCheckMode === 'blocking' ? 'failed' : 'advisory';
    let findingsCount = 0;
    const archFindings: Array<{ kind: string; moduleId: string | null; path: string | null; detail: string }> = [];
    let formalDiffCheck: GateCheckOutcome = { status: 'disabled', count: 0 };
    if (input.runFormalDiff) {
      signal?.throwIfAborted();
      try {
        const graph = this.resolveWorkbenchGraph?.();
        if (!graph?.compareArchitecture) throw new Error('workbenchGraph service unavailable');
        const diff = await graph.compareArchitecture(
          input.workspaceRoot,
          { persistSnapshot: false, freshnessMode: 'strict' },
          signal,
        );
        if (diff.status === 'ready') {
          const fatalConflicts = diff.catalogConflicts.filter(
            c => c.kind === 'duplicate_module_id' || c.kind === 'dangling_reference' || c.kind === 'cycle',
          );
          for (const finding of diff.findings) {
            if ((finding.kind === 'import_undeclared' || finding.kind === 'cycle') && finding.certainty === 'proven') {
              archFindings.push({
                kind: finding.kind,
                moduleId: finding.moduleId,
                path: finding.path,
                detail: finding.detail,
              });
            }
          }
          findingsCount = archFindings.length;
          if (fatalConflicts.length > 0 || findingsCount > 0) {
            formalDiffCheck = {
              status: formalIssueStatus,
              count: findingsCount + fatalConflicts.length,
              reason:
                fatalConflicts.length > 0
                  ? `Architecture catalog has ${fatalConflicts.length} fatal conflict(s)`
                  : `Architecture formal diff found ${findingsCount} proven violation(s)`,
            };
          } else {
            formalDiffCheck = { status: 'passed', count: 0 };
          }
        } else if (diff.status === 'missing') {
          // Distinguish an uninitialized workspace from a missing tracked baseline in the evidence.
          let rootAccessible = false;
          let knowledgeDirPresent = false;
          try {
            const rootStat = await lstat(input.workspaceRoot);
            rootAccessible = rootStat.isDirectory();
          } catch {
            rootAccessible = false;
          }
          if (rootAccessible) {
            try {
              await lstat(join(input.workspaceRoot, '.workbench'));
              knowledgeDirPresent = true;
            } catch (error) {
              const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
              knowledgeDirPresent = code !== 'ENOENT';
            }
          }
          const hadArchInHead = rootAccessible
            ? await gitHeadHasPath(input.workspaceRoot, '.workbench/architecture.json', signal)
            : false;
          formalDiffCheck = {
            status: !rootAccessible || knowledgeDirPresent || hadArchInHead ? formalIssueStatus : 'not_applicable',
            count: 0,
            reason: !rootAccessible
              ? 'workspace root inaccessible during strict architecture check'
              : knowledgeDirPresent || hadArchInHead
                ? 'formal .workbench/architecture.json is missing while .workbench/ or HEAD baseline exists'
                : 'workspace has not initialized .workbench/ formal architecture',
          };
        } else {
          formalDiffCheck = {
            status: formalIssueStatus,
            count: 0,
            reason:
              diff.reason
              ?? (diff.issues.length > 0
                ? diff.issues.map(i => `${i.path}: ${i.reason}`).join('; ')
                : `architecture check finished with status "${diff.status}"`),
          };
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        formalDiffCheck = {
          status: formalIssueStatus,
          count: archFindings.length,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }

    let duplicateCandidates: readonly unknown[] = [];
    let duplicateCount = 0;
    let duplicateCheck: GateCheckOutcome = { status: 'disabled', count: 0 };
    if (input.runDuplicateCheck) {
      signal?.throwIfAborted();
      try {
        const codeAnalysis = this.resolveCodeAnalysis?.();
        if (!codeAnalysis?.analyzeWorkspaceDiff) throw new Error('codeAnalysis service unavailable');
        const diff = await codeAnalysis.analyzeWorkspaceDiff(
          input.workspaceRoot,
          { includeDuplicates: true, freshnessMode: 'strict' },
          signal,
        );
        const candidates = diff.duplicates?.candidates;
        duplicateCandidates = (candidates ?? []).slice(0, 20);
        duplicateCount = candidates?.length ?? 0;
        if (diff.status === 'ready' && candidates != null) {
          duplicateCheck =
            duplicateCount === 0
              ? { status: 'passed', count: 0 }
              : {
                  status: duplicateIssueStatus,
                  count: duplicateCount,
                  reason: `Duplicate detector found ${duplicateCount} candidate(s).`,
                };
        } else if (diff.status === 'not_git') {
          duplicateCheck = {
            status: 'not_applicable',
            count: 0,
            reason: 'workspace is not a Git repository',
          };
        } else {
          duplicateCheck = {
            status: duplicateIssueStatus,
            count: duplicateCount,
            reason: diff.reason ?? 'duplicate candidate report unavailable under strict check',
          };
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        duplicateCheck = {
          status: duplicateIssueStatus,
          count: duplicateCount,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }

    signal?.throwIfAborted();
    // 执行所有已注册的自定义不变量检查器，抛出异常时 fail-closed 记为失败（取消信号除外）。
    const changedPaths = [...(input.changedPaths ?? [])];
    const invariantOutcomes: GraderOutcome[] = [];
    for (const checker of this.invariantCheckers.values()) {
      signal?.throwIfAborted();
      try {
        const res = await checker.run({
          ticketId,
          workspaceRoot: input.workspaceRoot,
          changedPaths,
          signal,
        });
        invariantOutcomes.push({
          key: checker.key,
          tier: 'invariants',
          status: res.status,
          count: res.count,
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
          ...(res.metrics !== undefined ? { metrics: res.metrics } : {}),
        });
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        invariantOutcomes.push({
          key: checker.key,
          tier: 'invariants',
          status: 'failed',
          count: 1,
          reason: `Invariant checker threw: ${msg}`,
        });
      }
    }

    const afterAnchor = await captureWorkspaceAnchor(input.workspaceRoot, 'workspace', {
      probeFn: this.probeFn,
      signal,
    });
    const anchor = reconcileCaptureWindowAnchor(beforeAnchor, afterAnchor);

    const k3Effects: K3Effects = input.k3Facts ? effectsOf(input.k3Facts) : 'none';
    const maxRetries = Math.max(1, input.maxRetries ?? 3);
    const rawReworkCap = input.reworkCap ?? this.defaultReworkCap ?? maxRetries;
    const reworkCap = Math.max(0, Math.floor(rawReworkCap));

    const deterministicPassed =
      failedCommand === undefined
      && formalDiffCheck.status !== 'failed'
      && duplicateCheck.status !== 'failed'
      && invariantOutcomes.every(outcome => outcome.status !== 'failed');

    // 独立盲审端口仅可见通过路径隔离的变更文件，且其通过 verdict 绝不可覆盖确定性检查失败。
    let reviewerSessionId = input.reviewerSessionId ?? null;
    let judgeOutcome: GraderOutcome = {
      key: 'judge:reviewer',
      tier: 'model_judge',
      status: 'disabled',
      count: 0,
    };
    if (this.invokeReviewer) {
      signal?.throwIfAborted();
      const safeReviewerPaths = changedPaths.filter(path => this.isReviewerPathAllowed(path));
      try {
        const judgeRes = await this.invokeReviewer({
          ticketId,
          workspaceRoot: input.workspaceRoot,
          changedPaths: safeReviewerPaths,
          anchor,
          deterministicPassed,
          advisoryEvidence: structuredClone({
            formalDiffCheck,
            archFindings: archFindings.filter(f => f.path === null || this.isReviewerPathAllowed(f.path)),
            duplicateCheck,
            duplicateCandidates: duplicateCandidates.filter(candidate => this.isReviewerDuplicateAllowed(candidate)),
          }),
          signal,
        });
        if (typeof judgeRes.reviewerSessionId === 'string' && judgeRes.reviewerSessionId.trim().length > 0) {
          reviewerSessionId = judgeRes.reviewerSessionId.trim();
        }
        const findings = judgeRes.findingsCount ?? (judgeRes.verdict === 'pass' ? 0 : 1);
        judgeOutcome = {
          key: 'judge:reviewer',
          tier: 'model_judge',
          status: judgeRes.verdict === 'pass' ? 'passed' : 'failed',
          count: findings,
          ...(judgeRes.reason !== undefined ? { reason: judgeRes.reason } : {}),
        };
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        judgeOutcome = {
          key: 'judge:reviewer',
          tier: 'model_judge',
          status: 'failed',
          count: 1,
          reason: `Reviewer judge failed: ${msg}`,
        };
      }
    }

    const outcomes: GraderOutcome[] = [
      commandOutcome,
      {
        key: 'arch:formal_diff',
        tier: 'deterministic',
        status: formalDiffCheck.status,
        count: formalDiffCheck.count,
        ...(formalDiffCheck.reason !== undefined ? { reason: formalDiffCheck.reason } : {}),
      },
      {
        key: 'code:duplicates',
        tier: 'deterministic',
        status: duplicateCheck.status,
        count: duplicateCheck.count,
        ...(duplicateCheck.reason !== undefined ? { reason: duplicateCheck.reason } : {}),
      },
      ...invariantOutcomes,
      judgeOutcome,
    ];

    const passed =
      deterministicPassed
      && judgeOutcome.status !== 'failed'
      && k3Effects === 'none';

    const id = `gate_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const canonicalWorkspace = resolve(input.workspaceRoot);

    // 预先构建初始未知副作用复核记录，使其与 gate run 在同一 SQLite 事务内原子落库，绝不依赖事后磁盘文件写入。
    let initialUnknownReview: UnknownCallReviewRecord | null = null;
    if (k3Effects === 'unknown') {
      const obs: UnknownCallReviewObservation[] = [];
      if (input.k3Facts?.window?.unresolvedCalls) {
        obs.push({
          kind: 'unresolved_calls',
          summary: `${input.k3Facts.window.unresolvedCalls} unresolved tool call(s) reported during turn`,
        });
      }
      if (input.k3Facts?.window?.turnTerminal === false) {
        obs.push({
          kind: 'non_terminal_turn',
          summary: 'Turn ended without clean terminal confirmation',
        });
      }
      for (const p of input.k3Facts?.changedFiles?.possible ?? []) {
        obs.push({
          kind: 'possible_file_effect',
          target: p,
          summary: `Unverified side-effect candidate on path "${p}"`,
        });
      }
      if (obs.length === 0) {
        obs.push({
          kind: 'unknown_side_effect',
          summary: 'K3 activity tracker reported unknown side-effect state requiring human review',
        });
      }
      initialUnknownReview = {
        runId: id,
        ticketId,
        ...(input.repoKey ? { repoKey: input.repoKey } : {}),
        ...(input.epicId ? { epicId: input.epicId } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        workspaceRoot: canonicalWorkspace,
        status: 'open',
        reason: `Pre-PR gate ${id} detected unknown side effects`,
        observations: obs,
        createdAt,
        updatedAt: createdAt,
        resolvedAt: null,
      };
    }

    const persisted = this.store.atomic(() => {
      const priorRows = this.store.db
        .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY attempt ASC')
        .all(ticketId) as unknown as RawGateRunRow[];
      const prevRow = priorRows.length > 0 ? priorRows[priorRows.length - 1]! : undefined;
      const attempt = (prevRow?.attempt ?? 0) + 1;

      // M5-B: 统计同一 (repoKey, epicId, nodeId) 或同 ticket 的验证链轮次与前驱 runId（走 workbench_gate_epic_node 部分表达式索引，避免全表 JSON.parse）。
      let chainRows = priorRows;
      if (input.epicId && input.nodeId) {
        const indexedNodeRows = this.store.db
          .prepare(
            `SELECT * FROM workbench_gate_runs
             WHERE json_valid(evidence_json) = 1
               AND json_extract(evidence_json, '$.epicId') = ?
               AND json_extract(evidence_json, '$.nodeId') = ?
             ORDER BY created_at ASC, attempt ASC`,
          )
          .all(input.epicId, input.nodeId) as unknown as RawGateRunRow[];
        const merged = new Map<string, RawGateRunRow>();
        for (const r of priorRows) merged.set(r.id, r);
        for (const r of indexedNodeRows) {
          if (merged.has(r.id)) continue;
          if (input.repoKey) {
            try {
              const ev = JSON.parse(r.evidence_json) as { repoKey?: string };
              if (ev.repoKey !== input.repoKey) continue;
            } catch {
              continue;
            }
          }
          merged.set(r.id, r);
        }
        chainRows = [...merged.values()].sort((a, b) =>
          a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.attempt - b.attempt,
        );
      }
      const predecessorRunId = chainRows.length > 0 ? chainRows[chainRows.length - 1]!.id : null;
      const ordinal = chainRows.length + 1;

      // 连续返工次数：从最近一次 pass 之后连续失败次数起算（含本次失败），不把历史已通过轮次混入当前返工封顶。
      let consecutiveFailures = passed ? 0 : 1;
      if (!passed) {
        for (let i = chainRows.length - 1; i >= 0; i -= 1) {
          if (chainRows[i]!.verdict === 'pass') break;
          consecutiveFailures += 1;
        }
      }

      const hitReworkCap = !passed && (consecutiveFailures >= reworkCap || attempt >= maxRetries);
      const stopReason: 'auto_rework_cap_reached' | null =
        !passed && consecutiveFailures >= reworkCap ? 'auto_rework_cap_reached' : null;
      const verdict: GateVerdict = passed ? 'pass' : hitReworkCap ? 'escalated' : 'retry';
      // 达到重试阈值当次（attempt <= maxRetries）触发 Tier1 方向纠偏；超阈值后（attempt > maxRetries）升级 Tier2 交接/重置。
      const rescueTier: RescueTier | undefined =
        verdict === 'escalated'
          ? attempt <= maxRetries
            ? 'tier1_direction'
            : 'tier2_handoff'
          : undefined;

      const reasons: string[] = [];
      if (failedCommand !== undefined) {
        reasons.push(
          `Command failed (${exitCode ?? 1}): ${failedCommand}${stderrTail ? `\n${stderrTail}` : ''}`,
        );
      }
      if (formalDiffCheck.status === 'failed') {
        if (findingsCount > 0) {
          reasons.push(
            `Architecture formal diff found ${findingsCount} violation(s): ${archFindings.map(f => `${f.kind}:${f.detail}`).join('; ')}`,
          );
        } else if (formalDiffCheck.reason) {
          reasons.push(`Architecture formal diff failed: ${formalDiffCheck.reason}`);
        }
      }
      if (duplicateCheck.status === 'failed') {
        reasons.push(duplicateCheck.reason ?? `Duplicate detector found ${duplicateCount} candidate(s).`);
      }
      for (const inv of invariantOutcomes) {
        if (inv.status === 'failed') {
          reasons.push(inv.reason ?? `Invariant check "${inv.key}" failed (count=${inv.count}).`);
        }
      }
      if (judgeOutcome.status === 'failed') {
        reasons.push(judgeOutcome.reason ?? `Independent Reviewer rejected change (findings=${judgeOutcome.count}).`);
      }
      if (k3Effects !== 'none') {
        reasons.push(`K3 side-effect check reported "${k3Effects}" unresolved/unverified effects.`);
      }
      if (stopReason === 'auto_rework_cap_reached') {
        reasons.push(`Auto-rework cap reached (${consecutiveFailures}/${reworkCap}); escalated for human decision.`);
      }

      const verdictFeedback = passed
        ? `Pre-PR quality gate passed (attempt ${attempt}).`
        : verdict === 'escalated'
          ? `[ESCALATED(${rescueTier}): attempt ${attempt}/${maxRetries}${stopReason ? ` stopReason=${stopReason}` : ''}]\n${reasons.join('\n')}`
          : `[RETRY: attempt ${attempt}/${maxRetries}]\n${reasons.join('\n')}`;

      const feedbackLines = [verdictFeedback];
      for (const [label, check] of [['Architecture formal diff', formalDiffCheck], ['Duplicate check', duplicateCheck]] as const) {
        if (check.status === 'advisory') {
          const summary = check.reason?.replace(/\s+/g, ' ').trim().slice(0, 240);
          feedbackLines.push(`[ADVISORY] ${label}: ${summary || `${check.count} finding(s)`}`);
        }
      }
      const feedback = feedbackLines.join('\n');

      const evidence = {
        commands,
        formalDiffMode,
        duplicateCheckMode,
        duplicateCandidates,
        ...(failedCommand !== undefined ? { failedCommand, exitCode, stderrTail } : {}),
        findingsCount,
        archFindings,
        duplicateCount,
        formalDiffCheck,
        duplicateCheck,
        k3Effects,
        anchor,
        outcomes,
        ordinal,
        consecutiveFailures,
        predecessorRunId,
        stopReason,
        workspaceRoot: canonicalWorkspace,
        ...(input.repoKey ? { repoKey: input.repoKey } : {}),
        ...(input.epicId ? { epicId: input.epicId } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(initialUnknownReview ? { unknownCallReview: initialUnknownReview } : {}),
        ...(rescueTier !== undefined ? { rescueTier } : {}),
        feedback,
      };

      this.store.db
        .prepare(
          `INSERT INTO workbench_gate_runs (id, ticket_id, pr_number, attempt, verdict, k3_effects, reviewer_session_id, evidence_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          ticketId,
          input.prNumber ?? null,
          attempt,
          verdict,
          k3Effects,
          reviewerSessionId,
          JSON.stringify(evidence),
          createdAt,
        );

      return { attempt, ordinal, predecessorRunId, stopReason, verdict, feedback, rescueTier };
    });

    if (initialUnknownReview) {
      this.unknownReviews.syncRecord(initialUnknownReview);
    }
    const unknownCallReview = initialUnknownReview;

    return {
      id,
      ticketId,
      attempt: persisted.attempt,
      ordinal: persisted.ordinal,
      predecessorRunId: persisted.predecessorRunId,
      verdict: persisted.verdict,
      k3Effects,
      stopReason: persisted.stopReason,
      ...(unknownCallReview ? { unknownCallReview } : {}),
      ...(failedCommand !== undefined ? { failedCommand, exitCode, stderrTail } : {}),
      feedback: persisted.feedback,
      findingsCount,
      duplicateCount,
      formalDiffCheck,
      duplicateCheck,
      anchor,
      outcomes,
      ...(persisted.rescueTier !== undefined ? { rescueTier: persisted.rescueTier } : {}),
      reviewerSessionId,
    };
  }

  getLatestGateRun(ticketId: string): GateRunRecord | null {
    const row = this.store.db
      .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY attempt DESC LIMIT 1')
      .get(ticketId) as RawGateRunRow | undefined;
    return row ? hydrateGateRow(row) : null;
  }

  /**
   * 构造供 `reduceVerification` 使用的 CheckRunView。
   * 当该 ticket 存在在途门禁评估时，强制返回 `inFlight: true` 且禁止回退到历史 pass 记录。
   */
  getLatestCheckRunView(ticketId: string): CheckRunView | null {
    if (this.hasInFlightEvaluation(ticketId)) {
      const latest = this.getLatestGateRun(ticketId);
      return {
        runId: null,
        ticketId,
        attempt: (latest?.attempt ?? 0) + 1,
        inFlight: true,
        verdict: null,
        k3Effects: 'unknown',
        anchor: null,
        outcomes: [],
        createdAt: null,
      };
    }

    const latest = this.getLatestGateRun(ticketId);
    if (!latest) return null;

    return {
      runId: latest.id,
      ticketId: latest.ticketId,
      attempt: latest.attempt,
      inFlight: false,
      verdict: latest.verdict,
      k3Effects: latest.k3Effects,
      anchor: parseStoredAnchor(latest.evidence['anchor']),
      outcomes: parseStoredOutcomes(latest.evidence['outcomes']),
      createdAt: latest.createdAt,
    };
  }

  listGateRuns(ticketId: string): GateRunRecord[] {
    const rows = this.store.db
      .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY attempt ASC')
      .all(ticketId) as unknown as RawGateRunRow[];
    return rows.map(hydrateGateRow);
  }

  /** 按 ticketId 或 `(repoKey, epicId, nodeId)` 检索有序验证链。 */
  listVerificationChain(filter: {
    ticketId?: string;
    repoKey?: string;
    epicId?: string;
    nodeId?: string;
    workspaceRoot?: string;
  }): { rounds: VerificationChainRound[] } {
    let records: GateRunRecord[];
    if (filter.epicId && filter.nodeId) {
      const merged = new Map<string, RawGateRunRow>();
      if (filter.ticketId) {
        const ticketRows = this.store.db
          .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY created_at ASC, attempt ASC')
          .all(filter.ticketId) as unknown as RawGateRunRow[];
        for (const r of ticketRows) merged.set(r.id, r);
      }
      const indexedRows = this.store.db
        .prepare(
          `SELECT * FROM workbench_gate_runs
           WHERE json_valid(evidence_json) = 1
             AND json_extract(evidence_json, '$.epicId') = ?
             AND json_extract(evidence_json, '$.nodeId') = ?
           ORDER BY created_at ASC, attempt ASC`,
        )
        .all(filter.epicId, filter.nodeId) as unknown as RawGateRunRow[];
      for (const r of indexedRows) {
        if (!merged.has(r.id)) merged.set(r.id, r);
      }
      records = [...merged.values()]
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.attempt - b.attempt))
        .map(hydrateGateRow)
        .filter(rec => {
          if (filter.ticketId && rec.ticketId === filter.ticketId) return true;
          const evRepo = typeof rec.evidence['repoKey'] === 'string' ? rec.evidence['repoKey'] : undefined;
          return !filter.repoKey || evRepo === filter.repoKey;
        });
    } else if (filter.ticketId) {
      records = this.listGateRuns(filter.ticketId);
    } else {
      records = [];
    }

    const rounds: VerificationChainRound[] = records.map((rec, idx) => {
      const ordinal = typeof rec.evidence['ordinal'] === 'number' ? rec.evidence['ordinal'] : idx + 1;
      const predecessorRunId =
        typeof rec.evidence['predecessorRunId'] === 'string'
          ? rec.evidence['predecessorRunId']
          : idx > 0
            ? records[idx - 1]!.id
            : null;
      const stopReason =
        rec.evidence['stopReason'] === 'auto_rework_cap_reached' ? 'auto_rework_cap_reached' : null;
      const feedback = typeof rec.evidence['feedback'] === 'string' ? rec.evidence['feedback'] : undefined;
      const ws =
        filter.workspaceRoot
        ?? (typeof rec.evidence['workspaceRoot'] === 'string' ? rec.evidence['workspaceRoot'] : undefined);
      const review = this.getUnknownCallReview(rec.id, ws);
      return {
        runId: rec.id,
        ticketId: rec.ticketId,
        attempt: rec.attempt,
        ordinal,
        predecessorRunId,
        verdict: rec.verdict,
        k3Effects: rec.k3Effects,
        stopReason,
        escalated: rec.verdict === 'escalated',
        createdAt: rec.createdAt,
        outcomes: parseStoredOutcomes(rec.evidence['outcomes']),
        ...(feedback !== undefined ? { feedback } : {}),
        review,
      };
    });

    return { rounds };
  }

  private extractAuthoritativeReviewFromRow(row: RawGateRunRow): UnknownCallReviewRecord | null {
    try {
      const evidence = JSON.parse(row.evidence_json) as Record<string, unknown>;
      const raw = evidence['unknownCallReview'] as Partial<UnknownCallReviewRecord> | undefined;
      if (raw && typeof raw.runId === 'string' && typeof raw.ticketId === 'string') {
        return {
          ...raw,
          runId: row.id,
          ticketId: row.ticket_id,
          ...(typeof evidence['workspaceRoot'] === 'string' ? { workspaceRoot: resolve(evidence['workspaceRoot']) } : {}),
          status: raw.status === 'held' || raw.status === 'resolved' ? raw.status : 'open',
          observations: Array.isArray(raw.observations) ? raw.observations : [],
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : row.created_at,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : row.created_at,
        };
      }
      if (row.k3_effects === 'unknown') {
        return {
          runId: row.id,
          ticketId: row.ticket_id,
          ...(typeof evidence['repoKey'] === 'string' ? { repoKey: evidence['repoKey'] } : {}),
          ...(typeof evidence['epicId'] === 'string' ? { epicId: evidence['epicId'] } : {}),
          ...(typeof evidence['nodeId'] === 'string' ? { nodeId: evidence['nodeId'] } : {}),
          ...(typeof evidence['workspaceRoot'] === 'string' ? { workspaceRoot: resolve(evidence['workspaceRoot']) } : {}),
          status: 'open',
          observations: [{ kind: 'unknown_side_effect', summary: 'K3 activity tracker reported unknown side-effect state' }],
          createdAt: row.created_at,
          updatedAt: row.created_at,
          resolvedAt: null,
        };
      }
    } catch {
      // 忽略损坏行。
    }
    return null;
  }

  private mutateAuthoritativeReview(
    runId: string,
    workspaceRoot: string | undefined,
    updater: (existing: UnknownCallReviewRecord) => UnknownCallReviewRecord,
  ): UnknownCallReviewRecord | null {
    const canonicalFilterRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
    const updated = this.store.atomic(() => {
      const row = this.store.db
        .prepare('SELECT * FROM workbench_gate_runs WHERE id = ?')
        .get(runId) as RawGateRunRow | undefined;
      if (!row) return null;
      const evidence = JSON.parse(row.evidence_json) as Record<string, unknown>;
      const rowRoot = typeof evidence['workspaceRoot'] === 'string' ? resolve(evidence['workspaceRoot']) : undefined;
      if (canonicalFilterRoot && rowRoot && canonicalFilterRoot !== rowRoot) {
        return null;
      }
      const existing = this.extractAuthoritativeReviewFromRow(row) ?? this.unknownReviews.get(runId, rowRoot ?? canonicalFilterRoot);
      if (!existing) return null;
      const next = updater(existing);
      evidence['unknownCallReview'] = next;
      this.store.db
        .prepare('UPDATE workbench_gate_runs SET evidence_json = ? WHERE id = ?')
        .run(JSON.stringify(evidence), runId);
      return next;
    });
    if (updated) {
      this.unknownReviews.syncRecord(updated);
      return updated;
    }
    return null;
  }

  getUnknownCallReview(runId: string, workspaceRoot?: string): UnknownCallReviewRecord | null {
    const canonicalRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
    const row = this.store.db
      .prepare('SELECT * FROM workbench_gate_runs WHERE id = ?')
      .get(runId) as RawGateRunRow | undefined;
    if (row) {
      const fromRow = this.extractAuthoritativeReviewFromRow(row);
      if (fromRow) {
        if (canonicalRoot && fromRow.workspaceRoot && resolve(fromRow.workspaceRoot) !== canonicalRoot) {
          return null;
        }
        return fromRow;
      }
    }
    return this.unknownReviews.get(runId, canonicalRoot);
  }

  listUnknownCallReviews(filter: {
    status?: UnknownCallReviewStatus;
    ticketId?: string;
    epicId?: string;
    nodeId?: string;
    workspaceRoot?: string;
  } = {}): UnknownCallReviewRecord[] {
    const canonicalRoot = filter.workspaceRoot ? resolve(filter.workspaceRoot) : undefined;
    const byRunId = new Map<string, UnknownCallReviewRecord>();

    // 1. 优先从 SQLite `workbench_gate_runs.evidence_json` 加载权威状态（按 ticketId 或 (epicId, nodeId) 走索引）。
    const rows = (
      filter.ticketId
        ? this.store.db.prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY created_at ASC, attempt ASC').all(filter.ticketId)
        : filter.epicId && filter.nodeId
          ? this.store.db
              .prepare(
                `SELECT * FROM workbench_gate_runs
                 WHERE json_valid(evidence_json) = 1
                   AND json_extract(evidence_json, '$.epicId') = ?
                   AND json_extract(evidence_json, '$.nodeId') = ?
                 ORDER BY created_at ASC, attempt ASC`,
              )
              .all(filter.epicId, filter.nodeId)
          : this.store.db.prepare('SELECT * FROM workbench_gate_runs ORDER BY created_at ASC, attempt ASC').all()
    ) as unknown as RawGateRunRow[];
    for (const row of rows) {
      const rec = this.extractAuthoritativeReviewFromRow(row);
      if (!rec) continue;
      if (canonicalRoot && (!rec.workspaceRoot || resolve(rec.workspaceRoot) !== canonicalRoot)) continue;
      byRunId.set(rec.runId, rec);
    }

    // 2. 补充兼容仅写入磁盘派生视图（或无 DB 行单测）且属于目标工作区的记录。
    for (const diskRec of this.unknownReviews.list({
      ...(filter.ticketId ? { ticketId: filter.ticketId } : {}),
      ...(canonicalRoot ? { workspaceRoot: canonicalRoot } : {}),
    })) {
      if (!byRunId.has(diskRec.runId)) {
        byRunId.set(diskRec.runId, diskRec);
      }
    }

    return [...byRunId.values()]
      .filter(rec => {
        if (canonicalRoot && (!rec.workspaceRoot || resolve(rec.workspaceRoot) !== canonicalRoot)) return false;
        if (filter.status && rec.status !== filter.status) return false;
        if (filter.ticketId && rec.ticketId !== filter.ticketId) return false;
        if (filter.epicId && rec.epicId !== filter.epicId) return false;
        if (filter.nodeId && rec.nodeId !== filter.nodeId) return false;
        return true;
      })
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  holdUnknownCallReview(
    runId: string,
    opts: { reason?: string; resolvedBy?: string; workspaceRoot?: string } = {},
  ): UnknownCallReviewRecord | null {
    const dbUpdated = this.mutateAuthoritativeReview(runId, opts.workspaceRoot, existing => {
      const now = new Date().toISOString();
      return {
        ...existing,
        status: 'held',
        decision: 'hold',
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        ...(opts.resolvedBy !== undefined ? { resolvedBy: opts.resolvedBy } : {}),
        updatedAt: now,
        resolvedAt: null,
      };
    });
    if (dbUpdated) return dbUpdated;
    return this.unknownReviews.hold(runId, opts);
  }

  releaseHoldUnknownCallReview(
    runId: string,
    opts: { reason?: string; workspaceRoot?: string } = {},
  ): UnknownCallReviewRecord | null {
    const dbUpdated = this.mutateAuthoritativeReview(runId, opts.workspaceRoot, existing => {
      const now = new Date().toISOString();
      const next: UnknownCallReviewRecord = {
        ...existing,
        status: existing.status === 'held' ? 'open' : existing.status,
        ...(existing.status === 'held' ? { decision: undefined } : {}),
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        updatedAt: now,
      };
      if (next.decision === undefined) {
        delete next.decision;
      }
      return next;
    });
    if (dbUpdated) return dbUpdated;
    return this.unknownReviews.releaseHold(runId, opts);
  }

  resolveUnknownCallReview(
    runId: string,
    opts: { decision: 'approve' | 'rework'; reason?: string; resolvedBy?: string; workspaceRoot?: string },
  ): UnknownCallReviewRecord | null {
    const dbUpdated = this.mutateAuthoritativeReview(runId, opts.workspaceRoot, existing => {
      const now = new Date().toISOString();
      return {
        ...existing,
        status: 'resolved',
        decision: opts.decision,
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        ...(opts.resolvedBy !== undefined ? { resolvedBy: opts.resolvedBy } : {}),
        updatedAt: now,
        resolvedAt: now,
      };
    });
    if (dbUpdated) return dbUpdated;
    return this.unknownReviews.resolve(runId, opts);
  }

  /**
   * 综合验证结果 + 工作区锚点 + 持久化未知副作用复核 + 自动返工封顶状态判定是否可放行。
   */
  evaluateReleaseGate(input: {
    ticketId: string;
    currentAnchor?: WorkspaceAnchor | null;
    policy: VerificationPolicy;
    humanApproval?: HumanApprovalRecord | null;
    workspaceRoot?: string;
  }): ReleaseDecision {
    const latestRunView = this.getLatestCheckRunView(input.ticketId);
    const latestRecord = this.getLatestGateRun(input.ticketId);
    const stopReason =
      latestRecord?.evidence['stopReason'] === 'auto_rework_cap_reached' ? 'auto_rework_cap_reached' : null;
    const ws =
      input.workspaceRoot
      ?? (typeof latestRecord?.evidence['workspaceRoot'] === 'string' ? latestRecord.evidence['workspaceRoot'] : undefined);
    const ticketReviews = this.listUnknownCallReviews({
      ticketId: input.ticketId,
      ...(ws ? { workspaceRoot: ws } : {}),
    });
    const hasOpenUnknownCallReview = ticketReviews.some(r => r.status === 'open' || r.status === 'held');
    const latestReview = ticketReviews.length > 0 ? ticketReviews[ticketReviews.length - 1] : null;

    // 显式传入 currentAnchor=null 时禁止回退旧门禁锚点，必须按 anchor_unknown 阻断放行。
    const effectiveCurrentAnchor =
      input.currentAnchor !== undefined ? input.currentAnchor : latestRunView?.anchor;

    const decision = canRelease(latestRunView, effectiveCurrentAnchor, input.policy, input.humanApproval, {
      hasOpenUnknownCallReview,
      stopReason,
    });

    if (
      latestRecord
      && latestRecord.verdict !== 'pass'
      && latestReview?.status === 'resolved'
      && latestReview.decision === 'rework'
      && !decision.blockers.includes('unknown_call_review_rework_requested')
    ) {
      return {
        allowed: false,
        via: 'blocked',
        summary: decision.summary,
        blockers: [...decision.blockers, 'unknown_call_review_rework_requested'],
      };
    }

    return decision;
  }

  close(): void {
    this.closed = true;
    const closeFn = this.closeOwnedStore;
    this.closeOwnedStore = null;
    closeFn?.();
  }
}
