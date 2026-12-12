/**
 * The one change stream of a tab and what it makes stale (lead ruling 6, foundation §3.4). It lives outside
 * React: `main.tsx` makes one, components read its status through `useSyncExternalStore`, and `start` is
 * idempotent, so StrictMode's double mount never opens a second stream.
 *
 * - The stream opens after the first bootstrap, resuming from its `changesHead`.
 * - Every open (first connect, reconnect, a visible tab coming back), `reset`, and a changed token make every
 *   read stale. A `change` notice makes stale only what `invalidation.ts` says; unreadable data means "all".
 * - The stream ends: status `down`, connect again 2 s later, without a cap. A 429 also sets `tooMany` and
 *   reads everything again every 15 s until a connection opens (the page no longer freezes).
 * - A hidden tab closes the stream and stops the timers; showing it again reconnects (and so reads all).
 * - Stale marks are applied by one serial loop with `cancelRefetch: false`: a read in flight is never cut
 *   off; a read that was in flight when its notice came is read once more in the next round, so a notice
 *   that arrives during a read is never lost (E3-3 ruling 3).
 */
import type { Query, QueryClient } from '@tanstack/react-query';
import type { ChangeKind } from '@dsh-workbench/workbench-contracts/host-http';
import type { ConnectStream, StreamEnd, StreamFrame } from './change-stream.js';
import { COMMIT_KINDS, queryAffected, type Dirty, type Touch } from './invalidation.js';
import type { TokenSource } from './token.js';

const RECONNECT_MS = 2_000;
const SLOW_REREAD_MS = 15_000;

export type StreamStatus = { state: 'idle' | 'connecting' | 'open' | 'down'; tooMany: boolean };

/** Whether the tab is hidden, and a way to hear it change (`document.visibilityState` in the browser). */
export type PageVisibility = { hidden(): boolean; listen(listener: () => void): () => void };

export type ChangeHub = {
  /** Open the stream from the bootstrap cursor. Later calls do nothing. */
  start(cursor: string | null): void;
  /** Close the stream and every timer (tests, page unload). */
  stop(): void;
  status(): StreamStatus;
  subscribe(listener: () => void): () => void;
  refetchAll(): void;
  /** After a write: read again everything of that project. */
  refetchProject(projectId: string): void;
  /** What each composite `page` read touched on its last success, by query hash. */
  readonly touches: Map<string, Touch>;
};

export function createChangeHub(options: {
  queryClient: QueryClient;
  connect: ConnectStream;
  token: TokenSource;
  visibility?: PageVisibility;
}): ChangeHub {
  const { queryClient, connect: open, token, visibility } = options;
  const touches = new Map<string, Touch>();
  const listeners = new Set<() => void>();
  let status: StreamStatus = { state: 'idle', tooMany: false };
  let started = false;
  let lastEventId: string | null = null;
  let connection: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let slowTimer: ReturnType<typeof setInterval> | null = null;
  const unlisten: Array<() => void> = [];

  let dirty: Dirty = { all: false, projects: new Map() };
  let again = new Set<Query>();
  let running = false;

  function set(next: StreamStatus): void {
    if (next.state === status.state && next.tooMany === status.tooMany) return;
    status = next;
    for (const listener of [...listeners]) listener();
  }

  function note(notice: { projectId: string; kinds: readonly ChangeKind[] } | 'all'): void {
    if (notice === 'all') dirty.all = true;
    else {
      const kinds = dirty.projects.get(notice.projectId) ?? new Set<ChangeKind>();
      for (const kind of notice.kinds) kinds.add(kind);
      dirty.projects.set(notice.projectId, kinds);
    }
    void flush();
  }

  async function flush(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (dirty.all || dirty.projects.size > 0 || again.size > 0) {
        const round = dirty;
        const repeat = again;
        dirty = { all: false, projects: new Map() };
        again = new Set();
        const hit = queryClient.getQueryCache().findAll({
          predicate: query => repeat.has(query) || queryAffected(query, round, touches),
        });
        /* an active read in flight is awaited below and read again next round; an inactive one is only
           marked, so carrying it would spin this loop while its read is still out */
        for (const query of hit) if (query.state.fetchStatus === 'fetching' && query.isActive()) again.add(query);
        await queryClient.invalidateQueries({ predicate: query => hit.includes(query) }, { cancelRefetch: false });
      }
    } finally {
      running = false;
    }
  }

  function onFrame(frame: StreamFrame): void {
    if (frame.id !== null) lastEventId = frame.id;
    if (frame.name === 'reset') note('all');
    if (frame.name !== 'change') return;
    const data = frame.data as { projectId?: unknown; kinds?: unknown } | null;
    if (typeof data?.projectId === 'string' && Array.isArray(data.kinds)) {
      note({ projectId: data.projectId, kinds: data.kinds as ChangeKind[] });
    } else note('all');
  }

  function clearTimers(): void {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    if (slowTimer !== null) clearInterval(slowTimer);
    reconnectTimer = null;
    slowTimer = null;
  }

  function ended(controller: AbortController, end: StreamEnd): void {
    if (connection !== controller) return; // closed on purpose: hidden tab or stop()
    connection = null;
    set({ state: 'down', tooMany: end === 'too_many_pages' });
    if (end === 'too_many_pages') slowTimer ??= setInterval(() => note('all'), SLOW_REREAD_MS);
    else if (slowTimer !== null) { clearInterval(slowTimer); slowTimer = null; }
    reconnectTimer ??= setTimeout(() => { reconnectTimer = null; connect(); }, RECONNECT_MS);
  }

  function connect(): void {
    if (!started || connection !== null || visibility?.hidden() === true) return;
    const controller = new AbortController();
    connection = controller;
    if (status.state !== 'down') set({ state: 'connecting', tooMany: false });
    void open(lastEventId, controller.signal, {
      onOpen() {
        if (connection !== controller) return;
        if (slowTimer !== null) { clearInterval(slowTimer); slowTimer = null; }
        set({ state: 'open', tooMany: false });
        note('all');
      },
      onFrame(frame) { if (connection === controller) onFrame(frame); },
    }).then(end => ended(controller, end));
  }

  function close(): void {
    const controller = connection;
    connection = null;
    controller?.abort();
    clearTimers();
  }

  return {
    touches,
    start(cursor) {
      if (started) return;
      started = true;
      lastEventId = cursor;
      unlisten.push(token.onChange(() => note('all')));
      if (visibility !== undefined) {
        unlisten.push(visibility.listen(() => {
          if (visibility.hidden()) { close(); set({ state: 'idle', tooMany: false }); } else connect();
        }));
      }
      connect();
    },
    stop() {
      started = false;
      close();
      for (const off of unlisten.splice(0)) off();
    },
    status: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refetchAll: () => note('all'),
    refetchProject: projectId => note({ projectId, kinds: COMMIT_KINDS }),
  };
}
