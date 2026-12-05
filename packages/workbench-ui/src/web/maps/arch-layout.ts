/**
 * The full architecture page's level layout (ArchOverview.dc.html :1299-1771, data side only): the layered graph of a
 * level's children (`graphLayout`: semantic boxes, longest-path layers, barycentre x, edge lanes and ports, routed
 * orthogonal paths with rounded turns, count labels kept off lines and nodes), the file list of a level whose
 * children are files (`filesLayout`), the lines drawn on demand (`ArchMap.extra`) and the file arcs (`arcPath`).
 * Every number is the board's, so the page draws the same picture. `ArchMap` keeps the board's per-read caches.
 */
import type { ArchRepoModel } from '../view-model/arch-overview.js';
import { cycleText, levelEdges, repoFromData, type ArchNode, type ArchRepo, type EdgeKind, type LevelEdge, type LevelEdges } from './arch-repo.js';
import { fmtCount } from '../view-model/text.js';

export type SpecRow = { ids: string[]; box: string | null; band?: boolean; grid?: boolean };
export type NodeSize = { w: number; h: number; rows: number; more: boolean };
export type NodePos = { id: string; x: number; y: number; w: number; h: number; row: number; cx: number };
type Seg = { x1: number; x2: number; lo: number; hi: number; track: number };
type Bundle = { key: string; list: EdgeInfo[]; back: boolean; tb: boolean; sb: boolean; lo: number; hi: number; x: number };
type EdgeInfo = {
  e: LevelEdge; a: NodePos; b: NodePos; kind: 'adj' | 'lane' | 'back' | 'side'; back: boolean;
  tb?: boolean; sb?: boolean; B?: Bundle; ok?: string; ik?: string; sx?: number; tx?: number; sm?: Seg; se?: Seg; sn?: Seg;
};
type Gap = { exit: Seg[]; mid: Seg[]; entry: Seg[]; seen: Record<string, Seg>; ne: number; nm: number; nn: number };
export type EdgePlan = { info: EdgeInfo[]; bundles: Bundle[]; gaps: Map<number, Gap> };
export type EdgeBox = { x: number; y: number; w: number; h: number; d: string; head: string };
export type RoutedPath = { id: string; e: LevelEdge; kind: EdgeInfo['kind']; pts: Array<[number, number]>; back: boolean; box: EdgeBox; text: string };
export type LabelPos = { x: number; y: number; w: number };
type Rect = { x: number; y: number; w: number; h: number };
type Geo = { pos: Record<string, NodePos>; rowY: number[]; rowH: number[]; gapTop: Record<number, number>; gapH: Record<number, number>; EZ: number; NZ: number };

export type GraphLayout = {
  mode: 'graph'; key: string; view: 'sem' | 'dir'; spec: SpecRow[]; order: string[]; pos: Record<string, NodePos>;
  size: Record<string, NodeSize>; rowOf: Record<string, number>; geo: Geo; plan: EdgePlan;
  boxes: Array<{ name: string | null; x: number; y: number; w: number; h: number }>; head: { x: number; y: number };
  w: number; h: number; paths: RoutedPath[]; labels: Record<string, LabelPos>; rects: Rect[]; dense: boolean;
  band: string[]; fwdCount: number; backCount: number; skeletonCount: number;
  /** 这一层每条边的分层方向分类：只属于本布局，不写回共享的 `LevelEdges.list[i].kind`。 */
  edgeKind: Record<string, EdgeKind>;
};
export type FileEdge = { from: string; to: string; t: boolean };
export type FilesLayout = { mode: 'files'; key: string; order: string[]; edges: FileEdge[]; w: number };
export type LevelLayout = GraphLayout | FilesLayout;
export type ExtraRoute = { paths: RoutedPath[]; labels: Record<string, LabelPos> };

/** 一条边在某个布局里的分层方向：优先读该布局自己的 `edgeKind`（每个宽度缓存各自独立），
 *  兼容旧数据时再退回共享的 `e.kind`。 */
export const edgeKindOf = (lay: GraphLayout, e: LevelEdge): EdgeKind => lay.edgeKind[e.id] ?? e.kind ?? 'none';

const snap = (v: number) => Math.round(v - 0.5) + 0.5;
const r1 = (v: number) => Math.round(v * 10) / 10;

/** 布局缓存的规范宽度键：无有效宽度时沿用设计稿舞台（`'default'`），有效宽度时按 240px 下限取整。
 *  `ArchMap.layout` 的按宽度缓存、`GraphLayout.key`（按需线 `extra` 以它做缓存）与 16px 档位共用这一口径。 */
export const widthKeyOf = (canvasWidth?: number): string =>
  typeof canvasWidth === 'number' && Number.isFinite(canvasWidth) && canvasWidth > 0
    ? String(Math.max(240, Math.floor(canvasWidth))) : 'default';

/** The count on a line: 未用 for a declared-only edge, the references, or nothing (no label) without a count (polish
 * 121-178 package 3: no 还没接通 on the map). */
export const edgeText = (e: LevelEdge): string => (e.decl ? '未用' : e.noCount ? '' : fmtCount(e.n));

/** 一个节点的设计宽度（13px 设计 px，见 `nodeSize`）。 */
const NODE_W = 208;

export function nodeSize(n: ArchNode, io: boolean): NodeSize {
  const k = n.kids.length; const rows = Math.min(3, Math.ceil(k / 12)); const more = k > 36;
  return { w: NODE_W, h: 10 + 38 + (io ? 18 : 0) + (rows ? 6 + rows * 20 : 0) + (more ? 18 : 0) + 10, rows, more };
}

/**
 * 一层一行在当前画布宽度下放得下的节点上限（钳位在 1–4）。
 *
 * 节点宽 208px；普通行间距 64px、`band`/`grid` 行间距 24px；舞台左右各留 24px，
 * 有套框时左侧还要 28px + 64px 标题列、右侧 28px。行内总宽加上这些留白必须 ≤ `canvasWidth`，
 * 首屏才不会横向溢出。未给有效的 `canvasWidth` 时沿用旧版固定 4 个，保证无参调用完全兼容。
 */
export function maxNodesPerRow(canvasWidth?: number, compactGap = false, hasBoxLabel = false): number {
  if (typeof canvasWidth !== 'number' || !Number.isFinite(canvasWidth) || canvasWidth <= 0) return 4;
  const gap = compactGap ? 24 : 64;
  const reserve = hasBoxLabel ? 168 : 104;
  let count = 4;
  while (count > 1 && NODE_W * count + gap * (count - 1) > canvasWidth - reserve) count -= 1;
  return count;
}

/** Longest-path layers from the dependents down. Cycles are broken where the fewest references run against the main
 * direction (a weighted Eades ordering), so the few references that close a cycle point upwards. */
export function lpLayers(ids: string[], edges: ReadonlyArray<{ from: string; to: string; n?: number }>): Record<string, number> {
  const out: Record<string, string[]> = {}; const w: Record<string, number> = {}; ids.forEach((id) => { out[id] = []; });
  edges.forEach((e) => {
    if (!out[e.from] || out[e.to] === undefined || e.from === e.to) return;
    const k = e.from + '|' + e.to;
    if (w[k] === undefined) { w[k] = 0; out[e.from]!.push(e.to); }
    w[k] += e.n || 1;
  });
  const alive: Record<string, boolean> = {}; ids.forEach((id) => { alive[id] = true; });
  const wout = (u: string) => out[u]!.reduce((a, v) => a + (alive[v] ? w[u + '|' + v]! : 0), 0);
  const win = (u: string) => ids.reduce((a, v) => a + (alive[v] && w[v + '|' + u] ? w[v + '|' + u]! : 0), 0);
  const head: string[] = []; const tail: string[] = []; let left = ids.slice().sort();
  while (left.length) {
    let changed = true;
    while (changed) {
      changed = false;
      left.forEach((u) => { if (alive[u] && !wout(u)) { tail.unshift(u); alive[u] = false; changed = true; } });
      left = left.filter((u) => alive[u]);
      left.forEach((u) => { if (alive[u] && !win(u)) { head.push(u); alive[u] = false; changed = true; } });
      left = left.filter((u) => alive[u]);
    }
    if (left.length) {
      const u = left.slice().sort((p, q) => (wout(q) - win(q)) - (wout(p) - win(p)))[0]!;
      head.push(u); alive[u] = false; left = left.filter((x) => x !== u);
    }
  }
  let seq = head.concat(tail);
  const keys = Object.keys(w);
  const backW = (o: string[]) => {
    const r: Record<string, number> = {}; o.forEach((u, ii) => { r[u] = ii; });
    return keys.reduce((a, k) => { const p = k.split('|'); return a + (r[p[1]!]! < r[p[0]!]! ? w[k]! : 0); }, 0);
  };
  if (keys.length && ids.length <= 40) {
    let cur = backW(seq);
    for (let pass = 0; pass < 12 && cur > 0; pass += 1) {
      let improved = false;
      ids.slice().sort().forEach((u) => {
        const rest = seq.filter((x) => x !== u);
        for (let p = 0; p <= rest.length; p += 1) {
          const cand = rest.slice(0, p).concat([u], rest.slice(p));
          const c = backW(cand);
          if (c < cur) { cur = c; seq = cand; improved = true; }
        }
      });
      if (!improved) break;
    }
  }
  const rank: Record<string, number> = {}; seq.forEach((u, ii) => { rank[u] = ii; });
  const back: Record<string, boolean> = {}; ids.forEach((u) => out[u]!.forEach((v) => { if (rank[v]! < rank[u]!) back[u + '|' + v] = true; }));
  const indeg: Record<string, number> = {}; const lay: Record<string, number> = {}; ids.forEach((id) => { indeg[id] = 0; lay[id] = 0; });
  ids.forEach((u) => out[u]!.forEach((v) => { if (!back[u + '|' + v]) indeg[v]! += 1; }));
  const q = ids.filter((id) => !indeg[id]);
  while (q.length) {
    const u = q.shift()!;
    out[u]!.forEach((v) => { if (back[u + '|' + v]) return; lay[v] = Math.max(lay[v]!, lay[u]! + 1); indeg[v]! -= 1; if (!indeg[v]) q.push(v); });
  }
  const linked: Record<string, boolean> = {}; edges.forEach((e) => { linked[e.from] = true; linked[e.to] = true; });
  const maxL = Math.max(...ids.map((id) => lay[id]!), 0);
  ids.forEach((id) => { if (!linked[id]) lay[id] = maxL; });
  return lay;
}

/** One layer per row, at most `maxPerRow` nodes per row (a wider layer continues on the next row). */
export function layerRows(ids: string[], lay: Record<string, number>, maxPerRow = 4): string[][] {
  const per = Math.max(1, Math.min(4, Math.floor(maxPerRow) || 4));
  const vals = ids.map((id) => lay[id]!).filter((v, ii, a) => a.indexOf(v) === ii).sort((a, b) => a - b);
  const rows: string[][] = [];
  vals.forEach((v) => { const r = ids.filter((id) => lay[id] === v); for (let s = 0; s < r.length; s += per) rows.push(r.slice(s, s + per)); });
  return rows;
}

/** The edges of a DAG that no other path implies (its transitive reduction). */
export function transitiveReduction(edges: LevelEdge[]): LevelEdge[] {
  const out: Record<string, string[]> = {}; edges.forEach((e) => { (out[e.from] = out[e.from] || []).push(e.to); });
  const via = (u: string, v: string) => {
    const seen: Record<string, boolean> = {}; const st = (out[u] || []).filter((w) => w !== v);
    while (st.length) { const w = st.pop()!; if (w === v) return true; if (seen[w]) continue; seen[w] = true; (out[w] || []).forEach((x) => st.push(x)); }
    return false;
  };
  return edges.filter((e) => !via(e.from, e.to));
}

/** Rows centred, then a few barycentre passes (a band or grid row keeps its order). */
export function placeX(spec: SpecRow[], size: Record<string, NodeSize>, edges: LevelEdge[]): Record<string, NodePos> {
  const pos: Record<string, NodePos> = {};
  const place = () => spec.forEach((row, ri) => {
    const gx = row.band || row.grid ? 24 : 64;
    const tot = row.ids.reduce((a, id) => a + size[id]!.w, 0) + gx * (row.ids.length - 1);
    let x = -tot / 2;
    row.ids.forEach((id) => { pos[id] = { id, x, y: 0, w: size[id]!.w, h: size[id]!.h, row: ri, cx: x + size[id]!.w / 2 }; x += size[id]!.w + gx; });
  });
  const nb: Record<string, string[]> = {}; spec.forEach((row) => row.ids.forEach((id) => { nb[id] = []; }));
  edges.forEach((e) => { if (nb[e.from] && nb[e.to]) { nb[e.from]!.push(e.to); nb[e.to]!.push(e.from); } });
  place();
  for (let it = 0; it < 8; it += 1) {
    const seq = spec.map((_x, ii) => ii); if (it % 2) seq.reverse();
    seq.forEach((ri) => {
      const row = spec[ri]!; if (row.band || row.grid) return;
      const bc: Record<string, number> = {};
      row.ids.forEach((id) => { const xs = nb[id]!.map((m) => pos[m]!.cx); bc[id] = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : pos[id]!.cx; });
      const ord = row.ids.slice();
      row.ids.sort((a, b) => (bc[a]! - bc[b]!) || (ord.indexOf(a) - ord.indexOf(b)));
      place();
    });
  }
  return pos;
}

type PlanOpts = { solo?: boolean; avoid?: Bundle[]; occupied?: Record<string, number[]> };

/** The routing plan: an edge between neighbouring rows runs bottom → channel → top; a same-row edge between
 * neighbours runs straight across; any other edge drops to a lane, runs down (or up, against the layering) and back
 * in. Edges that share a target (three or more) or a source (two or more) share one lane; each ends at its own port. */
export function planEdges(spec: SpecRow[], pos: Record<string, NodePos>, edges: LevelEdge[], o: PlanOpts = {}): EdgePlan {
  const LANE0 = 22; const LP = 9; const MG = 14;
  const info: EdgeInfo[] = edges.map((e) => {
    const a = pos[e.from]!; const b = pos[e.to]!; const dl = b.row - a.row;
    let kind: EdgeInfo['kind'] = dl === 1 ? 'adj' : dl > 1 ? 'lane' : 'back';
    if (dl === 0) { const r = spec[a.row]!.ids; if (Math.abs(r.indexOf(e.from) - r.indexOf(e.to)) === 1) kind = 'side'; }
    return { e, a, b, kind, back: kind === 'back' };
  });
  const lane = info.filter((x) => x.kind === 'lane' || x.kind === 'back');
  const tk = (x: EdgeInfo) => x.e.to + (x.back ? '|b' : '|f'); const sk = (x: EdgeInfo) => x.e.from + (x.back ? '|b' : '|f');
  const inC: Record<string, number> = {}; lane.forEach((x) => { inC[tk(x)] = (inC[tk(x)] || 0) + 1; });
  lane.forEach((x) => { x.tb = !o.solo && inC[tk(x)]! >= 3; });
  const outC: Record<string, number> = {}; lane.forEach((x) => { if (!x.tb) outC[sk(x)] = (outC[sk(x)] || 0) + 1; });
  lane.forEach((x) => { x.sb = !o.solo && !x.tb && outC[sk(x)]! >= 2; });
  const bundles: Bundle[] = []; const bk: Record<string, Bundle> = {};
  lane.forEach((x) => {
    const key = x.tb ? 'T|' + tk(x) : x.sb ? 'S|' + sk(x) : 'E|' + x.e.id;
    let B = bk[key];
    if (!B) { B = bk[key] = { key, list: [], back: x.back, tb: !!x.tb, sb: !!x.sb, lo: 0, hi: 0, x: 0 }; bundles.push(B); }
    B.list.push(x); x.B = B;
  });
  bundles.forEach((B) => {
    B.lo = Math.min(...B.list.map((x) => Math.min(x.a.row, x.b.row - 1)));
    B.hi = Math.max(...B.list.map((x) => Math.max(x.a.row, x.b.row - 1)));
  });
  let maxX = -Infinity; Object.keys(pos).forEach((id) => { maxX = Math.max(maxX, pos[id]!.x + pos[id]!.w); });
  const boxes = spec.map((row) => row.ids.map((id) => [pos[id]!.x - MG, pos[id]!.x + pos[id]!.w + MG] as const));
  const freeAt = (lo: number, hi: number) => {
    const bl: Array<readonly [number, number]> = [];
    for (let r = Math.max(0, lo + 1); r <= Math.min(spec.length - 1, hi); r += 1) boxes[r]!.forEach((b) => bl.push(b));
    bl.sort((p, q) => p[0] - q[0]);
    const free: Array<[number, number]> = []; let cur = -100000;
    bl.forEach((b) => { if (b[0] > cur) free.push([cur, b[0]]); cur = Math.max(cur, b[1]); });
    free.push([cur, 100000]);
    return free;
  };
  const placed: Array<{ lo: number; hi: number; x: number }> = (o.avoid || []).map((Q) => ({ lo: Q.lo, hi: Q.hi, x: Q.x }));
  bundles.slice().sort((p, q) => ((p.hi - p.lo) - (q.hi - q.lo)) || (q.list.length - p.list.length) || (p.lo - q.lo)).forEach((B) => {
    const f0 = B.list[0]!;
    const ideal = B.tb ? f0.b.cx : B.sb ? B.list.reduce((a, x) => a + x.b.cx, 0) / B.list.length * 0.5 + f0.a.cx * 0.5 : (f0.a.cx + f0.b.cx) / 2;
    const ok = (v: number) => !placed.some((Q) => Q.lo <= B.hi && B.lo <= Q.hi && Math.abs(Q.x - v) < LP);
    let best: { v: number; cost: number } | null = null;
    freeAt(B.lo, B.hi).forEach((iv) => {
      const c0 = Math.min(iv[1], Math.max(iv[0], ideal));
      for (let d = 0; d < 600; d += 1) {
        const v = [c0 - d, c0 + d].filter((u) => u >= iv[0] && u <= iv[1] && ok(u))[0];
        if (v !== undefined) { const cost = Math.abs(v - ideal); if (!best || cost < best.cost) best = { v, cost }; break; }
      }
    });
    B.x = snap(best ? (best as { v: number }).v : maxX + LANE0 + placed.length * LP); placed.push(B);
  });
  /* ports along each node's bottom (out) and top (in), ordered by where their lines go */
  const outs: Record<string, Array<{ k: string; sx: number }>> = {}; const ins: Record<string, Array<{ k: string; sx: number }>> = {};
  const att = (map: typeof outs, id: string, k: string, sx: number) => { const l = map[id] || (map[id] = []); if (!l.some((q) => q.k === k)) l.push({ k, sx }); };
  info.forEach((x) => {
    if (x.kind === 'side') return;
    if (x.kind === 'adj') { x.ok = 'A' + x.e.id; x.ik = x.ok; att(outs, x.e.from, x.ok, x.b.cx); att(ins, x.e.to, x.ik, x.a.cx); return; }
    x.ok = x.B!.sb ? 'B' + x.B!.key : 'X' + x.e.id; x.ik = 'N' + x.e.id;
    att(outs, x.e.from, x.ok, x.B!.x); att(ins, x.e.to, x.ik, x.B!.x);
  });
  /* ports already taken by the lines drawn by default (o.occupied) keep their place; new ones take the free slots */
  const port: Record<string, number> = {};
  const assign = (map: typeof outs, dirc: string) => Object.keys(map).forEach((id) => {
    const p = pos[id]!; const l = map[id]!;
    l.sort((u, v) => u.sx - v.sx);
    const occ = ((o.occupied || {})[id + dirc] || []).slice();
    const n = l.length + occ.length; const inner = Math.max(0, p.w - 40);
    const slots: number[] = []; for (let ii = 0; ii < n; ii += 1) slots.push(snap(n === 1 ? p.cx : p.x + 20 + inner * (ii + 0.5) / n));
    occ.forEach((ox) => { let bi = 0; slots.forEach((sv, ii) => { if (Math.abs(sv - ox) < Math.abs(slots[bi]! - ox)) bi = ii; }); slots.splice(bi, 1); });
    l.forEach((q, ii) => { port[id + dirc + q.k] = slots[ii]!; });
  });
  assign(outs, '>'); assign(ins, '<');
  /* horizontal runs per gap (gap g lies under row g; -1 is above the first row), in three bands: exits, direct runs,
     entries */
  const gaps = new Map<number, Gap>();
  const G = (gi: number) => { let g = gaps.get(gi); if (!g) { g = { exit: [], mid: [], entry: [], seen: {}, ne: 0, nm: 0, nn: 0 }; gaps.set(gi, g); } return g; };
  const seg = (gi: number, band: 'exit' | 'mid' | 'entry', key: string, x1: number, x2: number): Seg => {
    const g = G(gi); const k = band + key; const s0 = g.seen[k];
    if (s0) { s0.lo = Math.min(s0.lo, x1, x2); s0.hi = Math.max(s0.hi, x1, x2); return s0; }
    const s = { x1, x2, lo: Math.min(x1, x2), hi: Math.max(x1, x2), track: 0 }; g.seen[k] = s; g[band].push(s); return s;
  };
  info.forEach((x) => {
    if (x.kind === 'side') return;
    x.sx = port[x.e.from + '>' + x.ok!]!; x.tx = port[x.e.to + '<' + x.ik!]!;
    if (x.kind === 'adj') { if (Math.abs(x.sx - x.tx) > 0.5) x.sm = seg(x.a.row, 'mid', x.ok!, x.sx, x.tx); return; }
    x.se = seg(x.a.row, 'exit', x.ok!, x.sx, x.B!.x);
    x.sn = seg(x.b.row - 1, 'entry', x.B!.tb ? 'B' + x.B!.key : x.ik!, x.B!.x, x.tx);
  });
  const pack = (list: Seg[]) => {
    const tr: Array<Array<[number, number]>> = [];
    list.forEach((s) => {
      let t = 0;
      while (t < tr.length && tr[t]!.some((q) => !(s.hi + 8 < q[0] || s.lo - 8 > q[1]))) t += 1;
      if (t === tr.length) tr.push([]);
      tr[t]!.push([s.lo, s.hi]); s.track = t;
    });
    return tr.length;
  };
  gaps.forEach((g) => {
    const exL = g.exit.filter((s) => s.x2 < s.x1).sort((p, q) => p.x1 - q.x1); const exR = g.exit.filter((s) => s.x2 >= s.x1).sort((p, q) => q.x1 - p.x1);
    const enL = g.entry.filter((s) => s.x1 < s.x2).sort((p, q) => q.x2 - p.x2); const enR = g.entry.filter((s) => s.x1 >= s.x2).sort((p, q) => p.x2 - q.x2);
    g.ne = pack(exL.concat(exR)); g.nm = pack(g.mid.slice().sort((p, q) => p.lo - q.lo)); g.nn = pack(enL.concat(enR));
  });
  return { info, bundles, gaps };
}

/** Points of every planned edge, given the rows' y; a gap with more tracks than room packs them closer. The default
 * lines' tracks (`prior`) come first in a gap. */
export function routePaths(plan: EdgePlan, geo: Geo, prior?: EdgePlan): RoutedPath[] {
  const ty = (gi: number, band: 'exit' | 'mid' | 'entry', k: number) => {
    const g = plan.gaps.get(gi)!; const pg = prior ? prior.gaps.get(gi) : undefined; const p0 = pg ? pg.ne + pg.nm + pg.nn : 0;
    const t = p0 + g.ne + g.nm + g.nn; const ez = gi < 0 ? 8 : geo.EZ;
    const base = (geo.gapTop[gi] !== undefined ? geo.gapTop[gi]! : 0) + ez;
    const room = Math.max(4, (geo.gapH[gi] || 0) - ez - geo.NZ);
    const tp = t > 1 ? Math.max(2, Math.min(7, room / (t - 1))) : 7;
    const off = p0 + (band === 'exit' ? 0 : band === 'mid' ? g.ne : g.ne + g.nm);
    return snap(base + (off + k) * tp);
  };
  return plan.info.map((x) => {
    const a = geo.pos[x.e.from]!; const b = geo.pos[x.e.to]!; const y0 = a.y + a.h; const y1 = b.y - 1;
    let pts: Array<[number, number]>;
    if (x.kind === 'side') {
      const yy = snap(Math.min(a.y, b.y) + 29 + 15 * (x.e.semLane || 0));
      pts = a.x < b.x ? [[a.x + a.w + 1, yy], [b.x - 2, yy]] : [[a.x - 1, yy], [b.x + b.w + 2, yy]];
    } else if (x.kind === 'adj') {
      if (x.sm) { const yy = ty(a.row, 'mid', x.sm.track); pts = [[x.sx!, y0], [x.sx!, yy], [x.tx!, yy], [x.tx!, y1]]; }
      else pts = [[x.sx!, y0], [x.tx!, y1]];
    } else {
      const ye = ty(a.row, 'exit', x.se!.track); const yn = ty(b.row - 1, 'entry', x.sn!.track);
      pts = [[x.sx!, y0], [x.sx!, ye], [x.B!.x, ye], [x.B!.x, yn], [x.tx!, yn], [x.tx!, y1]];
    }
    return { id: x.e.id, e: x.e, kind: x.kind, pts, back: x.back, box: edgeBox(pts, x.e.semGap !== true), text: '' };
  });
}

/** One placement rule for counts: just right of the edge's own arrow head at its target (left of it, or further up
 * its own drop, or above its own last run, when that spot is taken); never beside a different line. */
export function placeLabels(paths: RoutedPath[], rects: Rect[], fixed: RoutedPath[] = []): Record<string, LabelPos> {
  const segs: Array<{ o: string; x1: number; x2: number; y1: number; y2: number }> = [];
  const addSegs = (p: RoutedPath, owner: string) => {
    for (let k = 1; k < p.pts.length; k += 1) {
      const a = p.pts[k - 1]!; const b = p.pts[k]!;
      segs.push({ o: owner, x1: Math.min(a[0], b[0]), x2: Math.max(a[0], b[0]), y1: Math.min(a[1], b[1]), y2: Math.max(a[1], b[1]) });
    }
  };
  fixed.forEach((p) => addSegs(p, '#' + p.id));
  paths.forEach((p) => addSegs(p, p.id));
  const placed: LabelPos[] = []; const out: Record<string, LabelPos> = {}; const H = 16;
  const clash = (x: number, yy: number, w: number, self: string) => segs.some((s) => s.o !== self && s.x1 <= x + w + 2 && s.x2 >= x - 2 && s.y1 <= yy + H && s.y2 >= yy)
    || placed.some((q) => q.x < x + w + 3 && x < q.x + q.w + 3 && q.y < yy + H + 1 && yy < q.y + H + 1)
    || rects.some((r) => r.x < x + w && x < r.x + r.w && r.y < yy + H && yy < r.y + r.h);
  paths.forEach((p) => {
    if (p.text === '') return;
    const w = Math.round(String(p.text).length * 7.2 + 8); const n = p.pts.length; const end = p.pts[n - 1]!; const prev = p.pts[n - 2]!;
    const cand: Array<[number, number]> = [];
    if (p.kind === 'side') {
      const right = end[0] > prev[0]; const x = right ? end[0] - 9 - w : end[0] + 9;
      cand.push([x, end[1] - 19], [x, end[1] + 3]);
    } else {
      const x = end[0]; const topY = Math.min(prev[1], end[1]);
      for (let yy = end[1] - 20; yy >= topY + 2; yy -= 17) { cand.push([x + 5, yy]); cand.push([x - 5 - w, yy]); }
      if (n >= 3) {
        const hp = p.pts[n - 3]!; const lo = Math.min(hp[0], prev[0]); const hi = Math.max(hp[0], prev[0]);
        const dirc = hp[0] < prev[0] ? -1 : 1;
        for (let k = 1; k <= 6; k += 1) {
          const xx = dirc < 0 ? prev[0] - 6 - k * 18 - w + 18 : prev[0] + 6 + (k - 1) * 18;
          if (xx >= lo + 2 && xx + w <= hi - 2) cand.push([xx, prev[1] - 18]);
        }
      }
      if (!cand.length) cand.push([x + 5, end[1] - 20]);
    }
    const pick = cand.filter((c) => !clash(c[0], c[1], w, p.id))[0] || cand[0]!;
    placed.push({ x: pick[0], y: pick[1], w }); out[p.id] = { x: Math.round(pick[0]), y: Math.round(pick[1]), w };
  });
  return out;
}

/** One edge = one placed SVG sized to its own box; the path and the arrow head are relative to that box. */
export function edgeBox(pts: Array<[number, number]>, arrow = true): EdgeBox {
  const xs = pts.map((q) => q[0]); const ys = pts.map((q) => q[1]);
  const x0 = Math.floor(Math.min(...xs) - 6); const y0 = Math.floor(Math.min(...ys) - 6);
  const x1 = Math.ceil(Math.max(...xs) + 6); const y1 = Math.ceil(Math.max(...ys) + 6);
  const rel = pts.map((q): [number, number] => [q[0] - x0, q[1] - y0]);
  const n = rel.length; const end = rel[n - 1]!; const prev = rel[n - 2]!;
  let head: string;
  if (Math.abs(end[0] - prev[0]) > Math.abs(end[1] - prev[1])) {
    const d = end[0] > prev[0] ? 1 : -1;
    head = 'M' + r1(end[0] - 5 * d) + ' ' + r1(end[1] - 3.5) + ' L' + r1(end[0]) + ' ' + r1(end[1]) + ' L' + r1(end[0] - 5 * d) + ' ' + r1(end[1] + 3.5);
  } else {
    const d = end[1] > prev[1] ? 1 : -1;
    head = 'M' + r1(end[0] - 3.5) + ' ' + r1(end[1] - 5 * d) + ' L' + r1(end[0]) + ' ' + r1(end[1]) + ' L' + r1(end[0] + 3.5) + ' ' + r1(end[1] - 5 * d);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, d: roundPath(rel, 5), head: arrow ? head : '' };
}

export function roundPath(pts: Array<[number, number]>, r: number): string {
  const p: Array<[number, number]> = [];
  pts.forEach((q) => { const l = p[p.length - 1]; if (!l || Math.abs(l[0] - q[0]) > 0.01 || Math.abs(l[1] - q[1]) > 0.01) p.push(q); });
  let d = 'M' + r1(p[0]![0]) + ' ' + r1(p[0]![1]);
  for (let ii = 1; ii < p.length - 1; ii += 1) {
    const a = p[ii - 1]!; const b = p[ii]!; const c = p[ii + 1]!;
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]); const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const p1 = [b[0] + (a[0] - b[0]) * rr / l1, b[1] + (a[1] - b[1]) * rr / l1] as const;
    const p2 = [b[0] + (c[0] - b[0]) * rr / l2, b[1] + (c[1] - b[1]) * rr / l2] as const;
    d += ' L' + r1(p1[0]) + ' ' + r1(p1[1]) + ' Q' + r1(b[0]) + ' ' + r1(b[1]) + ' ' + r1(p2[0]) + ' ' + r1(p2[1]);
  }
  const z = p[p.length - 1]!;
  return d + ' L' + r1(z[0]) + ' ' + r1(z[1]);
}

/** A level: its nodes layered top → down by their references, non-code / support nodes in a quiet band below. Up to
 * 20 references are drawn; above that only the backbone, and a hovered or selected node's lines on demand. */
export function graphLayout(R: ArchRepo, E: LevelEdges, L: ArchNode, view: 'sem' | 'dir', canvasWidth?: number): GraphLayout {
  const WGID = 'src/core/work-graph';
  const isSys = L.id === 'SYS'; const dir = view === 'dir'; const wgSem = L.id === WGID && !dir;
  const kids = dir ? R.wgDirs : L.kids; const ids = kids.map((k) => k.id);
  const nodeOf = (id: string) => (R.byId[id] || R.dirById[id])!;
  /* 舞台居中与每行上限都按 `.ov-canvas` 的可用宽度；无宽度的旧调用仍按设计稿的 1040px。 */
  const targetW = canvasWidth !== undefined && Number.isFinite(canvasWidth) && canvasWidth > 0
    ? Math.max(240, Math.floor(canvasWidth)) : 1040;
  const real = E.list.filter((e) => !e.decl);
  /* 纯声明态兜底：还没有任何观测命中时 `real` 为空，退回同层的正式声明边，让依赖方向仍能分出上下层。 */
  const sameLevel = (e: LevelEdge, levelIds: string[]) => e.from !== e.to && levelIds.indexOf(e.from) >= 0 && levelIds.indexOf(e.to) >= 0;
  const spec: SpecRow[] = []; let band: string[] = [];
  if (isSys) {
    /* the catalog does not group the top modules: they are one group, layered by their references; the directories no
       module declares are the support band (polish 121-178 package 3: no row is named after one project's layers) */
    const mods = ids.filter((id) => nodeOf(id).kind !== 'band');
    band = ids.filter((id) => nodeOf(id).kind === 'band');
    const mainMax = maxNodesPerRow(canvasWidth, false, band.length > 0);
    const realModEdges = real.filter((e) => sameLevel(e, mods));
    const lp = lpLayers(mods, realModEdges.length > 0 ? realModEdges : E.list.filter((e) => sameLevel(e, mods)));
    layerRows(mods, lp, mainMax).forEach((r) => spec.push({ ids: r, box: null }));
  } else {
    const linked: Record<string, boolean> = {}; real.forEach((e) => { linked[e.from] = true; linked[e.to] = true; });
    /* 同层纯声明端点：没有代码文件、也没有观测边的两个子模块只要有一条正式声明依赖，也应参与纵向分层，
       而不是掉进同排 `grid`。`band` 端点是支撑节点，不拉进主链。 */
    const declLinked: Record<string, boolean> = {};
    E.list.forEach((e) => {
      if (!e.decl || e.from === e.to) return;
      if (ids.indexOf(e.from) < 0 || ids.indexOf(e.to) < 0) return;
      if (nodeOf(e.from).kind === 'band' || nodeOf(e.to).kind === 'band') return;
      declLinked[e.from] = true; declLinked[e.to] = true;
    });
    const main = ids.filter((id) => linked[id] || declLinked[id] || nodeOf(id).code > 0);
    if (!main.length) {
      const gridMax = maxNodesPerRow(canvasWidth, true, false);
      for (let s = 0; s < ids.length; s += gridMax) spec.push({ ids: ids.slice(s, s + gridMax), box: null, grid: true });
    } else {
      band = ids.filter((id) => main.indexOf(id) < 0);
      /* WorkGraph uses the catalog's own layer name as the one box title; 有套框时左侧多出 64px 标题列。 */
      const mainMax = maxNodesPerRow(canvasWidth, false, band.length > 0 || wgSem);
      const realModEdges = real.filter((e) => sameLevel(e, main));
      const lp = lpLayers(main, realModEdges.length > 0 ? realModEdges : E.list.filter((e) => sameLevel(e, main)));
      layerRows(main, lp, mainMax).forEach((r) => spec.push({ ids: r, box: wgSem ? L.name : null }));
    }
  }
  /* band/grid 行用更紧的 24px 间距；band 行总是带套框（支撑 / 不参与引用）。 */
  const bandMax = maxNodesPerRow(canvasWidth, true, true);
  for (let s = 0; s < band.length; s += bandMax) spec.push({ ids: band.slice(s, s + bandMax), box: isSys ? '支撑' : '不参与引用', band: true });
  /* edge kinds: along the layering, or against it (closes an observed cycle). 分类存在本布局自己的 `edgeKind`
     上，不再写回共享的 `E.list[i].kind`：不同宽度（不同缓存）各自持有自己的分层方向，无参调用也不会覆写
     正在被有宽度布局消费的分类。 */
  const rowOf: Record<string, number> = {}; spec.forEach((r, ri) => r.ids.forEach((id) => { rowOf[id] = ri; }));
  const edgeKind: Record<string, EdgeKind> = {};
  E.list.forEach((e) => {
    const a = rowOf[e.from]; const b = rowOf[e.to];
    if (a === undefined || b === undefined) edgeKind[e.id] = 'none';
    else if (b > a) edgeKind[e.id] = 'fwd';
    /* The only observed edges are module dependencies; draw them at their own level instead of treating a same-row
       module edge as a cycle. */
    else if (nodeOf(e.from).kind !== 'file' && nodeOf(e.to).kind !== 'file') edgeKind[e.id] = 'fwd';
    else edgeKind[e.id] = 'back';
  });
  const fwd = E.list.filter((e) => edgeKind[e.id] === 'fwd'); const back = E.list.filter((e) => edgeKind[e.id] === 'back');
  const dense = fwd.length > 20;
  /* a dense level draws its backbone: a reference already reachable through other groups is not drawn twice.
     传递约简只适用于 DAG：向上的模块间边也被标成 fwd（见上），把含双向互引的边集整包交给约简会把
     循环图约成 0 条边。这里只对行号严格递增的向下子集做约简，同层/向上边原样保留作为循环代表边。 */
  const downward = fwd.filter((e) => rowOf[e.to]! > rowOf[e.from]!);
  const nonDownward = fwd.filter((e) => rowOf[e.to]! <= rowOf[e.from]!);
  const skeleton = dense && !dir ? transitiveReduction(downward).concat(nonDownward) : [];
  const deflt = (dir ? back : []).concat(dense ? skeleton : fwd);
  const size: Record<string, NodeSize> = {}; ids.forEach((id) => { size[id] = nodeSize(nodeOf(id), dense && !spec[rowOf[id]!]!.band); });
  const pos = placeX(spec, size, E.list.filter((e) => edgeKind[e.id] !== 'none'));
  /* a project without modules (an adopted catalog that lists none) is the empty stage */
  const placed = Object.values(pos);
  let minX = placed.length ? Math.min(...placed.map((p) => p.x)) : 0; let maxX = placed.length ? Math.max(...placed.map((p) => p.x + p.w)) : 0;
  /* a box carries its name in a 64px column on its left, so it needs little room above its first row; the stage is
     the canvas' own width, so a short row is centred inside it instead of past its right edge */
  const MARG = 24; const LBL = spec.some((r) => r.box) ? 64 : 0;
  const ox = Math.round(Math.max(MARG + 28 + LBL, (targetW - (maxX - minX)) / 2) - minX);
  Object.keys(pos).forEach((id) => { pos[id]!.x += ox; pos[id]!.cx += ox; });
  minX += ox; maxX += ox;
  /* 左移越界保护：居中只看节点范围，`planEdges` 仍可能把回跳边路排在节点左侧，使套框/舞台左边界越过
     `MARG` 甚至变成负数（窄画布单列 + 多条边时）。先按第一版计划预估左边界，越界就把整层右移再重算计划，
     保证 `plan.bundles`/`gaps` 与 `pos`、`boxes` 的坐标一致，所有 x 不落到画布外。 */
  const lanesOf = (p: EdgePlan): { lo: number; hi: number } => {
    let lo = minX; let hi = maxX;
    p.bundles.forEach((B) => { lo = Math.min(lo, B.x - 10); hi = Math.max(hi, B.x + 10); });
    return { lo, hi };
  };
  let plan = planEdges(spec, pos, deflt);
  const pre = lanesOf(plan);
  const bx0Pre = Math.min(minX - 28, pre.lo - 12) - LBL;
  if (bx0Pre < MARG) {
    const dx = Math.ceil(MARG - bx0Pre);
    Object.keys(pos).forEach((id) => { pos[id]!.x += dx; pos[id]!.cx += dx; });
    minX += dx; maxX += dx;
    plan = planEdges(spec, pos, deflt);
  }
  const TOP = 52; const PADT = 14; const PADB = 14; const EZ = 14; const NZ = 28; const TP = 7;
  const MING = dense ? 72 : 56;
  const boxStart = (ri: number) => !!spec[ri]!.box && (ri === 0 || spec[ri - 1]!.box !== spec[ri]!.box);
  const boxEnd = (ri: number) => !!spec[ri]!.box && (ri === spec.length - 1 || spec[ri + 1]!.box !== spec[ri]!.box);
  const rowH = spec.map((r) => Math.max(...r.ids.map((id) => size[id]!.h)));
  const tracks = (gi: number) => { const g = plan.gaps.get(gi); return g ? g.ne + g.nm + g.nn : 0; };
  const rowY: number[] = []; const gapTop: Record<number, number> = {}; const gapH: Record<number, number> = {};
  let y = TOP;
  const t0 = tracks(-1); gapTop[-1] = y; gapH[-1] = t0 ? 8 + t0 * TP + NZ : 0; y += gapH[-1]!;
  spec.forEach((r, ri) => {
    if (boxStart(ri)) y += PADT;
    rowY[ri] = y; y += rowH[ri]!;
    if (boxEnd(ri)) y += PADB;
    const t = tracks(ri);
    const need = t ? EZ + t * TP + NZ + (dense ? 0 : 10) : 0;
    let h: number;
    if (ri === spec.length - 1) h = t ? EZ + t * TP + 12 : 0;
    else if ((spec[ri]!.band || spec[ri]!.grid) && spec[ri + 1]!.box === spec[ri]!.box) h = 24;
    else h = Math.max(MING - (boxEnd(ri) ? PADB : 0) - (boxStart(ri + 1) ? PADT : 0), spec[ri]!.box && spec[ri]!.box === spec[ri + 1]!.box ? MING : 20, need);
    gapTop[ri] = y; gapH[ri] = h; y += h;
  });
  Object.keys(pos).forEach((id) => { pos[id]!.y = rowY[pos[id]!.row]!; });
  /* boxes: consecutive rows of one cluster share one full-width box */
  const { lo: lanesL, hi: lanesR } = lanesOf(plan);
  const bx0 = Math.min(minX - 28, lanesL - 12) - LBL; const bx1 = Math.max(maxX + 28, lanesR + 12);
  const boxes: GraphLayout['boxes'] = [];
  spec.forEach((r, ri) => {
    if (!boxStart(ri)) return;
    let rj = ri; while (rj + 1 < spec.length && spec[rj + 1]!.box === r.box) rj += 1;
    const y0 = rowY[ri]! - PADT + 2; const y1 = rowY[rj]! + rowH[rj]! + PADB - 2;
    boxes.push({ name: r.box, x: bx0, y: y0, w: bx1 - bx0, h: y1 - y0 });
  });
  /* 舞台宽度至少是画布可用宽度；内容边界 `bx1` 已含 28px 右边距，若它落在目标宽度内就不再额外追加 MARG，
     避免窄画布下单个 208px 节点把 300px 舞台无端撑大（旧实现会撑到 312/320px）。 */
  const w = bx1 <= targetW ? targetW : Math.ceil(bx1 + MARG); const h = Math.ceil(y + 28);
  const geo: Geo = { pos, rowY, rowH, gapTop, gapH, EZ, NZ };
  const paths = routePaths(plan, geo);
  const rects: Rect[] = Object.keys(pos).map((id) => ({ x: pos[id]!.x, y: pos[id]!.y, w: pos[id]!.w, h: pos[id]!.h }))
    .concat(boxes.map((b) => ({ x: b.x + 10, y: b.y + 8, w: 60, h: 40 }))).concat([{ x: bx0, y: 12, w: 420, h: 32 }]);
  paths.forEach((p) => { p.text = edgeText(p.e); });
  const labels = placeLabels(paths, rects, []);
  const order: string[] = []; spec.forEach((r) => r.ids.forEach((id) => order.push(id)));
  return { mode: 'graph', key: L.id + '|' + view + '|' + widthKeyOf(canvasWidth), view, spec, order, pos, size, rowOf, geo, plan, boxes, head: { x: bx0 + 4, y: 14 }, w, h,
    paths, labels, rects, dense, band, fwdCount: fwd.length, backCount: back.length, skeletonCount: skeleton.length, edgeKind };
}

/** Files of one group, ordered by their references inside it (a file comes before the files it references). */
export function filesLayout(R: ArchRepo, L: ArchNode): FilesLayout {
  const files = L.kids; const inG: Record<string, boolean> = {}; files.forEach((f) => { inG[f.id] = true; });
  const edges: FileEdge[] = []; const seen: Record<string, boolean> = {};
  files.forEach((f) => (R.imports[f.id] || []).forEach((x) => {
    const k = f.id + '|' + x[0];
    if (inG[x[0]] && x[0] !== f.id && !seen[k]) { seen[k] = true; edges.push({ from: f.id, to: x[0], t: x[1] }); }
  }));
  const lay = lpLayers(files.map((f) => f.id), edges);
  const nm = (id: string) => R.byId[id]!.name;
  const order = files.map((f) => f.id).sort((a, b) => (lay[a]! - lay[b]!) || (nm(a) < nm(b) ? -1 : nm(a) > nm(b) ? 1 : 0));
  return { mode: 'files', key: L.id + '|sem', order, edges, w: 1040 };
}

/** A selected file's reference arc in the left gutter of the file list (source row y → target row y). */
export function arcPath(sy: number, ty: number): { d: string; head: string } {
  const x = 24; const dx = Math.min(84, 14 + Math.abs(ty - sy) * 0.18);
  return { d: 'M' + r1(x) + ' ' + r1(sy) + ' C' + r1(x - dx) + ' ' + r1(sy) + ' ' + r1(x - dx) + ' ' + r1(ty) + ' ' + r1(x - 1) + ' ' + r1(ty),
    head: 'M' + r1(x - 6) + ' ' + r1(ty - 3.5) + ' L' + r1(x - 1) + ' ' + r1(ty) + ' L' + r1(x - 6) + ' ' + r1(ty + 3.5) };
}

/**
 * One read's model with the board's caches (`syncDataCaches`: a new read is a new `ArchMap`): the repository, each
 * level's edges and layout, the lines drawn on demand, the cycle sentences.
 */
export class ArchMap {
  readonly repo: ArchRepo;
  private readonly edgesAt = new Map<string, LevelEdges>();
  private readonly layoutAt = new Map<string, LevelLayout>();
  private readonly extraAt = new Map<string, ExtraRoute>();
  private readonly cycles = new Map<string, string>();

  constructor(model: ArchRepoModel) {
    this.repo = repoFromData(model);
  }

  node(id: string): ArchNode | null {
    return this.repo.byId[id] || this.repo.dirById[id] || null;
  }

  edges(lid: string, view: 'sem' | 'dir'): LevelEdges {
    const key = lid + '|' + view;
    let hit = this.edgesAt.get(key);
    if (!hit) { hit = levelEdges(this.repo, lid, view); this.edgesAt.set(key, hit); }
    return hit;
  }

  /** The level's layout; a graph layout keeps its own per-layout edge kinds in `GraphLayout.edgeKind`.
   *  `canvasWidth` 是 `.ov-canvas` 的可用宽度（设计 px）：只影响图布局的居中舞台宽度与每行上限；
   *  缓存 key 用 `widthKeyOf` 与 `GraphLayout.key` 同一口径，无参调用沿用默认 1040px 舞台，旧调用 100% 兼容。
   *  文件列表布局与宽度无关，用宽度无关键 `lid + '|files'`，不随宽度重复缓存；容量超 40 淘汰最早条目。 */
  layout(lid: string, view: 'sem' | 'dir', canvasWidth?: number): LevelLayout {
    const L = this.repo.byId[lid]!;
    const files = view === 'sem' && L.kids.length > 0 && L.kids.every((k) => k.kind === 'file');
    const key = files ? lid + '|files' : lid + '|' + view + '|' + widthKeyOf(canvasWidth);
    let hit = this.layoutAt.get(key);
    if (!hit) {
      hit = files ? filesLayout(this.repo, L) : graphLayout(this.repo, this.edges(lid, view), L, view, canvasWidth);
      /* 缓存容量上限 40：插入前先淘汰最早键，稳定保持 `size <= 40`（`> 40` 会先长到 41 再淘汰）。 */
      if (this.layoutAt.size >= 40) this.layoutAt.delete(this.layoutAt.keys().next().value!);
      this.layoutAt.set(key, hit);
    }
    return hit;
  }

  /** The lines drawn on demand (dense levels, the shared layer, references against the layering, semantic lines)
   * for a set of edges, around the default lines and labels. `textOf` names a semantic line's label. */
  extra(lay: GraphLayout, edges: LevelEdge[], textOf?: (e: LevelEdge) => string): ExtraRoute {
    const key = lay.key + '|' + edges.map((e) => e.id).sort().join(',') + '|' + (textOf ? edges.map((e) => textOf(e)).join('\u0001') : '');
    const hit = this.extraAt.get(key);
    if (hit) return hit;
    const occupied: Record<string, number[]> = {};
    const take = (k: string, x: number) => { const l = occupied[k] || (occupied[k] = []); if (l.indexOf(x) < 0) l.push(x); };
    lay.plan.info.forEach((x) => { if (x.kind === 'side') return; take(x.e.from + '>', x.sx!); take(x.e.to + '<', x.tx!); });
    const plan = planEdges(lay.spec, lay.pos, edges, { solo: true, avoid: lay.plan.bundles, occupied });
    const paths = routePaths(plan, lay.geo, lay.plan);
    paths.forEach((p) => { p.text = textOf ? String(textOf(p.e)) : edgeText(p.e); });
    const taken = lay.rects.concat(Object.keys(lay.labels).map((k) => ({ x: lay.labels[k]!.x, y: lay.labels[k]!.y, w: lay.labels[k]!.w, h: 16 })));
    const res = { paths, labels: placeLabels(paths, taken, lay.paths) };
    if (this.extraAt.size >= 40) this.extraAt.delete(this.extraAt.keys().next().value!);
    this.extraAt.set(key, res);
    return res;
  }

  /** The caption's cycle sentence of a level, once per read. */
  cycleSentence(key: string, ids: () => string[]): string {
    let hit = this.cycles.get(key);
    if (hit === undefined) { hit = cycleText(this.repo, ids()); this.cycles.set(key, hit); }
    return hit;
  }
}
