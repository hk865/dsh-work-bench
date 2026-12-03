import { ICONS, type IconName } from './icons.js';

export type IconSize = 'md' | 'sm' | 'xs';

export type IconProps = {
  name: IconName;
  /** md = 16px (`.ico`), sm = 14px, xs = 12px (kit.css §2). */
  size?: IconSize | undefined;
  /** Extra classes the boards put on an icon: `chev`, `is-open`, `ck`, `t3`. */
  className?: string | undefined;
};

/** One inline stroke icon; always decorative (`aria-hidden`), the control around it carries the name. */
export function Icon({ name, size = 'md', className }: IconProps) {
  const cls = 'ico' + (size === 'md' ? '' : ' ' + size) + (className ? ' ' + className : '');
  return <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">{ICONS[name]}</svg>;
}
