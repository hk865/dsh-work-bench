import type { MapNode, MapSource } from './tree.js';
import type { SquareMode } from './rows.js';

/**
 * A task group whose children are drawn: the share of 已满足 (kit.css §18.1).
 * A group whose leaves are all outside the acceptance reads 未来意图, or
 * 已取消 when every one of them was cancelled.
 */
export function doneShare(n: MapNode<MapSource>): string {
  if (n.leaves === 0) return 's-pending';
  const share = n.sat / n.leaves;
  if (share >= 1) return 's-satisfied';
  if (share >= 0.5) return 's-done-2';
  if (share > 0) return 's-done-1';
  if (n.idle === n.leaves) return n.cnt.cancelled === n.leaves ? 's-cancelled' : 's-future';
  return 's-pending';
}

/** A task map's group square: the goal's own state at the root, a folded group its most urgent child, else the share. */
export function taskSquare(n: MapNode<MapSource>, mode: SquareMode, goalState: string): string {
  if (mode === 'root' && n.kind === 'goal') return 's-' + goalState;
  if (mode === 'collapsed' && n.worstAct !== null) return 's-' + n.worstAct;
  return doneShare(n);
}

/** An architecture map's group square: a folded group its worst file, an open one touched or not. */
export function archSquare(n: MapNode<MapSource>, mode: SquareMode): string {
  if (mode === 'collapsed') return 's-' + n.worstAll;
  return n.touched > 0 ? 's-pending' : 's-none';
}
