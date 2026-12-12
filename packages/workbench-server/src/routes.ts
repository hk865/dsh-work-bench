/**
 * M4 HTTP 路由分发器与独立运行服务器。
 *
 * 同时支持：
 * 1. 挂载到外部 DSH `webServer`（自定义路径前缀，默认 `/workbench`）；
 * 2. 通过 `startStandaloneWorkbenchServer` 启动仅监听 `127.0.0.1` 的独立 HTTP+SSE 服务（用于离线演示、端到端测试与无主程序模式）。
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkbenchHostAdapter, type WorkbenchHostAdapterOptions } from './adapter.js';
import {
  BOOTSTRAP_SUFFIX,
  CHANGES_SUFFIX,
  CORE_API_PREFIX,
  SETTINGS_API_PREFIX,
  WORKBENCH_PAGES,
  WORKBENCH_PATH,
} from '@dsh-workbench/workbench-contracts/host-http';
import {
  BodyParseError,
  BodyTooLargeError,
  DEFAULT_MAX_BODY_BYTES,
  isLoopbackHostAllowed,
  isLoopbackRemoteAddress,
  isSameOriginAllowed,
  readAllowedWebAsset,
  readJsonBody,
  renderWorkbenchIndexHtml,
  sendBufferResponse,
  sendJsonResponse,
  verifyPlatformToken,
  webAssetNamesOf,
  type PeerScopeVerifier,
} from './security.js';
import { WorkbenchChangeFeed, type WorkbenchChangeFeedOptions } from './sse.js';

const WEB_ROUTES: ReadonlySet<string> = new Set(WORKBENCH_PAGES.map((p) => p.route));
const LEGACY_REDIRECTS: ReadonlyMap<string, string> = new Map([
  ...WORKBENCH_PAGES.map((p): [string, string] => [p.legacyFile, p.route]),
  ['Phone.dc.html', 'main'],
]);

/** 工作台的内联 SVG favicon：与 `src/web/index.html` 中 data URI 解码后的图形完全一致。 */
export const WORKBENCH_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#111111"/><rect x="7" y="9" width="18" height="3" rx="1.5" fill="#ffffff"/><rect x="7" y="15" width="12" height="3" rx="1.5" fill="#ffffff"/><rect x="7" y="21" width="18" height="3" rx="1.5" fill="#ffffff"/></svg>';

/** 浏览器默认探测的图标路径（站点根，不在 `/workbench` 前缀内）。 */
const ROOT_FAVICON_PATH = '/favicon.ico';

/** 发送 favicon：GET/HEAD 共用的 200 响应，只短缓存一小时。 */
function sendFaviconResponse(res: ServerResponse): void {
  sendBufferResponse(res, 200, 'image/svg+xml', WORKBENCH_FAVICON_SVG, 'public, max-age=3600');
}

/** 解析编译后或源码态下的前端 Vite 构建目录（`dist/client`）。 */
export function resolveDefaultPublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, './client'),
    path.resolve(here, '../dist/client'),
    path.resolve(here, './web'),
    path.resolve(here, '../dist/web'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0]!;
}

/** HTTP 运行时依赖集合。 */
export interface WorkbenchHttpRuntime {
  token: string;
  adapter: WorkbenchHostAdapter;
  changeFeed: WorkbenchChangeFeed;
  publicDir: string;
  host: string;
  getBoundPort: () => number;
  maxBodyBytes: number;
  routePrefix: string;
  peerScopeVerifier?: PeerScopeVerifier;
  loadAssetAllowlist: () => Promise<ReadonlySet<string>>;
}

/** 创建可复用的前端构建产物 manifest 白名单加载器（按首次读取缓存）。 */
export function createAssetAllowlistLoader(publicDir: string): () => Promise<ReadonlySet<string>> {
  let cached: Promise<ReadonlySet<string>> | undefined;
  return () => {
    cached ??= readFile(path.join(publicDir, '.vite', 'manifest.json'), 'utf8')
      .then(webAssetNamesOf)
      .catch(() => new Set<string>());
    return cached;
  };
}

/** 将请求路径与前缀做标准化裁剪（兼容自定义 `routePrefix`）。 */
function normalizePathname(rawUrl: string | undefined, hostHeader: string | undefined): URL {
  const host = hostHeader || '127.0.0.1';
  return new URL(rawUrl || '/', `http://${host}`);
}

/**
 * 处理单个进入 Workbench HTTP 边界的请求；若路径不属于该模块前缀则返回 `false`。
 */
export async function handleWorkbenchHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: WorkbenchHttpRuntime,
): Promise<boolean> {
  const url = normalizePathname(req.url, req.headers.host);
  const prefixNoSlash = runtime.routePrefix.replace(/\/+$/, '') || '/workbench';
  const prefixWithSlash = `${prefixNoSlash}/`;

  // 快速判断路径归属，避免抢占宿主 DSH `/api/*` 或其他插件路由
  if (url.pathname !== prefixNoSlash && !url.pathname.startsWith(prefixWithSlash)) {
    return false;
  }

  // 真实网络连接回环边界与宿主 PeerScope 校验：非回环直连若无合法 Peer 鉴权一律拒绝（避免 HTML 泄露 token）
  const remoteAddress = req.socket?.remoteAddress;
  if (remoteAddress !== undefined && !isLoopbackRemoteAddress(remoteAddress)) {
    const peerOk = runtime.peerScopeVerifier ? await runtime.peerScopeVerifier(req) : false;
    if (!peerOk) {
      sendJsonResponse(res, 403, {
        status: 'rejected',
        code: 'forbidden',
        reason: '已拒绝非本机回环来源访问工作台资源',
      });
      return true;
    }
  }

  // 回环 Host 与同源校验（仅独立监听或启用端口检查时校验端口）
  const boundPort = runtime.getBoundPort();
  if (!isLoopbackHostAllowed(req.headers.host, runtime.host, boundPort)) {
    sendJsonResponse(res, 403, {
      status: 'rejected',
      code: 'forbidden',
      reason: '请求的 Host 不符合本地回环监听边界',
    });
    return true;
  }
  if (!isSameOriginAllowed(req, runtime.host, boundPort)) {
    sendJsonResponse(res, 403, {
      status: 'rejected',
      code: 'forbidden',
      reason: '已拒绝跨源访问工作台资源',
    });
    return true;
  }

  // 把自定义前缀统一映射到规范 `/workbench/...` 后缀
  const canonicalPath =
    url.pathname === prefixNoSlash
      ? WORKBENCH_PATH
      : `${WORKBENCH_PATH}${url.pathname.slice(prefixWithSlash.length)}`;
  const method = (req.method || 'GET').toUpperCase();

  // 1. 静态入口 & SPA 路由回退（若宿主注入 peerScopeVerifier，入口 HTML 也必须校验 PeerScope）
  if (canonicalPath === WORKBENCH_PATH) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: '请使用 GET 访问工作台页面' });
      return true;
    }
    if (runtime.peerScopeVerifier) {
      const peerOk = await runtime.peerScopeVerifier(req);
      if (!peerOk) {
        sendJsonResponse(res, 403, {
          status: 'rejected',
          code: 'forbidden',
          reason: '宿主 Peer 鉴权未通过，禁止下发工作台入口',
        });
        return true;
      }
    }
    try {
      const html = await renderWorkbenchIndexHtml(runtime.publicDir, runtime.token);
      sendBufferResponse(res, 200, 'text/html; charset=utf-8', html, 'no-store');
    } catch {
      sendJsonResponse(res, 503, {
        status: 'rejected',
        code: 'unavailable',
        reason: '工作台前端构建产物缺失（请先执行 pnpm build）',
      });
    }
    return true;
  }

  // 2. Bootstrap GET
  if (canonicalPath === `${CORE_API_PREFIX}${BOOTSTRAP_SUFFIX}`) {
    if (method !== 'GET') {
      sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: 'bootstrap 仅支持 GET' });
      return true;
    }
    const tokenOk = await verifyPlatformToken(req, runtime.token, runtime.peerScopeVerifier);
    if (!tokenOk) {
      sendJsonResponse(res, 403, {
        status: 'rejected',
        code: 'invalid_token',
        reason: '平台令牌缺失或已失效，请刷新页面',
      });
      return true;
    }
    sendJsonResponse(res, 200, runtime.adapter.handleBootstrap(true));
    return true;
  }

  // 3. SSE Changes 流
  if (canonicalPath === `${CORE_API_PREFIX}${CHANGES_SUFFIX}`) {
    if (method !== 'GET') {
      sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: 'changes 仅支持 GET' });
      return true;
    }
    const tokenOk = await verifyPlatformToken(req, runtime.token, runtime.peerScopeVerifier);
    if (!tokenOk) {
      sendJsonResponse(res, 403, {
        status: 'rejected',
        code: 'invalid_token',
        reason: '平台令牌缺失或已失效，请刷新页面',
      });
      return true;
    }
    await runtime.changeFeed.handleSseRequest(req, res);
    return true;
  }

  // 4. Core POST API
  if (canonicalPath.startsWith(CORE_API_PREFIX)) {
    if (method !== 'POST') {
      sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: '核心 API 仅支持 POST' });
      return true;
    }
    const tokenOk = await verifyPlatformToken(req, runtime.token, runtime.peerScopeVerifier);
    if (!tokenOk) {
      sendJsonResponse(res, 403, {
        status: 'rejected',
        code: 'invalid_token',
        reason: '平台令牌缺失或已失效，请刷新页面',
      });
      return true;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, runtime.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJsonResponse(res, 413, { status: 'rejected', code: 'capacity', reason: err.message }, true);
      } else if (err instanceof BodyParseError) {
        sendJsonResponse(res, 400, { status: 'rejected', code: 'invalid', reason: err.message });
      } else {
        sendJsonResponse(res, 400, { status: 'rejected', code: 'invalid', reason: '读取请求体失败' });
      }
      return true;
    }

    const suffix = canonicalPath.slice(CORE_API_PREFIX.length);
    try {
      const reply = await runtime.adapter.handleCorePost(suffix, body);
      sendJsonResponse(res, reply.httpStatus, reply.body);
    } catch (err) {
      sendJsonResponse(res, 500, {
        status: 'rejected',
        code: 'unavailable',
        reason: err instanceof Error ? err.message : '宿主执行路由异常',
      });
    }
    return true;
  }

  // 5. Settings POST API
  if (canonicalPath.startsWith(SETTINGS_API_PREFIX)) {
    if (method !== 'POST') {
      sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: '设置 API 仅支持 POST' });
      return true;
    }
    const tokenOk = await verifyPlatformToken(req, runtime.token, runtime.peerScopeVerifier);
    if (!tokenOk) {
      sendJsonResponse(res, 403, {
        status: 'rejected',
        code: 'invalid_token',
        reason: '平台令牌缺失或已失效，请刷新页面',
      });
      return true;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, runtime.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJsonResponse(res, 413, { status: 'rejected', code: 'capacity', reason: err.message });
      } else {
        sendJsonResponse(res, 400, {
          status: 'rejected',
          code: 'invalid',
          reason: err instanceof Error ? err.message : '请求体不是合法的 JSON',
        });
      }
      return true;
    }

    const suffix = canonicalPath.slice(SETTINGS_API_PREFIX.length);
    try {
      const reply = await runtime.adapter.handleSettingsPost(suffix, body);
      sendJsonResponse(res, reply.httpStatus, reply.body);
    } catch (err) {
      sendJsonResponse(res, 500, {
        status: 'rejected',
        code: 'unavailable',
        reason: err instanceof Error ? err.message : '设置路由执行异常',
      });
    }
    return true;
  }

  // 6. 静态资源、SPA 子页面与旧页面 302 跳转
  const tail = canonicalPath.slice(WORKBENCH_PATH.length);
  if (method !== 'GET' && method !== 'HEAD') {
    sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: '静态资源仅支持 GET' });
    return true;
  }

  // 浏览器对入口页同目录 favicon 的探测：回同一枚内联 SVG，不再落进“未知工作台路径”
  if (tail === 'favicon.ico') {
    sendFaviconResponse(res);
    return true;
  }

  if (tail.startsWith('assets/')) {
    const allowlist = await runtime.loadAssetAllowlist();
    const asset = await readAllowedWebAsset(runtime.publicDir, tail, allowlist);
    if (!asset) {
      sendJsonResponse(res, 404, { status: 'rejected', code: 'not_found', reason: '未找到受信任前端资源' });
      return true;
    }
    sendBufferResponse(
      res,
      200,
      asset.contentType,
      asset.body,
      'public, max-age=31536000, immutable',
    );
    return true;
  }

  if (WEB_ROUTES.has(tail)) {
    try {
      const html = await renderWorkbenchIndexHtml(runtime.publicDir, runtime.token);
      sendBufferResponse(res, 200, 'text/html; charset=utf-8', html, 'no-store');
    } catch {
      sendJsonResponse(res, 503, { status: 'rejected', code: 'unavailable', reason: '工作台前端构建产物缺失' });
    }
    return true;
  }

  const legacyTarget = LEGACY_REDIRECTS.get(tail);
  if (legacyTarget !== undefined) {
    res.writeHead(302, {
      location: `${prefixWithSlash}${legacyTarget}${url.search}`,
      'content-length': 0,
      'cache-control': 'no-store',
    });
    res.end();
    return true;
  }

  sendJsonResponse(res, 404, { status: 'rejected', code: 'not_found', reason: `未知工作台路径 ${tail}` });
  return true;
}

export interface StandaloneServerOptions extends WorkbenchHostAdapterOptions {
  host?: string;
  port?: number;
  token?: string;
  /** Built static SPA directory (preferred over `publicDir`). */
  webDir?: string;
  /** Legacy alias for `webDir`. */
  publicDir?: string;
  maxBodyBytes?: number;
  routePrefix?: string;
  sseOptions?: WorkbenchChangeFeedOptions;
  adapter?: WorkbenchHostAdapter;
  changeFeed?: WorkbenchChangeFeed;
}

export interface StandaloneWorkbenchServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly adapter: WorkbenchHostAdapter;
  readonly changeFeed: WorkbenchChangeFeed;
  close(): Promise<void>;
}

/**
 * 启动独立工作台 HTTP + SSE 服务器，默认仅绑定 `127.0.0.1` 回环地址。
 */
export async function startStandaloneWorkbenchServer(
  options: StandaloneServerOptions = {},
): Promise<StandaloneWorkbenchServer> {
  const host = options.host ?? '127.0.0.1';
  const token = options.token ?? randomBytes(24).toString('hex');
  const publicDir = options.webDir ?? options.publicDir ?? resolveDefaultPublicDir();
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const routePrefix = options.routePrefix ?? '/workbench';

  const changeFeed = options.changeFeed ?? new WorkbenchChangeFeed(options.sseOptions);
  const adapter =
    options.adapter ??
    new WorkbenchHostAdapter({
      ...options,
      changeFeed,
    });

  let boundPort = options.port ?? 0;
  let closing = false;
  const loadAssetAllowlist = createAssetAllowlistLoader(publicDir);

  const runtime: WorkbenchHttpRuntime = {
    token,
    adapter,
    changeFeed,
    publicDir,
    host,
    getBoundPort: () => boundPort,
    maxBodyBytes,
    routePrefix,
    loadAssetAllowlist,
  };

  const server = createServer((req, res) => {
    if (closing) {
      sendJsonResponse(res, 503, { status: 'rejected', code: 'unavailable', reason: '工作台服务正在关闭' });
      return;
    }
    void handleWorkbenchHttpRequest(req, res, runtime).then((handled) => {
      if (handled || res.writableEnded) return;
      // 站点根 /favicon.ico 不在工作台前缀内，但浏览器每次加载都会探测；同样回内联 SVG，避免日志里反复出现 404。
      // 若用户把 `routePrefix` 配成 '/favicon.ico'，该路径会先被 handleWorkbenchHttpRequest 当作工作台入口处理
      // （返回入口 HTML），这里不会覆盖用户显式配置；其余自定义前缀下站点根 favicon 仍由本分支兜底。
      if (normalizePathname(req.url, req.headers.host).pathname === ROOT_FAVICON_PATH) {
        const method = (req.method || 'GET').toUpperCase();
        if (method === 'GET' || method === 'HEAD') {
          sendFaviconResponse(res);
        } else {
          sendJsonResponse(res, 405, { status: 'rejected', code: 'invalid', reason: '静态资源仅支持 GET' });
        }
        return;
      }
      sendJsonResponse(res, 404, {
        status: 'rejected',
        code: 'not_found',
        reason: `路径不在 ${runtime.routePrefix.replace(/\/+$/, '') || '/workbench'} 前缀内`,
      });
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', rejectPromise);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolvePromise();
    });
  });

  const url = `http://${host}:${boundPort}${WORKBENCH_PATH}`;

  const close = async (): Promise<void> => {
    closing = true;
    changeFeed.closeAll();
    server.closeAllConnections?.();
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
    });
  };

  return {
    server,
    host,
    port: boundPort,
    url,
    token,
    adapter,
    changeFeed,
    close,
  };
}
