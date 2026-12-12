/**
 * The Chain page's writes (Chain spec §4; boot `controlChain`, `requeueChain`, `writeReview`): the line view's write
 * hook (`useLineActions`: one write at a time for the six buttons, the controls' own pins, 继续 through the paused
 * Task's `continue` control, the failure words of `api/error-text.ts`), with Chain's requeue words 人工重新入队.
 * A8: a failure belongs to the task bar it was written for; the next click clears it, and another Task's bar (or
 * the cancel card opening) does not show it.
 */
import { useState } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { useLineActions, type LineWriteTarget } from '../../components/LineView/actions.js';
import type { ChainData } from '../../view-model/chain.js';
import type { MemberWriteBasis } from '../../view-model/member.js';

export function useChainActions(scope: CoreScope, data: ChainData, lineGoalId: string | null, basis: MemberWriteBasis | null) {
  const target: LineWriteTarget | null = data.line === null ? null : {
    key: data.line.key, goalId: lineGoalId, controls: data.line.controls, taskRef: data.task?.ref ?? null, review: data.bar.review,
  };
  const writes = useLineActions(scope, target, basis, '人工重新入队');
  const last = data.attempts.at(-1) ?? null;
  const barKey = (data.task?.id ?? '') + '|' + (last?.runRef.goalId ?? '');
  const [failFor, setFailFor] = useState<string | null>(null);
  const own = (write: () => void) => () => { setFailFor(barKey); write(); };
  return {
    busy: writes.busy,
    failText: failFor === barKey ? writes.error : '',
    pause: own(writes.pause),
    resume: own(writes.resume),
    cancel: own(writes.cancel),
    requeue: own(writes.requeue),
    hold: own(writes.hold),
    releaseHold: own(writes.releaseHold),
    hideFailure: () => setFailFor(null),
  };
}
