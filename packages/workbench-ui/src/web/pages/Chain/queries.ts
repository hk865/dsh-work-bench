/**
 * The Chain page's reads (Chain spec §3; rulings 6, 7), boot `readChain` split by route. The navigation read is the
 * one the rail shares; the line is the address's (else the shown Goal's first executor line). Its `lines/read`, the
 * executions paged to the end (cut to the newest ten), and this Goal's own waiting count go side by side; then every
 * drawn Run's record, history (200 records, not paged further), continuation brief, check rounds, hosts and first
 * steps page, all in parallel. `controls/read` is not read (ruling 7: the page never used it). The conversion stays
 * view-model's `adaptChain`; the process groups read on from the first steps page themselves (`useRunSteps`).
 */
import { useEffect, useMemo, useRef } from 'react';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import type { TaskExecutionRecord } from '@dsh-workbench/workbench-contracts/execution-read';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { RunNetworkSnapshotV1 } from '@dsh-workbench/workbench-contracts/run-network';
import type { RunStepsReadV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import type { TaskGraph } from '@dsh-workbench/workbench-contracts/task-graph';
import type { WorkLineSectionPageV1 } from '@dsh-workbench/workbench-contracts/work-line';
import { readyValue, type HostClient } from '../../api/client.js';
import { logReadError, pageTextOf } from '../../api/error-text.js';
import { useCoreQueries, usePageQuery } from '../../api/hooks.js';
import { useNav } from '../../components/Rail/index.js';
import { runStepsInput } from '../../components/RunBlock/index.js';
import { adaptChain, type ChainData, type ChainSource } from '../../view-model/chain.js';
import type { LineReadValue } from '../../view-model/line-shared.js';
import { failedRunStepsOf, mainRunStepsOf, type MainRunSteps } from '../../view-model/main.js';
import { taskOfLine, type MemberWriteBasis } from '../../view-model/member.js';
import { adaptNav, type NavData } from '../../view-model/nav.js';
import { decisionCardCountPartial, type TaskMapQueueRead } from '../../view-model/task-map.js';

type Executions = Extract<WorkLineSectionPageV1, { section: 'executions' }>;
type ExecutionItem = Extract<Executions['items'][number], { kind: 'execution' }>;
type RoundRead = ChainSource['rounds'][string][number];
type BriefRead = NonNullable<ChainSource['briefs'][string]>;

export const goalRefOf = (scope: CoreScope, goalId: string) => ({ aggregateType: 'Goal' as const, projectId: scope.projectId, goalId });

/** DC3: without a line in the address, the shown Goal's first executor line, else its first line that is not the
 * secretary's; never the main-conversation row and never another Goal's line. */
export function defaultLineOf(nav: NavData): SessionRef | null {
  const lines = nav.lines.filter((row) => !row.synth && row.goalId === nav.selectedGoalId);
  return (lines.find((row) => row.duty === 'executor') ?? lines.find((row) => row.duty !== 'secretary'))?.key ?? null;
}

/** §2.4: the line's executions in the owner's page order to the last page (at most 1000 pages), the newest ten kept. */
async function readExecutions(client: HostClient, scope: CoreScope, key: SessionRef, signal: AbortSignal): Promise<Executions | null> {
  let last: Executions | null = null;
  const items: ExecutionItem[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page: WorkLineSectionPageV1 = readyValue(await client.post('lines/page', scope, {
      workspace: scope, key, section: 'executions', page: { limit: 100, ...(after === null ? {} : { cursor: after }) },
    }, signal), 'lines/page');
    if (page.section !== 'executions') break;
    last = page;
    for (const item of page.items) if (item.kind === 'execution') items.push(item);
    after = page.nextCursor;
    if (after === null) break;
  }
  return last === null ? null : { ...last, items: items.slice(-10), nextCursor: null };
}

export type ChainRead = {
  nav: NavData | null;
  scope: CoreScope | null;
  /** The line in the centre; null when the Goal has none or the address's line is gone. */
  key: SessionRef | null;
  data: ChainData | null;
  /** Each drawn Run's own workspace (where its steps are read) and whether it has ended, by Run id. */
  runs: ReadonlyMap<string, { scope: CoreScope; ended: boolean }>;
  /** The Goal the shown line serves (the Member link), else the shown Goal. */
  lineGoalId: string | null;
  /** §2.7: the newest Run's requeue pins, only while a person may requeue its Task. */
  basis: MemberWriteBasis | null;
  /** none: the project has no workspace. */
  state: 'loading' | 'error' | 'ready' | 'none';
  error: unknown;
  retry(): void;
};

type Query = { data?: unknown; error: unknown; isPending: boolean; refetch(): unknown };

/** The reads whose failure is one quiet fact on the page (a Run's hosts, the Goal's count, a record body): each
 * failure goes to the console once (boot `logReadError`), after the render that saw it. */
function useLoggedFailures(errors: readonly unknown[]): void {
  const seen = useRef(new WeakSet<object>());
  useEffect(() => {
    for (const error of errors) {
      if (typeof error !== 'object' || error === null || seen.current.has(error)) continue;
      seen.current.add(error);
      logReadError(error);
    }
  });
}
const failed = (query: Query | undefined) => query !== undefined && query.error !== null && query.data === undefined;

export function useChainRead(goalId: string | null, requested: SessionRef | null, ownKey: SessionRef | null,
  recordId: string | null): ChainRead {
  const navQ = useNav('chain', goalId);
  const read = navQ.data ?? null;
  const nav = useMemo(() => (read === null ? null : adaptNav(read.reads, read.selectedGoalId, read.scope)), [read]);
  const scope = read?.scope ?? null;
  const goal = nav?.selectedGoalId ?? null;
  const key = requested ?? (nav === null ? null : defaultLineOf(nav));
  const one = (input: unknown) => (scope === null || input === null ? [] : [{ scope, input }]);

  const [lineQ] = useCoreQueries<LineReadValue | null>('lines/read', one(key === null ? null : { workspace: scope, key }), { orNull: true });
  const execQ = usePageQuery('Chain', {
    part: 'executions', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null,
    lineProject: key?.projectId ?? null, lineSession: key?.sessionId ?? null,
  }, (client, signal) => (scope === null || key === null ? Promise.resolve(null) : readExecutions(client, scope, key, signal)));
  /* §2.3: this Goal's own count beside its rail row; a failed read leaves no number, not a made-up 0. */
  const [queueQ] = useCoreQueries<TaskMapQueueRead>('decisions/queue', one(goal === null || scope === null ? null
    : { workspace: scope, sections: ['waiting_answer', 'notices'], page: { limit: 1 }, goalRef: goalRefOf(scope, goal) }));

  const detail = lineQ?.data?.kind === 'line' ? lineQ.data : null;
  /* The address's line is gone (`not_found`, or branched): the rail stays and the centre has no line. */
  const tail: ExecutionItem[] = detail === null ? [] : (execQ.data?.items ?? []) as ExecutionItem[];
  const each = (input: (item: ExecutionItem) => unknown, final = false) =>
    (scope === null ? [] : tail.map((item) => ({ scope, input: input(item), final: final && item.status === 'ended' })));
  const recordsQ = useCoreQueries<TaskExecutionRecord>('executions/read', each((item) => item.runRef));
  const historiesQ = useCoreQueries<ChainSource['histories'][string]>('executions/history',
    each((item) => ({ runRef: item.runRef, afterCursor: null, limit: 200 }), true));
  /* §2.12: a Run with no verification round is `not_found`, an empty row rather than a page failure. */
  const subjectsQ = useCoreQueries<RoundRead | null>('verification/round', each((item) => ({ subjectRunRef: item.runRef })), { orNull: true });

  const records = recordsQ.map((query) => query.data);
  const loaded = records.filter((record): record is TaskExecutionRecord => record !== undefined);
  const briefRuns = loaded.filter((record) => record.run.requeueRef !== undefined);
  const briefsQ = useCoreQueries<BriefRead>('executions/brief',
    scope === null ? [] : briefRuns.map((record) => ({ scope, input: { runRef: record.run.ref } })));
  /* §2.8: every round of the chain by its roundRef, in the chain's order, with no cap. */
  const roundEntries = subjectsQ.flatMap((query, index) => {
    const head = query.data ?? null;
    const runId = tail[index]?.runRef.runId ?? '';
    return head === null ? [] : head.chain.rounds.map((entry) => ({ runId, entry, head }));
  });
  const roundsQ = useCoreQueries<RoundRead>('verification/round',
    scope === null ? [] : roundEntries.map(({ entry }) => ({ scope, input: { roundRef: entry.roundRef } })));
  /* A7: an ended Run reaches no other host, so its answer is final. */
  const hostsQ = useCoreQueries<RunNetworkSnapshotV1 | null>('network/read',
    scope === null ? [] : loaded.map((record) => ({ scope, input: { subject: record.run.ref }, final: record.run.status === 'ended' })));
  const runScopes = loaded.map((record) => ({
    ref: record.run.ref, ended: record.run.status === 'ended',
    scope: {
      projectId: record.run?.ref?.projectId ?? scope?.projectId ?? 'default',
      workspaceId: record.run?.workspaceSnapshot?.workspaceId ?? scope?.workspaceId ?? 'default',
    },
  }));
  const stepsQ = useCoreQueries<RunStepsReadV1>('executions/steps',
    runScopes.map((run) => ({ scope: run.scope, input: runStepsInput(run.ref, null), final: run.ended })));
  /* §8.3 A: a line serving another Goal shows that Goal's Task; its graph is read once. */
  const lineTask = detail === null ? null : taskOfLine(detail.row);
  const otherGoal = lineTask !== null && lineTask.goalId !== (goal ?? '') ? lineTask.goalId : null;
  const [graphQ] = useCoreQueries<TaskGraph | null>('tasks/query',
    one(otherGoal === null || scope === null ? null : { goalRef: goalRefOf(scope, otherGoal) }), { orNull: true });
  /* A5: the body of the selected artifact record; it never changes once read. */
  const histories = historiesQ.map((query) => query.data);
  const record = recordId === null ? null
    : histories.flatMap((history) => history?.items ?? []).find((entry) => entry.recordId === recordId) ?? null;
  const artifact = record === null || !record.body || typeof record.body !== 'object' || 'encoding' in record.body ? null : record;
  const [bodyQ] = useCoreQueries<{ body?: unknown }>('materials/open', scope === null || artifact === null ? []
    : [{ scope, input: { ref: artifact.body, usage: 'historical_explanation' }, final: true }]);

  useLoggedFailures([queueQ?.error, bodyQ?.error, ...hostsQ.map((query) => query.error)]);

  const lineMissing = lineQ !== undefined && lineQ.data !== undefined && detail === null;
  const blocking: Array<Query | undefined> = [lineQ, ...(detail === null ? [] : [execQ]), ...recordsQ, ...historiesQ, ...subjectsQ,
    ...briefsQ, graphQ];
  const fatal = (failed(navQ) ? navQ : blocking.find(failed)) ?? null;
  const waiting = navQ.isPending || [...blocking, queueQ, ...roundsQ, ...hostsQ, ...stepsQ]
    .some((query) => query !== undefined && query.isPending && query.error === null)
    || (detail !== null && execQ.data === undefined) || loaded.length < tail.length;

  const last = useRef<ChainData | null>(null);
  let data: ChainData | null = null;
  if (nav !== null && fatal === null && !waiting) {
    const briefs: ChainSource['briefs'] = {};
    briefRuns.forEach((run, index) => { briefs[run.run.ref.runId] = briefsQ[index]?.data ?? null; });
    const rounds: ChainSource['rounds'] = {};
    for (const item of tail) rounds[item.runRef.runId] = [];
    roundEntries.forEach(({ runId, entry, head }, index) => {
      /* A10: one round's failed read leaves its checks empty; the head chain's reverify stays the head round's. */
      rounds[runId]?.push(roundsQ[index]?.data ?? {
        ...entry, displayStatus: entry.status === 'open' ? 'incomplete' : 'completed', checks: [], gaps: [],
        chain: { ...head.chain, reverify: null }, delivery: { requirements: [] },
      } as unknown as RoundRead);
    });
    const hosts: ChainSource['hosts'] = {};
    loaded.forEach((run, index) => { hosts[run.run.ref.runId] = hostsQ[index]?.data ?? null; });
    const runStepsByRun = new Map<string, MainRunSteps>();
    runScopes.forEach((run, index) => {
      const query = stepsQ[index];
      const view = query?.data === undefined ? failedRunStepsOf(pageTextOf(query?.error)) : mainRunStepsOf(query.data);
      runStepsByRun.set(run.ref.runId, { ...view, ref: run.ref, key: run.scope.projectId + '/' + run.scope.workspaceId + '/' + run.ref.runId, rawHref: null });
    });
    const historyById: ChainSource['histories'] = {};
    tail.forEach((item, index) => { const history = histories[index]; if (history !== undefined) historyById[item.runRef.runId] = history; });
    const queue = queueQ?.data ?? null;
    const body = artifact === null || bodyQ === undefined ? null
      : bodyQ.data !== undefined ? { recordId: artifact.recordId, text: typeof bodyQ.data.body === 'string' ? bodyQ.data.body : '' }
        : bodyQ.error !== null ? { recordId: artifact.recordId, error: true as const } : null;
    const executions = execQ.data ?? null;
    const source: ChainSource = {
      nav, line: detail?.row ?? null, detail, archive: null,
      executions: detail === null || executions === null ? null : { ...executions, items: tail },
      runs: loaded, histories: historyById, briefs, rounds,
      tasks: otherGoal === null ? nav.tasks : graphQ?.data ?? null,
      goalWaiting: typeof queue?.counts?.waitingAnswer === 'number' ? queue.counts.waitingAnswer : null,
      goalWaitingPartial: queue === null ? false : decisionCardCountPartial(queue),
      controls: {}, runStepsByRun, hosts, recordBody: body,
    };
    data = adaptChain(source, { selected: lineMissing ? null : key, ownKey, dens: '标准', theme: 'dark' });
    last.current = data;
  }
  const shown = data ?? (fatal === null ? last.current : null);

  const lastRun = loaded.at(-1) ?? null;
  const taskGoal = shown?.task?.ref.goalId ?? null;
  const goalRow = taskGoal === null ? null : nav?.goals.find((row) => row.goalId === taskGoal) ?? null;
  const basis = shown?.bar.canRequeue === true && lastRun !== null && goalRow !== null && scope !== null ? {
    taskRef: lastRun.run.task, afterRunRef: lastRun.run.ref, runRevision: lastRun.run.revision,
    goalRef: goalRefOf(scope, goalRow.goalId), goalRevision: goalRow.revision,
  } : null;
  const state: ChainRead['state'] = shown !== null ? 'ready' : fatal !== null ? 'error'
    : !navQ.isPending && read === null ? 'none' : 'loading';
  return {
    nav, scope, key: lineMissing ? null : key, data: shown, basis,
    runs: new Map(runScopes.map((run) => [run.ref.runId, { scope: run.scope, ended: run.ended }])),
    lineGoalId: detail?.row.name.goalRef?.goalId ?? goal,
    state, error: fatal?.error ?? null,
    retry: () => { for (const query of [navQ, ...blocking]) if (failed(query)) void query?.refetch(); },
  };
}

