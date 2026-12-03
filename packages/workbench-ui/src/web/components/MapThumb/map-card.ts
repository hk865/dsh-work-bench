/**
 * The right panel maps' words and overlays (Main.dc.html = Decide.dc.html, the data mode): the state and count words,
 * the hover card of a task or architecture node (`taskCard`, `archCard`, `cardHint`, `tpCard`, anchored at the node by
 * `thumbCardAt`), the dependency line of a hovered relation (`relPath` between `posOf`s), and the pins (at most
 * three, newest last). No page reads a real owner, so no card draws a 负责 row (lead 12-01 item 8 and the switch:
 * Main, Decide, Goals and Done alike).
 */
import type { HoverCardProps } from '../HoverCard/index.js';
import { posOf, relPath } from '../../maps/positions.js';
import type { CombSquare, MapRow } from '../../maps/rows.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { STATE_RANK, sqClassOf } from '../../maps/state.js';
import { thumbCardAt, type ThumbLayout } from '../../maps/thumb.js';
import { fmtCount } from '../../view-model/text.js';
import { crumbNameOf, crumbsOf, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';

/** The boards' state words (`words()`). */
export const STATE_WORDS: Readonly<Record<string, string>> = {
  decide: '需要你决定', failed: '失败', blocked: '受阻', running: '执行中', verifying: '验证中', waiting: '已暂停，可继续', claimable: '可领取',
  satisfied: '已满足', pending: '待执行', future: '未来意图', deferred: '已延后', cancelled: '已取消', none: '本目标未改动',
};
const COUNT_WORDS: Readonly<Record<string, string>> = { ...STATE_WORDS, waiting: '已暂停', none: '未改动' };
const URGENT = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'];

/** A group's counts (Main `countLine`): 改动 n / m 个文件 on the architecture map; on the task map n/m 已满足, and
 * 0/0 已满足 for a group with no task (SPEC-12: nothing is not “all satisfied”). */
export function countLine(n: MapNode, map: 'task' | 'arch'): string {
  const parts = STATE_RANK.filter((k) => (n.cnt[k] ?? 0) > 0 && k !== 'none' && k !== 'empty' && (map === 'arch' || k !== 'satisfied'))
    .map((k) => (COUNT_WORDS[k] ?? k) + ' ' + fmtCount(n.cnt[k] ?? 0));
  if (map === 'arch') {
    return n.touched > 0 ? '改动 ' + fmtCount(n.touched) + ' / ' + fmtCount(n.leaves) + ' 个文件' + (parts.length > 0 ? ' · ' + parts.join(' · ') : '')
      : fmtCount(n.leaves) + ' 个文件，本目标未改动';
  }
  if (n.leaves === 0) return '0/0 已满足';
  if (n.sat === n.leaves) return '全部已满足';
  return (n.sat > 0 ? String(n.sat) + '/' + String(n.leaves) + ' 已满足' + (parts.length > 0 ? ' · ' : '') : '') + parts.join(' · ');
}

/** A card's count line (`cardCount`): the urgent states after the share, else `countLine`. */
function cardCount(n: MapNode, map: 'task' | 'arch'): string {
  const parts = URGENT.filter((k) => (n.cnt[k] ?? 0) > 0).map((k) => (COUNT_WORDS[k] ?? k) + ' ' + fmtCount(n.cnt[k] ?? 0));
  if (parts.length === 0) return countLine(n, map);
  return [map === 'arch' ? '改动 ' + fmtCount(n.touched) + ' / ' + fmtCount(n.leaves) + ' 个文件' : String(n.sat) + '/' + String(n.leaves) + ' 已满足', ...parts].join(' · ');
}

/** The levels between the root and the node (`shortPath`), else its parent: the Goal named short
 * (`crumbNameOf`, polish 121-178 package 3). */
function shortPath<S extends MapSource>(tree: MapTree<S>, n: MapNode<S>): string {
  const up = crumbsOf(tree, n.id).slice(1, -1).map((c) => c.name);
  const parent = n.parent === null ? undefined : tree.byId.get(n.parent);
  return up.length > 0 ? up.join(' / ') : parent !== undefined ? crumbNameOf(parent) : '';
}

/** The Goal the task map belongs to: its display state and word. */
export type MapLook = { st: string; word: string };
export type CardBody = Omit<HoverCardProps, 'placement' | 'hint'>;

const pathRows = (path: string) => (path !== '' ? [{ k: '归属', v: path }] : []);

/** A task map node's card (`taskCard` through `tpCard`): a task that has not started is hollow; a task's 归属 ends
 * with its `graph/hover` module (T-B10). */
export function taskCardOf<S extends MapSource>(tree: MapTree<S>, n: MapNode<S>, goal: MapLook, moduleOf: (taskId: string) => string): CardBody {
  const at = shortPath(tree, n);
  const mod = n.kind === 'task' ? moduleOf(n.id) : '';
  const rows = pathRows(mod !== '' ? (at !== '' ? at + ' · ' + mod : mod) : at);
  if (n.kind === 'goal') return { name: n.name, lead: 'sq z10 s-' + goal.st, rows, state: { word: goal.word, tx: 'tx-' + goal.st, tail: ' · ' + cardCount(n, 'task') } };
  if (n.kids.length === 0) {
    return { name: n.name, lead: 'sq z10 ' + sqClassOf(n.st), rows, state: { word: STATE_WORDS[n.st] ?? '', tx: 'tx-' + n.st, tail: n.why ? '：' + n.why : '' } };
  }
  return { name: n.name, lead: 'sq z10 ' + taskSquare(n, 'collapsed', goal.st), rows, state: { word: cardCount(n, 'task'), tx: 'tx-plain', tail: '' } };
}

/** An architecture node's own fields (`GoalsArchNode`): its module's responsibility, a file's path and tasks. */
export const archSourceOf = (n: MapNode | undefined | null) =>
  n?.source as (MapSource & { sem?: string; path?: string; tasks?: readonly string[]; both?: boolean }) | undefined;

/** The module a node belongs to (itself when it is one). */
function moduleNodeOf(tree: MapTree, n: MapNode): MapNode | null {
  for (let m: MapNode | undefined = n; m !== undefined; m = m.parent === null ? undefined : tree.byId.get(m.parent)) if (m.kind === 'module') return m;
  return null;
}

/** A node's 语义 (`archCard`/`archDetail`, data mode): a file takes its parent's or module's, a group its own or its module's. */
export function archSemOf(tree: MapTree, n: MapNode): string {
  const mod = archSourceOf(moduleNodeOf(tree, n))?.sem;
  const parent = archSourceOf(n.parent === null ? undefined : tree.byId.get(n.parent))?.sem;
  return (n.kind === 'file' ? parent || mod : archSourceOf(n)?.sem || mod) || '';
}

/** An architecture node's card (`archCard`): a file names up to three of the tasks that change it. */
export function archCardOf(tree: MapTree, tasks: MapTree | null, n: MapNode): CardBody {
  const sem = archSemOf(tree, n);
  const rows = [...pathRows(shortPath(tree, n)), ...(sem !== '' ? [{ k: '语义', v: sem, clamp2: true }] : [])];
  if (n.kids.length > 0) return { name: n.name, lead: 'sq z10 ' + archSquare(n, 'collapsed'), rows, state: { word: cardCount(n, 'arch'), tx: 'tx-plain', tail: '' } };
  const known = (archSourceOf(n)?.tasks ?? []).map((id) => tasks?.byId.get(id)).filter((t): t is MapNode => t !== undefined);
  return {
    name: n.name, lead: 'sq z10 ' + sqClassOf(n.st), rows,
    state: { word: n.st === 'none' ? '本目标未改动' : STATE_WORDS[n.st] ?? '', tx: 'tx-' + n.st, tail: archSourceOf(n)?.both ? '，两个目标都要改' : '' },
    ...(known.length > 0 ? { items: { k: '任务', list: known.slice(0, 3).map((t) => ({ name: t.name, sq: 'sq z8 ' + sqClassOf(t.st) })),
      more: known.length > 3 ? '另有 ' + String(known.length - 3) + ' 个任务' : null } } : {}),
  };
}

/** The card's last line (`cardHint`): what a click does here. */
function cardHint(rows: readonly MapRow[], id: string, sel: string | null, opensCard: boolean): string {
  const row = rows.find((r) => r.id === id);
  const host = row === undefined ? rows.find((r) => r.kind === 'branch' && r.comb.some((k) => k.id === id)) : undefined;
  const what = host?.kind === 'branch' && host.mini ? '点一下画出它的路径'
    : row !== undefined && row.canOpen ? (!row.open ? '点一下展开' : id === sel ? '再点一次收起' : '点一下看详情')
      : id === sel ? '再点一次取消选中' : opensCard ? '点一下打开决定卡' : '点一下看详情';
  return what + ' · 双击固定 · 右键新标签打开';
}

/** The hovered node's card, under its row or square (over it without room there), inside the pane; null: none drawn. */
export function mapCardOf<S extends MapSource>(o: {
  layout: ThumbLayout<S>; at: { x: number; y: number }; tree: MapTree<S>; hover: string | null; sel: string | null;
  body(n: MapNode<S>): CardBody;
  /** Decide: a click on this task opens its decision card (the hint says so). */
  opensCard?: ((id: string) => boolean) | undefined;
}): HoverCardProps | null {
  const n = o.hover === null ? undefined : o.tree.byId.get(o.hover);
  const place = o.hover === null ? null : thumbCardAt(o.layout, o.hover, o.at);
  if (n === undefined || place === null) return null;
  return { ...o.body(n), placement: { kind: 'map', box: place.box, side: 'below', within: '.pane' },
    hint: place.hint ?? cardHint(o.layout.flat.rows, n.id, o.sel, o.opensCard?.(n.id) === true) };
}

/** A task's dependencies (`GoalsTaskNode.deps`). */
export const depsOf = (n: MapNode | undefined) => (n?.source as { deps?: readonly string[] } | undefined)?.deps ?? [];

/** A selected task's relations on the task map (`taskView` `rel`): what it depends on and what follows it. */
export function relatedOf<S extends MapSource>(tree: MapTree<S>, sel: string | null): Set<string> {
  const n = sel === null ? undefined : tree.byId.get(sel);
  if (n === undefined || n.kind !== 'task') return new Set();
  return new Set([...depsOf(n).filter((id) => tree.byId.has(id)), ...[...tree.byId.values()].filter((t) => depsOf(t).includes(n.id)).map((t) => t.id)]);
}

/** The line from a dependency to the selected task (or from it to what follows) while that relation is hovered. */
export function relLineOf<S extends MapSource>(layout: ThumbLayout<S>, tree: MapTree<S>, sel: string | null, relHover: string | null,
  outline: boolean): { d: string; head: string } | null {
  if (sel === null || relHover === null || !relatedOf(tree, sel).has(relHover)) return null;
  const isDep = depsOf(tree.byId.get(sel)).includes(relHover);
  const a = posOf(layout.pos, tree, isDep ? relHover : sel);
  const b = posOf(layout.pos, tree, isDep ? sel : relHover);
  return a !== null && b !== null && a !== b ? relPath(a, b, outline) : null;
}

/** What a click on the map changes: the selection, the groups the person opened, a fold row's run. */
export type MapPick = { sel?: string | null; open?: Record<string, boolean> };

/** A click on a row or a comb square (Main `wire`/`pickNode`, Decide the same): a group opens, then selects, then
 * closes; a leaf toggles; a group's square selects it and opens its row; a fold row opens its run. */
export function pickNode(sel: string | null, open: Readonly<Record<string, boolean>>, write: (pick: MapPick) => void, fold?: (key: string) => void) {
  return (row: MapRow, square?: CombSquare): void => {
    if (row.kind === 'fold') { fold?.(row.foldKey); return; }
    if (square !== undefined) {
      write(square.isGroup ? { sel: square.id, open: { ...open, [row.id]: true } } : { sel: sel === square.id ? null : square.id });
      return;
    }
    if (!row.canOpen) write({ sel: sel === row.id ? null : row.id });
    else if (!row.open) write({ sel: row.id, open: { ...open, [row.id]: true } });
    else if (sel === row.id) write({ open: { ...open, [row.id]: false } });
    else write({ sel: row.id });
  };
}

/** The groups a double-click (固定) opens: a group row itself, or a group square's row (`pinIt`'s `openIds`). */
export function pinOpens(rows: readonly MapRow[], id: string): string[] {
  const row = rows.find((r) => r.id === id);
  if (row !== undefined) return row.canOpen ? [id] : [];
  const host = rows.find((r) => r.kind === 'branch' && r.comb.some((k) => k.id === id && k.isGroup));
  return host === undefined ? [] : [host.id];
}

/** A pinned node of one of the two maps. */
export type MapPin = { kind: 'task' | 'arch'; id: string };

export const withoutPin = (pins: readonly MapPin[], kind: MapPin['kind'], id: string): MapPin[] =>
  pins.filter((p) => !(p.kind === kind && p.id === id));
/** Pinning moves a node to the end of at most three pins (`pinIt`). */
export const withPin = (pins: readonly MapPin[], kind: MapPin['kind'], id: string): MapPin[] =>
  [...withoutPin(pins, kind, id), { kind, id }].slice(-3);

/** The node whose detail shows under a map: the selection, else the newest pin still on it. */
export function detailIdOf(sel: string | null, pins: readonly MapPin[], kind: MapPin['kind'], has: (id: string) => boolean): string | null {
  if (sel !== null) return sel;
  return pins.filter((p) => p.kind === kind && has(p.id)).at(-1)?.id ?? null;
}
