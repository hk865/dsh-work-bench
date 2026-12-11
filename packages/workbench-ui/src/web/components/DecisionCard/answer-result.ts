/**
 * 答卡结果的纯判定（P0：失败不关卡；已答待落实保留可见提示）。
 *
 * `PlanPage.answerRow` 只根据这里的结果决定是否关闭卡片、是否展示“等待落实”
 * 文案，绝不用 `result.ok` 之外的业务状态做隐式判断。待落实结果带回 `replay`
 * 载荷，卡片内可以直接“重试落实”，而不是盲目重复答题。
 */
import type { AnswerPending, AnswerReplay } from './actions.js';

export type AnswerWriteResult = { ok: true; value: AnswerPending } | { ok: false; error: Error };

export type AnswerOutcome =
  /** 写入失败：保留当前卡片并显示错误（卡内可见）。 */
  | { kind: 'failed'; message: string }
  /** 已答，但还没最终落实（落实未记录 / 等待目标恢复）：保留可见提示，不关卡，携带重放载荷。 */
  | { kind: 'pending'; message: string; state: 'application_not_recorded' | 'awaiting_resume'; replay: AnswerReplay }
  /** 已最终落实：按调用方要求决定是否关卡。 */
  | { kind: 'applied'; close: boolean };

export function answerOutcomeOf(result: AnswerWriteResult, options: { closeCard: boolean }): AnswerOutcome {
  if (!result.ok) return { kind: 'failed', message: result.error.message };
  if (result.value !== null) {
    return {
      kind: 'pending',
      state: result.value.state,
      message: result.value.state === 'awaiting_resume'
        ? '答案已提交，等待目标恢复后落实。'
        : '答案已提交，等待系统落实。',
      replay: result.value.replay,
    };
  }
  return { kind: 'applied', close: options.closeCard };
}
