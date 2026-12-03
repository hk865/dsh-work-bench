import { useLayoutEffect, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { px, scalePath, useUiScale } from '../../components/AppShell/index.js';
import { bringNowIntoView, LowerSplit, useCanvasPan } from '../../components/MapFrame/index.js';
import { pathOf, type DagGraph, type Layout } from '../../maps/dag.js';
import type { CardBox } from '../../maps/positions.js';
import { timeText } from '../../maps/time.js';
import type { TaskMapData } from '../../view-model/task-map.js';
import { dagCard, sqAt, type NodeCard, type StatesAt, type TmTree } from './model.js';
import { TmCard } from './TmCard.js';

export type DagState = {
  sel: string | null; dHover: string | null; eHover: string | null; relHover: string | null; crit: boolean; dropOpen: boolean;
  dispBusy: Readonly<Record<string, boolean>>; dispError: { id: string; text: string } | null;
};
export type DagProps = {
  tree: TmTree; data: TaskMapData; G: DagGraph; lay: Layout; S: StatesAt; card: Parameters<typeof dagCard>[0];
  /** Where a node's name is cut (the layout's `nameCap`, 13px design px). */
  nameCap: number;
  crit: { nodes: Set<string>; edges: Set<string>; list: string[] };
  /** The Tasks 查找 / 需要关注 mark (they stay bright). */
  marked: ReadonlySet<string> | null;
  st: DagState; selRef(el: HTMLElement | null): void; scrollRef: RefObject<HTMLDivElement | null>;
  /** The track docked under the DAG, and whether it is folded to its one line. */
  track: ReactNode; trackFolded: boolean;
  on: {
    pick(id: string): void; pin(id: string): void; hover(key: string): void; unhover(): void;
    hoverEdge(key: string): void; unhoverEdge(): void; toggleCrit(): void; toggleDrop(): void; restore(id: string): void;
  };
};

/**
 * The DAG (decision 26): tools, nodes and lines, the 未排定 band and the dropped list (TaskMap.dc.html:160-274; its
 * reading rules are the page's 图例, `legend.tsx`),
 * over the track (polish 121-178 package 3): the line between them drags, the track folds to one line and is limited in
 * a short window. The DAG pans when dragged by its blank space; 回到当前 (and the first screen of the view) puts the
 * selected node, else the first one in progress at the cursor, else the first node of the top row, in its middle.
 */
export function DagView({ tree, data, G, lay, nameCap, S, card: cardCtx, crit: cp, marked, st, selRef, scrollRef, track, trackFolded, on }: DagProps) {
  /* the layout is the 13px design's px; nodes, edges and the canvas are drawn at the 字号 scale (TmCard scales its own) */
  const scale = useUiScale();
  const pan = useCanvasPan();
  useLayoutEffect(() => { bringNowIntoView(scrollRef.current); }, [scrollRef]);
  const selN = st.sel ? tree.byId.get(st.sel) : undefined;
  const sel = selN ? st.sel : null;
  const selTask = selN?.kind === 'task';
  const bright = new Set<string>(); const onEdge = new Set<string>();
  if (selTask && sel) {
    bright.add(sel);
    for (const d of G.deps.get(sel) ?? []) { bright.add(d); onEdge.add(d + '>' + sel); }
    for (const n of G.next.get(sel) ?? []) { bright.add(n); onEdge.add(sel + '>' + n); }
  }
  if (st.crit) cp.nodes.forEach((id) => bright.add(id));
  if (marked) marked.forEach((id) => bright.add(id));
  const relKey = st.relHover && selTask && sel ? ((G.deps.get(sel) ?? []).includes(st.relHover) ? st.relHover + '>' + sel : sel + '>' + st.relHover) : null;
  const focus = selTask || st.crit || marked !== null;
  const w = lay.width + 4; const h = lay.height + 8;
  const nameOf = (id: string) => tree.byId.get(id)?.name ?? id;
  /* a card opens beside the hovered node or line (`TmCard` at its box), never over it */
  const hovKey = st.dHover ?? '';
  let card: (NodeCard & { at: CardBox }) | null = null;
  const nodes = G.dag.map((id) => {
    const p = lay.pos.get(id)!; const x = S.map.get(id) ?? { st: 'pending', word: '', why: '', act: false };
    const n = tree.byId.get(id)!;
    if (hovKey === 'n:' + id) card = { ...dagCard(cardCtx, id, S, sel), at: { x: p.x, y: p.y, w: p.w, h: 20 } };
    return { id, x: p.x, y: p.y, name: nameOf(id), sq: 'sq ' + sqAt(x.st),
      cls: 'dg-node' + (n.source.gate ? ' is-gate' : '') + (x.faint ? ' is-faint' : '') + (x.act ? ' is-act' : '') + (id === sel ? ' is-sel' : '')
        + (st.crit && cp.nodes.has(id) ? ' is-crit' : '') + (focus && !bright.has(id) ? ' dim' : ''),
      tip: nameOf(id) + '，' + x.word + (x.why ? '：' + x.why : '') };
  });
  const COLS = 6; const CW = 156;
  let bandCard: (NodeCard & { at: CardBox }) | null = null;
  const band = G.band.map((id, i) => {
    const n = tree.byId.get(id)!; const x = S.map.get(id) ?? { st: 'pending', word: '', why: '', act: false };
    const bx = (i % COLS) * CW; const by = Math.floor(i / COLS) * 26;
    if (hovKey === 'band:' + id) bandCard = { ...dagCard(cardCtx, id, S, sel), at: { x: bx, y: by, w: CW - 6, h: 20 } };
    return { id, x: bx, y: by, name: n.name, sq: 'sq ' + sqAt(x.st),
      cls: 'dg-node in-band' + (x.faint ? ' is-faint' : '') + (id === sel ? ' is-sel' : '') + (focus && !bright.has(id) ? ' dim' : ''),
      tip: n.name + '，' + x.word + (x.why ? '：' + x.why : '') };
  });
  const hovNode = /^(n|band):/.test(hovKey) ? hovKey.replace(/^(n|band):/, '') : null;
  const edges: Array<{ key: string; x: number; y: number; w: number; h: number; d: string; cls: string }> = [];
  for (const e of lay.edges) {
    const k = e.a + '>' + e.b;
    if (e.trans && !(sel === e.a || sel === e.b || hovNode === e.a || hovNode === e.b || st.eHover === k || relKey === k || (st.crit && cp.edges.has(k)))) continue;
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const p of e.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    x0 -= 6; y0 -= 2; x1 += 6; y1 += 2;
    const isOn = onEdge.has(k); const isCrit = st.crit && cp.edges.has(k); const isHov = st.eHover === k || relKey === k;
    const faint = S.map.get(e.a)?.off || S.map.get(e.b)?.off;
    edges.push({ key: k, x: Math.round(x0), y: Math.round(y0), w: Math.ceil(x1 - x0), h: Math.ceil(y1 - y0), d: pathOf(e.pts, Math.round(x0), Math.round(y0)),
      cls: 'dg-edge' + (isOn ? ' is-on' : '') + (isCrit ? ' is-crit' : '') + (isHov ? ' is-hov' : '') + (faint ? ' is-faint' : '') + (focus && !isOn && !isCrit && !isHov ? ' dim' : '') });
    if (st.eHover === k) {
      const up = S.map.get(e.a) ?? { st: 'pending', word: '' }; const pa = lay.pos.get(e.a); const pb = lay.pos.get(e.b);
      if (!pa || !pb) continue;
      const left = Math.min(pa.x, pb.x, x0);
      const my = (e.pts[0]![1] + e.pts[e.pts.length - 1]![1]) / 2;
      const sem = tree.byId.get(e.a)?.source.sem;
      card = { sq: 'sq z10 ' + sqAt(up.st), name: nameOf(e.b) + ' ← ' + nameOf(e.a), word: '需要它的产出', tx: 'tx-plain', why: sem ? '：' + sem : '',
        rows: [{ k: '上游', v: nameOf(e.a) + ' · ' + (up.word || '') + (S.live ? '' : '（' + timeText(S.t) + '）'), cls: '' }], dlCls: '',
        hint: '连线表示需要上面任务的产出，不表示要等它整个结束',
        at: { x: left, y: my - 10, w: Math.max(x1, pa.x + pa.w, pb.x + pb.w) - left, h: 20 } };
    }
  }
  const dropped = data.dag.dropped;
  const dropLabel = dropped.length === 0 ? '' : '另有' + ['已取消', '已替代'].map((word) => [word, dropped.filter((x) => x.word === word).length] as const)
    .filter((p) => p[1]).map((p) => p[0] + ' ' + p[1] + ' 个').join('、') + '任务，不画在图里' + (st.dropOpen ? ' · 收起' : ' · 展开');
  const canRestore = S.live && data.goal.st !== 'cancelled';
  /* the tool row keeps what 关键路径 found (a state), not what it means (the button's hover and the legend) */
  const critNote = !st.crit ? '' : !cp.list.length ? '到目标验收没有没完成的依赖'
    : '还有 ' + cp.list.length + ' 个没完成的任务连成一串：' + cp.list.map(nameOf).join(' → ');
  /* 回到当前: the selected node, else the first in progress at the cursor, else the top row's first */
  const top = G.dag.reduce<string | null>((best, id) => {
    const a = lay.pos.get(id)!; const b = best === null ? null : lay.pos.get(best)!;
    return b === null || a.y < b.y || (a.y === b.y && a.x < b.x) ? id : best;
  }, null);
  const nowId = (sel !== null && (lay.pos.has(sel) || G.band.includes(sel)) ? sel : null) ?? G.dag.find((id) => S.map.get(id)?.act) ?? top;
  const node = (n: (typeof nodes)[number], key: string) => (
    <button key={n.id} className={n.cls} type="button" style={{ left: px(n.x, scale), top: px(n.y, scale) }} ref={n.id === sel ? selRef : undefined}
      data-now={n.id === nowId || undefined}
      onClick={() => on.pick(n.id)} onDoubleClick={() => on.pin(n.id)} onMouseEnter={() => on.hover(key + n.id)} onMouseLeave={on.unhover}
      onFocus={() => on.hover(key + n.id)} onBlur={on.unhover} aria-label={n.tip}>
      <span className={n.sq} aria-hidden="true"></span><span className="dg-name">{n.name}</span>
    </button>
  );
  const shown = card as (NodeCard & { at: CardBox }) | null;
  const shownBand = bandCard as (NodeCard & { at: CardBox }) | null;
  return (
    <>
      <div className="dg-tools">
        <button className={'seg-btn' + (st.crit ? ' is-on' : '')} type="button" aria-pressed={st.crit} onClick={on.toggleCrit}
          title="标出到目标验收最长的一串没完成的依赖">关键路径</button>
        {critNote ? <span className="dg-hint ellipsis" title={critNote}>{critNote}</span> : null}
        <span className="sp"></span>
        <button className="btn-text dg-now-btn" type="button" title="把选中的或正在做的节点放回视野" onClick={() => bringNowIntoView(scrollRef.current)}>回到当前</button>
      </div>
      <div className="dg-split">
        <div className={'dg-scroll ' + pan.className} ref={scrollRef} {...pan.bind}>
          <div className={'dg is-main' + (focus ? ' focus' : '') + (S.live ? '' : ' is-replay')}
            style={{ width: px(w, scale), height: px(h, scale), '--dg-name': px(nameCap, scale) } as CSSProperties}>
            {edges.map((e) => (
              <svg key={e.key} className={e.cls} style={{ left: px(e.x, scale), top: px(e.y, scale), width: px(e.w, scale), height: px(e.h, scale) }} aria-hidden="true">
                <path className="ln" d={scalePath(e.d, scale)}></path>
                <path className="hit" d={scalePath(e.d, scale)} onMouseEnter={() => on.hoverEdge(e.key)} onMouseLeave={on.unhoverEdge}></path>
              </svg>
            ))}
            {nodes.map((n) => node(n, 'n:'))}
            {shown ? <TmCard {...shown} /> : null}
          </div>
          {band.length > 0 ? (
            <div className="dg-band" aria-label="未排定">
              <p className="dg-band-h" title="没有依赖、也没有验收条件的未来意图，不算起点；有了依赖或验收条件才进图">未排定 {band.length}</p>
              <div className={'dg dg-band-area' + (focus ? ' focus' : '')} style={{ height: px(Math.ceil(band.length / COLS) * 26, scale) }}>
                {band.map((n) => node(n, 'band:'))}
                {shownBand ? <TmCard {...shownBand} /> : null}
              </div>
            </div>
          ) : null}
          {dropLabel ? (
            <div className="dg-drop">
              <button className="btn-text dg-drop-btn" type="button" onClick={on.toggleDrop} aria-expanded={st.dropOpen}>{dropLabel}</button>
              {st.dropOpen ? dropped.map((x) => {
                const key = 'drop:' + x.id; const error = st.dispError?.id === key ? st.dispError.text : '';
                return (
                  <p className="dg-drop-row" key={x.id}>
                    <span className="sq z8 s-cancelled" aria-hidden="true"></span><span>{x.name}</span><span className="tx-cancelled">{x.word}</span>
                    <span className="dg-drop-why">{(x.at ?? '') + ' ' + x.why}</span>
                    {canRestore && x.canRestore ? <button className="btn-text" type="button" disabled={!!st.dispBusy[key]} onClick={() => on.restore(x.id)}>恢复</button> : null}
                    {error ? <span className="tx-failed">{error}</span> : null}
                  </p>
                );
              }) : null}
            </div>
          ) : null}
        </div>
        <LowerSplit share="dagTrack" label="调整 DAG 和轨道的高度" title="拖动或用上下方向键调整轨道的高度，双击恢复" min={96} keep={128} folded={trackFolded}
          className="dg-dock">
          {track}
        </LowerSplit>
      </div>
    </>
  );
}

