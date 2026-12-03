/**
 * What the right panel's node detail says before and after its read (Main.dc.html = Decide.dc.html, data mode):
 * a task map node from the tree alone (`taskDetail` through `tpDetail`), an architecture node (`archDetail`), and a
 * task's `graph/detail` answer laid over the tree's (`auxRenderVals`, Main:4983-5008). A wired page names no 负责 and
 * no 语义 for a task (lead 11-12 items 12 and 17): “—”.
 */
import { archSemOf, archSourceOf, countLine, depsOf, STATE_WORDS, type MapLook } from '../MapThumb/map-card.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { isActiveState, sqClassOf } from '../../maps/state.js';
import { crumbNameOf, crumbsOf, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import type { NodeDetailFile, NodeDetailItem, NodeDetailProps, NodeDetailRelation } from './NodeDetail.js';

export type DetailBase = Pick<NodeDetailProps, 'sq' | 'name' | 'tx' | 'word' | 'why' | 'crumbs' | 'sem' | 'rel'> & { group: boolean };
const filesOf = (n: MapNode) => (n.source as { files?: readonly string[] }).files ?? [];
export type DetailOn = { select(kind: 'task' | 'arch', id: string): void; relOver(id: string | null): void; file(path: string): NodeDetailFile };

const grp = (k: string, items: NodeDetailItem[], text: string | null): NodeDetailRelation => ({ k, items, files: [], lines: [], text });
/* tpDetail: a task in a list of tasks is hollow until it starts; 阶段 and 批次 keep their squares */
const TASK_LISTS = ['依赖', '后续', '任务', '重叠'];
const hollow = (rel: NodeDetailRelation[]) => rel.map((g) => (TASK_LISTS.includes(g.k)
  ? { ...g, items: g.items.map((it) => ({ ...it, sq: it.sq.replace(/\bs-pending\b/, 's-notyet') })) } : g));
/** A node's path for `NodeDetail`, short: the Goal as 目标 n, its whole name in the hover (polish 121-178 package 3). */
export const crumbRow = <S extends MapSource>(tree: MapTree<S>, id: string, go: (to: string) => void) =>
  crumbsOf(tree, id).map((c, i, all) => ({ name: crumbNameOf(c), tip: crumbNameOf(c) === c.name ? undefined : c.name, current: i === all.length - 1,
    onGo: () => go(c.id) }));

/** A task map node from the tree: a task's 依赖, 后续 and planned files; a group's 阶段, 批次 or active 任务. */
export function taskTreeDetail(tree: MapTree, id: string, goal: MapLook, on: DetailOn): DetailBase | null {
  const n = tree.byId.get(id);
  if (n === undefined) return null;
  const item = (t: MapNode, line: boolean): NodeDetailItem => ({
    name: t.name, sq: 'sq z8 ' + (t.kids.length > 0 ? taskSquare(t, 'collapsed', goal.st) : 's-' + t.st), onGo: () => on.select('task', t.id),
    ...(line ? { onOver: () => on.relOver(t.id), onOut: () => on.relOver(null) } : {}),
  });
  const crumbs = crumbRow(tree, id, (to) => on.select('task', to));
  if (n.kind === 'task') {
    const deps = depsOf(n).map((d) => tree.byId.get(d)).filter((t): t is MapNode => t !== undefined);
    const next = [...tree.byId.values()].filter((t) => depsOf(t).includes(n.id));
    const rel = [grp('依赖', deps.map((t) => item(t, true)), deps.length > 0 ? null : '无'), grp('后续', next.map((t) => item(t, true)), next.length > 0 ? null : '无')];
    const files = filesOf(n);
    if (files.length > 0) rel.push({ k: '文件', items: [], files: files.map(on.file), lines: [], text: null });
    return { sq: 'sq ' + sqClassOf(n.st), name: n.name, tx: 'tx-' + n.st, word: STATE_WORDS[n.st] ?? '', why: n.why ? '：' + n.why : '',
      crumbs, sem: '—', rel: hollow(rel), group: false };
  }
  const isRoot = n.kind === 'goal';
  const count = countLine(n, 'task');
  let rel: NodeDetailRelation[];
  if (isRoot) rel = [grp('阶段', n.kids.map((k) => item(k, false)), null)];
  else if (n.kids.some((k) => k.kids.length > 0)) rel = [grp('批次', n.kids.map((k) => item(k, false)), null)];
  else {
    const act = n.kids.filter((k) => isActiveState(k.st));
    rel = [grp('任务', act.slice(0, 8).map((k) => item(k, false)),
      act.length > 8 ? '另有 ' + String(act.length - 8) + ' 个' : act.length > 0 ? null : '没有进行中或需要处理的任务')];
  }
  return { sq: 'sq ' + (isRoot ? 's-' + goal.st : taskSquare(n, 'collapsed', goal.st)), name: n.name, tx: isRoot ? 'tx-' + goal.st : 'tx-plain',
    word: isRoot ? goal.word : count, why: isRoot ? ' · ' + count : '', crumbs, sem: '—', rel: hollow(rel), group: true };
}

/** An architecture node: the tasks that change it (named from the task tree), 依赖 (not read: “—”), its path. */
export function archTreeDetail(tree: MapTree, tasks: MapTree | null, id: string, on: DetailOn): DetailBase | null {
  const n = tree.byId.get(id);
  if (n === undefined) return null;
  const ids: string[] = [];
  const walk = (x: MapNode) => { for (const t of archSourceOf(x)?.tasks ?? []) if (!ids.includes(t)) ids.push(t); x.kids.forEach(walk); };
  walk(n);
  const known = ids.map((t) => tasks?.byId.get(t)).filter((t): t is MapNode => t !== undefined);
  const items = known.slice(0, 8).map((t) => ({ name: t.name, sq: 'sq z8 ' + sqClassOf(t.st), onGo: () => on.select('task', t.id) }));
  /* a task the tree cannot name draws no conclusion */
  const rel = [grp('任务', items, items.length === 0 ? (ids.length > 0 ? '—' : '本目标没有任务改动这里') : known.length > 8 ? '另有 ' + String(known.length - 8) + ' 个任务' : null)];
  if (n.kind !== 'system') rel.push(grp('依赖', [], '—'));
  const path = archSourceOf(n)?.path ?? '';
  if (path !== '') rel.push({ k: '路径', items: [], files: [on.file(path)], lines: [], text: null });
  const group = n.kids.length > 0;
  const own = archSourceOf(n)?.tasks?.length ?? 0;
  return {
    sq: 'sq ' + (group ? archSquare(n, 'collapsed') : sqClassOf(n.st)), name: n.name, tx: group ? 'tx-plain' : 'tx-' + n.st,
    word: group ? countLine(n, 'arch') : n.st === 'none' ? '本目标未改动' : STATE_WORDS[n.st] ?? '', why: !group && own > 0 ? '：' + String(own) + ' 个任务改动它' : '',
    crumbs: crumbRow(tree, id, (to) => on.select('arch', to)), sem: archSemOf(tree, n), rel, group,
  };
}

type ReadRel = { k: string; items?: Array<{ name: string; sq: string; id: string }>; files?: Array<{ full: string }>; lines?: string[]; hasText?: boolean; text?: string };

/** The task's read (`auxTaskDetailOf`) over the tree's detail: its state words and relations, wired as the tree's are. */
export function withReadDetail(base: DetailBase, view: Record<string, unknown>, on: DetailOn): DetailBase {
  const rel = (view.rel as ReadRel[]).map((g) => ({
    k: g.k, lines: g.lines ?? [], text: g.hasText ? g.text ?? '' : null, files: (g.files ?? []).map((f) => on.file(f.full)),
    items: (g.items ?? []).map((it) => ({ name: it.name, sq: it.sq, onGo: () => on.select('task', it.id), onOver: () => on.relOver(it.id), onOut: () => on.relOver(null) })),
  }));
  return { ...base, word: String(view.word), why: String(view.why), rel: hollow(rel) };
}
