import { sqClassOf } from './state.js';
import type { MapNode, MapSource } from './tree.js';
import { childLit, doneGroupItems, doneGroupsWords, type ChildItem } from './flat-tree.js';
import { focusSets, rowGeo, rowMarks, type FlatMap, type Gutter, type MapRow, type MapRowOptions, type RowPlace } from './rows.js';

type Run = 'sat' | 'idle' | 'none';
type OutlineItem<S extends MapSource> = ChildItem<S> | { node: null; fold: Run; list: MapNode<S>[] };

/** A run's square state and the words before its count. */
const RUN: Record<Run, [string, string]> = { sat: ['satisfied', '已满足 '], idle: ['future', '未来意图 '], none: ['none', '未改动 '] };

const runOf = (st: string): Run | null => (st === 'satisfied' ? 'sat'
  : st === 'future' || st === 'deferred' || st === 'cancelled' ? 'idle' : st === 'none' ? 'none' : null);

/**
 * 大纲: every node a named row. Among an opened group's leaves, two or more
 * 已满足 / 未来意图 / 未改动 that are not selected, found or related fold into
 * one row each (已满足 first, the rest in order, then 未来意图, then 未改动);
 * opening `<id>:<run>` lists them. `page`: done groups fold as in the tree.
 */
export function flatOutline<S extends MapSource>(o: MapRowOptions<S>): FlatMap<S> {
  const F = focusSets(o);
  const M = rowMarks(o, F);
  const rows: MapRow<S>[] = [];
  let y = 0;
  const hitSet = new Set(o.hits);
  const isGroup = (n: MapNode<S>): boolean => n.kids.length > 0;
  const litItem = childLit(F);
  const anyLit = (items: readonly OutlineItem<S>[]): boolean => items.some(litItem);
  const childItems = (n: MapNode<S>): OutlineItem<S>[] => {
    if (n.kids.some(isGroup)) return o.variant === 'page' ? doneGroupItems(n, o.fold, F.near) : n.kids.map((node) => ({ node, fold: null }));
    const keep: OutlineItem<S>[] = [];
    const runs: Record<Run, MapNode<S>[]> = { sat: [], idle: [], none: [] };
    for (const k of n.kids) {
      const run = runOf(k.st);
      if (run === null || k.id === o.sel || hitSet.has(k.id) || o.rel.has(k.id)) keep.push({ node: k, fold: null });
      else runs[run].push(k);
    }
    const items: OutlineItem<S>[] = [];
    const push = (run: Run): void => {
      const list = runs[run];
      if (list.length === 0) return;
      if (list.length < 2 || o.fold[n.id + ':' + run] === true) list.forEach((node) => items.push({ node, fold: null }));
      else items.push({ node: null, fold: run, list });
    };
    push('sat'); items.push(...keep); push('idle'); push('none');
    return items;
  };
  const walk = (n: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace | null): void => {
    const kids = n.kids;
    const hasKids = kids.length > 0;
    const isRoot = depth === 0;
    const open = isRoot || (hasKids && o.isOpen(n));
    const items = open && hasKids ? childItems(n) : [];
    const g = rowGeo(true, isRoot ? 'root' : 'ln');
    const lab = o.label(n);
    rows.push({
      kind: 'line', id: n.id, node: n, depth, top: y, h: g.h, mid: g.mid, type: isRoot ? 'root' : 'ln', open, canOpen: hasKids && !isRoot,
      cls: 'tr ln' + (isRoot ? ' root' : '') + (hasKids ? '' : ' leaf') + M.dim(n) + M.on(n) + M.mark(n),
      gut: M.gut(gut), elb: M.elb(M.lit(n), pos),
      nb: 'nb' + M.mark(n) + (open && !isRoot ? ' is-open' : ''), nc: 'nc' + (open && hasKids ? ' stem' : '') + (anyLit(items) ? ' lit' : ''),
      sq: 'sq ' + (isRoot ? o.sqOf(n, 'root') : hasKids ? o.sqOf(n, open ? 'expanded' : 'collapsed') : sqClassOf(n.st)),
      name: n.name, why: n.id === o.sel ? n.why : '', a: lab.a, b: lab.b,
      strip: hasKids && !open ? kids.slice(0, 8).map((k) => 'sq z8 ' + (isGroup(k) ? o.sqOf(k, 'collapsed') : sqClassOf(k.st))) : [],
      ex: hasKids && !isRoot ? open : null, tip: o.tip(n), title: null,
    });
    y += g.h;
    const childGut = M.childGut(gut, pos);
    items.forEach((it, i) => {
      const p2 = { last: i === items.length - 1, laterLit: anyLit(items.slice(i + 1)) };
      if (it.node !== null) { walk(it.node, depth + 1, childGut, p2); return; }
      const gg = rowGeo(true, 'ln');
      const key = n.id + ':' + it.fold;
      const words = it.fold === 'satg' ? doneGroupsWords(it.list)
        : { name: RUN[it.fold][1] + it.list.length + ' ' + o.unit, title: '展开这 ' + it.list.length + ' ' + o.unit };
      rows.push({
        kind: 'fold', id: key, foldKey: key, node: null, depth: depth + 1, top: y, h: gg.h, mid: gg.mid, type: 'ln', open: false, canOpen: true,
        cls: 'tr ln fold' + (F.focus ? ' dim' : ''), gut: M.gut(childGut), elb: M.elb(false, p2), nb: 'nb', nc: 'nc',
        sq: 'sq s-' + (it.fold === 'satg' ? 'satisfied' : RUN[it.fold][0]), name: words.name, why: '', a: '', b: '', strip: [],
        ex: false, tip: '展开', title: words.title,
      });
      y += gg.h;
    });
  };
  walk(o.root, 0, [], null);
  return { rows, focus: F.focus, height: y };
}
