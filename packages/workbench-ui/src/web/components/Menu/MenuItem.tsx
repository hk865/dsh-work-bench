import type { ReactNode } from 'react';

export type MenuItemProps = {
  /** Set for a choice among several (a density level, an autonomy level): `menuitemradio`, `aria-checked`, `.is-on`. */
  checked?: boolean | undefined;
  /** With `checked`: a switch of its own (图例, 语义联系), not a choice among several: `menuitemcheckbox`. */
  toggle?: boolean | undefined;
  /** The row cannot be chosen now (a write is in flight): `aria-disabled`, a click does nothing. */
  disabled?: boolean | undefined;
  title?: string | undefined;
  /** Extra classes: `two` (a two-line row), `is-on` (a tab that is already open). */
  className?: string | undefined;
  onSelect(): void;
  children: ReactNode;
};

/** One row of a `Menu` (kit.css §4 `.menu-item`). */
export function MenuItem({ checked, toggle = false, disabled = false, title, className, onSelect, children }: MenuItemProps) {
  const on = checked !== undefined;
  return (
    <button
      className={'menu-item' + (className ? ' ' + className : '') + (checked ? ' is-on' : '')}
      type="button"
      role={!on ? 'menuitem' : toggle ? 'menuitemcheckbox' : 'menuitemradio'}
      aria-checked={on ? checked : undefined}
      aria-disabled={disabled ? 'true' : undefined}
      title={title}
      onClick={() => { if (!disabled) onSelect(); }}
    >
      {children}
    </button>
  );
}
