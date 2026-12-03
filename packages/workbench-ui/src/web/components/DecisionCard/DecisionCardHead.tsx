import { Link } from 'react-router';
import { Button } from '../Button/index.js';
import { StateSquare, type StateKey } from '../StateSquare/index.js';

export type DecisionCardHeadProps = {
  /** 要决定 `decide`, 请知悉 `waiting`. */
  square: StateKey;
  /** 要决定 / 请知悉 / 已处理 / 待落实; it also names the card (`aria-label`). */
  level: string;
  /** Where the card points (目标 2 / 任务名): a quiet button that shows it on the map. */
  path: string;
  /** Off: the card has nothing on the map (这一条在图上没有对应的任务), the click does nothing. */
  locate: { tip?: string | undefined; off?: boolean | undefined; onLocate(): void };
  /** 2 / 5 among the cards of its level; '' when it is the only one. */
  pos: string;
  /** Main's card slot only: 全部 opens the 需要你决定 page. */
  allTo?: string | undefined;
  hasNext: boolean;
  onNext(): void;
  /** 稍后处理: the card leaves the slot and waits. */
  onClose(): void;
  /** A write of this card is in flight: 下一条 and 稍后处理 wait for it (Main). */
  busy?: boolean | undefined;
};

/** The card's head line (`dc-head`, the same on Main:872-885, Plan, Decide and Done). */
export function DecisionCardHead({ square, level, path, locate, pos, allTo, hasNext, onNext, onClose, busy }: DecisionCardHeadProps) {
  return (
    <div className="dc-head">
      <StateSquare state={square} size={8} />
      <span className="lvl">{level}</span>
      <Button kind="text" className="ellipsis" busy={locate.off} title={locate.tip ? path + ' · ' + locate.tip : path} onClick={locate.onLocate}>{path}</Button>
      <span className="pos">{pos}</span>
      {allTo ? <Link className="btn-text" to={allTo} title="“需要你决定”页：全部目标的待处理和已处理">全部</Link> : null}
      {hasNext ? <Button size="sm" kind="icon" icon="chevRight" aria-label="下一条" title="下一条" busy={busy} onClick={onNext} /> : null}
      {/* the card waits, it is not closed: × means close or remove only (polish 121-178 第 5 包) */}
      <Button size="sm" kind="icon" icon="wait" aria-label="稍后处理" busy={busy} onClick={onClose} />
    </div>
  );
}
