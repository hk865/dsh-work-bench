/**
 * The Decide step form's writes that need this page's read (the card's Task row, the Goal's plan and revision, the
 * head verification round): `boot.ts` `requeueCard`, `reverifyCard`/`reverifyWrite`, `withdrawAndReverify`,
 * `changeDisposition`/`writeDisposition`, `addRepairTask`/`writePlanChange`, with the same routes, inputs, pins and
 * failure sentences (`api/error-text.ts`). The card's other writes are the shared `DecisionCard` hooks. Each is api's
 * `useCheckedWrite`: a success reads the project again.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { committedValue, readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError, planWriteTextOf, reworkWriteTextOf, settingsWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite, type CheckedWrite } from '../../api/hooks.js';
import { CardWriteError } from '../../components/DecisionCard/index.js';
import {
  budgetTokensOf, draftOf, pinsFor, reworkRefusalTextOf, taskTripleOf, type DecideCard, type DecisionCardV1,
} from '../../view-model/decide.js';
import { saveSettings, SettingsNotEffectiveError } from '../../view-model/settings.js';
import { asRecord, asText } from '../../view-model/values.js';

type Scoped = { scope: CoreScope };
const newId = () => globalThis.crypto.randomUUID();
const goalRefOf = (projectId: string, goalId: string) => ({ aggregateType: 'Goal' as const, projectId, goalId });

/** The fixed reason of a paused Task's 继续 (Decide:3844). */
export const CONTINUE_TEXT = '继续会开第 2 次尝试，带上停在哪里、为什么停，从那里接着做；不算自动返工。';

/* ---------------------------------------------------------------- 重新入队 / 继续 */

export type RequeueInput = Scoped & {
  card: DecisionCardV1;
  reason: string;
  /** The budget box's words (`120K`); null sends no budget. */
  budget: string | null;
  note?: string | null | undefined;
  /** The Task row's `rework` history: a refusal names the earlier requeue. */
  rework: unknown;
};

/** D6: the Goal-level interruption's 继续 starts the Goal's driver (decision 97-9), not `tasks/requeue`. */
const isInterrupted = (card: DecisionCardV1) => card.source.kind === 'goal_cause'
  && asText(asRecord(card.source).key).includes('interrupted_pending_resume');

async function requeue(client: HostClient, { scope, card, reason, budget, note, rework }: RequeueInput): Promise<void> {
  if (isInterrupted(card)) {
    const goalId = asText(asRecord(pinsFor(card, 'Goal')[0]?.ref).goalId);
    if (goalId === '') throw new CardWriteError(writeTextOf(new Error('this interruption names no Goal')));
    try {
      readyValue(await client.post('workflow/driver-start', scope, {
        advance: { schemaVersion: 1, goalRef: goalRefOf(scope.projectId, goalId), flowId: 'decide-continue:' + goalId,
          sessionHint: null, kind: 'select_work' },
        queryProfileIds: [],
      }), 'workflow/driver-start');
    } catch (error) {
      throw new CardWriteError(reworkWriteTextOf(error));
    }
    return;
  }
  const triple = taskTripleOf(card);
  if (triple === null || card.runRef === null) throw new CardWriteError(reworkWriteTextOf(new Error('this card has no Task and Run to requeue')));
  const tokens = budget === null ? null : budgetTokensOf(budget);
  if (budget !== null && tokens === null) throw new CardWriteError(reworkWriteTextOf(new RouteError('tasks/requeue', 'invalid', 'bad budget')));
  const words = typeof note === 'string' && note.trim() !== '' ? note : null;
  let value: unknown;
  try {
    const reply = await client.write('tasks/requeue', scope, {
      input: { taskRef: triple, afterRunRef: card.runRef, reason, ...(tokens === null ? {} : { budget: tokens }),
        ...(words === null ? {} : { note: words }) },
      meta: { requestId: newId(), expected: [...pinsFor(card, 'Goal'), ...pinsFor(card, 'Run')] },
    });
    /* The Host asks for a decision first: the page reads again and shows that card. */
    if (reply.status === 'needs_decision' || asText(asRecord(reply.value).status) === 'needs_decision') return;
    value = committedValue(reply, 'tasks/requeue');
  } catch (error) {
    throw new CardWriteError(reworkWriteTextOf(error));
  }
  if (asText(asRecord(value).kind) === 'refused') throw new CardWriteError(reworkRefusalTextOf('requeue', asRecord(value).refusal, rework));
}

/* ---------------------------------------------------------------- 重新检查 / 附上说明 / 撤回并重新检查 */

export type ReverifyInput = Scoped & {
  view: Pick<DecideCard, 'roundRef' | 'roundRevision' | 'withdraw'>;
  /** Null or blank sends no `note`. */
  note: string | null;
  rework: unknown;
};

/** Y4: the one `verification/reverify`, pinned to the Task's head round. */
async function reverify(client: HostClient, { scope, view, note, rework }: ReverifyInput): Promise<void> {
  if (view.roundRef === null) throw new CardWriteError(reworkWriteTextOf(new Error('this card has no head round to reverify')));
  const words = note === null || note.trim() === '' ? null : note;
  let value: unknown;
  try {
    value = committedValue(await client.write('verification/reverify', scope, {
      input: { predecessorRoundRef: view.roundRef, ...(words === null ? {} : { note: words }) },
      meta: { requestId: newId(), expected: [{ ref: view.roundRef, revision: view.roundRevision ?? 0 }] },
    }), 'verification/reverify');
  } catch (error) {
    throw new CardWriteError(reworkWriteTextOf(error));
  }
  if (asText(asRecord(value).kind) === 'refused') throw new CardWriteError(reworkRefusalTextOf('reverify', asRecord(value).refusal, rework));
}

/** Y3: each named check withdrawn from the settings (one already gone does not stop the rest), then one reverify
 * without the note: withdrawing changed the configuration, which is the new basis. */
async function withdrawAndReverify(client: HostClient, input: ReverifyInput): Promise<void> {
  const { scope, view } = input;
  if (view.roundRef === null) throw new CardWriteError(reworkWriteTextOf(new Error('this card has no head round to reverify')));
  for (const check of view.withdraw) {
    try {
      await saveSettings(client, 'checks/withdraw', { scope, checkId: check.checkId }, scope.projectId);
    } catch (error) {
      if (error instanceof RouteError && error.code === 'not_found') continue;
      if (error instanceof SettingsNotEffectiveError) {
        throw new CardWriteError('撤回已保存，Host 还没确认，所以没有重新检查。再点一次“撤回并重新检查”。');
      }
      const text = settingsWriteTextOf('checks/withdraw', error);
      if (text === null) logReadError(error);
      throw new CardWriteError(text ?? '撤回没有成功，可以重试。');
    }
  }
  await reverify(client, { ...input, note: null });
}

/* ---------------------------------------------------------------- 计划改动：延后 / 取消 / 恢复任务、添加修复任务 */

type PlanChange = Scoped & {
  card: DecisionCardV1;
  /** The Goal's `tasks/query` value and the Goal revision the page read (both pins). */
  plan: unknown;
  goalRevision: number;
};

/** §2.7 D20/D21: one propose, then one apply only when the proposal is committed and has no issues; both pin the Goal. */
async function writePlanChange(client: HostClient, { scope, card, plan, goalRevision }: PlanChange, change: Parameters<typeof draftOf>[1]
  & { reason: { text: string; sources: unknown[]; affectedTaskIds?: string[] } }): Promise<void> {
  const goalRef = goalRefOf(scope.projectId, taskTripleOf(card)!.goalId);
  const expected = [{ ref: goalRef, revision: goalRevision }];
  try {
    const proposal = committedValue<unknown>(await client.write('plans/propose', scope, {
      input: { goalRef, basedOn: asRecord(asRecord(plan).plan ?? plan).ref ?? null, draft: draftOf(plan, change), reason: change.reason },
      meta: { requestId: newId(), expected },
    }), 'plans/propose');
    const issues = asRecord(proposal).issues;
    if (Array.isArray(issues) && issues.length > 0) throw new RouteError('plans/propose', 'invalid', JSON.stringify(issues));
    committedValue(await client.write('plans/apply', scope, {
      input: { proposalRef: asRecord(proposal).ref, expectedProposalRevision: asRecord(proposal).revision, decisionRefs: [] },
      meta: { requestId: newId(), expected },
    }), 'plans/apply');
  } catch (error) {
    throw new CardWriteError(planWriteTextOf(error));
  }
}

export type DispositionInput = PlanChange & { disposition: 'active' | 'deferred' | 'cancelled'; note: string };

/** D20/D23/D27: one Task's disposition; the person's words, when written, are the change's reason, else the button's. */
async function changeDisposition(client: HostClient, input: DispositionInput): Promise<void> {
  const triple = taskTripleOf(input.card);
  if (triple === null) throw new CardWriteError(writeTextOf(new Error('this card has no Task to change')));
  if (input.plan === undefined) throw new CardWriteError(writeTextOf(new Error('the Goal plan is not read')));
  const text = input.disposition === 'active' ? '恢复任务' : input.disposition === 'deferred' ? '延后任务' : '取消任务';
  const reason = input.note.trim();
  await writePlanChange(client, input, { planId: newId(), taskId: triple.taskId, disposition: input.disposition,
    reason: { text: reason === '' ? text : reason, sources: [], affectedTaskIds: [triple.taskId] } });
}

export type RepairInput = PlanChange & {
  view: Pick<DecideCard, 'fixRole' | 'ownerTaskId' | 'checks'>;
  name: string;
  checkIds: string[];
  note?: string | undefined;
};

/** D21: a required work Task with the failed Task's role, carrying its obligation; the reason cites the checks' reports. */
async function addRepairTask(client: HostClient, input: RepairInput): Promise<void> {
  const { view, name, checkIds } = input;
  if (taskTripleOf(input.card) === null || input.plan === undefined || view.fixRole === null || view.ownerTaskId === '') {
    throw new CardWriteError(writeTextOf(new Error('no public assignment role for the failed task')));
  }
  const note = input.note?.trim();
  const instruction = name + '：让失败的检查 ' + checkIds.join('、') + ' 通过' + (note ? '。' + note : '');
  const sources = checkIds.map((checkId) => view.checks.find((check) => check.checkId === checkId)?.reportRef ?? null)
    .filter((ref) => ref !== null);
  await writePlanChange(client, input, {
    planId: newId(),
    repair: { taskId: 'fix-' + newId(), name, role: view.fixRole, instruction, failureTaskId: view.ownerTaskId },
    reason: { text: instruction, sources },
  });
}

export type StepWrites = {
  requeue: CheckedWrite<RequeueInput, void>;
  reverify: CheckedWrite<ReverifyInput, void>;
  withdraw: CheckedWrite<ReverifyInput, void>;
  disposition: CheckedWrite<DispositionInput, void>;
  repair: CheckedWrite<RepairInput, void>;
};

export function useStepWrites(): StepWrites {
  return {
    requeue: useCheckedWrite(requeue),
    reverify: useCheckedWrite(reverify),
    withdraw: useCheckedWrite(withdrawAndReverify, { settings: true }),
    disposition: useCheckedWrite(changeDisposition),
    repair: useCheckedWrite(addRepairTask),
  };
}
