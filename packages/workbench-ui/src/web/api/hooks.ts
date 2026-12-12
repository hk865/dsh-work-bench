/**
 * The React side of the api layer (foundation §3.8): the provider, the read hooks (each read is one cached
 * query; freshness comes from the change hub) and the write hooks (a success reads that project again).
 * Pages never call `fetch` or the client directly outside these hooks and their `queries.ts`/`actions.ts`.
 */
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from 'react';
import {
  hashKey, QueryClientProvider, useMutation, useQueries, useQuery, type UseMutationResult, type UseQueryResult,
} from '@tanstack/react-query';
import type { BootstrapResponse, CoreRouteSuffix, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { StreamStatus } from './change-hub.js';
import {
  acceptedReply, committedValue, readyValue, RouteError, type GraphWriteRequest, type HostClient, type SettingsRouteSuffix,
} from './client.js';
import type { Touch } from './invalidation.js';
import { qk, type WorkbenchPageName } from './query-keys.js';
import type { ApiRuntime } from './runtime.js';

const ApiContext = createContext<ApiRuntime | null>(null);

export function ApiProvider({ runtime, children }: { runtime: ApiRuntime; children: ReactNode }) {
  return createElement(ApiContext.Provider, { value: runtime },
    createElement(QueryClientProvider, { client: runtime.queryClient }, children));
}

export function useApi(): ApiRuntime {
  const runtime = useContext(ApiContext);
  if (runtime === null) throw new Error('useApi needs an ApiProvider above it');
  return runtime;
}

export function useBootstrap(): UseQueryResult<BootstrapResponse, RouteError> {
  const { client } = useApi();
  return useQuery({ queryKey: qk.bootstrap(), queryFn: ({ signal }) => client.bootstrap(signal) });
}

/** One core read: its key, the `ready` check and the `final` mark. `orNull` takes a `not_found` answer as the value
 * `null` (a fact of the page: a body or consultation not written yet, a Goal without a graph; boot
 * `readLineFacts`), not a failure the cache reads again; its key says so (`qk.core`). */
function coreRead<T>(client: HostClient, scope: CoreScope, route: CoreRouteSuffix, input: unknown,
  options: { final?: boolean | undefined; orNull?: boolean | undefined }) {
  const orNull = options.orNull === true;
  return {
    queryKey: qk.core(scope, route, input, orNull),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<T> => {
      try {
        return readyValue<T>(await client.post(route, scope, input, signal), route);
      } catch (error) {
        if (orNull && error instanceof RouteError && error.code === 'not_found') return null as T;
        throw error;
      }
    },
    meta: { final: options.final === true },
  };
}

/** A scope that is still `null` (nothing chosen yet) keeps the read off. `final: true` marks a read that never
 * changes once answered (an ended Run's steps); `refetchInterval` is the live Run's 5 s poll (§3.4 rule 10). */
export function useCoreQuery<T>(scope: CoreScope | null, route: CoreRouteSuffix, input: unknown,
  options: { enabled?: boolean; final?: boolean; refetchInterval?: number | false } = {},
): UseQueryResult<T, RouteError> {
  const { client } = useApi();
  return useQuery({
    ...coreRead<T>(client, scope ?? { projectId: '', workspaceId: '' }, route, input, options),
    enabled: scope !== null && (options.enabled ?? true),
    refetchInterval: options.refetchInterval ?? false,
  });
}

export type CoreRead = { scope: CoreScope; input: unknown; final?: boolean | undefined };

/** Several reads of one core route at once (ruling 7: reads that do not depend on each other go in parallel), for
 * a list whose length follows the data (a line's messages, its Runs, a Run's later pages). Each is the
 * `useCoreQuery` of its scope and input, the same cached read. */
export function useCoreQueries<T>(route: CoreRouteSuffix, reads: readonly CoreRead[], options: { orNull?: boolean } = {}):
  UseQueryResult<T, RouteError>[] {
  const { client } = useApi();
  return useQueries({
    queries: reads.map((read) => coreRead<T>(client, read.scope, route, read.input, { final: read.final, orNull: options.orNull })),
  }) as UseQueryResult<T, RouteError>[];
}

export function useSettingsQuery<T>(route: SettingsRouteSuffix = 'snapshot', input: unknown = {}): UseQueryResult<T, RouteError> {
  const { client } = useApi();
  return useQuery({
    queryKey: qk.settings(route, input),
    queryFn: async ({ signal }) => readyValue<T>(await client.settings(route, input, signal), route),
  });
}

/** The client a composite read gets: every call notes its project and route, so the hub can tell which
 * notices make this page read stale (foundation §3.5). */
function recordingClient(client: HostClient, touch: Touch): HostClient {
  return {
    post(route, scope, input, signal) {
      touch.projects.add(scope.projectId); touch.routes.add(route);
      return client.post(route, scope, input, signal);
    },
    write(route, scope, request, signal) {
      touch.projects.add(scope.projectId); touch.routes.add(route);
      return client.write(route, scope, request, signal);
    },
    settings(route, input, signal) { touch.routes.add(`settings/${route}`); return client.settings(route, input, signal); },
    bootstrap(signal) { touch.routes.add('bootstrap'); return client.bootstrap(signal); },
  };
}

export function usePageQuery<T>(page: WorkbenchPageName, params: Readonly<Record<string, string | null>>,
  read: (client: HostClient, signal: AbortSignal) => Promise<T>): UseQueryResult<T, RouteError> {
  const { client, hub } = useApi();
  const queryKey = qk.page(page, params);
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const touch: Touch = { projects: new Set(), routes: new Set() };
      const value = await read(recordingClient(client, touch), signal);
      hub.touches.set(hashKey(queryKey), touch);
      return value;
    },
  });
}

type GraphWriteVars = { scope: CoreScope; input: unknown; expected: GraphWriteRequest['meta']['expected']; requestId?: string };

/** A graph write: success is `committed` unless `accept` names other statuses. Retrying the same click passes
 * its first `requestId` again. */
export function useGraphWrite<TValue>(route: CoreRouteSuffix, options: { accept?: readonly string[] } = {}):
  UseMutationResult<TValue, RouteError, GraphWriteVars> {
  const { client, hub } = useApi();
  return useMutation({
    mutationFn: async ({ scope, input, expected, requestId }: GraphWriteVars) => {
      const reply = await client.write(route, scope, {
        input, meta: { requestId: requestId ?? `${route}-${globalThis.crypto.randomUUID()}`, expected },
      });
      return (options.accept === undefined ? committedValue(reply, route) : acceptedReply(reply, route, options.accept).value) as TValue;
    },
    onSuccess: (_value, { scope }) => hub.refetchProject(scope.projectId),
  });
}

export type WriteResult<T> = { ok: true; value: T } | { ok: false; error: Error };
/** `run` sends one write; `busy`, `failed` (the sentence the page shows) and `error` follow the last run. */
export type CheckedWrite<I, T> = {
  run(input: I): Promise<WriteResult<T>>;
  busy: boolean;
  failed: string | null;
  error: Error | null;
  reset(): void;
};

/**
 * A write whose `send` decides success itself, where `useGraphWrite`'s `accept` cannot say it (the decision card:
 * a `ready` reply whose nested `answer` receipt is the commit, a node write's request id kept across a dropped
 * connection, a stale candidate read again before its own sentence). `send` gets the client and `reread` (reads
 * the project again) and throws an `Error` whose `message` is the page's sentence. A success reads the project
 * again unless `reread: false` (a write that changes nothing the page reads); `settings` also reads the settings.
 */
export function useCheckedWrite<I extends { scope: CoreScope }, T>(
  send: (client: HostClient, input: I, reread: () => void) => Promise<T>,
  options: { reread?: boolean; settings?: boolean } = {},
): CheckedWrite<I, T> {
  const { client, hub, queryClient } = useApi();
  const mutation = useMutation<T, Error, I>({
    mutationFn: (input) => send(client, input, () => hub.refetchProject(input.scope.projectId)),
    onSuccess: (_value, input) => {
      if (options.reread !== false) hub.refetchProject(input.scope.projectId);
      if (options.settings === true) {
        void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] === 'settings' }, { cancelRefetch: false });
      }
    },
  });
  const { mutateAsync } = mutation;
  return {
    run: (input) => mutateAsync(input).then(
      (value): WriteResult<T> => ({ ok: true, value }),
      (error: Error): WriteResult<T> => ({ ok: false, error })),
    busy: mutation.isPending,
    failed: mutation.error?.message ?? null,
    error: mutation.error,
    reset: mutation.reset,
  };
}

/** A plain write; `accept` lists its success statuses (foundation §1.2). */
export function usePlainWrite<TValue>(route: CoreRouteSuffix, accept: readonly string[]):
  UseMutationResult<TValue, RouteError, { scope: CoreScope; input: unknown }> {
  const { client, hub } = useApi();
  return useMutation({
    mutationFn: async ({ scope, input }: { scope: CoreScope; input: unknown }) =>
      acceptedReply(await client.post(route, scope, input), route, accept).value as TValue,
    onSuccess: (_value, { scope }) => hub.refetchProject(scope.projectId),
  });
}

/**
 * A settings write answers `ready`. Its answer carries the new snapshot (foundation §3.6, `host-settings-types.ts`
 * `SettingsRoutes`): the snapshot itself, or `{settings, bootstrap}` for the workspace routes. That snapshot (and
 * bootstrap) goes straight into the cache, with no second read; an answer without one reads both again.
 */
export function useSettingsWrite<TValue>(route: SettingsRouteSuffix): UseMutationResult<TValue, RouteError, unknown> {
  const { client, queryClient } = useApi();
  return useMutation({
    mutationFn: async (input: unknown) => readyValue<TValue>(await client.settings(route, input), route),
    onSuccess: (value) => {
      const answer = (typeof value === 'object' && value !== null ? value : {}) as { settings?: unknown; bootstrap?: unknown; workspaces?: unknown };
      const snapshot = (answer.settings ?? answer) as { workspaces?: unknown };
      if (!Array.isArray(snapshot.workspaces)) {
        return queryClient.invalidateQueries(
          { predicate: query => query.queryKey[0] === 'settings' || query.queryKey[0] === 'bootstrap' },
          { cancelRefetch: false });
      }
      queryClient.setQueryData(qk.settings('snapshot', {}), snapshot);
      /* The settings answer's bootstrap carries no `changesHead` (`host-http.ts` BootstrapResponse): keep the read one's. */
      if (answer.bootstrap !== undefined) {
        queryClient.setQueryData<BootstrapResponse>(qk.bootstrap(), (old) => ({ ...old, ...(answer.bootstrap as BootstrapResponse) }));
      }
      return undefined;
    },
  });
}

export function useStreamStatus(): StreamStatus {
  const { hub } = useApi();
  return useSyncExternalStore(hub.subscribe, hub.status);
}

/** The failure of a read the page still shows older data for (E3-3 ruling 5), or `null`. */
export function useRereadError(): unknown {
  const { queryClient } = useApi();
  const cache = queryClient.getQueryCache();
  return useSyncExternalStore(
    listener => cache.subscribe(listener),
    () => cache.getAll().find(query => query.getObserversCount() > 0 && query.state.error !== null
      && query.state.data !== undefined)?.state.error ?? null,
  );
}
