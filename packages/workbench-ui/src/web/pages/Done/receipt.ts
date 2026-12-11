/**
 * Done 页“有问题”写回的纯逻辑（P0：区分 `sent` 与 `awaiting_release`）。
 *
 * `messages/send` 的 `sendStatus` 必须原样返回给页面：`awaiting_release` 表示问题
 * 已记录但还没放行，不能伪装成“已发给秘书”。接续目标/回执的链接只在读模型里
 * 真正出现接续目标时才给出，避免用户误以为新目标已建而空转。
 */
import { asRecord } from '../../view-model/values.js';
import { hrefOf } from '../../hrefs.js';

export type ProblemSendStatus = 'sent' | 'awaiting_release';

/** `messages/send` 回答里的真实发送状态；其它值视为失败。 */
export function problemSendStatusOf(reply: unknown): ProblemSendStatus {
  const status = asRecord(reply).sendStatus;
  if (status !== 'sent' && status !== 'awaiting_release') throw new Error('messages/send 没有真正发出');
  return status;
}

export type ProblemReceipt = { text: string; to: string | null; tip: string };

/** 两种发送状态各自的可见回执；只有 `sent` 且读模型已有接续目标时才给链接。 */
export function problemReceiptOf(status: ProblemSendStatus, successorGoalId: string | null): ProblemReceipt {
  const text = status === 'awaiting_release'
    ? '已记录问题，等待系统放行后由秘书处理。'
    : '已发给秘书，秘书会在工作线里回复。';
  const to = status === 'sent' && successorGoalId !== null ? hrefOf('plan', { goal: successorGoalId }) : null;
  return { text, to, tip: '打开接续的目标' };
}

export type GoalContinuationRow = {
  goalId: string;
  followsCompletedGoal: { goalId: string } | null;
};

export type ProblemContinuationInput = {
  status: ProblemSendStatus;
  /** 提交“有问题”时的那个已完成目标。 */
  goalId: string | null;
  /** 提交之前就已经存在的目标 id 集合（用于排除旧目标）。 */
  existingGoalIds: ReadonlySet<string>;
  /** 最新读模型里的目标行（渲染时传入，所以新目标一到就能补链）。 */
  goals: readonly GoalContinuationRow[];
  /** 读模型明确关联的 `problemReceipt` 目标（可选）。 */
  associatedGoalId?: string | null;
};

/**
 * “有问题”回执的接续目标：只在渲染时从**最新**读模型解析，且只认本次提交之后新增的目标。
 *
 * - `awaiting_release` 还没真正放行，永远不给链接；
 * - 读模型明确关联的目标只有在提交前不存在时才算本次新增；
 * - 否则找 `followsCompletedGoal.goalId === 提交目标` 且提交前不存在的目标。
 *
 * 提交前的旧目标（如 `g-old`）在 `existingGoalIds` 里，绝不会被误当成本次接续目标。
 */
export function problemContinuationGoalId(input: ProblemContinuationInput): string | null {
  const { status, goalId, existingGoalIds, goals, associatedGoalId = null } = input;
  if (status !== 'sent' || goalId === null) return null;
  if (associatedGoalId !== null && associatedGoalId !== '' && !existingGoalIds.has(associatedGoalId)) {
    return associatedGoalId;
  }
  const next = goals.find((goal) => goal.goalId !== goalId
    && !existingGoalIds.has(goal.goalId)
    && goal.followsCompletedGoal?.goalId === goalId);
  return next?.goalId ?? null;
}

