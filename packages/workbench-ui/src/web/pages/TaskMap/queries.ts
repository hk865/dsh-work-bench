/**
 * The task map's reads (TaskMap spec §3; ruling 7): one query per part, the independent ones in parallel, each a
 * `usePageQuery` read so the change hub knows which project and routes it touched. The parts and their routes:
 * goal (goals/read per workspace, goals/display; without `?goal=` goals/conflicts picks the first unfinished Goal),
 * graph (tasks/query; `not_found` is "no adopted plan"), lines/list, hover (graph/hover; `unavailable` is none),
 * cards (decisions/queue), pending (main/read, only for an ended Goal), waits (workflow/waits, only with a waiting
 * card), running (executions/running-commands, then executions/read per command, only with a running Task), track
 * (lines/archived, executions/list, lines/read, activity/track, tasks/timeline, activity/calendar; boot
 * `readTaskMapTime`), detail (graph/detail and its facts; boot `readNodeDetail`), dropped (the dropped rows' dates).
 * A read that only adds a line (cards, pending, waits, running, the detail's attached facts) hides that line when it
 * fails; the others are the page's read and fail it.
 */
import { useCallback, useMemo, useRef } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { RouteError, readyValue, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useCoreQuery, usePageQuery } from '../../api/hooks.js';
import { acceptedAtText, nodeOf, optional, readNodeDetail, type GoalRef } from '../../components/NodeDetail/index.js';
import { factsOf, roundChainFactsOf, type DecideCheckRow } from '../../view-model/decide.js';
import type { MainPageV1 } from '../../view-model/main.js';
import type { RunningCommandItemV1 } from '../../view-model/run-steps.js';
import { adaptSettings, type SettingsSnapshot } from '../../view-model/settings.js';
import {
  adaptTaskMap, adaptTaskMapCalendar, adaptTaskMapDecisionCards, adaptTaskMapTime, anchorLinesOf,
  isFinishedGoalDisplayPhase, mergeUncountedWhy, overlapGatesOf, runningCommandsByTask, withLinePins, NO_PLAN_TEXT,
  type TaskMapCalendarRead, type TaskMapData, type TaskMapDisplayRead, type TaskMapGoalRead, type TaskMapGraphRead,
  type TaskMapHoverRead, type TaskMapLineRead, type TaskMapNodeDetailData, type TaskMapOverlapGateRead,
  type TaskMapQueueRead, type TaskMapTimeData, type TaskMapTimelineRead,
  type TaskMapTrackLineRead, type TaskMapTrackPageRead,
} from '../../view-model/task-map.js';
import { NO_NAMES } from '../../view-model/text.js';
import { asRecord, asText } from '../../view-model/values.js';
import type { TrackWin } from '../../maps/track.js';

export type { GoalRef };
export type SessionKey = { projectId: string; sessionId: string };

/** What the page asks to be read (boot's `TaskMapReadDemand`): each control merges into it as the board's `readMore`. */
export type TaskMapDemand = {
  detailTaskId: string | null; track: boolean; win: TrackWin; replay: boolean; hourDay: string | null;
  archive: boolean; dropped: boolean; executions: boolean; lineKey: SessionKey | null;
};
export const FIRST_DEMAND: TaskMapDemand = {
  detailTaskId: null, track: true, win: 'today', replay: false, hourDay: null, archive: false, dropped: false, executions: false, lineKey: null,
};

type Found = { scope: CoreScope; ref: GoalRef; goal: TaskMapGoalRead; display: TaskMapDisplayRead };

const PAGE = 'TaskMap' as const;
const ready = <T>(reply: unknown, route: string) => readyValue<T>(reply as Parameters<typeof readyValue>[0], route);

async function readGoal(client: HostClient, scope: CoreScope, ref: GoalRef, signal: AbortSignal): Promise<Found> {
  const goal = ready<TaskMapGoalRead>(await client.post('goals/read', scope, ref, signal), 'goals/read');
  const display = ready<TaskMapDisplayRead>(await client.post('goals/display', scope, { goalRef: ref }, signal), 'goals/display');
  return { scope, ref, goal, display };
}

/** The Goal of `?goal=` in the first workspace that has it (not_found, forbidden: the next one); without it, the
 * first workspace's first unfinished Goal. `null`: no workspace or no Goal. */
async function findGoal(client: HostClient, goalId: string | null, signal: AbortSignal): Promise<Found | null> {
  const boot = await client.bootstrap(signal);
  if (goalId !== null) {
    let denied: RouteError | null = null; let missing: RouteError | null = null;
    for (const { scope } of boot.workspaces) {
      const ref: GoalRef = { aggregateType: 'Goal', projectId: scope.projectId, goalId };
      try {
        return await readGoal(client, scope, ref, signal);
      } catch (error) {
        if (!(error instanceof RouteError) || (error.code !== 'not_found' && error.code !== 'forbidden')) throw error;
        if (error.code === 'not_found') missing = error; else denied = error;
      }
    }
    if (denied !== null) throw denied;
    if (missing !== null) throw missing;
    return null;
  }
  const first = boot.workspaces[0];
  if (first === undefined) return null;
  const conflicts = ready<{ footprintCompleteness: Array<{ goalRef: { goalId?: unknown } }> }>(
    await client.post('goals/conflicts', first.scope, { workspace: first.scope }, signal), 'goals/conflicts');
  for (const entry of conflicts.footprintCompleteness) {
    const id = entry.goalRef.goalId;
    if (typeof id !== 'string' || id === '') continue;
    const found = await readGoal(client, first.scope, { aggregateType: 'Goal', projectId: first.scope.projectId, goalId: id }, signal);
    if (!isFinishedGoalDisplayPhase(found.display.display.phase)) return found;
  }
  return null;
}

/* ------------------------------------------------------------------ the track (boot readTaskMapTime) */

const TRACK_PAGE_LIMIT = 500;
const SESSION_BATCH = 33;
const QUARTER_MS = 15 * 60 * 1000;
const HOUR_WINDOW_MAX_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_WINDOW_MAX_MS = 400 * 24 * 60 * 60 * 1000;
type TrackPage = TaskMapTrackPageRead & { from?: string; to?: string };
type LineDetail = { kind?: unknown; row?: unknown; chain?: unknown[]; omitted?: unknown };

const quarterFloor = (ms: number) => new Date(Math.floor(ms / QUARTER_MS) * QUARTER_MS).toISOString();
const quarterCeil = (ms: number) => new Date(Math.ceil(ms / QUARTER_MS) * QUARTER_MS).toISOString();
const localDay = (ms: number, add = 0) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + add).getTime(); };
const localWeekStart = (ms: number) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay() + 6) % 7).getTime(); };
function browserTimeZone(): string {
  try { const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; if (typeof zone === 'string' && zone !== '') return zone; } catch { /* UTC */ }
  return 'UTC';
}

async function pagesOf<P extends { next?: string | null }>(read: (cursor: string | null) => Promise<P>, route: string): Promise<P[]> {
  const pages: P[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page: P = await read(cursor);
    pages.push(page);
    cursor = page.next ?? null;
    if (cursor === null) return pages;
  }
  throw new RouteError(route, 'unavailable', 'the read did not finish paging');
}

/** One range at one granularity (hour up to 14 days, day up to 400), as the route's quarter-aligned windows. */
async function readCalendar(client: HostClient, scope: CoreScope, goalRef: GoalRef, fromMs: number, toMs: number, signal: AbortSignal): Promise<TaskMapCalendarRead[]> {
  const span = Date.parse(quarterCeil(toMs)) - Date.parse(quarterFloor(fromMs));
  const granularity: 'hour' | 'day' = span <= HOUR_WINDOW_MAX_MS ? 'hour' : 'day';
  const step = Math.max(QUARTER_MS, Math.floor((granularity === 'hour' ? HOUR_WINDOW_MAX_MS : DAY_WINDOW_MAX_MS) / QUARTER_MS) * QUARTER_MS);
  const start = Math.floor(fromMs / QUARTER_MS) * QUARTER_MS; const end = Math.ceil(toMs / QUARTER_MS) * QUARTER_MS;
  const timeZone = browserTimeZone();
  const reads: TaskMapCalendarRead[] = [];
  for (let at = start; at < end; at += step) {
    const from = new Date(at).toISOString(); const to = new Date(Math.min(end, at + step)).toISOString();
    const value = ready<TaskMapCalendarRead>(await client.post('activity/calendar', scope,
      { scope: { kind: 'goal', goalRef }, from, to, granularity, timeZone }, signal), 'activity/calendar');
    reads.push({ ...value, windows: [{ granularity, from, to }], scope: 'goal' } as TaskMapCalendarRead);
  }
  return reads;
}

async function readTrack(client: HostClient, found: Found, lines: TaskMapLineRead, demand: TaskMapDemand, signal: AbortSignal): Promise<TaskMapTimeData> {
  const { scope, ref: goalRef } = found;
  const rows: unknown[] = Array.isArray(lines.rows) ? lines.rows : [];
  const nowMs = Date.now();
  const all = demand.win === 'all';
  const archived: unknown[] = [];
  if (demand.archive) {
    const pages = await pagesOf((cursor) => client.post('lines/archived', scope, { workspace: scope, page: { limit: 100, cursor } }, signal)
      .then((reply) => { const v = ready<{ rows?: unknown[]; nextCursor?: string | null }>(reply, 'lines/archived'); return { ...v, next: v.nextCursor ?? null }; }), 'lines/archived');
    for (const page of pages) archived.push(...(page.rows ?? []));
  }
  const lineRows = archived.length > 0 ? [...rows, ...archived] : rows;
  const lineDetails = new Map<string, LineDetail>();
  const readLineDetail = async (key: SessionKey) => ready<LineDetail>(await client.post('lines/read', scope, { workspace: scope, key }, signal), 'lines/read');
  let executions: Array<{ runId: string; taskId: string; startAt: string }> = [];
  let executionsComplete = false;
  if (all || demand.executions) {
    let after: string | null = null;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const page: { items?: unknown[]; nextCursor?: string | null } = ready<{ items?: unknown[]; nextCursor?: string | null }>(
        await client.post('executions/list', scope, { goalRef, page: { afterCursor: after, limit: 100 } }, signal), 'executions/list');
      for (const entry of page.items ?? []) {
        const run = asRecord(asRecord(entry).run);
        executions.push({ runId: asText(asRecord(run.ref).runId), taskId: asText(asRecord(run.task).taskId), startAt: asText(run.startedAt) });
      }
      after = page.nextCursor ?? null;
      if (after === null) { executionsComplete = true; break; }
    }
  }
  let fromMs: number; let toMs: number;
  if (all) {
    const origin = executions.map((e) => Date.parse(e.startAt)).filter((at) => !Number.isNaN(at));
    const seen = new Set<string>();
    for (const entry of lineRows) {
      const key = asRecord(asRecord(entry).key);
      const projectId = asText(key.projectId); const sessionId = asText(key.sessionId);
      const id = projectId + '/' + sessionId;
      if (projectId === '' || sessionId === '' || seen.has(id)) continue;
      seen.add(id);
      let detail: LineDetail;
      try { detail = await readLineDetail({ projectId, sessionId }); } catch { continue; }
      lineDetails.set(id, detail);
      for (const c of Array.isArray(detail.chain) ? detail.chain : []) {
        const at = Date.parse(asText(asRecord(c).createdAt));
        if (!Number.isNaN(at)) origin.push(at);
      }
    }
    fromMs = origin.length > 0 ? Math.min(...origin) : localDay(nowMs);
    toMs = Math.max(nowMs + 3600000, fromMs + 3600000);
  } else if (demand.win === 'week') {
    fromMs = localWeekStart(nowMs);
    toMs = Math.max(localDay(fromMs, 7), nowMs + 45 * 60000);
  } else {
    fromMs = localDay(nowMs);
    toMs = Math.max(localDay(nowMs, 1), nowMs + 45 * 60000);
  }
  const input = { goalRef, from: quarterFloor(fromMs), to: quarterCeil(toMs) };
  const trackPages = (extra: Record<string, unknown>) => pagesOf((cursor) => client.post('activity/track', scope,
    { ...input, ...extra, cursor, limit: TRACK_PAGE_LIMIT }, signal).then((reply) => ready<TrackPage>(reply, 'activity/track')), 'activity/track');
  const pages = await trackPages({});
  const seenSession = new Set<string>();
  const sessions: SessionKey[] = [];
  for (const row of lineRows) {
    for (const entry of Array.isArray(asRecord(row).chainSessions) ? asRecord(row).chainSessions as unknown[] : []) {
      const s = asRecord(entry);
      const key = asText(s.projectId) + '/' + asText(s.sessionId);
      if (key === '/' || seenSession.has(key)) continue;
      seenSession.add(key);
      sessions.push({ projectId: asText(s.projectId), sessionId: asText(s.sessionId) });
    }
  }
  for (let at = 0; at < sessions.length; at += SESSION_BATCH) pages.push(...await trackPages({ sessionRefs: sessions.slice(at, at + SESSION_BATCH) }));
  let hourCalendars: TaskMapCalendarRead[] = [];
  let dayPages: TrackPage[] = [];
  const parts = demand.hourDay ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(demand.hourDay) : null;
  if (parts !== null) {
    const dayStartMs = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])).getTime();
    const dayEndMs = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + 1).getTime();
    hourCalendars = await readCalendar(client, scope, goalRef, dayStartMs, dayEndMs, signal);
    dayPages = await pagesOf((cursor) => client.post('activity/track', scope,
      { goalRef, from: quarterFloor(dayStartMs), to: quarterCeil(dayEndMs), cursor, limit: TRACK_PAGE_LIMIT }, signal)
      .then((reply) => ready<TrackPage>(reply, 'activity/track')), 'activity/track');
  }
  const baseComplete = pages.length > 0 && (pages[pages.length - 1]?.next ?? null) === null;
  if (dayPages.length > 0) pages.push(...dayPages);
  let timeline: TaskMapTimelineRead | null = null;
  if (demand.replay) {
    const tl = await pagesOf((cursor) => client.post('tasks/timeline', scope, { goalRef, cursor, limit: 200 }, signal)
      .then((reply) => ready<TaskMapTimelineRead & { next?: string | null }>(reply, 'tasks/timeline')), 'tasks/timeline');
    timeline = { tasks: tl.flatMap((page) => page.tasks) };
  }
  const calendars = await readCalendar(client, scope, goalRef, fromMs, toMs, signal);
  const time = adaptTaskMapTime(pages, calendars, timeline, lineRows as TaskMapTrackLineRead[], new Date(nowMs).toISOString(), asRecord(lines).counts);
  if (dayPages.length > 0) time.complete = baseComplete && (dayPages[dayPages.length - 1]?.next ?? null) === null;
  if (hourCalendars.length > 0 && time.calendar !== null) {
    const calendar = time.calendar;
    const extra = adaptTaskMapCalendar(hourCalendars);
    const seenHours = new Set(calendar.hours.map((h) => h.key));
    for (const h of extra.hours) if (!seenHours.has(h.key)) { seenHours.add(h.key); calendar.hours.push(h); }
    calendar.hours.sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0));
    for (const day of calendar.days) day.hours = calendar.hours.filter((h) => h.localDate === day.localDate);
    calendar.windows.push(...extra.windows);
    calendar.uncountedWhy = mergeUncountedWhy(calendar.uncountedWhy, extra.uncountedWhy);
    calendar.canBackfill = calendar.canBackfill || extra.canBackfill;
    calendar.granularity = 'hour';
  }
  Object.assign(time, { executionsComplete, executions, archived });
  time.executionsRead = executions.length;
  if (demand.lineKey !== null) {
    try {
      const key = demand.lineKey.projectId + '/' + demand.lineKey.sessionId;
      const detail = lineDetails.get(key) ?? await readLineDetail(demand.lineKey);
      const row = time.rows.find((entry) => entry.id === key);
      if (row !== undefined) {
        const count = asRecord(asRecord(detail.row).sessionCount);
        if (typeof count.value === 'number') row.sessionCount = String(count.value);
        else if (typeof count.atLeast === 'number') row.sessionCount = '至少 ' + String(count.atLeast);
        if (typeof count.status === 'string') row.countPartial = count.status !== 'exact';
        const omitted = asRecord(detail.omitted);
        if (omitted.status === 'partial' || omitted.status === 'unavailable') row.countPartial = true;
        row.chain = Array.isArray(detail.chain) ? detail.chain : [];
        row.omitted = detail.omitted ?? null;
        row.lineRead = true;
      }
    } catch { /* a selected line that no longer reads shows the list row */ }
  }
  return time;
}

/* ------------------------------------------------------------------ the detail (the shared `readNodeDetail` and this page's facts) */

async function readCheckRows(client: HostClient, scope: CoreScope, signal: AbortSignal): Promise<Record<string, DecideCheckRow> | null> {
  try {
    const snapshot = ready<SettingsSnapshot>(await client.settings('snapshot', {}, signal), 'settings/snapshot');
    const raw = snapshot.workspaces.flatMap((w) => w.checks ?? []);
    const rows: Record<string, DecideCheckRow> = {};
    for (const workspace of adaptSettings(snapshot, '', scope.projectId).workspaces) {
      for (const check of workspace.checks) {
        const own = raw.find((entry) => entry.checkId === check.checkId);
        rows[check.checkId] = { ...check, ...(own === undefined ? {} : { taskIds: own.taskIds }) };
      }
    }
    return rows;
  } catch (error) {
    if (error instanceof RouteError) { logReadError(error); return null; }
    throw error;
  }
}

async function readDetail(client: HostClient, found: Found, graph: TaskMapGraphRead, taskId: string, mapRow: { st: string; why: string },
  nodeReview: boolean, data: TaskMapData, signal: AbortSignal): Promise<TaskMapNodeDetailData | null> {
  const { scope, ref: goalRef } = found;
  if (nodeOf(graph, taskId) === null) return null;
  let reviewPending = false;
  if (nodeReview) {
    await optional(async () => {
      const delivery = ready<{ nodes?: unknown[] }>(await client.post('goals/delivery', scope, { goalRef }, signal), 'goals/delivery');
      reviewPending = (delivery.nodes ?? []).some((entry) => asText(asRecord(asRecord(entry).task).taskId) === taskId && asRecord(entry).pending === true);
    });
  }
  const read = await readNodeDetail(client, scope, goalRef, graph, taskId, { state: mapRow.st, why: mapRow.why, reviewPending }, signal);
  if (read === null) return null;
  const { detail, row, node } = read;
  /* the failure facts, the round chain and the anomaly anchors: each read hides only its own block */
  const failing = asRecord(asRecord(row.failure).round);
  const checkRows = Array.isArray(failing.failingChecks) && failing.failingChecks.length > 0 ? await readCheckRows(client, scope, signal) : null;
  detail.failure = factsOf(row, NO_NAMES, checkRows, { attempt: false, rework: false, exit: false });
  if (typeof failing.ordinal === 'number' && failing.ordinal >= 2) {
    try {
      const read = ready<unknown>(await client.post('verification/round', scope, { roundRef: failing.roundRef }, signal), 'verification/round');
      detail.failure = detail.failure.concat(roundChainFactsOf(asRecord(asRecord(read).chain).rounds));
    } catch (error) {
      if (!(error instanceof RouteError) || error.code !== 'not_found') logReadError(error);
    }
  }
  await optional(async () => {
    const read = ready<unknown>(await client.post('graph/detail', scope, { goalRef, node, section: 'anomalies', page: { afterCursor: null, limit: 20 } }, signal), 'graph/detail');
    detail.anchors = anchorLinesOf(asRecord(read).items, row);
  });
  await optional(async () => {
    const gates = ready<{ gates: TaskMapOverlapGateRead[] }>(await client.post('goals/overlap-gates', { projectId: goalRef.projectId, workspaceId: detail.workspaceId },
      { goalRef, page: { limit: 50 } }, signal), 'goals/overlap-gates');
    detail.overlapGates = overlapGatesOf(gates.gates, detail, data);
  });
  return detail;
}

/* ------------------------------------------------------------------ the page's reads */

export type TaskMapReads = {
  /** loading: nothing to show yet; error: the first read failed (`error`, `retry`); empty: no Goal (`data` null) or no
   * adopted plan (`data` with `planMissing`); ready: `data`. */
  status: 'loading' | 'error' | 'empty' | 'ready';
  error: unknown; retry(): void;
  data: TaskMapData | null; emptyText: string;
  scope: CoreScope | null; goalRef: GoalRef | null;
};

export function useTaskMapReads(goalId: string | null, demand: TaskMapDemand): TaskMapReads {
  const goalQ = usePageQuery<Found | null>(PAGE, { part: 'goal', goal: goalId }, (client, signal) => findGoal(client, goalId, signal));
  const found = goalQ.data ?? null;
  const scope = found?.scope ?? null;
  const key = { p: scope?.projectId ?? null, w: scope?.workspaceId ?? null, goal: found?.ref.goalId ?? null };
  const has = found !== null;
  const graphQ = usePageQuery<{ graph: TaskMapGraphRead | null } | null>(PAGE, { part: 'graph', ...key }, async (client, signal) => {
    if (!has) return null;
    try {
      return { graph: ready<TaskMapGraphRead>(await client.post('tasks/query', found.scope, { goalRef: found.ref }, signal), 'tasks/query') };
    } catch (error) {
      /* ruling item 1: the Host answers `status: not_found` for a Goal without an adopted plan; a rejection stays an error */
      if (error instanceof RouteError && error.rejection?.['status'] === 'not_found') return { graph: null };
      throw error;
    }
  });
  const linesQ = useCoreQuery<TaskMapLineRead>(scope, 'lines/list', { workspace: scope });
  const hoverQ = usePageQuery<{ hover: TaskMapHoverRead | null } | null>(PAGE, { part: 'hover', ...key }, async (client, signal) => {
    if (!has) return null;
    try {
      return { hover: ready<TaskMapHoverRead>(await client.post('graph/hover', found.scope, { goalRef: found.ref }, signal), 'graph/hover') };
    } catch (error) {
      if (error instanceof RouteError && error.code === 'unavailable') return { hover: null };
      throw error;
    }
  });
  const graph = graphQ.data?.graph ?? null;
  const phase = found?.display.display.phase ?? null;
  const ended = phase === 'COMPLETED' || phase === 'ACCEPTED_PARTIAL';
  const pendingQ = usePageQuery<number | null>(PAGE, { part: 'pending', ...key, ended: String(ended) }, async (client, signal) => {
    if (!has || !ended) return 0;
    return optional(async () => {
      const page = ready<MainPageV1>(await client.post('main/read', found.scope, { goalId: found.ref.goalId, cursor: null }, signal), 'main/read');
      return typeof page.pendingSourceRequests === 'number' ? page.pendingSourceRequests : null;
    });
  });
  const withPlan = graph !== null;
  const cardsQ = usePageQuery<ReturnType<typeof adaptTaskMapDecisionCards>>(PAGE, { part: 'cards', ...key, plan: String(withPlan) }, async (client, signal) => {
    if (!has || !withPlan) return null;
    try {
      return adaptTaskMapDecisionCards(ready<TaskMapQueueRead>(await client.post('decisions/queue', found.scope,
        { workspace: found.scope, goalRef: found.ref, sections: ['waiting_answer'], page: { limit: 100 } }, signal), 'decisions/queue'));
    } catch { return null; }
  });
  const cards = cardsQ.data ?? null;
  const askWaits = cards !== null && cards.n > 0;
  const waitsQ = usePageQuery<unknown>(PAGE, { part: 'waits', ...key, ask: String(askWaits) }, async (client, signal) => (!has || !askWaits ? null
    : optional(async () => ready<unknown>(await client.post('workflow/waits', found.scope, { goalRef: found.ref }, signal), 'workflow/waits'))));
  const base = found !== null && graphQ.data !== undefined && linesQ.data !== undefined && hoverQ.data !== undefined
    ? adaptTaskMap(found.goal, graph, found.display, { lines: linesQ.data, hover: hoverQ.data?.hover ?? null,
      waits: waitsQ.data ?? null, pendingSourceRequests: pendingQ.data ?? null }) : null;
  const anyRunning = !!base && withPlan && base.tasks.some((t) => t.st === 'running');
  const runningQ = usePageQuery<TaskMapData['running'] | null>(PAGE, { part: 'running', ...key, ask: String(anyRunning) }, async (client, signal) => {
    if (!has || !anyRunning) return null;
    const read = await optional(async () => ready<{ items: RunningCommandItemV1[] }>(await client.post('executions/running-commands', found.scope, {}, signal), 'executions/running-commands'));
    if (read === null) return null;
    const running = runningCommandsByTask(read.items, found.ref.goalId);
    await Promise.all(Object.values(running).map(async (item) => {
      try {
        const record = ready<{ run: { controlState?: { desiredState?: string } } }>(await client.post('executions/read',
          { projectId: item.runRef.projectId, workspaceId: item.workspaceId }, item.runRef, signal), 'executions/read');
        item.stopping = record.run.controlState?.desiredState === 'cancelled';
      } catch (error) { logReadError(error); item.stopping = false; }
    }));
    return running;
  });
  const trackOn = has && withPlan && demand.track && linesQ.data !== undefined;
  const trackQ = usePageQuery<TaskMapTimeData | null>(PAGE, { part: 'track', ...key, on: String(trackOn), win: demand.win, replay: String(demand.replay),
    archive: String(demand.archive), executions: String(demand.executions), hourDay: demand.hourDay,
    line: demand.lineKey === null ? null : demand.lineKey.projectId + '/' + demand.lineKey.sessionId },
  (client, signal) => (trackOn ? readTrack(client, found, linesQ.data!, demand, signal) : Promise.resolve(null)));
  const detailId = withPlan ? demand.detailTaskId : null;
  const mapRow = detailId === null ? undefined : base?.tasks.find((t) => t.id === detailId);
  const detailReady = has && graph !== null && base !== null && detailId !== null;
  const detailQ = usePageQuery<TaskMapNodeDetailData | null>(
    PAGE,
    { part: 'detail', ...key, task: detailId, ready: String(detailReady), review: String(cards?.nodeReview === true) },
    (client, signal) => (detailReady
      ? readDetail(client, found, graph, detailId, { st: mapRow?.st ?? '', why: mapRow?.why ?? '' }, cards?.nodeReview === true, base, signal)
      : Promise.resolve(null)),
  );
  const droppedOn = withPlan && demand.dropped && !!base && base.dag.dropped.length > 0;
  const droppedQ = usePageQuery<Record<string, string> | null>(PAGE, { part: 'dropped', ...key, on: String(droppedOn) }, async (client, signal) => {
    if (!droppedOn || !has || base === null) return null;
    const at: Record<string, string> = {};
    for (const x of base.dag.dropped) { const text = await acceptedAtText(client, found.scope, found.ref, x.setIn, signal); if (text !== '') at[x.id] = text; }
    return at;
  });

  /* a new window or demand keeps the track it had until the new read answers */
  const lastTrack = useRef<TaskMapTimeData | null>(null);
  if (trackQ.data) lastTrack.current = trackQ.data;
  const trackRead = trackQ.data ?? lastTrack.current;
  /* the pins come from the latest lines/list, which a pin's write rereads beside the track (W6) */
  const lineRows = linesQ.data?.rows;
  const track = useMemo(() => (trackRead === null || lineRows === undefined ? trackRead : withLinePins(trackRead, lineRows)), [trackRead, lineRows]);
  const parts = [goalQ, graphQ, linesQ, hoverQ, ...(trackOn && track === null ? [trackQ] : [])];
  const retry = useCallback(() => { for (const q of [goalQ, graphQ, linesQ, hoverQ, trackQ]) if (q.isError) void q.refetch(); },
    [goalQ, graphQ, linesQ, hoverQ, trackQ]);
  const none: TaskMapReads = { status: 'loading', error: null, retry, data: null, emptyText: '', scope, goalRef: found?.ref ?? null };
  if (goalQ.data === undefined) return goalQ.isError ? { ...none, status: 'error', error: goalQ.error } : none;
  if (found === null) return { ...none, status: 'empty', emptyText: '这个项目还没有目标。' };
  const failed = parts.find((q) => q.data === undefined && q.isError);
  if (failed) return { ...none, status: 'error', error: failed.error };
  if (base === null || (trackOn && !track)) return none;
  const data: TaskMapData = { ...base, scope: found.scope };
  if (graph === null) return { ...none, status: 'empty', data, emptyText: NO_PLAN_TEXT };
  data.planWrite = typeof found.goal.goal.revision === 'number' ? { goalRevision: found.goal.goal.revision, graph } : null;
  data.decisionCards = cards;
  if (runningQ.data) data.running = runningQ.data;
  if (droppedQ.data) data.dag = { ...data.dag, dropped: data.dag.dropped.map((x) => (droppedQ.data![x.id] ? { ...x, at: droppedQ.data![x.id]! } : x)) };
  if (trackOn && track) data.time = track;
  if (detailId !== null) {
    data.detailFor = detailId;
    data.detail = detailQ.data ?? null;
  }
  return { ...none, status: 'ready', data };
}
