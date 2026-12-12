/**
 * The app's page addresses (shared-components spec §0 item 5: a component takes `to: string` and never builds an
 * address itself; ruling 3's address table). Beside `routes.tsx`, not in it: the route table will import the pages,
 * and the pages' components import these.
 */
import { WORKBENCH_PAGES, type WorkbenchPage } from '@dsh-workbench/workbench-contracts/host-http';

/** A page's route name (ruling 3: `main`, `tasks`, `plan`, …). */
export type PageRoute = WorkbenchPage['route'];

/**
 * One page address inside the app (`/main?goal=…`), for a router `Link`. Empty and missing values are left out,
 * so a link never carries `?goal=` with nothing after it (nav.ts `goalHref`'s rule, on the new routes).
 */
export function hrefOf(route: PageRoute, query: Readonly<Record<string, string | null | undefined>> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, value);
  }
  const search = params.toString();
  return '/' + route + (search === '' ? '' : '?' + search);
}

/**
 * The 需要你决定 page's address (polish 121-178, review 3a-2): `goal` names the Goal whose project (workspace) the page
 * reads; `all=1` shows that workspace's whole queue instead of the Goal's own. A Host has many projects, so leaving
 * the Goal out would read the first one.
 */
export function decideHrefOf(goalId: string | null, all: boolean): string {
  return hrefOf('decide', { goal: goalId, all: all ? '1' : null });
}

/** The 需要你决定 page's address read: the Goal that names the workspace, and the queue's Goal filter (none with `all=1`). */
export function decideAddressOf(params: URLSearchParams): { goal: string | null; filter: string | null } {
  const goal = params.get('goal') || null;
  return { goal, filter: params.get('all') === '1' ? null : goal };
}

/**
 * The line open in the conversation, as its two address values (ruling 4), to carry when the big pane opens or closes
 * (lead ruling 12-01: the conversation does not jump back to the secretary). An address without them gives nothing.
 */
export function lineQueryOf(params: URLSearchParams): { lineProject: string | null; lineSession: string | null } {
  return { lineProject: params.get('lineProject'), lineSession: params.get('lineSession') };
}

/** A whole line's page (成员 or 执行链): the Goal and the line's two identity values (nav.ts `lineHref`'s rule, on the new routes). */
export function linePageHref(route: 'member' | 'chain', goalId: string | null, key: { projectId: string; sessionId: string }): string {
  if (key.projectId === '' || key.sessionId === '') return hrefOf(route, { goal: goalId });
  return hrefOf(route, { goal: goalId, lineProject: key.projectId, lineSession: key.sessionId });
}

/** Ruling 3: a `from` value names a route; an old board name (`Main`, `TaskMap`, …) is read as its route. */
export function routeOfFrom(value: string | null): PageRoute | null {
  return WORKBENCH_PAGES.find((page) => page.route === value || page.page === value)?.route ?? null;
}

/** The pages with the left rail, the only pages the settings page returns to (boot.ts `SETTINGS_BACK_BOARDS`; the task
 * map and the architecture as the big pane beside Main's rail, layout 121-176). */
const SETTINGS_BACK: ReadonlySet<PageRoute> = new Set<PageRoute>(['main', 'tasks', 'architecture', 'plan', 'decide', 'done', 'member', 'chain']);

/** The rail-foot link: the settings page with every query value of the page it was opened from (its route's
 * `pathname`, `/tasks` beside the big pane), plus `from`. */
export function settingsHrefOf(pathname: string, search: string): string {
  const query = new URLSearchParams(search);
  query.delete('from');
  query.set('from', pathname.replace(/^\//, ''));
  return '/settings?' + query.toString();
}

/** The settings page's 返回工作台: the page it was opened from, with that page's query; otherwise Main. */
export function settingsBackHrefOf(search: string): string {
  const query = new URLSearchParams(search);
  const from = routeOfFrom(query.get('from'));
  query.delete('from');
  const rest = query.toString();
  return '/' + (from !== null && SETTINGS_BACK.has(from) ? from : 'main') + (rest === '' ? '' : '?' + rest);
}
