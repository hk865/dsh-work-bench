/**
 * The page's own state for the Goal on screen (spec §5 “本地状态”). It starts over when another Goal is shown
 * (Main:4191-4195: the card slot, the ideas being revised, the waiting bubbles, the control receipt and the footnote
 * go; `mainPages` goes back to 1) and it survives opening a line and coming back, because the page holds it, not the
 * conversation. What also survives a Goal switch (the composer's draft and quotes) belongs beside it in the page.
 */
import { useCallback, useState } from 'react';

/** Your words shown at once after a send, until a reread brings back the same request root (Main:2138-2146). */
export type PendingBubble = { root: string; input: string; answer: string | null };

/** One quiet line the page itself adds after the conversation (the last goal control's receipt, Main:4386-4393). */
export type LocalSysLine = { text: string; tick: boolean };

export type GoalLocal = {
  goalId: string | null;
  /** How many `main/read` pages are shown: 1, plus one per 还有更早的对话. */
  pages: number;
  /** The round whose ideas 在对话里修改 is revising (its `queryJobId`), or null. */
  editingRound: string | null;
  /** The composer's footnote failure (a send, 采用方案 X). */
  note: string;
  /** A send is in flight: 在对话里修改 waits for it. */
  sending: boolean;
  pending: (PendingBubble & { at: number })[];
  control: (LocalSysLine & { at: number })[];
  /** The card the card slot shows (a folded card's 打开, an inbox row, 需要你决定 n, `?review=1`), or null: shut. */
  card: string | null;
  /** Each round's Run block as the person opened or shut it; absent follows the density's default. */
  runOpen: Readonly<Record<string, boolean>>;
  /** Each folded notice or answered card, open or shut. */
  foldOpen: Readonly<Record<string, boolean>>;
  /** The chosen idea's letter on the ideas card; null is the first. */
  pick: string | null;
  /** 问秘书 on a card: the composer is about that card (its key, its title, its square) until it is sent or cleared.
   * A map node's 在对话里问 has no card (`cardKey` null): it is a plain message to the secretary. */
  ask: { cardKey: string | null; label: string; square: string } | null;
  /** The card's 详情 is open. */
  facts: boolean;
  /** One of the Goal bar's three cards is open: the card slot and the composer step aside (Main:4882). */
  goalCard: boolean;
};

export type GoalLocalPatch = Partial<Omit<GoalLocal, 'goalId'>> | ((was: GoalLocal) => Partial<Omit<GoalLocal, 'goalId'>>);

const fresh = (goalId: string | null): GoalLocal => ({
  goalId, pages: 1, editingRound: null, note: '', sending: false, pending: [], control: [], card: null,
  runOpen: {}, foldOpen: {}, pick: null, ask: null, facts: false, goalCard: false,
});

export function useGoalLocal(goalId: string | null): [GoalLocal, (patch: GoalLocalPatch) => void] {
  const [local, setLocal] = useState(() => fresh(goalId));
  /* A different Goal on screen: start over in this render (React's “adjust state when a prop changes”). */
  if (local.goalId !== goalId) setLocal(fresh(goalId));
  const patch = useCallback((change: GoalLocalPatch) => setLocal((was) => ({
    ...was, ...(typeof change === 'function' ? change(was) : change),
  })), []);
  return [local.goalId === goalId ? local : fresh(goalId), patch];
}
