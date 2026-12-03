import type { KeyboardEvent } from 'react';
import { Icon } from '../Icon/index.js';

export type SearchFieldProps = {
  /** The placeholder; also the field's name for a screen reader (`.sr-only`, as on the boards). */
  placeholder: string;
  value: string;
  /** A quiet line beside the words (`.note`): no match, how many, …; cut short, whole in the hover (polish rule 1). */
  note?: string | null | undefined;
  onChange(value: string): void;
  /** Runs first (Enter picks the first hit on a map); call `preventDefault` to skip the Esc rule below. */
  onKeyDown?: ((event: KeyboardEvent<HTMLInputElement>) => void) | undefined;
  /** Extra classes on the `.search` label (`ov-search`: the architecture page sizes its field). */
  className?: string | undefined;
};

/**
 * The search field without a box (kit.css §4 `.search`). Esc (lead ruling 12, the maps' search): the first press
 * clears the words, which also folds the results away; a press on an empty field leaves it.
 */
export function SearchField({ placeholder, value, note, onChange, onKeyDown, className }: SearchFieldProps) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== 'Escape') return;
    event.preventDefault();
    if (value !== '') onChange('');
    else event.currentTarget.blur();
  };
  return (
    <label className={'search' + (className ? ' ' + className : '')}>
      <Icon name="search" size="sm" />
      <span className="sr-only">{placeholder}</span>
      <input type="search" placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} onKeyDown={keyDown} />
      {note ? <span className="note" title={note}>{note}</span> : null}
    </label>
  );
}
