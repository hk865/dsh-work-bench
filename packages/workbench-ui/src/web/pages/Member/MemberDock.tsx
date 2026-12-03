/**
 * The Member page's cards in the dock (Member.dc.html:590-623): 核对未知结果 with its required reason, and the
 * lifecycle card — 归档这条工作线？, the partial archive's recovery, 换手. Each takes the composer's place; the shared
 * cancel card goes first. Esc is the first button, except on the recovery card (only 不归档了 leaves it, Member:2407)
 * and while its write is in flight.
 */
import type { ConfirmFocus } from '../../components/ConfirmCard/index.js';
import { ConfirmCard } from '../../components/ConfirmCard/index.js';
import type { MemberLine } from '../../view-model/member.js';
import type { MemberCard, MemberWrites } from './actions.js';
import { archivePromptOf } from './lifecycle.js';

const HANDOFF_TITLE = '换手：平台新开一位秘书，接手它没办完的请求；这条线会归档，原历史仍可读。';

export function MemberDock({ card, line, writes, attestWhy, focus }: {
  card: MemberCard; line: MemberLine; writes: MemberWrites; attestWhy: string; focus: ConfirmFocus;
}) {
  const busy = writes.busy;
  if (card.kind === 'attest') {
    const query = line.attest?.route === 'queries/resolve-unknown';
    const why = (attestWhy === '' ? '这次执行的结果未知。' : attestWhy).replace(/。$/, '') + '。';
    return (
      <ConfirmCard label="核对未知结果" title="核对未知结果" focus={focus}
        lines={[why + (query ? '认定后这一轮问一问记为失败并关闭，不会重试。' : '认定后这次执行算失败（计一次返工）；按自动返工的规则，系统可能接着重新入队。')]}
        keep={{ label: '先不认定' }} go={{ label: query ? '认定这一轮已中断' : '认定执行已中断', busy: busy || writes.reason.trim() === '' }}
        onKeep={writes.close} onGo={writes.attest}>
        <div className="dc-field">
          <label htmlFor="member-attest">你的判断（必填）</label>
          <textarea id="member-attest" className="dc-input" rows={2} maxLength={2000} placeholder="写清你依据什么认定这个结果"
            value={writes.reason} onChange={(event) => writes.setReason(event.target.value)} />
        </div>
        {writes.cardError ? <p className="dc-line"><span className="tx-failed">{writes.cardError}</span></p> : null}
      </ConfirmCard>
    );
  }
  const recovery = card.kind === 'recovery' ? card : null;
  const prompt = card.kind === 'archive' ? archivePromptOf(card.draft) : { choices: [], details: recovery?.details ?? [] };
  const title = card.kind === 'archive' ? '归档这条工作线？' : card.kind === 'handoff' ? HANDOFF_TITLE : card.title;
  const labels = card.kind === 'archive' ? ['不归档', '归档'] : card.kind === 'handoff' ? ['不换手', '换手'] : ['不归档了', '再试一次'];
  return (
    <ConfirmCard label={title} title={title} className="member-confirm" focus={recovery === null ? focus : undefined}
      escape={recovery === null && !busy}
      keep={{ label: labels[0]!, busy }} go={{ label: labels[1]!, busy }}
      onKeep={() => { if (recovery !== null) writes.release(recovery); else if (!busy) writes.close(); }}
      onGo={() => writes.confirm(card)}>
      {prompt.choices.map((choice) => (
        <div className="opts" role="radiogroup" aria-label={choice.name} key={choice.name}>
          <p className="dc-line">{choice.name}</p>
          <div className="member-options">
            <div className="opt is-on">
              <button className="opt-top" type="button" role="radio" aria-checked="true"><span className="radio" aria-hidden="true"></span>{choice.selected}</button>
            </div>
          </div>
        </div>
      ))}
      {prompt.details.map((detail, index) => <p className="dc-line" key={index}>{detail}</p>)}
      {writes.cardError ? <p className="dc-line tx-failed" role="alert">{writes.cardError}</p> : null}
    </ConfirmCard>
  );
}
