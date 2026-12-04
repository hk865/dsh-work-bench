/**
 * The right column (ArchOverview.dc.html:303-498): the in-place commit confirmation, the search hits, the semantic
 * detail or the semantic list, the node or edge detail, and the level and its counts when nothing is selected (how to
 * read the map is the bar's 图例, polish 121-178 package 3).
 * The node detail is this page's own markup (reference counts on its items, an edge arrow, disabled actions, the
 * deepen state lines, 在工作台里看), not the shared `NodeDetail` of the right-panel maps.
 */
import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CoreScope } from '../../../contracts/host-http.js';
import { Button } from '../../components/Button/index.js';
import { ConfirmCard, type ConfirmFocus } from '../../components/ConfirmCard/index.js';
import { Icon } from '../../components/Icon/index.js';
import { MapSide } from '../../components/MapFrame/index.js';
import { MapSearchResults } from '../../components/MapSearch/index.js';
import { FileExternalSymbolsPart } from '../../components/NodeDetail/FileExternalSymbols.js';
import type { DetailView } from './facts.js';
import type { SemDetail, SemPanel, SemRow } from './semantic.js';
import type { ArchView } from './view.js';

export type CommitBox = {
  line: string; draft: string; busy: boolean; error: string; onDraft(value: string): void; keep(): void; go(): void; focus: ConfirmFocus;
};
export type SideProps = {
  view: ArchView | null; commit: CommitBox | null; mainHref: string; semReload(): void;
  scope?: CoreScope | null | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
  /** The person's last move the side shows (`MapSide`): a new one opens a folded side. */
  pick: string | null;
};

const Close = ({ onClick }: { onClick(): void }) => <Button kind="icon" size="sm" icon="close" onClick={onClick} aria-label="关闭详情" title="关闭详情" />;
const acts = (list: ReadonlyArray<{ label: string; off: boolean; go(): void }>, aria: boolean) => list.map((a) => (
  <button key={a.label} className={'btn-text' + (a.off ? ' is-off' : '')} type="button" aria-disabled={aria ? a.off : undefined} disabled={a.off}
    onClick={a.go}>{a.label}</button>
));

function SemDetailView({ d, reload }: { d: SemDetail; reload(): void }) {
  return (
    <section className="detail is-page" aria-label="联系详情">
      <div className="d-head"><span className={d.sq} aria-hidden="true"></span><span className="d-title ellipsis">{d.name}</span><Close onClick={d.close} /></div>
      <p className="d-state"><span className="">{d.word}</span></p>
      {d.checking ? <p className="d-state">正在核对：要读代码、分析引用，第一次可能要几十秒；结果回来自动更新</p> : null}
      {d.removed ? <p className="d-state">这一条在注记文件里已经不是联系了，重新读这一层。<button className="btn-text" type="button" onClick={reload}>重新读这一层</button></p> : null}
      <dl className="d-dl">
        <dt>结论</dt><dd>{d.sem}</dd>
        {d.rows.map((r, i) => <Fragment key={i}><dt>{r.k}</dt><dd>{r.v}</dd></Fragment>)}
        {d.ev !== null ? (
          <><dt>证据</dt><dd><div className="d-rel"><span className="d-items">
            {d.ev.map((ev, i) => <span key={i} className={'d-file' + (ev.cls ? ' ' + ev.cls : '')} title={ev.title}>{ev.text}</span>)}
          </span></div></dd></>
        ) : null}
        {d.items !== null ? (
          <><dt>这一对的联系</dt><dd><span className="d-items">
            {d.items.map((it, i) => <button key={i} className="d-item" type="button" onClick={it.go}><span className={it.sq}></span>{it.name}<span className="t3 num">{it.note}</span></button>)}
          </span></dd></>
        ) : null}
      </dl>
      {d.error ? (
        <>
          <p className="d-state"><span className="tx-failed">没核成：{d.error}</span></p>
          <p className="d-state"><button className="btn-text" type="button" onClick={reload}>重新读这一层</button></p>
        </>
      ) : null}
      <div className="d-acts">
        {acts(d.acts, true)}
        {d.mainHref ? <Link className="btn-text" to={d.mainHref}>在工作台右栏看这条流程</Link> : null}
      </div>
      <p className="d-state">只读，不改任何东西；核对只说明写下的代码位置还在，不证明运行时真这样走。</p>
    </section>
  );
}

const semRows = (rows: SemRow[]) => rows.map((r, i) => (
  <button key={i} className="qrow" type="button" onClick={r.go}><span className={r.sq}></span><span className="qname">{r.name}</span><span className="qpath">{r.note}</span></button>
));
const titled = (title: string, body: ReactNode[]) => (body.length > 0 ? <><p className="qname">{title}</p>{body}</> : null);

function SemPanelView({ p, reload }: { p: SemPanel; reload(): void }) {
  return (
    <div className="qlist ov-sem-panel" aria-label="语义联系">
      <p className="qname">语义联系 · {p.title}</p>
      {p.loading ? <><p className="d-line">正在读联系和流程…</p><p className="d-line">读完就画上；分组和引用照常。</p></> : null}
      {p.empty ? (
        <><p className="ov-intro-t">这个项目还没有写下的联系和流程</p>
          <p className="d-line">Agent 遇到代码里看不出来的联系（按名字调用、注入、回调、消息、共用的数据、起进程）会写下来，写了就出现在这里。新项目刚开始时这里是空的。</p></>
      ) : null}
      {p.error ? (
        <><p><span className="tx-failed">没读出来：{p.errorText}</span></p><p className="d-line">分组和引用照常。</p>
          <button className="btn-text" type="button" onClick={reload}>再读一次</button></>
      ) : null}
      {p.blockError ? <p><span className="tx-failed">没读出来：{p.blockError}</span> <button className="btn-text" type="button" onClick={reload}>再读一次</button></p> : null}
      {p.cap ? <><p>{p.capText}</p><p className="d-line">这是页面防止一直读下去的上限，正常项目到不了；分组和引用照常。原始情况记在控制台。</p></> : null}
      {titled('流程', p.flows.map((f, i) => (
        <button key={i} className="qrow" type="button" onClick={f.go}><span className="qname">{f.name}</span><span className="qpath">{f.note}</span></button>
      )))}
      {titled('这一层的联系', semRows(p.rows))}
      {titled(p.crossTitle, semRows(p.cross))}
      {titled('归不到图上的模块', semRows(p.orphans))}
    </div>
  );
}

function NodeDetailView({
  d, mainHref, scope, onOpenFile,
}: {
  d: DetailView; mainHref: string; scope?: CoreScope | null | undefined; onOpenFile?: ((path: string) => void) | undefined;
}) {
  return (
    <section className="detail is-page" aria-label="节点详情">
      <div className="d-head">
        {d.sq ? <span className={d.sq} aria-hidden="true"></span> : null}
        {d.isEdge ? <Icon name="arrowRight" size="sm" className="t3" /> : null}
        <span className="d-title">{d.name}</span>
        <Close onClick={d.close} />
      </div>
      <p className="d-state"><span className={d.tx}>{d.word}</span>{d.why}</p>
      <dl className="d-dl">
        <dt>路径/归属</dt>
        <dd><span className="d-crumbs">{d.crumbs.map((c, i) => (
          <Fragment key={i}>{i > 0 ? <span className="sep">/</span> : null}<button className={'c' + (c.current ? ' is-on' : '')} type="button" onClick={c.go}>{c.name}</button></Fragment>
        ))}</span></dd>
        <dt>负责的 Agent</dt><dd>{d.agent}</dd>
        <dt>语义</dt><dd>{d.sem}</dd>
        <dt>关系</dt>
        <dd><div className="d-rel">{d.rel.map((gr, g) => (
          <Fragment key={g}>
            <span className="k">{gr.k}</span>
            <span className="d-items">
              {gr.items.map((it, i) => (
                <button key={i} className="d-item" type="button" onClick={it.go}>
                  {it.sq ? <span className={it.sq} aria-hidden="true"></span> : null}{it.name}{it.num ? <span className="t3 num">{it.num}</span> : null}
                </button>
              ))}
              {gr.spans.map((sp, i) => <span key={'s' + i} className="d-item"><span className={sp.sq} aria-hidden="true"></span>{sp.name}</span>)}
              {gr.files.map((f, i) => <span key={'f' + i} className="d-file" title={f.full}>{f.parts.map((p, k) => <span key={k}>{p}</span>)}</span>)}
              {gr.text ? <span className="d-line">{gr.text}</span> : null}
            </span>
          </Fragment>
        ))}</div></dd>
      </dl>
      {d.filePath ? <FileExternalSymbolsPart scope={scope ?? null} filePath={d.filePath} onOpenFile={onOpenFile} /> : null}
      <div className="d-acts">{acts(d.acts, false)}<Link className="btn-text" to={mainHref}>在工作台里看</Link></div>
      {d.deepenState ? <p className="d-state">{d.deepenState}</p> : null}
      {d.deepenFailed ? <p className="d-state"><span className="tx-failed">{d.deepenFailed}</span></p> : null}
    </section>
  );
}

/** The side's width before a drag, 13px px: 360, or 280 in a pane of 896 or less (`MapSide` writes it; the CSS clamps). */
const sideOf = (pane: number) => (pane <= 896 ? 280 : 360);

export function ArchSide({ view: v, commit, mainHref, semReload, scope, onOpenFile, pick }: SideProps) {
  const semDet = v?.sem.detail ?? null; const det = v?.det ?? null;
  const intro = v?.intro ?? { name: '', count: '', lines: [] };
  return (
    <MapSide map="arch" label="查找与详情" className="ov-side" pick={pick} defaultOf={sideOf}>
      {commit ? (
        <ConfirmCard label="提交架构图和注记" title="提交架构图和注记" lines={[commit.line]} keep={{ label: '不提交', disabled: commit.busy }}
          go={{ label: '提交', disabled: commit.busy }} onKeep={commit.keep} onGo={commit.go} focus={commit.focus}>
          <div className="dc-field">
            <label htmlFor="ov-commit-msg">提交说明</label>
            <textarea id="ov-commit-msg" className="dc-input" rows={2} value={commit.draft} onChange={(e) => commit.onDraft(e.target.value)}></textarea>
          </div>
          {commit.error ? <p className="dc-line"><span className="tx-failed">{commit.error}</span></p> : null}
        </ConfirmCard>
      ) : null}
      <MapSearchResults rows={(v?.qlist ?? []).map((h, i) => ({ key: String(i), sq: h.sq, name: h.name, path: h.path, onGo: h.go }))} more={v?.qMore ?? ''} />
      {semDet ? <SemDetailView d={semDet} reload={semReload} /> : null}
      {v?.sem.panel ? <SemPanelView p={v.sem.panel} reload={semReload} /> : null}
      {det ? <NodeDetailView d={det} mainHref={mainHref} scope={scope} onOpenFile={onOpenFile} /> : null}
      {!det && !semDet ? (
        <div className="ov-intro">
          <p className="ov-intro-t">{intro.name}</p>
          <p className="ov-intro-n">{intro.count}</p>
          {intro.lines.map((line, i) => <p key={i}>{line}</p>)}
          {v !== null && intro.count !== '' ? <p>点一个节点看详情</p> : null}
        </div>
      ) : null}
    </MapSide>
  );
}
