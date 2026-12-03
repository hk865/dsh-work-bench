import { Button } from '../Button/index.js';

/** One foot button: secondary ones are outlined, the primary one filled. Off: pale, `aria-disabled`, the click does nothing. */
export type DecisionAct = {
  label: string;
  onClick(): void;
  off?: boolean | undefined;
  /** Why it is off, or what it does. */
  tip?: string | undefined;
  /** The button a confirm card it opens gives the focus back to (`useConfirmFocus`'s `openerRef`). */
  ref?: ((element: HTMLElement | null) => void) | undefined;
};

export type DecisionFootProps = {
  /** 问秘书: opens the composer about this card (or, on Decide, asks under it). Left out where the board only drew it
   * greyed as 还没接通 (Main's notice rows; ruling 9). */
  ask?: { onAsk(): void; off?: boolean | undefined; tip?: string | undefined } | undefined;
  acts?: ReadonlyArray<DecisionAct> | undefined;
  primary?: DecisionAct | null | undefined;
  /** Decide's step form replaces the acts with its 返回 and confirm (Decide:454-457). */
  step?: {
    back: { label: string; onBack(): void; off?: boolean | undefined };
    confirm: { label: string; onConfirm(): void; off?: boolean | undefined };
  } | null | undefined;
  /** Decide groups its acts at the right (`.dc-acts`); five or more move the primary onto its own row. */
  grouped?: boolean | undefined;
};

/** The card's foot (`dc-foot`): 问秘书 on the left, the acts and the primary button on the right. */
export function DecisionFoot({ ask, acts = [], primary, step, grouped = false }: DecisionFootProps) {
  const secondary = acts.map((act) => (
    <Button key={act.label} size="sm" kind="line" busy={act.off} title={act.tip} onClick={act.onClick}>{act.label}</Button>
  ));
  const main = primary ? (
    <Button ref={primary.ref} size="sm" kind="primary" busy={primary.off} title={primary.tip} onClick={primary.onClick}>{primary.label}</Button>
  ) : null;
  return (
    <div className="dc-foot">
      {ask ? <Button size="sm" className="first" icon="talk" busy={ask.off} title={ask.tip} onClick={ask.onAsk}>问秘书</Button> : null}
      {step ? (
        <>
          <Button size="sm" disabled={step.back.off} onClick={step.back.onBack}>{step.back.label}</Button>
          <Button size="sm" kind="primary" busy={step.confirm.off} disabled={step.confirm.off} onClick={step.confirm.onConfirm}>{step.confirm.label}</Button>
        </>
      ) : grouped ? (
        <span className={'dc-acts' + (acts.length + (primary ? 1 : 0) >= 5 ? ' dc-acts-many' : '')}>
          {secondary}
          {main ? <span className="dc-primary-row">{main}</span> : null}
        </span>
      ) : (
        <>
          {secondary}
          {main}
        </>
      )}
    </div>
  );
}
