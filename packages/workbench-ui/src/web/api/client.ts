/**
 * The typed Host client of the workbench (foundation §2.4) and the reply checks every reader shares. Only this
 * file and `change-stream.ts` call `fetch`.
 *
 * A call has three outcomes: the reply (HTTP 2xx and a body that is not `rejected`), a `RouteError` (the
 * Host answered with a refusal; the raw body is kept), or a `HostUnreachableError` (no answer at all, so a
 * write's outcome is unknown). A 403 reads the token again once from the small `/workbench/` page and
 * resends with the new token; an unchanged token keeps the 403 as a real refusal (foundation §2.3).
 */
import {
  BOOTSTRAP_SUFFIX, CORE_API_PREFIX, PLATFORM_TOKEN_HEADER, SETTINGS_API_PREFIX, WORKBENCH_PATH,
  type BootstrapResponse, type CoreRouteSuffix, type CoreScope,
} from '@dsh-workbench/workbench-contracts/host-http';
import type { TokenSource } from './token.js';

/** The raw route reply. Each route's success status is judged by the caller (`readyValue`, `committedValue`,
 * `acceptedReply`); a rejection carries `code`/`reason` and whatever else the Host sent (`current`, `detail`…). */
export type RouteReply = { status: string; value?: unknown; code?: string; reason?: string; [field: string]: unknown };

/** One refused call: an HTTP status that is not 2xx, a `rejected` body, or a status the caller does not
 * accept. `code` is the rejection code, the unaccepted status, or `http-<n>`; `rejection` is the raw body. */
export class RouteError extends Error {
  constructor(
    readonly route: string,
    readonly code: string,
    readonly reason: string,
    readonly httpStatus: number | null = null,
    readonly rejection: Readonly<Record<string, unknown>> | null = null,
  ) {
    super(`${route} failed: ${code}${reason === '' ? '' : `: ${reason}`}`);
    this.name = 'RouteError';
  }
}

/** The Host did not answer (closed, restarting, the connection dropped). Not a `RouteError`, so the
 * failure-text tables keep their "outcome unknown" wording for it. */
export class HostUnreachableError extends Error {
  constructor(readonly route: string, cause: unknown) {
    super(`${route}: the Host did not answer`, { cause });
    this.name = 'HostUnreachableError';
  }
}

/** E3-2 ruling item 1: a read reply is usable only at `status: 'ready'`. */
export function readyValue<T>(reply: RouteReply, route: string): T {
  return acceptedReply(reply, route, ['ready']).value as T;
}

/** E3-2 ruling item 7: a write succeeded only at `status: 'committed'`. */
export function committedValue<T>(reply: RouteReply, route: string): T {
  return acceptedReply(reply, route, ['committed']).value as T;
}

/** Other success statuses (`queued`, `released`…): the reply when its status is one of `accept`. */
export function acceptedReply(reply: RouteReply, route: string, accept: readonly string[]): RouteReply {
  if (accept.includes(reply.status)) return reply;
  throw new RouteError(route, reply.code || reply.status || 'no status', reply.reason ?? '', null, reply);
}

/** A graph write carries `{scope, request:{input, meta}}`; the pin is a real read, never a guessed revision. */
export type GraphWriteRequest = {
  input: unknown;
  meta: { requestId: string; expected: readonly { ref: unknown; revision: number }[] };
};

/** The Host settings route names (`POST /api/real/settings/<route>`); the Settings page package narrows this
 * when it moves the settings DTOs into contracts (ruling 2, C2). */
export type SettingsRouteSuffix = string;

/** The three route calls the view-model's own read/write helpers make (`line-shared.ts`, `settings.ts`).
 * Both the old client and `HostClient` satisfy it. */
export type RouteClient = {
  post(route: string, scope: CoreScope, input: unknown): Promise<RouteReply>;
  write(route: string, scope: CoreScope, request: GraphWriteRequest): Promise<RouteReply>;
  settings(route: string, input: unknown): Promise<RouteReply>;
};

export type HostClient = {
  post(route: CoreRouteSuffix, scope: CoreScope, input: unknown, signal?: AbortSignal): Promise<RouteReply>;
  write(route: CoreRouteSuffix, scope: CoreScope, request: GraphWriteRequest, signal?: AbortSignal): Promise<RouteReply>;
  settings(route: SettingsRouteSuffix, input: unknown, signal?: AbortSignal): Promise<RouteReply>;
  bootstrap(signal?: AbortSignal): Promise<BootstrapResponse>;
};

/** `base` is '' in the browser (same-origin relative); Node tests pass the Host origin without a trailing
 * slash, because a Node `fetch` refuses a relative URL. */
export function createHostClient(options: { token: TokenSource; base?: string; fetch?: typeof fetch }): HostClient {
  const base = options.base ?? '';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const tokens = options.token;

  async function reach(route: string, send: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
    try {
      return await send();
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new HostUnreachableError(route, error);
    }
  }

  async function call(route: string, path: string, body: string | null, signal?: AbortSignal): Promise<RouteReply> {
    const send = (token: string | null) => () => fetchImpl(`${base}${path}`, {
      method: body === null ? 'GET' : 'POST',
      headers: {
        ...(body === null ? {} : { 'content-type': 'application/json' }),
        ...(token === null ? {} : { [PLATFORM_TOKEN_HEADER]: token }),
      },
      ...(body === null ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });
    const token = tokens.current();
    let response = await reach(route, send(token), signal);
    if (response.status === 403) {
      const fresh = await tokens.refresh();
      if (fresh !== null && fresh !== token) response = await reach(route, send(fresh), signal);
    }
    let reply: RouteReply;
    try {
      reply = await response.json() as RouteReply;
    } catch (error) {
      if (signal?.aborted === true || !(error instanceof SyntaxError)) throw new HostUnreachableError(route, error);
      throw new RouteError(route, `http-${response.status}`, 'the Host answer is not JSON', response.status);
    }
    if (!response.ok || reply.status === 'rejected') {
      throw new RouteError(route, reply.code ?? `http-${response.status}`, reply.reason ?? 'the Host rejected the request',
        response.status, reply);
    }
    return reply;
  }

  return {
    post: (route, scope, input, signal) =>
      call(route, `${CORE_API_PREFIX}${route}`, JSON.stringify({ scope, input }), signal),
    write: (route, scope, request, signal) =>
      call(route, `${CORE_API_PREFIX}${route}`, JSON.stringify({ scope, request }), signal),
    settings: (route, input, signal) => call(route, `${SETTINGS_API_PREFIX}${route}`, JSON.stringify(input), signal),
    bootstrap: async signal =>
      await call(BOOTSTRAP_SUFFIX, `${CORE_API_PREFIX}${BOOTSTRAP_SUFFIX}`, null, signal) as unknown as BootstrapResponse,
  };
}

/** The page text `TokenSource.refresh` reads the token from: the small `/workbench/` index (under 1 KB),
 * never a whole board. */
export function workbenchIndexReader(base = '', fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
  return async (): Promise<string> => await (await fetchImpl(`${base}${WORKBENCH_PATH}`)).text();
}
