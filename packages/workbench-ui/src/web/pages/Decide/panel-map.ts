/**
 * The right panel's two maps on this page (Decide `taskView`/`archView`, Decide:2817-2893, and the data layer
 * `auxArchModel`, Decide:3456-3487): what is open, lit and searched, the squares, labels and tips, as row options
 * for the shared layout (`maps/`). The tips' words are the board's (`words`, `countLine`, Decide:1387-1395, 2737-2745).
 */
import { countLine, relatedOf, STATE_WORDS as WORDS } from '../../components/MapThumb/index.js';
import { archRestLine, panelTextWidth } from '../../maps/rest-line.js';
import type { FocusRowOptions, MapRowOptions } from '../../maps/rows.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import { crumbsOf, findUnder, isUnder, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import type { MapUi } from './useDecideUi.js';

/** Every ancestor of the selection and of a short hit list is drawn open (the boards' `upOpen`). */
function forcedOpen<S extends MapSource>(tree: MapTree<S>, root: MapNode<S>, ids: readonly string[]): Set<string> {
  const forced = new Set<string>();
  for (const id of ids) {
    for (const n of crumbsOf(tree, id).slice(0, -1)) if (isUnder(tree, n.id, root.id)) forced.add(n.id);
  }
  return forced;
}

export type TaskMap<S extends MapSource> = { options: MapRowOptions<S>; hits: string[]; q: string };

/** 进入这一层 (`taskView` `drill`): the level holds while the selection is under it (a card may select a task elsewhere). */
export function taskMapOf<S extends MapSource>(tree: MapTree<S>, ui: MapUi, goalState: string): TaskMap<S> {
  const drilled = ui.drill === null ? undefined : tree.byId.get(ui.drill);
  const root = drilled !== undefined && (ui.sel === null || isUnder(tree, ui.sel, drilled.id)) ? drilled : tree.root;
  const outline = ui.view === 'outline';
  const sel = ui.sel !== null && tree.byId.has(ui.sel) && isUnder(tree, ui.sel, root.id) ? ui.sel : null;
  const q = ui.q.trim();
  const hits = q === '' ? [] : findUnder(root, (n) => n.name.includes(q));
  const forced = forcedOpen(tree, root, [...(sel === null ? [] : [sel]), ...(hits.length <= 12 ? hits : [])]);
  return {
    hits, q,
    options: {
      tree, root, sel, hits, rel: relatedOf(tree, sel), fold: ui.fold, unit: '项',
      isOpen: (n) => n === root || forced.has(n.id) || (ui.open[n.id] ?? (outline ? n.hasAct : false)),
      sqOf: (n, mode) => taskSquare(n, mode, goalState),
      tip: (n) => n.kids.length > 0 ? n.name + '，' + countLine(n, 'task') : n.name + '，' + (WORDS[n.st] ?? n.st) + (n.why ? '：' + n.why : ''),
      label: (n) => (n.kind === 'goal' ? { a: String(n.sat) + '/' + String(n.leaves) + ' 已满足', b: '' }
        : n.kids.length > 0 ? { a: String(n.sat) + '/' + String(n.leaves), b: '' } : { a: '', b: '' }),
    },
  };
}

export type ArchMap<S extends MapSource> = {
  options: FocusRowOptions<S>;
  /** 当前工作: only the paths to the work files are rows. */
  focus: boolean;
  hits: string[];
  q: string;
  nWork: number;
};

/**
 * The architecture map. `work` is the read's 当前工作 set (null: the whole tree was read). A lit conflict reads the
 * whole tree but draws only the files both Goals change as the work, none past the 12-file focus limit; its files are
 * the hits (Decide:3476-3483, 2857).
 */
export function archMapOf<S extends MapSource & { path?: string | undefined }>(tree: MapTree<S>, ui: MapUi, work: ReadonlySet<string> | null,
  panelWidth: number): ArchMap<S> {
  const root = (ui.aroot === null ? undefined : tree.byId.get(ui.aroot)) ?? tree.root;
  const under = (n: MapNode<S>) => isUnder(tree, n.id, root.id);
  const outline = ui.aview === 'outline';
  const sel = ui.asel !== null && tree.byId.has(ui.asel) && isUnder(tree, ui.asel, root.id) ? ui.asel : null;
  const q = ui.aq.trim().toLowerCase();
  const fileIds = [...tree.byId.values()].filter((n) => n.kind === 'file' && under(n));
  const conf = ui.conf !== null && ui.conf.files.length > 0 ? ui.conf.files : null;
  const pathOf = (n: MapNode<S>) => n.source.path ?? '';
  const hits = conf !== null ? conf.map((path) => fileIds.find((n) => pathOf(n) === path)?.id ?? '').filter((id) => id !== '')
    : q === '' ? [] : findUnder(root, (n) => n.name.toLowerCase().includes(q));
  const workFiles = conf !== null && work === null ? (conf.length > 12 ? [] : fileIds.filter((n) => conf.includes(pathOf(n))))
    : work === null ? [] : fileIds;
  const forced = forcedOpen(tree, root, [...(sel === null ? [] : [sel]), ...(hits.length <= 12 ? hits : [])]);
  const focus = ui.scope !== 'all';
  const onPath = new Set([root.id]);
  for (const id of [...workFiles.map((n) => n.id), ...(sel === null ? [] : [sel]), ...(hits.length <= 12 ? hits : [])]) {
    for (const n of crumbsOf(tree, id)) onPath.add(n.id);
  }
  const treeW = panelWidth - 32;
  const room = (n: MapNode<S>, depth: number, rest: readonly MapNode<S>[], inOutline: boolean) => (inOutline
    ? treeW - depth * 22 - 22 - 6 - 8 - (Math.min(8, rest.length) * 10 + (rest.length > 8 ? 10 : 0)) - 14 - 10 - 34
    : treeW - depth * 22 - 22 - rest.length * 12 - 12 - panelTextWidth(n.name) - 8 - 6);
  return {
    focus, hits, q, nWork: workFiles.length,
    options: {
      tree, root, sel, hits, rel: new Set(), fold: ui.fold, unit: '个文件', onPath,
      isOpen: (n) => n === root || forced.has(n.id) || (ui.aopen[n.id] ?? false),
      sqOf: (n, mode) => archSquare(n, mode),
      tip: (n) => n.kids.length > 0 ? n.name + '，' + countLine(n, 'arch') : n.name + '，' + (n.st === 'none' ? '本目标未改动' : WORDS[n.st] ?? n.st),
      label: (n) => (n.kids.length > 0 ? { a: fmt(n.leaves) + ' 个文件', b: '' } : { a: '', b: '' }),
      restLine: (rest, hasPath, n, depth, folded) => archRestLine(rest, hasPath, room(n, depth, rest, folded)),
    },
  };
}
