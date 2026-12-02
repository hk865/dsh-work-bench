import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
  WORKSPACE_DENIED_PREFIXES,
  type CodeAnalysisService,
} from '@dsh-workbench/code-analysis';
import {
  createStandaloneSqlStore,
  ensureWorkbenchSchema,
  gitHeadHasPath,
  withinKnowledgeDirectory,
  type WorkbenchGraphService,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';
import {
  effectsOf,
  type K3Effects,
  type RunActivityFactsLike,
} from './k3-effects.js';

export type GateVerdict = 'pass' | 'retry' | 'escalated';
export type GateCheckStatus = 'disabled' | 'not_applicable' | 'passed' | 'failed';

export interface GateCheckOutcome {
  status: GateCheckStatus;
  count: number;
  reason?: string;
}

export interface EvaluatePrePrGateInput {
  ticketId: string;
  workspaceRoot: string;
  prNumber?: number | null;
  reviewerSessionId?: string | null;
  commands?: readonly string[];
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
  resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  resolveWorkbenchGraph?: () => WorkbenchGraphService | undefined;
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

/**
 * M3 pre-PR deterministic quality gate service backed by `workbench_gate_runs`.
 */
export class QualityGateService {
  private readonly store: WorkbenchSqlStore;
  private readonly closeOwnedStore: (() => void) | null;
  private readonly resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  private readonly resolveWorkbenchGraph?: () => WorkbenchGraphService | undefined;

  constructor(options: QualityGateServiceOptions = {}) {
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.resolveWorkbenchGraph = options.resolveWorkbenchGraph;
    if (options.store) {
      this.store = options.store;
      this.closeOwnedStore = null;
      ensureWorkbenchSchema(this.store);
    } else {
      const standalone = createStandaloneSqlStore(':memory:');
      this.store = standalone;
      this.closeOwnedStore = () => standalone.close();
    }
  }

  getSqlStore(): WorkbenchSqlStore {
    return this.store;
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

    let failedCommand: string | undefined;
    let exitCode: number | undefined;
    let stderrTail: string | undefined;

    for (const cmd of input.commands ?? []) {
      signal?.throwIfAborted();
      const res = await runShellCheckCommand(cmd, input.workspaceRoot, signal);
      if (res.exitCode !== 0) {
        failedCommand = res.command;
        exitCode = res.exitCode;
        stderrTail = res.stderrTail;
        break;
      }
    }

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
    const k3Effects: K3Effects = input.k3Facts ? effectsOf(input.k3Facts) : 'none';
    const maxRetries = Math.max(1, input.maxRetries ?? 3);

    const passed =
      failedCommand === undefined
      && formalDiffCheck.status !== 'failed'
      && duplicateCheck.status !== 'failed'
      && k3Effects === 'none';

    const id = `gate_${randomUUID()}`;
    const createdAt = new Date().toISOString();

    const persisted = this.store.atomic(() => {
      const prevRow = this.store.db
        .prepare('SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM workbench_gate_runs WHERE ticket_id = ?')
        .get(ticketId) as { max_attempt: number } | undefined;
      const attempt = (prevRow?.max_attempt ?? 0) + 1;
      const verdict: GateVerdict = passed ? 'pass' : attempt >= maxRetries ? 'escalated' : 'retry';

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
      if (k3Effects !== 'none') {
        reasons.push(`K3 side-effect check reported "${k3Effects}" unresolved/unverified effects.`);
      }

      const feedback = passed
        ? `Pre-PR quality gate passed (attempt ${attempt}).`
        : verdict === 'escalated'
          ? `[ESCALATED: attempt ${attempt}/${maxRetries} reached]\n${reasons.join('\n')}`
          : `[RETRY: attempt ${attempt}/${maxRetries}]\n${reasons.join('\n')}`;

      const evidence = {
        commands: [...(input.commands ?? [])],
        ...(failedCommand !== undefined ? { failedCommand, exitCode, stderrTail } : {}),
        findingsCount,
        archFindings,
        duplicateCount,
        formalDiffCheck,
        duplicateCheck,
        k3Effects,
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
          input.reviewerSessionId ?? null,
          JSON.stringify(evidence),
          createdAt,
        );

      return { attempt, verdict, feedback };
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
    };
  }

  getLatestGateRun(ticketId: string): GateRunRecord | null {
    const row = this.store.db
      .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY attempt DESC LIMIT 1')
      .get(ticketId) as RawGateRunRow | undefined;
    return row ? hydrateGateRow(row) : null;
  }

  listGateRuns(ticketId: string): GateRunRecord[] {
    const rows = this.store.db
      .prepare('SELECT * FROM workbench_gate_runs WHERE ticket_id = ? ORDER BY attempt ASC')
      .all(ticketId) as unknown as RawGateRunRow[];
    return rows.map(hydrateGateRow);
  }

  close(): void {
    this.closeOwnedStore?.();
  }
}
