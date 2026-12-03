import { ConfirmCard, type ConfirmFocus } from '../ConfirmCard/index.js';
import type { MainCopyDraft } from '../../view-model/main.js';

/** 确认取消目标 (121-127): 不取消 sends nothing; the second line lists the Runs that will stop. */
export function GoalCancelConfirm({ text, live, busy, focus, onKeep, onConfirm }: {
  /** What cancelling keeps (Main's words; Done says 补做任务). */
  text: string;
  /** 会停下的执行：… or empty. */
  live: string;
  busy: boolean;
  focus: ConfirmFocus;
  onKeep(): void;
  onConfirm(): void;
}) {
  return (
    <ConfirmCard label="确认取消目标" lines={live === '' ? [text] : [text, live]} keep={{ label: '不取消' }}
      go={{ label: '取消目标', busy }} focus={focus} onKeep={onKeep} onGo={onConfirm} />
  );
}

/** 接受现有结果、结束目标: the person's reason is required; a failure stays in the card. */
export function AcceptPartialConfirm({ reason, error, busy, goOff, tip, focus, onReason, onKeep, onConfirm }: {
  reason: string;
  error: string;
  busy: boolean;
  /** No reason yet, or the Goal cannot be ended now. */
  goOff: boolean;
  /** Why it cannot be ended now (目标已暂停，先继续 / 有执行在跑，等它停下). */
  tip: string;
  focus: ConfirmFocus;
  onReason(value: string): void;
  onKeep(): void;
  onConfirm(): void;
}) {
  return (
    <ConfirmCard label="接受现有结果、结束目标" keep={{ label: '先不结束', disabled: busy }}
      go={{ label: '确认结束目标', disabled: goOff, title: tip }} focus={focus} onKeep={onKeep} onGo={onConfirm}>
      <div className="dc-field">
        <label htmlFor="partial-reason">接受现有结果的理由</label>
        <textarea id="partial-reason" className="dc-input" rows={2} value={reason} disabled={busy}
          onChange={(event) => onReason(event.target.value)}></textarea>
      </div>
      {error !== '' ? <p className="dc-line" role="alert"><span className="tx-failed">{error}</span></p> : null}
    </ConfirmCard>
  );
}

/**
 * 确认重新入队 (D49-13): the copy's objective, autonomy and place, what to reconfirm, and the old interventions to
 * carry (ticked ones go to the old lines after the new Goal's first plan is adopted; the rest are withdrawn).
 */
export function RequeueCopyConfirm({ draft, picks, error, busy, focus, onToggle, onClose, onConfirm }: {
  draft: MainCopyDraft;
  /** The ticked candidates' message ids. */
  picks: readonly string[];
  error: string;
  busy: boolean;
  focus: ConfirmFocus;
  onToggle(messageId: string): void;
  onClose(): void;
  onConfirm(): void;
}) {
  const reconfirm = draft.waitFor !== '' || draft.parallel !== '';
  const lines = ['目标：' + draft.objective, '自治：' + draft.autonomy, '排在原来的位置。',
    ...(draft.waitFor !== '' ? [draft.waitFor] : []), ...(draft.parallel !== '' ? [draft.parallel] : []),
    ...(reconfirm ? ['确认就照这个复制；要改，复制以后在主对话里说。'] : [])];
  return (
    <ConfirmCard label="确认重新入队" title="重新入队：复制成一个新目标" lines={lines} keep={{ label: '不复制' }}
      go={{ label: '复制成新目标', busy }} focus={focus} onKeep={onClose} onGo={onConfirm}>
      {draft.available ? (
        <>
          <div className="dc-checks">
            {draft.candidates.map((candidate) => {
              const on = picks.includes(candidate.ref.messageId);
              const reason = candidate.selectable ? '' : '（' + candidate.reasonWord + '）';
              const retract = !candidate.selectable || on || candidate.retractable ? '' : '（撤不回：' + candidate.retractWord + '）';
              return (
                <label className="dc-check" key={candidate.ref.messageId}>
                  <input type="checkbox" checked={on} disabled={!candidate.selectable} onChange={() => onToggle(candidate.ref.messageId)} />
                  <span>{candidate.text + reason + retract}</span>
                </label>
              );
            })}
          </div>
          <p className="dc-line">勾上的，会在新目标的第一版方案采用后发给原来的线，旧消息标“已转交”；没勾的会撤回。</p>
        </>
      ) : <p className="dc-line">旧的干预这次读不到，复制时一条都不带。</p>}
      {error !== '' ? <p className="dc-line"><span className="tx-failed">{error}</span></p> : null}
    </ConfirmCard>
  );
}
