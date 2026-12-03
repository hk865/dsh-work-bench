/**
 * State is colour and fill, never a glyph (kit.css §3): full `satisfied running failed decide`, half
 * `verifying blocked waiting pending`, outline `claimable future idle`, hollow dashed `notyet` (decision 27: a task
 * that has not started), faded `deferred cancelled`, empty `none`; `done-1`/`done-2` only on group squares.
 */
export type StateKey = 'satisfied' | 'running' | 'failed' | 'decide' | 'verifying' | 'blocked' | 'waiting' | 'pending'
  | 'claimable' | 'future' | 'deferred' | 'cancelled' | 'none' | 'idle' | 'done-1' | 'done-2' | 'notyet';

export type StateSquareProps = {
  state: StateKey;
  /** 12px without a size class; 16/14/10/8 are `.z16` … `.z8`. */
  size?: 16 | 14 | 12 | 10 | 8 | undefined;
  className?: string | undefined;
};

export function StateSquare({ state, size = 12, className }: StateSquareProps) {
  const cls = 'sq' + (size === 12 ? '' : ' z' + String(size)) + ' s-' + state + (className ? ' ' + className : '');
  return <span className={cls} aria-hidden="true"></span>;
}
