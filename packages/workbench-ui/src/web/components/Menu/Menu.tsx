import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Button, type ButtonProps } from '../Button/index.js';

export type MenuProps = {
  /** The menu's `aria-label` (显示档位, 自治档位, 新建页签). */
  label: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** The button that opens and closes the menu: its look, text, icon and title. */
  trigger: Omit<ButtonProps, 'onClick' | 'aria-expanded' | 'aria-haspopup'>;
  /** `left` opens the menu from the trigger's left edge (`.menu.at-left`, a page rule); the kit default is right. */
  align?: 'left' | 'right' | undefined;
  /** Menu rows (`MenuItem`) and quiet `.menu-note` lines, in order. */
  children: ReactNode;
};

/**
 * A small menu under a button (kit.css §4 `.menu-wrap/.menu`): the trigger toggles it, choosing a row is the row's
 * business (it usually closes the menu), Esc closes it and gives the focus back to the trigger (the boards'
 * autonomy menu, Main:4070).
 */
export function Menu({ label, open, onOpenChange, trigger, align = 'right', children }: MenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    onOpenChange(false);
    triggerRef.current?.focus();
  };
  return (
    <div className="menu-wrap" onKeyDown={onKeyDown}>
      <Button {...trigger} ref={triggerRef} aria-haspopup="menu" aria-expanded={open} onClick={() => onOpenChange(!open)} />
      {open ? <div className={'menu' + (align === 'left' ? ' at-left' : '')} role="menu" aria-label={label}>{children}</div> : null}
    </div>
  );
}
