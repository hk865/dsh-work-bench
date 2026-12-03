import { useEffect, useState, type MouseEvent } from 'react';
import type { GoalControlReportLine } from '../../view-model/main.js';
import { useConfirmFocus } from '../ConfirmCard/index.js';
import { hrefOf } from '../../hrefs.js';
import { useNavData } from '../Rail/queries.js';
import { useAcceptPartial, useGoalControls, useRequeueCopy } from './actions.js';
import { GoalBar, type GoalBarProps } from './GoalBar.js';
import { AcceptPartialConfirm, GoalCancelConfirm, RequeueCopyConfirm } from './GoalConfirms.js';
import { goalBarFactsOf } from './goal-bar-view.js';

type Words = { pause: string; resume: string; cancel: string; cancelCard: string };

/** Main's words (Plan has the same); Done's controls act on the follow-up Tasks (补做任务). */
const WORDS: Record<'main' | 'plan' | 'done', Words> = {
  main: {
    pause: '在下一个安全点停下；已完成的步骤保留，之后由你继续', resume: '从停下的地方接续', cancel: '取消目标：进行中的执行会停下，记录保留',
    cancelCard: '取消目标：进行中的执行会停下，已完成的步骤和记录保留，之后可以重新入队。',
  },
  plan: {
    pause: '在下一个安全点停下；已完成的步骤保留，之后由你继续', resume: '从停下的地方接续', cancel: '取消目标：进行中的执行会停下，记录保留',
    cancelCard: '取消目标：进行中的执行会停下，已完成的步骤和记录保留，之后可以重新入队。',
  },
  done: {
    pause: '补做任务先不领取；已完成的步骤保留，之后由你继续', resume: '补做任务重新可以领取', cancel: '取消目标：补做任务停下，记录保留',
    cancelCard: '取消目标：补做任务停下，已接受的验收、已完成的步骤和记录都保留，之后可以重新入队。',
  },
};

export type GoalBarContainerProps = {
  page: 'main' | 'plan' | 'done';
  /** The Goal the page shows (`null`: the first unfinished one, as the navigation read chooses). */
  goalId: string | null;
  /** 需要你决定 n on the bar: the page counts this Goal's cards and says what a click opens. */
  decide?: GoalBarProps['decide'];
  /** Main: the later requests waiting for confirmation (`main/read`'s `pendingSourceRequests`). */
  pendingSourceRequests?: number | undefined;
  /** Where a control's receipt goes: the page draws it at the end of the conversation (a system line). */
  onReport(lines: GoalControlReportLine[]): void;
  /** 查看交付. Unset: Main links to the delivery page once the Goal is COMPLETED (ruling 18); Done passes `#delivery`. */
  view?: { to: string; title: string } | null | undefined;
  /** One of the three cards opened or shut: Main's card slot and composer step aside while one is open (Main:4882);
   * Plan hides its composer (Plan:753 `composerOpen`; Plan never offers 接受现有结果, so only its other two count). */
  onCardChange?: ((open: boolean) => void) | undefined;
};

/**
 * The Goal bar connected to the Host, with its three in-place cards: the navigation read of the page (shared with
 * its rail) and the writes. A dropped stream or a failed re-read is said once, by the centre's `ConnectionNote`
 * (ruling 10), not again in the reason slot. Main offers 接受现有结果 and 重试恢复; Plan and
 * Done do not. Nothing is drawn until the navigation read answers.
 */
export function GoalBarContainer({ page, goalId, decide, pendingSourceRequests = 0, onReport, view, onCardChange }: GoalBarContainerProps) {
  const nav = useNavData(page, goalId);
  const controls = useGoalControls(nav, onReport);
  const accept = useAcceptPartial(nav);
  const copy = useRequeueCopy(nav, onReport);
  const cancelFocus = useConfirmFocus();
  const acceptFocus = useConfirmFocus();
  const copyFocus = useConfirmFocus();
  const [card, setCard] = useState<'cancel' | 'accept' | null>(null);
  const [reason, setReason] = useState('');
  const [acceptError, setAcceptError] = useState('');
  const anyOpen = card !== null || copy.draft !== null;
  useEffect(() => { onCardChange?.(anyOpen); }, [anyOpen, onCardChange]);
  /* no Goal shown: no bar of empty numbers, the page's empty state says what to do (wave-2 W8) */
  if (nav === null || !nav.hasGoal) return null;

  const facts = goalBarFactsOf(nav, pendingSourceRequests);
  const words = WORDS[page];
  const main = page === 'main';
  const busy = controls.busy;
  const acceptOff = !facts.accept.show || facts.accept.offTip !== '' || accept.busy;
  const closeAccept = () => { setCard(null); setReason(''); setAcceptError(''); };
  const askCancel = (event: MouseEvent<HTMLButtonElement>) => {
    cancelFocus.opened(event);
    copy.close();
    closeAccept();
    setCard('cancel');
  };
  const askAccept = (event: MouseEvent<HTMLButtonElement>) => {
    if (acceptOff || card === 'accept') return;
    acceptFocus.opened(event);
    setReason('');
    setAcceptError('');
    setCard('accept');
  };
  const requeue = async (event: MouseEvent<HTMLButtonElement>) => {
    const opener = event.currentTarget;
    controls.setFail(null);
    setCard(null);
    const fail = await copy.open();
    if (fail === undefined) return;
    if (fail !== null) controls.setFail(fail);
    else copyFocus.opened({ currentTarget: opener });
  };
  const confirmAccept = async () => {
    if (acceptOff || reason.trim() === '') return;
    setAcceptError('');
    const fail = await accept.accept(reason);
    if (fail === null) closeAccept();
    else if (fail !== undefined) setAcceptError(fail);
  };
  const viewLink = view !== undefined ? view
    : main && facts.completed ? { to: hrefOf('done', { goal: nav.selectedGoalId }), title: '查看这个目标的交付' } : null;
  const c = facts.controls;
  return (
    <>
      <GoalBar variant="goal" state={facts.state} decide={decide} item={facts.item} failText={controls.fail} controls={{
        view: viewLink,
        pause: c.canPause ? { busy, title: words.pause, onClick: () => { void controls.control('pause'); } } : null,
        resume: c.canResume ? { busy, title: words.resume, onClick: () => { void controls.control('resume'); } } : null,
        cancel: c.canCancel ? { busy, title: words.cancel, onClick: askCancel, openerRef: cancelFocus.openerRef } : null,
        acceptPartial: main && facts.accept.show
          ? { busy: false, off: acceptOff, title: facts.accept.offTip, onClick: askAccept, openerRef: acceptFocus.openerRef } : null,
        retryResume: main && controls.canRetry
          ? { busy, title: '重试这次继续：原样再发一次', onClick: () => { void controls.retry(); } } : null,
        requeue: c.canRequeue ? { busy: copy.busy, onClick: (event) => { void requeue(event); }, openerRef: copyFocus.openerRef } : null,
      }} />
      {card === 'cancel' ? (
        <GoalCancelConfirm text={words.cancelCard} live={facts.live} busy={busy} focus={cancelFocus} onKeep={() => setCard(null)}
          onConfirm={() => { setCard(null); void controls.control('cancel'); }} />
      ) : null}
      {card === 'accept' && facts.accept.show ? (
        <AcceptPartialConfirm reason={reason} error={acceptError} busy={accept.busy} goOff={acceptOff || reason.trim() === ''}
          tip={facts.accept.offTip} focus={acceptFocus} onReason={setReason}
          onKeep={() => { if (!accept.busy) closeAccept(); }} onConfirm={() => { void confirmAccept(); }} />
      ) : null}
      {copy.draft !== null ? (
        <RequeueCopyConfirm draft={copy.draft} picks={copy.picks} error={copy.error} busy={copy.busy} focus={copyFocus}
          onToggle={copy.toggle} onClose={copy.close} onConfirm={() => { void copy.confirm(); }} />
      ) : null}
    </>
  );
}
