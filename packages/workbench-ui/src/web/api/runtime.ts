/**
 * The api layer of one tab, made once outside React (foundation §3.4 rule 1): the token, the Host client,
 * the query cache and the change hub. `main.tsx` makes it from the document; tests make their own with a
 * scene `fetch` (`tests/web/helpers/scene-host.ts`).
 */
import type { QueryClient } from '@tanstack/react-query';
import { createChangeHub, type ChangeHub, type PageVisibility } from './change-hub.js';
import { streamConnector } from './change-stream.js';
import { createHostClient, workbenchIndexReader, type HostClient } from './client.js';
import { createQueryClient } from './query-client.js';
import { createTokenSource, readDocumentToken, type TokenSource } from './token.js';

export type ApiRuntime = { token: TokenSource; client: HostClient; queryClient: QueryClient; hub: ChangeHub };

export function createApiRuntime(options: {
  token: string | null;
  base?: string;
  fetch?: typeof fetch;
  visibility?: PageVisibility;
}): ApiRuntime {
  const base = options.base ?? '';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const token = createTokenSource(options.token, workbenchIndexReader(base, fetchImpl));
  const queryClient = createQueryClient();
  const hub = createChangeHub({
    queryClient,
    token,
    connect: streamConnector({ token, base, fetch: fetchImpl }),
    ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
  });
  return { token, client: createHostClient({ token, base, fetch: fetchImpl }), queryClient, hub };
}

/** The browser tab: the token of the served page and its visibility. */
export function createBrowserRuntime(doc: Document): ApiRuntime {
  return createApiRuntime({
    token: readDocumentToken(doc),
    visibility: {
      hidden: () => doc.visibilityState === 'hidden',
      listen(listener) {
        doc.addEventListener('visibilitychange', listener);
        return () => doc.removeEventListener('visibilitychange', listener);
      },
    },
  });
}
