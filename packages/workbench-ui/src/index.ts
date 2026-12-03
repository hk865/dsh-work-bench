/**
 * `@dsh-workbench/workbench-ui` 包入口（Cordis 插件 + 独立 HTTP/SSE 服务端导出）。
 *
 * 在 DSH Cordis 运行时中安全嗅探并绑定 `workbenchGraph` / `rolesEpic` / `qualityGate`
 * / `codeAnalysis` 与 `webServer`，订阅领域事件推送 SSE 实时刷新，绝不篡改或冲突 `/api/*`。
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import type { QualityGateService } from '@dsh-workbench/quality-gate';
import type { RolesEpicService } from '@dsh-workbench/roles-epic';
import type { WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import { WorkbenchHostAdapter } from './adapter.js';
import {
  createAssetAllowlistLoader,
  handleWorkbenchHttpRequest,
  resolveDefaultPublicDir,
  type WorkbenchHttpRuntime,
} from './routes.js';
import { DEFAULT_MAX_BODY_BYTES, type PeerScopeVerifier } from './security.js';
import { WorkbenchChangeFeed } from './sse.js';

export const name = 'dsh-workbench-ui';

export const Config = s.object({
  routePrefix: s
    .string()
    .default('/workbench')
    .description('Dedicated webServer prefix (cannot collide with DSH /api or /orchestrator).'),
  defaultWorkspaceRoot: s
    .string()
    .description('Fallback workspace root registered when DSH does not pass an active workspace.'),
  publicDir: s
    .string()
    .description('Optional override for built client assets directory (defaults to dist/client).'),
  persistUiState: s
    .boolean()
    .default(true)
    .description('Persist non-domain UI cursor/card receipts under .workbench/local/.'),
});

export type WorkbenchUiConfig = ReturnType<typeof Config>;

interface WebServerLike {
  use?: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void | Promise<void>) => unknown;
  registerRoute?: (prefix: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) => unknown;
  verifyPeerScope?: (req: IncomingMessage) => boolean | Promise<boolean>;
}

/**
 * Cordis 插件激活函数：采用可选动态服务绑定与前缀隔离，确保绝不阻塞宿主演进。
 */
export function apply(ctx: Context, config: Partial<WorkbenchUiConfig> = {}): void {
  const ctxLike = ctx as unknown as {
    get?: (key: string) => unknown;
    inject?: (deps: string[], callback: (child: Context) => void) => void;
    on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void;
  };

  const defaultRoot = config.defaultWorkspaceRoot || process.cwd();
  const publicDir = config.publicDir || resolveDefaultPublicDir();
  const token = randomBytes(24).toString('hex');
  const changeFeed = new WorkbenchChangeFeed();

  const codeAnalysis = ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined;
  const workbenchGraph = ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined;
  const rolesEpic = ctxLike.get?.('rolesEpic') as RolesEpicService | undefined;
  const qualityGate = ctxLike.get?.('qualityGate') as QualityGateService | undefined;

  const adapter = new WorkbenchHostAdapter({
    workspaces: [{ projectId: 'default', workspaceId: 'main', root: defaultRoot }],
    codeAnalysis,
    workbenchGraph,
    rolesEpic,
    qualityGate,
    changeFeed,
    persistUiState: config.persistUiState !== false,
  });

  // 订阅 M3 Epic 生命周期事件以实时驱动前端 SSE 刷新
  const unsubs: Array<() => void> = [];
  if (rolesEpic?.onEpicEvent) {
    unsubs.push(
      rolesEpic.onEpicEvent((evt) => {
        const wsList = adapter.handleBootstrap(false).workspaces;
        const epicRepo = rolesEpic.getEpic(evt.epicId)?.repoKey;
        const matchedWs = wsList.find((w) => epicRepo && w.root === epicRepo) ?? wsList[0];
        const projectId = matchedWs?.scope.projectId ?? 'default';
        changeFeed.publish(projectId, ['goals', 'tasks', 'executions']);
      }),
    );
  }

  // 挂载到 DSH webServer（同时兼容 middleware `.use` 与前缀 `.registerRoute` 两种约定）
  const mountWebServer = (wsService: WebServerLike | undefined): void => {
    if (!wsService) return;
    const peerScopeVerifier: PeerScopeVerifier | undefined = wsService.verifyPeerScope
      ? (req) => wsService.verifyPeerScope!(req)
      : undefined;

    const runtime: WorkbenchHttpRuntime = {
      token,
      adapter,
      changeFeed,
      publicDir,
      host: '127.0.0.1',
      getBoundPort: () => 0,
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      routePrefix: config.routePrefix || '/workbench',
      peerScopeVerifier,
      loadAssetAllowlist: createAssetAllowlistLoader(publicDir),
    };

    if (typeof wsService.registerRoute === 'function') {
      wsService.registerRoute(runtime.routePrefix, (req, res) => {
        void handleWorkbenchHttpRequest(req, res, runtime);
      });
    } else if (typeof wsService.use === 'function') {
      wsService.use((req, res, next) => {
        void handleWorkbenchHttpRequest(req, res, runtime).then((handled) => {
          if (!handled) next();
        });
      });
    }
  };

  const existingWs = ctxLike.get?.('webServer') as WebServerLike | undefined;
  if (existingWs) {
    mountWebServer(existingWs);
  } else if (typeof ctxLike.inject === 'function') {
    ctxLike.inject(['webServer'], (childCtx) => {
      const childGet = (childCtx as unknown as { get?: (k: string) => unknown }).get;
      mountWebServer(childGet?.('webServer') as WebServerLike | undefined);
    });
  }

  // 插件销毁时释放 SSE 流与事件监听
  ctxLike.on?.('dispose', () => {
    for (const u of unsubs) u();
    changeFeed.closeAll();
  });
}

export * from './adapter-helpers.js';
export * from './adapter.js';
export * from './routes.js';
export * from './security.js';
export * from './sse.js';
