import type { ReactNode } from 'react';
import type { StateKey } from './StateSquare.js';

/** The states kit.css gives a word colour (`.tx-*`); group-only fills have none, `plain` is the quiet grey. */
export type StateWordKey = Exclude<StateKey, 'done-1' | 'done-2' | 'notyet'> | 'plain';

export type StateWordProps = { tx: StateWordKey; children: ReactNode };

/** A state word in a hover card, a detail or a queue row, coloured like its square. */
export function StateWord({ tx, children }: StateWordProps) {
  return <span className={'tx-' + tx}>{children}</span>;
}
