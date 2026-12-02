import type { IncomingMessage, ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return LOOPBACK_ADDRS.has(remoteAddress) || remoteAddress.startsWith('127.');
}

function normalizeHostAuthority(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isSameOriginRequest(req: IncomingMessage): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader) return true;
  const expectedHost = normalizeHostAuthority(hostHeader);

  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    if (origin === 'null') return false;
    try {
      const parsed = new URL(origin);
      if (parsed.host.toLowerCase() !== expectedHost) return false;
    } catch {
      return false;
    }
  }

  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.length > 0 && typeof origin !== 'string') {
    try {
      const parsed = new URL(referer);
      if (parsed.host.toLowerCase() !== expectedHost) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export interface RequestSecurityOptions {
  requireCsrfHeader?: boolean;
  allowNonLoopback?: boolean;
  authToken?: string;
}

export interface SecurityCheckResult {
  allowed: boolean;
  statusCode: number;
  reason?: string;
}

export function checkWorkbenchRequestSecurity(
  req: IncomingMessage,
  options: RequestSecurityOptions = {},
): SecurityCheckResult {
  if (!options.allowNonLoopback && !isLoopbackAddress(req.socket?.remoteAddress)) {
    return { allowed: false, statusCode: 403, reason: 'loopback address required' };
  }

  if (!isSameOriginRequest(req)) {
    return { allowed: false, statusCode: 403, reason: 'cross-origin request blocked' };
  }

  if (options.authToken) {
    const auth = req.headers.authorization;
    const headerToken = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    const cookieHeader = req.headers.cookie ?? '';
    const hasCookieToken = cookieHeader.split(';').some(c => c.trim().endsWith(`=${options.authToken}`));
    if (headerToken !== options.authToken && !hasCookieToken) {
      return { allowed: false, statusCode: 401, reason: 'unauthorized' };
    }
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && options.requireCsrfHeader !== false) {
    const marker = req.headers['x-workbench-request'];
    if (marker !== '1') {
      return { allowed: false, statusCode: 403, reason: 'missing x-workbench-request CSRF header' };
    }
  }

  return { allowed: true, statusCode: 200 };
}

export function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error('request body exceeds maxBytes'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('JSON body must be an object'), { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

/**
 * Safely resolve a static asset path beneath `clientDir` without path traversal or symlink escape.
 */
export async function resolveStaticAssetPath(clientDir: string, rawSubpath: string): Promise<string | null> {
  const realRoot = await realpath(resolve(clientDir)).catch(() => null);
  if (!realRoot) return null;
  const trimmed = rawSubpath.replace(/^\/+/, '');
  const rel = trimmed.length === 0 ? 'index.html' : trimmed;
  if (rel.includes('\0') || rel.includes('\\') || isAbsolute(rel)) return null;
  const normalized = normalize(rel);
  if (normalized === '..' || normalized.startsWith(`..${sep}`)) return null;
  const candidate = join(realRoot, normalized);
  const realCandidate = await realpath(candidate).catch(() => null);
  if (!realCandidate) return null;
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) return null;
  return realCandidate;
}
