import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import {
  ensureWorkbenchSchema,
  resolveSharedSqlStore,
  type WorkbenchGraphService,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';
import { QualityGateService } from './gate-service.js';
import { createAgentK3Tracker } from './k3-effects.js';

export const name = 'dsh-workbench-quality-gate';

export const Config = s.object({
  maxRetries: s.number().min(1).max(10).step(1).default(3)
    .description('Maximum deterministic pre-PR gate failures before escalating to person/reviewer.'),
  commands: s.array(s.string()).default([])
    .description('Shell commands to execute as deterministic pre-PR checks.'),
  runFormalDiff: s.boolean().default(false)
    .description('Run workbenchGraph.compareArchitecture during pre-PR evaluation.'),
  runDuplicateCheck: s.boolean().default(false)
    .description('Run codeAnalysis.analyzeWorkspaceDiff duplicate check during pre-PR evaluation.'),
  dbPath: s.string()
    .description('Fallback SQLite path when workbenchGraph and orchestrator.store are unavailable (defaults to :memory:).'),
  defaultWorkspaceRoot: s.string()
    .description('Fallback workspace root when agent session cwd is unavailable.'),
});

export interface QualityGateConfig {
  maxRetries?: number;
  commands?: string[];
  runFormalDiff?: boolean;
  runDuplicateCheck?: boolean;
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
}

/** 独立盲审 Reviewer 禁止调用图谱与笔记写入工具，避免读取假设记忆造成先入为主偏见。 */
const REVIEWER_FORBIDDEN_TOOLS = new Set(['graph_look', 'graph_find', 'note_record']);

function extractToolCallId(exec: ToolExecutionLike): string | null {
  for (const candidate of [exec.callId, exec.toolCallId, exec.id]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function isErrorToolResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const rec = result as ToolResultLike;
  return rec.isError === true || (rec.error !== undefined && rec.error !== null);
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

function extractCandidatePath(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const rec = args as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'filePath', 'target', 'pattern']) {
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
  if (workbenchGraph && typeof workbenchGraph.getSqlStore === 'function') {
    store = workbenchGraph.getSqlStore();
    ensureWorkbenchSchema(store);
  } else {
    const resolved = resolveSharedSqlStore(ctxLike, config.dbPath ?? ':memory:');
    store = resolved.store;
    closeSql = resolved.close;
  }

  const service = new QualityGateService({
    store,
    resolveCodeAnalysis: () => ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined,
    resolveWorkbenchGraph: () => ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined,
  });

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('qualityGate', service);

  const workerTicketId = (exec: ToolExecutionLike): string | null => {
    const id = exec.agent?.id;
    if (typeof id !== 'string' || !id.startsWith('worker-')) return null;
    return id.slice('worker-'.length) || id;
  };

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
    k3Tracker.recordToolResult(agentId, rawExec.name, {
      callId: extractToolCallId(rawExec),
      isError: isErrorToolResult(rawResult),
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
      if (decision.kind !== 'allow') {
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
    const k3Facts = agentId ? k3Tracker.snapshot(agentId) : undefined;

    const evalPromise = service.evaluatePrePrGate(
      {
        ticketId,
        workspaceRoot: resolveWorkspaceRoot(ctxLike, exec, config.defaultWorkspaceRoot),
        prNumber,
        commands: config.commands ?? [],
        runFormalDiff: config.runFormalDiff ?? false,
        runDuplicateCheck: config.runDuplicateCheck ?? false,
        maxRetries: config.maxRetries ?? 3,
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

    if (result.verdict === 'pass') {
      return next();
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
      if (exec.agent?.preset === 'dsh-workbench-reviewer' || exec.agent?.id?.startsWith('reviewer-')) {
        if (REVIEWER_FORBIDDEN_TOOLS.has(exec.name)) {
          return {
            reason: `Reviewer access denied for memory/graph tool: ${exec.name}`,
            info: { name: 'ReviewerToolDenied', code: 'REVIEWER_TOOL_DENIED' },
          };
        }
        const candidatePath = extractCandidatePath(args);
        if (candidatePath && !service.isReviewerPathAllowed(candidatePath)) {
          return {
            reason: `Reviewer access denied for restricted path: ${candidatePath}`,
            info: { name: 'ReviewerPathDenied', code: 'REVIEWER_PATH_DENIED' },
          };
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
export * from './gate-service.js';
