import { flatOutline } from './flat-outline.js';
import { flatTree } from './flat-tree.js';
import { focusTree } from './focus-tree.js';
import { cardBox, posMap, type CardBox, type NodePos } from './positions.js';
import { panelTextWidth, taskRestLine } from './rest-line.js';
import { sqClassOf } from './state.js';
import type { MapNode, MapSource, MapTree } from './tree.js';
import type { FlatMap, MapRow, MapRowOptions } from './rows.js';

/**
 * The right panel's map thumbnail. `tree`: the task tree re-laid out to fit
 * the panel, falling back to `focus` (the paths to the selection and the most
 * urgent work) when it is more than one and a half panels tall. `kept`: a board
 * that draws its own task tree on purpose (Goals' shared-file tasks, Plan's
 * goal → stage → task) keeps its rows. `outline` and the architecture map
 * (`off`) keep their rows and do not pan.
 */
export type ThumbMode = 'tree' | 'focus' | 'kept' | 'outline' | 'off';

export type ThumbInput<S extends MapSource> = {
  map: 'task' | 'arch';
  view: 'tree' | 'outline' | 'kept';
  rows: MapRowOptions<S>;
  /** The rows to draw as they are (outline, kept, the architecture map; laid out from `rows` when absent). The task tree is always re-laid out. */
  flat?: FlatMap<S>;
  /** The groups the person opened or closed (true / false). */
  userOpen: Readonly<Record<string, boolean>>;
  viewW?: number;
  viewH?: number;
};

export type ThumbLayout<S extends MapSource> = {
  flat: FlatMap<S>;
  mode: ThumbMode;
  pans: boolean;
  /** focus: the urgent tasks drawn, of all the urgent tasks. */
  shown: number;
  total: number;
  pos: Map<string, NodePos>;
  /** The rows' estimated width and the tree's height, in px. */
  width: number;
  height: number;
};

const URGENT = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'];
const CJK = /[　-鿿＀-￯]/;
const leaf = (n: MapNode<MapSource>): boolean => n.kids.length === 0;

export function thumbLayout<S extends MapSource>(input: ThumbInput<S>): ThumbLayout<S> {
  const o = input.rows;
  const { byId } = o.tree;
  const root = o.root;
  const mode0: ThumbMode = input.map === 'arch' ? 'off' : input.view;
  const viewW = Math.max(200, input.viewW || 448);
  const viewH = Math.max(240, input.viewH || 760);
  let mode: ThumbMode = mode0;
  let shown = 0;
  let total = 0;
  let flat = input.flat;
  if (mode0 === 'tree') {
    /* the approved default is the root open and everything below folded onto combs; a group you opened also opens its
       children that hold groups, so a click shows up to 3 more levels under it */
    const up = input.userOpen;
    flat = flatTree({
      ...o, variant: 'thumb',
      isOpen: (n) => o.isOpen(n) || (n.parent !== null && n.parent !== root.id && up[n.parent] === true && up[n.id] !== false
        && n.kids.some((k) => k.kids.length > 0)),
    });
    if (flat.height > viewH * 1.5) {
      /* the paths to the selection (and its children) and to the most urgent work, as many as one panel holds */
      const work: MapNode<S>[] = [];
      const walk = (n: MapNode<S>): void => { if (leaf(n)) { if (URGENT.includes(n.st)) work.push(n); } else n.kids.forEach(walk); };
      walk(root);
      work.sort((a, b) => URGENT.indexOf(a.st) - URGENT.indexOf(b.st));
      const onPath = new Set([root.id]);
      let est = 34;
      const add = (id: string, force: boolean): boolean => {
        const chain: MapNode<S>[] = [];
        for (let n = byId.get(id); n !== undefined && !onPath.has(n.id); n = n.parent === null ? undefined : byId.get(n.parent)) chain.push(n);
        const cost = chain.reduce((a, x) => a + (leaf(x) ? 28 : 36), 0);
        if (!force && est + cost > viewH) return false;
        chain.forEach((x) => onPath.add(x.id));
        est += cost;
        return true;
      };
      const sel = o.sel === null ? undefined : byId.get(o.sel);
      if (sel !== undefined && sel !== root) { add(sel.id, true); sel.kids.forEach((k) => add(k.id, true)); }
      work.forEach((t) => { if (onPath.has(t.id) || add(t.id, false)) shown += 1; });
      total = work.length;
      const room = (n: MapNode<S>, depth: number, rest: readonly MapNode<S>[]): number =>
        viewW - depth * 22 - 22 - rest.length * 12 - 12 - panelTextWidth(n.name) - 14;
      flat = focusTree({ ...o, onPath, restLine: (rest, hasPath, n, depth) => taskRestLine(rest, hasPath, room(n, depth, rest)) });
      mode = 'focus';
    }
  }
  const drawn = flat ?? (mode0 === 'outline' ? flatOutline(o) : flatTree(o));
  const rows = mode === 'off' ? drawn.rows : drawn.rows.map((r) => thumbSquares(r, mode === 'tree'));
  const out = { ...drawn, rows };
  return {
    flat: out, mode, pans: mode === 'tree' || mode === 'focus' || mode === 'kept', shown, total,
    pos: posMap(out, mode === 'outline'),
    width: Math.ceil(rows.reduce((a, r) => Math.max(a, rowWidth(r)), 0)), height: Math.ceil(out.height),
  };
}

/**
 * A task's own square is hollow until it starts; in the tree, a comb square
 * that holds more levels and a closed group that can open say so (`tp-more`:
 * kit's stub under the square, the chevron stays).
 */
function thumbSquares<S extends MapSource>(r: MapRow<S>, tree: boolean): MapRow<S> {
  if (r.kind === 'fold') return r;
  const sq = leaf(r.node) ? 'sq ' + sqClassOf(r.node.st) : r.sq;
  if (r.kind === 'branch') {
    return {
      ...r, sq, lb: tree && r.canOpen && !r.open ? r.lb + ' tp-more' : r.lb,
      comb: r.comb.map((k) => (leaf(k.node) ? { ...k, sq: 'sq ' + sqClassOf(k.node.st) } : tree ? { ...k, cls: k.cls + ' tp-more' } : k)),
    };
  }
  const kids = r.node.kids.slice(0, 8);
  return { ...r, sq, strip: r.strip.map((q, i) => { const k = kids[i]; return k !== undefined && leaf(k) ? 'sq z8 ' + sqClassOf(k.st) : q; }) };
}

/**
 * A row's width with its labels uncut, calibrated on the rendered rows of
 * Main, Plan and Goals (estimate − measured −4 … +7 px): CJK 1 em, a space
 * .28 em, the rest .52 em. A branch row = gutters and elbow + its comb (pitch
 * 18, 12 when mini) + the label (padding 12, the name, 8 + each count, 20 for
 * the chevron; 13px on the root row); a named row = gutters + 96 + the name
 * at 13px + its reason, strip and count.
 */
function rowWidth(r: MapRow<MapSource>): number {
  const tw = (t: string, px: number): number => [...t].reduce((a, ch) => a + (CJK.test(ch) ? px : ch === ' ' ? px * 0.28 : px * 0.52), 0);
  if (r.kind !== 'branch') {
    return r.depth * 22 + 96 + tw(r.name, 13) + (r.why !== '' ? 8 + tw(r.why, 12) : 0) + (r.strip.length > 0 ? r.strip.length * 10 + 10 : 0)
      + Math.max(0, tw(r.a, 12) - 34);
  }
  const fs = r.type === 'root' ? 13 : 12;
  const n = r.comb.length;
  return r.depth * 22 + 22 + (n > 0 ? n * (r.mini ? 12 : 18) + (r.type === 'root' ? 4 : 6) : 4) + 12 + tw(r.name, fs)
    + (r.a !== '' ? 8 + tw(r.a, fs) : 0) + (r.b !== '' ? 8 + tw(r.b, fs) : 0) + (r.canOpen ? 20 : 0);
}

/** The panel's measured box, when it was measured with the same detail state. */
export type ThumbBox = { w: number; h: number; det: boolean };

/** The thumbnail's visible size: the measured box, else the panel size less the detail. */
export function thumbViewport(
  box: ThumbBox | null, view: { viewW?: number; viewH?: number; hasDetail: boolean; detailH?: number },
): { w: number; h: number } {
  if (box !== null && box.det === view.hasDetail) return { w: box.w, h: box.h };
  return { w: Math.max(200, view.viewW || 448), h: Math.max(160, Math.max(240, view.viewH || 760) - (view.hasDetail ? view.detailH || 330 : 0)) };
}

/** How far the tree may move up and left (both ≤ 0). */
export function panLimits(width: number, height: number, vw: number, vh: number): { x: number; y: number } {
  return { x: Math.min(0, Math.round(vw - width - 12)), y: Math.min(0, Math.round(vh - height - 16)) };
}

export function clampPan(v: number, lo: number): number {
  return Math.max(lo, Math.min(0, Math.round(v)));
}

/** The pan the person left, with the selection it was made with. */
export type ThumbPan = { x: number; y: number; at: string | null };

/**
 * Where the tree sits in the viewport: the person's pan, clamped; a selection
 * made elsewhere (the conversation, a search hit, a card) is scrolled into view.
 */
export function thumbOffset<S extends MapSource>(
  layout: ThumbLayout<S>, pan: ThumbPan | null, sel: string | null, vp: { w: number; h: number },
): { x: number; y: number; canPan: boolean; cls: string } {
  const L = panLimits(layout.width, layout.height, vp.w, vp.h);
  const p0 = pan ?? { x: 0, y: 0, at: null };
  const x = layout.pans ? clampPan(p0.x, L.x) : 0;
  let y = layout.pans ? clampPan(p0.y, L.y) : 0;
  if (layout.pans && sel !== null && p0.at !== sel) {
    const rows = layout.flat.rows;
    const r = rows.find((q) => q.id === sel) ?? rows.find((q) => q.kind === 'branch' && q.comb.some((k) => k.id === sel));
    if (r !== undefined && (r.top + y < 0 || r.top + r.h + y > vp.h)) y = clampPan(-(r.top - 24), L.y);
  }
  const canPan = layout.pans && (L.x < 0 || L.y < 0);
  /* is-task: kit §18.5 dims a task map's dimmed group square further than a task's */
  const cls = 'tp-view' + (layout.mode !== 'off' ? ' is-task' : '') + (layout.pans ? ' is-pan' : '') + (canPan ? ' can-pan' : '');
  return { x, y, canPan, cls };
}

export type ThumbBar = { show: boolean; cls: 'tp-hint' | 'tp-note'; isNote: boolean; canBack: boolean; text: string; tip: string };

/** The quiet line above the tree: 树放不下 when it is cut to the urgent part, and 回到起点 once the tree moved or a group
 * was opened. */
export function thumbBar<S extends MapSource>(
  layout: ThumbLayout<S>, at: { x: number; y: number; canPan: boolean }, sel: string | null,
  userOpen: Readonly<Record<string, boolean>>, tree: MapTree<S>,
): ThumbBar {
  if (!layout.pans) return { show: false, cls: 'tp-hint', isNote: false, canBack: false, text: '', tip: '' };
  if (layout.mode === 'focus') {
    return {
      show: true, cls: 'tp-note', isNote: true, canBack: true,
      text: '树放不下：只画到' + (sel !== null ? '选中的和' : '') + '最紧要的 ' + layout.shown + ' 个任务，其余在小格子里',
      tip: (layout.total > layout.shown ? '共 ' + layout.total + ' 个任务在进行或要处理；' : '') + '分支上的小格子是其余的节点，悬停看名字和状态；整棵树在大窗格里看',
    };
  }
  /* how to read and move the tree is the legend's (polish 121-178 package 3, M8): the line is only 回到起点 */
  const canBack = at.x !== 0 || at.y !== 0 || Object.entries(userOpen).some(([id, v]) => v && tree.byId.has(id));
  return { show: canBack, cls: 'tp-hint', isNote: false, canBack, text: '', tip: '' };
}

/**
 * Where the hovered node's card anchors in the viewport (a panning map adds its offset; `FloatingCard` keeps the card
 * on screen), and, on a panning map, the hint of a comb square that holds more levels (a click opens it). Null: the
 * node is not drawn.
 */
export function thumbCardAt<S extends MapSource>(
  layout: ThumbLayout<S>, hover: string, at: { x: number; y: number },
): { box: CardBox; hint: string | null } | null {
  const p = layout.pos.get(hover);
  if (p === undefined) return null;
  if (!layout.pans) return { box: cardBox(p), hint: null };
  const rows = layout.flat.rows;
  const host = rows.some((r) => r.id === hover) ? undefined : rows.find((r) => r.kind === 'branch' && r.comb.some((k) => k.id === hover));
  const k = host?.kind === 'branch' ? host.comb.find((q) => q.id === hover) : undefined;
  return { box: cardBox(p, at), hint: k !== undefined && /\btp-more\b/.test(k.cls) ? '点一下展开 · 双击固定 · 右键新标签打开' : null };
}

/** A search hit's square in the task map: hollow until it starts; null keeps the hit row's own. */
export function thumbHitSquare<S extends MapSource>(layout: ThumbLayout<S>, tree: MapTree<S>, hit: string): string | null {
  const n = tree.byId.get(hit);
  return layout.mode !== 'off' && n !== undefined && leaf(n) ? 'sq z8 ' + sqClassOf(n.st) : null;
}
