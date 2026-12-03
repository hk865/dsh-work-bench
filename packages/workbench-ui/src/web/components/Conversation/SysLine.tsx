import type { ReactNode } from 'react';
import { Icon, type IconName } from '../Icon/index.js';

export type SysLineProps = {
  /** The small icon before the words (`ico sm`): a tick, 重新入队, 暂停, 继续, 停止, the line banner's clock. */
  icon?: IconName | undefined;
  /** A mark row's square instead of an icon: the class the view-model gives (`sq z8 s-decide`). */
  square?: string | undefined;
  /** The words. A string sits in its own `<span>`; an element (a mark's 需要你决定 link) is drawn as it is. */
  text: ReactNode;
  /** What follows the words: the read failure's 重试. */
  after?: ReactNode;
  /** The `.t` cell at the right end. Left out, the row has none (the read failure, the line banner). */
  time?: string | undefined;
  /** `lv-note`: the line view's banner (kit.css §19). */
  className?: 'lv-note' | undefined;
  /** The whole row is the target: 还有更早的对话，点这里展开 (Main:317). */
  onClick?: (() => void) | undefined;
};

/** One quiet system line (kit.css `.sys-line`): an automatic action, a receipt, a read failure, a line's mark. */
export function SysLine({ icon, square, text, after, time, className, onClick }: SysLineProps) {
  return (
    <div className={'sys-line' + (className ? ' ' + className : '')} onClick={onClick}>
      {icon ? <Icon name={icon} size="sm" /> : null}
      {square ? <span className={square} aria-hidden="true"></span> : null}
      {typeof text === 'string' ? <span>{text}</span> : text}
      {after}
      {time === undefined ? null : <span className="t">{time}</span>}
    </div>
  );
}
