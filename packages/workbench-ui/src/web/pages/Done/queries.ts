/**
 * The Done page's reads (Done spec §3; rulings 6, 7), boot `readDone` split by route: the navigation read the rail and
 * the Goal bar share, then the one gate's verification round, the delivery (a COMPLETED Goal
 * only), `architecture/change-scope`, one `graph/detail` summary per Task (in parallel, cached per Task, spec Q4), the
 * workspace numbers of the changed files, the Runs with their briefs and their token usage, and a report's body only
 * when the person opens it. Reads that do not depend on each other run side by side; the conversion stays view-model's
 * `adaptDone`. What fails the page is what failed boot's read; a failed delivery read only greys the card's actions,
 * one unreadable Run only drops its row, a failed report only says so under the report.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { ArchitectureChangeScopeV1 } from '@dsh-workbench/workbench-contracts/architecture-search';
import type { ArtifactRef } from '@dsh-workbench/workbench-contracts/artifact';
import type { ContinuationBriefV1 } from '@dsh-workbench/workbench-contracts/continuation-brief';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { TaskExecutionRecord } from '@dsh-workbench/workbench-contracts/execution-read';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { TaskRow } from '@dsh-workbench/workbench-contracts/task-graph';
import type { UncommittedFileListV1, UncommittedFileV1 } from '@dsh-workbench/workbench-contracts/workspace-files';
import { qualifyProjectPath, splitWorkspacePath } from '@dsh-workbench/workbench-contracts/workspace-path';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError, pageTextOf } from '../../api/error-text.js';
import { useCoreQueries, useCoreQuery, usePageQuery, type CoreRead } from '../../api/hooks.js';
import { useNav } from '../../components/Rail/index.js';
import {
  adaptDone, type DoneData, type DoneDeliveryRead, type DoneDeliveryState, type DoneRoundRead, type DoneRunActivity,
  type DoneSource,
} from '../../view-model/done.js';
import { adaptNav, type NavData } from '../../view-model/nav.js';
import { asRecord, asText } from '../../view-model/values.js';

type Brief = { brief: ContinuationBriefV1; digest: string } | null;
type Uncommitted = { repository: 'git' | 'not_git' | null; files: UncommittedFileV1[] };

/** ⑤ The one gate (boot:2847-2870): the Goal-level one, else the only one; several without a Goal-level one is the
 * ruled “many gates” state. */
function gateOf(nav: NavData): { gate: TaskRow | null; state: DoneDeliveryState } {
  const graph = nav.tasks;
  if (graph === null) return { gate: null, state: 'no_plan' };
  const gates = graph.tasks.filter((row) => row.definition.taskKind === 'gate' && row.disposition === 'active');
  const gate = gates.find((row) => row.definition.scope.kind === 'goal') ?? (gates.length === 1 ? gates[0]! : null);
  return { gate, state: gate !== null ? 'ready' : gates.length === 0 ? 'no_gate' : 'many_gates' };
}

/** ⑨ The rework and succession Runs (boot:2935-2948): each rework entry's after Run, each requeue target and each
 * Task's selected Run, once each, in that order. */
function runRefsOf(nav: NavData, projectId: string): RunRef[] {
  const out: RunRef[] = [];
  const seen = new Set<string>();
  const add = (ref: RunRef | null | undefined) => { if (ref && !seen.has(ref.runId)) { seen.add(ref.runId); out.push(ref); } };
  for (const row of nav.tasks?.tasks ?? []) {
    for (const ref of row.attemptRuns ?? []) add(ref);
    for (const entry of row.rework?.entries ?? []) add(entry.afterRunRef);
    if (row.requeueRef !== undefined) add({ aggregateType: 'Run', projectId, goalId: row.ref.goalId, runId: row.requeueRef.afterRunId });
    add(row.execution);
  }
  return out;
}

/** ⑧ Each changed path against its own workspace's HEAD, 100 paths a call, no total cap (boot
 * `readUncommittedByWorkspace`); one workspace's failed read leaves its files without numbers. */
async function readUncommitted(client: HostClient, scope: CoreScope, entries: ReadonlyArray<{ workspaceId: string; path: string }>,
  signal: AbortSignal): Promise<Uncommitted> {
  const grouped = new Map<string, string[]>();
  for (const { workspaceId, path } of entries) {
    const paths = grouped.get(workspaceId) ?? [];
    if (path !== '' && !paths.includes(path)) paths.push(path);
    grouped.set(workspaceId, paths);
  }
  const files: UncommittedFileV1[] = [];
  let repository: Uncommitted['repository'] = null;
  for (const [workspaceId, paths] of grouped) {
    const workspace = { aggregateType: 'Workspace', projectId: scope.projectId, workspaceId };
    const collected: UncommittedFileV1[] = [];
    try {
      for (let at = 0; at < paths.length; at += 100) {
        const page = readyValue<{ repository: string; files?: UncommittedFileV1[] }>(await client.post('files/uncommitted',
          { ...scope, workspaceId }, { workspace, paths: paths.slice(at, at + 100) }, signal), 'files/uncommitted');
        if (page.repository !== 'git') { repository ??= 'not_git'; continue; }
        repository = 'git';
        collected.push(...(page.files ?? []).map((file) => ({ ...file, path: qualifyProjectPath(workspaceId, file.path, scope.workspaceId) })));
      }
      files.push(...collected);
    } catch {
      /* One workspace's failed read leaves its files without numbers. */
    }
  }
  return { repository, files };
}

/** ⑦ A Task's actual files from its `graph/detail` summary; `unavailable` leaves it without an attribution. */
function actualFilesOf(detail: unknown, scope: CoreScope): { files: string[]; partial: boolean } {
  const actual = asRecord(asRecord(asRecord(detail).task).actualFiles);
  if (actual.availability !== 'available') return { files: [], partial: false };
  const files = (Array.isArray(actual.value) ? actual.value : []).map((entry) => {
    const file = asRecord(entry);
    const path = asText(file.path);
    return path === '' ? '' : qualifyProjectPath(asText(file.workspaceId) || scope.workspaceId, path, scope.workspaceId);
  }).filter((path) => path !== '');
  return { files: [...new Set(files)], partial: actual.possiblyIncomplete === true };
}

const EMPTY_SCOPE = (projectId: string, goalId: string): ArchitectureChangeScopeV1 => ({
  goalRef: { aggregateType: 'Goal', projectId, goalId }, files: [], modules: [], counts: { files: 0, changed: 0, possible: 0 },
  complete: true, sourceCursor: null,
});

export type DoneRead = {
  nav: NavData | null;
  data: DoneData | null;
  /** none: the project has no workspace to read. */
  state: 'loading' | 'error' | 'ready' | 'none';
  error: unknown;
  retry(): void;
};

/** The previous list while every item is the same answer (the per-route result arrays are rebuilt each render). */
function useSame<T>(list: readonly T[]): readonly T[] {
  const kept = useRef(list);
  if (kept.current.length !== list.length || kept.current.some((item, index) => !Object.is(item, list[index]))) kept.current = list;
  return kept.current;
}

type Q = { data?: unknown; error: unknown; isPending: boolean; refetch(): unknown };
/** A read that is answered, or rejected by the Host where the rule says a rejection only drops a part. */
const settled = (q: Q | undefined, rejectOk = false) => q === undefined || !q.isPending || (rejectOk && q.error instanceof RouteError);

/**
 * The page's data. `report` is the digest of the report the person opened (`materials/open`, read once and kept, ruling
 * 7); its failure is `reportError`, never the page's.
 */
export function useDoneRead(goalId: string | null, report: string | null): DoneRead {
  const navQ = useNav('done', goalId);
  const read = navQ.data ?? null;
  const nav = useMemo(() => (read === null ? null : adaptNav(read.reads, read.selectedGoalId, read.scope)), [read]);
  const scope = nav?.scope ?? null;
  const goal = nav?.selectedGoalId ?? null;
  const on = scope !== null && goal !== null;
  const goalRef = on ? { aggregateType: 'Goal' as const, projectId: scope.projectId, goalId: goal } : null;
  const one = (input: unknown, when = true): CoreRead[] => (on && when ? [{ scope, input }] : []);

  const { gate, state: gateState } = nav === null ? { gate: null, state: 'no_plan' as const } : gateOf(nav);
  /* `completion-policies/read` is not read: its only use, the policy line under 验收要求与证据, the old page never drew (lead 12-01 item 5, ruling 7) */
  const [roundQ] = useCoreQueries<DoneRoundRead | null>('verification/round', one({ taskRef: gate?.ref }, gate !== null), { orNull: true });
  const completed = nav?.selectedDisplay?.phase === 'COMPLETED';
  const [deliveryQ] = useCoreQueries<DoneDeliveryRead>('goals/delivery', one({ goalRef }, completed));
  const changeQ = useCoreQuery<ArchitectureChangeScopeV1>(on ? scope : null, 'architecture/change-scope', { goalRef });
  const graph = nav?.tasks ?? null;
  const detailQs = useCoreQueries<unknown>('graph/detail', on && graph !== null ? graph.tasks.map((row) => ({ scope, input: {
    goalRef, node: { kind: 'task', ref: row.ref, planRef: graph.plan.ref }, section: 'summary', page: { afterCursor: null, limit: 100 },
  } })) : []);

  const entries = useMemo(() => (changeQ.data?.files ?? []).map((file) => {
    const parsed = splitWorkspacePath(file.path);
    return { workspaceId: parsed.workspaceId ?? scope?.workspaceId ?? '', path: parsed.path };
  }), [changeQ.data, scope]);
  const filesQ = usePageQuery('Done', { part: 'uncommitted', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null,
    paths: JSON.stringify(entries) }, (client, signal) => (scope === null || entries.length === 0 ? Promise.resolve(null)
    : readUncommitted(client, scope, entries, signal)));

  const runRefs = useMemo(() => (nav === null || scope === null ? [] : runRefsOf(nav, scope.projectId)), [nav, scope]);
  const runQs = useCoreQueries<TaskExecutionRecord>('executions/read', on ? runRefs.map((ref) => ({ scope, input: ref })) : []);
  const runs = runQs.flatMap((q) => (q.data === undefined ? [] : [q.data]));
  const briefRuns = runs.filter((record) => record.run.requeueRef !== undefined);
  const briefQs = useCoreQueries<Brief>('executions/brief', on ? briefRuns.map((record) => ({ scope, input: { runRef: record.run.ref } })) : []);
  /* the usage is read once every Run answered: chunks built from a half-read list would be read again as it grows */
  const chunks: RunRef[][] = [];
  if (runQs.every((q) => !q.isPending)) for (let at = 0; at < runs.length; at += 200) chunks.push(runs.slice(at, at + 200).map((record) => record.run.ref));
  const activityQs = useCoreQueries<DoneRunActivity[] | { runs: DoneRunActivity[] }>('activity/runs', on ? chunks.map((runRefs) => ({ scope, input: { runRefs } })) : []);

  /* ⑪ Only a digest the shown round really carries is read. */
  const wanted: ArtifactRef | null = report === null ? null : roundQ?.data?.delivery.requirements.flatMap((r) => r.checks)
    .find((check) => check.reportRef !== null && check.reportRef.digest === report)?.reportRef ?? null;
  const [reportQ] = useCoreQueries<{ body: string }>('materials/open', one({ ref: wanted, usage: 'historical_explanation' }, wanted !== null));

  const deliveryError = deliveryQ?.error instanceof RouteError ? pageTextOf(deliveryQ.error) : null;
  const deliveryFailure = deliveryQ?.error ?? null;
  useEffect(() => { if (deliveryFailure instanceof RouteError) logReadError(deliveryFailure); }, [deliveryFailure]);

  /* without a Goal the change scope is not read (a disabled query stays pending): it is not waited for */
  const maybe: (Q | undefined)[] = [roundQ, on ? changeQ : undefined, filesQ, ...detailQs, ...briefQs, ...activityQs];
  const parts = maybe.filter((q): q is Q => q !== undefined);
  const pageError = navQ.error ?? parts.find((q) => q.error !== null && q.data === undefined)?.error
    ?? (deliveryFailure !== null && !(deliveryFailure instanceof RouteError) ? deliveryFailure : null)
    ?? runQs.find((q) => q.error !== null && !(q.error instanceof RouteError))?.error ?? null;
  const ready = navQ.data !== undefined && parts.every((q) => settled(q)) && settled(deliveryQ, true) && runQs.every((q) => settled(q, true));

  const detailData = useSame(detailQs.map((q) => q.data));
  const runData = useSame(runs);
  const briefData = useSame(briefQs.map((q) => q.data));
  const activityData = useSame(activityQs.map((q) => q.data));
  const data = useMemo<DoneData | null>(() => {
    if (nav === null || !ready || pageError !== null) return null;
    const projectId = scope?.projectId ?? '';
    const blank = goal === null || scope === null;
    const taskFiles: Record<string, string[]> = {};
    let partial = false;
    if (!blank && graph !== null) {
      graph.tasks.forEach((row, index) => {
        const got = actualFilesOf(detailQs[index]?.data, scope);
        if (got.files.length > 0) taskFiles[row.ref.taskId] = got.files;
        partial ||= got.partial;
      });
    }
    const got = (filesQ.data ?? null) as Uncommitted | null;
    const files: UncommittedFileListV1 | null = got === null ? null : got.repository === 'git' ? { repository: 'git', files: got.files }
      : got.repository === 'not_git' ? { repository: 'not_git' } : null;
    const briefs: Record<string, ContinuationBriefV1 | null> = {};
    briefRuns.forEach((record, index) => { briefs[record.run.ref.runId] = briefQs[index]?.data?.brief ?? null; });
    const source: DoneSource = blank ? {
      nav, aux: null, deliveryState: 'no_plan', round: null, policy: null, changeScope: EMPTY_SCOPE(projectId, goal ?? ''),
      taskFiles: {}, taskFilesIncomplete: false, files: null, runs: [], briefs: {}, activity: [], delivery: null, deliveryError: null,
      reports: {}, reportError: null,
    } : {
      nav, aux: null,
      deliveryState: gateState === 'ready' && roundQ?.data === null ? 'no_round' : gateState,
      round: roundQ?.data ?? null, policy: null, changeScope: changeQ.data ?? EMPTY_SCOPE(projectId, goal),
      taskFiles, taskFilesIncomplete: partial, files, runs: blank ? [] : runs, briefs,
      activity: activityQs.flatMap((q) => Array.isArray(q.data) ? q.data : q.data?.runs ?? []),
      delivery: deliveryQ?.data ?? null, deliveryError,
      reports: wanted !== null && reportQ?.data !== undefined ? { [wanted.digest]: reportQ.data.body } : {},
      reportError: reportQ?.error ? pageTextOf(reportQ.error) : null,
    };
    return adaptDone(source);
    /* the per-route result arrays are rebuilt each render; `same` keeps them while their answers stay the same */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav, ready, pageError, scope, goal, graph, gateState, roundQ?.data, changeQ.data, filesQ.data, deliveryQ?.data,
    deliveryError, reportQ?.data, reportQ?.error, wanted, detailData, runData, briefData, activityData]);

  const state: DoneRead['state'] = navQ.isPending ? 'loading' : read === null ? (navQ.error !== null ? 'error' : 'none')
    : pageError !== null ? 'error' : data === null ? 'loading' : 'ready';
  return {
    nav, data, state, error: pageError,
    retry: () => { for (const q of [navQ, ...parts, ...runQs, ...(deliveryQ ? [deliveryQ] : [])]) if (q.error !== null) void q.refetch(); },
  };
}
