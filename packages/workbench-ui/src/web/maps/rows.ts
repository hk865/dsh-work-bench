import type { MapNode, MapSource, MapTree } from './tree.js';

/** The square sizes and pitches of the two map layouts; they must equal kit.css §12–13. */
export const TREE_GEO = { cls: 'g-tree', ind: 22, sq: 14, sqRoot: 16, pitch: 18, tick: 4, gap: 2, miniPitch: 12, miniSq: 8 } as const;
export const OUTLINE_GEO = { cls: 'g-outline', ind: 22, sq: 12, sqRoot: 14, pitch: 0, tick: 0, gap: 2, miniPitch: 0, miniSq: 0 } as const;

export type RowType = 'root' | 'comb' | 'plain' | 'ln';

/** A row's height and the y of its square's centre; must equal kit.css §12. */
export function rowGeo(outline: boolean, type: RowType): { h: number; mid: number } {
  if (outline) return type === 'root' ? { h: 34, mid: 17 } : { h: 28, mid: 14 };
  return { root: { h: 34, mid: 17 }, comb: { h: 36, mid: 11 }, plain: { h: 30, mid: 15 }, ln: { h: 28, mid: 14 } }[type];
}

export type SquareMode = 'root' | 'expanded' | 'collapsed';

/** What the caller decides for a map: what is open, the squares and words of a group, the tips. */
export type MapRowOptions<S extends MapSource = MapSource> = {
  tree: MapTree<S>;
  /** The node drawn at the top (a goal, the system, or a subtree). */
  root: MapNode<S>;
  sel: string | null;
  hits: readonly string[];
  rel: ReadonlySet<string>;
  /** More ids whose path is lit besides the selection's (Goals: the shared files). */
  lit?: readonly string[];
  isOpen(node: MapNode<S>): boolean;
  sqOf(node: MapNode<S>, mode: SquareMode): string;
  tip(node: MapNode<S>): string;
  label(node: MapNode<S>): { a: string; b: string };
  /** Fold rows the person opened, by fold key (`<group id>:<run>`). */
  fold: Readonly<Record<string, boolean>>;
  /** The noun after a fold row's count ("已满足 5 项"). */
  unit: string;
  /** `page`: the full task-map page (a group of tasks can open, done groups fold, rows carry no title hint). */
  variant?: 'thumb' | 'page';
};

/** 当前工作: only the paths to `onPath` are rows; each level's rest is compact squares and one line. */
export type FocusRowOptions<S extends MapSource = MapSource> = MapRowOptions<S> & {
  onPath: ReadonlySet<string>;
  /** The line for a level's rest: on a branch row (`folded` false) or as the fold row of an outline (true). */
  restLine(rest: readonly MapNode<S>[], hasPath: boolean, node: MapNode<S>, depth: number, folded: boolean): string;
  /** A leaf row's reason (Plan's plan map). */
  whyOf?(node: MapNode<S>): string;
};

export type CombSquare<S extends MapSource = MapSource> = {
  id: string; node: MapNode<S>; idx: number; isGroup: boolean; cls: string; sq: string; tip: string;
};

type RowCommon = {
  id: string; depth: number; top: number; h: number; mid: number;
  cls: string; gut: string[]; elb: string; sq: string; name: string; a: string; b: string;
  open: boolean; canOpen: boolean; ex: boolean | null; tip: string; title: string | null;
};

/** A group row of the tree: its square, label, and its folded children as a comb of squares. */
export type BranchRow<S extends MapSource = MapSource> = RowCommon & {
  kind: 'branch'; node: MapNode<S>; type: 'root' | 'comb' | 'plain'; sqb: string; lb: string; comb: CombSquare<S>[]; mini: boolean;
};
/** A named row: every outline row and the tree's leaf rows. */
export type LineRow<S extends MapSource = MapSource> = RowCommon & {
  kind: 'line'; node: MapNode<S>; type: 'root' | 'ln'; nb: string; nc: string; why: string; strip: string[];
};
/** A quiet row standing for several folded siblings; a click opens `foldKey`. */
export type FoldRow = RowCommon & {
  kind: 'fold'; node: null; type: 'ln'; foldKey: string; nb: string; nc: string; why: string; strip: string[];
};
export type MapRow<S extends MapSource = MapSource> = BranchRow<S> | LineRow<S> | FoldRow;

export type FlatMap<S extends MapSource = MapSource> = { rows: MapRow<S>[]; focus: boolean; height: number };

/** lit = the selection's path; near adds the related nodes' paths; bright = what stays at full strength while something is focused. */
export type FocusSets<S extends MapSource = MapSource> = {
  lit: Set<string>; near: Set<string>; focus: boolean; bright(node: MapNode<S>): boolean;
};

export function focusSets<S extends MapSource>(o: MapRowOptions<S>): FocusSets<S> {
  const { byId } = o.tree;
  const up = (id: string, set: Set<string>): void => {
    for (let n = byId.get(id); n !== undefined; n = n.parent === null ? undefined : byId.get(n.parent)) {
      set.add(n.id);
      if (n === o.root) break;
    }
  };
  const lit = new Set<string>();
  if (o.sel !== null) up(o.sel, lit);
  (o.lit ?? []).forEach((id) => up(id, lit));
  const anc = new Set(lit);
  o.hits.forEach((h) => up(h, anc));
  const near = new Set(anc);
  o.rel.forEach((r) => up(r, near));
  const centers = new Set([...(o.sel !== null ? [o.sel] : []), ...o.hits, ...o.rel]);
  const focus = o.sel !== null || o.hits.length > 0;
  const bright = (n: MapNode<S>): boolean => {
    if (!focus || anc.has(n.id) || centers.has(n.id)) return true;
    for (let p = n.parent === null ? undefined : byId.get(n.parent); p !== undefined; p = p.parent === null ? undefined : byId.get(p.parent)) {
      if (centers.has(p.id)) return true;
      if (p === o.root) break;
    }
    return false;
  };
  return { lit, near, focus, bright };
}

export type Gutter = { v: boolean; lit: boolean };
export type RowPlace = { last: boolean; laterLit: boolean };

/** The row-drawing words every layout shares: gutters, elbows, selection and dimming marks. */
export function rowMarks<S extends MapSource>(o: MapRowOptions<S>, F: FocusSets<S>) {
  return {
    lit: (n: MapNode<S>): boolean => F.lit.has(n.id),
    on: (n: MapNode<S>): string => (F.lit.has(n.id) ? ' on' : ''),
    mark: (n: MapNode<S>): string => (n.id === o.sel ? ' is-sel' : ''),
    dim: (n: MapNode<S>): string => (F.bright(n) ? '' : ' dim'),
    gut: (gut: readonly Gutter[]): string[] => gut.map((g) => 'g' + (g.v ? ' v' : '') + (g.lit ? ' lit' : '')),
    elb: (lit: boolean, pos: RowPlace | null): string => (pos === null ? 'e none'
      : 'e ' + (pos.last ? 'end' : 'mid') + (lit ? ' in' : '') + (pos.laterLit ? ' thru' : '')),
    childGut: (gut: readonly Gutter[], pos: RowPlace | null): Gutter[] => (pos === null ? [...gut] : [...gut, { v: !pos.last, lit: pos.laterLit }]),
  };
}
