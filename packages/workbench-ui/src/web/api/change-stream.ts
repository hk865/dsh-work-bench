/**
 * One connection of the change stream `GET /api/real/core/changes` (foundation §3.1, §3.4), read with `fetch`
 * because `EventSource` cannot carry the token header. Frames are parsed whole (`event`, `id` and the one-line
 * JSON `data`); the caller keeps the last `id` and passes it back as `last-event-id` on the next connection.
 * A 2xx answer opens the connection before any frame; a 403 reads the token again once (§2.3); a 429 ends it
 * as `too_many_pages` and keeps the token. The change hub decides when to connect again.
 */
import {
  CHANGES_SUFFIX, CORE_API_PREFIX, LAST_EVENT_ID_HEADER, PLATFORM_TOKEN_HEADER,
} from '@dsh-workbench/workbench-contracts/host-http';
import type { TokenSource } from './token.js';

export type StreamFrame = { name: string; id: string | null; data: unknown };

/** How a connection ended: the Host closed it or the read failed (`closed`), the Host refused it for too
 * many open pages (`too_many_pages`), or refused it otherwise (`refused`). */
export type StreamEnd = 'closed' | 'too_many_pages' | 'refused';

export type StreamHandlers = { onOpen(): void; onFrame(frame: StreamFrame): void };

export type ConnectStream = (lastEventId: string | null, signal: AbortSignal, handlers: StreamHandlers) => Promise<StreamEnd>;

/** One SSE block (`server.ts` writes `\n\n`-separated blocks); comments (heartbeats) and nameless blocks are
 * `null`. `data` that is not JSON is `null`, which the hub treats as "read everything". */
export function parseFrame(block: string): StreamFrame | null {
  let name = '';
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? '' : line.slice(colon + 1);
    const value = raw.startsWith(' ') ? raw.slice(1) : raw;
    if (field === 'event') name = value;
    else if (field === 'id') id = value;
    else if (field === 'data') data.push(value);
  }
  if (name === '') return null;
  let parsed: unknown = null;
  try { parsed = data.length === 0 ? null : JSON.parse(data.join('\n')); } catch { parsed = null; }
  return { name, id, data: parsed };
}

async function pump(body: ReadableStream<Uint8Array>, onFrame: (frame: StreamFrame) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return;
    buffer += decoder.decode(chunk.value, { stream: true });
    for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
      const frame = parseFrame(buffer.slice(0, at));
      buffer = buffer.slice(at + 2);
      if (frame !== null) onFrame(frame);
    }
  }
}

export function streamConnector(options: { token: TokenSource; base?: string; fetch?: typeof fetch }): ConnectStream {
  const url = `${options.base ?? ''}${CORE_API_PREFIX}${CHANGES_SUFFIX}`;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  return async (lastEventId, signal, handlers) => {
    const send = (token: string | null) => fetchImpl(url, {
      method: 'GET',
      signal,
      headers: {
        ...(token === null ? {} : { [PLATFORM_TOKEN_HEADER]: token }),
        ...(lastEventId === null ? {} : { [LAST_EVENT_ID_HEADER]: lastEventId }),
      },
    });
    try {
      const token = options.token.current();
      let response = await send(token);
      if (response.status === 403) {
        const fresh = await options.token.refresh();
        if (fresh !== null && fresh !== token) response = await send(fresh);
      }
      if (!response.ok || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        return response.status === 429 ? 'too_many_pages' : 'refused';
      }
      handlers.onOpen();
      await pump(response.body, handlers.onFrame);
    } catch {
      // A failed read is the same page condition as the Host closing the stream.
    }
    return 'closed';
  };
}
