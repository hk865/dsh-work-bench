/**
 * The right panel's two maps on the Goals page (GB:334-466, `renderVals` GB:1882-1968): 架构图 draws the paths to the
 * files both Goals change (or, on 两个目标的文件, every file either changes), 任务图 the paths to the two Goals'
 * tasks on those files; each level's other nodes are compact squares with one line. Hover shows a card, a click
 * selects (again: clears), a right click opens the node in its own tab; nothing here reads the Host (G33, G36).
 * The rows come from `maps/` (`focusTree`, `focusOutline`, `thumb.ts`), drawn by the shared `MapThumb`.
 */
import { HoverCard } from '../../components/HoverCard/index.js';
import { SHADES_READ, SHADES_ROW, squares, type LegendBody } from '../../components/MapLegend/index.js';
import { FullPageLink } from '../../components/FullPageLink/FullPageLink.js';
import { MapThumb, usePanZoom } from '../../components/MapThumb/index.js';
import { MapToolbar } from '../../components/MapToolbar/MapToolbar.js';
import { crumbRow, NodeDetail, detailFileOf, type NodeDetailProps } from '../../components/NodeDetail/index.js';
import { Seg } from '../../components/Seg/Seg.js';
import { focusOutline, focusTree } from '../../maps/focus-tree.js';
import type { FlatMap, FocusRowOptions, MapRow } from '../../maps/rows.js';
import { archSquare } from '../../maps/squares.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import { thumbBar, thumbCardAt, thumbLayout, thumbOffset, thumbViewport, type ThumbBox, type ThumbPan } from '../../maps/thumb.js';
import type { MapNode, MapSource, MapTree } from '../../maps/tree.js';
import {
  archCard, archDetail, archRest, archTip, pathTo, taskCard, taskDetail, taskRest, taskSq, taskTip,
  type ArchModel, type ArchSrc, type CardBody, type DetailBody, type PairCtx, type TaskModel, type TaskSrc,
} from './pair.js';

/** What the page keeps about the maps (GB:644): range, view, the two selections, hover, opened folds, legend, the pan. */
export type MapUi = {
  scope: 'overlap' | 'pair'; view: 'tree' | 'outline'; sel: string | null; tsel: string | null; hover: string | null;
  ofold: Readonly<Record<string, boolean>>; legend: boolean; pan: ThumbPan | null; box: ThumbBox | null;
};
export const MAP_START: MapUi = { scope: 'overlap', view: 'tree', sel: null, tsel: null, hover: null, ofold: {}, legend: false, pan: null, box: null };

export type Models = { arch: ArchModel; tm: TaskModel; ctx: PairCtx; conflict: boolean };

/** The width of a line of text in the panel (GB:1930): CJK 1 em, a space .28 em, the rest .52 em. */
const textPx = (t: string, px: number) => [...t].reduce((a, ch) => a + (/[　-鿿＀-￯]/.test(ch) ? px : ch === ' ' ? px * 0.28 : px * 0.52), 0);
const rowPx = (r: MapRow<MapSource>) => (r.kind !== 'branch' ? 0
  : r.depth * 22 + 22 + r.comb.length * 12 + 12 + textPx(r.name, r.type === 'root' ? 13 : 12) + 8 + textPx(r.a, 12) + 6);

type Laid = { tree: MapTree<MapSource>; o: FocusRowOptions<MapSource>; flat: FlatMap<MapSource>; sel: string | null };

/** 架构图 (GB:1890-1898): the overlap (or both Goals' files) and the selection, from the system root. */
function archLaid(md: Models, m: MapUi, outline: boolean, avail: number): Laid {
  const { arch, ctx } = md;
  const tree = arch.tree;
  const sel = m.sel !== null && tree.byId.has(m.sel) ? m.sel : null;
  const targets = m.scope === 'pair' ? [...arch.aFiles, ...arch.bFiles.filter((f) => !arch.aFiles.includes(f))] : [...ctx.overlap];
  if (sel !== null) targets.push(sel);
  const onPath = pathTo(tree, targets);
  onPath.add(tree.root.id);
  const o: FocusRowOptions<ArchSrc> = {
    tree, root: tree.root, sel, hits: [], lit: ctx.overlap, rel: new Set(), fold: m.ofold, onPath, unit: '个文件', isOpen: () => true,
    sqOf: (n, mode) => 'sq ' + archSquare(n, mode), tip: (n) => archTip(arch, n, ctx),
    label: (n) => (n.kids.length > 0 ? { a: fmt(n.leaves) + ' 个文件', b: '' } : { a: '', b: '' }),
    restLine: (rest, hasPath) => archRest(rest, hasPath, false),
  };
  const flat = outline ? focusOutline(o) : focusTree(o);
  return shorten({ tree, o, flat, sel } as unknown as Laid, (rest, open) => archRest(rest as MapNode<ArchSrc>[], open, true), avail);
}

/** 任务图 (GB:1899-1917): each of the two Goals as its own focused tree (the project row only in 大纲). */
function taskLaid(md: Models, m: MapUi, outline: boolean, avail: number): Laid {
  const { tm, ctx } = md;
  const tree = tm.tree;
  const sel = m.tsel !== null && tree.byId.has(m.tsel) ? m.tsel : null;
  const hits = [...tm.hit];
  const onPath = pathTo(tree, sel === null ? hits : [...hits, sel]);
  onPath.add(tree.root.id);
  const o: FocusRowOptions<TaskSrc> = {
    tree, root: tree.root, sel, hits: [], lit: hits, rel: new Set(), fold: m.ofold, onPath, unit: '项', isOpen: () => true,
    sqOf: (n, mode) => 'sq ' + taskSq(n, mode, ctx), tip: (n) => taskTip(n, ctx),
    label: (n) => (n.kids.length > 0 ? { a: n.kind === 'project' ? String(n.kids.length) + ' 个目标' : String(n.leaves) + ' 个任务', b: '' } : { a: '', b: '' }),
    restLine: (rest, hasPath) => taskRest(rest, hasPath, false),
  };
  let flat: FlatMap<TaskSrc>;
  if (outline) flat = focusOutline(o);
  else {
    let y = 0;
    const rows: MapRow<TaskSrc>[] = [];
    let focus = false;
    for (const g of tree.root.kids) {
      const one = focusTree({ ...o, root: g });
      rows.push(...one.rows.map((r) => ({ ...r, top: r.top + y })));
      y += one.height;
      focus = focus || one.focus;
    }
    flat = { rows, focus, height: y };
  }
  return shorten({ tree, o, flat, sel } as unknown as Laid, (rest, open) => taskRest(rest as MapNode<TaskSrc>[], open, true), avail);
}

/** A comb row too wide for the panel drops the tail of its line (GB:1942). */
function shorten(l: Laid, short: (rest: MapNode<MapSource>[], open: boolean) => string, avail: number): Laid {
  const rows = l.flat.rows.map((r) => (r.kind === 'branch' && r.comb.length > 0 && rowPx(r) > avail ? { ...r, a: short(r.comb.map((k) => k.node), r.open) } : r));
  return { ...l, flat: { ...l.flat, rows } };
}

export type GoalsMapProps = {
  kind: 'task' | 'arch';
  md: Models;
  m: MapUi;
  patch(p: Partial<MapUi>): void;
  links: { tasks: string; arch: string };
  /** The panel's text width (GB:1929). */
  avail: number;
  tab(kind: 'task' | 'arch', id: string, name: string): void;
};

/** The tool row, the range or task line, the map with its card, and the legend. */
export function GoalsMapPane({ kind, md, m, patch, links, avail, tab }: GoalsMapProps) {
  const isTask = kind === 'task';
  const outline = m.view === 'outline';
  const laid = isTask ? taskLaid(md, m, outline, avail) : archLaid(md, m, outline, avail);
  const hasDetail = isTask && laid.sel !== null;
  const layout = thumbLayout({ map: kind, view: outline ? 'outline' : isTask ? 'kept' : 'tree', rows: laid.o, flat: laid.flat, userOpen: {}, viewW: avail + 8, viewH: 720 });
  const vp = thumbViewport(m.box, { viewW: avail + 8, viewH: 720, hasDetail, detailH: 330 });
  const at = thumbOffset(layout, isTask ? m.pan : null, laid.sel, vp);
  const pan = usePanZoom({ pans: layout.pans, canPan: at.canPan, at, size: { width: layout.width, height: layout.height },
    onPan: (x, y) => patch({ pan: { x, y, at: laid.sel } }), onMeasure: (box) => patch({ box: { ...box, det: hasDetail } }) });
  const bar = isTask ? thumbBar(layout, at, laid.sel, {}, laid.tree) : null;
  const hoverN = m.hover !== null ? laid.tree.byId.get(m.hover) : undefined;
  let card = null;
  const place = hoverN === undefined ? null : thumbCardAt(layout, hoverN.id, at);
  if (hoverN !== undefined && place !== null) {
    const host = !layout.flat.rows.some((r) => r.id === hoverN.id);
    const body: CardBody = isTask ? taskCard(md.tm, md.arch, hoverN as MapNode<TaskSrc>, md.ctx) : archCard(md.arch, hoverN as MapNode<ArchSrc>, md.ctx);
    card = <HoverCard name={body.name} lead={body.lead} state={body.state} rows={body.rows} items={body.items}
      placement={{ kind: 'map', box: place.box, side: 'below', within: '.pane' }}
      hint={(host ? '点一下画出它的路径' : hoverN.id === laid.sel ? '再点一次取消选中' : '点一下看详情') + ' · 右键新标签打开'} />;
  }
  const { ctx, arch } = md;
  const num = (i: number) => '目标 ' + String(ctx.num.get(ctx.pair[i]!));
  const taskNote = '要改重叠文件的任务：' + (md.conflict ? ctx.pair.map((_, i) => num(i) + ' 的 ' + String(i === 0 ? ctx.hitA.length : ctx.hitB.length) + ' 个').join(' · ') : '—');
  const scopeNote = m.scope === 'pair'
    ? ctx.pair.map((_, i) => num(i) + ' 改 ' + String(i === 0 ? arch.aFiles.length : arch.bFiles.length)).join(' · ') + ' · 重叠 ' + String(ctx.overlap.length)
    : String(ctx.overlap.length) + ' 个文件两个目标都要改';
  return (
    <>
      <MapToolbar view={m.view} views={[{ value: 'tree', label: '树' }, { value: 'outline', label: '大纲' }]} onView={(view) => patch({ view, hover: null })}
        search={<span className="sp"></span>} legend={{ on: m.legend, onToggle: () => patch({ legend: !m.legend }), body: goalsLegendOf(!isTask) }} fullPageTo={isTask ? links.tasks : null} />
      {isTask ? <div className="pscope"><span className="note" title={taskNote}>{taskNote}</span></div> : (
        <div className="pscope">
          <Seg label="显示范围" value={m.scope} onChange={(scope) => patch({ scope, hover: null })} options={[
            { value: 'overlap', label: '重叠的文件', title: '只画两个目标都要改的文件的路径；每一层其余的节点是分支上的小格子' },
            { value: 'pair', label: '两个目标的文件', title: '画出两个目标各自要改的全部源码文件，重叠的路径保持亮起' }]} />
          <span className="note" title={scopeNote}>{scopeNote}</span>
          <FullPageLink to={links.arch} title="分层的模块图：模块之间的依赖和数据流，可以逐层进入">完整架构图</FullPageLink>
        </div>
      )}
      <div className="pbody">
        <MapThumb rows={layout.flat.rows} treeClass={'tree ' + (outline ? 'g-outline outline' : 'g-tree') + (laid.flat.focus ? ' focus' : '')} view={at}
          pan={layout.pans ? pan : undefined} bar={bar === null ? null : { ...bar, onBack: () => patch({ pan: null }) }} card={card}
          on={{
            pick: (row, square) => {
              if (row.kind === 'fold') { patch({ ofold: { ...m.ofold, [row.foldKey]: true }, hover: null }); return; }
              const id = square?.id ?? row.id;
              if (isTask) patch({ tsel: m.tsel === id ? null : id, hover: null });
              else patch({ sel: m.sel === id ? null : id, hover: null });
            },
            pin: () => {}, tab: (id, name) => { patch({ hover: null }); tab(kind, id, name); },
            hover: (id) => { if (m.hover !== id) patch({ hover: id }); },
          }} />
      </div>
    </>
  );
}

/** The legend (GB:442-464, the Goals page's own words): the state squares, then each map's own samples and lines. */
function goalsLegendOf(arch: boolean): LegendBody {
  const states: Array<readonly [string, string]> = [['s-decide', '需要你决定'], ['s-failed', '失败'], ['s-blocked', '受阻'], ['s-running', '执行中'],
    ['s-verifying', '验证中'], ['s-claimable', '可领取'], ['s-notyet', '待执行'], ['s-future', '未来意图'], arch ? ['s-none', '两个目标都不改'] : ['s-satisfied', '已满足']];
  return arch ? {
    states,
    rows: [{ sample: squares(['s-pending', 's-none']), text: '一组：有没有改动' }],
    read: ['重叠的文件：冲突没定之前是“需要你决定”；定了以后显示先改它的那个目标的任务状态，并行时显示两个目标里最紧急的。',
      '亮起的连线通向两个目标都要改的文件；分支上的小格子是这一层其余的节点，悬停看名字和状态，点一下画出它的路径。',
      '一组的格子：展开时有改动是灰色，没有改动是空格；收起时显示其中最紧急的状态。'],
  } : {
    states,
    rows: [SHADES_ROW],
    read: ['亮起的连线通向要改重叠文件的任务；分支上的小格子是这一层其余的阶段或任务，悬停看名字和状态，点一下画出它的路径。',
      SHADES_READ + '目标的格子是它在左边顺序里的状态。'],
  };
}

export type DetailOpen = {
  /** Select a node on a map (a crumb, a relation item). */
  go(map: 'task' | 'arch', id: string): void;
  file(path: string): void;
  dir(path: string): void;
  diff(path: string): void;
  /** 在对话里问: the node's file (or name) as a quote in the composer (GB:1978-1982). */
  ask(path: string): void;
  tab(kind: 'task' | 'arch', id: string, name: string): void;
  close(kind: 'task' | 'arch'): void;
};

/** The detail under a map or on a node page (GB:469-520, 1969-1988), in the shared `NodeDetail`. */
export function GoalsDetail({ kind, id, md, page, open }: { kind: 'task' | 'arch'; id: string; md: Models; page: boolean; open: DetailOpen }) {
  const body: DetailBody | null = kind === 'task' ? taskDetail(md.tm, md.arch, id, md.ctx) : archDetail(md.arch, id, md.ctx);
  if (body === null) return null;
  const tree: MapTree<MapSource> = kind === 'task' ? md.tm.tree : md.arch.tree;
  const props: NodeDetailProps = {
    /* 负责 is a stub on this page (spec Q2): no agent, so the row is not drawn (lead 12-01 item 8) */
    sq: body.sq, name: body.name, tx: body.tx, word: body.word, why: body.why, sem: body.sem, pins: [], pinned: false, page,
    crumbs: crumbRow(tree, id, (to) => open.go(kind, to)),
    rel: body.rel.map((g) => ({ k: g.k, lines: [], text: g.text, items: g.items.map((it) => ({ sq: it.sq, name: it.name, onGo: () => open.go(it.map, it.id) })),
      files: g.files.map((path) => detailFileOf(path, null, false, open)) })),
    acts: [{ label: '在对话里问', onGo: () => open.ask(body.file ?? body.name) }, ...(body.file !== null ? [{ label: '打开文件', onGo: () => open.file(body.file!) }] : []),
      ...(page ? [] : [{ label: '新标签打开', onGo: () => open.tab(kind, id, body.name) }])],
    onClose: page ? undefined : () => open.close(kind),
  };
  return <NodeDetail {...props} />;
}
