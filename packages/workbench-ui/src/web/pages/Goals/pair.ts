/**
 * The Goals page's two maps as pure data (Goals.dc.html `pairModel`, `pairTaskModel` and their counts, cards and
 * details, GB:844-1104): 架构图 is the adopted architecture with each file's tasks of the two conflict Goals, 任务图
 * the two Goals' plans with the tasks on the overlapping files lit. The layout itself is `maps/`; this file only
 * says what a node is, how it is counted and what its card and detail say. The pair is the conflict's two Goals
 * (earlier first); the board took the first two Goals of the list, the same pair whenever they are those two.
 */
import { crumbsOf, finishTree, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import { isActiveState, sqClassOf, STATE_RANK, worstState } from '../../maps/state.js';
import { archSquare, doneShare } from '../../maps/squares.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import type { SquareMode } from '../../maps/rows.js';
import type { GoalsArchNode, GoalsData, GoalsTaskNode } from '../../view-model/goals.js';

/** The board's state words (GB:663-667, Main's vocabulary) and the count words. */
const W: Readonly<Record<string, string>> = {
  decide: '需要你决定', failed: '失败', blocked: '受阻', running: '执行中', verifying: '验证中', waiting: '已暂停，可继续', claimable: '可领取',
  satisfied: '已满足', pending: '待执行', future: '未来意图', deferred: '已延后', cancelled: '已取消', none: '本目标未改动',
};
const CW: Readonly<Record<string, string>> = { ...W, waiting: '已暂停', none: '未改动' };
const ATTENTION = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'];

type TaskLite = { id: string; name: string; st?: string | undefined; files?: readonly string[] | undefined };
/** An architecture node with the two Goals' tasks that change it (`a`: the earlier Goal, `b`: the later one). */
export type ArchSrc = Omit<GoalsArchNode, 'kids'> & { a: TaskLite[]; b: TaskLite[]; both: boolean; kids: ArchSrc[] };
export type TaskSrc = GoalsTaskNode;
type Count = { a: number; b: number; ab: number };

/** What both maps need about the page: the pair, each Goal's place in the order, square and word. */
export type PairCtx = {
  pair: readonly string[];
  num: ReadonlyMap<string, number>;
  goalSq: ReadonlyMap<string, string>;
  goalWord: ReadonlyMap<string, string>;
  overlap: readonly string[];
  hitA: readonly TaskLite[];
  hitB: readonly TaskLite[];
};

export type ArchModel = { tree: MapTree<ArchSrc>; counts: ReadonlyMap<string, Count>; aFiles: string[]; bFiles: string[] };
export type TaskModel = { tree: MapTree<TaskSrc>; hit: ReadonlySet<string> };

export function pairCtxOf(data: GoalsData): PairCtx {
  const c = data.conflict;
  return {
    pair: c === null ? [] : [c.earlierId, c.laterId].filter((id) => id !== ''),
    num: new Map(data.goals.map((g) => [g.id, g.pos])),
    goalSq: new Map(data.goals.map((g) => [g.id, 's-' + g.st])),
    goalWord: new Map(data.goals.map((g) => [g.id, g.statusWord])),
    overlap: c === null ? [] : c.files.map((f) => f.path),
    hitA: c === null ? [] : c.hitA,
    hitB: c === null ? [] : c.hitB,
  };
}

const stOf = (list: readonly TaskLite[]) => list.reduce((a, t) => worstState(a, t.st ?? 'none'), 'none');

/** `pairModel` (GB:850-903): a file's square is 需要你决定 while the card is open, else the most urgent state of the two Goals' tasks on it. */
export function archModel(data: GoalsData): ArchModel {
  const c = data.conflict;
  const byGoal = new Map<string, TaskLite[]>();
  const walk = (n: GoalsTaskNode): void => {
    const goal = n.goal ?? (n.kind === 'goal' ? n.id : null);
    if (n.kind === 'task' && goal !== null) byGoal.set(goal, [...(byGoal.get(goal) ?? []), n]);
    n.kids.forEach(walk);
  };
  if (data.maps.task !== null) walk(data.maps.task);
  const tasksA = c === null ? [] : byGoal.get(c.earlierId) ?? c.hitA;
  const tasksB = c === null ? [] : byGoal.get(c.laterId) ?? c.hitB;
  const on = (list: readonly TaskLite[], path: string) => list.filter((t) => (t.files ?? []).includes(path));
  const attach = (n: GoalsArchNode): ArchSrc => {
    if (n.kids.length > 0) return { ...n, kids: n.kids.map(attach), a: [], b: [], both: false };
    const file = n.kind === 'file';
    const path = n.path ?? n.id;
    const a = file ? on(tasksA, path) : [];
    const b = file ? on(tasksB, path) : [];
    const both = file && (n.both === true || (a.length > 0 && b.length > 0));
    const st = !file ? n.st : n.hit === true && c?.open === true ? 'decide' : worstState(stOf(a), stOf(b));
    return { ...n, kids: [], a, b, both, st: st ?? 'none' };
  };
  const raw: GoalsArchNode = data.maps.arch ?? { id: 'ARCH', name: data.projectName || '架构', kind: 'system', st: 'none', kids: [] };
  const tree = finishTree<ArchSrc>(attach(raw), 'file');
  const counts = new Map<string, Count>();
  const count = (n: MapNode<ArchSrc>): Count => {
    const own = n.kids.length === 0
      ? { a: n.source.a.length > 0 ? 1 : 0, b: n.source.b.length > 0 ? 1 : 0, ab: n.source.both ? 1 : 0 }
      : n.kids.map(count).reduce((x, y) => ({ a: x.a + y.a, b: x.b + y.b, ab: x.ab + y.ab }), { a: 0, b: 0, ab: 0 });
    if (!counts.has(n.id)) counts.set(n.id, own);
    return own;
  };
  count(tree.root);
  const files = [...tree.byId.values()].filter((n) => n.kind === 'file');
  return { tree, counts, aFiles: files.filter((n) => n.source.a.length > 0).map((n) => n.id), bFiles: files.filter((n) => n.source.b.length > 0).map((n) => n.id) };
}

/** `pairTaskModel` (GB:1009-1018): project → the two Goals → stages → tasks; the tasks on the overlap are the hits. */
export function taskModel(data: GoalsData): TaskModel {
  const raw: GoalsTaskNode = data.maps.task ?? { id: 'GOALS', name: data.projectName || '项目', kind: 'project', st: 'none', kids: [] };
  const c = data.conflict;
  return { tree: finishTree<TaskSrc>(raw, 'task'), hit: new Set(c === null ? [] : [...c.hitA, ...c.hitB].map((t) => t.id)) };
}

/** The ids of every node on the way from each target up to the root. */
export function pathTo<S extends MapSource>(tree: MapTree<S>, targets: readonly string[]): Set<string> {
  const on = new Set<string>();
  for (const t of targets) {
    for (let n = tree.byId.get(t); n !== undefined && !on.has(n.id); n = n.parent === null ? undefined : tree.byId.get(n.parent)) on.add(n.id);
  }
  return on;
}

/* ------------------------------------------------------------------ the compact squares' line */

/** `restLine` (GB:909-918): "另 5 个模块，69 个文件" (+ "，两个目标都不改"); `short` drops the tail when the row does not fit. */
export function archRest(rest: readonly MapNode<ArchSrc>[], hasPath: boolean, short: boolean): string {
  const U: Record<string, string> = { module: '模块', sub: '子模块', dir: '文件夹', file: '文件' };
  const uw = (k: MapNode<ArchSrc>) => U[k.kind] ?? '项';
  const unit = rest.every((k) => uw(k) === uw(rest[0]!)) ? uw(rest[0]!) : rest.every((k) => k.kind === 'sub' || k.kind === 'dir') ? '组' : '项';
  const files = rest.reduce((a, k) => a + k.leaves, 0);
  const touched = rest.reduce((a, k) => a + k.touched, 0);
  return (hasPath ? '另 ' : '') + String(rest.length) + ' 个' + unit + (rest[0]!.kind === 'file' ? '' : '，' + fmt(files) + ' 个文件')
    + (touched > 0 || short ? '' : '，两个目标都不改');
}

/** `taskRestLine` (GB:1040-1046): "另 4 个阶段 · 需要你决定 1", "另 2 个阶段，5 个任务". */
export function taskRest(rest: readonly MapNode<TaskSrc>[], hasPath: boolean, short: boolean): string {
  const U: Record<string, string> = { goal: '目标', stage: '阶段', task: '任务' };
  const k0 = rest[0]!.kind;
  const n = rest.reduce((a, k) => a + k.leaves, 0);
  const alert = ['decide', 'failed', 'blocked'].map((x) => [x, rest.reduce((a, k) => a + (k.cnt[x] ?? 0), 0)] as const)
    .filter(([, v]) => v > 0).map(([x, v]) => CW[x]! + ' ' + String(v));
  return (hasPath ? '另 ' : '') + String(rest.length) + ' 个' + (U[k0] ?? '项') + (k0 === 'task' || alert.length > 0 || short ? '' : '，' + String(n) + ' 个任务')
    + (alert.length > 0 ? ' · ' + alert.join(' · ') : '');
}

/* ------------------------------------------------------------------ 架构图: counts, words, card, detail */

/** `pairCount` (GB:923-935): files, overlap, what each Goal changes, then what needs you or moves. */
function archCount(m: ArchModel, n: MapNode<ArchSrc>, c: PairCtx): string {
  const k = m.counts.get(n.id) ?? { a: 0, b: 0, ab: 0 };
  const [A, B] = c.pair;
  const parts: string[] = [];
  if (k.a > 0 && A !== undefined) parts.push('目标 ' + String(c.num.get(A)) + ' 改 ' + String(k.a));
  if (k.b > 0 && B !== undefined) parts.push('目标 ' + String(c.num.get(B)) + ' 改 ' + String(k.b));
  if (k.ab > 0) parts.unshift('重叠 ' + String(k.ab));
  const att = ATTENTION.filter((x) => (n.cnt[x] ?? 0) > 0).map((x) => CW[x]! + ' ' + fmt(n.cnt[x]!));
  return fmt(n.leaves) + ' 个文件' + (parts.length > 0 ? ' · ' + [...parts, ...att].join(' · ') : '，两个目标都不改');
}

/** `pairState` (GB:938-950): a file's word and reason. */
function archState(n: MapNode<ArchSrc>): { word: string; tx: string; why: string } {
  if (n.source.both) {
    if (n.st === 'decide') return { word: '需要你决定', tx: 'tx-decide', why: '：两个目标都要改，先改哪个还没定' };
    return { word: W[n.st] ?? n.st, tx: 'tx-' + n.st, why: '：两个目标都要改' };
  }
  if (n.source.a.length === 0 && n.source.b.length === 0) return { word: '两个目标都不改', tx: 'tx-none', why: '' };
  return { word: W[n.st] ?? n.st, tx: 'tx-' + n.st, why: '' };
}

export function archTip(m: ArchModel, n: MapNode<ArchSrc>, c: PairCtx): string {
  if (n.kids.length > 0) return n.name + '，' + archCount(m, n, c);
  const s = archState(n);
  return n.name + '，' + s.word + s.why;
}

/** The path above a node, for the card's 归属 (`shortPath`, GB:839-842). */
function shortPath<S extends MapSource>(tree: MapTree<S>, n: MapNode<S>): string {
  const up = crumbsOf(tree, n.id).slice(1, -1).map((x) => x.name);
  return up.length > 0 ? up.join(' / ') : n.parent !== null ? tree.byId.get(n.parent)?.name ?? '' : '';
}

/** A map card's content (HoverCard's props without the place and hint); 负责 is not drawn (spec Q2: it was a stub). */
export type CardBody = {
  name: string; lead: string; state: { word: string; tx: string; tail: string };
  rows: Array<{ k: string; v: string; clamp2?: boolean }>;
  items?: { k: string; list: Array<{ sq: string; name: string }>; more: null } | undefined;
};

const cardRows = (path: string, sem: string) => [...(path !== '' ? [{ k: '归属', v: path }] : []), ...(sem !== '' ? [{ k: '语义', v: sem, clamp2: true }] : [])];

/** `pairCard` (GB:957-972): a file lists, per Goal, the tasks that change it. */
export function archCard(m: ArchModel, n: MapNode<ArchSrc>, c: PairCtx): CardBody {
  const parent = n.parent === null ? undefined : m.tree.byId.get(n.parent);
  const rows = cardRows(shortPath(m.tree, n), n.source.sem || parent?.source.sem || '');
  if (n.kids.length > 0) return { name: n.name, lead: 'sq z10 ' + archSquare(n, 'collapsed'), state: { word: archCount(m, n, c), tx: 'tx-plain', tail: '' }, rows };
  const s = archState(n);
  const short = (list: readonly TaskLite[]) => {
    const all = list.map((t) => t.name).join('、');
    return list.length < 2 || all.length <= 12 ? all : list[0]!.name + ' 等 ' + String(list.length) + ' 个';
  };
  const list = c.pair.flatMap((g, i) => {
    const tasks = i === 0 ? n.source.a : n.source.b;
    return tasks.length === 0 ? [] : [{ sq: 'sq z8 ' + sqClassOf(stOf(tasks)), name: '目标 ' + String(c.num.get(g)) + '：' + short(tasks) }];
  });
  return { name: n.name, lead: 'sq z10 ' + sqClassOf(n.st), state: { word: s.word, tx: s.tx, tail: s.why }, rows,
    items: list.length > 0 ? { k: '任务', list, more: null } : undefined };
}

/** A detail's relation group before the page wires its clicks. */
export type RelGroup = { k: string; items: Array<{ id: string; name: string; sq: string; map: 'task' | 'arch' }>; files: string[]; text: string | null };
export type DetailBody = { sq: string; name: string; tx: string; word: string; why: string; sem: string; rel: RelGroup[]; file: string | null };

/** `pairDetail` (GB:974-992): per Goal the tasks that change the node, then its path. */
export function archDetail(m: ArchModel, id: string, c: PairCtx): DetailBody | null {
  const n = m.tree.byId.get(id);
  if (n === undefined) return null;
  const card = archCard(m, n, c);
  const collect = (key: 'a' | 'b') => {
    const out: TaskLite[] = [];
    const w = (x: MapNode<ArchSrc>) => { x.source[key].forEach((t) => { if (!out.includes(t)) out.push(t); }); x.kids.forEach(w); };
    w(n);
    return out;
  };
  const rel: RelGroup[] = c.pair.map((g, i) => {
    const list = collect(i === 0 ? 'a' : 'b');
    const notes = [...(list.length === 0 ? ['没有任务要改' + (n.kids.length > 0 ? '这里' : '它')] : []),
      ...(list.length > 6 ? ['另有 ' + String(list.length - 6) + ' 个任务'] : [])];
    return { k: '目标 ' + String(c.num.get(g)), items: list.slice(0, 6).map((t) => ({ id: t.id, name: t.name, sq: 'sq z8 ' + sqClassOf(t.st ?? 'none'), map: 'task' as const })),
      files: [], text: notes.length > 0 ? notes.join('；') : null };
  });
  const path = n.source.path ?? (n.kind === 'file' ? n.id : '');
  if (path !== '') rel.push({ k: '路径', items: [], files: [path], text: null });
  const parent = n.parent === null ? undefined : m.tree.byId.get(n.parent);
  return { sq: 'sq ' + (n.kids.length > 0 ? archSquare(n, 'collapsed') : sqClassOf(n.st)), name: n.name, tx: card.state.tx, word: card.state.word,
    why: card.state.tail, sem: n.source.sem || parent?.source.sem || '', rel, file: n.kind === 'file' ? n.source.path ?? null : null };
}

/* ------------------------------------------------------------------ 任务图: squares, counts, card, detail */

/** `pairTaskSq` (GB:1021-1025): a Goal its square in the order list, a folded group its most urgent moving state, else the share done. */
export function taskSq(n: MapNode<TaskSrc>, mode: SquareMode, c: PairCtx): string {
  if (n.kind === 'goal') return c.goalSq.get(n.source.goal ?? n.id) ?? 's-pending';
  if (mode === 'collapsed' && n.worstAct !== null) return 's-' + n.worstAct;
  return doneShare(n);
}

/** Main's `countLine(n, 'task')` (GB:1027-1032). */
function taskCount(n: MapNode<TaskSrc>): string {
  const parts = STATE_RANK.filter((k) => (n.cnt[k] ?? 0) > 0 && k !== 'none' && k !== 'satisfied').map((k) => (CW[k] ?? k) + ' ' + fmt(n.cnt[k]!));
  if (n.sat === n.leaves) return '全部已满足';
  return (n.sat > 0 ? String(n.sat) + '/' + String(n.leaves) + ' 已满足' + (parts.length > 0 ? ' · ' : '') : '') + parts.join(' · ');
}

/** Main's `cardCount(n, 'task')` (GB:1033-1038). */
function taskCardCount(n: MapNode<TaskSrc>): string {
  const parts = ATTENTION.filter((k) => (n.cnt[k] ?? 0) > 0).map((k) => CW[k]! + ' ' + fmt(n.cnt[k]!));
  return parts.length === 0 ? taskCount(n) : [String(n.sat) + '/' + String(n.leaves) + ' 已满足', ...parts].join(' · ');
}

export function taskTip(n: MapNode<TaskSrc>, c: PairCtx): string {
  if (n.kids.length > 0) return n.name + '，' + (n.kind === 'goal' ? (c.goalWord.get(n.id) ?? '') + ' · ' : '') + taskCardCount(n);
  return n.name + '，' + (W[n.st] ?? n.st) + (n.why ? '：' + n.why : '');
}

/** A file's square on 架构图, for a task's overlap lines. */
const fileSq = (arch: ArchModel, path: string) => sqClassOf(arch.tree.byId.get(path)?.st ?? 'none');

/** `pairTaskCard` (GB:1059-1072) with `tpCard`'s hollow task square: a task lists the overlapping files it changes (冲突). */
export function taskCard(tm: TaskModel, arch: ArchModel, n: MapNode<TaskSrc>, c: PairCtx): CardBody {
  const rows = cardRows(shortPath(tm.tree, n), '');
  if (n.kind === 'task') {
    const ov = (n.source.files ?? []).filter((f) => c.overlap.includes(f)).map((f) => ({ sq: 'sq z8 ' + fileSq(arch, f), name: f.split('/').pop() ?? f }));
    return { name: n.name, lead: 'sq z10 ' + sqClassOf(n.st), state: { word: W[n.st] ?? n.st, tx: 'tx-' + n.st, tail: n.why ? '：' + n.why : '' }, rows,
      items: ov.length > 0 ? { k: '冲突', list: ov, more: null } : undefined };
  }
  if (n.kind === 'goal') {
    const sq = c.goalSq.get(n.id) ?? 's-pending';
    return { name: n.name, lead: 'sq z10 ' + sq, state: { word: c.goalWord.get(n.id) ?? '', tx: 'tx-' + sq.slice(2), tail: ' · ' + taskCardCount(n) }, rows };
  }
  if (n.kind === 'stage') return { name: n.name, lead: 'sq z10 ' + taskSq(n, 'collapsed', c), state: { word: taskCardCount(n), tx: 'tx-plain', tail: '' }, rows };
  return { name: n.name, lead: 'sq z10 ' + doneShare(n), state: { word: String(n.kids.length) + ' 个目标 · ' + taskCardCount(n), tx: 'tx-plain', tail: '' }, rows };
}

/** `pairTaskDetail` + `tpDetail` (GB:1075-1104, 1542-1551): a task's overlap (冲突) and the other Goal's tasks on it, its
 * dependencies and files; a group its stages or moving tasks, and the tasks in it that change the overlap. */
export function taskDetail(tm: TaskModel, arch: ArchModel, id: string, c: PairCtx): DetailBody | null {
  const n = tm.tree.byId.get(id);
  if (n === undefined) return null;
  const card = taskCard(tm, arch, n, c);
  const sqT = (t: MapNode<TaskSrc>) => 'sq z8 ' + (t.kids.length > 0 ? taskSq(t, 'collapsed', c) : sqClassOf(t.st));
  const item = (t: MapNode<TaskSrc>) => ({ id: t.id, name: t.name, sq: sqT(t), map: 'task' as const });
  const grp = (k: string, items: RelGroup['items'], text: string, files: string[] = []): RelGroup => ({ k, items, files, text: text === '' ? null : text });
  const rel: RelGroup[] = [];
  const [earlier, later] = c.pair;
  if (n.kind === 'task') {
    const ov = (n.source.files ?? []).filter((f) => c.overlap.includes(f));
    const goal = n.source.goal;
    const other = goal === earlier ? later : goal === later ? earlier : undefined;
    if (ov.length > 0 && other !== undefined) {
      const theirs = (other === earlier ? c.hitA : c.hitB).filter((t) => (t.files ?? []).some((f) => ov.includes(f))).map((t) => t.name);
      rel.push(grp('冲突', ov.map((f) => ({ id: f, name: f, sq: 'sq z8 ' + fileSq(arch, f), map: 'arch' as const })),
        '目标 ' + String(c.num.get(other)) + ' 也要改：' + theirs.join('、')));
    }
    const deps = (n.source.deps ?? []).map((d) => tm.tree.byId.get(d)).filter((d): d is MapNode<TaskSrc> => d !== undefined);
    rel.push(grp('依赖', deps.map(item), deps.length > 0 ? '' : '无'));
    const files = [...(n.source.files ?? [])];
    rel.push(grp('文件', [], files.length > 0 ? '' : '没有列出文件', files));
  } else {
    const hits: MapNode<TaskSrc>[] = [];
    const w = (x: MapNode<TaskSrc>) => { if (x.kind === 'task' && tm.hit.has(x.id)) hits.push(x); x.kids.forEach(w); };
    w(n);
    if (n.kind === 'stage') {
      const act = n.kids.filter((k) => isActiveState(k.st));
      rel.push(grp('任务', act.slice(0, 6).map(item), act.length > 6 ? '另有 ' + String(act.length - 6) + ' 个' : act.length > 0 ? '' : '没有进行中或需要处理的任务'));
    } else rel.push(grp(n.kind === 'goal' ? '阶段' : '目标', n.kids.map(item), ''));
    rel.push(grp('冲突', hits.slice(0, 6).map(item), hits.length > 6 ? '另有 ' + String(hits.length - 6) + ' 个' : hits.length > 0 ? '' : '没有任务要改重叠的文件'));
  }
  return { sq: 'sq ' + card.lead.split(' ').pop()!, name: n.name, tx: card.state.tx, word: card.state.word, why: card.state.tail, sem: '', rel, file: null };
}
