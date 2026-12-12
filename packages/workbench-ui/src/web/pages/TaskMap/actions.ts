/**
 * The task map's writes (TaskMap spec §4, W1–W7), each a `useCheckedWrite` whose `send` throws an Error carrying the
 * page's sentence (`api/error-text.ts`, unchanged words). A success reads the project again. The in-flight state is the
 * page's own, per Task (the board's `stopBusy/holdBusy/dispBusy/gateBusy`), so each action here only sends.
 */
import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { TaskTriple } from '@dsh-workbench/workbench-contracts/dispatch';
import { RouteError, committedValue, readyValue, type HostClient } from '../../api/client.js';
import { gateWriteTextOf, planWriteTextOf, stopWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { draftOf } from '../../view-model/decide.js';
import { readLine, submitRunControl } from '../../view-model/line-shared.js';
import { asRecord, asText } from '../../view-model/values.js';
import type { TaskMapData, TaskMapOverlapGate } from '../../view-model/task-map.js';
import type { GoalRef, SessionKey } from './queries.js';

const NOT_STOPPABLE = '这次执行已经结束，或现在停不了。';

type Scoped<T> = T & { scope: CoreScope };

/** W1: the line's own available cancel control for this Run, then `controls/submit`. */
async function stopRun(client: HostClient, { scope, runRef, sessionRef }: Scoped<{ runRef: RunRef; sessionRef: SessionKey }>): Promise<void> {
  let read;
  try {
    read = await readLine(client, scope, sessionRef);
  } catch (error) {
    if (error instanceof RouteError && error.code === 'not_found') throw new Error(NOT_STOPPABLE);
    throw new Error(writeTextOf(error));
  }
  if (read.kind === 'branched') throw new Error(NOT_STOPPABLE);
  const control = read.row.controls.find((c) => c.kind === 'cancel' && c.availability === 'available' && c.target.runRef?.runId === runRef.runId);
  if (control === undefined) throw new Error(NOT_STOPPABLE);
  try {
    await submitRunControl(client, scope, control, 'cancel');
  } catch (error) {
    throw new Error(stopWriteTextOf(error));
  }
}

/** W2: release every hold reason of the Task; `committed` and `unchanged` both mean done. */
async function releaseHolds(client: HostClient, { scope, taskRef }: Scoped<{ taskRef: TaskTriple }>): Promise<void> {
  let reply;
  try {
    reply = await client.write('tasks/hold/release', scope, { input: { taskRef }, meta: { requestId: crypto.randomUUID(), expected: [] } });
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
  if (reply.status !== 'committed' && reply.status !== 'unchanged') {
    throw new Error(writeTextOf(new RouteError('tasks/hold/release', reply.code || reply.status || 'no status', reply.reason ?? '')));
  }
}

/** W3/W4: one Task's disposition through `plans/propose` then `plans/apply`, both pinned to the Goal revision read. */
async function changeDisposition(client: HostClient, input: Scoped<{ goalRef: GoalRef; goalRevision: number; graph: unknown; taskId: string;
  to: 'active' | 'deferred' | 'cancelled'; note: string }>): Promise<void> {
  const { scope, goalRef, goalRevision, graph, taskId, to } = input;
  const text = to === 'active' ? '恢复任务' : to === 'deferred' ? '延后任务' : '取消任务';
  const note = input.note.trim();
  const expected = [{ ref: goalRef, revision: goalRevision }];
  try {
    const proposal = committedValue<unknown>(await client.write('plans/propose', scope, {
      input: { goalRef, basedOn: asRecord(asRecord(graph).plan ?? graph).ref ?? null,
        draft: draftOf(graph, { planId: crypto.randomUUID(), taskId, disposition: to }),
        reason: { text: note === '' ? text : note, sources: [], affectedTaskIds: [taskId] } },
      meta: { requestId: crypto.randomUUID(), expected },
    }), 'plans/propose');
    const issues = asRecord(proposal).issues;
    if (Array.isArray(issues) && issues.length > 0) throw new RouteError('plans/propose', 'invalid', JSON.stringify(issues));
    committedValue(await client.write('plans/apply', scope, {
      input: { proposalRef: asRecord(proposal).ref, expectedProposalRevision: asRecord(proposal).revision, decisionRefs: [] },
      meta: { requestId: crypto.randomUUID(), expected },
    }), 'plans/apply');
  } catch (error) {
    throw new Error(planWriteTextOf(error));
  }
}

/** W5: release one module gate with the person's reason; only `released` is done. */
async function releaseGate(client: HostClient, { scope, gate, reason }: Scoped<{ gate: TaskMapOverlapGate; reason: string }>): Promise<void> {
  try {
    const reply = await client.post('goals/overlap-release', scope, { commandId: crypto.randomUUID(), gate: gate.ref, revision: gate.revision, reason });
    if (reply.status !== 'released') throw new RouteError('goals/overlap-release', reply.code || reply.status, reply.reason ?? '');
  } catch (error) {
    throw new Error(gateWriteTextOf(error));
  }
}

/** W6: read the Workspace registration's revision, then `lines/pin` with the complete SessionRef. */
async function pinLine(client: HostClient, { scope, key, pinned }: Scoped<{ key: SessionKey; pinned: boolean }>): Promise<void> {
  try {
    const registration = readyValue<{ workspace: { ref: unknown; revision: number } }>(await client.post('workspaces/registration', scope, scope), 'workspaces/registration');
    const revision = registration.workspace.revision;
    const sessionRef = { projectId: key.projectId, sessionId: key.sessionId };
    committedValue(await client.write('lines/pin', scope, {
      input: { workspace: scope, add: pinned ? [sessionRef] : [], remove: pinned ? [] : [sessionRef] },
      meta: { requestId: `line-pin-${scope.workspaceId}-${sessionRef.sessionId}-${pinned ? 'add' : 'remove'}-${revision}`,
        expected: [{ ref: registration.workspace.ref, revision }] },
    }), 'lines/pin');
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
}

/** W7: backfill the whole calendar span page by page; `retry_later` rereads first, then says so. */
async function backfill(client: HostClient, { scope, from, to }: Scoped<{ from: string; to: string }>, reread: () => void): Promise<void> {
  let cursor: string | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    let page: { processed?: unknown[]; next?: unknown; done?: unknown };
    try {
      page = readyValue(await client.post('activity/backfill', scope, { workspace: scope, from, to, cursor }), 'activity/backfill');
    } catch (error) {
      throw new Error(error instanceof RouteError && error.code === 'busy' ? '这台 Host 现在补算不了，稍后再试。' : writeTextOf(error));
    }
    if ((page.processed ?? []).some((entry) => asText(asRecord(entry).outcome) === 'retry_later')) {
      reread();
      throw new Error('有的记录这次读不了，稍后再点。');
    }
    const next = asText(page.next);
    if (page.done === true || next === '') return;
    cursor = next;
  }
  throw new Error(writeTextOf(new RouteError('activity/backfill', 'unavailable', 'the backfill did not finish paging')));
}

/** The page's seven writes; each resolves when done or rejects with the sentence to show. */
export function useTaskMapActions(data: TaskMapData | null, goalRef: GoalRef | null) {
  const stop = useCheckedWrite(stopRun);
  const hold = useCheckedWrite(releaseHolds);
  const disp = useCheckedWrite(changeDisposition);
  const gate = useCheckedWrite(releaseGate);
  const pin = useCheckedWrite(pinLine);
  const fill = useCheckedWrite(backfill);
  const scope = data?.scope ?? null;
  const planWrite = data?.planWrite ?? null;
  return useMemo(() => {
    const done = async (result: Promise<{ ok: true } | { ok: false; error: Error }>) => {
      const r = await result;
      if (!r.ok) throw r.error;
    };
    const noPlan = () => new Error(writeTextOf(new Error('the task map plan is not read')));
    return {
      stopTaskRun: (item: { runRef: RunRef; sessionRef: SessionKey; workspaceId: string }) =>
        done(stop.run({ scope: { projectId: item.runRef.projectId, workspaceId: item.workspaceId }, runRef: item.runRef, sessionRef: item.sessionRef })),
      releaseHolds: (taskRef: TaskTriple) => (scope === null ? Promise.reject(noPlan()) : done(hold.run({ scope, taskRef }))),
      changeTaskDisposition: (taskId: string, to: 'active' | 'deferred' | 'cancelled', note = '') =>
        (scope === null || planWrite === null || goalRef === null ? Promise.reject(noPlan())
          : done(disp.run({ scope, goalRef, goalRevision: planWrite.goalRevision, graph: planWrite.graph, taskId, to, note }))),
      releaseOverlapGate: (g: TaskMapOverlapGate, reason: string) =>
        done(gate.run({ scope: { projectId: g.ref.projectId, workspaceId: g.workspaceId }, gate: g, reason })),
      pinLine: (key: SessionKey, pinned: boolean) =>
        (scope === null ? Promise.reject(new Error('找不到工作区。')) : done(pin.run({ scope, key, pinned }))),
      backfillCalendar: (range: { from: string; to: string }) => (scope === null ? Promise.reject(noPlan()) : done(fill.run({ scope, ...range }))),
    };
  }, [stop.run, hold.run, disp.run, gate.run, pin.run, fill.run, scope, planWrite, goalRef]);
}

