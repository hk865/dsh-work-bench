import type { StateKey } from './StateSquare.js';

export type StateDotProps = { state: StateKey; className?: string | undefined };

/** The 6px dot of a member or a work line (kit.css §3 `.dot`); `idle` is the outlined 待命 dot. */
export function StateDot({ state, className }: StateDotProps) {
  return <span className={'dot s-' + state + (className ? ' ' + className : '')} aria-hidden="true"></span>;
}
