/**
 * The navigation read every page with a rail or a Goal bar shares (boot.ts `readNav`, E3-NAV §2.2/§2.4/§2.7/§2.11):
 * the Goal's workspace, the Goal list, the shown Goal's display and task graph, the lines, the adviser queue and the
 * inbox counts. It is one composite query per page and Goal (the Host has no single route for it); the archived
 * lines are their own query, read only while the rail's 已归档 row is open (E3N-3 N24: opening it never reads
 * `lines/list` again).
 */
import { useMemo } from 'react';
import type { BootstrapResponse, CoreRouteSuffix, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { usePageQuery } from '../../api/hooks.js';
import type { WorkbenchPageName } from '../../api/query-keys.js';
import { goalCandidatesOf } from '../../view-model/nav.js';
import { isFinishedGoalDisplayPhase, type GoalDisplayPhaseCode } from '../../view-model/task-map.js';
import { adaptNav, type NavData, type NavReads } from '../../view-model/nav.js';
import { asRecord, asText } from '../../view-model/values.js';
import type { RailPage } from './rail-view.js';

/** Each page keeps its own navigation cache entry; its Rail and Goal bar share it. */
const NAV_PAGE: Record<RailPage, WorkbenchPageName> = {
  main: 'Main', plan: 'Plan', decide: 'Decide', done: 'Done', member: 'Member', chain: 'Chain',
};

/** The raw replies `adaptNav` reads, the Goal this read chose and its workspace. */
export type NavRead = { reads: Omit<NavReads, 'archived'>; selectedGoalId: string | null; scope: CoreScope };

type QueuePage = { counts?: unknown; capabilities?: unknown; waitingAnswer?: unknown[]; nextCursor?: string | null };
type ArchivedPage = { rows?: unknown[]; nextCursor?: string | null };

const navGoalRef = (scope: CoreScope, goalId: string) => ({ aggregateType: 'Goal' as const, projectId: scope.projectId, goalId });

/**
 * The workspace that holds the Goal (boot.ts `taskMapScope`, decision 104-1): each workspace is asked once with
 * `goals/read`; `not_found` and `forbidden` mean "not here". After every workspace, `forbidden` is thrown first, then
 * `not_found`. Without a Goal it is the first workspace; no workspace at all is `null`.
 */
export async function scopeOfGoal(client: HostClient, workspaces: BootstrapResponse['workspaces'], goalId: string | null,
  signal: AbortSignal): Promise<CoreScope | null> {
  if (goalId === null) return workspaces[0]?.scope ?? null;
  let denied: RouteError | null = null;
  let missing: RouteError | null = null;
  for (const { scope } of workspaces) {
    try {
      readyValue(await client.post('goals/read', scope, navGoalRef(scope, goalId), signal), 'goals/read');
      return scope;
    } catch (error) {
      if (!(error instanceof RouteError) || (error.code !== 'not_found' && error.code !== 'forbidden')) throw error;
      if (error.code === 'not_found') missing = error;
      else denied = error;
    }
  }
  if (denied !== null) throw denied;
  if (missing !== null) throw missing;
  return null;
}

/** Every page of a paged read, in order (`decisions/queue`, `lines/archived`: 100 a page, `nextCursor` to the end, at
 * most 1000 pages as boot read them: a Host answering the same cursor again must not keep the page reading). */
async function allPages<T extends { nextCursor?: string | null }>(read: (cursor: string | null) => Promise<T>): Promise<T[]> {
  const pages: T[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page: T = await read(after);
    pages.push(page);
    after = page.nextCursor ?? null;
    if (after === null) break;
  }
  return pages;
}

/**
 * 优先显式选择，其次为最近更新的未结束目标，最后回退到最近的历史目标。 A failed adviser queue or inbox read
 * hides only its own part (logged); a Goal without an adopted Plan has no task graph (`not_found` is `null`).
 */
export async function readNav(client: HostClient, goalId: string | null, signal: AbortSignal): Promise<NavRead | null> {
  const boot = await client.bootstrap(signal);
  const scope = await scopeOfGoal(client, boot.workspaces, goalId, signal);
  if (scope === null) return null;
  const read = async <T>(route: CoreRouteSuffix, input: unknown): Promise<T> =>
    readyValue<T>(await client.post(route, scope, input, signal), route);
  const display = (id: string) => read<{ display: { phase: string } }>('goals/display', { goalRef: navGoalRef(scope, id) });

  const chrome = async () => {
    const goals = await read<{ goals: Array<Record<string, unknown>> }>('goals/list', { workspace: scope });
    let selected = goalId;
    let shown: unknown = null;
    if (selected !== null) shown = await display(selected);
    else {
      for (const entry of goalCandidatesOf(goals.goals)) {
        const id = asText(asRecord(entry.ref).goalId);
        if (id === '') continue;
        try {
          const answer = await display(id);
          if (selected === null) { selected = id; shown = answer; }
          if (!isFinishedGoalDisplayPhase(answer.display.phase as GoalDisplayPhaseCode)) { selected = id; shown = answer; break; }
        } catch (error) {
          if (!(error instanceof RouteError) || error.code !== 'not_found') throw error;
        }
      }
    }
    let tasks: unknown = undefined;
    if (selected !== null) {
      try {
        tasks = await read('tasks/query', { goalRef: navGoalRef(scope, selected) });
      } catch (error) {
        if (!(error instanceof RouteError) || error.code !== 'not_found') throw error;
        tasks = null;
      }
    }
    return { goals, selected, shown, tasks };
  };
  const adviserQueue = read('goals/adviser-queue', {}).catch((error: unknown) => { logReadError(error); return null; });
  /* The inbox is the workspace's; a failed count hides its rows' numbers (暂时读不到), not the page. Each Goal row
     counts its own cards from the same read, so every page of 100 cards is read. */
  const queue = allPages((cursor) => read<QueuePage>('decisions/queue', {
    workspace: scope, sections: ['waiting_answer', 'notices'], page: { limit: 100, ...(cursor === null ? {} : { cursor }) },
  })).then((pages) => ({
    counts: pages[0]?.counts,
    capabilities: pages.flatMap((page) => Array.isArray(page.capabilities) ? page.capabilities : []),
    waitingAnswer: pages.flatMap((page) => Array.isArray(page.waitingAnswer) ? page.waitingAnswer : []),
  }), () => null);
  const [main, lines, adviser, counts] = await Promise.all([chrome(), read('lines/list', { workspace: scope }), adviserQueue, queue]);
  return {
    reads: { goals: main.goals, lines, display: main.shown, queue: counts, adviserQueue: adviser, phase: main.tasks, tasks: main.tasks,
      projectName: boot.workspaces.find((workspace) => workspace.scope.workspaceId === scope.workspaceId)?.name ?? '' },
    selectedGoalId: main.selected,
    scope,
  };
}

/** The navigation read of one page for one Goal (`null`: the first unfinished Goal). The Rail and the Goal bar of
 * the same page share it. */
export function useNav(page: RailPage, goalId: string | null) {
  return usePageQuery(NAV_PAGE[page], { part: 'nav', goal: goalId }, (client, signal) => readNav(client, goalId, signal));
}

/** The same read as page data (`adaptNav`), for the controls that need no archived lines (the Goal bar, the
 * autonomy menu); `null` until it answers or when there is no workspace. */
export function useNavData(page: RailPage, goalId: string | null): NavData | null {
  const read = useNav(page, goalId).data ?? null;
  return useMemo(() => read === null ? null : adaptNav(read.reads, read.selectedGoalId, read.scope), [read]);
}

/** The archived lines of the workspace, every page; mounted only while the rail's 已归档 row is open. */
export function useArchivedLines(page: RailPage, scope: CoreScope) {
  return usePageQuery(NAV_PAGE[page], { part: 'archived', project: scope.projectId, workspace: scope.workspaceId }, async (client, signal) => ({
    rows: (await allPages((cursor) => client.post('lines/archived', scope, {
      workspace: scope, page: { limit: 100, ...(cursor === null ? {} : { cursor }) },
    }, signal).then((reply) => readyValue<ArchivedPage>(reply, 'lines/archived')))).flatMap((page) => page.rows ?? []),
  }));
}
