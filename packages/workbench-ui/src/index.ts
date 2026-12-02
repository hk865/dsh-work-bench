import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import type { QualityGateService } from '@dsh-workbench/quality-gate';
import type { RolesEpicService } from '@dsh-workbench/roles-epic';
import type { WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import { createWorkbenchHttpHandler } from './routes.js';
import { WorkbenchEventBus } from './sse.js';

export const name = 'dsh-workbench-ui';

export const Config = s.object({
  routePrefix: s.string().default('/workbench')
    .description('Dedicated webServer prefix (cannot collide with dsh-superagent /orchestrator).'),
  workspaceRoot: s.string()
    .description('Default workspace root inspected by the /workbench API endpoints.'),
  requireCsrfHeader: s.boolean().default(true)
    .description('Require x-workbench-request: 1 CSRF header on POST endpoints.'),
});

export interface WorkbenchUiConfig {
  routePrefix?: string;
  workspaceRoot?: string;
  requireCsrfHeader?: boolean;
}

export interface WorkbenchUiService {
  readonly routePrefix: string;
  readonly eventBus: WorkbenchEventBus;
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly webServerMounted: boolean;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workbenchUi: WorkbenchUiService;
  }
}

interface WebServerLike {
  register?(route: {
    kind: 'exact' | 'prefix';
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  }): () => void;
}

interface StructuralCtx {
  get?(key: string): unknown;
  reflect: {
    provide(key: string, value: unknown): void;
  };
}

export function apply(ctx: Context, config: WorkbenchUiConfig = {}): void {
  const ctxLike = ctx as unknown as StructuralCtx;
  const routePrefix = (config.routePrefix ?? '/workbench').replace(/\/+$/, '') || '/workbench';
  const eventBus = new WorkbenchEventBus();

  const resolveWorkspaceRoot = (): string => {
    if (config.workspaceRoot && config.workspaceRoot.length > 0) {
      return config.workspaceRoot;
    }
    const orch = ctxLike.get?.('orchestrator') as { repoRoot?: string; workspaceRoot?: string } | undefined;
    if (orch?.workspaceRoot) return orch.workspaceRoot;
    if (orch?.repoRoot) return orch.repoRoot;
    return process.cwd();
  };

  const handler = createWorkbenchHttpHandler({
    routePrefix,
    resolveWorkspaceRoot,
    getCodeAnalysis: () => ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined,
    getWorkbenchGraph: () => ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined,
    getRolesEpic: () => ctxLike.get?.('rolesEpic') as RolesEpicService | undefined,
    getQualityGate: () => ctxLike.get?.('qualityGate') as QualityGateService | undefined,
    eventBus,
    security: {
      requireCsrfHeader: config.requireCsrfHeader !== false,
    },
  });

  let unregisterRoute: (() => void) | undefined;
  let webServerMounted = false;
  const mountOnWebServer = (ws: WebServerLike | undefined): void => {
    if (webServerMounted || !ws || typeof ws.register !== 'function') return;
    unregisterRoute = ws.register({
      kind: 'prefix',
      path: routePrefix,
      handler,
    });
    webServerMounted = true;
  };

  mountOnWebServer(ctxLike.get?.('webServer') as WebServerLike | undefined);

  if (!webServerMounted) {
    ctx.inject(['webServer' as never], child => {
      const childLike = child as unknown as StructuralCtx;
      mountOnWebServer(childLike.get?.('webServer') as WebServerLike | undefined);
    });
  }

  const service: WorkbenchUiService = {
    routePrefix,
    eventBus,
    handler,
    get webServerMounted() {
      return webServerMounted;
    },
  };

  ctxLike.reflect.provide('workbenchUi', service);
  ctx.effect(() => () => {
    unregisterRoute?.();
    unregisterRoute = undefined;
    webServerMounted = false;
    eventBus.close();
  });
}

export * from './security.js';
export * from './sse.js';
export * from './routes.js';
