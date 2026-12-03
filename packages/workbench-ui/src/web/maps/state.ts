/**
 * The map's state codes: their worst-first order, which ones are "moving or
 * need you", and the square class each one draws (kit.css §12 and §18).
 */

/** Worst first. `empty` (a group with nothing to count, E3-2 ruling 4) sorts last. */
export const STATE_RANK: readonly string[] = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting',
  'claimable', 'pending', 'future', 'deferred', 'cancelled', 'satisfied', 'none', 'empty'];

const ACTIVE: ReadonlySet<string> = new Set(['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting', 'claimable']);

export function isActiveState(st: string): boolean {
  return ACTIVE.has(st);
}

export function stateRank(st: string): number {
  return STATE_RANK.indexOf(st);
}

/** The worse of two states; on a tie the first. */
export function worstState(a: string, b: string): string {
  return stateRank(a) <= stateRank(b) ? a : b;
}

/**
 * A single node's square: a task that has not started is hollow (`s-notyet`,
 * decision 27, kit.css §18.1); a group with nothing in it takes the neutral
 * `s-none`, never `s-undefined` (lead 11-12 item 3).
 */
export function sqClassOf(st: string): string {
  return 's-' + (st === 'pending' ? 'notyet' : st === 'empty' ? 'none' : st);
}
