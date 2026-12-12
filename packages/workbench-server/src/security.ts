/**
 * HTTP 安全边界与静态资源守卫模块。
 *
 * 负责：
 * 1. 回环地址 Host 与同源 Origin / Sec-Fetch-Site 校验；
 * 2. 基于 crypto.timingSafeEqual 的临时实例令牌与可选 DSH PeerScope 校验；
 * 3. 带 1 MiB 上限的 JSON 请求体读取；
 * 4. Vite `.vite/manifest.json` 静态资源白名单解析、realpath 路径越界防护与 HTML 令牌注入。
 */
import { timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as path from 'node:path';
import { PLATFORM_TOKEN_HEADER, PLATFORM_TOKEN_PLACEHOLDER } from '@dsh-workbench/workbench-contracts/host-http';

/** 默认请求体大小上限：1 MiB。 */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** 仅允许通过白名单提供的静态资源 MIME 类型。 */
export const WEB_ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/** 公共安全响应头。 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/** 请求体超过 1 MiB 时抛出的错误。 */
export class BodyTooLargeError extends Error {
  constructor(message = '请求体超过 1 MiB 上限') {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}

/** 请求体非合法 JSON 时抛出的错误。 */
export class BodyParseError extends Error {
  constructor(message = '请求体不是合法的 JSON') {
    super(message);
    this.name = 'BodyParseError';
  }
}

/** Vite manifest 条目结构（仅提取前端资源文件清单所需字段）。 */
interface ViteManifestEntry {
  file?: string;
  css?: string[];
  assets?: string[];
}

/** 可选的外部宿主鉴权钩子（用于在 Cordis webServer 中验证 DSH PeerScope）。 */
export type PeerScopeVerifier = (req: IncomingMessage) => boolean | Promise<boolean>;

/** 归一化主机名（去除 IPv6 方括号与小写化）。 */
function normalizeHostname(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

/** 判断主机名是否为本机回环地址。 */
export function isLoopbackHostname(hostname: string): boolean {
  const name = normalizeHostname(hostname);
  return name === '127.0.0.1' || name === '::1' || name === 'localhost';
}

/** 判断 TCP Socket 对端 IP 是否为真实本机回环地址（防止 Host 头伪造绕过）。 */
export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const addr = remoteAddress.trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** 解析 Host 或 Origin 中的主机名与端口。 */
function parseHostPort(hostHeader: string): { hostname: string; port: string } | null {
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    return { hostname: normalizeHostname(parsed.hostname), port: parsed.port };
  } catch {
    return null;
  }
}

/**
 * 校验请求的 `Host` 头：必须为回环主机（127.0.0.1 / ::1 / localhost），
 * 且当绑定端口已知（> 0）时端口必须匹配。
 */
export function isLoopbackHostAllowed(
  hostHeader: string | undefined,
  expectedHost = '127.0.0.1',
  boundPort = 0,
): boolean {
  if (!hostHeader) return false;
  const parsed = parseHostPort(hostHeader);
  if (!parsed) return false;
  const expectedNorm = normalizeHostname(expectedHost);
  if (!isLoopbackHostname(parsed.hostname) && parsed.hostname !== expectedNorm) {
    return false;
  }
  if (boundPort > 0 && parsed.port !== String(boundPort)) {
    return false;
  }
  return true;
}

/**
 * 校验同源边界：
 * - 若存在 `Sec-Fetch-Site` 且为 `cross-site`，直接拒绝；
 * - 若存在 `Origin`，必须为 `http:` 协议且其 host 匹配回环 Host 与端口。
 */
export function isSameOriginAllowed(
  req: IncomingMessage,
  expectedHost = '127.0.0.1',
  boundPort = 0,
): boolean {
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    return false;
  }
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const hostHdr = req.headers.host;
    if (typeof hostHdr === 'string' && boundPort <= 0) {
      const target = parseHostPort(hostHdr);
      if (target && target.port && target.port !== port) return false;
    }
    if (boundPort > 0 && port !== String(boundPort)) {
      return false;
    }
    const hostname = normalizeHostname(parsed.hostname);
    return isLoopbackHostname(hostname) || hostname === normalizeHostname(expectedHost);
  } catch {
    return false;
  }
}

/**
 * 使用常量时间比较校验 `x-platform-token` 请求头，并可选结合 DSH PeerScope 校验。
 */
export async function verifyPlatformToken(
  req: IncomingMessage,
  expectedToken: string,
  peerScopeVerifier?: PeerScopeVerifier,
): Promise<boolean> {
  if (peerScopeVerifier) {
    const peerOk = await peerScopeVerifier(req);
    if (!peerOk) return false;
  }
  const headerVal = req.headers[PLATFORM_TOKEN_HEADER];
  if (typeof headerVal !== 'string' || headerVal.length === 0) return false;
  const actualBuf = Buffer.from(headerVal, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.byteLength !== expectedBuf.byteLength) {
    // 仍执行一次等长 timingSafeEqual，避免通过耗时泄露长度信息
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

/** 发送带安全响应头的 JSON 响应。 */
export function sendJsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  closeConnection = false,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(closeConnection ? { connection: 'close' } : {}),
  });
  res.end(body);
}

/** 发送带安全响应头的文本或二进制静态响应。 */
export function sendBufferResponse(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  cacheControl: string,
): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': buf.byteLength,
    'cache-control': cacheControl,
  });
  res.end(buf);
}

/**
 * 读取并解析不超过 `maxBytes` 字节的 JSON 请求体。
 * 空请求体按 `{}` 解析（若显式要求非空对象由上层校验）。
 */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> {
  const rawLen = req.headers['content-length'];
  if (typeof rawLen === 'string') {
    const declared = Number.parseInt(rawLen, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new BodyTooLargeError(`请求体超过 ${maxBytes} 字节上限`);
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  return await new Promise<unknown>((resolvePromise, reject) => {
    let settled = false;
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.resume();
        finishReject(new BodyTooLargeError(`请求体超过 ${maxBytes} 字节上限`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new BodyParseError('请求体不是合法的 JSON'));
      }
    });

    req.on('error', (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
  });
}

/**
 * 从 Vite `.vite/manifest.json` 文本中提取所有允许对外提供访问的资源相对路径集合。
 * `.vite/manifest.json` 本身不在白名单内。
 */
export function webAssetNamesOf(manifestText: string): ReadonlySet<string> {
  const names = new Set<string>();
  const parsed = JSON.parse(manifestText) as Record<string, ViteManifestEntry>;
  for (const entry of Object.values(parsed)) {
    const candidates = [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])].filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    for (const rel of candidates) {
      const normalized = rel.replace(/^\/+/, '');
      names.add(normalized);
      if (normalized.endsWith('.js') || normalized.endsWith('.css')) {
        names.add(`${normalized}.map`);
      }
    }
  }
  return names;
}

/**
 * 安全解析并读取 Vite 产物目录下的静态资源文件：
 * - 严格校验文件名属于 `.vite/manifest.json` 白名单；
 * - 使用 `fs.realpathSync` 确认真实路径严格位于 `publicDir` 内，防止符号链接或 `..` 穿越。
 */
export async function readAllowedWebAsset(
  publicDir: string,
  assetRelPath: string,
  allowlist: ReadonlySet<string>,
): Promise<{ contentType: string; body: Buffer } | null> {
  const cleaned = assetRelPath.replace(/^\/+/, '');
  if (
    cleaned.length === 0 ||
    cleaned.includes('\\') ||
    cleaned.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
  ) {
    return null;
  }
  if (!allowlist.has(cleaned)) {
    return null;
  }
  const ext = path.posix.extname(cleaned).toLowerCase();
  const contentType = WEB_ASSET_CONTENT_TYPES[ext];
  if (!contentType) {
    return null;
  }

  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = realpathSync(publicDir);
    targetReal = realpathSync(path.resolve(rootReal, cleaned));
  } catch {
    return null;
  }

  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  if (targetReal !== rootReal && !targetReal.startsWith(rootWithSep)) {
    return null;
  }

  try {
    const body = await readFile(targetReal);
    return { contentType, body };
  } catch {
    return null;
  }
}

/**
 * 加载 `dist/client/index.html` 并把占位符 `__PLATFORM_TOKEN__` 替换为当前实例令牌。
 */
export async function renderWorkbenchIndexHtml(publicDir: string, token: string): Promise<string> {
  const html = await readFile(path.join(publicDir, 'index.html'), 'utf8');
  return html.split(PLATFORM_TOKEN_PLACEHOLDER).join(token);
}
