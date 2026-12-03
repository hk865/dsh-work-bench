import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useRailShell } from '../AppShell/index.js';
import type { HoverBind } from '../HoverCard/index.js';
import type { TipAnchorProps } from '../Tip/index.js';
import type { RailTarget } from './rail-view.js';

/**
 * A rail row as a button (the page does it) or a router link (another page does it), with the same content. A button
 * shows something in this page's centre, so it also brings a folded centre back (layout 121-176).
 */
export function RailRowControl({ target, className, title, label, current, hover, children, ...tip }: TipAnchorProps & {
  target: RailTarget;
  className: string;
  title?: string | null | undefined;
  /** `aria-label`, for a control whose content is an icon and a number (the icon strip, which puts it in a `Tip`). */
  label?: string | undefined;
  /** `aria-current`: `true` on the list rails, `page` on Chain's and Member's. */
  current?: 'true' | 'page' | undefined;
  hover?: HoverBind | undefined;
  children: ReactNode;
}) {
  const shell = useRailShell();
  const shared = { className, title: title ?? undefined, 'aria-label': label, 'aria-current': current, ...hover, ...tip };
  if (target.kind === 'link') return <Link {...shared} to={target.to}>{children}</Link>;
  const click = () => {
    shell?.wake();
    target.onClick();
  };
  return <button {...shared} type="button" onClick={click}>{children}</button>;
}
