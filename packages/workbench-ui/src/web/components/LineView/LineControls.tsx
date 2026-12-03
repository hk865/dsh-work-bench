import type { MouseEvent, ReactNode } from 'react';
import { Button } from '../Button/index.js';
import type { HoverBind } from '../HoverCard/index.js';
import type { LineViewModel, TipKind } from './line-view.js';

export type LineControlsProps = {
  controls: LineViewModel['controls'];
  /** One write of the line is in flight: the six buttons grey together and a click sends nothing (Main:3904-3926). */
  busy: boolean;
  bind(kind: TipKind): HoverBind;
  /** The controls' card (暂停 / 继续 / 取消 / 重新入队: what each really does). */
  card: ReactNode;
  /** The 取消 button is the cancel card's opener (its focus comes back here). */
  cancelRef(element: HTMLElement | null): void;
  /** Member's own buttons (重新启用, 换手) after these. */
  extra?: ReactNode;
  on: {
    pause(): void; resume(): void; requeue(): void; hold(): void; releaseHold(): void;
    askCancel(event: MouseEvent<HTMLButtonElement>): void;
  };
};

/** The controls that apply (`div.lv-acts`, Main:1122-1163). */
export function LineControls({ controls, busy, bind, card, cancelRef, extra, on }: LineControlsProps) {
  const control = { size: 'sm', busy, 'aria-disabled': 'false' } as const;
  return (
    <div className="lv-acts" role="group" aria-label="控制这条工作线">
      {controls.pause ? <Button {...control} icon="pause" onClick={on.pause} {...bind('pause')}>暂停</Button> : null}
      {controls.resume ? <Button {...control} icon="play" onClick={on.resume} {...bind('resume')}>继续</Button> : null}
      {controls.cancel ? <Button {...control} ref={cancelRef} icon="stop" onClick={on.askCancel} {...bind('cancel')}>取消</Button> : null}
      {controls.requeue ? <Button {...control} icon="requeue" onClick={on.requeue} {...bind('requeue')}>重新入队</Button> : null}
      {controls.handle ? <Button {...control} onClick={on.hold} title="先暂停这项任务，你自己看过再点继续">我来处理</Button> : null}
      {controls.resumeReview ? (
        <Button {...control} onClick={on.releaseHold} title="放开这条核对记录，按原来的任务和那次执行接着做">继续</Button>
      ) : null}
      {extra}
      {card}
    </div>
  );
}
