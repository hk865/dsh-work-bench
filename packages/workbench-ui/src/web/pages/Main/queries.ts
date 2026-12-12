/**
 * Main's reads (spec §3.2; ruling 7: one query per route, reads that do not depend on each other in parallel). The
 * navigation is the rail's own read (`useNav`, one cache entry for the rail, the head's autonomy menu and this page);
 * the conversation is `main/read` page by page; the newest request's `requests/read`; the decision queue; the
 * autonomy lock; the folded answered cards' bodies and the open check notice's settings snapshot only while open.
 * Everything is turned into page data by `adaptMain` (view-model/main.ts), the boards' one projection.
 */
import { useEffect, useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import { RouteError } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useApi, useCoreQueries, useCoreQuery, usePageQuery, useSettingsQuery, type CoreRead } from '../../api/hooks.js';
import { qk } from '../../api/query-keys.js';
import { useDecisionQueue } from '../../components/DecisionCard/index.js';
import { useNav } from '../../components/Rail/index.js';
import { adaptDecide, type DecideData } from '../../view-model/decide.js';
import {
  adaptMain, mainRequestFeedbackOf, recipientNoteOf, requestRootKey, type MainData, type MainPageCursorV1, type MainPageV1,
} from '../../view-model/main.js';
import { adaptNav, type LineKey, type NavData } from '../../view-model/nav.js';
import { asText } from '../../view-model/values.js';
import { readNodeReview } from './queue.js';

/** A round's own Run, as its block reads it: the QueryRun (its scope is its own), the Session that ran it (the raw
 * record's page) and whether the round already ended. */
export type MainRunSource = { runRef: QueryRunRef; session: SessionRef | null; ended: boolean };

export type MainRead = {
  nav: NavData | null;
  /** The page data once the navigation and the first conversation page are in; null before, or with no workspace. */
  data: MainData | null;
  /** Each round's Run by the round's `queryJobId`. */
  runs: ReadonlyMap<string, MainRunSource>;
  /** No answer yet for the navigation or the first conversation page. */
  loading: boolean;
  /** A first read that failed (the navigation, a conversation page, the newest request); shown with 重试. */
  error: unknown;
  retry(): void;
  /** R17: the head's autonomy menu lock; undefined when the shown Goal has an adopted plan. */
  lock: { off: boolean; tip: string } | undefined;
  /** The workspace answered with no workspace at all: the page is empty. */
  empty: boolean;
  /** An open check notice wants the settings snapshot (`SnapshotReader` reads it while this is true). */
  wantsSnapshot: boolean;
  /** W11: the node review card's 重试 reads its body again. */
  retryNode(): void;
  /** The open node review card's Goal revision from its delivery read (a node write pins it); null before it answers. */
  nodeGoalRevision: number | null;
  /** The Goal bar's 之后加的工作 count (`main/read`). */
  pendingSourceRequests: number;
};

const LOCK_TIP = '第一个方案采用以前不能改档，改了第一次采用会失败；采用以后再改，只影响以后的动作';

/**
 * R11: `main/read` from `cursor: null`, then each page's `next`, until `wanted` pages (boot:4810-4825). The chain is
 * taken from what the cache already holds, so a new first page with another `next` re-keys the pages after it, and
 * 还有更早的对话 only adds one read. With a Goal shown, `not_found` ends the chain and keeps the pages before it.
 */
function useMainPages(scope: CoreScope | null, goalId: string | null, wanted: number) {
  const { queryClient } = useApi();
  const reads: CoreRead[] = [];
  if (scope !== null) {
    let cursor: MainPageCursorV1 | null = null;
    do {
      const input: { goalId: string | null; cursor: MainPageCursorV1 | null } = { goalId, cursor };
      reads.push({ scope, input });
      cursor = queryClient.getQueryData<MainPageV1>(qk.core(scope, 'main/read', input))?.next ?? null;
    } while (cursor !== null && reads.length < wanted);
  }
  const results = useCoreQueries<MainPageV1>('main/read', reads);
  const pages: MainPageV1[] = [];
  let error: unknown = null;
  for (const result of results) {
    if (result.data !== undefined) { pages.push(result.data); continue; }
    const missing = result.error instanceof RouteError && result.error.code === 'not_found' && goalId !== null;
    if (result.error !== null && !missing) error = result.error;
    break;
  }
  /* Every page has answered (a value, or the failure or `not_found` that ended the chain). */
  const settled = results.every((result) => result.data !== undefined || result.error !== null);
  return {
    pages, error, settled,
    older: pages.length === results.length ? pages.at(-1)?.next ?? null : null,
    retry: () => results.forEach((result) => { if (result.error !== null) void result.refetch(); }),
  };
}

/** R17: a Goal without an adopted plan cannot change level before the first adoption (boot `readAutonomyLock`).
 * While the read is out the menu stays shut. */
function useAutonomyLock(scope: CoreScope | null, nav: NavData | null): { off: boolean; tip: string } | undefined {
  const selected = nav?.goals.find((goal) => goal.goalId === nav.selectedGoalId);
  const need = selected !== undefined && !selected.hasAdoptedPlan;
  const read = useCoreQuery(scope, 'architecture/read', { selection: { kind: 'current' } }, { enabled: need });
  if (!need) return undefined;
  if (read.data !== undefined) return { off: false, tip: '' };
  if (read.error instanceof RouteError && read.error.code === 'not_found') return { off: true, tip: LOCK_TIP };
  return { off: true, tip: read.error === null ? '' : '暂时读不到项目状态，稍后再试。' };
}

/** R13: the shared decision queue read (DecisionCard/queue.ts; Main's flags: 待处理 of every Goal, the Workspace
 * revision only while a notice is in it), adapted with this read's navigation; a failed read is no cards, never the
 * page's error (boot:4859-4865). R13e: the open node review card's body joins it while that card is open (`nodeGoal`). */
function useMainDecisions(nav: NavData | null, lineKey: LineKey | null, nodeGoal: string | null):
  { decisions: DecideData | null; nodeGoalRevision: number | null; retryNode(): void } {
  const scope = nav?.scope ?? null;
  const shown = nav?.selectedGoalId ?? null;
  const where = { project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null };
  const read = useDecisionQueue(nav, scope, { tab: 'open', goalFilter: null, revision: 'notices' }).source;
  const node = usePageQuery('Main', { part: 'node-review', ...where, goal: nodeGoal },
    (client, signal) => (scope === null || nodeGoal === null ? Promise.resolve(null)
      : readNodeReview(client, scope, nodeGoal, signal).then((value) => ({ value }))));
  /* undefined: no card open, or its read is still on the way (the card says 正在读这一步的改动…) */
  const nodeRead = nodeGoal === null ? undefined : node.data?.value;
  const decisions = useMemo(() => {
    if (nav === null || scope === null || read === null) return null;
    const nodeReviews = nodeGoal === null || nodeRead === undefined ? undefined : { [nodeGoal]: nodeRead };
    return adaptDecide({ ...read, nav, scope, selectedGoalId: shown, ...(nodeReviews ? { nodeReviews } : {}) }, {
      tab: 'open', goalFilter: null, selectedCardKey: null, factsOpen: false, step: null, form: {}, lineKey,
    });
  }, [nav, scope, read, shown, lineKey, nodeGoal, nodeRead]);
  return { decisions, nodeGoalRevision: nodeRead?.delivery.goal.revision ?? null, retryNode: () => { void node.refetch(); } };
}

/** R16: who the composer's words go to (`requests/recipient`); a failure writes no sentence (B8-3). */
function useRecipient(scope: CoreScope | null, nav: NavData | null): string {
  const goalId = nav?.selectedGoalId ?? null;
  const read = useCoreQuery<SessionRef | null>(scope, 'requests/recipient',
    { goalRef: { aggregateType: 'Goal', projectId: scope?.projectId ?? '', goalId } }, { enabled: goalId !== null });
  useEffect(() => { if (read.error !== null) logReadError(read.error); }, [read.error]);
  return nav === null || read.data === undefined ? '' : recipientNoteOf(read.data, nav);
}

export function useMainRead(input: {
  goalParam: string | null; wantedPages: number; foldOpen: Readonly<Record<string, boolean>>;
  lineKey: LineKey | null; settingsHref: string; snapshot: { value: unknown; failed: boolean } | null;
  /** The Goal whose node review card is open (its body is read only then). */
  nodeGoal: string | null;
}): MainRead {
  const navRead = useNav('main', input.goalParam);
  const nav = useMemo(() => navRead.data ? adaptNav(navRead.data.reads, navRead.data.selectedGoalId, navRead.data.scope) : null,
    [navRead.data]);
  const scope = nav?.scope ?? null;
  const thread = useMainPages(scope, nav?.selectedGoalId ?? null, input.wantedPages);
  const { decisions, nodeGoalRevision, retryNode } = useMainDecisions(nav, input.lineKey, input.nodeGoal);
  const autonomyLock = useAutonomyLock(scope, nav);
  const recipientNote = useRecipient(scope, nav);

  /* R21: the newest request's own feedback; `not_found` (gone between the two reads) draws no block. */
  const newest = thread.pages[0]?.requests[0] ?? null;
  const [feedback] = useCoreQueries<unknown>('requests/read',
    newest === null || scope === null ? [] : [{ scope, input: { requestRoot: newest.requestRoot } }], { orNull: true });
  /* R22: an open answered card's body, read once (ruling 7); a failure is that card's “暂时读不到”. */
  const answered = (thread.pages[0]?.cards ?? []).filter((card) => card.answer?.bodyRef && input.foldOpen['card:' + card.cardKey]);
  const bodies = useCoreQueries<{ body?: unknown }>('materials/open', scope === null ? [] : answered.map((card) => ({
    scope, input: { ref: card.answer!.bodyRef, usage: 'historical_explanation' }, final: true })));

  const runs = useMemo(() => {
    const map = new Map<string, MainRunSource>();
    for (const page of thread.pages) for (const request of page.requests) for (const round of request.rounds) {
      if (round.runRef !== null) map.set(round.ref.queryJobId, { runRef: round.runRef, session: round.session, ended: round.status === 'ended' });
    }
    return map;
  }, [thread.pages]);

  const cardAnswers: Record<string, string | null> = {};
  answered.forEach((card, index) => {
    const body = bodies[index];
    if (body?.data !== undefined) cardAnswers[card.cardKey] = asText(body.data.body);
    else if (body?.error) cardAnswers[card.cardKey] = null;
  });
  const feedbackError = feedback?.error ?? null;
  const data = nav === null || (thread.pages.length === 0 && (!thread.settled || thread.error !== null)) ? null : adaptMain({
    nav, pages: thread.pages, decisions, older: thread.older, track: null,
    requestFeedback: newest === null || !feedback?.data ? null : mainRequestFeedbackOf(feedback.data, nav, requestRootKey(newest.requestRoot)),
    ...(autonomyLock === undefined ? {} : { autonomyLock }),
    cardAnswers, settingsHref: input.settingsHref, recipientNote,
    noticeSnapshot: input.snapshot?.value ?? null, noticeSnapshotError: input.snapshot?.failed === true,
  });
  const firstError = navRead.data === undefined ? navRead.error : thread.error ?? (feedback?.data === undefined ? feedbackError : null);
  return {
    nav, data, runs, error: firstError, lock: autonomyLock, retryNode, nodeGoalRevision,
    pendingSourceRequests: thread.pages[0]?.pendingSourceRequests ?? 0,
    loading: firstError === null && (navRead.isPending || (nav !== null && thread.pages.length === 0 && !thread.settled)),
    empty: navRead.data === null,
    retry: () => {
      if (navRead.error !== null) void navRead.refetch();
      thread.retry();
      if (feedbackError !== null) void feedback?.refetch();
    },
    wantsSnapshot: data !== null && data.pageLines.some((row) => row.reads === 'snapshot' && input.foldOpen[row.key] === true),
  };
}

/** R23: the settings snapshot, read only while a check notice is open (A4: an automatic-rework fold reads none). */
export function SnapshotReader({ onRead }: { onRead(read: { value: unknown; failed: boolean }): void }): null {
  const read = useSettingsQuery<unknown>('snapshot');
  useEffect(() => {
    if (read.data !== undefined) onRead({ value: read.data, failed: false });
    else if (read.error !== null) onRead({ value: null, failed: true });
  }, [read.data, read.error, onRead]);
  return null;
}
