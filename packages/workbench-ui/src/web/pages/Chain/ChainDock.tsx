/**
 * The Chain page's dock (Chain spec §2, §4; Chain.dc.html:340-401, `chainDataVals` :2335-2372): the shared Goal bar
 * in its task variant (the Task's state and reason, 自动返工 a/b, 跳到最新, the line's controls) and the in-place
 * 取消这次执行 card. The bar exists only with a Task (§2.12); the card opens from 取消 or a running command's 停止.
 */
import type { MouseEvent } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { ConfirmCard, type ConfirmFocus } from '../../components/ConfirmCard/index.js';
import { GoalBar, type GoalBarControl } from '../../components/GoalBar/index.js';
import type { ChainData } from '../../view-model/chain.js';
import type { MemberWriteBasis } from '../../view-model/member.js';
import { useChainActions } from './actions.js';

export type ChainDockProps = {
  scope: CoreScope;
  data: ChainData;
  lineGoalId: string | null;
  basis: MemberWriteBasis | null;
  confirm: boolean;
  focus: ConfirmFocus;
  onConfirm(open: boolean): void;
};

export function ChainDock({ scope, data, lineGoalId, basis, confirm, focus, onConfirm }: ChainDockProps) {
  const acts = useChainActions(scope, data, lineGoalId, basis);
  const bar = data.bar;
  const last = data.attempts.at(-1) ?? null;
  const live = last !== null && (last.statusWord === '执行中' || last.statusWord === '启动中');
  const control = (can: boolean | undefined, title: string, onClick: (event: MouseEvent<HTMLButtonElement>) => void,
    openerRef?: GoalBarControl['openerRef']): GoalBarControl | null =>
    (can === true ? { busy: acts.busy, title, off: false, onClick, openerRef } : null);
  return (
    <div className="dock">
      <div className="dock-col">
        {bar.show ? (
          <GoalBar variant="task" state={{ square: bar.sq, word: bar.word, why: bar.why, whyTip: null }} item={bar.reworkText} jumpLive={live}
            failText={acts.failText}
            controls={{
              pause: control(bar.canPause, bar.tip.pause, acts.pause),
              resume: control(bar.canResume, bar.tip.resume, acts.resume),
              cancel: control(bar.canCancel, bar.tip.cancel, (event) => { acts.hideFailure(); focus.opened(event); onConfirm(true); }, focus.openerRef),
              requeue: control(bar.canRequeue, '重新入队，等执行者领取；下一次尝试带上接续说明', acts.requeue),
              handle: control(bar.review?.canHandle, '先暂停这项任务，你自己看过再点继续', acts.hold),
              resumeReview: control(bar.review?.canResumeReview, '放开这条核对记录，按原来的任务和那次执行接着做', acts.releaseHold),
            }} />
        ) : null}
        {confirm && bar.canCancel ? (
          <ConfirmCard label="确认取消这次执行" lines={[bar.confirmText]} keep={{ label: '不取消' }} go={{ label: '取消这次执行' }} focus={focus}
            onKeep={() => onConfirm(false)} onGo={() => { onConfirm(false); acts.cancel(); }} />
        ) : null}
      </div>
    </div>
  );
}
