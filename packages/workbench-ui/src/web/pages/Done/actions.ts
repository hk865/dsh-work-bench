/**
 * The Done page's writes (Done spec §4), boot's `ackDelivery`, `reviewDelivery`, `reportDeliveryProblem` and
 * `askSecretary` with the same routes, inputs, pins and failure sentences (`api/error-text.ts`). Each is api's
 * `useCheckedWrite` around its own send; a success reads the project again. The pins are the delivery read's own
 * (`DoneDeliveryWrite`), never a guessed revision; the Goal bar's writes are the shared component's.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef } from '@dsh-workbench/workbench-contracts/query-job';
import { acceptedReply, committedValue, readyValue, type HostClient } from '../../api/client.js';
import { deliveryWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { linePageHref } from '../../hrefs.js';
import type { DoneDeliveryWrite } from '../../view-model/done.js';
import { requestRootKey } from '../../view-model/main.js';
import { asRecord, asText } from '../../view-model/values.js';
import { problemSendStatusOf, type ProblemSendStatus } from './receipt.js';

const newId = () => globalThis.crypto.randomUUID();
/** The card's three writes carry the delivery read's facts; `scope` is the Goal's own workspace (K2/K3). */
type CardInput = { scope: CoreScope; write: DoneDeliveryWrite };

/** The question 我要审查 asks (K4: `queries/ask` carries no Goal, so the question names it). */
function reviewQuestionOf(write: DoneDeliveryWrite): string {
  const target = write.goalOrdinal === null ? '目标「' + write.goalName + '」' : '目标 ' + String(write.goalOrdinal) + '「' + write.goalName + '」';
  return '请审查' + target + '的交付：实现、改动和规格是否一致，行为有没有偏离。';
}

/** `requests/read` of a new request: its newest answered round, or none yet (a failed read means no answer to show). */
async function newestAnswer(client: HostClient, scope: CoreScope, requestRoot: unknown): Promise<string | null> {
  try {
    const rounds = asRecord(readyValue<unknown>(await client.post('requests/read', scope, { requestRoot }), 'requests/read')).rounds;
    const list = Array.isArray(rounds) ? rounds : [];
    for (let at = list.length - 1; at >= 0; at -= 1) {
      const answer = asText(asRecord(list[at]).answer);
      if (answer !== '') return answer;
    }
  } catch {
    /* The submit stands. */
  }
  return null;
}

export type AskInput = {
  scope: CoreScope; goalId: string | null; text: string;
  references: ReadonlyArray<{ path: string; startLine: number | null; endLine: number | null; snapshot: string | null }>;
};

export function useDoneWrites() {
  /* K3/ACC-02: exactly the Goal and GoalPhase pins the delivery read showed. */
  const ack = useCheckedWrite(async (client, { write }: CardInput) => {
    const phaseRef = { aggregateType: 'GoalPhase' as const, projectId: write.scope.projectId, goalId: write.goalRef.goalId };
    try {
      committedValue(await client.write('goals/accept-delivery', write.scope, {
        input: { goalRef: write.goalRef },
        meta: { requestId: newId(), expected: [{ ref: write.goalRef, revision: write.goalRevision }, { ref: phaseRef, revision: write.phaseRevision }] },
      }), 'goals/accept-delivery');
    } catch (error) {
      throw new Error(deliveryWriteTextOf(error));
    }
  });
  /* K4: the secretary's line answers; the page links there (`lineHref` to Member). */
  const review = useCheckedWrite(async (client, { write }: CardInput): Promise<string> => {
    if (write.secretary === null) throw new Error(writeTextOf(new Error('no secretary')));
    try {
      acceptedReply(await client.post('queries/ask', write.scope, {
        sessionRef: write.secretary, question: reviewQuestionOf(write), commandId: newId(),
      }), 'queries/ask', ['queued']);
    } catch (error) {
      throw new Error(deliveryWriteTextOf(error));
    }
    return linePageHref('member', write.goalRef.goalId, write.secretary);
  });
  /* K5/ACC-11: the person's own intervention on a completed delivery; the Host opens the follow-up request. The real
     `sendStatus` is returned so the page can tell “已发给秘书” from “已记录，等待系统放行”. */
  const problem = useCheckedWrite(async (client, { write, text }: CardInput & { text: string }): Promise<ProblemSendStatus> => {
    if (write.secretary === null) throw new Error(writeTextOf(new Error('no secretary')));
    let reply;
    try {
      reply = await client.write('messages/send', write.scope, {
        input: { recipient: write.secretary, goalRef: write.goalRef, needsReply: true, entry: 'person_intervention', text },
        meta: { requestId: newId(), expected: [] },
      });
      committedValue(reply, 'messages/send');
    } catch (error) {
      throw new Error(deliveryWriteTextOf(error));
    }
    try {
      return problemSendStatusOf(reply);
    } catch {
      throw new Error(deliveryWriteTextOf(new Error('messages/send did not send')));
    }
  });
  const ask = useCheckedWrite(async (client, { scope, goalId, text, references }: AskInput) => {
    let reply;
    try {
      reply = asRecord(acceptedReply(await client.post('requests/submit', scope, {
        commandId: newId(), goalId, text, continues: null, recipient: null, references,
      }), 'requests/submit', ['queued']));
    } catch (error) {
      throw new Error(writeTextOf(error));
    }
    if (reply.requestRoot == null) return null;
    return { root: requestRootKey(reply.requestRoot as QueryJobRef), input: text, answer: await newestAnswer(client, scope, reply.requestRoot) };
  });
  return { ack, review, problem, ask };
}
