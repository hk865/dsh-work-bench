/**
 * The full architecture page's reads (ArchOverview spec §3; ruling 7; lead Q2, Q8): boot's `readArchOverview` split
 * into one query per part, the independent ones in parallel, each invalidated by its own kinds instead of the whole
 * group rereading on every change. The parts: scope (bootstrap, then `goals/read` per workspace for `?goal=`, boot
 * `taskMapScope`), catalog (`architecture/read`; not_found = not adopted), observed (`architecture/observation-state`
 * and every page of `architecture/query`), files, lines, tasks (not_found = no plan), changes (not swallowed), each
 * workspace's operation rows and knowledge status (a failure drops that workspace), the search (its own query, after
 * the typing pauses), the work scope (only while 只看当前工作 is on), the selected node's note and the semantic layer
 * (only while its switch is on). The answers become the page's data through `adaptArchOverview`, unchanged.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { SemanticFlowV1, SemanticLinkV1, SemanticPageV1 } from '@dsh-workbench/workbench-contracts/semantic-layer';
import { RouteError, readyValue, type HostClient } from '../../api/client.js';
import { logReadError, pageTextOf } from '../../api/error-text.js';
import { useMemo } from 'react';
import { useCoreQuery, usePageQuery } from '../../api/hooks.js';
import { goalCandidatesOf } from '../../view-model/nav.js';
import { ArchMap } from '../../maps/arch-layout.js';
import {
  adaptArchOverview, SEMANTIC_CHECK_FAIL_WORD, type ArchCatalogRead, type ArchNoteRead, type ArchObservedRead, type ArchOperationRow,
  type ArchOverviewData, type ArchOverviewSource, type ArchSemanticRead,
} from '../../view-model/arch-overview.js';
import type { TaskMapGoalRead } from '../../view-model/task-map.js';
import { asRecord, asText } from '../../view-model/values.js';

const PAGE = 'ArchOverview' as const;
const ready = <T>(reply: unknown, route: string) => readyValue<T>(reply as Parameters<typeof readyValue>[0], route);
type GoalRef = { aggregateType: 'Goal'; projectId: string; goalId: string };

export type ArchScope = {
  scope: CoreScope; goal: ArchOverviewSource['goal']; goalRef: GoalRef | null; projectName: string;
  /** The project's workspaces: each reads its own operation rows and knowledge status. */
  workspaces: Array<{ scope: CoreScope; name: string }>;
};

/** `?goal=` in the first workspace that has it (not_found, forbidden: the next one); without it, the first
 * workspace and its current Goal. `null`: no workspace. */
async function readScope(client: HostClient, goalId: string | null, signal: AbortSignal): Promise<ArchScope | null> {
  const boot = await client.bootstrap(signal);
  const done = (scope: CoreScope, goal: { ref: GoalRef; read: TaskMapGoalRead } | null): ArchScope => ({
    scope, goalRef: goal ? goal.ref : null,
    goal: goal ? { id: goal.ref.goalId, ordinal: goal.read.ordinal ?? null, objective: asText(goal.read.goal.objective) } : null,
    projectName: boot.workspaces.find((entry) => entry.scope.workspaceId === scope.workspaceId)?.name ?? '',
    workspaces: boot.workspaces.filter((entry) => entry.scope.projectId === scope.projectId).map((entry) => ({ scope: entry.scope, name: entry.name })),
  });
  if (goalId === null) {
    const first = boot.workspaces[0];
    if (!first) return null;
    const { scope } = first;
    const list = ready<{ goals: Record<string, unknown>[] }>(
      await client.post('goals/list', scope, { workspace: scope }, signal), 'goals/list');
    const current = goalCandidatesOf(list.goals)[0];
    const id = asText(asRecord(current?.ref).goalId);
    if (!id) return done(scope, null);
    const ref: GoalRef = { aggregateType: 'Goal', projectId: scope.projectId, goalId: id };
    const read = await orNull(async () => ready<TaskMapGoalRead>(await client.post('goals/read', scope, ref, signal), 'goals/read'));
    return done(scope, read ? { ref, read } : null);
  }
  let denied: RouteError | null = null; let missing: RouteError | null = null;
  for (const { scope } of boot.workspaces) {
    const ref: GoalRef = { aggregateType: 'Goal', projectId: scope.projectId, goalId };
    try {
      return done(scope, { ref, read: ready<TaskMapGoalRead>(await client.post('goals/read', scope, ref, signal), 'goals/read') });
    } catch (error) {
      if (!(error instanceof RouteError) || (error.code !== 'not_found' && error.code !== 'forbidden')) throw error;
      if (error.code === 'not_found') missing = error; else denied = error;
    }
  }
  if (denied !== null) throw denied;
  if (missing !== null) throw missing;
  return null;
}

/** A read whose `not_found` is a fact of the page (not adopted, no observation, no plan), not a failure. */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try { return await read(); } catch (error) { if (error instanceof RouteError && error.code === 'not_found') return null; throw error; }
}

async function readObserved(client: HostClient, scope: CoreScope, signal: AbortSignal) {
  const observation = await orNull(async () => ready<NonNullable<ArchOverviewSource['observation']>>(
    await client.post('architecture/observation-state', scope, { workspace: scope }, signal), 'architecture/observation-state'));
  const capture = observation?.current?.persistedRef ?? null;
  if (capture === null) return { observation, observed: null };
  const nodes: ArchObservedRead['nodes'] = []; const edges: ArchObservedRead['edges'] = []; const unresolved: string[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page: ArchObservedRead = ready<ArchObservedRead>(await client.post('architecture/query', scope, {
      selection: { kind: 'observed', capture }, depth: 2, relations: ['dependency', 'interface'],
      page: { limit: 200, ...(after === null ? {} : { cursor: after }) },
    }, signal), 'architecture/query');
    nodes.push(...page.nodes); edges.push(...page.edges); unresolved.push(...page.unresolved);
    after = page.nextCursor ?? null;
    if (after === null) return { observation, observed: { nodes, edges, unresolved, nextCursor: null } };
  }
  throw new RouteError('architecture/query', 'pagination_limit', 'over 1000 pages');
}

/** Both semantic routes, every page (at most 100); each fails on its own (boot `readSemanticPages`). */
async function readSemantic(client: HostClient, scope: CoreScope, signal: AbortSignal): Promise<ArchSemanticRead> {
  const out: ArchSemanticRead = { links: null, flows: null, linkError: '', flowError: '', linkCap: false, flowCap: false };
  const every = async <T>(route: 'architecture/semantic-links' | 'architecture/semantic-flows', limit: number): Promise<T[]> => {
    const items: T[] = []; let cursor: string | null = null;
    for (let guard = 0; guard < 100; guard += 1) {
      const page: SemanticPageV1<T> = ready<SemanticPageV1<T>>(await client.post(route, scope, { scope: { kind: 'project' }, cursor, limit }, signal), route);
      items.push(...page.items); cursor = page.next ?? null;
      if (cursor === null) return items;
    }
    throw new RouteError(route, 'pagination_limit', 'over 100 pages');
  };
  const failText = (error: unknown) => (error instanceof RouteError ? pageTextOf(error) : SEMANTIC_CHECK_FAIL_WORD.network);
  try { out.links = await every<SemanticLinkV1>('architecture/semantic-links', 100); } catch (error) {
    logReadError(error);
    if (error instanceof RouteError && error.code === 'pagination_limit') out.linkCap = true; else out.linkError = failText(error);
  }
  try { out.flows = await every<SemanticFlowV1>('architecture/semantic-flows', 50); } catch (error) {
    logReadError(error);
    if (error instanceof RouteError && error.code === 'pagination_limit') out.flowCap = true; else out.flowError = failText(error);
  }
  return out;
}

/** What the page asks for beyond the first screen. `needle`: the trimmed search words once typing pauses;
 * `anchor`: `file:<path>` or `module:<moduleId>`, the selected node whose first note the detail shows. */
export type ArchDemand = { needle: string; workOnly: boolean; anchor: string | null; semantic: boolean; semPick: string | null };

export type ArchReads =
  | { status: 'loading' | 'empty'; scope: ArchScope | null }
  | { status: 'error'; scope: ArchScope | null; error: unknown; retry(): void }
  | { status: 'ready'; scope: ArchScope; data: ArchOverviewData; map: ArchMap; reloadSemantic(): void };

export function useArchReads(goalId: string | null, demand: ArchDemand): ArchReads {
  const scopeQ = usePageQuery<ArchScope | null>(PAGE, { part: 'scope', goal: goalId }, (client, signal) => readScope(client, goalId, signal));
  const found = scopeQ.data ?? null; const scope = found?.scope ?? null;
  const key = { p: scope?.projectId ?? null, w: scope?.workspaceId ?? null };
  const catalogQ = usePageQuery<{ catalog: ArchCatalogRead | null } | null>(PAGE, { part: 'catalog', ...key }, async (client, signal) => (scope === null ? null
    : { catalog: await orNull(async () => ready<ArchCatalogRead>(await client.post('architecture/read', scope, { selection: { kind: 'current' } }, signal), 'architecture/read')) }));
  const observedQ = usePageQuery<Awaited<ReturnType<typeof readObserved>> | null>(PAGE, { part: 'observed', ...key },
    (client, signal) => (scope === null ? Promise.resolve(null) : readObserved(client, scope, signal)));
  const filesQ = useCoreQuery<NonNullable<ArchOverviewSource['files']>>(scope, 'files/list', {});
  const linesQ = useCoreQuery<NonNullable<ArchOverviewSource['lines']>>(scope, 'lines/list', { workspace: scope });
  const goalRef = found?.goalRef ?? null;
  const tasksQ = usePageQuery<{ tasks: ArchOverviewSource['tasks'] } | null>(PAGE, { part: 'tasks', ...key, goal: goalRef?.goalId ?? null }, async (client, signal) => (scope === null ? null
    : { tasks: goalRef === null ? null : await orNull(async () => ready<NonNullable<ArchOverviewSource['tasks']>>(await client.post('tasks/query', scope, { goalRef }, signal), 'tasks/query')) }));
  /* The Goal's actual changes: only with a Goal, and `not_found` is not swallowed (E3A-6). */
  const changesQ = useCoreQuery<NonNullable<ArchOverviewSource['changes']>>(scope, 'architecture/change-scope', { goalRef }, { enabled: goalRef !== null });
  const opsQ = usePageQuery<Pick<ArchOverviewSource, 'operations' | 'knowledge'> & { workspaceNames: Record<string, string> } | null>(PAGE, { part: 'ops', p: key.p }, async (client, signal) => {
    if (found === null) return null;
    const operations: ArchOverviewSource['operations'] = {}; const knowledge: ArchOverviewSource['knowledge'] = {}; const workspaceNames: Record<string, string> = {};
    await Promise.all(found.workspaces.map(async (entry) => {
      const id = entry.scope.workspaceId; workspaceNames[id] = entry.name;
      const [ops, status] = await Promise.allSettled([
        client.post('role-lines/operations', entry.scope, { workspace: entry.scope }, signal).then((r) => ready<ArchOperationRow[]>(r, 'role-lines/operations')),
        client.post('knowledge/status', entry.scope, {}, signal).then((r) => ready<ArchOverviewSource['knowledge'][string]>(r, 'knowledge/status')),
      ]);
      if (ops.status === 'fulfilled') operations[id] = ops.value; else logReadError(ops.reason);
      /* `unsupported` is the answer "not a git checkout" (the Settings page reads it the same way): no bar, nothing to log */
      if (status.status === 'fulfilled') knowledge[id] = status.value;
      else if (!(status.reason instanceof RouteError && status.reason.code === 'unsupported')) logReadError(status.reason);
    }));
    return { operations, knowledge, workspaceNames };
  });
  const findQ = useCoreQuery<NonNullable<ArchOverviewSource['search']>>(scope, 'architecture/find',
    { needle: demand.needle, page: { afterCursor: null, limit: 6 } }, { enabled: demand.needle !== '' });
  /* read whether or not 只看当前工作 is on: the level's 正在处理 n 个 and 回到当前 use it (polish 121-178 package 3) */
  const workQ = useCoreQuery<NonNullable<ArchOverviewSource['work']>>(scope, 'architecture/work-scope', {});
  const anchorKey = demand.anchor;
  const anchor = anchorKey === null ? null : anchorKey.startsWith('file:') ? { kind: 'file' as const, path: anchorKey.slice(5) }
    : { kind: 'module' as const, moduleId: anchorKey.slice(7) };
  const noteQ = usePageQuery<ArchNoteRead | null>(PAGE, { part: 'note', ...key, anchor: anchorKey }, async (client, signal) => (scope === null || anchor === null ? null
    : (await orNull(async () => ready<ArchNoteRead>(await client.post('notes/list', scope, { anchor, limit: 1, cursor: null }, signal), 'notes/list'))) ?? { items: [] }));
  const semQ = usePageQuery<ArchSemanticRead | null>(PAGE, { part: 'semantic', ...key, on: String(demand.semantic) },
    (client, signal) => (scope === null || !demand.semantic ? Promise.resolve(null) : readSemantic(client, scope, signal)));

  const ready1 = found !== null && catalogQ.data != null && observedQ.data != null && filesQ.data !== undefined && linesQ.data !== undefined
    && tasksQ.data != null && opsQ.data != null && (goalRef === null || changesQ.data !== undefined);
  const work = workQ.data ?? null;
  const data = useMemo(() => {
    if (!ready1) return null;
    const source: ArchOverviewSource = {
      scope: found.scope, projectName: found.projectName, workspaceNames: opsQ.data!.workspaceNames, goal: found.goal,
      catalog: catalogQ.data!.catalog, observation: observedQ.data!.observation, observed: observedQ.data!.observed,
      changes: goalRef !== null ? changesQ.data ?? null : null, files: filesQ.data!, search: demand.needle !== '' ? findQ.data ?? null : null, work,
      tasks: tasksQ.data!.tasks, lines: linesQ.data!, notes: anchorKey !== null && noteQ.data ? { [anchorKey]: noteQ.data } : {},
      operations: opsQ.data!.operations, knowledge: opsQ.data!.knowledge, semantic: demand.semantic ? semQ.data ?? null : null,
    };
    return adaptArchOverview(source, { level: 'SYS', view: 'sem', selected: null, hover: null, q: demand.needle, workOnly: demand.workOnly,
      legend: false, theme: 'dark', semPick: demand.semPick });
  }, [ready1, found, catalogQ.data, observedQ.data, filesQ.data, linesQ.data, tasksQ.data, opsQ.data, changesQ.data, goalRef, findQ.data, work,
    noteQ.data, anchorKey, semQ.data, demand.needle, demand.workOnly, demand.semantic, demand.semPick]);
  /* The layout model depends only on the reads that shape the tree; a note, a search or the semantic layer keeps it
     (the board's `dataVersion` caches). */
  const map = useMemo(() => (data === null ? null : new ArchMap(data.repo)), [data === null, found, catalogQ.data, observedQ.data, filesQ.data, tasksQ.data, changesQ.data, work, linesQ.data]);

  const required = [scopeQ, catalogQ, observedQ, filesQ, linesQ, tasksQ, opsQ, ...(goalRef !== null ? [changesQ] : [])];
  const failed = required.find((q) => q.isError && q.data === undefined);
  if (scopeQ.isError && scopeQ.data === undefined) return { status: 'error', scope: null, error: scopeQ.error, retry: () => { void scopeQ.refetch(); } };
  if (scopeQ.data === undefined) return { status: 'loading', scope: null };
  if (found === null) return { status: 'empty', scope: null };
  if (failed) return { status: 'error', scope: found, error: failed.error, retry: () => { required.forEach((q) => { if (q.isError) void q.refetch(); }); } };
  if (data === null || map === null) return { status: 'loading', scope: found };
  return { status: 'ready', scope: found, data, map, reloadSemantic: () => { void semQ.refetch(); } };
}
