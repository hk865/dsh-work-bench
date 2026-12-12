/**
 * The Plan page's reads (Plan spec §3; rulings 6, 7), boot `readPlan` split by route: the navigation read the rail
 * and the Goal bar share, the Goal's first `main/read` page (Plan A ruling 2: no 更早), the queue's cards, the newest
 * ideas round's candidate and its card facts, the adopted versions, and the trace only while its tab is open. Reads
 * that do not depend on each other run side by side; the open line is the line view's own read and each Run block
 * reads its own steps. The conversion stays view-model's (`adaptMain` + `adaptPlan`).
 */
import { useEffect, useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import type { SessionHistoryEntry } from '@dsh-workbench/workbench-contracts/session-activity';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useCoreQueries, useCoreQuery, usePageQuery } from '../../api/hooks.js';
import { useNav } from '../../components/Rail/index.js';
import { adaptDecide, taskTripleOf, type DecideData, type DecisionQueueReadV1 } from '../../view-model/decide.js';
import { adaptMain, type MainPageV1 } from '../../view-model/main.js';
import { traceOf } from '../../view-model/member.js';
import { adaptNav, type NavData } from '../../view-model/nav.js';
import {
  adaptPlan, candidateReadOf, ideasRoundOf, versionRowsOf,
  type MainPageRead, type PlanCandidateFacts, type PlanCandidateRead, type PlanData,
} from '../../view-model/plan.js';

export const goalRefOf = (scope: CoreScope, goalId: string) => ({ aggregateType: 'Goal' as const, projectId: scope.projectId, goalId });

/** A conversation round's Run and the session that ran it (the raw-record link). */
export type RoundRun = { runRef: QueryRunRef; session: SessionRef | null };

type VersionsPage = { items: { revision: number; at: string | null; reasonLabel: string }[] };

/**
 * The queue's cards (boot `readDecisionQueue` as Plan called it: no card details, no node reviews, no notice tokens):
 * every page of 100, and the task graph of each card's Goal other than the shown one (the navigation read holds it).
 */
async function readCards(client: HostClient, scope: CoreScope, shownGoal: string | null, signal: AbortSignal) {
  const pages: DecisionQueueReadV1[] = [];
  let after: string | null = null;
  do {
    const page: DecisionQueueReadV1 = readyValue(await client.post('decisions/queue', scope, {
      workspace: scope, sections: ['waiting_answer', 'notices'], page: { limit: 100, ...(after === null ? {} : { cursor: after }) },
    }, signal), 'decisions/queue');
    pages.push(page);
    after = page.nextCursor ?? null;
  } while (after !== null);
  const tasks: Record<string, unknown | null> = {};
  const cards = pages.flatMap((page) => [...(page.waitingAnswer ?? []), ...(page.answeredPendingApplication ?? []), ...(page.history ?? [])]);
  for (const id of new Set(cards.map((card) => taskTripleOf(card)?.goalId ?? ''))) {
    if (id === '' || id === shownGoal) continue;
    try {
      tasks[id] = readyValue(await client.post('tasks/query', scope, { goalRef: goalRefOf(scope, id) }, signal), 'tasks/query');
    } catch (error) {
      if (!(error instanceof RouteError) || error.code !== 'not_found') throw error;
      tasks[id] = null;
    }
  }
  return { pages, tasks };
}

export type PlanRead = {
  nav: NavData | null;
  data: PlanData | null;
  /** Each conversation round's Run, by the round's query job id. */
  runs: ReadonlyMap<string, RoundRun>;
  /** none: the project has no workspace to read. */
  state: 'loading' | 'error' | 'ready' | 'none';
  error: unknown;
  retry(): void;
};

export function usePlanRead(goalId: string | null, trace: boolean): PlanRead {
  const navQ = useNav('plan', goalId);
  const read = navQ.data ?? null;
  const nav = useMemo(() => (read === null ? null : adaptNav(read.reads, read.selectedGoalId, read.scope)), [read]);
  const scope = nav?.scope ?? null;
  const goal = nav?.selectedGoalId ?? null;

  const [mainQ] = useCoreQueries<MainPageRead | null>('main/read',
    scope === null ? [] : [{ scope, input: { goalId: goal, cursor: null } }], { orNull: true });
  const cardsQ = usePageQuery('Plan', { part: 'cards', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null, goal },
    (client, signal) => (scope === null ? Promise.resolve(null) : readCards(client, scope, goal, signal)));
  const [versionsQ] = useCoreQueries<VersionsPage | null>('plans/versions',
    scope === null || goal === null ? [] : [{ scope, input: { goalId: goal, limit: 50, cursor: null } }], { orNull: true });

  const page = mainQ?.data ?? null;
  const found = page === null ? null : ideasRoundOf([page], goal);
  const candInput = scope !== null && goal !== null && found !== null && found.request.candidate !== null
    ? { goalRef: goalRefOf(scope, goal), requestRef: found.request.requestRoot } : null;
  const [candQ] = useCoreQueries<unknown>('plans/request-candidate',
    candInput === null || scope === null ? [] : [{ scope, input: candInput }], { orNull: true });
  /* `not_found` is "no candidate"; any other failure only makes the plan card unconnected (M8), never the page. */
  const candRaw = candQ === undefined ? undefined : candQ.error !== null ? 'error' as const : candQ.data;
  const head = candRaw === undefined || candRaw === 'error' || candRaw === null ? null : candidateReadOf(candRaw).head;
  const factsQ = useCoreQuery<PlanCandidateFacts>(head !== null && goal !== null ? scope : null, 'decisions/candidate-card',
    scope === null || goal === null || head === null ? null : { goalRef: goalRefOf(scope, goal), proposalRef: head.ref });
  useEffect(() => { if (factsQ.error !== null) logReadError(factsQ.error); }, [factsQ.error]);

  /* 轨迹: the newest request's owner, else the first round's session (boot `readMainThread` §2.3 step 5). */
  const owner = useMemo(() => {
    if (!trace || page === null) return null;
    const withOwner = page.requests.find((entry) => entry.owner !== null);
    if (withOwner?.owner) return { projectId: withOwner.owner.projectId, sessionId: withOwner.owner.sessionId };
    const session = page.requests[0]?.rounds[0]?.session ?? null;
    return session === null ? null : { projectId: session.projectId, sessionId: session.sessionId };
  }, [trace, page]);
  const [traceQ] = useCoreQueries<{ items: SessionHistoryEntry[] } | null>('sessions/history',
    owner === null || scope === null ? [] : [{ scope, input: { sessionRef: owner, afterCursor: null, throughCursor: null, limit: 100 } }],
    { orNull: true });

  const cards = cardsQ.data ?? null;
  /* A failed queue read hides the cards only; it is not the page's failure. */
  const decisions = useMemo<DecideData | null>(() => {
    if (nav === null || scope === null || cards === null) return null;
    return adaptDecide({
      nav, scope, workspaceRevision: 0, queue: cards.pages, candidates: {}, selectedGoalId: goal,
      tasks: { ...cards.tasks, ...(goal === null ? {} : { [goal]: nav.tasks }) },
    }, { tab: 'open', goalFilter: null, selectedCardKey: null, factsOpen: false, step: null, form: {}, lineKey: null });
  }, [nav, scope, cards, goal]);

  const versionsRead = versionsQ?.data;
  const facts = factsQ.data ?? null;
  const traceItems = traceQ?.data;
  const mainRead = mainQ?.data;
  const data = useMemo<PlanData | null>(() => {
    if (nav === null || mainRead === undefined) return null;
    const pages = mainRead === null ? [] : [mainRead];
    const cand: PlanCandidateRead | null = candRaw === undefined ? null
      : candRaw === 'error' || candRaw === null ? { head: null, status: 'closed', impact: { marks: [] }, facts: null, error: candRaw === 'error' }
        : { ...candidateReadOf(candRaw), facts };
    const track = !trace ? null : owner === null ? [] : traceItems === undefined ? null
      : traceOf(traceItems?.items ?? []).map((row) => ({ at: row.at, type: row.kind, id: row.recordId, summary: '' }));
    const main = adaptMain({ nav, pages: pages as unknown as MainPageV1[], decisions, older: null, track, requestFeedback: null });
    return adaptPlan({ main, pages, cand, versions: versionsRead == null ? [] : versionRowsOf(versionsRead), adoptNote: '', adoptError: null });
  }, [nav, mainRead, candRaw, facts, decisions, versionsRead, trace, owner, traceItems]);

  const runs = useMemo(() => {
    const out = new Map<string, RoundRun>();
    for (const request of page?.requests ?? []) {
      for (const round of request.rounds) if (round.runRef !== null) out.set(round.ref.queryJobId, { runRef: round.runRef, session: round.session });
    }
    return out;
  }, [page]);

  const error = navQ.error ?? mainQ?.error ?? versionsQ?.error ?? null;
  const state: PlanRead['state'] = navQ.isPending ? 'loading'
    : read === null ? (navQ.error !== null ? 'error' : 'none')
      : data === null ? (mainQ?.error ? 'error' : 'loading')
        : versionsQ?.error && versionsRead === undefined ? 'error' : 'ready';
  return {
    nav, data, runs, state, error,
    retry: () => { void navQ.refetch(); void mainQ?.refetch(); void versionsQ?.refetch(); },
  };
}
