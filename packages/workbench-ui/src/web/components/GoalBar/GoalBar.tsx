import type { MouseEvent } from 'react';
import { Link } from 'react-router';
import { Button } from '../Button/index.js';
import { Icon, type IconName } from '../Icon/index.js';
import { Tip } from '../Tip/index.js';
import type { GoalBarState } from './goal-bar-view.js';
import './goal-bar.css';

export type GoalBarControl = {
  busy: boolean;
  title?: string | undefined;
  /** Drawn but not usable now (接受现有结果 while the Goal is paused): `aria-disabled`, the title says why. */
  off?: boolean | undefined;
  onClick(event: MouseEvent<HTMLButtonElement>): void;
  /** The control opens a confirm card: it gets the focus back when the card is dismissed (`useConfirmFocus`). */
  openerRef?: ((element: HTMLElement | null) => void) | undefined;
};

export type GoalBarProps = {
  /** goal: Main, Plan, Done (目标状态); task: Chain's bar for the line's Task (任务状态). */
  variant: 'goal' | 'task';
  state: GoalBarState;
  /** 需要你决定 n: the page's own first card (Main, Plan) or a link (Done). */
  decide?: { count: string; target: { onOpen(): void } | { to: string } } | null | undefined;
  /** `n/m 已满足`, or Chain's rework count. */
  item: string;
  /** Chain: 跳到最新 while the live row is on screen. */
  jumpLive?: boolean | undefined;
  controls: {
    /** 查看交付: the delivery page (Main, ruling 18) or `#delivery` on Done. */
    view?: { to: string; title: string } | null | undefined;
    pause?: GoalBarControl | null | undefined;
    resume?: GoalBarControl | null | undefined;
    cancel?: GoalBarControl | null | undefined;
    acceptPartial?: GoalBarControl | null | undefined;
    retryResume?: GoalBarControl | null | undefined;
    requeue?: GoalBarControl | null | undefined;
    /** Chain (K3 L7): 我来处理 and 继续 of an unknown-call review. */
    handle?: GoalBarControl | null | undefined;
    resumeReview?: GoalBarControl | null | undefined;
  };
  /** The last control's failure, on the bar itself (every page; Done used to stay silent). */
  failText?: string | null | undefined;
};

function ControlButton({ control, label, icon, className }: {
  control: GoalBarControl | null | undefined; label: string; icon?: IconName; className?: string;
}) {
  if (control === null || control === undefined) return null;
  return (
    <Button ref={control.openerRef} size="sm" busy={control.busy} icon={icon} className={className} title={control.title}
      aria-disabled={control.off === undefined ? undefined : control.off ? 'true' : 'false'} onClick={control.onClick}>
      {label}
    </Button>
  );
}

/**
 * The Goal bar above the composer (kit.css `.goalbar`, Main:778 the newest copy): state and reason (the reason's
 * hover has it in full), 需要你决定 n, progress, then the controls the page offers. A control whose write is in
 * flight is `is-off` with `aria-disabled` and ignores clicks.
 */
export function GoalBar({ variant, state, decide, item, jumpLive = false, controls, failText }: GoalBarProps) {
  /* the one 需要你决定 icon, warm, as on the rail and in the conversation (wave-2 C3) */
  const decideBody = decide ? <><Icon name="decide" size="sm" className="tx-decide" />需要你决定 {decide.count}</> : null;
  const view = controls.view;
  return (
    <div className="goalbar" role="group" aria-label={variant === 'task' ? '任务状态' : '目标状态'}>
      <span className="gb-state" title={state.why ? state.word + ' · ' + (state.whyTip ?? state.why) : undefined}>
        <span className={state.square} aria-hidden="true"></span>{state.word}
        <span className="gb-why" title={state.whyTip ?? undefined}>{state.why}</span>
      </span>
      {decide ? ('onOpen' in decide.target
        ? <button className="gb-decide" type="button" onClick={decide.target.onOpen}>{decideBody}</button>
        : <Link className="gb-decide" to={decide.target.to}>{decideBody}</Link>) : null}
      <span className="gb-item">{item}</span>
      <span className="gb-acts">
        {jumpLive ? (
          <Tip text="跳到正在进行的那一行">
            <a className="btn btn-icon btn-sm" href="#live" aria-label="跳到最新"><Icon name="arrowDown" size="sm" /></a>
          </Tip>
        ) : null}
        {view ? (view.to.startsWith('#')
          ? <a className="btn btn-sm" href={view.to} title={view.title}>查看交付</a>
          : <Link className="btn btn-sm" to={view.to} title={view.title}>查看交付</Link>) : null}
        <ControlButton control={controls.pause} label="暂停" icon="pause" />
        <ControlButton control={controls.resume} label="继续" icon="play" />
        <ControlButton control={controls.cancel} label="取消" icon="stop" />
        <ControlButton control={controls.acceptPartial} label="接受现有结果、结束目标" className="accept-partial" />
        <ControlButton control={controls.retryResume} label="重试恢复" />
        <ControlButton control={controls.requeue} label="重新入队" icon="requeue" />
        <ControlButton control={controls.handle} label="我来处理" />
        <ControlButton control={controls.resumeReview} label="继续" />
        {failText ? <span className="tx-failed" role="alert">{failText}</span> : null}
      </span>
    </div>
  );
}
