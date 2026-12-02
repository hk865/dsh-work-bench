import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { SqlCodeIndexStore } from './code-index-store.js';
import { resolveSharedSqlStore } from './schema.js';
import { WorkbenchGraphService } from './service.js';
import {
  createWorkbenchGraphTools,
  type DshAgentLike,
  type DshToolRunContext,
} from './tools.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    workbenchGraph: WorkbenchGraphService;
  }
}

export interface WorkbenchGraphConfig {
  dbPath?: string;
  defaultWorkspaceRoot?: string;
  registerTools?: boolean;
  injectStaleContext?: boolean;
}

export const name = 'dsh-workbench-graph';

export const Config = Schema.object({
  dbPath: Schema.string().description('Fallback SQLite path when orchestrator.store is unavailable (defaults to :memory:).'),
  defaultWorkspaceRoot: Schema.string().description('Fallback workspace root when agent session cwd is unavailable.'),
  registerTools: Schema.boolean().default(true).description('Register graph_look, graph_find, and note_record on created agents.'),
  injectStaleContext: Schema.boolean().default(true).description('Inject non-prefix-breaking stale .workbench/ summary via systemPrompt.context().'),
});

function resolveAgentWorkspaceRoot(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string {
  const wd = (ctx as unknown as { get?: (key: string) => unknown }).get?.('workingDirectory') as
    | { get?: (session: unknown) => string | undefined }
    | undefined;
  const fromWd = agent?.session ? wd?.get?.(agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  if (fallbackRoot && fallbackRoot.length > 0) return fallbackRoot;
  return process.cwd();
}

export function apply(ctx: Context, config: WorkbenchGraphConfig = {}): void {
  const sql = resolveSharedSqlStore(
    ctx as unknown as { get?: (key: string) => unknown },
    config.dbPath ?? ':memory:',
  );

  const codeIndexStore = new SqlCodeIndexStore(sql.store);

  const service = new WorkbenchGraphService({
    store: sql.store,
    resolveCodeAnalysis: () =>
      (ctx as unknown as { get?: (key: string) => unknown }).get?.('codeAnalysis') as
        | CodeAnalysisService
        | undefined,
  });

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('workbenchGraph', service);
  reflect.provide('workbenchCodeIndexStore', codeIndexStore);

  ctx.effect(() => async () => {
    codeIndexStore.markClosed();
    await service.close();
    sql.close();
  });

  const attachToAgent = (agent: DshAgentLike | undefined): void => {
    if (!agent) return;

    if (config.registerTools !== false && typeof agent.ctx?.tools?.register === 'function') {
      const tools = createWorkbenchGraphTools(
        service,
        (exec: DshToolRunContext) => resolveAgentWorkspaceRoot(ctx, exec.agent ?? agent, config.defaultWorkspaceRoot),
      );
      for (const tool of tools) {
        agent.ctx.tools.register(tool);
      }
    }

    const isMaster = agent.id === 'master' || (typeof agent.id === 'string' && agent.id.startsWith('master-'));
    if (
      config.injectStaleContext !== false
      && !isMaster
      && typeof agent.ctx?.systemPrompt?.context === 'function'
    ) {
      agent.ctx.systemPrompt.context({
        name: 'dsh-workbench-stale-knowledge',
        order: 90,
        text: async () => {
          const root = resolveAgentWorkspaceRoot(ctx, agent, config.defaultWorkspaceRoot);
          return (await service.getStaleSummary(root)) ?? '';
        },
      });
    }
  };

  if (config.registerTools !== false || config.injectStaleContext !== false) {
    const existingAgents = (ctx as unknown as { get?: (key: string) => unknown }).get?.('agents') as
      | { list?: () => DshAgentLike[] }
      | undefined;
    for (const agent of existingAgents?.list?.() ?? []) {
      attachToAgent(agent);
    }

    (ctx as unknown as { on(event: string, listener: (payload: { agent?: DshAgentLike }) => void): () => void }).on(
      'agent/created',
      payload => {
        attachToAgent(payload?.agent);
      },
    );
  }
}

export * from './schema.js';
export * from './code-index-store.js';
export * from './codec.js';
export * from './formal-diff.js';
export * from './service.js';
export * from './tools.js';
