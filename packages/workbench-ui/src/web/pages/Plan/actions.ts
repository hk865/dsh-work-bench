/**
 * The Plan page's writes (Plan spec §4), boot's `confirmGoalDraft`, `selectIdea`, `adoptPlan`, `askPlanChange`,
 * `askSecretary` and `stopQueryRun` with the same routes, inputs, pins and failure sentences (`api/error-text.ts`).
 * Each is api's `useCheckedWrite` around its own send; a success reads the project again. The card writes (answer,
 * ask about a card), the Goal bar's and the line view's writes are the shared components' own.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef, QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import { acceptedReply, committedValue, readyValue, RouteError, type HostClient } from '../../api/client.js';
import { planWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { requestRootKey } from '../../view-model/main.js';
import type { PlanProposalRef, PlanProposalShape } from '../../view-model/plan.js';
import { asRecord, asText } from '../../view-model/values.js';

type Scoped = { scope: CoreScope };
const newId = () => globalThis.crypto.randomUUID();

/** A plan write that did not go through; `keep` (a `busy` refusal) keeps its words until the next 采用 or 发送. */
export class PlanWriteError extends Error {
  constructor(message: string, readonly keep = false) {
    super(message);
    this.name = 'PlanWriteError';
  }
}

/** The local bubble a sent question leaves until the read carries its request root. */
export type SentBubble = { root: string; input: string; answer: string | null };

/** `requests/read` of the root just written to: the round named `target`, else (a new request) its newest answer. */
async function readAnswer(client: HostClient, scope: CoreScope, requestRoot: unknown, target: unknown): Promise<{ root: unknown; answer: string | null }> {
  try {
    const read = asRecord(readyValue<unknown>(await client.post('requests/read', scope, { requestRoot }), 'requests/read'));
    const rounds = Array.isArray(read.rounds) ? read.rounds.map((entry) => asRecord(entry)) : [];
    const targetId = asText(asRecord(target).queryJobId);
    const hit = targetId === '' ? [...rounds].reverse().find((entry) => asText(entry.answer) !== '')
      : rounds.find((entry) => asText(asRecord(entry.ref).queryJobId) === targetId);
    return { root: read.requestRoot ?? requestRoot, answer: hit === undefined ? null : asText(hit.answer) || null };
  } catch {
    /* The question stands; a failed read only means no answer to show yet. */
    return { root: requestRoot, answer: null };
  }
}

export type ConfirmDraftInput = Scoped & { round: QueryJobRef; index: number };
export type SelectIdeaInput = Scoped & { round: QueryJobRef; index: number };
export type AdoptInput = Scoped & { goalId: string; goalRevision: number; proposal: PlanProposalShape };
export type AskSecretaryInput = Scoped & {
  goalId: string | null; text: string;
  references: ReadonlyArray<{ path: string; startLine: number | null; endLine: number | null; snapshot: string | null }>;
  /** A goal-card draft's request: the new round continues it and takes its Goal from there (qc 11). */
  continues: QueryJobRef | null;
};
export type AskPlanChangeInput = Scoped & {
  text: string; round: QueryJobRef; requestRoot: QueryJobRef; proposalRef: PlanProposalRef; revision: number;
};

export function usePlanWrites() {
  /* §2.7: the view stays where it is; the reread finds the confirmed row. */
  const confirmDraft = useCheckedWrite(async (client, { scope, round, index }: ConfirmDraftInput) => {
    try {
      committedValue(await client.post('goals/confirm-draft', scope, { commandId: newId(), round, index }), 'goals/confirm-draft');
    } catch (error) {
      throw new PlanWriteError(writeTextOf(error));
    }
  });
  const selectIdea = useCheckedWrite(async (client, { scope, round, index }: SelectIdeaInput) => {
    try {
      acceptedReply(await client.post('requests/select-idea', scope, { commandId: newId(), round, index }), 'requests/select-idea', ['queued']);
    } catch (error) {
      throw new PlanWriteError(writeTextOf(error));
    }
  });
  /* P2 (DPS-1): `busy: stopping_affected_work` is not a failure: the page adopts again once the work stopped. A
     revision conflict is shown and the page reads again; another `busy` keeps its words (STK15 P1). */
  const adopt = useCheckedWrite(async (client, { scope, goalId, goalRevision, proposal }: AdoptInput, reread): Promise<'adopted' | 'stopping'> => {
    try {
      committedValue(await client.write('plans/apply', scope, {
        input: { proposalRef: proposal.ref, expectedProposalRevision: proposal.revision, decisionRefs: [] },
        meta: { requestId: newId(), expected: [{ ref: { aggregateType: 'Goal', projectId: scope.projectId, goalId }, revision: goalRevision }] },
      }), 'plans/apply');
      return 'adopted';
    } catch (error) {
      if (error instanceof RouteError && error.code === 'busy' && error.reason === 'stopping_affected_work') {
        /* 成功值会走 `useCheckedWrite` 的单次重读；这里不再额外调用，避免双重失效。 */
        return 'stopping';
      }
      if (error instanceof RouteError && error.code === 'revision_conflict') reread();
      throw new PlanWriteError(planWriteTextOf(error), error instanceof RouteError && error.code === 'busy');
    }
  });
  const askSecretary = useCheckedWrite(async (client, input: AskSecretaryInput): Promise<SentBubble | null> => {
    const { scope, text, continues } = input;
    let reply: Record<string, unknown>;
    try {
      reply = acceptedReply(await client.post('requests/submit', scope, {
        commandId: newId(), goalId: continues === null ? input.goalId : null, text, continues, recipient: null,
        references: input.references,
      }), 'requests/submit', ['queued']) as Record<string, unknown>;
    } catch (error) {
      throw new PlanWriteError(writeTextOf(error));
    }
    if (reply.requestRoot == null) return null;
    const { answer } = await readAnswer(client, scope, reply.requestRoot, null);
    return { root: requestRootKey(reply.requestRoot as QueryJobRef), input: text, answer };
  });
  /* 在对话里修改 on a plan: the request's last answered round is asked again with the candidate pinned (regenerate). */
  const askPlanChange = useCheckedWrite(async (client, input: AskPlanChangeInput): Promise<SentBubble> => {
    const { scope, text } = input;
    let target: unknown;
    try {
      target = acceptedReply(await client.post('requests/ask', scope, {
        commandId: newId(), round: input.round, cardRefs: [{ ref: input.proposalRef, revision: input.revision }], regenerate: true, text,
      }), 'requests/ask', ['queued']).followupRound;
    } catch (error) {
      throw new PlanWriteError(writeTextOf(error));
    }
    const { root, answer } = await readAnswer(client, scope, input.requestRoot, target);
    return { root: requestRootKey(root as QueryJobRef), input: text, answer };
  });
  /* A8: a Query round's 停止, in the QueryRun's own workspace. */
  const stopQuery = useCheckedWrite(async (client, { scope, ref }: Scoped & { ref: QueryRunRef }) => {
    try {
      readyValue(await client.post('queries/cancel', scope, { queryRunRef: ref }), 'queries/cancel');
    } catch (error) {
      throw new PlanWriteError(writeTextOf(error));
    }
  });
  return { confirmDraft, selectIdea, adopt, askSecretary, askPlanChange, stopQuery };
}
