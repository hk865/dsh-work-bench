/**
 * P0 前端交互回归测试（纯逻辑，不渲染组件）。
 *
 * 1. Plan 自动再采用守卫：任务未加载绝不自动采用；同一
 *    (goalId, proposalId, revision, taskStateSignature) 指纹放进 Set 后只自动试一次；
 *    `A → B → A` 回摆时回到 A 不会再次自动触发；自动与手动共用同一把在途锁。
 * 2. Plan 答卡结果：失败不关卡、错误按 cardKey 绑定（卡内可见）；`pendingApplication` 段并入后
 *    选中的 cardKey 不跳卡；待落实态禁止重复盲提并携带 replay。
 * 3. Done 的“有问题”写回：区分 `sent` 与 `awaiting_release`；接续目标在渲染期从最新读模型解析，
 *    提交前的旧目标（g-old）绝不误链，提交后新增的接续目标（g-new）一到就出现链接。
 */
import { describe, expect, it } from 'vitest';
import type { TaskGraph } from '@dsh-workbench/workbench-contracts/task-graph';
import type { PlanProposalShape } from '../src/web/view-model/plan.js';
import type { DecideRow } from '../src/web/view-model/decide.js';
import {
  adoptEnabled, adoptStateOf, autoReadoptFingerprintOf, createAdoptLock, evaluateAutoReadopt, type AffectedRow,
} from '../src/web/pages/Plan/readopt.js';
import {
  answerSubmitEnabled, cardRuntimeOf, EMPTY_CARD_RUNTIME, mergeQueueRows, patchCardRuntime, rowOfKey,
} from '../src/web/pages/Plan/selection.js';
import { answerOutcomeOf, type AnswerWriteResult } from '../src/web/components/DecisionCard/answer-result.js';
import {
  problemContinuationGoalId, problemReceiptOf, problemSendStatusOf,
} from '../src/web/pages/Done/receipt.js';

const PROPOSAL = {
  ref: { aggregateType: 'PlanProposal', projectId: 'p1', workspaceId: 'w1', proposalId: 'proposal-1' },
  revision: 3, status: 'candidate', issues: [], draft: {},
} as unknown as PlanProposalShape;

const AFFECTED: AffectedRow[] = [{ ref: 'task-a' }, { ref: 'task-b' }];

/** 只构造判定真正读取的两个字段（任务 id 与 effectivePhase）。 */
function graphOf(phases: Readonly<Record<string, string>>): TaskGraph {
  return {
    plan: {}, sourceCursor: {},
    tasks: Object.entries(phases).map(([taskId, effectivePhase]) => ({ definition: { taskId }, effectivePhase })),
  } as unknown as TaskGraph;
}

const A = graphOf({ 'task-a': 'satisfied', 'task-b': 'satisfied' });
const B = graphOf({ 'task-a': 'blocked', 'task-b': 'satisfied' });

/** 只需稳定 key / level / goalId；视图字段由真实 component 在运行时补上。 */
function cardRow(key: string, state = 'waiting_answer'): DecideRow {
  return { key, goalId: 'g1', level: state === 'answered_pending_application' ? 'done' : 'decide',
    card: { cardKey: key, state } as unknown as DecideRow['card'], view: null } as unknown as DecideRow;
}

describe('P0 Plan 自动再采用守卫（指纹集合）', () => {
  it('data.tasks 未加载时不得触发自动采用', () => {
    const base = { goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED, attempted: new Set<string>(), inFlight: false };
    expect(evaluateAutoReadopt({ ...base, tasks: null })).toEqual({ kind: 'skip', reason: 'tasks-unloaded' });
    expect(evaluateAutoReadopt({ ...base, tasks: undefined })).toEqual({ kind: 'skip', reason: 'tasks-unloaded' });
  });

  it('受影响任务仍在 running 时不自动采用', () => {
    const decision = evaluateAutoReadopt({
      goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED,
      tasks: graphOf({ 'task-a': 'running', 'task-b': 'satisfied' }), attempted: new Set<string>(), inFlight: false,
    });
    expect(decision).toEqual({ kind: 'skip', reason: 'affected-running' });
  });

  it('同一提案/版本/任务状态签名持续 stopping 时只自动触发一次', () => {
    let attempted = new Set<string>();
    let calls = 0;
    for (let round = 0; round < 10; round += 1) {
      const decision = evaluateAutoReadopt({ goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED, tasks: A, attempted, inFlight: false });
      if (decision.kind === 'readopt') { calls += 1; attempted = new Set([...attempted, decision.fingerprint]); }
    }
    expect(calls).toBe(1);
    expect(attempted.has(autoReadoptFingerprintOf('g1', PROPOSAL, A, AFFECTED))).toBe(true);
  });

  it('A → B → A 回摆时指纹集合阻断回到 A 的再次自动触发', () => {
    const fingerprintA = autoReadoptFingerprintOf('g1', PROPOSAL, A, AFFECTED);
    const fingerprintB = autoReadoptFingerprintOf('g1', PROPOSAL, B, AFFECTED);
    expect(fingerprintA).not.toBe(fingerprintB);
    let attempted = new Set<string>();
    const fired: string[] = [];
    const round = (tasks: TaskGraph) => {
      const decision = evaluateAutoReadopt({ goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED, tasks, attempted, inFlight: false });
      if (decision.kind === 'readopt') { fired.push(decision.fingerprint); attempted = new Set([...attempted, decision.fingerprint]); }
    };
    round(A);
    round(B);
    round(A);
    round(B);
    /* 只触发 A、B 各一次；回到 A 时集合里已有 A，不再触发。 */
    expect(fired).toEqual([fingerprintA, fingerprintB]);
    expect(evaluateAutoReadopt({ goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED, tasks: A, attempted, inFlight: false }))
      .toEqual({ kind: 'skip', reason: 'already-attempted' });
  });

  it('请求在途时跳过，自动与手动共用一把在途锁', () => {
    const lock = createAdoptLock();
    /* 自动侧先拿到锁。 */
    expect(lock.tryBegin()).toBe(true);
    expect(lock.busy).toBe(true);
    /* 手动侧同一时刻拿不到。 */
    expect(lock.tryBegin()).toBe(false);
    expect(evaluateAutoReadopt({ goalId: 'g1', proposal: PROPOSAL, affected: AFFECTED, tasks: A, attempted: new Set<string>(), inFlight: lock.busy }))
      .toEqual({ kind: 'skip', reason: 'in-flight' });
    lock.end();
    expect(lock.tryBegin()).toBe(true);
    lock.end();
  });

  it('manual_retry 状态重新开放按钮；waiting / readopting / 在途禁用', () => {
    const delta = [{ ref: 'task-a', text: '任务 A' }, { ref: 'task-b', text: '任务 B' }];
    const done = A;
    const fingerprint = autoReadoptFingerprintOf('g1', PROPOSAL, done, delta);

    const manual = adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: done, attempted: new Set([fingerprint]), inFlight: false });
    expect(manual.status).toBe('manual_retry');
    expect(manual.note).toContain('手动');
    expect(adoptEnabled(manual.status)).toBe(true);

    const waiting = adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: graphOf({ 'task-a': 'running' }), attempted: new Set<string>(), inFlight: false });
    expect(waiting.status).toBe('waiting');
    expect(adoptEnabled(waiting.status)).toBe(false);

    const readopting = adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: done, attempted: new Set<string>(), inFlight: false });
    expect(readopting.status).toBe('readopting');
    expect(adoptEnabled(readopting.status)).toBe(false);

    const inFlight = adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: done, attempted: new Set([fingerprint]), inFlight: true });
    expect(inFlight.status).toBe('readopting');
    expect(adoptEnabled(inFlight.status)).toBe(false);
    expect(adoptEnabled('idle')).toBe(true);
  });

  it('采用中文案区分正在读取 / 等待 running / 自动重试用尽', () => {
    const delta = [{ ref: 'task-a', text: '任务 A' }, { ref: 'task-b', text: '任务 B' }];
    expect(adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: null, attempted: new Set<string>(), inFlight: false }).note)
      .toContain('正在读取');
    expect(adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: graphOf({ 'task-a': 'running' }), attempted: new Set<string>(), inFlight: false }).note)
      .toContain('停下');
    const fingerprint = autoReadoptFingerprintOf('g1', PROPOSAL, A, delta);
    expect(adoptStateOf({ goalId: 'g1', proposal: PROPOSAL, delta, tasks: A, attempted: new Set([fingerprint]), inFlight: false }).note)
      .toContain('手动');
  });
});

describe('P0 Plan 答卡结果处理', () => {
  it('失败时不关闭卡片、错误按 cardKey 绑定（卡内可见）', () => {
    const outcome = answerOutcomeOf({ ok: false, error: new Error('写入失败') }, { closeCard: true });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') expect(outcome.message).toBe('写入失败');
    expect(outcome).not.toHaveProperty('close');

    const after = patchCardRuntime({}, 'card-1', { busy: false, error: outcome.kind === 'failed' ? outcome.message : '' });
    expect(cardRuntimeOf(after, 'card-1').error).toBe('写入失败');
    /* 另一张卡不受影响：错误不会漂移到下一张。 */
    expect(cardRuntimeOf(after, 'card-2')).toBe(EMPTY_CARD_RUNTIME);
  });

  it('已答待落实保留明确状态提示与 replay 载荷，不吞态', () => {
    const notRecorded = answerOutcomeOf({
      ok: true, value: { state: 'application_not_recorded', replay: { scope: {}, replay: {} } },
    } as unknown as AnswerWriteResult, { closeCard: true });
    expect(notRecorded.kind).toBe('pending');
    if (notRecorded.kind === 'pending') {
      expect(notRecorded.message).toContain('等待系统落实');
      expect(notRecorded.replay).toBeDefined();
    }
    expect(notRecorded).not.toHaveProperty('close');

    const awaiting = answerOutcomeOf({
      ok: true, value: { state: 'awaiting_resume', replay: { scope: {}, replay: {} } },
    } as unknown as AnswerWriteResult, { closeCard: true });
    expect(awaiting.kind).toBe('pending');
    if (awaiting.kind === 'pending') expect(awaiting.message).toContain('目标恢复');
  });

  it('最终落实后才按 closeCard 决定是否关卡', () => {
    expect(answerOutcomeOf({ ok: true, value: null }, { closeCard: true })).toEqual({ kind: 'applied', close: true });
    expect(answerOutcomeOf({ ok: true, value: null }, { closeCard: false })).toEqual({ kind: 'applied', close: false });
  });

  it('pendingApplication 并入后按 cardKey 选卡，重读不跳卡', () => {
    const before = mergeQueueRows([cardRow('card-1'), cardRow('card-2')], []);
    expect(rowOfKey(before, 'card-1')?.key).toBe('card-1');

    /* 答完 card-1 后重读：等待段只剩 card-2，待落实段出现 card-1。 */
    const after = mergeQueueRows([cardRow('card-2')], [cardRow('card-1', 'answered_pending_application')]);
    expect(rowOfKey(after, 'card-1')?.key).toBe('card-1');
    expect(rowOfKey(after, 'card-1')?.level).toBe('done');
    expect(rowOfKey(after, 'card-1')?.key).not.toBe('card-2');
  });

  it('待落实 / 在途时禁止重复盲提', () => {
    expect(answerSubmitEnabled(EMPTY_CARD_RUNTIME)).toBe(true);
    expect(answerSubmitEnabled({ ...EMPTY_CARD_RUNTIME, busy: true })).toBe(false);
    expect(answerSubmitEnabled({ ...EMPTY_CARD_RUNTIME, application: '等待系统落实。' })).toBe(false);
  });
});

describe('P0 Done 的“有问题”写回', () => {
  it('区分 sent 与 awaiting_release，其它状态视为失败', () => {
    expect(problemSendStatusOf({ sendStatus: 'sent' })).toBe('sent');
    expect(problemSendStatusOf({ sendStatus: 'awaiting_release' })).toBe('awaiting_release');
    expect(() => problemSendStatusOf({ sendStatus: 'queued' })).toThrow();
  });

  it('两种发送状态文案不同，且只有 sent + 真实接续目标才给链接', () => {
    const sent = problemReceiptOf('sent', null);
    const release = problemReceiptOf('awaiting_release', null);
    expect(sent.text).toContain('已发给秘书');
    expect(release.text).toContain('等待系统放行');
    expect(sent.text).not.toBe(release.text);
    expect(sent.to).toBeNull();
    expect(release.to).toBeNull();

    expect(problemReceiptOf('sent', 'g2').to).toBe('/plan?goal=g2');
    expect(problemReceiptOf('awaiting_release', 'g2').to).toBeNull();
  });

  it('渲染期用最新 nav 解析：绝不误链提交前的 g-old，新 nav 一到立即出现 g-new', () => {
    const before = [{ goalId: 'g-old', followsCompletedGoal: { goalId: 'g-done' } }];
    const after = [
      ...before,
      { goalId: 'g-new', followsCompletedGoal: { goalId: 'g-done' } },
    ];
    const existingGoalIds = new Set(['g-done', 'g-old']);

    /* 提交前旧 nav：g-old 已在提交前存在，不能当成本次接续目标。 */
    expect(problemContinuationGoalId({ status: 'sent', goalId: 'g-done', existingGoalIds, goals: before })).toBeNull();
    /* 提交后新 nav：新出现的 g-new 立刻可链接。 */
    expect(problemContinuationGoalId({ status: 'sent', goalId: 'g-done', existingGoalIds, goals: after })).toBe('g-new');
    /* awaiting_release 永远不链接。 */
    expect(problemContinuationGoalId({ status: 'awaiting_release', goalId: 'g-done', existingGoalIds, goals: after })).toBeNull();

    const to = problemReceiptOf('sent', 'g-new').to;
    expect(to).toBe('/plan?goal=g-new');
  });
});
