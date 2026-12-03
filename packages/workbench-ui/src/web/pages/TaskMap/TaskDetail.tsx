import { Fragment } from 'react';
import { Link } from 'react-router';
import { ConfirmCard, type ConfirmFocus } from '../../components/ConfirmCard/index.js';
import { NodeDetail } from '../../components/NodeDetail/index.js';
import { Code, TextParts } from '../../components/Text/index.js';
import type { DetailAct, DetailView } from './detail.js';

export type TaskDetailProps = {
  det: DetailView;
  pins: Array<{ id: string; name: string; sq: string }>;
  pinned: boolean;
  moreOpen: boolean;
  mainHref: string;
  dispNote: string;
  /** The act that opened the confirm card (`disp:<to>`, `gate:<module>`): it gets the focus back. */
  openerKey: string | null;
  stopFocus: ConfirmFocus; dispFocus: ConfirmFocus;
  on: {
    sel(id: string): void; close(): void; relOver(id: string): void; relOut(): void; toggleMore(): void; pendingWork(): void;
    stop(event: { currentTarget: EventTarget | null }): void; stopKeep(): void; stopGo(): void;
    act(act: DetailAct, event: { currentTarget: EventTarget | null }): void; dispKeep(): void; dispGo(): void; dispNote(text: string): void;
  };
};

/** The node detail (TaskMap.dc.html:609-746) in the shared `NodeDetail`: pins, head, state lines, 负责 and the counts,
 * 路径/归属, 目标原文, 语义, 关系, 返工, and this page's 架构 and 参与 (folded parts), 更多, the two confirm cards, the
 * actions and the three failure lines. */
export function TaskDetail({ det, pins, pinned, moreOpen, mainHref, dispNote, openerKey, stopFocus, dispFocus, on }: TaskDetailProps) {
  const confirm = det.confirm;
  const gateBusy = !!confirm?.gate && confirm.busy;
  const confirmOff = !!confirm?.gate && (gateBusy || !dispNote.trim());
  const actsOpen = !det.stopConfirm && !confirm;
  const acts: DetailAct[] = [...det.acts, { key: pinned ? 'unpin' : 'pin', label: pinned ? '取消固定' : '固定', off: false, kind: pinned ? 'unpin' : 'pin' }];
  const rel = det.rel.map((g) => ({ k: g.k, files: [], text: g.text || null, lines: g.lines.map((line) => <TextParts parts={line} />),
    items: g.items.map((it) => ({ sq: it.sq, name: it.name, onGo: () => on.sel(it.id),
      ...(it.line ? { onOver: () => on.relOver(it.id), onOut: on.relOut } : {}) })) }));
  return (
    <NodeDetail page sq={det.sq} name={det.name} tx={det.tx} word={det.word} why={det.why} agent={det.agent || null} sem={det.sem || null}
      goalText={det.goalText || null} facts={det.facts}
      crumbs={det.crumbs.map((c, i, all) => ({ name: c.name, tip: c.tip === c.name ? undefined : c.tip, current: i === all.length - 1, onGo: () => on.sel(c.id) }))}
      rel={rel}
      pins={pins.map((p) => ({ sq: p.sq, name: p.name, onGo: () => on.sel(p.id) }))} pinned={pinned}
      onClose={on.close} closeLabel={pinned ? '关闭并取消固定' : '关闭详情'}
      notes={<>
        {det.reviewPending ? <p className="d-state">{det.reviewPending}</p> : null}
        {det.pendingWork ? <p className="d-state"><button className="btn-text" type="button" onClick={on.pendingWork}>{det.pendingWork}</button></p> : null}
        {det.at ? <p className="d-state dg-at">{det.at.time}：<span className={det.at.tx}>{det.at.word}</span>{det.at.why}</p> : null}
      </>}
      sections={[
        ...(det.arch ? [{ title: '架构', count: det.arch.groups.reduce((n, g) => n + g.files.length, 0), body: (
          <div className="d-arch">
            <p className="d-arch-sum">{det.arch.sum}</p>
            {det.arch.groups.map((ag, i) => (
              <Fragment key={i}>
                <p className="d-arch-crumb">{ag.crumb}</p>
                {ag.files.map((af, j) => (
                  <span key={j} className="d-arch-file" title={af.path}><span className={af.sq} aria-hidden="true"></span><span className="nm">{af.name}</span><span className={af.tagCls}>{af.tag}</span></span>
                ))}
              </Fragment>
            ))}
          </div>
        ) }] : []),
        ...(det.lines ? [{ title: '参与', count: det.lines.rows.length, body: (
          <div className="d-lines">
            {det.lines.rows.map((l, i) => (
              <span key={i} className="d-lrow">
                <button className="d-item" type="button" title="在轨道里选中这条工作线"
                  onClick={() => on.act({ key: 'line', label: '', off: false, kind: 'line', line: { id: l.id, archived: l.archived, role: l.role } }, { currentTarget: null })}>{l.name}</button>
                <span className="d-ltext">{l.text}</span>
              </span>
            ))}
            {det.lines.none ? <span className="d-ltext">还没有工作线做过它</span> : null}
            {det.lines.note ? <span className="d-ltext">{det.lines.note}</span> : null}
          </div>
        ) }] : []),
      ]}>
      {det.more ? (
        <>
          <button className="btn-text" type="button" aria-expanded={moreOpen} onClick={on.toggleMore}>{moreOpen ? '收起' : '更多'}</button>
          {moreOpen ? (
            <dl className="d-dl">
              <dt>必需/可选</dt>
              <dd>{det.more.need}</dd>
              {det.more.attempt ? <><dt>尝试</dt><dd>{det.more.attempt}</dd></> : null}
              {det.fail.map((f, i) => <Fragment key={i}><dt>{f.k}</dt><dd>{f.v}{f.code !== undefined ? <Code text={f.code} /> : null}</dd></Fragment>)}
            </dl>
          ) : null}
        </>
      ) : null}
      {det.stopConfirm ? (
        <ConfirmCard label="确认取消这次执行" title="取消这次执行？" lines={['它会在下一个安全点停下，然后取消生效：任务记为“已取消”，之后只有你能重新入队；改动和工作记录保留。']}
          keep={{ label: '不取消' }} go={{ label: '取消执行' }} onKeep={on.stopKeep} onGo={on.stopGo} focus={stopFocus} />
      ) : null}
      {confirm ? (
        <ConfirmCard label={confirm.title} title={confirm.title} lines={[confirm.line]}
          keep={{ label: confirm.keepLabel, busy: gateBusy, disabled: gateBusy }} go={{ label: confirm.confirmLabel, busy: confirmOff, disabled: confirmOff }}
          onKeep={on.dispKeep} onGo={on.dispGo} focus={gateBusy ? undefined : dispFocus}>
          <div className="dc-field">
            <label htmlFor="tm-disp-note">{confirm.reasonLabel}</label>
            <textarea id="tm-disp-note" className="dc-input" rows={2} maxLength={2000} placeholder={confirm.reasonHint} aria-required={!!confirm.gate}
              disabled={gateBusy} value={dispNote} onChange={(e) => on.dispNote(e.target.value)}></textarea>
          </div>
          {confirm.error ? <p className="d-state" role="alert"><span className="tx-failed">{confirm.error}</span></p> : null}
        </ConfirmCard>
      ) : null}
      {actsOpen ? (
        <div className="d-acts">
          {det.canHandle ? <Link className="btn-text" to={mainHref} title="需要你决定、失败和受阻的任务在工作台的“需要你决定”和对话里处理">在工作台里处理</Link> : null}
          {det.stop ? (
            <button className={'btn-text' + (det.stop.off ? ' is-off' : '')} type="button" ref={stopFocus.openerRef} disabled={det.stop.off} onClick={(e) => on.stop(e)}>停止</button>
          ) : null}
          {acts.map((ac) => (
            <button key={ac.key} className={'btn-text' + (ac.off ? ' is-off' : '')} type="button" disabled={ac.off} aria-disabled={ac.off}
              ref={ac.key === openerKey ? dispFocus.openerRef : undefined} onClick={(e) => on.act(ac, e)}>{ac.label}</button>
          ))}
        </div>
      ) : null}
      {det.errors.hold ? <p className="d-state"><span className="tx-failed">{det.errors.hold}</span></p> : null}
      {det.errors.stop ? <p className="d-state"><span className="tx-failed">{det.errors.stop}</span></p> : null}
      {det.errors.disp ? <p className="d-state"><span className="tx-failed">{det.errors.disp}</span></p> : null}
    </NodeDetail>
  );
}
