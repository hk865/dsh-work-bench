export type SquareState =
  | 'done'
  | 'active'
  | 'ready'
  | 'pending'
  | 'blocked'
  | 'failed'
  | 'stale'
  | 'clean'
  | 'empty';

export const MAX_SQUARES_PER_COMB = 12;

export function stateToSquareClass(state: SquareState): string {
  switch (state) {
    case 'done':
      return 'sq s-done';
    case 'clean':
      return 'sq s-clean';
    case 'active':
      return 'sq s-active';
    case 'ready':
      return 'sq s-ready';
    case 'blocked':
      return 'sq s-blocked';
    case 'stale':
      return 'sq s-stale';
    case 'failed':
      return 'sq s-failed';
    case 'empty':
      return 'sq s-empty';
    case 'pending':
    default:
      return 'sq s-pending';
  }
}

export function stateToLabel(state: SquareState): string {
  switch (state) {
    case 'done':
      return '已完成';
    case 'clean':
      return '一致';
    case 'active':
      return '执行中';
    case 'ready':
      return '就绪';
    case 'blocked':
      return '阻塞';
    case 'stale':
      return '待核验';
    case 'failed':
      return '失败';
    case 'empty':
      return '未涉足';
    case 'pending':
    default:
      return '待开始';
  }
}

/**
 * Group tree children into comb rows containing at most `maxPerComb` (default 12) squares.
 */
export function chunkSquaresToCombs<T>(items: readonly T[], maxPerComb = MAX_SQUARES_PER_COMB): T[][] {
  const bound = Math.max(1, Math.min(maxPerComb, MAX_SQUARES_PER_COMB));
  if (items.length === 0) return [];
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += bound) {
    rows.push(items.slice(i, i + bound));
  }
  return rows;
}

/**
 * Compute a smooth cubic bezier SVG path between two hovered/related tree squares.
 */
export function buildBezierRelationPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const bend = Math.max(24, Math.abs(dy) * 0.45, Math.abs(dx) * 0.35);
  const c1x = from.x + (dx >= 0 ? bend : -bend);
  const c2x = to.x - (dx >= 0 ? bend : -bend);
  return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${c1x.toFixed(1)} ${from.y.toFixed(1)}, ${c2x.toFixed(1)} ${to.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
}
