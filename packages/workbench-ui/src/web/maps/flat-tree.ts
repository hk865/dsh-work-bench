import { sqClassOf } from './state.js';
import type { MapNode, MapSource } from './tree.js';
import {
  focusSets, rowGeo, rowMarks,
  type CombSquare, type FlatMap, type FocusSets, type Gutter, type MapRow, type MapRowOptions, type RowPlace,
} from './rows.js';

/** One child slot of an opened group: a node, or several done groups folded into one row. */
export type ChildItem<S extends MapSource> = { node: MapNode<S>; fold: null } | { node: null; fold: 'satg'; list: MapNode<S>[] };

const plainItems = <S extends MapSource>(kids: readonly MapNode<S>[]): ChildItem<S>[] => kids.map((node) => ({ node, fold: null }));

/**
 * The task-map page's children of an opened group: below the goal, two or more
 * groups that are all 已满足 and hold nothing selected, found or related fold
 * into one quiet row at the place of the first ("已满足 5 批 · 60 项"); opening
 * `<id>:satg` unfolds them.
 */
export function doneGroupItems<S extends MapSource>(
  n: MapNode<S>, fold: Readonly<Record<string, boolean>>, near: ReadonlySet<string>,
): ChildItem<S>[] {
  const kids = n.kids;
  if (n.kind === 'goal' || !kids.some((k) => k.kids.length > 0) || fold[n.id + ':satg'] === true) return plainItems(kids);
  const done = kids.filter((k) => k.kids.length > 0 && k.leaves > 0 && k.sat === k.leaves && !near.has(k.id));
  if (done.length < 2) return plainItems(kids);
  const set = new Set(done);
  const out: ChildItem<S>[] = [];
  let placed = false;
  for (const k of kids) {
    if (!set.has(k)) out.push({ node: k, fold: null });
    else if (!placed) { placed = true; out.push({ node: null, fold: 'satg', list: done }); }
  }
  return out;
}

const doneGroupsUnit = (list: readonly MapNode<MapSource>[]): string => (list[0]?.kind === 'batch' ? ' 批' : ' 个阶段');

/** A folded run of done groups: its name and its title. */
export function doneGroupsWords(list: readonly MapNode<MapSource>[]): { name: string; title: string } {
  const unit = doneGroupsUnit(list);
  return {
    name: '已满足 ' + list.length + unit + ' · ' + list.reduce((a, k) => a + k.leaves, 0) + ' 项',
    title: '展开这 ' + list.length + unit,
  };
}

/** Whether a child slot is on the lit path (a folded slot: any of its members). */
export const childLit = <S extends MapSource>(F: FocusSets<S>) =>
  (it: { node: MapNode<S> } | { node: null; list: readonly MapNode<S>[] }): boolean =>
    (it.node === null ? it.list.some((x) => F.lit.has(x.id)) : F.lit.has(it.node.id));

/**
 * 树: a group is one row; its folded children hang from a horizontal branch as
 * squares on ticks. Only a group that holds groups opens (`page`: any group).
 * Below the second level, once one sibling is open, the other closed groups
 * that could open drop their combs (their square still shows the state).
 */
export function flatTree<S extends MapSource>(o: MapRowOptions<S>): FlatMap<S> {
  const F = focusSets(o);
  const M = rowMarks(o, F);
  const page = o.variant === 'page';
  const rows: MapRow<S>[] = [];
  let y = 0;
  const isGroup = (n: MapNode<S>): boolean => n.kids.length > 0;
  const opens = (n: MapNode<S>): boolean => (page ? isGroup(n) : n.kids.some(isGroup));
  const anyLit = (arr: readonly MapNode<S>[]): boolean => arr.some(M.lit);
  const litItem = childLit(F);
  const leafRow = (k: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace): void => {
    const g = rowGeo(false, 'ln');
    rows.push({
      kind: 'line', id: k.id, node: k, depth, top: y, h: g.h, mid: g.mid, type: 'ln', open: false, canOpen: false, ex: null,
      cls: 'tr ln leaf' + M.dim(k) + M.on(k) + M.mark(k), gut: M.gut(gut), elb: M.elb(M.lit(k), pos),
      nb: 'nb' + M.mark(k), nc: 'nc', sq: 'sq ' + sqClassOf(k.st), name: k.name,
      why: page && k.id === o.sel ? k.why : '', a: '', b: '', strip: [], title: null, tip: o.tip(k),
    });
    y += g.h;
  };
  const foldRow = (n: MapNode<S>, list: MapNode<S>[], depth: number, gut: readonly Gutter[], pos: RowPlace): void => {
    const g = rowGeo(false, 'ln');
    const words = doneGroupsWords(list);
    rows.push({
      kind: 'fold', id: n.id + ':satg', foldKey: n.id + ':satg', node: null, depth, top: y, h: g.h, mid: g.mid, type: 'ln',
      open: false, canOpen: true, cls: 'tr ln fold' + (F.focus ? ' dim' : ''), gut: M.gut(gut), elb: M.elb(false, pos),
      nb: 'nb', nc: 'nc', sq: 'sq s-satisfied', name: words.name, why: '', a: '', b: '', strip: [], ex: false, tip: '展开', title: words.title,
    });
    y += g.h;
  };
  const walk = (n: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace | null, quiet: boolean): void => {
    const kids = n.kids;
    const isRoot = depth === 0;
    const canOpen = !isRoot && opens(n);
    const open = isRoot || (canOpen && o.isOpen(n));
    const comb = !open && !quiet && kids.length > 0 ? kids : null;
    const type = isRoot ? 'root' : comb !== null ? 'comb' : 'plain';
    const g = rowGeo(false, type);
    const lab = o.label(n);
    const sqMode = isRoot ? 'root' : open || comb !== null ? 'expanded' : 'collapsed';
    const squares: CombSquare<S>[] = (comb ?? []).map((k, j, all) => ({
      id: k.id, node: k, idx: j, isGroup: isGroup(k),
      cls: 'cc' + (j === all.length - 1 ? ' last' : '') + M.on(k) + (anyLit(all.slice(j + 1)) ? ' thru' : '') + M.mark(k) + M.dim(k),
      sq: 'sq ' + (isGroup(k) ? o.sqOf(k, 'collapsed') : sqClassOf(k.st)), tip: o.tip(k),
    }));
    rows.push({
      kind: 'branch', id: n.id, node: n, depth, top: y, h: g.h, mid: g.mid, type, open, canOpen,
      cls: 'tr br ' + type + M.dim(n) + M.on(n) + M.mark(n), gut: M.gut(gut), elb: M.elb(M.lit(n), pos),
      sqb: 'nc' + (open && kids.length > 0 ? ' stem' : '') + (open && anyLit(kids) ? ' lit' : '') + (comb !== null ? ' branch' : '')
        + (comb !== null && anyLit(comb) ? ' blit' : '') + M.mark(n),
      sq: 'sq ' + o.sqOf(n, sqMode), comb: squares, mini: false,
      lb: 'tr-lb' + (open && !isRoot ? ' is-open' : ''), name: n.name, a: lab.a, b: lab.b,
      ex: canOpen ? open : null, tip: o.tip(n),
      title: page ? null : o.tip(n) + (canOpen ? (open ? '。再点一次收起' : '。点一下展开') : ''),
    });
    y += g.h;
    if (!open) return;
    const childGut = M.childGut(gut, pos);
    const items = page ? doneGroupItems(n, o.fold, F.near) : plainItems(kids);
    const openKid = depth + 1 >= 2 && kids.some((k) => opens(k) && o.isOpen(k));
    items.forEach((it, i) => {
      const p2 = { last: i === items.length - 1, laterLit: items.slice(i + 1).some(litItem) };
      if (it.node === null) foldRow(n, it.list, depth + 1, childGut, p2);
      else if (isGroup(it.node)) walk(it.node, depth + 1, childGut, p2, openKid && opens(it.node));
      else leafRow(it.node, depth + 1, childGut, p2);
    });
  };
  walk(o.root, 0, [], null, false);
  return { rows, focus: F.focus, height: y };
}
