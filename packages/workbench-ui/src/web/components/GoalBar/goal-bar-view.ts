/**
 * The Goal bar's words and rules from the navigation read (Main is the newest copy, shared components §4.1): the
 * state square and word, the reason line with its full hover, the progress, which controls show, and when
 * 接受现有结果、结束目标 is offered.
 */
import { goalBarTextOf } from '../../view-model/main.js';
import { goalControlsOf, type NavData } from '../../view-model/nav.js';
import { taskProgressOf } from '../../view-model/goals.js';

export type GoalBarState = {
  square: string;
  word: string;
  /** The reason line. A stale read is said by the centre's `ConnectionNote` only (ruling 10), not here as boot.ts
   * `staleText` did. */
  why: string;
  /** Everything the reason line may cut, in full (`goalBarTextOf`'s `tip`); null when there is nothing. */
  whyTip: string | null;
};

export type GoalBarFacts = {
  state: GoalBarState;
  /** `n/m 已满足` (goals.ts `taskProgressOf`, the same count the Goals page draws). */
  item: string;
  /** 会停下的执行：… for the cancel card; empty when no Run would stop. */
  live: string;
  controls: ReturnType<typeof goalControlsOf>;
  /** 接受现有结果、结束目标: shown for an unfinished Goal with an adopted Plan; `offTip` says why it cannot be used now. */
  accept: { show: boolean; offTip: string };
  /** The shown Goal is COMPLETED (ruling 18: Main offers 查看交付). */
  completed: boolean;
};

export function goalBarFactsOf(nav: NavData, pendingSourceRequests = 0): GoalBarFacts {
  const display = nav.selectedDisplay;
  const text = goalBarTextOf(display, display?.facts ?? null, nav.tasks, nav.counts.working, pendingSourceRequests);
  const progress = taskProgressOf(nav.tasks);
  const goal = nav.goals.find((row) => row.goalId === nav.selectedGoalId) ?? null;
  const acceptShow = goal !== null && goal.hasAdoptedPlan && display !== null && !display.finished;
  return {
    state: {
      square: 'sq z10 s-' + (display?.st ?? 'pending'),
      word: display?.word ?? '状态未读',
      why: text.why,
      whyTip: text.tip === '' ? null : text.tip,
    },
    item: String(progress.done) + '/' + String(progress.total) + ' 已满足',
    live: text.live,
    controls: goalControlsOf(display),
    accept: {
      show: acceptShow,
      offTip: !acceptShow ? '' : display.phase === 'PAUSED' ? '目标已暂停，先继续'
        : display.facts.liveRuns.length > 0 ? '有执行在跑，等它停下' : '',
    },
    completed: display?.phase === 'COMPLETED',
  };
}
