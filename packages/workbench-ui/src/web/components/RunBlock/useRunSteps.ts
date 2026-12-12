/**
 * One Run block's steps (A6, A8; ruling 7: a live Run polls only its own steps, an ended Run is not read again).
 *
 * - The first page (`after: null`) is read once; while the Run is live it is read again on its notices, and every 5 s
 *   while the block is open.
 * - When the Run's earliest running step lies past the first page, a tail read starts one before it and moves on with
 *   each answer (boot `readRunStepsPage`: a live reread starts at `runningFrom - 1` of the answer before, so a step
 *   that just finished is read once more). It is polled the same way and only moves forward.
 * - 再看 50 步 reads the page after the last page read in order; those pages are read once.
 * - Every answer merges into what the block holds by position, so nothing already shown goes away.
 * - A8: while the Run is live, the page's one `executions/running-commands` read (one cached read for every block,
 *   polled with the open live blocks) gives its running command the Host's minute count and 停止.
 */
import { useEffect, useState } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import { RUN_STEPS_PAGE_LIMIT, type RunStepsReadV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import { useCoreQueries, useCoreQuery } from '../../api/hooks.js';
import { pageTextOf } from '../../api/error-text.js';
import { failedRunStepsOf, mainRunStepsOf, type MainRunSteps } from '../../view-model/main.js';
import type { RunningCommandItemV1 } from '../../view-model/run-steps.js';
import { accumulateSteps, withRunningCommands } from './run-steps.js';

/** A6: the one live-block timer. */
const LIVE_RUN_MS = 5_000;

export type RunStepsSource = {
  /** The Run's own workspace (its saved snapshot names it); `null` keeps every read off. */
  scope: CoreScope | null;
  /** The page's workspace: where the one running-commands read goes (boot `readRunningCommandSteps`). */
  pageScope: CoreScope | null;
  runRef: RunRef | QueryRunRef;
  /** The Run is known to have ended (its execution item): its steps are final from the first read. */
  ended: boolean;
  open: boolean;
  /** A7: the raw-record link, kept only when a think step was cut. */
  rawTo: string | null;
};

export const runStepsInput = (runRef: RunRef | QueryRunRef, after: number | null) =>
  ({ ref: runRef, after, limit: RUN_STEPS_PAGE_LIMIT });

export function useRunSteps({ scope, pageScope, runRef, ended, open, rawTo }: RunStepsSource):
  { view: MainRunSteps | null; more: (() => void) | null } {
  const [held, setHeld] = useState<RunStepsReadV1 | null>(null);
  const [tailAfter, setTailAfter] = useState<number | null>(null);
  const [pages, setPages] = useState<number[]>([]);
  const live = held === null ? !ended : held.kind === 'steps' ? held.summary.live : !ended;
  const poll = open && live ? LIVE_RUN_MS : false;
  /* With a tail, the tail is what moves; the first page is then read again only on notices. */
  const first = useCoreQuery<RunStepsReadV1>(scope, 'executions/steps', runStepsInput(runRef, null),
    { final: !live, refetchInterval: tailAfter === null ? poll : false });
  /* No tail yet: no scope, so the idle read is not a second observer of the first page's own key. */
  const tail = useCoreQuery<RunStepsReadV1>(tailAfter === null ? null : scope, 'executions/steps',
    runStepsInput(runRef, tailAfter), { final: !live, refetchInterval: poll });
  const later = useCoreQueries<RunStepsReadV1>('executions/steps',
    scope === null ? [] : pages.map((after) => ({ scope, input: runStepsInput(runRef, after), final: true })));
  const commands = useCoreQuery<{ items: RunningCommandItemV1[] }>(pageScope, 'executions/running-commands', {},
    { enabled: live && held !== null, refetchInterval: poll });

  const take = (read: RunStepsReadV1 | undefined) => {
    if (read === undefined) return;
    setHeld((was) => accumulateSteps(was, read));
    if (read.kind !== 'steps' || !read.summary.live || read.runningFrom === null) return;
    const from = read.runningFrom - 1;
    const firstNext = first.data?.kind === 'steps' ? first.data.next : null;
    if (firstNext !== null && from >= firstNext) setTailAfter((was) => (was === null || from > was ? from : was));
  };
  useEffect(() => take(first.data), [first.data]);
  useEffect(() => take(tail.data), [tail.data]);

  if (held === null) {
    return { view: first.error === null ? null : failedRunStepsOf(pageTextOf(first.error)), more: null };
  }
  let merged = held;
  const pageReads = later.map((query) => query.data);
  for (const read of pageReads) if (read !== undefined) merged = accumulateSteps(merged, read);
  /* 再看 50 步 continues after the last page read in order; the live tail does not move it. */
  const chain = [first.data, ...pageReads].filter((read): read is RunStepsReadV1 => read !== undefined).at(-1);
  const next = chain?.kind === 'steps' ? chain.next : null;
  const projected = mainRunStepsOf(merged);
  const view: MainRunSteps = {
    ...projected, ref: runRef, next,
    key: scope === null ? '' : scope.projectId + '/' + scope.workspaceId + '/' + runRef.runId,
    rawHref: projected.thinkTruncated ? rawTo : null,
  };
  return {
    view: withRunningCommands(view, runRef, commands.data?.items ?? null),
    more: next === null || pages.includes(next) ? null : () => setPages((was) => [...was, next]),
  };
}
