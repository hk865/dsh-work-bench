import { useState } from 'react';
import type { GoalAutonomyV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import { AUTONOMY_EFFECT, AUTONOMY_TEXT, autonomyChoicesOf } from '../../view-model/goals.js';
import { useGoalAutonomy } from '../GoalBar/actions.js';
import type { MoreGroup } from '../MoreMenu/index.js';
import { useNavData } from '../Rail/queries.js';
import type { RailPage } from '../Rail/rail-view.js';
import type { AutonomyMenuProps } from './AutonomyMenu.js';

/** The menu's props, and `pick` for another place offering the same levels (the head's … rows): true once the level
 * is set (or was already), false while it cannot be used or the write failed (the failure is `props.error`). */
export type AutonomyMenuModel = { props: AutonomyMenuProps; pick(value: GoalAutonomyV1): Promise<boolean> };

/** The levels as the head's … rows (polish 121-178 rule 4), with the menu's failure sentence. */
export function autonomyMoreGroup(model: AutonomyMenuModel): MoreGroup {
  return { label: '自治档位', error: model.props.error, rows: model.props.items.map((item) => ({
    label: item.label, checked: item.on, disabled: item.off, title: item.tip, onSelect: () => model.pick(item.value) })) };
}

/**
 * The shown Goal's autonomy menu connected to the Host (GAPA2 T1–T3b): a cancelled Goal cannot change level;
 * choosing the current level only closes the menu; a write that fails keeps the menu open with its sentence.
 * The open state and the failure belong to one Goal, so switching Goals closes them. `lock` is the page's own read
 * (Main: no adopted architecture yet): the menu is drawn but cannot be used, and says why.
 */
export function useAutonomyMenu(page: RailPage, goalId: string | null, lock: { off: boolean; tip: string } | undefined): AutonomyMenuModel | null {
  const nav = useNavData(page, goalId);
  const { busy, choose } = useGoalAutonomy(nav);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [error, setError] = useState<{ goalId: string; text: string } | null>(null);
  const goal = nav?.goals.find((row) => row.goalId === nav.selectedGoalId) ?? null;
  if (nav === null || goal === null) return null;
  const cancelled = nav.selectedDisplay?.phase === 'CANCELLED';
  const off = cancelled || lock?.off === true;
  const tip = cancelled ? '目标已取消，不能改档' : lock?.tip ?? '';
  const choices = autonomyChoicesOf(goal.autonomy);
  const close = () => { setOpenFor(null); setError(null); };
  const pick = async (value: GoalAutonomyV1): Promise<boolean> => {
    if (off || busy) return false;
    if (value === goal.autonomy) { close(); return true; }
    setError(null);
    const fail = await choose(value);
    if (fail === null) { close(); return true; }
    if (fail !== undefined) setError({ goalId: goal.goalId, text: fail });
    return false;
  };
  return {
    pick,
    props: {
      label: AUTONOMY_TEXT[goal.autonomy], desc: choices.find((choice) => choice.on)?.desc ?? '', note: AUTONOMY_EFFECT,
      items: choices.map((choice) => ({ value: choice.key, label: choice.label, desc: choice.desc, on: choice.on, off: off || busy, tip: tip || choice.desc })),
      error: error?.goalId === goal.goalId ? error.text : null, open: openFor === goal.goalId,
      onOpenChange: (open) => { if (open) setOpenFor(goal.goalId); else close(); }, onPick: (value) => { void pick(value); },
    },
  };
}
