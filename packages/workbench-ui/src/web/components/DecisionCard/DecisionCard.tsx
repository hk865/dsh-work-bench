import type { ReactNode } from 'react';
import { Button } from '../Button/index.js';
import { AnswerBox, type AnswerBoxProps } from './AnswerBox.js';
import { DecisionCardHead, type DecisionCardHeadProps } from './DecisionCardHead.js';
import { DecisionFacts, type DecisionFactsProps } from './DecisionFacts.js';
import { DecisionFoot, type DecisionFootProps } from './DecisionFoot.js';
import { DecisionOptions, type DecisionOptionsProps } from './DecisionOptions.js';
import { NodeReviewBody, type NodeReviewBodyProps } from './NodeReviewBody.js';

export type DecisionCardProps = {
  /**
   * `dock`: the card above a page's composer (Main, Plan, Done); `page`: the Decide page's centre card. They differ in
   * two places, each the way its board draws it: on the page the options come before the answer box (Decide:330-367;
   * Main has the box first, Main:937-957), and the foot groups its acts (`.dc-acts`).
   */
  placement: 'dock' | 'page';
  head: DecisionCardHeadProps;
  /** 121-45: the node review body takes the place of everything under the head (Main:887-930). */
  nodeReview?: NodeReviewBodyProps | null | undefined;
  title?: ReactNode;
  line?: string | undefined;
  /** Done's line keeps its own class (`dc-line dv-choices`). */
  lineClass?: string | undefined;
  options?: DecisionOptionsProps | null | undefined;
  answer?: AnswerBoxProps | null | undefined;
  /** Main: the answer's failure, right under the box. */
  replyFailed?: string | null | undefined;
  facts?: DecisionFactsProps | null | undefined;
  /** The pane's 详情 tab was closed: a quiet 详情 in the facts' place opens it again (wave-2 W5). */
  reopenDetail?: (() => void) | null | undefined;
  /** Drawn after the facts: Decide's step form (in place of the answer box and facts), Done's picks. */
  children?: ReactNode;
  /** Decide: the sentence of an answer whose application is not recorded yet. */
  application?: string | null | undefined;
  /** A write's failure (Decide's steps and answers). */
  failed?: string | null | undefined;
  foot?: DecisionFootProps | undefined;
};

/**
 * The decision card (kit.css `.decision`, shared components §14): one head, then the body this card's kind has, then
 * its foot. The page computes what each block shows; the card draws the blocks it is given, in its board's order. In a
 * dock with a limit only the body scrolls (`.dc-body`), the head and the foot stay (polish 121-178 rule 3).
 */
export function DecisionCard(props: DecisionCardProps) {
  const { placement, head, nodeReview, options, answer, facts } = props;
  const page = placement === 'page';
  const optionBlock = options ? <DecisionOptions {...options} /> : null;
  const answerBlock = answer ? <AnswerBox {...answer} /> : null;
  /* the card can take the focus (not a Tab stop): 需要你决定 puts it there when a card opens from the keyboard, 3a-9 */
  return (
    <section className="decision" aria-label={head.level} tabIndex={-1}>
      <DecisionCardHead {...head} />
      {nodeReview ? <NodeReviewBody {...nodeReview} /> : (
        <>
          <div className="dc-body">
            <p className="dc-title">{props.title}</p>
            <p className={props.lineClass ?? 'dc-line'}>{props.line}</p>
            {page ? optionBlock : answerBlock}
            {props.replyFailed ? <p className="dc-line"><span className="tx-failed">{props.replyFailed}</span></p> : null}
            {page ? answerBlock : optionBlock}
            {facts ? <DecisionFacts {...facts} /> : null}
            {props.reopenDetail ? <Button kind="text" className="dc-more" onClick={props.reopenDetail}>详情</Button> : null}
            {props.children}
            {props.application ? <p className="dc-line">{props.application}</p> : null}
            {props.failed ? <p className="dc-line"><span className="tx-failed">{props.failed}</span></p> : null}
          </div>
          {props.foot ? <DecisionFoot {...props.foot} grouped={page} /> : null}
        </>
      )}
    </section>
  );
}
