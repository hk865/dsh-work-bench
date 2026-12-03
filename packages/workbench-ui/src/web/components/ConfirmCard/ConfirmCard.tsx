import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '../Button/index.js';
import type { ConfirmFocus } from './useConfirmFocus.js';

export type ConfirmCardProps = {
  /** The card's `aria-label` (确认取消这次执行, 确认取消目标, …). */
  label: string;
  /** `.dc-title`: the question (取消这次执行？). */
  title?: string | undefined;
  /** `.dc-line` each: what will happen. */
  lines?: ReadonlyArray<ReactNode> | undefined;
  /** Between the lines and the buttons: a reason box, tick boxes, an error line. */
  children?: ReactNode;
  /** The first button (不取消); it takes the focus when the card opens. */
  keep: { label: string; busy?: boolean | undefined; disabled?: boolean | undefined };
  /** The button that does it (取消执行); primary unless said otherwise. */
  go: { label: string; primary?: boolean | undefined; busy?: boolean | undefined; disabled?: boolean | undefined; title?: string | undefined };
  onKeep(): void;
  onGo(): void;
  /** From `useConfirmFocus`: 不取消 and Esc give the focus back to the control that opened the card. */
  focus?: ConfirmFocus | undefined;
  /** Extra classes on `.decision` (`member-confirm`). */
  className?: string | undefined;
  /** `false`: Esc does nothing (Member's partial-archive card is left only by its own 不归档了, Member:2407; a card
   * whose write is in flight). */
  escape?: boolean | undefined;
};

/**
 * The in-place confirm card (kit.css `.decision`, `role="alertdialog"`): it is drawn only while open, its 不取消
 * takes the focus, Esc anywhere in it is 不取消 and sends nothing. Enter on a focused button is the browser's click.
 */
export function ConfirmCard({ label, title, lines = [], children, keep, go, onKeep, onGo, focus, className, escape = true }: ConfirmCardProps) {
  const keepButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    keepButton.current?.focus();
  }, []);
  const dismiss = () => {
    focus?.kept();
    onKeep();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !escape) return;
    event.preventDefault();
    dismiss();
  };
  return (
    <div className={'decision' + (className ? ' ' + className : '')} role="alertdialog" aria-label={label} onKeyDown={onKeyDown}>
      {title ? <p className="dc-title">{title}</p> : null}
      {lines.map((line, index) => <p className="dc-line" key={index}>{line}</p>)}
      {children}
      <div className="dc-foot">
        <Button ref={keepButton} size="sm" className="first" busy={keep.busy} disabled={keep.disabled} onClick={dismiss}>{keep.label}</Button>
        <Button size="sm" kind={go.primary === false ? 'plain' : 'primary'} busy={go.busy} disabled={go.disabled} title={go.title} onClick={onGo}>{go.label}</Button>
      </div>
    </div>
  );
}
