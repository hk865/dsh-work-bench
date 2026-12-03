import { sqClassOf, worstState } from './state.js';
import type { MapNode, MapSource } from './tree.js';
import { focusSets, rowGeo, rowMarks, type FlatMap, type FocusRowOptions, type Gutter, type MapRow, type RowPlace } from './rows.js';

/**
 * 当前工作 (树): only the paths from the root to `onPath`. Every group on a path
 * is one row; the rest of its children hang from its branch as compact squares
 * (no names) and its label says what they hold (`restLine`). Its children on
 * a path are rows below.
 */
export function focusTree<S extends MapSource>(o: FocusRowOptions<S>): FlatMap<S> {
  const F = focusSets(o);
  const M = rowMarks(o, F);
  const on = o.onPath;
  const rows: MapRow<S>[] = [];
  let y = 0;
  const isGroup = (n: MapNode<S>): boolean => n.kids.length > 0;
  const anyLit = (arr: readonly MapNode<S>[]): boolean => arr.some(M.lit);
  const leafRow = (k: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace): void => {
    const g = rowGeo(false, 'ln');
    rows.push({
      kind: 'line', id: k.id, node: k, depth, top: y, h: g.h, mid: g.mid, type: 'ln', open: false, canOpen: false, ex: null,
      cls: 'tr ln leaf' + M.dim(k) + M.on(k) + M.mark(k), gut: M.gut(gut), elb: M.elb(M.lit(k), pos),
      nb: 'nb' + M.mark(k), nc: 'nc', sq: 'sq ' + sqClassOf(k.st), name: k.name, why: o.whyOf?.(k) ?? '',
      a: '', b: '', strip: [], title: null, tip: o.tip(k),
    });
    y += g.h;
  };
  const walk = (n: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace | null): void => {
    const isRoot = depth === 0;
    const path = n.kids.filter((k) => on.has(k.id));
    const rest = n.kids.filter((k) => !on.has(k.id));
    const type = isRoot ? 'root' : rest.length > 0 ? 'comb' : 'plain';
    const g = rowGeo(false, type);
    rows.push({
      kind: 'branch', id: n.id, node: n, depth, top: y, h: g.h, mid: g.mid, type, open: path.length > 0, canOpen: false,
      cls: 'tr br ' + type + M.dim(n) + M.on(n) + M.mark(n), gut: M.gut(gut), elb: M.elb(M.lit(n), pos),
      sqb: 'nc' + (path.length > 0 ? ' stem' : '') + (path.length > 0 && anyLit(path) ? ' lit' : '') + (rest.length > 0 ? ' branch' : '') + M.mark(n),
      sq: 'sq ' + o.sqOf(n, isRoot ? 'root' : 'expanded'), mini: true,
      comb: rest.map((k, j) => ({
        id: k.id, node: k, idx: j, isGroup: isGroup(k), cls: 'cc' + (j === rest.length - 1 ? ' last' : '') + M.mark(k) + M.dim(k),
        sq: 'sq ' + (isGroup(k) ? o.sqOf(k, 'collapsed') : sqClassOf(k.st)), tip: o.tip(k),
      })),
      lb: 'tr-lb', name: n.name, a: rest.length > 0 ? o.restLine(rest, path.length > 0, n, depth, false) : o.label(n).a, b: '',
      ex: null, tip: o.tip(n), title: o.tip(n),
    });
    y += g.h;
    const childGut = M.childGut(gut, pos);
    path.forEach((k, i) => {
      const p2 = { last: i === path.length - 1, laterLit: anyLit(path.slice(i + 1)) };
      if (isGroup(k)) walk(k, depth + 1, childGut, p2); else leafRow(k, depth + 1, childGut, p2);
    });
  };
  walk(o.root, 0, [], null);
  return { rows, focus: F.focus, height: y };
}

type FocusItem<S extends MapSource> = { node: MapNode<S>; onPath: boolean } | { node: null; rest: MapNode<S>[] };

/**
 * 当前工作 (大纲): every node on a path is a named row; the rest of an opened
 * group's children is one quiet row (its `restLine` and up to 8 compact
 * squares); opening `<id>:rest` lists them by name.
 */
export function focusOutline<S extends MapSource>(o: FocusRowOptions<S>): FlatMap<S> {
  const F = focusSets(o);
  const M = rowMarks(o, F);
  const on = o.onPath;
  const rows: MapRow<S>[] = [];
  let y = 0;
  const isGroup = (n: MapNode<S>): boolean => n.kids.length > 0;
  const anyLit = (items: readonly FocusItem<S>[]): boolean => items.some((it) => it.node !== null && M.lit(it.node));
  const kidSq = (k: MapNode<S>): string => 'sq z8 ' + (isGroup(k) ? o.sqOf(k, 'collapsed') : sqClassOf(k.st));
  const walk = (n: MapNode<S>, depth: number, gut: readonly Gutter[], pos: RowPlace | null, onPath: boolean): void => {
    const isRoot = depth === 0;
    const hasKids = n.kids.length > 0;
    const path = onPath && hasKids ? n.kids.filter((k) => on.has(k.id)) : [];
    const open = isRoot || path.length > 0;
    const rest = n.kids.filter((k) => !on.has(k.id));
    const listed = rest.length < 2 || o.fold[n.id + ':rest'] === true;
    const items: FocusItem<S>[] = !open || !hasKids ? []
      : listed ? n.kids.map((k) => ({ node: k, onPath: on.has(k.id) }))
        : [...path.map((k) => ({ node: k, onPath: true })), ...(rest.length > 0 ? [{ node: null, rest }] : [])];
    const g = rowGeo(true, isRoot ? 'root' : 'ln');
    rows.push({
      kind: 'line', id: n.id, node: n, depth, top: y, h: g.h, mid: g.mid, type: isRoot ? 'root' : 'ln', open, canOpen: false,
      cls: 'tr ln' + (isRoot ? ' root' : '') + (hasKids ? '' : ' leaf') + M.dim(n) + M.on(n) + M.mark(n),
      gut: M.gut(gut), elb: M.elb(M.lit(n), pos),
      nb: 'nb' + M.mark(n), nc: 'nc' + (open && hasKids ? ' stem' : '') + (anyLit(items) ? ' lit' : ''),
      sq: 'sq ' + (isRoot ? o.sqOf(n, 'root') : hasKids ? o.sqOf(n, open ? 'expanded' : 'collapsed') : sqClassOf(n.st)),
      name: n.name, why: '', a: o.label(n).a, b: '', strip: hasKids && !open ? n.kids.slice(0, 8).map(kidSq) : [],
      ex: null, tip: o.tip(n), title: null,
    });
    y += g.h;
    const childGut = M.childGut(gut, pos);
    items.forEach((it, i) => {
      const p2 = { last: i === items.length - 1, laterLit: anyLit(items.slice(i + 1)) };
      if (it.node !== null) { walk(it.node, depth + 1, childGut, p2, it.onPath); return; }
      const gg = rowGeo(true, 'ln');
      const key = n.id + ':rest';
      rows.push({
        kind: 'fold', id: key, foldKey: key, node: null, depth: depth + 1, top: y, h: gg.h, mid: gg.mid, type: 'ln', open: false, canOpen: true,
        cls: 'tr ln fold' + (F.focus && !it.rest.some(F.bright) ? ' dim' : ''), gut: M.gut(childGut), elb: M.elb(false, p2), nb: 'nb', nc: 'nc',
        sq: 'sq s-' + it.rest.reduce((a, k) => worstState(a, k.worstAll), 'none'),
        name: o.restLine(it.rest, path.length > 0, n, depth + 1, true), why: '', a: '', b: it.rest.length > 8 ? '…' : '',
        strip: it.rest.slice(0, 8).map(kidSq), ex: false, tip: '列出名字', title: '列出这 ' + it.rest.length + ' 项的名字',
      });
      y += gg.h;
    });
  };
  walk(o.root, 0, [], null, true);
  return { rows, focus: F.focus, height: y };
}
