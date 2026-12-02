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

  ctxLike.on('tools/pre-execute', async (exec, next) => {
    const ticketId = workerTicketId(exec);
    const args = exec.arguments ?? exec.args;
    if (!ticketId || !service.isPrePrInterceptTarget(exec.name, args)) {
      return next();
    }

    const prNumber =
      args && typeof args === 'object' && typeof (args as { pr_number?: unknown }).pr_number === 'number'
        ? (args as { pr_number: number }).pr_number
        : null;

    const result = await service.evaluatePrePrGate(
      {
        ticketId,
        workspaceRoot: resolveWorkspaceRoot(ctxLike, exec, config.defaultWorkspaceRoot),
        prNumber,
        commands: config.commands ?? [],
        runFormalDiff: config.runFormalDiff ?? false,
        runDuplicateCheck: config.runDuplicateCheck ?? false,
        maxRetries: config.maxRetries ?? 3,
      },
      exec.signal,
    );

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

  ctx.effect(() => () => {
    for (const dispose of guardDisposers) {
      try {
        dispose();
      } catch {
        // Ignore cleanup errors on teardown.
      }
    }
    service.close();
    closeSql();
  });
}

export * from './k3-effects.js';
export * from './gate-service.js';
