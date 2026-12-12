/**
 * The line view's writes (boot `controlLine`, `requeueLine`, `holdReview`, `releaseReviewHold`, `askLine`,
 * `interveneLine`; Main:3893-3952), with the same routes, pins and failure words. The four controls and the hold and
 * release share one in-flight state: the six buttons grey together and a second click sends nothing. A failure's
 * words stay in the composer's foot until the next write (SPEC-9). A success reads the project again (api hooks).
 */
import { useRef, useState } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { useGraphWrite, usePlainWrite } from '../../api/hooks.js';
import { controlWriteTextOf, reviewWriteTextOf, reworkWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { reworkRefusalTextOf } from '../../view-model/decide.js';
import { continuationControlOf } from '../../view-model/line-shared.js';
import type { MemberLine, MemberWriteBasis } from '../../view-model/member.js';
import { asRecord } from '../../view-model/values.js';
import type { SendMode } from './LineComposer.js';

/** A35: `tasks/requeue`'s `committed` only says the write was recorded; its `refused` outcome is the reason shown. */
function requeuedOrThrow(value: unknown): void {
  const outcome = asRecord(value);
  if (outcome.kind === 'refused') throw new Error(reworkRefusalTextOf('requeue', outcome.refusal));
  if (outcome.kind !== 'requeued') throw new Error(writeTextOf(new Error('tasks/requeue returned no outcome')));
}

/** Run a write and turn its failure into the page's words. */
async function wrote<T>(write: Promise<T>, textOf: (error: unknown) => string): Promise<T> {
  try {
    return await write;
  } catch (error) {
    throw new Error(textOf(error));
  }
}

/** What the writes read from a line: Member's whole line, or the few facts Chain's task bar has (Chain spec §4). */
export type LineWriteTarget = Pick<MemberLine, 'key' | 'goalId' | 'controls' | 'taskRef' | 'review'>;

/** `requeueReason`: the words the person's 重新入队 records (the line view's, or Chain's 人工重新入队). */
export function useLineActions(scope: CoreScope, line: LineWriteTarget | null, basis: MemberWriteBasis | null,
  requeueReason = '在工作线页面重新入队') {
  const submit = useGraphWrite<unknown>('controls/submit');
  const requeue = useGraphWrite<unknown>('tasks/requeue');
  const hold = useGraphWrite<unknown>('unknown-call-reviews/hold');
  const release = useGraphWrite<unknown>('unknown-call-reviews/release-hold');
  const ask = usePlainWrite<unknown>('queries/ask', ['queued']);
  const intervene = useGraphWrite<unknown>('messages/send');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState<SendMode | null>(null);
  const [error, setError] = useState('');
  /* The guard reads the live state, not the render's, so two clicks in one turn send one write. */
  const inFlight = useRef(false);
  const fail = (thrown: unknown) => setError(thrown instanceof Error ? thrown.message : String(thrown));

  const lineWrite = (write: (line: LineWriteTarget) => Promise<void>) => () => {
    if (inFlight.current || line === null) return;
    inFlight.current = true;
    setError('');
    setBusy(true);
    write(line).catch(fail).finally(() => { inFlight.current = false; setBusy(false); });
  };

  /* S3: a paused-interrupted Task has no `resume`; its 继续 is the Task's own `continue` control (a new Run). */
  const control = (kind: 'pause' | 'resume' | 'cancel') => lineWrite(async (open) => {
    const own = open.controls.find((entry) => entry.kind === kind && entry.availability === 'available');
    if (own === undefined) {
      const go = continuationControlOf(open.controls, open.taskRef);
      if (go === null) return;
      const { task, runRef } = go.target;
      if (task === undefined || runRef === undefined) throw new Error(writeTextOf(new Error('this continuation names no Task and Run')));
      requeuedOrThrow(await wrote(requeue.mutateAsync({ scope, input: { taskRef: task, afterRunRef: runRef, reason: '在工作线页面点继续' },
        expected: go.pins }), reworkWriteTextOf));
      return;
    }
    await wrote((async () => {
      if (own.target.runRef === undefined) throw new Error('this control names no Run');
      await submit.mutateAsync({ scope, input: { runRef: own.target.runRef, kind, reason: null }, expected: own.pins });
    })(), controlWriteTextOf);
  });

  const reviewWrite = (write: typeof hold, input: Record<string, unknown>) => lineWrite(async (open) => {
    const review = open.review;
    if (review === null) return;
    await wrote(write.mutateAsync({ scope, input: { reviewRef: review.ref, ...input },
      expected: [{ ref: review.ref, revision: review.revision }] }), reviewWriteTextOf);
  });

  const send = (mode: SendMode, text: string): Promise<void> => {
    if (line === null) return Promise.reject(new Error('no line'));
    setError('');
    setSending(mode);
    const write = mode === 'ask'
      ? ask.mutateAsync({ scope, input: { sessionRef: line.key, question: text, commandId: globalThis.crypto.randomUUID() } })
      /* p2-frozen §2.1/§2.3: a direct intervention is a stored `person_intervention`, toward the Goal the head shows. */
      : intervene.mutateAsync({ scope, expected: [], input: { recipient: line.key, text, needsReply: true, entry: 'person_intervention',
        ...(line.goalId === null ? {} : { goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: line.goalId } }) } });
    return wrote(write, writeTextOf).then(() => undefined, (thrown: unknown) => {
      fail(thrown);
      throw thrown;
    }).finally(() => setSending(null));
  };

  return {
    busy, sending, error,
    pause: control('pause'),
    resume: control('resume'),
    cancel: control('cancel'),
    requeue: lineWrite(async () => {
      if (basis === null) throw new Error(writeTextOf(new Error('no requeue facts')));
      requeuedOrThrow(await wrote(requeue.mutateAsync({ scope,
        input: { taskRef: basis.taskRef, afterRunRef: basis.afterRunRef, reason: requeueReason },
        expected: [{ ref: basis.goalRef, revision: basis.goalRevision }, { ref: basis.afterRunRef, revision: basis.runRevision }] }),
      writeTextOf));
    }),
    hold: reviewWrite(hold, { text: null }),
    releaseHold: reviewWrite(release, {}),
    send,
  };
}
