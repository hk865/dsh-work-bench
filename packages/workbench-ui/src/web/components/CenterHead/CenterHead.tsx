import type { ReactNode } from 'react';
import { MoreMenu, type MoreGroup } from '../MoreMenu/index.js';
import './center-head.css';

export type CenterHeadProps = {
  /** Cut with … when the head is short of room; the whole of it is the hover text. */
  title: string;
  /** What is drawn for `title` when it is a Goal's name (`InlineText`: its inline code and bold); `title` stays the
   * hover text. */
  titleNode?: ReactNode;
  /** What gives way first when the head is short of room (polish 121-178 rule 1: one thing does): the title, a Goal's
   * name (default), or the quiet words, after a title that names the page or the line (需要你决定, a line's name). */
  gives?: 'title' | 'subs' | undefined;
  /** The quiet words after the title (秘书（主对话）, the line's name, the Goal and stage…). */
  subs?: ReadonlyArray<{ text: string; title?: string | undefined }> | undefined;
  /** The page's secondary controls in order (an autonomy menu, `<span className="sp" />`, tabs, density, 清除筛选), in
   * the head while the centre is wide. */
  secondary?: ReactNode;
  /** The same controls as … rows: a narrow centre shows … in their place (polish 121-178 rule 4). */
  more?: readonly MoreGroup[] | undefined;
  /** The controls that always stay in the head (返回工作台, the right panel's button). */
  children?: ReactNode;
};

/**
 * The centre column's head (kit.css `.head`): title, quiet words, then the page's controls. Only the title and the
 * quiet words give way (polish 121-178 rule 1); a narrow centre folds the secondary controls into … (center-head.css).
 */
export function CenterHead({ title, titleNode, gives = 'title', subs = [], secondary, more, children }: CenterHeadProps) {
  return (
    <header className={'head ch' + (gives === 'subs' ? ' gives-subs' : '')}>
      <span className="head-title" title={title}>{titleNode ?? title}</span>
      {subs.map((sub, index) => <span className="head-sub" key={index} title={sub.title}>{sub.text}</span>)}
      {secondary === undefined ? null : <div className="head-2nd">{secondary}</div>}
      {more === undefined || more.length === 0 ? null : <MoreMenu className="head-more" groups={more} />}
      {children}
    </header>
  );
}
