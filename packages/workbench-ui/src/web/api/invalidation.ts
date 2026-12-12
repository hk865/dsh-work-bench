/**
 * Which cached reads a change notice makes stale (lead ruling 6, foundation §3.5–§3.6). A notice names one
 * project and its kinds; a read is stale when its project is among the dirty ones and the kinds its route
 * depends on meet the dirty kinds. A route not in the table depends on every commit kind ("not sure: read
 * again"); the handle kinds `driver` and `command` reach only the routes that list them. Connecting,
 * reconnecting, `reset` and a changed token make everything stale (`all`). A finished read of an immutable
 * thing (`messages/body`, `materials/open`, or a query marked `final`, e.g. an ended Run's steps) is never
 * read again (ruling 7).
 */
import type { ChangeKind } from '@dsh-workbench/workbench-contracts/host-http';

/** The nine kinds a commit can carry; "every kind" for a route the table is not sure about. */
export const COMMIT_KINDS: readonly ChangeKind[] = [
  'project', 'goals', 'tasks', 'executions', 'sessions', 'messages', 'queries', 'architecture', 'other',
];

const TABLE: ReadonlyArray<readonly [routes: readonly string[], kinds: readonly ChangeKind[]]> = [
  [['bootstrap', 'settings/snapshot', 'workspaces/registration', 'completion-policies/read'], ['project']],
  [['verification/installed-checks'], ['project', 'tasks']],
  [['projects/role-limits', 'role-lines/allocation', 'role-lines/read', 'role-lines/operations'],
    ['project', 'sessions', 'other']],
  [['autonomy-rules'], ['project', 'other']],
  [['architecture/read', 'architecture/query', 'architecture/find', 'architecture/observation-state',
    'architecture/proposal-batch-files', 'architecture/semantic-links', 'architecture/semantic-flows', 'notes/list',
    'knowledge/status', 'knowledge/problems', 'knowledge/recovery-items'], ['architecture', 'project', 'other']],
  [['architecture/change-scope', 'architecture/work-scope'], ['architecture', 'tasks', 'executions', 'sessions', 'other']],
  [['files/list', 'files/read', 'files/uncommitted', 'files/external-symbols'], ['architecture', 'executions', 'tasks', 'other']],
  [['messages/body'], ['messages']],
  [['messages/read', 'messages/view'], ['messages', 'sessions', 'queries']],
  [['queries/read', 'queries/answer'], ['queries']],
  [['executions/steps', 'executions/running-commands', 'network/read'], ['executions']],
  [['executions/read', 'executions/brief', 'executions/history', 'executions/list', 'controls/read',
    'host/reconcile-report'], ['executions', 'tasks', 'queries', 'sessions']],
  [['tasks/timeline'], ['executions', 'tasks', 'queries', 'goals', 'sessions']],
  [['sessions/read', 'sessions/facts', 'sessions/history'], ['sessions', 'executions', 'messages', 'queries']],
  [['workflow/driver-read'], ['driver', 'goals']],
  [['commands/read'], ['command']],
];
const ROUTE_KINDS = new Map(TABLE.flatMap(([routes, kinds]) => routes.map(route => [route, kinds] as const)));

/** Reads that never change once they answered `ready`. */
const FINAL_ROUTES: ReadonlySet<string> = new Set(['messages/body', 'materials/open']);

function routeKinds(route: string): readonly ChangeKind[] {
  if (route.startsWith('activity/')) return ROUTE_KINDS.get('tasks/timeline') ?? COMMIT_KINDS;
  if (route.startsWith('settings/')) return ['project'];
  return ROUTE_KINDS.get(route) ?? COMMIT_KINDS;
}

/** The notices one flush round has to apply. */
export type Dirty = { all: boolean; projects: Map<string, Set<ChangeKind>> };

/** The projects and routes a composite `page` read touched on its last success (foundation §3.5). */
export type Touch = { projects: Set<string>; routes: Set<string> };

type QueryLike = {
  queryKey: readonly unknown[];
  queryHash: string;
  meta?: Readonly<Record<string, unknown>> | undefined;
  state: { data: unknown };
};

function meets(kinds: ReadonlySet<ChangeKind> | undefined, route: string): boolean {
  return kinds !== undefined && routeKinds(route).some(kind => kinds.has(kind));
}

/** A global read (bootstrap, a settings route) follows `project` notices of any project. */
function anyProjectMeets(dirty: Dirty, route: string): boolean {
  return [...dirty.projects.values()].some(kinds => meets(kinds, route));
}

export function queryAffected(query: QueryLike, dirty: Dirty, touches: ReadonlyMap<string, Touch>): boolean {
  const [family, projectId, , route] = query.queryKey;
  const final = query.meta?.['final'] === true || (family === 'core' && FINAL_ROUTES.has(String(route)));
  if (final && query.state.data !== undefined) return false;
  if (dirty.all) return true;
  if (family === 'bootstrap') return anyProjectMeets(dirty, 'bootstrap');
  if (family === 'settings') return anyProjectMeets(dirty, 'settings/snapshot');
  if (family === 'core') return meets(dirty.projects.get(String(projectId)), String(route));
  if (family === 'page') {
    const touch = touches.get(query.queryHash);
    if (touch === undefined) return dirty.projects.size > 0;
    return [...touch.routes].some(read => read === 'bootstrap' || read.startsWith('settings/')
      ? anyProjectMeets(dirty, read)
      : [...touch.projects].some(project => meets(dirty.projects.get(project), read)));
  }
  return dirty.projects.size > 0;
}
