/**
 * The one copy of the member/chain line seams (frozen build §10): the line
 * identity read, the run-control submit and the requeue visibility rule.
 * Member builds it; Chain imports it from the same file. Nothing here touches
 * the DOM or a page's local state.
 */
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import type { SubmittedControl } from '@dsh-workbench/workbench-contracts/control-intent';
import type { TaskRow } from '@dsh-workbench/workbench-contracts/task-graph';
import type { TaskTriple } from '@dsh-workbench/workbench-contracts/dispatch';
import type { UnknownCallReviewRef } from '@dsh-workbench/workbench-contracts/unknown-call-review';
import type { LineControlV1, WorkLineDetailV1 } from '@dsh-workbench/workbench-contracts/work-line';
import { committedValue, readyValue, type RouteClient } from '../api/client.js';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { LineKey } from './nav.js';

/** The Host client type the seam takes; the tree has no exported name for it. */
export type UiClient = RouteClient;

/** `lines/read`'s two shapes: a line, or the heads of a branched line. */
export type LineReadValue = WorkLineDetailV1 | { kind: 'branched'; heads: SessionRef[] };

/** The only `lines/read` call both pages make. */
export async function readLine(
  client: UiClient, scope: CoreScope, key: LineKey,
): Promise<LineReadValue> {
  return readyValue<LineReadValue>(
    await client.post('lines/read', scope, { workspace: scope, key }), 'lines/read',
  );
}

/** The only `controls/submit` call both pages make: the control's own pins are
 * the expected versions, and the request id is made once per click. */
export async function submitRunControl(
  client: UiClient, scope: CoreScope, control: LineControlV1,
  kind: 'pause' | 'resume' | 'cancel',
): Promise<SubmittedControl> {
  const runRef = control.target.runRef;
  if (runRef === undefined) throw new Error('this control names no Run');
  return committedValue<SubmittedControl>(await client.write('controls/submit', scope, {
    input: { runRef, kind, reason: null },
    meta: { requestId: crypto.randomUUID(), expected: control.pins },
  }), 'controls/submit');
}

/** S3: the paused-interrupted Task's one way on; `resume` is unavailable then
 * (slice-2C §3.10), so 继续 starts a new Run through `tasks/requeue`. The one
 * copy of the triple comparison; Member, Chain and boot's two call sites read it. */
function sameTriple(a: TaskTriple | undefined, b: TaskTriple | null): boolean {
  return a !== undefined && b !== null && a.projectId === b.projectId
    && a.goalId === b.goalId && a.taskId === b.taskId;
}

export function continuationControlOf(
  controls: readonly LineControlV1[], taskRef: TaskTriple | null,
): LineControlV1 | null {
  return controls.find((control) => control.kind === 'continue'
    && control.availability === 'available' && sameTriple(control.target.task, taskRef)) ?? null;
}

/** K3 L7 (4b): the line task's unknown-call review and the two buttons it allows.
 *  我来处理 needs an unsettled record that is not held yet (unknown-call-review.ts:739-741);
 *  继续 is release-hold, only on a held record. `null` without a readable record. */
export type LineReview = {
  ref: UnknownCallReviewRef; revision: number; status: string;
  held: boolean; canHandle: boolean; canResumeReview: boolean;
};

/** The statuses 我来处理 may pause on (the same five the Main line view lists). */
const HANDLE_STATUSES = new Set([
  'pending_review', 'awaiting_proposal', 'awaiting_advice', 'needs_decision', 'awaiting_approval',
]);

/** The one copy of the review rule: Member, Main, Plan, Decide and Chain read
 *  these two booleans instead of repeating the status table. */
export function reviewOfTaskRow(row: TaskRow | null): LineReview | null {
  const review = row?.unknownCallReview;
  if (review === undefined || review.status === 'unreadable') return null;
  const held = review.hold === 'held';
  return {
    ref: review.ref, revision: review.revision, status: review.status, held,
    canHandle: !held && HANDLE_STATUSES.has(review.status),
    canResumeReview: held,
  };
}

/** X3/5.4-1: 重新入队 follows the owner's public `requeueActors` (it contains
 * the person), not this page's own `failed` rule. Two cases are excluded:
 * a held review (this page's requeue carries no `archiveOrigin`, so the owner
 * only accepts release-hold, requeue-service.ts:1206-1207) and a paused-
 * interrupted Task (its one way on is 继续; the owner only bars non-human
 * requeues there, task-failure.ts:452-455). */
export function requeueVisible(task: TaskRow): boolean {
  if (reviewOfTaskRow(task)?.held === true) return false;
  if (task.phaseCause?.code === 'paused_interrupted') return false;
  return (task.failure?.requeueActors ?? []).includes('human');
}
