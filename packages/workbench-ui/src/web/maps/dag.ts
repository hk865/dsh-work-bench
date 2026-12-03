/**
 * The task DAG of the full task-map page (decision 26): the real edges and the 未排定 band (`dagGraph`), a layered
 * top-down layout (`layered`: longest-path layers, a dummy point per skipped layer, barycentre ordering, then x from a
 * forward and a backward packing), the page's node sizes and the routing of implied (transitive) lines (`dagLayout`),
 * and one SVG path through a line's points (`pathOf`). No DOM; TaskMap.dc.html:1197, 2204-2241, 2315-2436.
 */
import type { TaskMapDag } from '../view-model/task-map.js';

/** A text's width estimate at `px`: CJK a full em, a space .3, the rest .62. */
export function textWidth(s: string, px: number): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    w += c >= 0x2e80 ? px : c === 32 ? px * 0.3 : px * 0.62;
  }
  return w;
}

export type DagGraph = {
  /** Node ids (`task:<id>`) drawn in the DAG, without the band. */
  dag: string[];
  band: string[];
  deps: ReadonlyMap<string, string[]>;
  next: ReadonlyMap<string, string[]>;
  /** `dep>task` for an edge already implied by another path: drawn only on demand. */
  trans: ReadonlySet<string>;
};

/** The DAG's real edges and band over the known task node ids; transitive edges are a drawing hint, never new. */
export function dagGraph(D: Pick<TaskMapDag, 'nodes' | 'band' | 'edges'>, known: (id: string) => boolean): DagGraph {
  const idOf = (taskId: string) => 'task:' + taskId;
  const band = D.band.map(idOf).filter(known);
  const bandSet = new Set(band);
  const dag = D.nodes.map(idOf).filter((id) => known(id) && !bandSet.has(id));
  const dagSet = new Set(dag);
  const deps = new Map<string, string[]>(dag.map((id) => [id, []]));
  for (const e of D.edges) {
    const task = idOf(e.taskId); const dep = idOf(e.dependsOnId);
    if (dagSet.has(task) && dagSet.has(dep)) deps.get(task)!.push(dep);
  }
  const next = new Map<string, string[]>();
  for (const [id, ds] of deps) for (const d of ds) { const list = next.get(d) ?? []; list.push(id); next.set(d, list); }
  const anc = new Map<string, Set<string>>();
  const A = (id: string): Set<string> => {
    let set = anc.get(id);
    if (set !== undefined) return set;
    set = new Set();
    anc.set(id, set);
    for (const d of deps.get(id) ?? []) { set.add(d); for (const x of A(d)) set.add(x); }
    return set;
  };
  const trans = new Set<string>();
  for (const id of dag) {
    const ds = deps.get(id) ?? [];
    for (const d of ds) if (ds.some((x) => x !== d && A(x).has(d))) trans.add(d + '>' + id);
  }
  return { dag, band, deps, next, trans };
}

export type LayoutItem = { id: string; w: number; h: number; ax: number; at0?: number; at1?: number };
export type LayoutOptions = { gap: number; gapD: number; dummyW: number; vgap: number; pull?: string | null };
export type Point = [number, number];
export type Layout = {
  pos: Map<string, { x: number; y: number; w: number; h: number }>;
  edges: Array<{ a: string; b: string; pts: Point[]; trans?: boolean }>;
  width: number; height: number;
  layer: Map<string, number>; y0: number[]; lh: number[];
};

type Slot = { id: string; real: boolean; w: number; h: number; ax: number; b?: number };

/**
 * A layered top-down layout. `edges` are `[upper, lower]`; `pull` is an item (the Goal's acceptance) whose
 * only-child predecessors sit right above it. Returns positions, each line's points, the extent and each layer's
 * top and height (for routing a line that was left out).
 */
export function layered(items: readonly LayoutItem[], edges: ReadonlyArray<readonly [string, string]>, o: LayoutOptions): Layout {
  if (items.length === 0) return { pos: new Map(), edges: [], width: 0, height: 0, layer: new Map(), y0: [], lh: [] };
  const byId = new Map(items.map((it) => [it.id, it] as const));
  const preds = new Map<string, string[]>(items.map((it) => [it.id, []]));
  const succ = new Map<string, string[]>(items.map((it) => [it.id, []]));
  for (const [a, b] of edges) { preds.get(b)!.push(a); succ.get(a)!.push(b); }
  const layer = new Map<string, number>();
  const L = (id: string): number => {
    const known = layer.get(id);
    if (known !== undefined) return known;
    layer.set(id, 0);
    let m = 0;
    for (const p of preds.get(id)!) m = Math.max(m, L(p) + 1);
    layer.set(id, m);
    return m;
  };
  items.forEach((it) => L(it.id));
  if (o.pull && byId.has(o.pull)) {
    for (const p of preds.get(o.pull)!) if (succ.get(p)!.length === 1) layer.set(p, Math.max(layer.get(p)!, layer.get(o.pull)! - 1));
  }
  const nL = items.reduce((a, it) => Math.max(a, layer.get(it.id)! + 1), 0);
  const layers: Slot[][] = Array.from({ length: nL }, () => []);
  for (const it of items) layers[layer.get(it.id)!]!.push({ id: it.id, real: true, w: it.w, h: it.h, ax: it.ax });
  const up = new Map<string, string[]>(); const down = new Map<string, string[]>();
  const link = (a: string, b: string) => { (down.get(a) ?? down.set(a, []).get(a)!).push(b); (up.get(b) ?? up.set(b, []).get(b)!).push(a); };
  const chains = edges.map(([a, b], k) => {
    const chain = [a];
    for (let l = layer.get(a)! + 1; l < layer.get(b)!; l += 1) {
      const id = '~' + k + '.' + l;
      layers[l]!.push({ id, real: false, w: o.dummyW, h: 0, ax: o.dummyW / 2 });
      chain.push(id);
    }
    chain.push(b);
    for (let i = 0; i < chain.length - 1; i += 1) link(chain[i]!, chain[i + 1]!);
    return chain;
  });
  const pos = new Map<string, number>();
  layers.forEach((ly) => ly.forEach((it, i) => pos.set(it.id, i)));
  const bc = (it: Slot, nb: Map<string, string[]>) => {
    const ns = nb.get(it.id) ?? [];
    return ns.length ? ns.reduce((a, n) => a + pos.get(n)!, 0) / ns.length : pos.get(it.id)!;
  };
  for (let k = 0; k < 8; k += 1) {
    for (let l = 1; l < nL; l += 1) {
      const ly = layers[l]!;
      ly.forEach((x) => { x.b = bc(x, up); }); ly.sort((p, q) => p.b! - q.b!); ly.forEach((x, i) => pos.set(x.id, i));
    }
    for (let l = nL - 2; l >= 0; l -= 1) {
      const ly = layers[l]!;
      ly.forEach((x) => { x.b = bc(x, down); }); ly.sort((p, q) => p.b! - q.b!); ly.forEach((x, i) => pos.set(x.id, i));
    }
  }
  const all = new Map<string, Slot>();
  layers.forEach((ly) => ly.forEach((it) => all.set(it.id, it)));
  const gapOf = (a: Slot, b: Slot) => (a.real && b.real ? o.gap : o.gapD);
  const X = new Map<string, number>();
  for (const ly of layers) { let x = 0; ly.forEach((it, i) => { if (i) x += gapOf(ly[i - 1]!, it); X.set(it.id, x); x += it.w; }); }
  const place = (ly: Slot[], nb: Map<string, string[]>) => {
    const want = ly.map((it) => {
      const ns = nb.get(it.id) ?? [];
      return ns.length ? ns.reduce((a, n) => a + X.get(n)! + all.get(n)!.ax, 0) / ns.length - it.ax : X.get(it.id)!;
    });
    const F: number[] = []; const B: number[] = [];
    ly.forEach((it, i) => { F[i] = i ? Math.max(want[i]!, F[i - 1]! + ly[i - 1]!.w + gapOf(ly[i - 1]!, it)) : want[i]!; });
    for (let i = ly.length - 1; i >= 0; i -= 1) B[i] = i < ly.length - 1 ? Math.min(want[i]!, B[i + 1]! - ly[i]!.w - gapOf(ly[i]!, ly[i + 1]!)) : want[i]!;
    ly.forEach((it, i) => X.set(it.id, (F[i]! + B[i]!) / 2));
  };
  for (let k = 0; k < 16; k += 1) {
    if (k % 2 === 0) for (let l = 1; l < nL; l += 1) place(layers[l]!, up);
    else for (let l = nL - 2; l >= 0; l -= 1) place(layers[l]!, down);
  }
  let minX = Infinity; let maxX = -Infinity;
  for (const [id, x] of X) { minX = Math.min(minX, x); maxX = Math.max(maxX, x + all.get(id)!.w); }
  const lh = layers.map((ly) => ly.reduce((a, it) => Math.max(a, it.h || 0), 0) || 20);
  const y0: number[] = [];
  let y = 0;
  lh.forEach((h, l) => { y0[l] = y; y += h + o.vgap; });
  const rx = (v: number) => Math.round(v * 10) / 10;
  const out: Layout = { pos: new Map(), edges: [], width: Math.ceil(maxX - minX), height: Math.ceil(y - o.vgap), layer, y0, lh };
  for (const it of items) out.pos.set(it.id, { x: rx(X.get(it.id)! - minX), y: y0[layer.get(it.id)!]!, w: it.w, h: it.h });
  edges.forEach(([ea, eb], k) => {
    const a = byId.get(ea)!; const b = byId.get(eb)!;
    const pts: Point[] = [[X.get(ea)! - minX + a.ax, y0[layer.get(ea)!]! + (a.at1 !== undefined ? a.at1 : a.h)]];
    for (const d of chains[k]!.slice(1, -1)) {
      const l = Number(d.split('.')[1]); const x = X.get(d)! - minX + o.dummyW / 2;
      pts.push([x, y0[l]!]); pts.push([x, y0[l]! + lh[l]!]);
    }
    pts.push([X.get(eb)! - minX + b.ax, y0[layer.get(eb)!]! + (b.at0 || 0)]);
    out.edges.push({ a: ea, b: eb, pts: pts.map((p): Point => [rx(p[0]), rx(p[1])]) });
  });
  return out;
}

/** One line through its points: straight down a dummy column, an S-curve between layers; offset by (dx, dy). */
export function pathOf(pts: readonly Point[], dx: number, dy: number): string {
  const r = (v: number) => Math.round(v * 10) / 10;
  let d = 'M' + r(pts[0]![0] - dx) + ' ' + r(pts[0]![1] - dy);
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!; const b = pts[i]!;
    if (Math.abs(a[0] - b[0]) < 0.5) d += ' L' + r(b[0] - dx) + ' ' + r(b[1] - dy);
    else {
      const m = (b[1] - a[1]) / 2;
      d += ' C' + r(a[0] - dx) + ' ' + r(a[1] + m - dy) + ' ' + r(b[0] - dx) + ' ' + r(b[1] - m - dy) + ' ' + r(b[0] - dx) + ' ' + r(b[1] - dy);
    }
  }
  return d;
}

/**
 * The page's DAG: one 20px node per Task (width from its name), the task spacing, a real Goal gate pulling its
 * single-child predecessors above it. An implied line is routed afterwards through each layer it crosses, at the free
 * x nearest the straight way between its ends (never through a node), and marked `trans`. A name is cut at `nameCap`
 * (the page widens it while the DAG still fits its canvas, polish 121-178 package 3, M13). Lines into one node join
 * a short way above it and come down as one (`BUNDLE`), so a row of lines into one node reads as one bundle.
 */
export function dagLayout(G: DagGraph, nameOf: (id: string) => string, pull: string | null, nameCap = 112): Layout {
  const items = G.dag.map((id): LayoutItem => ({ id, w: 31 + Math.min(nameCap, Math.ceil(textWidth(nameOf(id), 12))), h: 20, ax: 10, at0: 3, at1: 17 }));
  const inDag = new Set(G.dag);
  const edges: Array<[string, string]> = []; const later: Array<[string, string]> = [];
  for (const id of G.dag) {
    for (const d of G.deps.get(id) ?? []) {
      if (!inDag.has(d)) continue;
      if (G.trans.has(d + '>' + id)) later.push([d, id]); else edges.push([d, id]);
    }
  }
  const out = layered(items, edges, { gap: 10, gapD: 5, dummyW: 5, vgap: 30, pull });
  const byLayer = new Map<number, Array<{ x: number; w: number }>>();
  for (const [id, p] of out.pos) { const l = out.layer.get(id)!; (byLayer.get(l) ?? byLayer.set(l, []).get(l)!).push(p); }
  const rx = (v: number) => Math.round(v * 10) / 10;
  for (const [ea, eb] of later) {
    const a = out.pos.get(ea); const b = out.pos.get(eb);
    if (!a || !b) continue;
    const la = out.layer.get(ea)!; const lb = out.layer.get(eb)!;
    const xa = a.x + 10; const xb = b.x + 10;
    const pts: Point[] = [[xa, a.y + 17]];
    for (let l = la + 1; l < lb; l += 1) {
      const want = xa + (xb - xa) * (l - la) / (lb - la);
      const blocks = (byLayer.get(l) ?? []).map((p): [number, number] => [p.x - 5, p.x + p.w + 5]).sort((p, q) => p[0] - q[0]);
      const merged: Array<[number, number]> = [];
      for (const k of blocks) { const m = merged[merged.length - 1]; if (m && k[0] <= m[1]) m[1] = Math.max(m[1], k[1]); else merged.push([k[0], k[1]]); }
      const hit = merged.find((k) => want > k[0] && want < k[1]);
      const x = !hit ? want : want - hit[0] <= hit[1] - want ? hit[0] : hit[1];
      pts.push([x, out.y0[l]!]); pts.push([x, out.y0[l]! + out.lh[l]!]);
    }
    pts.push([xb, b.y + 3]);
    out.edges.push({ a: ea, b: eb, pts: pts.map((p): Point => [rx(p[0]), rx(p[1])]), trans: true });
  }
  /* every line into a node ends at its square's top; with two or more, each bends to a point BUNDLE above that end
     and the last stretch is the one shared line (`pathOf` draws it straight down) */
  const into = new Map<string, number>();
  for (const e of out.edges) into.set(e.b, (into.get(e.b) ?? 0) + 1);
  for (const e of out.edges) {
    if (into.get(e.b)! < 2) continue;
    const end = e.pts[e.pts.length - 1]!;
    e.pts.splice(e.pts.length - 1, 0, [end[0], end[1] - BUNDLE]);
  }
  return out;
}

/** How far above a node the lines into it join (13px design px; the gap between layers is 30). */
const BUNDLE = 11;
