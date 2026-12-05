/**
 * The canvas column (ArchOverview.dc.html:158-300): the caption with the initialization rows, the work note and the
 * commit bars, the WorkGraph grouping switch, the references into and out of this level, the read state, and the
 * absolutely placed stage: semantic boxes, the level head, edges, nodes with their combs, counts, semantic lines
 * and labels, or the file list with its arcs, and the hover card.
 */
import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { px, scalePath, useBigPane, useUiScale } from '../../components/AppShell/index.js';
import { HoverCard } from '../../components/HoverCard/index.js';
import { bringNowIntoView, keepNowInView, useCanvasPan } from '../../components/MapFrame/index.js';
import { Seg } from '../../components/Seg/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import type { ArchView, BoundItem, EdgeView, FilesView, GraphView } from './view.js';

export type CaptionRow = { key: string; text: string; label: string; busy: boolean; error: string; go(): void };
export type CanvasProps = {
  view: ArchView | null;
  /** The read state while there is no view: the words (empty while loading) and 重试 after a failed first read. */
  blank: { text: string; retry: (() => void) | null } | null;
  explore: CaptionRow[];
  commits: CaptionRow[];
  onView(view: 'sem' | 'dir'): void;
  /** `.ov-canvas` 的真实可用宽度（设计 px）变化时回报，页面据此重算布局；不给就不量。 */
  onWidth?(width: number): void;
  unhover(): void;
  unhoverE(): void;
};

/** A box of the layout (the 13px design's px) placed at the 字号 scale. */
const at = (s: number, x: number, y: number, w?: number, h?: number): CSSProperties =>
  ({ left: px(x, s), top: px(y, s), ...(w === undefined ? {} : { width: px(w, s) }), ...(h === undefined ? {} : { height: px(h, s) }) });

function Bound({ items, out }: { items: BoundItem[]; out: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className={'ov-bound' + (out ? ' is-out' : '')} aria-label={out ? '这一层引用外部' : '外部引用这一层'}>
      <span>{out ? '这一层 → 外部' : '外部 → 这一层'}</span>
      {items.map((b, i) => <button key={i} className="ov-bi" type="button" onClick={b.go}>{b.name}<span className="num">{b.n}</span></button>)}
    </div>
  );
}

function Lines({ list }: { list: EdgeView[] }) {
  const s = useUiScale();
  return <>{list.map((e) => (
    <svg key={e.key} className={e.cls} style={at(s, e.x, e.y, e.w, e.h)} aria-hidden="true"><path className="ln" d={scalePath(e.d, s)}></path><path className="hd" d={scalePath(e.head, s)}></path></svg>
  ))}</>;
}

function Graph({ g, unhover, unhoverE }: { g: GraphView; unhover(): void; unhoverE(): void }) {
  const s = useUiScale();
  const h = g.head;
  return (
    <>
      {g.boxes.map((b, i) => <div key={i} className="ov-box" style={at(s, b.x, b.y, b.w, b.h)}><span className="ov-box-t">{b.name}</span></div>)}
      <button className={h.cls} type="button" style={at(s, h.x, h.y)} onClick={h.pick} onMouseEnter={h.hover} onMouseLeave={unhover} onFocus={h.hover}
        onBlur={unhover} aria-pressed={h.on}>
        <span className={h.sq} aria-hidden="true"></span>
        <span className="ov-top-name">{h.name}</span>
        <span className="ov-top-cnt">{h.cnt}</span>
      </button>
      <Lines list={g.edges} />
      {g.nodes.map((n) => (
        <div key={n.id} className={n.cls} style={at(s, n.x, n.y, n.w, n.h)} data-now={n.id === g.now || undefined}>
          <button className="ov-head" type="button" onClick={n.pick} onMouseEnter={n.hover} onMouseLeave={unhover} onFocus={n.hover} onBlur={unhover}
            aria-pressed={n.on}>
            <span className={n.sq} aria-hidden="true"></span>
            <span className="ov-name">{n.name}</span>
            <span className="ov-cnt">{n.cnt}</span>
            {n.io ? <span className="ov-cnt">{n.io}</span> : null}
          </button>
          {n.rows.length > 0 ? (
            <div className="ov-comb">
              <span className="ov-stem" style={{ top: px(n.stemTop, s), height: px(n.stemH, s) }}></span>
              {n.rows.map((row, r) => (
                <div key={r} className="ov-crow">
                  {row.map((k) => (
                    <button key={k.id} className={k.cls} type="button" onClick={k.pick} onMouseEnter={k.hover} onMouseLeave={unhover} onFocus={k.hover}
                      onBlur={unhover} aria-label={k.tip}><i></i><span className={k.sq}></span></button>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
          {n.more ? <span className="ov-more">{n.more}</span> : null}
        </div>
      ))}
      {g.counts.map((c) => (
        <button key={c.id} className={c.cls} type="button" style={at(s, c.x, c.y)} onClick={c.pick} onMouseEnter={c.hover} onMouseLeave={unhoverE}
          onFocus={c.hover} onBlur={unhoverE} aria-label={c.tip}>{c.text}</button>
      ))}
      <Lines list={g.semLines} />
      {g.semLabels.map((c) => (
        <button key={c.key} className={c.cls} type="button" style={at(s, c.x, c.y)} onClick={c.pick} onMouseEnter={c.hover} onMouseLeave={c.leave}
          onFocus={c.hover} onBlur={c.leave} aria-label={c.text}><span className={c.dot} aria-hidden="true"></span>{c.text}</button>
      ))}
    </>
  );
}

function Files({ f, unhover }: { f: FilesView; unhover(): void }) {
  const s = useUiScale();
  return (
    <div className="ov-ftree" style={at(s, f.x, f.y, f.w)}>
      <div className={f.cls}>
        {f.rows.map((r) => (
          <div key={r.id} className={r.cls} data-now={r.id === f.now || undefined}>
            <span className={r.elb}><i></i></span>
            <button className={r.nb} type="button" onClick={r.pick} onMouseEnter={r.hover} onMouseLeave={unhover} onFocus={r.hover} onBlur={unhover}
              aria-expanded={r.ex ?? undefined} aria-pressed={r.on ?? undefined}>
              <span className={r.nc}><span className={r.sq}></span></span><span className="tr-name">{r.name}</span>
              {r.why ? <span className="tr-why">{r.why}</span> : null}
            </button>
            {r.sum ? <span className="tr-sum"><span className="tr-a">{r.sum}</span></span> : null}
          </div>
        ))}
        {f.arcs.map((a, i) => <svg key={i} className="deps" aria-hidden="true"><path className="dl" d={scalePath(a.d, s)}></path><path className="dl" d={scalePath(a.head, s)}></path></svg>)}
      </div>
    </div>
  );
}

export function ArchCanvas({ view: v, blank, explore, commits, onView, onWidth, unhover, unhoverE }: CanvasProps) {
  const scale = useUiScale();
  const card = v?.card ?? null;
  /* the page's main, on its own and 放大; a pane beside the conversation leaves that to the conversation (one main) */
  const beside = useBigPane()?.where === 'pane';
  /* dragged by its blank space; 回到当前 while there is a selection or current work at this level (polish 121-178 package 3) */
  const pan = useCanvasPan();
  const box = useRef<HTMLElement | null>(null);
  const now = v?.graph?.now ?? v?.files?.now ?? null;
  /* a new current node (a pick, which may open the side over it) is brought back when it is not wholly in view; picking
     the node already current for the work (read on the first screen) is a new pick too */
  const nowKey = (now ?? '') + (v?.det ? ' picked' : '');
  useLayoutEffect(() => { keepNowInView(box.current); }, [nowKey]);
  /* `.ov-canvas` 的真实可用宽度：ResizeObserver 监听大窗格/全屏展开/分隔条拖动等容器尺寸变化，
     按字号比例换算回 13px 设计 px 后交给页面重算布局（未挂载或不支持 ResizeObserver 时页面用默认宽度）。
     一律向下取整：四舍五入会把 767.76 变成 768，哪怕只多半个像素也可能触发横向滚动条并形成抖动。 */
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const report = (cssWidth: number): void => {
      const width = Math.floor(cssWidth / (scale || 1));
      if (width > 0) onWidth?.(width);
    };
    report(el.clientWidth || 0);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      report(entry ? entry.contentRect.width : (el.clientWidth || 0));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [onWidth, scale]);
  return (
    <section className={'ov-canvas ' + pan.className} aria-label="分层架构图" role={beside ? undefined : 'main'} ref={box} {...pan.bind}>
      <ConnectionNote />
      <div className="ov-cap">
        <div className="ov-cap-l">
          <p className="ov-cap-main">{v?.cap ?? ''}</p>
          {explore.map((x) => (
            <p key={x.key} className="ov-wk">{x.text} <button className={'btn-text' + (x.busy ? ' is-off' : '')} type="button" disabled={x.busy}
              onClick={x.go}>{x.label}</button>{x.error ? <span className="tx-failed">{x.error}</span> : null}</p>
          ))}
          {v?.workNote ? <p className="ov-wk">{v.workNote}</p> : null}
          {commits.map((c) => <p key={c.key} className="ov-wk">{c.text} <button className="btn-text" type="button" onClick={c.go}>{c.label}</button></p>)}
        </div>
        {now !== null ? (
          <button className="btn-text ov-now" type="button" title="把选中的或正在处理的节点放回视野" onClick={() => bringNowIntoView(box.current)}>回到当前</button>
        ) : null}
        {v?.vsw ? (
          <Seg className="ov-view" label="分组方式" value={v.view} onChange={onView}
            options={[{ value: 'sem', label: '语义分组（声明）' }, { value: 'dir', label: '按文件夹观测' }]} />
        ) : null}
      </div>
      <Bound items={v?.bound.ins ?? []} out={false} />
      {blank ? (
        <div className="ov-intro">
          <p className="ov-intro-t">{blank.text}</p>
          {blank.retry ? <button className="btn-text" type="button" onClick={blank.retry}>重试</button> : null}
        </div>
      ) : null}
      <div className="ov-stage" style={{ width: px(v?.stage.w ?? 0, scale), height: px(v?.stage.h ?? 0, scale) }}>
        {v?.graph ? <Graph g={v.graph} unhover={unhover} unhoverE={unhoverE} /> : null}
        {v?.files ? <Files f={v.files} unhover={unhover} /> : null}
        {card ? <HoverCard name={card.name} lead={card.lead} state={card.state} rows={card.rows} items={card.items} hint={card.hint}
          placement={{ kind: 'map', box: card.box, side: card.side, within: '.ov-canvas' }} /> : null}
      </div>
      <Bound items={v?.bound.outs ?? []} out={true} />
    </section>
  );
}
