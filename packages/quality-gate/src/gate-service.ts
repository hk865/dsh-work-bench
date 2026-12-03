import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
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
import type { CheckRunView, GraderOutcome } from './status-reducer.js';

export type GateVerdict = 'pass' | 'retry' | 'escalated';
export type GateCheckStatus = 'disabled' | 'not_applicable' | 'passed' | 'failed';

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

/** 独立盲审裁判输入：仅接收过滤掉 `.workbench/` 等内部记忆路径后的变更文件列表。 */
export interface ReviewerJudgeInput {
  readonly ticketId: string;
  readonly workspaceRoot: string;
  readonly changedPaths: readonly string[];
  readonly anchor: WorkspaceAnchor;
  readonly deterministicPassed: boolean;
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
  runDuplicateCheck?: boolean;
  maxRetries?: number;
  k3Facts?: RunActivityFactsLike;
}

export interface GateEvaluationResult {
  id: string;
  ticketId: string;
  attempt: number;
  verdict: GateVerdict;
  k3Effects: K3Effects;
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

  constructor(options: QualityGateServiceOptions = {}) {
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.resolveWorkbenchGraph = options.resolveWorkbenchGraph;
    this.invokeReviewer = options.invokeReviewer;
    this.probeFn = options.probeFn;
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

  /**
   * Independent Reviewer path filter: blocks `.workbench`, `.workbench/...`, `.git`, `.env*`, and denied prefixes.
   */
  isReviewerPathAllowed(relPath: string): boolean {
    if (typeof relPath !== 'string' || relPath.length === 0) return false;
    if (/[\\:\0]/.test(relPath) || relPath.startsWith('/')) return false;
    const normalized = posix.normalize(relPath.replace(/\/+$/, ''));
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false;
    const segments = normalized.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return false;

    if (withinKnowledgeDirectory(normalized)) return false;
    if (segments.includes('.workbench') || segments.includes('.git')) return false;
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

    let findingsCount = 0;
    const archFindings: Array<{ kind: string; moduleId: string | null; path: string | null; detail: string }> = [];
    let formalDiffCheck: GateCheckOutcome = { status: 'disabled', count: 0 };
    if (input.runFormalDiff) {
      signal?.throwIfAborted();
      const graph = this.resolveWorkbenchGraph?.();
      if (!graph) {
        // 已启用正式架构检查但图谱服务缺失时，严禁按 0 计数放行。
        formalDiffCheck = { status: 'failed', count: 0, reason: 'workbenchGraph service unavailable' };
      } else {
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
              status: 'failed',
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
          // 只有确认工作区可读、既无 .workbench 目录且 HEAD 也从未记录过 architecture.json 时，才判为 not_applicable。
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
          if (!rootAccessible || knowledgeDirPresent || hadArchInHead) {
            formalDiffCheck = {
              status: 'failed',
              count: 0,
              reason: !rootAccessible
                ? 'workspace root inaccessible during strict architecture check'
                : 'formal .workbench/architecture.json is missing while .workbench/ or HEAD baseline exists',
            };
          } else {
            formalDiffCheck = {
              status: 'not_applicable',
              count: 0,
              reason: 'workspace has not initialized .workbench/ formal architecture',
            };
          }
        } else {
          formalDiffCheck = {
            status: 'failed',
            count: 0,
            reason:
              diff.reason
              ?? (diff.issues.length > 0
                ? diff.issues.map(i => `${i.path}: ${i.reason}`).join('; ')
                : `architecture check finished with status "${diff.status}"`),
          };
        }
      }
    }

    let duplicateCount = 0;
    let duplicateCheck: GateCheckOutcome = { status: 'disabled', count: 0 };
    if (input.runDuplicateCheck) {
      signal?.throwIfAborted();
      const codeAnalysis = this.resolveCodeAnalysis?.();
      if (!codeAnalysis) {
        // 已启用重复检测但分析服务缺失时，严禁按 0 候选放行。
        duplicateCheck = { status: 'failed', count: 0, reason: 'codeAnalysis service unavailable' };
      } else {
        const diff = await codeAnalysis.analyzeWorkspaceDiff(
          input.workspaceRoot,
          { includeDuplicates: true, freshnessMode: 'strict' },
          signal,
        );
        if (diff.status === 'ready' && diff.duplicates !== null) {
          duplicateCount = diff.duplicates.candidates.length;
          duplicateCheck =
            duplicateCount === 0
              ? { status: 'passed', count: 0 }
              : {
                  status: 'failed',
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
            status: 'failed',
            count: 0,
            reason: diff.reason ?? 'duplicate candidate report unavailable under strict check',
          };
        }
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

    const persisted = this.store.atomic(() => {
      const prevRow = this.store.db
        .prepare('SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM workbench_gate_runs WHERE ticket_id = ?')
        .get(ticketId) as { max_attempt: number } | undefined;
      const attempt = (prevRow?.max_attempt ?? 0) + 1;
      const verdict: GateVerdict = passed ? 'pass' : attempt >= maxRetries ? 'escalated' : 'retry';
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

      const feedback = passed
        ? `Pre-PR quality gate passed (attempt ${attempt}).`
        : verdict === 'escalated'
          ? `[ESCALATED(${rescueTier}): attempt ${attempt}/${maxRetries} reached]\n${reasons.join('\n')}`
          : `[RETRY: attempt ${attempt}/${maxRetries}]\n${reasons.join('\n')}`;

      const evidence = {
        commands,
        ...(failedCommand !== undefined ? { failedCommand, exitCode, stderrTail } : {}),
        findingsCount,
        archFindings,
        duplicateCount,
        formalDiffCheck,
        duplicateCheck,
        k3Effects,
        anchor,
        outcomes,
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

      return { attempt, verdict, feedback, rescueTier };
    });

    return {
      id,
      ticketId,
      attempt: persisted.attempt,
      verdict: persisted.verdict,
      k3Effects,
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

  close(): void {
    this.closed = true;
    const closeFn = this.closeOwnedStore;
    this.closeOwnedStore = null;
    closeFn?.();
  }
}
