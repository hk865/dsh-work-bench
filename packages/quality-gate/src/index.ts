import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import {
  ensureWorkbenchSchema,
  resolveSharedSqlStore,
  type WorkbenchGraphService,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';
import { QualityGateService, type GateCheckEnforcementMode } from './gate-service.js';
import { createAgentK3Tracker } from './k3-effects.js';

export const name = 'dsh-workbench-quality-gate';

export const Config = s.object({
  maxRetries: s.number().min(1).max(10).step(1).default(3)
    .description('Maximum deterministic pre-PR gate failures before escalating to person/reviewer.'),
  reworkCap: s.number().min(0).max(20).step(1)
    .description('Maximum consecutive rework rounds before escalating with auto_rework_cap_reached.'),
  commands: s.array(s.string()).default([])
    .description('Shell commands to execute as deterministic pre-PR checks.'),
  runFormalDiff: s.boolean().default(false)
    .description('Run workbenchGraph.compareArchitecture during pre-PR evaluation.'),
  formalDiffMode: s.union(['advisory', 'blocking']).default('advisory')
    .description('How architecture findings and unavailable baselines affect the gate.'),
  duplicateCheckMode: s.union(['advisory', 'blocking']).default('advisory')
    .description('How duplicate candidates and unavailable duplicate reports affect the gate.'),
  runDuplicateCheck: s.boolean().default(false)
    .description('Run codeAnalysis.analyzeWorkspaceDiff duplicate check during pre-PR evaluation.'),
  dbPath: s.string()
    .description('Fallback SQLite path when workbenchGraph and orchestrator.store are unavailable (defaults to :memory:).'),
  defaultWorkspaceRoot: s.string()
    .description('Fallback workspace root when agent session cwd is unavailable.'),
});

export interface QualityGateConfig {
  maxRetries?: number;
  reworkCap?: number;
  commands?: string[];
  runFormalDiff?: boolean;
  formalDiffMode?: GateCheckEnforcementMode;
  runDuplicateCheck?: boolean;
  duplicateCheckMode?: GateCheckEnforcementMode;
  dbPath?: string;
  defaultWorkspaceRoot?: string;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    qualityGate: QualityGateService;
  }
}

interface ToolExecutionLike {
  id?: string;
  callId?: string;
  toolCallId?: string;
  name: string;
  arguments?: unknown;
  args?: unknown;
  signal?: AbortSignal;
  agent?: {
    id?: string;
    preset?: string;
    session?: { header?: { cwd?: string } };
  };
}

interface ToolResultLike {
  isError?: boolean;
  error?: unknown;
  status?: unknown;
  value?: unknown;
  result?: unknown;
  output?: unknown;
}

const REVIEWER_FORBIDDEN_TOOLS = new Set([
  'note_record', 'graph_maintain', 'write', 'write_file', 'edit', 'edit_file', 'multi_edit',
  'patch', 'apply_patch', 'delete', 'delete_file', 'move', 'rename',
]);

const REVIEWER_FORBIDDEN_SKILLS = new Set([
  'dsh-workbench-worker-skill', 'dsh-workbench-scribe-skill',
  'dsh-workbench-advisor-skill', 'dsh-workbench-secretary-skill',
]);

const REVIEWER_SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'shell', 'exec']);
const REVIEWER_RESTRICTED_PATH = /\.workbench(?:\/+\.?) *\/local\b|\.workbench\/local\b|\.git\/|\/\.git\b|(?:^|[\s'"=:])\.git(?=$|[\s'"/])|\.env/i;
const REVIEWER_MUTATION = /[><;]|\|\||\||\$\(|\x60|\b(?:rm|mv|cp|chmod|chown|tee|dd|truncate|touch|mkdir|sed\s+-i|perl\s+-i|git\s+(?:push|commit|reset|clean|checkout|switch|merge|rebase|add|rm|mv|tag|stash|branch\s+-[dD])|npm\s+(?:install|i|add|remove|uninstall|update)|pnpm\s+(?:install|i|add|remove|update)|yarn\s+(?:install|add|remove)|curl|wget)\b/i;
const REVIEWER_COMMAND_PREFIXES = [
  /^(?:pnpm|npm|yarn)\s+(?:(?:-r|--recursive|--filter\s+\S+|-C\s+\S+|--dir\s+\S+)\s+)*(?:run\s+)?(?:test|typecheck|lint|check|build)(?=\s|$)/,
  /^(?:npx\s+)?(?:vitest|jest|pytest|tsc\s+--noEmit|eslint|ruff|mypy|pyright|flake8)(?=\s|$)/,
  /^(?:cargo\s+(?:test|check|clippy|bench)|go\s+(?:test|vet)|ctest|cmake\s+--build|(?:make|ninja)\s+(?:test|check))(?=\s|$)/,
  /^git\s+(?:status|diff|log|show|rev-parse|branch\s+(?:-a|-v|--list))(?=\s|$)/,
  /^(?:grep|rg|ls|cat|head|tail|wc|find)(?=\s|$)/,
];

// Accept literal words, including quoted arguments containing spaces. Shell expansion and nested commands are outside this grammar.
const REVIEWER_WORD = /(?:[A-Za-z0-9_@%+=:,./*-]+|'[A-Za-z0-9_@%+=:,./* -]*'|"[A-Za-z0-9_@%+=:,./* -]*")/g;
const REVIEWER_UNSAFE_OPTION = /(?:^|\s)(?:--watch\S*|-w|--fix\S*|--updateSnapshot|-uSnapshot|--output(?:-file)?|--outFile|--pre|--exec(?:-path)?|--ext-diff|--textconv|--open-files-in-pager|--eval|--script-shell)(?=[=\s]|$)/i;

export function isSafeReviewerVerificationCommand(cmd: string): {
  allowed: boolean;
  code?: 'REVIEWER_PATH_DENIED' | 'REVIEWER_TOOL_DENIED';
  reason?: string;
} {
  const denied = {
    allowed: false,
    code: 'REVIEWER_TOOL_DENIED' as const,
    reason: 'Reviewer shell is restricted to read-only inspection and test/build verification commands',
  };
  if (typeof cmd !== 'string' || !cmd.trim()) return denied;
  const pathText = cmd.replace(/['"]/g, '').replace(/\\/g, '/').replace(/\/(?:\.\/|\/)+/g, '/');
  const parentSegment = /(?:[=:/]|(?:^|\s)(?:-[A-Za-z]+)?)\.\.(?=$|[\s/&])/;
  const absolutePath = /(?:[=:]|(?:^|\s)(?:-[A-Za-z]+)?)\/(?!dev\/null(?=$|[\s&]))/;
  if (REVIEWER_RESTRICTED_PATH.test(pathText)) {
    return { allowed: false, code: 'REVIEWER_PATH_DENIED', reason: 'Reviewer shell references a restricted workspace path' };
  }
  if (/[\r\n\0]/.test(cmd) || REVIEWER_MUTATION.test(cmd)) return denied;
  if (parentSegment.test(pathText) || absolutePath.test(pathText)) {
    return { allowed: false, code: 'REVIEWER_PATH_DENIED', reason: 'Reviewer shell references a restricted workspace path' };
  }
  for (const part of cmd.split('&&')) {
    const segment = part.trim();
    const words = segment.match(REVIEWER_WORD);
    if (!words || !/^[ \t]*$/.test(segment.replace(REVIEWER_WORD, ''))) return denied;
    // Require whitespace between words so quoting cannot splice together a different executable or option.
    if (words.join(' ') !== segment.replace(/[ \t]+/g, ' ') && words.join(' ') !== segment) return denied;
    const literal = words.map(word => word.replace(/^['"]|['"]$/g, '')).join(' ');
    if (!REVIEWER_COMMAND_PREFIXES.some(pattern => pattern.test(segment))) return denied;
    if (REVIEWER_MUTATION.test(literal) || REVIEWER_UNSAFE_OPTION.test(literal)) return denied;
    if (/^find\s/.test(literal) && /\s-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint0?|fprintf|fls)(?=\s|$)/i.test(literal)) return denied;
    if (/^git branch\s/.test(literal) && !/^git branch\s+(?:-a|-v|--list)(?:\s+(?:-a|-v|--list))*$/.test(literal) && !/^git branch --list(?:\s+[\w./*-]+)*$/.test(literal)) return denied;
  }
  return { allowed: true };
}

/** 显式 preset 优先判定 Reviewer 身份，未声明 preset 时再回退 reviewer-* 前缀。 */
function isReviewerAgent(agent?: ToolExecutionLike['agent']): boolean {
  if (typeof agent?.preset === 'string' && agent.preset.trim().length > 0) {
    return agent.preset.trim() === 'dsh-workbench-reviewer';
  }
  return typeof agent?.id === 'string' && agent.id.startsWith('reviewer-');
}

function extractToolCallId(exec: ToolExecutionLike): string | null {
  for (const candidate of [exec.callId, exec.toolCallId, exec.id]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function hasRejectedStatus(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const status = (raw as { status?: unknown }).status;
  return status === 'rejected' || status === 'error' || status === 'failed';
}

function isErrorToolResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const rec = result as ToolResultLike;
  if (rec.isError === true || (rec.error !== undefined && rec.error !== null)) {
    return true;
  }
  // 将 M2/工具适配层返回的结构化业务拒绝映射为失败，纳入 K3 失败观测窗口。
  return (
    hasRejectedStatus(rec)
    || hasRejectedStatus(rec.value)
    || hasRejectedStatus(rec.result)
    || hasRejectedStatus(rec.output)
  );
}

type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: { name: string; code: string; reason?: string } }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string };

interface ToolsServiceLike {
  guard?: (
    fn: (exec: Readonly<ToolExecutionLike>) => string | { reason: string; info?: { name: string; code: string; reason?: string } } | undefined,
  ) => () => void;
}

function resolveWorkspaceRoot(
  ctx: { get?: (key: string) => unknown },
  exec: ToolExecutionLike,
  fallbackRoot?: string,
): string {
  const wd = ctx.get?.('workingDirectory') as { get?: (session: unknown) => string | undefined } | undefined;
  const fromWd = exec.agent?.session ? wd?.get?.(exec.agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = exec.agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  if (fallbackRoot && fallbackRoot.length > 0) return fallbackRoot;
  return process.cwd();
}

function extractCandidatePaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'target', 'pattern', 'cwd', 'dir', 'directory', 'prefix']) {
    if (typeof rec[key] === 'string' && rec[key].length > 0) paths.push(rec[key]);
  }
  if (Array.isArray(rec['paths'])) {
    for (const item of rec['paths']) {
      if (typeof item === 'string' && item.length > 0) paths.push(item);
    }
  }
  return paths;
}

function extractShellCommandText(args: unknown): string | null {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return null;
  const rec = args as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof rec[key] === 'string' && rec[key].length > 0) return rec[key];
  }
  return null;
}

export function apply(ctx: Context, config: QualityGateConfig = {}): void {
  const ctxLike = ctx as unknown as {
    get?: (key: string) => unknown;
    on(event: string, listener: (exec: ToolExecutionLike, next: () => Promise<PreToolDecisionLike>) => Promise<PreToolDecisionLike>): () => void;
    inject?: (deps: string[], cb: (child: Context) => void) => void;
  };

  const workbenchGraph = ctxLike.get?.('workbenchGraph') as
    | (WorkbenchGraphService & { getSqlStore?: () => WorkbenchSqlStore })
    | undefined;

  let closeSql: () => void = () => undefined;
  let store: WorkbenchSqlStore;
  let ownsFallbackStore = false;
  if (workbenchGraph && typeof workbenchGraph.getSqlStore === 'function') {
    store = workbenchGraph.getSqlStore();
    ensureWorkbenchSchema(store);
  } else {
    const resolved = resolveSharedSqlStore(ctxLike, config.dbPath ?? ':memory:');
    store = resolved.store;
    closeSql = resolved.close;
    ownsFallbackStore = resolved.owned;
  }

  const service = new QualityGateService({
    store,
    ownsFallbackStore,
    resolveCodeAnalysis: () => ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined,
    resolveWorkbenchGraph: () => ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined,
    defaultFormalDiffMode: config.formalDiffMode ?? 'advisory',
    defaultDuplicateCheckMode: config.duplicateCheckMode ?? 'advisory',
    ...(typeof config.reworkCap === 'number' ? { defaultReworkCap: config.reworkCap } : {}),
  });

  // 处理插件加载顺序倒挂：quality-gate 先于 workbench-graph 挂载时，待其就绪后将空兜底库重绑为共享库。
  if (ownsFallbackStore) {
    ctxLike.inject?.(['workbenchGraph'], childCtx => {
      const lateGraph = childCtx.get?.('workbenchGraph') as
        | (WorkbenchGraphService & { getSqlStore?: () => WorkbenchSqlStore })
        | undefined;
      if (lateGraph && typeof lateGraph.getSqlStore === 'function') {
        if (service.rebindSqlStore(lateGraph.getSqlStore())) {
          const oldClose = closeSql;
          closeSql = () => undefined;
          try {
            oldClose();
          } catch {
            // 忽略旧兜底库关闭异常。
          }
        }
      }
    });
  }

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('qualityGate', service);

  const workerTicketId = (exec: ToolExecutionLike): string | null => {
    const id = exec.agent?.id;
    if (typeof id !== 'string' || !id.startsWith('worker-')) return null;
    return id.slice('worker-'.length) || id;
  };

const SAFE_READONLY_OR_TEST_CMD_RE =
  /^\s*(?:(?:pnpm|npm|yarn)\s+(?:(?:-r|--recursive|--filter\s+\S+)\s+)*(?:test|typecheck|lint|check)\b|(?:npx\s+)?(?:vitest|jest|pytest|tsc\s+--noEmit|eslint|ruff)\b|git\s+(?:status|diff|log|show|rev-parse|branch\s+(?:-a|-v|--list))\b|(?:grep|rg|ls|cat|head|tail|wc|find)\b)/i;
const SHELL_MUTATION_OPERATOR_RE = /[><]|&&|\|\||;|\$\(|`|\b(?:rm|mv|cp|chmod|chown|git\s+(?:push|commit|reset|clean|checkout|merge|rebase)|npm\s+install|pnpm\s+(?:add|install)|curl|wget)\b/i;

function isContainedReadonlyOrTestShellError(toolName: string, args: unknown): boolean {
  if (toolName !== 'bash' && toolName !== 'pwsh' && toolName !== 'shell') return false;
  const cmd =
    args && typeof args === 'object' && typeof (args as { command?: unknown }).command === 'string'
      ? (args as { command: string }).command.trim()
      : '';
  if (!cmd || SHELL_MUTATION_OPERATOR_RE.test(cmd)) return false;
  return SAFE_READONLY_OR_TEST_CMD_RE.test(cmd);
}

  const k3Tracker = createAgentK3Tracker();
  const activeEvaluations = new Set<Promise<unknown>>();
  let closing = false;

  const offToolResult = (
    ctxLike as unknown as {
      on(event: string, listener: (exec: ToolExecutionLike, result?: unknown) => void): () => void;
    }
  ).on('tools/result', (rawExec, rawResult) => {
    const agentId = rawExec?.agent?.id;
    if (!agentId || typeof rawExec?.name !== 'string') return;
    const args = rawExec.arguments ?? rawExec.args;
    // Pre-PR 触发器本身的 result 不作为普通活动污染下一窗口。
    if (service.isPrePrInterceptTarget(rawExec.name, args)) return;
    const isErr = isErrorToolResult(rawResult);
    k3Tracker.recordToolResult(agentId, rawExec.name, {
      callId: extractToolCallId(rawExec),
      isError: isErr,
      containedError: isErr && isContainedReadonlyOrTestShellError(rawExec.name, args),
    });
  });

  const offPreExecute = ctxLike.on('tools/pre-execute', async (exec, next) => {
    const ticketId = workerTicketId(exec);
    const agentId = exec.agent?.id;
    const args = exec.arguments ?? exec.args;
    if (!ticketId || !service.isPrePrInterceptTarget(exec.name, args)) {
      if (!agentId) {
        return next();
      }
      // 记录非 Pre-PR 工具的调用开始，并在被拒绝或取消时回滚 pending 状态。
      const callKey = k3Tracker.recordPreExecute(agentId, exec.name, extractToolCallId(exec));
      const decision = await next();
      if (!decision || decision.kind !== 'allow') {
        k3Tracker.cancelPreExecute(agentId, callKey, exec.name);
      }
      return decision;
    }
    if (closing) {
      return {
        kind: 'deny',
        reason: 'Quality gate plugin is shutting down.',
        info: { name: 'QualityGateRetry', code: 'QUALITY_GATE_RETRY', reason: 'shutting down' },
      };
    }
    if (exec.signal?.aborted) {
      return { kind: 'cancel' };
    }

    const prNumber =
      args && typeof args === 'object' && typeof (args as { pr_number?: unknown }).pr_number === 'number'
        ? (args as { pr_number: number }).pr_number
        : null;
    const workspaceRoot = resolveWorkspaceRoot(ctxLike, exec, config.defaultWorkspaceRoot);
    const k3Facts = agentId ? k3Tracker.snapshot(agentId) : undefined;

    const evalPromise = service.evaluatePrePrGate(
      {
        ticketId,
        workspaceRoot,
        prNumber,
        commands: config.commands ?? [],
        runFormalDiff: config.runFormalDiff ?? false,
        runDuplicateCheck: config.runDuplicateCheck ?? false,
        formalDiffMode: config.formalDiffMode ?? 'advisory',
        duplicateCheckMode: config.duplicateCheckMode ?? 'advisory',
        maxRetries: config.maxRetries ?? 3,
        ...(service.getDefaultReworkCap() !== undefined ? { reworkCap: service.getDefaultReworkCap() } : {}),
        ...(k3Facts !== undefined ? { k3Facts } : {}),
      },
      exec.signal,
    );
    activeEvaluations.add(evalPromise);

    let result;
    try {
      result = await evalPromise;
      // 门禁正式落库后轮转该 Agent 的 K3 观测窗口，避免旧绿灯延续到下一轮重试。
      if (agentId) {
        k3Tracker.rotateWindow(agentId);
      }
    } catch (error) {
      if (exec.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        // 调用方取消时透传取消信号，不写入虚假通过或失败记录。
        return { kind: 'cancel' };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return {
        kind: 'deny',
        reason: `Quality gate evaluation error: ${msg}`,
        info: { name: 'QualityGateRetry', code: 'QUALITY_GATE_RETRY', reason: msg },
      };
    } finally {
      activeEvaluations.delete(evalPromise);
    }

    // 真实 Pre-PR 门禁触发时顺手请求宿主 rolesEpic 为所属 Epic 组装 <=16KiB Scribe 批整理上下文：
    // 以主仓 repoRoot 校验 Epic 归属，并把未合入前的 Worker worktreePath 传给 scanWorkspaceRoot。
    const rolesEpicPort = (ctxLike as unknown as { get?: (k: string) => unknown }).get?.('rolesEpic') as
      | {
          findNodeBySession?: (sessionId: string) => {
            epicId?: string;
            epic?: { id: string };
            node?: { attempts?: readonly { sessionId?: string; repoRoot?: string; worktreePath?: string }[] };
          } | null;
          getEpic?: (epicId: string) => { id: string } | null;
          requestPrePrScribeBatch?: (
            epicId: string,
            workspaceRoot: string,
            signalOrOpts?: AbortSignal | { scanWorkspaceRoot?: string; signal?: AbortSignal },
          ) => Promise<unknown>;
        }
      | undefined;
    if (rolesEpicPort && typeof rolesEpicPort.requestPrePrScribeBatch === 'function') {
      const matchedNode = agentId ? rolesEpicPort.findNodeBySession?.(agentId) : null;
      const targetEpicId = matchedNode?.epicId ?? matchedNode?.epic?.id ?? rolesEpicPort.getEpic?.(ticketId)?.id;
      const matchedAttempt = [...(matchedNode?.node?.attempts ?? [])]
        .reverse()
        .find(
          a =>
            (!agentId || a.sessionId === agentId)
            && ((typeof a.repoRoot === 'string' && a.repoRoot.trim().length > 0)
              || (typeof a.worktreePath === 'string' && a.worktreePath.trim().length > 0)),
        );
      const effectiveRepoRoot = matchedAttempt?.repoRoot?.trim() || workspaceRoot;
      const effectiveScanRoot = matchedAttempt?.worktreePath?.trim() || workspaceRoot;
      if (targetEpicId) {
        await rolesEpicPort
          .requestPrePrScribeBatch(targetEpicId, effectiveRepoRoot, {
            scanWorkspaceRoot: effectiveScanRoot,
            signal: exec.signal,
          })
          .catch(() => null);
      }
    }

    if (result.verdict === 'pass') {
      const pendingReviews = service
        .listUnknownCallReviews({ ticketId, workspaceRoot })
        .filter(r => r.status === 'open' || r.status === 'held');
      if (pendingReviews.length === 0) {
        return next();
      }
      const pendingReason = `Pre-PR gate blocked (unknown_call_review_pending: ${pendingReviews.map(r => r.runId).join(', ')})`;
      return {
        kind: 'deny',
        reason: pendingReason,
        info: {
          name: 'QualityGateRetry',
          code: 'QUALITY_GATE_RETRY',
          reason: pendingReason,
        },
      };
    }

    return {
      kind: 'deny',
      reason: result.feedback,
      info: {
        name: result.verdict === 'escalated' ? 'QualityGateEscalated' : 'QualityGateRetry',
        code: result.verdict === 'escalated' ? 'QUALITY_GATE_ESCALATED' : 'QUALITY_GATE_RETRY',
        reason: result.feedback,
      },
    };
  });

  const guardedRegistries = new WeakSet<object>();
  const guardDisposers: Array<() => void> = [];

  const attachGuard = (targetCtx: { get?: (key: string) => unknown }): void => {
    const tools = targetCtx.get?.('tools') as ToolsServiceLike | undefined;
    if (!tools || typeof tools !== 'object' || typeof tools.guard !== 'function' || guardedRegistries.has(tools)) {
      return;
    }
    guardedRegistries.add(tools);
    const dispose = tools.guard(exec => {
      const args = exec.arguments ?? exec.args;
      if (isReviewerAgent(exec.agent)) {
        if (REVIEWER_FORBIDDEN_TOOLS.has(exec.name)) {
          return {
            reason: `Reviewer access denied for mutation tool: ${exec.name}`,
            info: { name: 'ReviewerToolDenied', code: 'REVIEWER_TOOL_DENIED' },
          };
        }
        for (const candidatePath of extractCandidatePaths(args)) {
          if (!service.isReviewerPathAllowed(candidatePath)) {
            return {
              reason: `Reviewer access denied for restricted path: ${candidatePath}`,
              info: { name: 'ReviewerPathDenied', code: 'REVIEWER_PATH_DENIED' },
            };
          }
        }
        if (REVIEWER_SHELL_TOOLS.has(exec.name)) {
          const decision = isSafeReviewerVerificationCommand(extractShellCommandText(args) ?? '');
          if (!decision.allowed) {
            return {
              reason: decision.reason ?? 'Reviewer shell command denied',
              info: {
                name: decision.code === 'REVIEWER_PATH_DENIED' ? 'ReviewerPathDenied' : 'ReviewerToolDenied',
                code: decision.code ?? 'REVIEWER_TOOL_DENIED',
              },
            };
          }
        }
        if (exec.name === 'skill') {
          const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
          const requestedSkill =
            typeof rec['name'] === 'string'
              ? rec['name'].trim()
              : typeof rec['skill'] === 'string'
                ? rec['skill'].trim()
                : typeof rec['skillName'] === 'string'
                  ? rec['skillName'].trim()
                  : '';
          if (!requestedSkill || REVIEWER_FORBIDDEN_SKILLS.has(requestedSkill)) {
            return {
              reason: `Reviewer access denied for skill: ${requestedSkill || '(unspecified)'}`,
              info: { name: 'ReviewerToolDenied', code: 'REVIEWER_TOOL_DENIED' },
            };
          }
        }
      }

      const ticketId = workerTicketId(exec);
      if (!ticketId || !service.isPrePrInterceptTarget(exec.name, args)) {
        return undefined;
      }
      const latest = service.getLatestGateRun(ticketId);
      if (latest && latest.verdict !== 'pass') {
        const reason =
          typeof latest.evidence['feedback'] === 'string'
            ? latest.evidence['feedback']
            : `Pre-PR quality gate blocked (${latest.verdict})`;
        return {
          reason,
          info: {
            name: latest.verdict === 'escalated' ? 'QualityGateEscalated' : 'QualityGateRetry',
            code: latest.verdict === 'escalated' ? 'QUALITY_GATE_ESCALATED' : 'QUALITY_GATE_RETRY',
          },
        };
      }
      return undefined;
    });
    if (typeof dispose === 'function') {
      guardDisposers.push(dispose);
    }
  };

  attachGuard(ctxLike);
  ctxLike.inject?.(['tools'], childCtx => {
    attachGuard(childCtx as unknown as { get?: (key: string) => unknown });
  });

  // 严格停机顺序：阻断新拦截 -> 摘除监听与 guard -> 等待在途门禁落库后再清理窗口与关闭数据库。
  ctx.effect(() => async () => {
    closing = true;
    for (const off of [offPreExecute, offToolResult]) {
      try {
        if (typeof off === 'function') off();
      } catch {
        // 忽略清理异常。
      }
    }
    for (const dispose of guardDisposers) {
      try {
        dispose();
      } catch {
        // 忽略清理异常。
      }
    }
    if (activeEvaluations.size > 0) {
      await Promise.allSettled([...activeEvaluations]);
    }
    k3Tracker.clear();
    service.close();
    closeSql();
  });
}

export * from './k3-effects.js';
export * from './status-reducer.js';
export * from './unknown-call-review.js';
export * from './gate-service.js';
export * from './trace-exporter.js';
export * from './skill-candidates.js';
