/**
 * Plan 页答卡选择的纯逻辑（P0：按 `cardKey` 绑定而不是易漂移的数组下标）。
 *
 * 队列行把「要决定」段（`decideRows`）与共享 `useDecisionQueue` 的
 * `pendingApplication` 段合并，按 `cardKey` 去重；`pending` 段覆盖同键的
 * 旧行，因此卡答完后从等待段移到待落实段时，选中的 `cardKey` 仍解析到同一张卡，
 * 不会跳到下一张。
 *
 * 失败错误、在途态与待落实态都按 `cardKey` 存在 `CardRuntime` 里，直接画在卡内；
 * `answerSubmitEnabled` 让待落实态禁止重复盲提。
 */
import type { AnswerReplay } from '../../components/DecisionCard/index.js';
import type { DecideRow } from '../../view-model/decide.js';

export type CardRuntime = {
  /** 这张卡最近一次写失败的句子（卡内可见）。 */
  error: string | null;
  /** 这张卡是否有写在途。 */
  busy: boolean;
  /** 已答待落实的提示；null 表示没有待落实状态。 */
  application: string | null;
  /** 重放落实的载荷；页面刷新后可能为空，此时只显示明确提示。 */
  replay: AnswerReplay | null;
};

export const EMPTY_CARD_RUNTIME: CardRuntime = { error: null, busy: false, application: null, replay: null };

export function cardRuntimeOf(cards: Readonly<Record<string, CardRuntime>>, key: string): CardRuntime {
  return cards[key] ?? EMPTY_CARD_RUNTIME;
}

export function patchCardRuntime(
  cards: Readonly<Record<string, CardRuntime>>, key: string, patch: Partial<CardRuntime>,
): Record<string, CardRuntime> {
  return { ...cards, [key]: { ...cardRuntimeOf(cards, key), ...patch } };
}

/**
 * 合并「要决定」与「已答复、待落实」两段，按 `cardKey` 去重。
 * 同键时 `pending` 行覆盖旧行（已答后的状态更可信），但保留原插入位置（不会跳卡）。
 */
export function mergeQueueRows(decideRows: readonly DecideRow[], pendingRows: readonly DecideRow[]): DecideRow[] {
  const byKey = new Map<string, DecideRow>();
  for (const row of decideRows) byKey.set(row.key, row);
  for (const row of pendingRows) byKey.set(row.key, row);
  return [...byKey.values()];
}

/** 按稳定的 `cardKey` 找当前卡；找不到返回 null（卡片已被完全处理掉）。 */
export function rowOfKey(rows: readonly DecideRow[], key: string | null): DecideRow | null {
  return key === null ? null : rows.find((row) => row.key === key) ?? null;
}

/** 答卡主按钮是否可点：在途或待落实时禁止重复盲提。 */
export function answerSubmitEnabled(runtime: CardRuntime): boolean {
  return !runtime.busy && runtime.application === null;
}
