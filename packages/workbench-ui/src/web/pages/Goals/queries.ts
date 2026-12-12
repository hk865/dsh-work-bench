/**
 * The Goals page's reads (Goals spec §3; ruling 7: one query per route, the independent ones in parallel), the same
 * reads boot.ts `readGoals` made one after another: the workspace of `?goal=` (`goals/read` in each workspace; without
 * `?goal=` the first workspace), `goals/list`, `goals/display` for each row whose list phase is null (`not_found`
 * skips the row), `lines/list`, `goals/conflicts`, `tasks/query` for every Goal (`not_found` is no plan),
 * `architecture/read` only while there is a conflict card, and `workflow/driver-read` for each RUNNING Goal
 * (`not_found` skips it; another failure is only logged). Everything goes through `adaptGoals`. The right panel's
 * file, command and Diff reads are the shared AuxPanel's own.
 */
import { useEffect, useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { logReadError } from '../../api/error-text.js';
import { useBootstrap, useCoreQueries, useCoreQuery, usePageQuery, type CoreRead } from '../../api/hooks.js';
import { scopeOfGoal } from '../../components/Rail/queries.js';
import type { DecisionCardV1 } from '../../view-model/decide.js';
import { adaptGoals, type GoalsData } from '../../view-model/goals.js';
import { isFinishedGoalDisplayPhase, type GoalDisplayPhaseCode } from '../../view-model/task-map.js';
import { asRecord, asText } from '../../view-model/values.js';

export type GoalsRead = {
  state: 'loading' | 'error' | 'ready';
  error: unknown;
  retry(): void;
  scope: CoreScope | null;
  data: GoalsData | null;
  /** The conflict card as read (`cards[0]`, spec Q5: only the first card), for the answer write. */
  card: DecisionCardV1 | null;
  /** When `goals/list` last answered: an action's failure words stay until the next successful read (GB:659). */
  stamp: number;
};

type Row = Record<string, unknown>;
const idOf = (row: Row) => asText(asRecord(row.ref).goalId);
const listPhaseOf = (row: Row): string | null => {
  const phase = row.display === undefined || row.display === null ? null : asRecord(row.display).phase;
  return typeof phase === 'string' && phase !== '' ? phase : null;
};
const displayPhaseOf = (value: unknown) => asText(asRecord(asRecord(value).display).phase);

/* One number per answer object: TanStack keeps an unchanged answer's object (structural sharing), so a new number is
   a new answer, whatever the clock says. */
const answerIds = new WeakMap<object, number>();
let lastAnswerId = 0;
function answerId(data: unknown): string {
  if (typeof data !== 'object' || data === null) return String(data);
  let id = answerIds.get(data);
  if (id === undefined) { id = ++lastAnswerId; answerIds.set(data, id); }
  return String(id);
}

/** The Goal the page calls current: `?goal=`, else the first Goal in order whose display is not finished (boot:5536-5554). */
function selectedOf(rows: readonly Row[], displays: ReadonlyMap<string, unknown>, goalParam: string | null): string | null {
  if (goalParam !== null) return goalParam;
  const ordered = rows.map((row, index) => ({ row, order: typeof row.order === 'number' ? row.order : index })).sort((a, b) => a.order - b.order);
  for (const { row } of ordered) {
    const id = idOf(row);
    const shown = displays.get(id);
    const phase = listPhaseOf(row) ?? (shown == null ? '' : displayPhaseOf(shown));
    if (id !== '' && phase !== '' && !isFinishedGoalDisplayPhase(phase as GoalDisplayPhaseCode)) return id;
  }
  return null;
}

export function useGoalsRead(goalParam: string | null): GoalsRead {
  const workspaces = useBootstrap().data?.workspaces ?? [];
  const scopeQ = usePageQuery('Goals', { part: 'scope', goal: goalParam }, (client, signal) => scopeOfGoal(client, workspaces, goalParam, signal));
  const scope = scopeQ.data ?? null;
  const ws = scope === null ? null : { workspace: scope };
  const listQ = useCoreQuery<{ goals?: unknown[] }>(scope, 'goals/list', ws);
  const linesQ = useCoreQuery<unknown>(scope, 'lines/list', ws);
  const conflictsQ = useCoreQuery<{ cards?: unknown[] }>(scope, 'goals/conflicts', ws);
  const rows = (Array.isArray(listQ.data?.goals) ? listQ.data.goals : []).map((entry) => asRecord(entry));
  const ids = rows.map(idOf).filter((id) => id !== '');
  const nullPhase = rows.filter((row) => listPhaseOf(row) === null).map(idOf).filter((id) => id !== '');
  const byGoal = (list: readonly string[]): CoreRead[] => (scope === null ? []
    : list.map((goalId) => ({ scope, input: { goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId } } })));
  const displayQs = useCoreQueries<unknown>('goals/display', byGoal(nullPhase), { orNull: true });
  const taskQs = useCoreQueries<unknown>('tasks/query', byGoal(ids), { orNull: true });
  const card = (conflictsQ.data?.cards?.[0] ?? null) as DecisionCardV1 | null;
  const [archQ] = useCoreQueries<unknown>('architecture/read', scope !== null && card !== null ? [{ scope, input: { selection: { kind: 'current' } } }] : [],
    { orNull: true });
  const displays = new Map(nullPhase.map((id, i) => [id, displayQs[i]?.data]));
  const running = nullPhase.filter((id) => displayPhaseOf(displays.get(id)) === 'RUNNING');
  const driverQs = useCoreQueries<unknown>('workflow/driver-read', byGoal(running), { orNull: true });
  /* boot:5615-5618: a driver read that fails for another reason than not_found is only logged */
  const driverFail = driverQs.map((q) => q.errorUpdatedAt).join(',');
  useEffect(() => { driverQs.forEach((q) => { if (q.error !== null) logReadError(q.error); }); }, [driverFail]); // eslint-disable-line react-hooks/exhaustive-deps

  const required = [scopeQ, ...(scope === null ? [] : [listQ, linesQ, conflictsQ, ...displayQs, ...taskQs, ...(archQ ? [archQ] : [])])];
  const failed = required.find((q) => q.data === undefined && q.error !== null);
  const pending = [...required, ...driverQs].some((q) => q.data === undefined && q.error === null);
  const ready = !pending && failed === undefined;
  /* the answers are the inputs: one key of which answer each read holds, so the conversion runs once per new answer */
  const answered = [...required, ...driverQs].map((q) => answerId(q.data)).join(',');
  const adapted = useMemo((): { data: GoalsData | null; error: unknown } => {
    if (!ready) return { data: null, error: null };
    /* no workspace (boot:5517): the page is drawn on empty data, 0 个目标 and an empty map */
    if (scope === null) return { data: adaptGoals({ goals: null }, null), error: null };
    try {
      return {
        data: adaptGoals({
          goals: listQ.data, displays: Object.fromEntries([...displays].filter(([, v]) => v != null)), lines: linesQ.data, conflicts: conflictsQ.data,
          tasks: Object.fromEntries(ids.map((id, i) => [id, taskQs[i]?.data ?? null])),
          drivers: Object.fromEntries(running.map((id, i) => [id, driverQs[i]?.data]).filter(([, v]) => v != null)),
          architecture: archQ?.data ?? null, projectId: scope.projectId, scope,
          projectName: workspaces.find((workspace) => workspace.scope.workspaceId === scope.workspaceId)?.name ?? '',
        }, selectedOf(rows, displays, goalParam)),
        error: null,
      };
    } catch (error) {
      return { data: null, error };
    }
  }, [ready, answered, goalParam]); // eslint-disable-line react-hooks/exhaustive-deps
  const error = failed?.error ?? adapted.error;
  return {
    state: error !== null && error !== undefined ? 'error' : ready ? 'ready' : 'loading',
    error,
    retry: () => { required.forEach((q) => { if (q.error !== null) void q.refetch(); }); },
    scope,
    data: adapted.data,
    card,
    stamp: listQ.dataUpdatedAt,
  };
}
