import type { ComponentProps, MouseEvent } from 'react';
import type { KeyId } from '../Help/keys.js';
import { Icon, type IconName, type IconSize } from '../Icon/index.js';
import { Tip, type TipSide } from '../Tip/index.js';

export type ButtonSize = 'md' | 'sm' | 'xs';
export type ButtonKind = 'plain' | 'line' | 'primary' | 'text' | 'icon';

export type ButtonLook = {
  /** md = `.btn` (28px), sm = `.btn-sm` (24px), xs = `.btn-xs` (20px, icon buttons only). */
  size?: ButtonSize | undefined;
  /** plain `.btn`; `.btn-line`; `.btn-primary`; `.btn-text` (a quiet text button, no `.btn`); `.btn-icon` (square). */
  kind?: ButtonKind | undefined;
  /** A write is in flight: `.is-off` and `aria-disabled="true"`; a click (or Enter) does nothing. */
  busy?: boolean | undefined;
  /** Extra classes the boards put on a button (`first`, `plink`, `wl-stale`, …). */
  className?: string | undefined;
};

/**
 * The class list the boards build in their scripts (`'btn btn-sm' + (busy ? ' is-off' : '')`, Main:4015-4027), as one
 * rule: also for a router link that looks like a button (`<Link className={buttonClass({ size: 'sm' })}>`).
 */
export function buttonClass({ size = 'md', kind = 'plain', busy = false, className }: ButtonLook): string {
  const base = kind === 'text' ? 'btn-text'
    : 'btn' + (kind === 'icon' ? ' btn-icon' : '') + (size === 'sm' ? ' btn-sm' : size === 'xs' ? ' btn-xs' : '')
      + (kind === 'line' ? ' btn-line' : kind === 'primary' ? ' btn-primary' : '');
  return base + (busy ? ' is-off' : '') + (className ? ' ' + className : '');
}

export type ButtonProps = Omit<ComponentProps<'button'>, 'className'> & ButtonLook & {
  /** An icon before the label; an icon-only button (`kind: 'icon'`) needs an `aria-label`. */
  icon?: IconName | undefined;
  /** Defaults to the button's own size: xs for an xs button, sm otherwise. */
  iconSize?: IconSize | undefined;
  /** The shortcut that does the same (`Help/keys.ts`): the button's hint says its keys. */
  keys?: KeyId | undefined;
  /** Where the hint opens (a strip's icons: beside them). */
  tipSide?: TipSide | undefined;
};

export function Button({ size, kind, busy, className, icon, iconSize, keys, tipSide, onClick, type = 'button', title, children, ...rest }: ButtonProps) {
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  /* An icon button's words, and a shortcut's keys, are its hint (polish 121-178 “提示条”): the shared `Tip`, which the
     keyboard focus shows too, not the browser's title. */
  const tip = kind === 'icon' || keys !== undefined ? title ?? rest['aria-label'] : undefined;
  const button = (
    <button
      {...rest}
      type={type}
      title={tip === undefined ? title : undefined}
      className={buttonClass({ size, kind, busy, className })}
      aria-disabled={busy ? 'true' : rest['aria-disabled']}
      onClick={click}
    >
      {icon ? <Icon name={icon} size={iconSize ?? (size === 'xs' ? 'xs' : 'sm')} /> : null}
      {children}
    </button>
  );
  return tip === undefined ? button : <Tip text={tip} keys={keys} side={tipSide}>{button}</Tip>;
}
