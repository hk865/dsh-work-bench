/**
 * The decision card's writes, one hook each, for every page that draws the card (Main's card slot and folded rows,
 * Plan, Decide). They are `boot.ts`'s card writes (`sendCardAnswer` :919, `askAndRead` :1014, `writeNode` :1121,
 * `answerCard`…`recoverKnowledge` :1703-1808, `attestCard` :1955, `markNoticeSeen`…`askCard` :2033-2076) with the same
 * routes, inputs, pins and failure sentences (`api/error-text.ts`). Each is api's `useCheckedWrite` around its own
 * send: `run` resolves to `{ ok, value }` or `{ ok: false, error }`; `busy` and `failed` (the sentence the card shows)
 * follow the last run. A success reads the project again, as `refresh.reread()` did; a refusal saying the facts moved
 * reads it again too.
 *
 * Not here: the Decide step form's writes that change the Goal's plan or rework a Task (`requeueCard`,
 * `reverifyCard`, `withdrawAndReverify`, `changeDisposition`, `addRepairTask`). They need the Decide read's plans and
 * Task rows, and go with that form in the Decide page package.
 */
import type { TaskTriple } from '@dsh-workbench/workbench-contracts/dispatch';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef } from '@dsh-workbench/workbench-contracts/query-job';
import { acceptedReply, committedValue, readyValue, RouteError, type GraphWriteRequest, type HostClient } from '../../api/client.js';
import {
  attestWriteTextOf, cardWriteTextOf, knowledgeWriteTextOf, nodeWriteTextOf, planWriteTextOf, projectWriteTextOf,
  settingsWriteTextOf, writeTextOf,
} from '../../api/error-text.js';
import { useCheckedWrite, type CheckedWrite } from '../../api/hooks.js';
import { pinsFor, saveRuleActionOf, subjectGoalId, type DecisionCardV1 } from '../../view-model/decide.js';
import { conflictSelectionOf } from '../../view-model/goals.js';
import { requestRootKey } from '../../view-model/main.js';
import { saveSettings, SettingsNotEffectiveError } from '../../view-model/settings.js';
import { asRecord, asText } from '../../view-model/values.js';

/** A card write that did not go through. `message` is the sentence the card shows; a node write also carries the
 * refusal `code` ('' when the Host did not answer), the Host's own words under a git refusal, and whether the node
 * was reviewed elsewhere (Main then writes that as a conversation line, 截图审裁定乙 4). */
export class CardWriteError extends Error {
  constructor(message: string, readonly code = '', readonly detail = '', readonly reviewedElsewhere = false) {
    super(message);
    this.name = 'CardWriteError';
  }
}

type Scoped = { scope: CoreScope };

const newId = () => globalThis.crypto.randomUUID();
const goalRefOf = (projectId: string, goalId: string) => ({ aggregateType: 'Goal' as const, projectId, goalId });
const sourcePins = (card: DecisionCardV1) => (Array.isArray(card.source.pins) ? card.source.pins : []);

/* ---------------------------------------------------------------- 答卡 */

export type AnswerInput = Scoped & {
  card: DecisionCardV1;
  /** The chosen option; null answers with words only (`{ kind: 'other' }`). */
  optionId: string | null;
  text?: string | undefined;
  annotations?: ReadonlyArray<{ objectKey: string; text: string }> | undefined;
  /** The Goals in `goals/list` order; a conflict card's answer names its two Goals in that order. */
  goals?: ReadonlyArray<{ goalId: string; order: number }> | undefined;
};
/** Decide's 重试落实: the very same request again (same request id, words and pins). */
export type AnswerReplay = Scoped & { replay: GraphWriteRequest };
/** Answered, but the Host has not recorded applying it (or the Goal is paused); null when it is applied. */
export type AnswerPending = { state: 'application_not_recorded' | 'awaiting_resume'; replay: AnswerReplay } | null;

function answerRequestOf({ scope, card, optionId, text = '', annotations = [], goals = [] }: AnswerInput): GraphWriteRequest {
  let selection: unknown;
  if (card.source.kind === 'goal_conflict' && optionId !== null && optionId !== 'repropose') {
    const order = new Map(goals.map((goal) => [goal.goalId, goal.order]));
    const ids = pinsFor(card, 'Goal').map((pin) => asText(asRecord(pin.ref).goalId)).filter((id) => id !== '')
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    if (ids.length < 2) throw new CardWriteError(cardWriteTextOf(new Error('the conflict Goals are not in the list')));
    selection = conflictSelectionOf(optionId, { ref: goalRefOf(scope.projectId, ids[0]!) }, { ref: goalRefOf(scope.projectId, ids[1]!) },
      goals.map((goal) => ({ ref: goalRefOf(scope.projectId, goal.goalId), order: goal.order })));
  } else {
    selection = optionId === null ? { kind: 'other' } : { kind: 'option', optionId };
  }
  return {
    input: { source: card.source, selection, text, annotations: [...annotations] },
    meta: { requestId: newId(), expected: sourcePins(card) },
  };
}

async function sendAnswer(client: HostClient, scope: CoreScope, request: GraphWriteRequest, replayed: boolean,
  reread: () => void): Promise<AnswerPending> {
  try {
    const reply = await client.write('decisions/answer', scope, request);
    const result = asRecord(reply.value);
    /* `decisions/answer` may answer a read of the resolved decision: the commit is then its nested `answer` receipt. */
    const receipt = reply.status === 'ready' ? asRecord(result.answer) : null;
    if (reply.status !== 'committed' && receipt?.status !== 'committed') {
      throw new RouteError('decisions/answer', reply.code || reply.status, reply.reason ?? '', null, reply);
    }
    return result.state === 'application_not_recorded' || result.state === 'awaiting_resume'
      ? { state: result.state, replay: { scope, replay: request } } : null;
  } catch (error) {
    if (error instanceof RouteError && error.code === 'revision_conflict') reread();
    throw new CardWriteError(replayed ? writeTextOf(error) : cardWriteTextOf(error));
  }
}

export function useAnswerCard(): CheckedWrite<AnswerInput | AnswerReplay, AnswerPending> {
  return useCheckedWrite((client, input, reread) => ('replay' in input
    ? sendAnswer(client, input.scope, input.replay, true, reread)
    : sendAnswer(client, input.scope, answerRequestOf(input), false, reread)));
}

/* ---------------------------------------------------------------- 采用 / 放弃候选 */

export type CandidateInput = Scoped & { card: DecisionCardV1; action: 'adopt' | 'abandon' };

async function writeCandidate(client: HostClient, { scope, card, action }: CandidateInput, reread: () => void): Promise<void> {
  if (card.source.kind !== 'candidate' || !card.actions.includes(action)) throw new CardWriteError('这份候选已经变了，请重新查看。');
  const proposal = pinsFor(card, 'PlanProposal')[0]!;
  const goal = pinsFor(card, 'Goal')[0]!;
  const route = action === 'adopt' ? 'plans/apply' : 'plans/abandon';
  try {
    committedValue(await client.write(route, scope, {
      input: action === 'adopt'
        ? { proposalRef: proposal.ref, expectedProposalRevision: proposal.revision, decisionRefs: [] }
        : { proposalRef: proposal.ref },
      meta: { requestId: newId(), expected: action === 'adopt' ? [goal] : [proposal, goal] },
    }), route);
  } catch (error) {
    if (error instanceof RouteError && (error.code === 'revision_conflict' || error.code === 'source_stale')) {
      reread();
      if (error.code === 'source_stale') throw new CardWriteError('这份候选已经过期（来源撤回或计划已变），页面已重新读取。');
    }
    throw new CardWriteError(planWriteTextOf(error));
  }
}

export function useCandidateWrite(): CheckedWrite<CandidateInput, void> {
  return useCheckedWrite(writeCandidate);
}

/* ---------------------------------------------------------------- 标为已读 */

export type SeenInput = Scoped & {
  /** The queue read's page token and how far it showed each category (`DecideRow.noticeWindow`). */
  displayToken: string | null;
  seenThrough: unknown;
  /** The Workspace revision the queue read was at. */
  workspaceRevision: number;
};

async function markSeen(client: HostClient, { scope, displayToken, seenThrough, workspaceRevision }: SeenInput): Promise<void> {
  if (displayToken === null) throw new CardWriteError(writeTextOf(new Error('this notice has no page token to mark')));
  const workspace = { aggregateType: 'Workspace' as const, projectId: scope.projectId, workspaceId: scope.workspaceId };
  try {
    committedValue(await client.write('decisions/notices/seen', scope, {
      input: { workspace: scope, displayToken, seenThrough },
      meta: { requestId: newId(), expected: [{ ref: workspace, revision: workspaceRevision }] },
    }), 'decisions/notices/seen');
  } catch (error) {
    throw new CardWriteError(cardWriteTextOf(error));
  }
}

export function useMarkSeen(): CheckedWrite<SeenInput, void> {
  return useCheckedWrite(markSeen);
}

/* ---------------------------------------------------------------- 问秘书（关于这张卡） */

export type AskInput = Scoped & {
  card: DecisionCardV1;
  text: string;
  /** The Goal a question about a card of no Goal goes to (the page's selected Goal). */
  goalId: string | null;
};
/** The round's request root (the page drops its pending bubble by it), the words sent, and the answer if it is there. */
export type AskAnswer = { root: string; input: string; answer: string | null };

/** E3 Plan A §2.3: one `requests/ask` on the card's round (or, for a card without one, one `requests/submit`), then the
 * one `requests/read` that finds this round's answer. */
async function askAbout(client: HostClient, { scope, card, text, goalId }: AskInput): Promise<AskAnswer> {
  const round = card.requestRef;
  const commandId = newId();
  let askRoot: unknown = null;
  let target: unknown;
  try {
    if (round !== null) {
      const reply = acceptedReply(await client.post('requests/ask', scope,
        { commandId, round, cardRefs: sourcePins(card), regenerate: false, text }), 'requests/ask', ['queued']);
      askRoot = round;
      target = reply.followupRound;
    } else {
      const reply = acceptedReply(await client.post('requests/submit', scope, {
        commandId, goalId: subjectGoalId(card.subject) ?? goalId, text, continues: null, recipient: null, references: [],
      }), 'requests/submit', ['queued']);
      askRoot = reply.requestRoot;
      target = reply.round;
    }
  } catch (error) {
    throw new CardWriteError(writeTextOf(error));
  }
  const readInput = round ?? askRoot;
  let readRoot: unknown = null;
  let answer: string | null = null;
  try {
    const read = readyValue<unknown>(await client.post('requests/read', scope, { requestRoot: readInput }), 'requests/read');
    readRoot = asRecord(read).requestRoot ?? null;
    const rounds = asRecord(read).rounds;
    const targetId = asText(asRecord(target).queryJobId);
    if (Array.isArray(rounds) && targetId !== '') {
      const hit = rounds.map((entry) => asRecord(entry)).find((entry) => asText(asRecord(entry.ref).queryJobId) === targetId);
      if (hit !== undefined) answer = asText(hit.answer) || null;
    }
  } catch {
    /* The question stands; a failed read only means this round has no answer yet. */
    answer = null;
  }
  return { root: requestRootKey((readRoot ?? readInput) as QueryJobRef), input: text, answer };
}

export function useAskCard(): CheckedWrite<AskInput, AskAnswer> {
  return useCheckedWrite(askAbout, { reread: false });
}

/* ---------------------------------------------------------------- 节点审核：认可 / 通过并提交 / 退回重做 */

export type NodeWriteInput = Scoped & {
  taskRef: TaskTriple;
  /** The delivery read's pins: the Goal's revision and this node's reduction revision. */
  goalRevision: number;
  reductionRevision: number;
} & (
  | { kind: 'commit'; decision: 'commit' | 'acknowledge'; message: string | null;
    reviewed: ReadonlyArray<{ path: string; blob: string | null }> }
  | { kind: 'rework'; reason: string }
);

/** 121-45/NR-07: one request id per node write until the Host answers it. A dropped connection keeps the id, so
 * 再点一次 resends the same command and the Host replays its answer; kept outside the page so leaving and coming
 * back does not lose it. */
const nodeWriteIds = new Map<string, string>();

async function writeNode(client: HostClient, input: NodeWriteInput, reread: () => void): Promise<void> {
  const { scope, taskRef } = input;
  const route = input.kind === 'commit' ? 'nodes/commit' : 'nodes/rework';
  const goalRef = goalRefOf(taskRef.projectId, taskRef.goalId);
  const key = input.kind === 'commit'
    ? 'commit:' + taskRef.goalId + ':' + taskRef.taskId + ':' + input.decision : 'rework:' + taskRef.goalId + ':' + taskRef.taskId;
  const requestId = nodeWriteIds.get(key) ?? newId();
  nodeWriteIds.set(key, requestId);
  try {
    committedValue(await client.write(route, scope, {
      input: input.kind === 'commit'
        ? { goalRef, taskRef, decision: input.decision, message: input.decision === 'commit' ? input.message : null,
          reviewed: input.reviewed.map((file) => ({ path: file.path, blob: file.blob })) }
        : { goalRef, taskRef, reason: input.reason },
      meta: { requestId, expected: [
        { ref: goalRef, revision: input.goalRevision },
        { ref: { aggregateType: 'TaskReduction' as const, ...taskRef }, revision: input.reductionRevision },
      ] },
    }), route);
  } catch (error) {
    if (!(error instanceof RouteError)) throw new CardWriteError(nodeWriteTextOf(error, route));
    nodeWriteIds.delete(key);
    const elsewhere = error.code === 'invalid' && error.reason.includes('already reviewed');
    if (error.code === 'source_stale' || error.code === 'revision_conflict' || elsewhere) reread();
    throw new CardWriteError(nodeWriteTextOf(error, route), error.code,
      route === 'nodes/commit' && error.code === 'unavailable' ? error.reason : '', elsewhere);
  }
  nodeWriteIds.delete(key);
}

export function useNodeReviewWrite(): CheckedWrite<NodeWriteInput, void> {
  return useCheckedWrite(writeNode);
}

/* ---------------------------------------------------------------- 存规则（A3） */

export type SaveRuleInput = Scoped & { card: DecisionCardV1; ruleScope: 'goal' | 'project' };

async function saveRule(client: HostClient, { scope, card, ruleScope }: SaveRuleInput, reread: () => void): Promise<void> {
  const route = 'autonomy-rules/create';
  const target = ruleScope === 'goal' && card.subject.kind === 'goal' ? card.subject : { kind: 'project' };
  try {
    committedValue(await client.write(route, scope, {
      input: { actions: [saveRuleActionOf(card)!], scope: [target], limits: { open: {} }, expiresAt: null,
        approvedFrom: { cardKey: card.cardKey, answerMessageRef: card.answerMessageRef! } },
      meta: { requestId: newId(), expected: [] },
    }), route);
  } catch (error) {
    if (error instanceof RouteError && (error.code === 'revision_conflict' || error.code === 'not_found')) reread();
    throw new CardWriteError(projectWriteTextOf(route, error));
  }
}

export function useSaveRule(): CheckedWrite<SaveRuleInput, void> {
  return useCheckedWrite(saveRule);
}

/* ---------------------------------------------------------------- 认定（结果未知的执行） */

export type AttestInput = Scoped & { card: DecisionCardV1; reason: string };

async function attest(client: HostClient, { scope, card, reason }: AttestInput): Promise<void> {
  if (card.runRef === null) throw new CardWriteError(writeTextOf(new Error('this card has no Run to resolve')));
  try {
    committedValue(await client.write('executions/resolve-unknown', scope, {
      input: { runRef: card.runRef, reason },
      meta: { requestId: newId(), expected: pinsFor(card, 'Run') },
    }), 'executions/resolve-unknown');
  } catch (error) {
    throw new CardWriteError(attestWriteTextOf(error));
  }
}

export function useAttestCard(): CheckedWrite<AttestInput, void> {
  return useCheckedWrite(attest);
}

/* ---------------------------------------------------------------- 恢复（知识通知的一项，X9） */

/** `noticeKey` is the queue row's key; the notice id is that key without its `project_notice:` prefix. */
export type RecoverInput = Scoped & { noticeKey: string; itemNo: number };

async function recover(client: HostClient, { scope, noticeKey, itemNo }: RecoverInput): Promise<void> {
  const prefix = 'project_notice:';
  const noticeId = noticeKey.startsWith(prefix) ? noticeKey.slice(prefix.length) : '';
  if (noticeId === '') throw new CardWriteError(writeTextOf(new Error('this notice names no project notice')));
  try {
    committedValue(await client.post('knowledge/recover', scope, { noticeId, itemNo }), 'knowledge/recover');
  } catch (error) {
    throw new CardWriteError(knowledgeWriteTextOf(error));
  }
}

export function useRecoverKnowledge(): CheckedWrite<RecoverInput, void> {
  return useCheckedWrite(recover);
}

/* ---------------------------------------------------------------- 撤回检查（主对话折叠行的“撤回”） */

export type WithdrawInput = Scoped & { checkId: string };

async function withdrawCheck(client: HostClient, { scope, checkId }: WithdrawInput): Promise<void> {
  try {
    await saveSettings(client, 'checks/withdraw', { scope, checkId }, scope.projectId);
  } catch (error) {
    if (error instanceof SettingsNotEffectiveError) throw new CardWriteError('撤回已保存，Host 还没确认，可以重试');
    throw new CardWriteError(settingsWriteTextOf('checks/withdraw', error) ?? '没有撤回成功，可以重试');
  }
}

export function useWithdrawCheck(): CheckedWrite<WithdrawInput, void> {
  return useCheckedWrite(withdrawCheck, { settings: true });
}
