/**
 * One render of the page (ArchOverview.dc.html `renderVals` :2911-3575, data side only): the level and its layout,
 * the selection lit through this level's representative, the canvas (boxes, level head, edges, nodes with their
 * combs, counts, semantic lines and labels, or the file list with its arcs), the hover card, the detail, the caption,
 * the crumbs, the references that leave the level, the search list and the right column's level intro.
 */
import type { ArchMap, GraphLayout, FilesLayout } from '../../maps/arch-layout.js';
import { arcPath, edgeKindOf } from '../../maps/arch-layout.js';
import { WG, filesUnder, isCode, type ArchNode, type LevelEdge } from '../../maps/arch-repo.js';
import type { CardBox } from '../../maps/positions.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import {
  archSq, changeText, countLine, crumbsOf, edgeCard, edgeDetail, edgeName, edgeWord, folderDetail, nodeCard, nodeCount, nodeDetail,
  nodeRefs, sqAt, tip, type ArchUi, type Card, type Ctx, type DetailView, type Nav,
} from './facts.js';
import { semanticLayer, semCardOf, semDot, semWorstDot, type SemHooks, type SemLayer } from './semantic.js';

/** A card and where it anchors: the hovered thing's box on the stage, the card under it or beside it (`HoverCard`). */
export type Placed = Card & { box: CardBox; side: 'below' | 'beside' };
export type CellView = { id: string; cls: string; sq: string; tip: string; pick(): void; hover(): void };
export type NodeView = {
  id: string; cls: string; x: number; y: number; w: number; h: number; sq: string; name: string; cnt: string; on: boolean;
  io: string | null; rows: CellView[][]; stemTop: number; stemH: number; more: string | null; pick(): void; hover(): void;
};
export type EdgeView = { key: string; cls: string; x: number; y: number; w: number; h: number; d: string; head: string };
export type CountView = { id: string; cls: string; x: number; y: number; text: string; tip: string; pick(): void; hover(): void };
export type SemLabelView = { key: string; pairKey: string | null; cls: string; x: number; y: number; w: number; text: string; dot: string; pick(): void; hover(): void; leave(): void };
export type FileRowView = {
  id: string; cls: string; elb: string; nb: string; nc: string; sq: string; name: string; why: string; sum: string;
  ex: boolean | null; on: boolean | null; pick(): void; hover(): void;
};
export type GraphView = {
  boxes: GraphLayout['boxes']; head: { x: number; y: number; cls: string; sq: string; name: string; cnt: string; on: boolean; pick(): void; hover(): void };
  edges: EdgeView[]; nodes: NodeView[]; counts: CountView[]; semLines: EdgeView[]; semLabels: SemLabelView[];
  /** 回到当前 (polish 121-178 package 3): the selected node of this level, else the first one on the current work. */
  now: string | null;
};
/** `now`: the selected file (回到当前). */
export type FilesView = { x: number; y: number; w: number; cls: string; rows: FileRowView[]; arcs: Array<{ d: string; head: string }>; now: string | null };
export type Crumb = { name: string; aria: string; current: boolean; go(): void };
export type BoundItem = { name: string; n: string; go(): void };
export type QRow = { name: string; path: string; sq: string; go(): void };

export type ArchView = {
  lid: string; view: 'sem' | 'dir'; crumbs: Crumb[]; firstHit: string | null;
  qNote: string; qlist: QRow[]; qMore: string | null; workNote: string | null;
  cap: string; vsw: boolean; bound: { ins: BoundItem[]; outs: BoundItem[] };
  stage: { w: number; h: number }; graph: GraphView | null; files: FilesView | null; card: Placed | null;
  /** `intro`: the right column with nothing selected: the level, its counts (正在处理 n 个 counts the work read
   * whether or not 只看当前工作 is on) and the state lines (no observation yet). */
  det: DetailView | null; sem: SemLayer; intro: { name: string; count: string; lines: string[] };
  /** What this level's legend lists (`legend.tsx`): the line kinds it draws and how to read it. */
  legend: { back: boolean; decl: boolean; sem: boolean; read: string[] };
};

export type ViewHooks = { nav: Nav; sem: SemHooks };

/** The node the search hit opens: a module or group opens its own level; anything else the level it lives in. */
export function showOf(c: Ctx, set: Nav['set']): (id: string) => () => void {
  return (tid) => () => {
    const R = c.map.repo;
    if (R.dirById[tid]) { set({ aroot: WG, view: 'dir', asel: tid, hover: null, hoverE: null }); return; }
    const t = R.byId[tid]; if (!t) return;
    const par = t.parent ? R.byId[t.parent] : undefined;
    set({ aroot: par && par.kids.length ? par.id : 'SYS', asel: tid, hover: null, hoverE: null, view: 'sem' });
  };
}
export function showHit(c: Ctx, nav: Nav, id: string): void {
  const n = c.map.node(id);
  if (n && (n.kind === 'module' || n.kind === 'group')) { nav.set({ aroot: id, asel: id, view: 'sem', hover: null, hoverE: null }); return; }
  nav.show(id)();
}

/** The level a valid `aroot` names (a node with children), else the project. */
export function levelOf(map: ArchMap, aroot: string): string {
  const n = map.repo.byId[aroot];
  return n && n.kids.length ? aroot : 'SYS';
}

export function buildView(c: Ctx, s: ArchUi, h: ViewHooks, canvasWidth?: number): ArchView {
  const set = h.nav.set; const R = c.map.repo; const byId = R.byId; const D = c.data;
  const lid = levelOf(c.map, s.aroot); const L = byId[lid]!;
  const view = lid === WG && s.view === 'dir' ? 'dir' : 'sem';
  /* `.ov-canvas` 的可用宽度（设计 px）交给布局做每行上限与居中舞台；页面还没量到宽度时沿用默认舞台。 */
  const lay = c.map.layout(lid, view, canvasWidth); const E = c.map.edges(lid, view);
  const nodeOf = (id: string) => c.map.node(id);
  /* selection: a node (anywhere; lit through its representative at this level), an edge of this level, or the level */
  const selEdge = s.asel && s.asel.indexOf('E|') === 0 ? s.asel : null;
  const selNode = !selEdge && s.asel && nodeOf(s.asel) ? s.asel : null;
  const repAt = (id: string | null): string | null => {
    if (!id) return null;
    if (view === 'dir') { if (R.dirById[id]) return id; return byId[id] && byId[id].kind === 'file' ? R.fileDir[id] || null : null; }
    if (R.dirById[id]) return null;
    const a = R.anc(id); return a[L.depth] === lid && a.length > L.depth + 1 ? a[L.depth + 1]! : null;
  };
  const selRep = repAt(selNode);
  const selE = selEdge && E.byId[selEdge] ? E.byId[selEdge] : null;
  const sem = semanticLayer(c, s, lid, repAt, h.sem);
  /* search: what architecture/find returned, highlighted as it is (a second name filter would be a second rule) */
  const q = s.q.trim().toLowerCase();
  const hits = q ? D.qlist.map((x) => nodeOf(x.id)).filter((n): n is ArchNode => n !== null) : [];
  const hitAnc: Record<string, boolean> = {};
  hits.forEach((x) => { R.anc(x.id).forEach((a) => { hitAnc[a] = true; }); const dir = R.fileDir[x.id]; if (dir) hitAnc[dir] = true; });
  const work = s.workOnly;
  let card: Placed | null = null; let graph: GraphView | null = null; let files: FilesView | null = null; let stage = { w: 1040, h: 400 };
  if (lay.mode === 'graph') {
    const g = graphView(c, s, h, { lid, L, view, lay, E, selRep, selNode, selE, hits, hitAnc, sem });
    graph = g.graph; card = g.card; stage = { w: lay.w, h: lay.h };
  } else {
    const ctx = { sel: selNode && byId[selNode] && byId[selNode].parent === lid ? selNode : null, selRoot: s.asel === lid, hitAnc, hasHits: hits.length > 0, work };
    const fr = fileRows(c, set, L, lay, ctx);
    const TX = 132; const TY = 24;
    files = { x: TX, y: TY, w: 600, cls: 'tree g-outline' + (ctx.sel || ctx.hasHits || work ? ' focus' : ''), rows: fr.rows, arcs: fr.arcs, now: ctx.sel };
    stage = { w: 1040, h: TY + fr.height + 40 };
    const below = (rowTop: number, hh: number, x: number) => ({ box: { x: TX + x, y: TY + rowTop, w: 16, h: hh }, side: 'below' as const });
    if (s.hover === lid) card = { ...nodeCard(c, lid, s.asel === lid ? '再点一次取消选中' : '点一下看这一组的详情'), ...below(0, 34, 0) };
    else if (s.hover && fr.top[s.hover] !== undefined) {
      const f = byId[s.hover]!;
      const inG = lay.edges.filter((e) => e.from === f.id).length; const byG = lay.edges.filter((e) => e.to === f.id).length;
      card = { ...nodeCard(c, s.hover, ctx.sel === s.hover ? '再点一次取消选中' : '点一下看详情和它在这一组里的引用',
        isCode(f.id) ? [{ k: '组内', v: '引用 ' + inG + ' 个 · 被 ' + byG + ' 个引用' }] : []), ...below(fr.top[s.hover]!, 28, 23) };
    }
  }
  /* detail */
  const deepen = { busy: s.deepenBusy, failed: s.deepenFailed };
  const det = selEdge ? edgeDetail(c, h.nav, selEdge, canvasWidth) : selNode && R.dirById[selNode] ? folderDetail(c, h.nav, selNode, canvasWidth) : selNode ? nodeDetail(c, h.nav, selNode, lid, deepen, canvasWidth) : null;
  /* crumbs of this level: the middle ones fold into “…” so the current one is always whole */
  const cr = crumbsOf(c, lid);
  const crumbItem = (x: ArchNode, last: boolean): Crumb => ({ name: x.name, aria: x.name, current: last,
    go: () => set({ aroot: x.id, view: x.id === WG ? s.view : 'sem', hover: null, hoverE: null }) });
  let crumbs = cr.map((x, ii) => crumbItem(x, ii === cr.length - 1));
  if (cr.length > 3) {
    const hid = cr.slice(1, cr.length - 2);
    crumbs = [crumbItem(cr[0]!, false), { name: '…', aria: '上面 ' + hid.length + ' 层：' + hid.map((x) => x.name).join(' / '), current: false,
      go: () => set({ aroot: hid[hid.length - 1]!.id, view: 'sem', hover: null, hoverE: null }) }, crumbItem(cr[cr.length - 2]!, false), crumbItem(cr[cr.length - 1]!, true)];
  }
  const cap = caption(c, lid, L, view, lay, E.list.length, E.cycles);
  const legend = { back: lay.mode === 'graph' && (lay.backCount > 0 || view === 'dir'), decl: E.list.some((e) => e.decl), sem: s.semOn,
    read: readLines(c, lid, L, view, lay, s.semOn) };
  /* references that leave this level */
  const EB = c.map.edges(lid, 'sem');
  const evidence = new Map<string, Set<string>>();
  for (const { from, to } of D.repo.fileReferences ?? []) {
    const a = R.anc(from); const b = R.anc(to);
    const out = a.includes(lid);
    if (out === b.includes(lid)) continue;
    const path = byId[from]!.path;
    for (const other of (out ? b : a)) {
      const key = String(out) + other;
      const paths = evidence.get(key) ?? new Set<string>();
      paths.add(path);
      evidence.set(key, paths);
    }
  }
  const bitem = (it: { lid: string; mine: string; other: string; n: number }, out: boolean): BoundItem => ({
    name: boundaryName(nodeOf(it.other)!.name, out, evidence.get(String(out) + it.other)),
    n: it.n ? fmt(it.n) + ' 条引用' : '引用次数未知',
    go: () => set({ aroot: it.other, view: 'sem', asel: 'E|' + it.lid + '|' + (out ? it.mine + '|' + it.other : it.other + '|' + it.mine), hover: null, hoverE: null }) });
  const bound = { ins: EB.bin.map((it) => bitem(it, false)), outs: EB.bout.map((it) => bitem(it, true)) };
  const qlist = D.qlist.map((x): QRow => {
    const n = nodeOf(x.id);
    return { name: x.name, path: x.path, sq: 'sq z8 ' + (n ? (n.kids.length ? archSq(n) : sqAt(n.st)) : 's-none'), go: () => showHit(c, h.nav, x.id) };
  });
  const workFiles = R.workCounts ? R.workCounts.files : R.work.length;
  const workMods: Record<string, boolean> = {}; R.work.forEach((f) => { const a = R.anc(f)[1]; if (a) workMods[a] = true; });
  const workModules = R.workCounts ? R.workCounts.modules : Object.keys(workMods).length;
  const intro = { name: L.name, count: lid === 'SYS' ? nodeCount(c, L) + (R.workCounts && workFiles ? ' · 正在处理 ' + workFiles + ' 个文件' : '') : countLine(c, L),
    lines: [] as string[] };
  let out: ArchView = {
    lid, view, crumbs, firstHit: D.qlist[0]?.id ?? (hits[0]?.id ?? null),
    qNote: q ? D.qNote : '', qlist, qMore: D.hasQMore ? D.qMore : null,
    workNote: work ? (workFiles || workModules ? '当前工作涉及 ' + workModules + ' 个模块、' + workFiles + ' 个文件，其余变淡' : '当前没有正在处理的文件') : null,
    cap, vsw: lid === WG, bound, stage, graph, files, card, det, sem, intro, legend,
  };
  if (D.empty === 'no_catalog') {
    out = { ...out, graph: null, files: null, bound: { ins: [], outs: [] }, cap: '还没有采用的架构图', intro: { name: '还没有采用的架构图', count: '', lines: [] }, vsw: false };
  } else if (D.empty === 'no_observation') {
    out = { ...out, cap: out.cap + ' · 还没有观测结果', intro: { ...intro, lines: ['还没有观测结果'] } };
  }

  return out;
}

type GraphArgs = {
  lid: string; L: ArchNode; view: 'sem' | 'dir'; lay: GraphLayout; E: ReturnType<ArchMap['edges']>; selRep: string | null; selNode: string | null;
  selE: LevelEdge | null; hits: ArchNode[]; hitAnc: Record<string, boolean>; sem: SemLayer;
};

function graphView(c: Ctx, s: ArchUi, h: ViewHooks, a: GraphArgs): { graph: GraphView; card: Placed | null } {
  const { lid, L, view, lay, E, selRep, selNode, selE, hits, hitAnc, sem } = a;
  const set = h.nav.set; const R = c.map.repo; const sd = c.data.semantic; const work = s.workOnly;
  const nodeOf = (id: string) => c.map.node(id)!;
  const hovRep = s.hover && lay.pos[s.hover] ? s.hover : null;
  const focusIds = [selRep, hovRep].filter((x, ii, arr): x is string => !!x && arr.indexOf(x) === ii);
  const drawnDefault: Record<string, boolean> = {}; lay.paths.forEach((p) => { drawnDefault[p.id] = true; });
  const extraEdges = E.list.filter((e) => !drawnDefault[e.id] && edgeKindOf(lay, e) !== 'none' && (focusIds.indexOf(e.from) >= 0 || focusIds.indexOf(e.to) >= 0 || (selE && selE.id === e.id)));
  const ex = extraEdges.length ? c.map.extra(lay, extraEdges) : { paths: [], labels: {} };
  const exSem = sem.edges.length ? c.map.extra(lay, sem.edges, (e) => e.semText ?? '') : { paths: [], labels: {} };
  const semLines: EdgeView[] = exSem.paths.map((p) => ({ key: p.id, cls: p.e.semCls!
    /* 2.2 甲: with 只看当前工作 on, only a line whose BOTH ends are off the work fades. */
    + (work && !R.onWork.has(p.e.from) && !R.onWork.has(p.e.to) ? ' is-dim' : ''), x: p.box.x, y: p.box.y, w: p.box.w, h: p.box.h, d: p.box.d, head: p.box.head }));
  const allLinks = sd ? sd.links : [];
  const semLabels: SemLabelView[] = exSem.paths.filter((p) => exSem.labels[p.id]).map((p) => {
    const l = exSem.labels[p.id]!; const e = p.e;
    const pair = e.semPairKey ? sem.pairs.find((row) => row.key === e.semPairKey) ?? null : null;
    const pairRows = pair ? pair.noteIds.map((id) => allLinks.find((row) => row.noteId === id)).filter((r): r is NonNullable<typeof r> => !!r) : [];
    const one = e.semLinkId ? allLinks.find((row) => row.noteId === e.semLinkId) : undefined;
    return { key: p.id, pairKey: e.semPairKey || null, cls: 'ov-count ov-sem-label' + (e.semCls!.indexOf('is-inelig') >= 0 ? ' is-inelig' : '') + (e.semGap ? ' is-gap' : ''),
      x: l.x, y: l.y, w: l.w, text: p.text, dot: e.semGap ? '' : pair ? semWorstDot(pairRows) : e.semDot ? e.semDot : one ? semDot(one) : '',
      pick: () => { if (e.semPairKey) set({ semPair: e.semPairKey, semPick: null, semFlow: null, semError: '' }); else if (e.semLinkId) set({ semPick: e.semLinkId, semPair: null, semFlow: null, semError: '' }); },
      hover: () => { if (e.semPairKey) set({ semHover: e.semPairKey }); }, leave: () => set({ semHover: null }) };
  });
  const allPaths = lay.paths.concat(ex.paths); const allLabels = { ...lay.labels, ...ex.labels };
  /* focus: the selection, its edges and neighbours stay; search hits keep their fill */
  const lit: Record<string, boolean> = {}; const litE: Record<string, boolean> = {};
  if (selRep) { lit[selRep] = true; E.list.forEach((e) => { if (edgeKindOf(lay, e) !== 'none' && (e.from === selRep || e.to === selRep)) { litE[e.id] = true; lit[e.from] = true; lit[e.to] = true; } }); }
  if (selE) { litE[selE.id] = true; lit[selE.from] = true; lit[selE.to] = true; }
  const hl: Record<string, boolean> = {}; if (hovRep) E.list.forEach((e) => { if (e.from === hovRep || e.to === hovRep) hl[e.id] = true; });
  if (s.hoverE) hl[s.hoverE] = true;
  const anyLit = Object.keys(lit).length > 0;
  const focus = anyLit || hits.length > 0;
  const nodeDim = (id: string) => (focus && !lit[id] && !hitAnc[id]) || (work && !R.onWork.has(id));
  const edgeDim = (e: LevelEdge) => (focus && !litE[e.id] && !(hits.length && hitAnc[e.from] && hitAnc[e.to] && !anyLit)) || (work && !(R.onWork.has(e.from) && R.onWork.has(e.to)));
  const nodes = lay.order.map((id): NodeView => {
    const n = nodeOf(id); const p = lay.pos[id]!; const z = lay.size[id]!;
    const kids = n.kids.slice(0, 36);
    const cells = kids.map((k, j): CellView => ({ id: k.id,
      cls: 'cc' + (j % 12 === 11 || j === kids.length - 1 ? ' last' : '') + ((hits.length && !hitAnc[k.id]) || (work && !R.onWork.has(k.id)) ? ' dim' : '') + (k.id === selNode ? ' is-sel' : ''),
      sq: 'sq ' + (k.kids.length ? archSq(k) : sqAt(k.st)), tip: tip(c, k),
      pick: n.kind === 'folder' ? () => set({ view: 'sem', aroot: k.parent!, asel: k.id, hover: null, hoverE: null }) : () => set({ aroot: n.id, asel: k.id, hover: null, hoverE: null }),
      hover: () => set({ hover: k.id }) }));
    const rows: CellView[][] = []; for (let r = 0; r < cells.length; r += 12) rows.push(cells.slice(r, r + 12));
    const ioLine = lay.dense && lay.band.indexOf(id) < 0;
    const refs = ioLine ? nodeRefs(c, id, lid, view, lay) : null;
    const flowCls = sem.flow ? (sem.flowNodes[id] ? ' lit' : ' dim') : '';
    const fm = sem.flowMark[id]; const fi = sem.flowMarkIn[id];
    return { id, cls: 'ov-node' + (nodeDim(id) ? ' dim' : '') + (selRep === id ? ' is-sel' : lit[id] ? ' lit' : '') + flowCls,
      x: p.x, y: p.y, w: p.w, h: z.h, sq: 'sq z14 ' + archSq(n), name: n.name,
      /* item 6: a picked flow replaces the count with only the short step sentence */
      cnt: sem.flow && (fm || fi) ? [fm ? '第 ' + fm.join('、') + ' 步' : '', fi ? '第 ' + fi.join('、') + ' 步在模块内部' : ''].filter(Boolean).join(' · ')
        : nodeCount(c, n) + (sem.contacts[id] ? ' · 联系 ' + fmt(sem.contacts[id]!) : ''),
      on: selRep === id, io: refs ? refs.io : null,
      rows, stemTop: -(ioLine ? 45 : 27), stemH: (ioLine ? 50 : 32) + (Math.max(1, rows.length) - 1) * 20,
      more: z.more ? '另 ' + (n.kids.length - 36) + ' 个，进入这一层看全部' : null,
      pick: () => set({ asel: s.asel === id ? null : id, hover: null, hoverE: null }), hover: () => set({ hover: id }) };
  });
  const shown = allPaths.filter((p) => p.e && edgeKindOf(lay, p.e) !== 'none');
  const edges = shown.map((p) => {
    const e = p.e; const lt = !!litE[p.id];
    return { key: p.id, cls: 'ov-edge' + (edgeKindOf(lay, e) === 'back' ? ' back' : '') + (e.decl ? ' decl' : '') + (lt ? ' lit' : hl[p.id] ? ' hl' : edgeDim(e) || semLines.length > 0 ? ' dim' : ''),
      x: p.box.x, y: p.box.y, w: p.box.w, h: p.box.h, d: p.box.d, head: p.box.head, lit: lt || !!hl[p.id] };
  }).sort((x, y) => (x.lit ? 1 : 0) - (y.lit ? 1 : 0));
  const counts: CountView[] = semLines.length > 0 ? [] : shown.filter((p) => allLabels[p.id]).map((p) => {
    const e = p.e; const l = allLabels[p.id]!;
    return { id: p.id, cls: 'ov-count' + (edgeKindOf(lay, e) === 'back' ? ' back' : '') + (litE[p.id] ? ' lit' : hl[p.id] ? ' hl' : edgeDim(e) ? ' dim' : ''), x: l.x, y: l.y,
      text: p.text, tip: edgeName(c, e) + '，' + (e.decl ? '声明了但没有引用' : edgeWord(e)),
      pick: () => set({ asel: s.asel === p.id ? null : p.id, hover: null, hoverE: null }), hover: () => set({ hoverE: p.id }) };
  });
  const head = { x: lay.head.x, y: lay.head.y, cls: 'ov-top' + (s.asel === lid ? ' is-sel' : ''), sq: 'sq z14 ' + archSq(L),
    name: L.name + (view === 'dir' ? '（按文件夹观测）' : ''), cnt: nodeCount(c, L),
    on: s.asel === lid, pick: () => set({ asel: s.asel === lid ? null : lid, hover: null, hoverE: null }), hover: () => set({ hover: lid }) };
  /* hover card: beside the hovered element, never over it (`HoverCard` turns it to the side with room) */
  const beside = (x: number, y: number, w: number, hh: number) => ({ box: { x, y, w, h: hh }, side: 'beside' as const });
  const hint = (id: string) => (s.asel === id ? '再点一次取消选中' : nodeOf(id).kind === 'folder' ? '点一下看这个目录的引用和循环' : lay.dense ? '点一下保留它的连线和详情' : '点一下看详情')
    + (nodeOf(id).kind === 'folder' ? ' · 点小格子回到语义分组' : nodeOf(id).kids.length ? ' · 点分支上的小格子进入下一层' : '');
  const extraRows = (id: string) => {
    if (nodeOf(id).kind === 'folder') return [];
    const rf = nodeRefs(c, id, lid, view, lay); const rows: Array<{ k: string; v: string }> = [];
    if (lay.dense) rows.push({ k: '引用', v: rf.io });
    return rows;
  };
  let card: Placed | null = null;
  if (s.semHover && sd) {
    const pair = sem.pairs.find((row) => row.key === s.semHover); const label = semLabels.find((row) => row.pairKey === s.semHover);
    if (pair && label) card = { ...semCardOf(c, sd, pair), ...beside(label.x, label.y - 4, label.w, 20) };
  }
  if (card) {
    /* already placed by the semantic hover */
  } else if (s.hoverE && allLabels[s.hoverE] && E.byId[s.hoverE]) {
    const l = allLabels[s.hoverE]!;
    card = { ...edgeCard(c, E.byId[s.hoverE]!), ...beside(l.x, l.y - 4, l.w, 20) };
  } else if (s.hover === lid) {
    card = { ...nodeCard(c, lid, s.asel === lid ? '再点一次取消选中' : '点一下看这一层的详情'), box: { x: lay.head.x, y: lay.head.y, w: 16, h: 34 }, side: 'below' };
  } else if (s.hover && lay.pos[s.hover]) {
    const p = lay.pos[s.hover]!;
    card = { ...nodeCard(c, s.hover, hint(s.hover), extraRows(s.hover)), ...beside(p.x, p.y, p.w, lay.size[s.hover]!.h) };
  } else if (s.hover && c.map.node(s.hover)) {
    const hn = nodeOf(s.hover);
    const hostId = view === 'dir' ? R.fileDir[s.hover] : hn.parent;
    const host = hostId ? lay.pos[hostId] : undefined;
    const j = host ? nodeOf(hostId!).kids.indexOf(hn) : -1;
    if (host && j >= 0 && j < 36) {
      const sy = host.y + 10 + 38 + (lay.dense && lay.band.indexOf(hostId!) < 0 ? 18 : 0) + 6 + Math.floor(j / 12) * 20;
      card = { ...nodeCard(c, s.hover, view === 'dir' ? '点一下回到语义分组，进入它所在的分组' : '点一下进入 ' + nodeOf(hostId!).name + ' 并选中它'), ...beside(host.x, sy - 6, host.w, 20) };
    }
  }
  const now = selRep ?? lay.order.find((id) => R.onWork.has(id)) ?? null;
  return { graph: { boxes: lay.boxes, head, edges, nodes, counts, semLines, semLabels, now }, card };
}

/** The files level: the group's head and its files in reference order; a selected file's references as arcs. */
function fileRows(c: Ctx, set: Nav['set'], L: ArchNode, lay: FilesLayout,
  ctx: { sel: string | null; selRoot: boolean; hitAnc: Record<string, boolean>; hasHits: boolean; work: boolean }) {
  const R = c.map.repo; const W = c.data.words;
  const sel = ctx.sel; const rel: Record<string, boolean> = {};
  if (sel) lay.edges.forEach((e) => { if (e.from === sel) rel[e.to] = true; if (e.to === sel) rel[e.from] = true; });
  /* A18: the fold row stays in place but cannot know which files are unchanged; every file is listed, and the row says
     so in quiet words (polish 121-178 package 3: not 还没接通, which reads like a broken connection) */
  const items: Array<{ id: string } | { fold: string }> = lay.order.map((id) => ({ id }));
  items.push({ fold: L.id + ':data' });
  const rows: FileRowView[] = []; const top: Record<string, number> = {}; let y = 0;
  const anyLit = items.some((it) => 'id' in it && it.id === sel);
  const focus = !!sel || ctx.hasHits || ctx.work;
  const bright = (id: string) => (!sel || id === sel || rel[id]) && (!ctx.hasHits || ctx.hitAnc[id]) && (!ctx.work || R.onWork.has(id));
  rows.push({ id: L.id, cls: 'tr ln root' + (ctx.selRoot ? ' is-sel' : ''), elb: 'e none', nb: 'nb' + (ctx.selRoot ? ' is-sel' : ''), nc: 'nc stem' + (anyLit ? ' lit' : ''),
    sq: 'sq ' + archSq(L), name: L.name, why: '', sum: nodeCount(c, L), ex: null, on: ctx.selRoot,
    pick: () => set({ asel: ctx.selRoot ? null : L.id, hover: null }), hover: () => set({ hover: L.id }) });
  top[L.id] = 0; y += 34;
  let selIdx = -1; items.forEach((it, ii) => { if ('id' in it && it.id === sel) selIdx = ii; });
  items.forEach((it, ii) => {
    const elb = 'e ' + (ii === items.length - 1 ? 'end' : 'mid') + (ii === selIdx ? ' in' : '') + (ii < selIdx ? ' thru' : '');
    if ('fold' in it) {
      rows.push({ id: it.fold, cls: 'tr ln fold' + (focus ? ' dim' : ''), elb, nb: 'nb', nc: 'nc', sq: 'sq s-none', name: '这一组的文件都列在上面', why: '', sum: '',
        ex: false, on: null, pick: () => undefined, hover: () => set({ hover: null }) });
      y += 28; return;
    }
    const f = R.byId[it.id]!; const isSel = it.id === sel;
    const why = isSel && f.st !== 'none' ? [W[f.st], changeText(c, f, false)].filter(Boolean).join(' · ') : '';
    rows.push({ id: f.id, cls: 'tr ln leaf' + (focus && !bright(f.id) ? ' dim' : '') + (isSel ? ' is-sel on' : ''), elb, nb: 'nb' + (isSel ? ' is-sel' : ''), nc: 'nc',
      sq: 'sq ' + sqAt(f.st), name: f.name, why, sum: '', ex: null, on: isSel,
      pick: () => set({ asel: isSel ? null : f.id, hover: null }), hover: () => set({ hover: f.id }) });
    top[f.id] = y; y += 28;
  });
  const arcs: Array<{ d: string; head: string }> = [];
  if (sel && top[sel] !== undefined) {
    lay.edges.forEach((e) => {
      if (e.from !== sel && e.to !== sel) return;
      if (top[e.from] === undefined || top[e.to] === undefined) return;
      arcs.push(arcPath(top[e.from]! + 14, top[e.to]! + 14));
    });
  }
  return { rows, arcs, height: y, top };
}

/** The caption: what this level shows, in one line (polish 121-178 package 3: how it is drawn is the legend's). */
function caption(c: Ctx, lid: string, L: ArchNode, view: 'sem' | 'dir', lay: GraphLayout | FilesLayout, edgeCount: number, cycles: number): string {
  const R = c.map.repo;
  const cyc = /^src\//.test(L.path || '') || lid === 'SYS' || L.kind === 'group' ? c.map.cycleSentence(lid, () => (lid === 'SYS' ? R.code : filesUnder(L))) : '';
  const join = (arr: string[]) => arr.filter(Boolean).join(' · ').replace(/） · /g, '）· ');
  if (lid === 'SYS') {
    return join([L.name, fmt(L.leaves) + ' 个文件', L.kids.filter((k) => k.kind === 'module').length + ' 个模块', L.kids.filter((k) => k.kind === 'band').length + ' 个支撑目录', cyc]);
  }
  if (lay.mode === 'files') return join([L.name, fmt(L.kids.length) + ' 个文件', lay.edges.length ? '组内 ' + lay.edges.length + ' 条引用' : '', cyc]);
  if (view === 'dir') {
    return join(['WorkGraph 按文件夹观测', R.wgDirs.length + ' 个目录', edgeCount + ' 条目录之间的引用，其中 ' + lay.backCount + ' 条逆着分层方向，构成观测到的循环（' + cycles + ' 个基本循环）']);
  }
  const kidsN = L.kids.filter((k) => k.kind !== 'loose').length;
  const unit = L.kids[0] && L.kids[0].kind === 'group' ? (lid === WG ? '子模块' : '分组') : '子目录';
  return join([L.name, fmt(L.leaves) + ' 个文件', kidsN + ' 个' + unit, cyc]);
}

/** How to read this level (the legend's 怎么读, polish 121-178 package 3): what it is drawn from and the rules it uses. */
function readLines(c: Ctx, lid: string, L: ArchNode, view: 'sem' | 'dir', lay: GraphLayout | FilesLayout, semOn: boolean): string[] {
  const lines: string[] = [];
  if (lay.mode === 'files') {
    lines.push(lay.edges.length ? '按引用排序：上面的文件引用下面的。选中一个文件，左侧的弧线画出它在这一组里的引用；详情里列出它和别的分组之间的引用。'
      : isCode(L.kids[0]!.id) ? '这一组的文件之间没有引用；选中一个文件，详情里列出它引用了哪些文件。' : '这里没有代码，只列文件名。');
  } else if (view === 'dir') lines.push('按文件夹观测：节点是目录，虚线是按目录分组时才出现的循环（由已取边自算），所以循环来自目录分组，不来自代码本身。');
  else {
    lines.push((lid === 'SYS' || L.kids[0]?.kind === 'group' ? '分组是架构目录声明的模块和包含关系' : '分组是目录') + '；连线是代码里观察到的引用。');
    lines.push('从上到下按依赖分层：上面的引用下面的。箭头指向被引用的一方，数字是引用处数，标在箭头旁。'
      + (lay.dense ? '这一层的引用较多，默认只画依赖主干：A 经 B 已能走到 C 时，A → C 不重复画。悬停节点时画出它的全部连线，点一下保留。' : ''));
    if (lay.backCount) lines.push(lay.backCount + ' 条引用逆着分层方向，构成观测到的循环，选中节点时画出。');
    if (lid === WG) lines.push('分组按架构目录的声明子模块和接口路径：每个文件放进最长合法声明路径对应的子模块，不管现在在哪个目录。切到“按文件夹观测”可以对照按目录分组时出现的循环。');
  }
  if (semOn) lines.push('语义联系是 Agent 写下的理解，不当作代码依赖。开着联系层画线时，引用线变淡、引用数不显示；核对只说明写下的代码位置还在，不证明运行时真这样走。');
  lines.push((c.data.hasGoal ? '格子的颜色是当前目标的任务状态，任务还没开始时是空心的；收起的一组显示其中最紧急的状态。' : '')
    + '悬停看信息卡，点一下看详情；点节点分支上的小格子进入下一层，顶上的路径回到上一层。按住空白处拖动画布。');
  return lines;
}


export function boundaryName(module: string, out: boolean, sources?: Set<string>): string {
  const files = sources?.size ? [...sources].slice(0, 4).join('、') + (sources.size > 4 ? '等 ' + sources.size + ' 个文件' : '') : '';
  if (out) return (files || '本层') + ' 引用 ' + module;
  return module + (files ? ' 中的 ' + files : '') + ' 引用本层';
}
