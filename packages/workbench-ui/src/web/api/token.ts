/**
 * The local platform token (foundation §2.3). The Host writes it into `<meta name="platform-token">` of every
 * page it serves; a request carries it only in the `x-platform-token` header, never in a URL or a log. A Host
 * restart serves a new token: a 403 reads it again once from the small `/workbench/` page (`refresh`), and a
 * changed token tells the change hub to read everything again.
 */
import { PLATFORM_TOKEN_META_NAME } from '@dsh-workbench/workbench-contracts/host-http';

/** The token of the loaded document; a missing or empty content is `null`, never an empty header. */
export function readDocumentToken(doc: Pick<Document, 'querySelector'>): string | null {
  const content = doc.querySelector(`meta[name="${PLATFORM_TOKEN_META_NAME}"]`)?.getAttribute('content') ?? null;
  return content === '' ? null : content;
}

/** The same meta read from fetched page text (no DOM parser needed, so Node tests share it). */
export function readTokenText(pageText: string): string | null {
  for (const match of pageText.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const name = /\bname\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (name !== PLATFORM_TOKEN_META_NAME) continue;
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? null;
    return content === '' ? null : content;
  }
  return null;
}

export type TokenSource = {
  current(): string | null;
  /** Read the token again; the new token (possibly unchanged), or `null` when it cannot be read. Calls made
   * while one read is in flight share it. */
  refresh(): Promise<string | null>;
  /** Called with the new token when a refresh finds a different one. */
  onChange(listener: (token: string) => void): () => void;
};

export function createTokenSource(initial: string | null, fetchPage: () => Promise<string>): TokenSource {
  let token = initial;
  let pending: Promise<string | null> | null = null;
  const listeners = new Set<(token: string) => void>();

  async function load(): Promise<string | null> {
    let fresh: string | null;
    try {
      fresh = readTokenText(await fetchPage());
    } catch {
      return null;
    }
    if (fresh !== null && fresh !== token) {
      token = fresh;
      for (const listener of [...listeners]) listener(fresh);
    }
    return fresh;
  }

  return {
    current: () => token,
    refresh() {
      pending ??= load().finally(() => { pending = null; });
      return pending;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
