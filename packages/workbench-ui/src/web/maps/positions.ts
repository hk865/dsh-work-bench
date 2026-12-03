import type { MapSource, MapTree } from './tree.js';
import { OUTLINE_GEO, TREE_GEO, type FlatMap } from './rows.js';

type PosBox = {
  /** The square's centre x and its box. */
  cx: number; left: number; top: number; bottom: number;
  /** Where a hover card anchors (left x, and the vertical span it opens below or above). */
  at: { x: number; top: number; bottom: number };
  /** The row the node is drawn in. */
  rowTop: number; rowBottom: number;
};
/** A node drawn as a row: `my` is its square's centre y, `end` where its text ends (from `ends`). */
export type RowPos = PosBox & { row: true; my: number; end: number };
/** A node drawn as a comb square on its parent's branch. */
export type SquarePos = PosBox & { row: false };
export type NodePos = RowPos | SquarePos;

/** Square positions (relation connectors) and each node's anchor box (hover card). Fold rows have none. */
export function posMap<S extends MapSource>(
  flat: FlatMap<S>, outline: boolean, ends: ReadonlyMap<string, number> = new Map(),
): Map<string, NodePos> {
  const G = outline ? OUTLINE_GEO : TREE_GEO;
  const map = new Map<string, NodePos>();
  for (const r of flat.rows) {
    if (r.kind === 'fold') continue;
    const sqn = r.type === 'root' ? G.sqRoot : G.sq;
    const x0 = r.depth * G.ind;
    const left = x0 + (G.ind - sqn) / 2;
    const box = { rowTop: r.top, rowBottom: r.top + r.h };
    map.set(r.id, {
      cx: x0 + G.ind / 2, left, top: r.top + r.mid - sqn / 2, bottom: r.top + r.mid + sqn / 2, row: true,
      my: r.top + r.mid, end: ends.get(r.id) ?? 0, at: { x: left - 4, top: r.top, bottom: r.top + r.h }, ...box,
    });
    if (r.kind !== 'branch') continue;
    const P = r.mini ? G.miniPitch : G.pitch;
    const S = r.mini ? G.miniSq : G.sq;
    for (const k of r.comb) {
      const cx = (r.depth + 1) * G.ind + k.idx * P + P / 2;
      const top = r.top + r.mid + G.tick + G.gap;
      map.set(k.id, { cx, left: cx - S / 2, top, bottom: top + S, row: false, at: { x: cx - S / 2 - 8, top, bottom: top + S }, ...box });
    }
  }
  return map;
}

/** A node's drawn position, or its nearest drawn ancestor's. */
export function posOf<S extends MapSource>(map: ReadonlyMap<string, NodePos>, tree: MapTree<S>, id: string): NodePos | null {
  for (let n = tree.byId.get(id); n !== undefined; n = n.parent === null ? undefined : tree.byId.get(n.parent)) {
    const p = map.get(n.id);
    if (p !== undefined) return p;
  }
  return null;
}

/** A hovered thing's box in its map (13px design px), where its hover card anchors. */
export type CardBox = { x: number; y: number; w: number; h: number };

/** Where a node's card anchors: from its anchor x to its square's right edge, over the row (a comb square: the
 * square), moved by a panning map's offset. */
export function cardBox(p: NodePos, pan: { x: number; y: number } = { x: 0, y: 0 }): CardBox {
  return { x: p.at.x + pan.x, y: p.at.top + pan.y, w: 2 * p.cx - p.left - p.at.x, h: p.at.bottom - p.at.top };
}

/**
 * The connector between two related nodes (SVG path and arrow head): in the
 * tree it curves below both squares; in the outline it runs left of them.
 */
export function relPath(a: NodePos, b: NodePos, outline: boolean): { d: string; head: string } {
  const r = (v: number): number => Math.round(v * 10) / 10;
  if (!outline) {
    const sx = a.cx; const sy = a.bottom + 2; const tx = b.cx; const ty = b.bottom + 2;
    const dy = Math.min(48, 14 + Math.abs(tx - sx) * 0.12 + Math.abs(ty - sy) * 0.15);
    return {
      d: 'M' + r(sx) + ' ' + r(sy) + ' C' + r(sx) + ' ' + r(sy + dy) + ' ' + r(tx) + ' ' + r(ty + dy) + ' ' + r(tx) + ' ' + r(ty + 1),
      head: 'M' + r(tx - 3.5) + ' ' + r(ty + 6) + ' L' + r(tx) + ' ' + r(ty + 1) + ' L' + r(tx + 3.5) + ' ' + r(ty + 6),
    };
  }
  const sx = a.left - 3; const sy = (a.top + a.bottom) / 2; const tx = b.left - 3; const ty = (b.top + b.bottom) / 2;
  const dx = Math.min(40, 12 + Math.abs(ty - sy) * 0.08);
  return {
    d: 'M' + r(sx) + ' ' + r(sy) + ' C' + r(sx - dx) + ' ' + r(sy) + ' ' + r(tx - dx) + ' ' + r(ty) + ' ' + r(tx - 1) + ' ' + r(ty),
    head: 'M' + r(tx - 6) + ' ' + r(ty - 3.5) + ' L' + r(tx - 1) + ' ' + r(ty) + ' L' + r(tx - 6) + ' ' + r(ty + 3.5),
  };
}
