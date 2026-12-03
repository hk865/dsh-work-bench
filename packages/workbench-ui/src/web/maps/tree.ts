import { isActiveState, stateRank } from './state.js';

/**
 * What a map is drawn from: the view-model's raw trees (`GoalsTaskNode`,
 * `GoalsArchNode` in `view-model/goals.ts`) have this shape. Their own extra
 * fields (files, deps, sem, ...) stay on `MapNode.source`.
 */
export type MapSource = {
  id: string;
  name: string;
  kind: string;
  kids: readonly MapSource[];
  st?: string;
  why?: string;
};

/** The kind that counts as one leaf: a task in the task tree, a file in the architecture tree. */
export type LeafKind = 'task' | 'file';

/** A node with its place in the tree and the counts of the leaves below it. */
export type MapNode<S extends MapSource = MapSource> = {
  id: string;
  name: string;
  kind: string;
  /** A leaf's own state; a group's worst state below it; `empty` for a group with no leaf. */
  st: string;
  why: string;
  parent: string | null;
  depth: number;
  kids: MapNode<S>[];
  leaves: number;
  sat: number;
  /** Leaves whose state is not `none` (this goal changed them). */
  touched: number;
  /** Leaves outside the acceptance: intents and shelved work. */
  idle: number;
  cnt: Readonly<Record<string, number>>;
  worstAll: string;
  worstAct: string | null;
  hasAct: boolean;
  source: S;
};

export type MapTree<S extends MapSource = MapSource> = {
  root: MapNode<S>;
  byId: ReadonlyMap<string, MapNode<S>>;
};

const IDLE: ReadonlySet<string> = new Set(['future', 'deferred', 'cancelled']);

/**
 * Adds parent, depth and the leaf counts to a raw tree. A childless node of
 * `leafKind` is one leaf (a missing state reads `none`); any other childless
 * node (a stage no task belongs to, a goal without a plan, a module without a
 * file) counts nothing and reads `empty` (E3-2 ruling 4, lead 11-12 item 3, the
 * the old right panel's leaf-count rule). A group's state is its worst leaf's.
 * The input is not changed. A tree of `S` has kids of `S`, so each kid is read as `S`.
 */
export function finishTree<S extends MapSource>(source: S, leafKind: LeafKind): MapTree<S> {
  const byId = new Map<string, MapNode<S>>();
  const build = (src: S, parent: string | null, depth: number): MapNode<S> => {
    const node: MapNode<S> = {
      id: src.id, name: src.name, kind: src.kind, st: src.st ?? 'none', why: src.why ?? '', parent, depth, kids: [],
      leaves: 0, sat: 0, touched: 0, idle: 0, cnt: {}, worstAll: 'none', worstAct: null, hasAct: false, source: src,
    };
    /* The first node of an id wins: a catalog module lists its own directory as a path, so its file kid has the
       module's id. Keeping the ancestor makes every walk up by parent id reach a node earlier in pre-order, so it ends. */
    if (!byId.has(node.id)) byId.set(node.id, node);
    node.kids = src.kids.map((kid) => build(kid as S, node.id, depth + 1));
    aggregate(node, leafKind);
    return node;
  };
  return { root: build(source, null, 0), byId };
}

function aggregate(n: MapNode<MapSource>, leafKind: LeafKind): void {
  if (n.kids.length === 0) {
    if (n.kind !== leafKind) {
      n.st = 'empty';
      n.worstAll = 'empty';
      return;
    }
    n.leaves = 1;
    n.sat = n.st === 'satisfied' ? 1 : 0;
    n.touched = n.st === 'none' ? 0 : 1;
    n.idle = IDLE.has(n.st) ? 1 : 0;
    n.cnt = { [n.st]: 1 };
    n.worstAll = n.st;
    n.worstAct = isActiveState(n.st) ? n.st : null;
    n.hasAct = n.worstAct !== null;
    return;
  }
  const cnt: Record<string, number> = {};
  let wa = 'none';
  let wact: string | null = null;
  for (const k of n.kids) {
    n.leaves += k.leaves; n.sat += k.sat; n.touched += k.touched; n.idle += k.idle;
    for (const [st, c] of Object.entries(k.cnt)) cnt[st] = (cnt[st] ?? 0) + c;
    if (stateRank(k.worstAll) < stateRank(wa)) wa = k.worstAll;
    if (k.worstAct !== null && (wact === null || stateRank(k.worstAct) < stateRank(wact))) wact = k.worstAct;
  }
  /* every child is an empty group */
  if (n.leaves === 0) wa = 'empty';
  Object.assign(n, { cnt, worstAll: wa, worstAct: wact, hasAct: wact !== null, st: wa });
}

/** The root-to-node path (the breadcrumb), root first; empty for an unknown id. */
export function crumbsOf<S extends MapSource>(tree: MapTree<S>, id: string): MapNode<S>[] {
  const out: MapNode<S>[] = [];
  for (let n = tree.byId.get(id); n !== undefined; n = n.parent === null ? undefined : tree.byId.get(n.parent)) out.unshift(n);
  return out;
}

/** A node's name in a path or a card's 归属 (polish 121-178 package 3): the Goal as “目标 n” when it has a number (its
 * name is the page's own and can be long), anything else its name. */
export function crumbNameOf<S extends MapSource>(n: MapNode<S>): string {
  const ordinal = (n.source as { ordinal?: number | null }).ordinal;
  return n.kind === 'goal' && typeof ordinal === 'number' ? '目标 ' + String(ordinal) : n.name;
}

/** Whether `id` is `rootId` or below it. */
export function isUnder<S extends MapSource>(tree: MapTree<S>, id: string, rootId: string): boolean {
  return crumbsOf(tree, id).some((n) => n.id === rootId);
}

/** The ids below `root` (not itself) that match, in pre-order. */
export function findUnder<S extends MapSource>(root: MapNode<S>, pred: (n: MapNode<S>) => boolean): string[] {
  const out: string[] = [];
  const stack = root.kids.slice().reverse();
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (pred(n)) out.push(n.id);
    for (let i = n.kids.length - 1; i >= 0; i -= 1) stack.push(n.kids[i]!);
  }
  return out;
}
