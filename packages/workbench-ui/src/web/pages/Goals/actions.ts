/**
 * The Goals page's writes (Goals spec §4): GW1 上移 / 下移 (`goals/reorder`, the whole new order pinned with every
 * Goal's revision; boot.ts `reorderGoal`), GW2 the conflict card's 确定 (the decision card's `useAnswerCard`: the
 * card's own source and pins, the Goals in list order for 调整顺序), GW3 问秘书's 发送 (the shared `useSubmitRequest`, `components/Composer/submit.ts`:
 * `requests/submit` for the current Goal, then the one `requests/read` for the answer). The file page's save and the
 * command rows are the shared AuxPanel's. Failure words come from `api/error-text.ts`.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { committedValue, type HostClient } from '../../api/client.js';
import { writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { useAnswerCard } from '../../components/DecisionCard/index.js';
import type { GoalsGoal } from '../../view-model/goals.js';
import { useSubmitRequest } from '../../components/Composer/index.js';

type Reorder = { scope: CoreScope; order: readonly GoalsGoal[] };

/** GW1 (boot:1426-1451): the full order with every Goal's pin; the caller sends nothing for an arrow at the end. */
async function reorder(client: HostClient, { scope, order }: Reorder): Promise<void> {
  try {
    committedValue(await client.write('goals/reorder', scope, {
      input: { workspace: scope, goalOrder: order.map((goal) => goal.ref) },
      meta: { requestId: globalThis.crypto.randomUUID(), expected: order.map((goal) => ({ ref: goal.ref, revision: goal.revision })) },
    }), 'goals/reorder');
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
}

/** The goal list moved one step: `null` when the Goal is already first or last (no request at all). */
export function movedOrder(goals: readonly GoalsGoal[], goalId: string, direction: 'up' | 'down'): GoalsGoal[] | null {
  const from = goals.findIndex((goal) => goal.id === goalId);
  const to = from + (direction === 'up' ? -1 : 1);
  if (from < 0 || to < 0 || to >= goals.length) return null;
  const next = goals.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

export function useGoalsWrites() {
  return { reorder: useCheckedWrite(reorder), answer: useAnswerCard(), ask: useSubmitRequest() };
}
