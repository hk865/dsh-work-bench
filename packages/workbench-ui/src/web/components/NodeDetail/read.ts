/**
 * A task's detail read (boot `readNodeDetail` :5955-6035; the task map page, Main's and Decide's right panels):
 * `graph/detail` summary, then its participants and risks pages (ten at most each), the actual files against their own
 * workspace's HEAD (`files/uncommitted`, 100 paths in all), the architecture catalog when a path or module needs a name,
 * and the acceptedAt of the row's disposition change. Independent reads go side by side (ruling 7); the conversion is
 * the view-model's `adaptTaskMapDetail`.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { WorkbenchPageName } from '../../api/query-keys.js';
import type { UncommittedFilesV1, UncommittedFileV1 } from '@dsh-workbench/workbench-contracts/workspace-files';
import { qualifyProjectPath } from '@dsh-workbench/workbench-contracts/workspace-path';
import { readyValue, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { usePageQuery } from '../../api/hooks.js';
import {
  adaptTaskMapDetail, localShortAt, type TaskMapGraphRead, type TaskMapNodeDetailData, type TaskMapParticipantRead, type TaskMapRiskRead,
  type TaskMapSummaryRead, type TaskMapUncommittedRead,
} from '../../view-model/task-map.js';
import { asRecord, asText } from '../../view-model/values.js';

export type GoalRef = { aggregateType: 'Goal'; projectId: string; goalId: string };
const ready = <T>(reply: unknown, route: string) => readyValue<T>(reply as Parameters<typeof readyValue>[0], route);

/** A read that only adds a line: its failure is logged and hides the line. */
export async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  try { return await read(); } catch (error) { logReadError(error); return null; }
}

/** The task's row of the graph and the `graph/detail` node that names it. */
export function nodeOf(graph: TaskMapGraphRead, taskId: string) {
  const planRef = graph.plan.ref;
  const row = graph.tasks.map(asRecord).find((entry) => asText(asRecord(entry.ref).taskId) === taskId);
  if (row === undefined || planRef === undefined) return null;
  return { row, node: { kind: 'task' as const, ref: row.ref, planRef } };
}

/** An adopted revision's acceptedAt never changes: it is kept by its whole PlanRef. */
const ACCEPTED_AT = new Map<string, string>();
export async function acceptedAtText(client: HostClient, scope: CoreScope, goalRef: GoalRef, setIn: unknown, signal: AbortSignal): Promise<string> {
  const r = asRecord(setIn);
  const key = asText(r.planId) === '' || asText(r.projectId) === '' ? ''
    : asText(r.projectId) + '/' + asText(r.planId) + '@' + (typeof r.revision === 'number' ? String(r.revision) : '');
  if (key === '') return '';
  let at = ACCEPTED_AT.get(key) ?? '';
  if (at === '') {
    try {
      at = asText(ready<{ plan?: { acceptedAt?: unknown } }>(await client.post('tasks/query', scope, { goalRef, planRef: setIn }, signal), 'tasks/query').plan?.acceptedAt);
    } catch { at = ''; }
    if (at === '') return '';
    ACCEPTED_AT.set(key, at);
  }
  return localShortAt(at);
}

/** Each actual file against its own workspace's HEAD, at most 100 paths in all; one workspace failing hides its numbers. */
async function readUncommitted(client: HostClient, scope: CoreScope, entries: ReadonlyArray<{ workspaceId: string; path: string }>,
  signal: AbortSignal): Promise<TaskMapUncommittedRead> {
  const grouped = new Map<string, string[]>();
  for (const e of entries) {
    if (e.path === '') continue;
    const paths = grouped.get(e.workspaceId) ?? [];
    if (!paths.includes(e.path)) paths.push(e.path);
    grouped.set(e.workspaceId, paths);
  }
  const files: UncommittedFileV1[] = [];
  let repository: 'git' | 'not_git' | null = null;
  let remaining = 100;
  for (const [workspaceId, paths] of grouped) {
    if (remaining <= 0) break;
    const capped = paths.slice(0, remaining);
    remaining -= capped.length;
    if (capped.length === 0) continue;
    try {
      const collected: UncommittedFileV1[] = [];
      for (let i = 0; i < capped.length; i += 100) {
        const page = ready<UncommittedFilesV1>(await client.post('files/uncommitted', { ...scope, workspaceId },
          { workspace: { aggregateType: 'Workspace', projectId: scope.projectId, workspaceId }, paths: capped.slice(i, i + 100) }, signal), 'files/uncommitted');
        if (page.repository !== 'git') { if (repository === null) repository = 'not_git'; continue; }
        repository = 'git';
        for (const f of page.files) collected.push({ ...f, path: qualifyProjectPath(workspaceId, f.path, scope.workspaceId) });
      }
      files.push(...collected);
    } catch { /* one workspace's failed read leaves its files without numbers */ }
  }
  return repository === 'git' ? { repository: 'git' as const, files } : null;
}

export type NodeDetailRead = { detail: TaskMapNodeDetailData; row: Record<string, unknown>; node: NonNullable<ReturnType<typeof nodeOf>>['node'] };

/** One task's detail; null: the task is not in the graph (or the graph has no adopted plan). `state` and `why` are
 * the map's own for the task; `reviewPending`: a node review waits on it (the task map page reads that itself). */
export async function readNodeDetail(client: HostClient, scope: CoreScope, goalRef: GoalRef, graph: TaskMapGraphRead, taskId: string,
  look: { state: string; why: string; reviewPending: boolean }, signal: AbortSignal): Promise<NodeDetailRead | null> {
  const hit = nodeOf(graph, taskId);
  if (hit === null) return null;
  const { row, node } = hit;
  const page = (section: string, afterCursor: string | null) => client.post('graph/detail', scope, { goalRef, node, section, page: { afterCursor, limit: 100 } }, signal);
  const summaryRead = ready<TaskMapSummaryRead>(await page('summary', null), 'graph/detail');
  /* the Task's Goal may live in another workspace: the summary's own workspace, never the page's */
  const summary: TaskMapSummaryRead = { ...summaryRead, workspaceId: asText(asRecord(summaryRead.task).workspaceId), mainWorkspaceId: scope.workspaceId };
  const tenPages = async <P extends { nextCursor?: string | null }>(section: string): Promise<P[]> => {
    const out: P[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      const p: P = ready<P>(await page(section, cursor), 'graph/detail');
      out.push(p);
      cursor = p.nextCursor ?? null;
      if (cursor === null) break;
    }
    return out;
  };
  const [participants, risks] = await Promise.all([tenPages<TaskMapParticipantRead>('participants'), tenPages<TaskMapRiskRead>('risks')]);
  const task = asRecord(summary.task);
  const actual = asRecord(task.actualFiles);
  const needsCatalog = (actual.availability === 'available' && Array.isArray(actual.value) && actual.value.length > 0)
    || (Array.isArray(task.plannedModules) && task.plannedModules.length > 0) || (Array.isArray(task.plannedFiles) && task.plannedFiles.length > 0)
    || risks.some((p) => (p.items ?? []).some((item) => asRecord(asRecord(item).shared).kind === 'module'));
  const entries = actual.availability === 'available' && Array.isArray(actual.value)
    ? actual.value.map((entry) => ({ workspaceId: asText(asRecord(entry).workspaceId) || scope.workspaceId, path: asText(asRecord(entry).path) })) : [];
  const change = row.dispositionChange ?? null;
  const [uncommitted, catalog, changeAt] = await Promise.all([
    readUncommitted(client, scope, entries, signal),
    needsCatalog ? optional(async () => asRecord(asRecord(ready<{ catalog?: unknown }>(await client.post('architecture/read', scope,
      { selection: { kind: 'current' } }, signal), 'architecture/read').catalog).catalog)) : Promise.resolve(null),
    change === null ? Promise.resolve('') : acceptedAtText(client, scope, goalRef, asRecord(change).setIn, signal),
  ]);
  const detail = adaptTaskMapDetail(summary, participants, null, catalog as Parameters<typeof adaptTaskMapDetail>[3], look.state, look.why,
    change, changeAt, risks, typeof row.attemptOrdinal === 'number' ? row.attemptOrdinal : null, uncommitted, graph.plan, row, look.reviewPending);
  return detail === null ? null : { detail, row, node };
}

/**
 * The selected task's detail on a right panel, read only while a task is selected (READS-11); a failed read keeps
 * the tree's own detail (N12). The graph is the page's `tasks/query` answer for that Goal.
 */
export function useNodeDetail(page: WorkbenchPageName, scope: CoreScope | null, goalId: string | null, graph: unknown,
  taskId: string | null, state: string): TaskMapNodeDetailData | null {
  const on = scope !== null && goalId !== null && taskId !== null && graph !== null && graph !== undefined;
  const read = usePageQuery(page, { part: 'node-detail', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null,
    goal: goalId, task: on ? taskId : null, state }, async (client, signal) => {
    if (!on || scope === null || goalId === null || taskId === null) return null;
    const goalRef: GoalRef = { aggregateType: 'Goal', projectId: scope.projectId, goalId };
    return (await readNodeDetail(client, scope, goalRef, graph as TaskMapGraphRead, taskId, { state, why: '', reviewPending: false }, signal))?.detail ?? null;
  });
  return read.data ?? null;
}
