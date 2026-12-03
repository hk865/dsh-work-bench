import { Button } from '../Button/index.js';
import { CardDetail, type CardDetailProps } from './CardDetail.js';

export type DecisionFactsProps = Omit<CardDetailProps, 'goal'> & {
  open: boolean;
  onToggle(): void;
  /** The card's Goal's whole text, closing the 详情 (the pages without one leave it out). */
  goal?: string | undefined;
};

/** The card's own 详情, opened in place: a quiet toggle and the 详情 in its sections (with the panes away on 需要你决定
 * and the main conversation, and on the cards of Plan and Done, polish 121-178 第 4 包). */
export function DecisionFacts({ open, onToggle, goal = '', ...detail }: DecisionFactsProps) {
  return (
    <>
      <Button kind="text" className="dc-more" aria-expanded={open} onClick={onToggle}>{open ? '收起详情' : '详情'}</Button>
      {open ? <CardDetail {...detail} goal={goal} /> : null}
    </>
  );
}
