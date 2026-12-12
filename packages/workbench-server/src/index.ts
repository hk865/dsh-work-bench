/**
 * `@dsh-workbench/workbench-server` 包入口（Cordis 插件 + 独立 HTTP/SSE 服务端导出）。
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
import { createDshArchivedSessionsSource } from './adapter/archived-sessions.js';
import {
  createAssetAllowlistLoader,
  handleWorkbenchHttpRequest,
  resolveDefaultPublicDir,
  type WorkbenchHttpRuntime,
} from './routes.js';
import type { ChangeKind } from '@dsh-workbench/workbench-contracts/host-http';
import { DEFAULT_MAX_BODY_BYTES, type PeerScopeVerifier } from './security.js';
import { WorkbenchChangeFeed } from './sse.js';

export const name = 'dsh-workbench-server';

export const Config = s.object({
  routePrefix: s
    .string()
    .default('/workbench')
    .description('Dedicated webServer prefix (cannot collide with DSH /api or /orchestrator).'),
  defaultWorkspaceRoot: s
    .string()
    .description('Fallback workspace root registered when DSH does not pass an active workspace.'),
  webDir: s
    .string()
    .description('Built static SPA directory injected by the frontend bundle (or override).'),
  publicDir: s
    .string()
    .description('Optional legacy alias for webDir (defaults to dist/client when present).'),
  persistUiState: s
    .boolean()
    .default(true)
    .description('Persist non-domain UI cursor/card receipts under .workbench/local/.'),
});

export type WorkbenchServerConfig = ReturnType<typeof Config>;
export type WorkbenchUiConfig = WorkbenchServerConfig;

interface WebRouteLike {
  kind: 'exact' | 'prefix';
  path: string;
  auth?: 'session' | 'anonymous' | 'none';
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

interface WebServerLike {
  register?: (route: WebRouteLike) => (() => void) | void;
  use?: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void | Promise<void>) => unknown;
  registerRoute?: (prefix: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) => unknown;
  verifyPeerScope?: (req: IncomingMessage) => boolean | Promise<boolean>;
}

/**
 * Cordis 插件激活函数：采用可选动态服务绑定与前缀隔离，确保绝不阻塞宿主演进。
 */
export function apply(ctx: Context, config: Partial<WorkbenchServerConfig> = {}): void {
  const ctxLike = ctx as unknown as {
    get?: (key: string) => unknown;
    inject?: (deps: string[], callback: (child: Context) => void) => void;
    on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void;
  };

  const defaultRoot = config.defaultWorkspaceRoot || process.cwd();
  const publicDir = config.webDir || config.publicDir || resolveDefaultPublicDir();
  const token = randomBytes(24).toString('hex');
  const changeFeed = new WorkbenchChangeFeed();
  const unsubs: Array<() => void> = [];

  // 插件销毁时经由 Cordis ctx.effect 释放路由绑定、SSE 流与事件监听
  ctx.effect(() => () => {
    for (const u of unsubs) {
      try {
        u();
      } catch {
        // 忽略清理异常。
      }
    }
    changeFeed.closeAll();
  });

  const adapter = new WorkbenchHostAdapter({
    resolveStorageRoot: (root) => {
      const graph = ctxLike.get?.('workbenchGraph') as {
        resolveKnowledgeBaseRoot?: (workspaceRoot: string, options: { createShadow: boolean }) => string | null;
      } | undefined;
      const targetRoot = graph?.resolveKnowledgeBaseRoot?.(root, { createShadow: true });
      return targetRoot === undefined ? root : targetRoot;
    },
    workspaces: [{ projectId: 'default', workspaceId: 'main', root: defaultRoot }],
    resolveCodeAnalysis: () => ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined,
    resolveWorkbenchGraph: () => ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined,
    resolveRolesEpic: () => ctxLike.get?.('rolesEpic') as RolesEpicService | undefined,
    resolveQualityGate: () => ctxLike.get?.('qualityGate') as QualityGateService | undefined,
    archivedSessionsSource: createDshArchivedSessionsSource({
      hostSessions: ctxLike.get?.('sessions'),
      dshHome: process.env['DSH_HOME'],
    }),
    changeFeed,
    persistUiState: config.persistUiState !== false,
  });

  // 订阅 M3 Epic 生命周期事件以实时驱动前端 SSE 刷新，并在节点派发时迁移早到的 session 步骤
  const publishForWorkspaces = (kinds: readonly ChangeKind[]): void => {
    const workspaces = adapter.handleBootstrap(false).workspaces;
    for (const projectId of new Set(workspaces.map((ws) => ws.scope.projectId))) {
      changeFeed.publish(projectId, kinds);
    }
  };

  let boundRolesEpic: RolesEpicService | null = null;
  let offEpicEvent: (() => void) | undefined;
  const subscribeRolesEpic = (svc: RolesEpicService | undefined, refresh = true): void => {
    if (boundRolesEpic === (svc ?? null)) return;
    offEpicEvent?.();
    offEpicEvent = undefined;
    boundRolesEpic = svc ?? null;
    if (!svc) return;

    offEpicEvent = svc.onEpicEvent?.((evt) => {
      const wsList = adapter.handleBootstrap(false).workspaces;
      const epic = svc.getEpic(evt.epicId);
      const matchedWs = wsList.find((w) => w.root === epic?.repoKey || w.scope.projectId === epic?.repoKey) ?? wsList[0];
      if (evt.type === 'node_dispatched' && evt.run.sessionId) {
        const nodeWs = epic?.nodes.find((n) => n.id === evt.nodeId)?.workspaceRoot;
        adapter.bindSessionRun(evt.run.sessionId, evt.run.runId, nodeWs ?? matchedWs?.root ?? defaultRoot);
      }
      changeFeed.publish(matchedWs?.scope.projectId ?? 'default', ['goals', 'tasks', 'executions']);
    });
    if (refresh) publishForWorkspaces(['goals', 'tasks', 'executions']);
  };

  subscribeRolesEpic(ctxLike.get?.('rolesEpic') as RolesEpicService | undefined, false);
  unsubs.push(() => subscribeRolesEpic(undefined));
  if (typeof ctxLike.inject === 'function') {
    ctxLike.inject(['rolesEpic'], (childCtx) => {
      const svc = childCtx.get('rolesEpic') as RolesEpicService | undefined;
      subscribeRolesEpic(svc);
      return () => {
        if (boundRolesEpic === svc) subscribeRolesEpic(undefined);
      };
    });
    ctxLike.inject(['workbenchGraph'], () => {
      publishForWorkspaces(['architecture', 'other']);
      return () => publishForWorkspaces(['architecture', 'other']);
    });
  }

  // M5-A: 订阅运行期 tools/result，实时记录执行步骤进 RunStepStore（优先读取 DSH callId，并用单调计数器兜底）。
  let fallbackCallSeq = 0;
  if (typeof ctxLike.on === 'function') {
    const MAX_PENDING_CALL_STARTS = 1000;
    const callStartedAtById = new Map<string, string>();
    const extractCallKey = (exec: { id?: unknown; callId?: unknown; toolCallId?: unknown } | undefined): string | null => {
      for (const candidate of [exec?.callId, exec?.toolCallId, exec?.id]) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
      }
      return null;
    };
    const toBoundedTail = (raw: unknown, maxBytes: number): { text: string; truncated: boolean } | null => {
      if (typeof raw !== 'string' || raw.length === 0) return null;
      const buf = Buffer.from(raw, 'utf8');
      if (buf.byteLength <= maxBytes) return { text: raw, truncated: false };
      return { text: buf.subarray(buf.byteLength - maxBytes).toString('utf8'), truncated: true };
    };
    const toBoundedHead = (raw: unknown, maxBytes: number): { text: string; truncated: boolean } | null => {
      if (typeof raw !== 'string' || raw.length === 0) return null;
      const buf = Buffer.from(raw, 'utf8');
      if (buf.byteLength <= maxBytes) return { text: raw, truncated: false };
      return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
    };

    const offPreExecute = ctxLike.on('tools/pre-execute', (rawExec, next) => {
      try {
        const exec = rawExec as { id?: unknown; callId?: unknown; toolCallId?: unknown } | undefined;
        const key = extractCallKey(exec);
        if (key) {
          if (callStartedAtById.size >= MAX_PENDING_CALL_STARTS) {
            const oldest = callStartedAtById.keys().next().value;
            if (typeof oldest === 'string') callStartedAtById.delete(oldest);
          }
          callStartedAtById.set(key, new Date().toISOString());
        }
      } catch {
        // 仅观测耗时，绝不阻断工具管道。
      }
      return typeof next === 'function' ? (next as () => unknown)() : undefined;
    });
    if (typeof offPreExecute === 'function') unsubs.push(offPreExecute);

    const offToolResult = ctxLike.on('tools/result', (rawExec, rawResult) => {
      const exec = rawExec as {
        id?: unknown;
        callId?: unknown;
        toolCallId?: unknown;
        name?: unknown;
        runId?: unknown;
        sessionId?: unknown;
        arguments?: unknown;
        args?: unknown;
        agent?: { session?: { id?: string; header?: { cwd?: string } } };
      } | undefined;
      const result = rawResult as {
        isError?: unknown;
        exitCode?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        error?: unknown;
        value?: { stdout?: unknown; stderr?: unknown; exitCode?: unknown; error?: unknown };
      } | undefined;
      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      if (!toolName) return;

      const sessionId =
        typeof exec?.sessionId === 'string'
          ? exec.sessionId
          : typeof exec?.agent?.session?.id === 'string'
            ? exec.agent.session.id
            : undefined;
      const runId = typeof exec?.runId === 'string' ? exec.runId : undefined;
      if (!sessionId && !runId) return;

      const args = (exec?.arguments ?? exec?.args ?? {}) as Record<string, unknown>;
      const targetPath =
        typeof args['path'] === 'string'
          ? args['path']
          : typeof args['file_path'] === 'string'
            ? args['file_path']
            : null;
      const wsRoot = exec?.agent?.session?.header?.cwd ?? defaultRoot;
      const wsList = adapter.handleBootstrap(false).workspaces;
      const projectId = wsList.find((w) => w.root === wsRoot)?.scope.projectId ?? 'default';
      const nowIso = new Date().toISOString();
      const explicitCallKey = extractCallKey(exec);
      const startedAt = (explicitCallKey ? callStartedAtById.get(explicitCallKey) : undefined) ?? nowIso;
      if (explicitCallKey) callStartedAtById.delete(explicitCallKey);
      const status = result?.isError === true ? 'failed' : 'done';
      fallbackCallSeq += 1;
      const callId = explicitCallKey || `call_${fallbackCallSeq}`;
      const rawErr = result?.error ?? result?.value?.error;
      const errText =
        typeof rawErr === 'string'
          ? rawErr
          : rawErr instanceof Error
            ? rawErr.message
            : rawErr && typeof rawErr === 'object' && typeof (rawErr as { message?: unknown }).message === 'string'
              ? (rawErr as { message: string }).message
              : null;
      const stepError =
        errText
          ? { code: 'TOOL_ERROR', message: toBoundedHead(errText, 500) ?? { text: errText, truncated: false } }
          : null;

      if (toolName === 'read' || toolName === 'read_file' || toolName === 'view_file') {
        adapter.recordRunStep({
          runId,
          sessionId,
          workspaceRoot: wsRoot,
          projectId,
          step: {
            kind: 'read',
            callId,
            tool: toolName,
            status,
            startedAt,
            endedAt: nowIso,
            error: stepError,
            path: targetPath,
          },
        });
      } else if (toolName === 'write' || toolName === 'write_file' || toolName === 'edit' || toolName === 'edit_file') {
        adapter.recordRunStep({
          runId,
          sessionId,
          workspaceRoot: wsRoot,
          projectId,
          step: {
            kind: 'edit',
            callId,
            tool: toolName,
            status,
            startedAt,
            endedAt: nowIso,
            error: stepError,
            path: targetPath,
            lines: null,
          },
        });
      } else if (toolName === 'bash' || toolName === 'pwsh') {
        const cmd = typeof args['command'] === 'string' ? args['command'] : '';
        const exitCode =
          typeof result?.exitCode === 'number'
            ? result.exitCode
            : typeof result?.value?.exitCode === 'number'
              ? result.value.exitCode
              : result?.isError
                ? 1
                : 0;
        adapter.recordRunStep({
          runId,
          sessionId,
          workspaceRoot: wsRoot,
          projectId,
          step: {
            kind: 'command',
            callId,
            tool: toolName,
            status,
            startedAt,
            endedAt: nowIso,
            error: stepError,
            command: { text: cmd.slice(0, 500), truncated: cmd.length > 500 },
            exitCode,
            stdout: toBoundedTail(result?.stdout ?? result?.value?.stdout, 2000),
            stderr: toBoundedTail(result?.stderr ?? result?.value?.stderr, 2000),
          },
        });
      } else {
        adapter.recordRunStep({
          runId,
          sessionId,
          workspaceRoot: wsRoot,
          projectId,
          step: {
            kind: 'tool',
            callId,
            tool: toolName,
            status,
            startedAt,
            endedAt: nowIso,
            error: stepError,
            target: targetPath
              ? { text: targetPath.slice(0, 500), truncated: targetPath.length > 500 }
              : null,
          },
        });
      }
    });
    if (typeof offToolResult === 'function') unsubs.push(offToolResult);

    const normalizedPrefix = (config.routePrefix || '/workbench').replace(/\/+$/, '') || '/workbench';
    const offEntryUrl = ctxLike.on('webserver/entry-url', (baseUrl, entries) => {
      const normalizedBase = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
      const fullUrl = normalizedBase ? `${normalizedBase}${normalizedPrefix}/` : `${normalizedPrefix}/`;
      if (Array.isArray(entries) && !entries.some((e) => (e as { url?: string })?.url === fullUrl)) {
        (entries as Array<Record<string, unknown>>).push({
          label: 'dsh workbench',
          url: fullUrl,
          open: false,
        });
      }
    });
    if (typeof offEntryUrl === 'function') unsubs.push(offEntryUrl);
  }

  // 挂载到 DSH webServer（优先调用真实 DSH WebServer.register prefix 约定，并保留 registerRoute/.use 回退）
  const mountWebServer = (wsService: WebServerLike | undefined): void => {
    if (!wsService) return;
    const peerScopeVerifier: PeerScopeVerifier | undefined = wsService.verifyPeerScope
      ? (req) => wsService.verifyPeerScope!(req)
      : undefined;

    const normalizedPrefix = (config.routePrefix || '/workbench').replace(/\/+$/, '') || '/workbench';
    const runtime: WorkbenchHttpRuntime = {
      token,
      adapter,
      changeFeed,
      publicDir,
      host: '127.0.0.1',
      getBoundPort: () => 0,
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      routePrefix: normalizedPrefix,
      peerScopeVerifier,
      loadAssetAllowlist: createAssetAllowlistLoader(publicDir),
    };

    if (typeof wsService.register === 'function') {
      const disposeRoute = wsService.register({
        kind: 'prefix',
        path: normalizedPrefix,
        auth: 'anonymous',
        handler: (req, res) => handleWorkbenchHttpRequest(req, res, runtime).then(() => undefined),
      });
      if (typeof disposeRoute === 'function') {
        unsubs.push(disposeRoute);
      }
    } else if (typeof wsService.registerRoute === 'function') {
      wsService.registerRoute(runtime.routePrefix, (req, res) =>
        handleWorkbenchHttpRequest(req, res, runtime).then(() => undefined));
    } else if (typeof wsService.use === 'function') {
      wsService.use((req, res, next) =>
        handleWorkbenchHttpRequest(req, res, runtime).then((handled) => {
          if (!handled) next();
        }));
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
}

export * from './adapter-helpers.js';
export * from './adapter/archived-sessions.js';
export * from './adapter/skill-candidates.js';
export * from './adapter.js';
export * from './routes.js';
export * from './security.js';
export * from './sse.js';
export * from './trace-exporter.js';
