/**
 * The task map's page model over `TaskMapData` (TaskMap.dc.html:912-1450, 2243-2312, 2437-2486, 3114-3212): the one tree
 * Goal → Stage → Task, the state words, every Task's state at the cursor (`statesAt`), the critical path, a group's
 * counts at t, the hover cards' contents and the right column's list of the moment. Pure: no React, no DOM.
 */
import { finishTree, crumbNameOf, crumbsOf, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import { taskSquare } from '../../maps/squares.js';
import { isActiveState, stateRank } from '../../maps/state.js';
import type { Bar, TrackModel, TrackTask, TrackTime } from '../../maps/track.js';
import { dur, hm, minuteOf, stamp, timeText } from '../../maps/time.js';
import type { TaskMapData } from '../../view-model/task-map.js';
import { fmtCount, goalLabelOf, type TextPart } from '../../view-model/text.js';

export const WORDS: Readonly<Record<string, string>> = {
  decide: '需要你决定', failed: '失败', blocked: '受阻', running: '执行中', verifying: '验证中', waiting: '已暂停，可继续', claimable: '可领取',
  satisfied: '已满足', pending: '待执行', future: '未来意图', deferred: '已延后', cancelled: '已取消', none: '本目标未改动', empty: '还没有任务',
};
const COUNT_WORDS: Readonly<Record<string, string>> = { ...WORDS, waiting: '已暂停', none: '未改动' };
const RANK = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting', 'claimable', 'pending', 'future', 'deferred', 'cancelled', 'satisfied', 'none', 'empty'];

export const wordOf = (st: string): string => WORDS[st] ?? st;

/** A single node's square: a Task not started is hollow (decision 27); an empty Stage keeps this page's `s-empty`. */
export function sqAt(st: string): string {
  return 's-' + (st === 'pending' ? 'notyet' : st);
}

type Running = TaskMapData['running'][string];

/** A node of the page's tree: the Task's own facts ride on the source. */
export type TmSource = MapSource & {
  kind: 'goal' | 'stage' | 'task'; kids: TmSource[]; sem: string;
  /** The Goal's number (the root only): a path names it 目标 n (`crumbNameOf`). */
  ordinal?: number | null;
  gate?: boolean; optional?: boolean; att?: number | null; stageId?: string | null; statusNote?: string;
  running?: Running | null; gaps?: string; anchors?: number; rework?: TextPart[][]; reworkCap?: number | null; deps?: string[];
};
export type TmNode = MapNode<TmSource>;
export type TmTree = MapTree<TmSource> & {
  tasks: TmNode[];
  /** `task:<id>` → the Tasks that depend on it. */
  next: ReadonlyMap<string, string[]>;
  /** The plan's Tasks in order, for the track. */
  std: ReadonlyMap<string, TrackTask>;
  stages: Array<{ id: string; name: string }>;
};

/** The one tree the whole page reads, all identities from `data`; no sample node. */
export function taskModel(data: TaskMapData): TmTree {
  const root: TmSource = { id: 'goal:' + data.goal.id, name: data.goal.name || '', kind: 'goal', sem: '', kids: [], ordinal: data.goal.ordinal ?? null };
  const stages = new Map<string, TmSource>();
  for (const x of data.stages) {
    const n: TmSource = { id: 'stage:' + x.id, name: x.name, kind: 'stage', sem: x.description || '', kids: [] };
    stages.set(n.id, n);
    root.kids.push(n);
  }
  for (const t of data.tasks) {
    const detail = data.detail && data.detailFor === String(t.id) ? data.detail : null;
    const node: TmSource = {
      id: 'task:' + t.id, name: t.name, kind: 'task', st: t.st, why: t.why || '', sem: t.instruction || '', gate: t.gate,
      optional: t.optional === true, att: t.attempt, stageId: t.stageId || null, statusNote: detail ? detail.cardStatus || '' : '',
      running: data.running[String(t.id)] ?? null, gaps: t.gaps || '', anchors: t.anchors || 0, rework: t.rework || [],
      reworkCap: typeof t.reworkCap === 'number' ? t.reworkCap : null, deps: t.deps.map((d) => 'task:' + d), kids: [],
    };
    const home = t.stageId ? stages.get('stage:' + t.stageId) ?? root : root;
    home.kids.push(node);
  }
  const tree = finishTree(root, 'task');
  const tasks: TmNode[] = [];
  const walk = (n: TmNode) => { if (n.kind === 'task') tasks.push(n); n.kids.forEach(walk); };
  walk(tree.root);
  const next = new Map<string, string[]>();
  for (const t of tasks) for (const d of t.source.deps ?? []) if (tree.byId.has(d)) (next.get(d) ?? next.set(d, []).get(d)!).push(t.id);
  const std = new Map<string, TrackTask>(tasks.map((t) => [t.id, { id: t.id, name: t.name, st: t.st, why: t.why,
    stageId: t.source.stageId ?? null, reworkCap: t.source.reworkCap ?? null }]));
  return { ...tree, tasks, next, std, stages: tree.root.kids.filter((k) => k.kind === 'stage').map((k) => ({ id: k.id, name: k.name })) };
}

export const taskIdOf = (id: string): string => id.replace(/^task:/, '');

/** A group's count line: the share, then what is not done; 全部已满足; 还没有任务 for an empty group. */
export function countLine(n: TmNode): string {
  if (n.st === 'empty') return COUNT_WORDS['empty']!;
  const parts = RANK.filter((k) => n.cnt[k] && k !== 'none' && k !== 'satisfied').map((k) => COUNT_WORDS[k] + ' ' + fmtCount(n.cnt[k]!));
  if (n.sat === n.leaves) return '全部已满足';
  return (n.sat ? n.sat + '/' + n.leaves + ' 已满足' + (parts.length ? ' · ' : '') : '') + parts.join(' · ');
}

/** The card's count line: the share plus only what moves or needs you. */
export function cardCount(n: TmNode): string {
  const parts = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'].filter((k) => n.cnt[k]).map((k) => COUNT_WORDS[k] + ' ' + fmtCount(n.cnt[k]!));
  if (!parts.length) return countLine(n);
  return [n.sat + '/' + n.leaves + ' 已满足', ...parts].join(' · ');
}

export function taskTip(n: TmNode): string {
  if (n.kids.length) return n.name + '，' + countLine(n);
  return n.name + '，' + wordOf(n.st) + (n.source.gate ? '（验收）' : '') + (n.source.optional ? '（可选）' : '') + (n.why ? '：' + n.why : '');
}

/** The Goal as the bar names it (`goalLabelOf`: 目标 n · <name> when the Host numbered it, the name
 * without its inline marks; `name` is the Goal's title, which is its own title). */
export function goalLabel(goal: TaskMapData['goal']): string {
  return goalLabelOf({ ordinal: goal.ordinal ?? null, objective: goal.name });
}

/** A group's square: the Goal's own state at the root, a folded group its most urgent child, else the share. */
export function groupSq(n: TmNode, mode: 'root' | 'expanded' | 'collapsed', goalSt: string): string {
  return taskSquare(n, mode, goalSt);
}

/** A card's 归属: the levels between the Goal and the node, else its parent; the Goal named short (`crumbNameOf`). */
export function shortPath(tree: TmTree, n: TmNode): string {
  const up = crumbsOf(tree, n.id).slice(1, -1).map((c) => c.name);
  if (up.length) return up.join(' / ');
  const p = n.parent === null ? undefined : tree.byId.get(n.parent);
  return !p ? '' : crumbNameOf(p);
}

export function taskAgent(data: TaskMapData, n: TmNode | undefined): string {
  if (!n || n.kind !== 'task') return '';
  return data.dag.owners[taskIdOf(n.id)] || '';
}

/** 正在跑: the command, the Host's minutes, the stop request; a card cuts the command at 80; replay says 现在. */
export function runningValue(r: Running, hover: boolean, live: boolean): string {
  const cmd = hover && r.cmd.length > 80 ? r.cmd.slice(0, 80) + '…' : r.cmd;
  return cmd + '，' + r.minutes + (r.stopping ? '，停止请求中' : '') + (live ? '' : '（现在）');
}

export const taskNote = (n: TmNode | undefined): string => (n && n.source.statusNote ? ' · ' + n.source.statusNote : '');

/* ------------------------------------------------------------------ states at t */

export type NodeAt = { st: string; why: string; word: string; off?: boolean; faint?: boolean; raw?: string; act: boolean };
export type StatesAt = { map: ReadonlyMap<string, NodeAt>; t: number; now: number; live: boolean };

const ACTIVE_AT = ['running', 'verifying', 'waiting', 'decide'];
const STOP_PREFIX: Readonly<Record<string, string>> = { run_failed: '执行失败：', interrupted: '平台中断：', outcome_unknown: '执行结果待核对：' };

/**
 * Every Task's state at t (a minute). At or after `now` the adapted state is the fact; while replaying, the timeline's
 * one half-open lookup gives the segment, its word and off/faint. No sample run index and no invented state.
 */
export function statesAt(tree: TmTree, data: TaskMapData, M: TrackModel, t: number | null): StatesAt {
  const time = (data.time ?? null) as TrackTime | null;
  const now = time && typeof time.nowMinute === 'number' && !Number.isNaN(time.nowMinute) ? time.nowMinute : M.now;
  const tt = t === null ? now : Math.min(t, now);
  const live = tt >= now;
  const hist = !live && time?.historyAt ? time.historyAt(new Date(tt * 60000).toISOString()) : null;
  const first = new Map<string, number>();
  const seen = (id: string, at: number) => { if (Number.isFinite(at) && !((first.get(id) ?? Infinity) <= at)) first.set(id, at); };
  if (!live) {
    for (const r of M.runs) if (r.kind === 'run' && r.task) seen(r.task, r.s0);
    for (const e of time?.executions ?? []) seen('task:' + e.taskId, Date.parse(e.startAt) / 60000);
  }
  const map = new Map<string, NodeAt>();
  for (const n of tree.tasks) {
    const h = hist ? hist.get(taskIdOf(n.id)) ?? null : null;
    const suffix = (n.source.gate ? '（验收）' : '') + (n.source.optional ? '（可选）' : '');
    const plan = h && h.raw === 'not_in_plan' ? (n.st === 'future' || n.st === 'deferred' ? n.st : 'pending') : null;
    const ran = h && h.runKey && STOP_PREFIX[h.raw] ? M.runs.find((r) => r.id === 'run:' + h.runKey) : undefined;
    const o: Omit<NodeAt, 'act'> = live ? { st: n.st, why: n.why || '', word: wordOf(n.st) + suffix }
      : plan ? { st: plan, why: '这时还不在计划里' + (h!.addedAt ? '（' + stamp(Date.parse(h!.addedAt) / 60000) + ' 加入）' : ''), word: wordOf(plan) + suffix, off: true, faint: true, raw: h!.raw }
        : h ? { st: h.st, why: ran && ran.why ? STOP_PREFIX[h.raw] + ran.why : h.word !== '未知' && h.word !== wordOf(h.st) ? h.word : '',
          word: (h.word === '未知' ? h.word : wordOf(h.st)) + suffix, ...(h.off === undefined ? {} : { off: h.off }), ...(h.faint === undefined ? {} : { faint: h.faint }), raw: h.raw }
          : { st: n.st, why: n.why || '', word: wordOf(n.st) + suffix };
    const firstAt = first.get(n.id);
    const why = o.raw === 'pending' && firstAt !== undefined && firstAt > tt ? '这时还没开始，' + stamp(firstAt) + ' 第一次执行' : o.why;
    map.set(n.id, { ...o, why, act: !o.off && ACTIVE_AT.includes(o.st) });
  }
  return { map, t: tt, now, live };
}

/** The open dependency chain to the Goal's acceptance, upper → lower; at a past cursor it is re-run on the states then. */
export function critPath(tree: TmTree, data: TaskMapData, S: StatesAt): { nodes: Set<string>; edges: Set<string>; list: string[] } {
  const crit = S.live || typeof data.dag.critAt !== 'function' ? data.dag.crit
    : data.dag.critAt([...S.map].reduce<Record<string, string>>((st, [id, at]) => { if (!at.off) st[taskIdOf(id)] = at.st; return st; }, {}));
  const list = crit.map((id) => 'task:' + id).filter((id) => tree.byId.has(id));
  const edges = new Set<string>();
  for (let i = 1; i < list.length; i += 1) edges.add(list[i - 1] + '>' + list[i]);
  return { nodes: new Set(list), edges, list };
}

/** A group's counts at t: leaves, 已满足, the most urgent active state, its square and line. */
export function groupAt(n: TmNode, S: StatesAt): { leaves: number; sq: string; line: string } {
  const cnt: Record<string, number> = {};
  let leaves = 0; let sat = 0; let worst: string | null = null;
  const w = (x: TmNode) => {
    if (!x.kids.length) {
      if (x.kind !== 'task') return;
      const st = S.map.get(x.id)?.st ?? x.st;
      leaves += 1; cnt[st] = (cnt[st] ?? 0) + 1; if (st === 'satisfied') sat += 1;
      if (isActiveState(st) && (worst === null || stateRank(st) < stateRank(worst))) worst = st;
      return;
    }
    x.kids.forEach(w);
  };
  w(n);
  if (leaves === 0) return { leaves: 0, sq: 's-pending', line: COUNT_WORDS['empty']! };
  const parts = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'].filter((k) => cnt[k]).map((k) => COUNT_WORDS[k] + ' ' + fmtCount(cnt[k]!));
  const share = sat >= leaves ? 's-satisfied' : sat / leaves >= 0.5 ? 's-done-2' : sat > 0 ? 's-done-1' : 's-pending';
  return { leaves, sq: worst ? 's-' + worst : share, line: sat === leaves ? '全部已满足' : [sat + '/' + leaves + ' 已满足', ...parts].join(' · ') };
}

/* ------------------------------------------------------------------ the right column's facts */

/** The Task's last bar at or before t (of a kind). */
export function lastAt(M: TrackModel, id: string, t: number, kind?: Bar['kind']): Bar | null {
  let last: Bar | null = null;
  for (const r of M.runs) if (r.task === id && r.s0 <= t && (!kind || r.kind === kind) && (last === null || r.s0 >= last.s0)) last = r;
  return last;
}

/** From the second attempt on: 第 n 次尝试. */
export function attemptText(n: number | null | undefined): string {
  return typeof n === 'number' && n >= 2 ? '第 ' + n + ' 次尝试' : '';
}

/** How a new attempt came ('rail': the now column, 'card': the bar cards and 更多); '' for a first run. */
export function attemptHow(a: Bar['attempt'], cap: number | null | undefined, where: 'rail' | 'card'): string {
  if (!a || (a.via !== 'requeue' && a.via !== 'wait_continuation')) return '';
  const q = a.requeue;
  const req = a.via === 'requeue' && q;
  if (req && (q.goalResume || (q.actorClass === 'human' && q.failureClass === 'interrupted' && q.interruption === 'paused'))) {
    return '接续：你在 ' + hm(minuteOf(q.requestedAt)) + ' 继续，从暂停处接着做';
  }
  if (req && q.actorClass === 'system' && q.failureClass === 'interrupted') return '接续：带上接续说明，从停下的地方接着做';
  const auto = q && q.actorClass === 'system' ? '系统自动重新入队' + (typeof q.automaticCount === 'number' && typeof cap === 'number' ? '（' + q.automaticCount + '/' + cap + '）' : '')
    + (q.classWord ? '：' + q.classWord : '') : '';
  if (where === 'rail') return '接续' + (!q ? '' : auto ? '，' + auto : q.reason ? '，' + q.reason : '');
  return auto || (q && q.actorClass === 'human' ? '你重新入队' : '接续');
}

/** A bar's facts for the now column: a check's round and begun items, a Run's attempt and changed files. */
function factText(tree: TmTree, r: Bar | null, S: StatesAt): string {
  if (!r) return '';
  const across = !S.live && S.t < r.e0;
  const sofar = '已 ' + dur(r.s0, S.t);
  if (r.kind === 'check') {
    if (across) return '正式检查' + (typeof r.round === 'number' ? '第 ' + r.round + ' 轮' : '') + '，' + sofar;
    const begun = typeof r.checksBegun === 'number' ? '已开始 ' + r.checksBegun + ' 项' : '';
    if (r.live && typeof r.round === 'number') return ['正式检查第 ' + r.round + ' 轮进行中', begun].filter(Boolean).join('，');
    return [typeof r.round === 'number' ? '第 ' + r.round + ' 轮正式检查' : '', begun].filter(Boolean).join(' · ');
  }
  const a = r.attempt;
  const cap = a?.requeue ? tree.std.get(r.task ?? '')?.reworkCap : null;
  const tried = [attemptText(a?.ordinal), attemptHow(a, cap, 'rail')].filter(Boolean).join(' · ');
  if (across) return [tried, sofar].filter(Boolean).join('，');
  const files = r.cf && typeof r.cf.definite === 'number' ? '已改' + (r.cf.possiblyIncomplete ? '至少 ' : ' ') + r.cf.definite + ' 个文件' : '';
  return [tried, files].filter(Boolean).join(' · ');
}

/** 已交给正式检查，等检查开始, since its last run ended. */
function handed(M: TrackModel, id: string, t: number): string {
  const ran = M.runs.filter((r) => r.task === id && r.kind === 'run' && r.e0 <= t).reduce<Bar | null>((a, r) => (!a || r.e0 >= a.e0 ? r : a), null);
  return '已交给正式检查，等检查开始' + (ran ? '，已 ' + dur(ran.e0, t) : '');
}

/** The now column's sentence at S: the reason, then the Task's last bar's facts. */
export function nowSum(tree: TmTree, M: TrackModel, id: string, S: StatesAt, why: string): string {
  const x = S.map.get(id);
  const r = lastAt(M, id, S.t);
  return [r && r.kind === 'check' && r.live ? '' : !S.live && x?.raw === 'awaiting_check' ? handed(M, id, S.t) : why || '', factText(tree, r, S)].filter(Boolean).join(' · ');
}

/** The Task's reason as the detail head and the cards say it: with the now column's facts while a bar of it is live. */
export function liveWhy(tree: TmTree, M: TrackModel, N: StatesAt, id: string, why: string): string {
  const r = lastAt(M, id, N.t);
  return r && r.live ? nowSum(tree, M, id, N, why) : why || '';
}

export type NowItem = { id: string; name: string; sq: string; word: string; tx: string; sum: string; on: boolean };
export type NowList = { title: string; count: string; open: boolean; canFold: boolean; items: NowItem[]; more: string; held: NowItem[]; none: boolean };

/** The right column's head list: Tasks active at t (at most 8), then the stopped ones (failed, blocked; at most 4). */
export function nowList(tree: TmTree, M: TrackModel, S: StatesAt, sel: string | null, detailShown: boolean, nowOpen: boolean): NowList {
  const ORD = ['decide', 'waiting', 'running', 'verifying', 'failed', 'blocked'];
  const name = (id: string) => tree.byId.get(id)?.name ?? '';
  const ids = [...S.map.keys()].filter((id) => tree.byId.has(id) && !S.map.get(id)!.off);
  const item = (id: string): NowItem => {
    const x = S.map.get(id)!;
    return { id, name: name(id), sq: 'sq z10 ' + sqAt(x.st), word: x.word, tx: 'dg-now-w tx-' + x.st, sum: nowSum(tree, M, id, S, x.why), on: sel === id };
  };
  const sort = (a: string, b: string) => ORD.indexOf(S.map.get(a)!.st) - ORD.indexOf(S.map.get(b)!.st) || (name(a) < name(b) ? -1 : 1);
  const act = ids.filter((id) => S.map.get(id)!.act).sort(sort);
  const held = ids.filter((id) => !S.map.get(id)!.act && ['failed', 'blocked'].includes(S.map.get(id)!.st)).sort(sort);
  const fold = detailShown && !nowOpen;
  return {
    title: (S.live ? '现在 · ' : '回放 · ') + timeText(S.t), count: '进行中 ' + act.length + ' 个' + (fold && held.length ? ' · 停着 ' + held.length + ' 个' : ''),
    open: !fold, canFold: detailShown, items: act.slice(0, 8).map(item), none: act.length === 0,
    more: act.length > 8 ? '另 ' + (act.length - 8) + ' 个在图里有圈' : '', held: held.slice(0, 4).map(item),
  };
}

/* ------------------------------------------------------------------ hover cards */

export type CardRow = { k: string; v: string; cls: string };
export type NodeCard = { sq: string; name: string; word: string; tx: string; why: string; rows: CardRow[]; dlCls: string; hint: string };

type CardCtx = { tree: TmTree; data: TaskMapData; M: TrackModel; N: StatesAt };

/** A node's card facts: name, state and reason, 归属, 负责, 语义. */
export function taskCard(c: CardCtx, n: TmNode): { sq: string; word: string; tx: string; why: string; path: string; agent: string; sem: string } {
  const path = shortPath(c.tree, n);
  const sem = n.source.sem || '';
  if (n.kind === 'task') {
    const why = liveWhy(c.tree, c.M, c.N, n.id, n.why);
    return { sq: 'sq z10 ' + sqAt(n.st), word: wordOf(n.st) + (n.source.gate ? '（验收）' : '') + (n.source.optional ? '（可选）' : ''), tx: 'tx-' + n.st,
      why: (why ? '：' + why : '') + taskNote(n), path, agent: taskAgent(c.data, n), sem };
  }
  if (n.kind === 'goal') {
    return { sq: 'sq z10 s-' + c.data.goal.st, word: c.data.goal.word, tx: 'tx-' + c.data.goal.st, why: ' · ' + cardCount(n), path, agent: c.data.dag.goalOwner, sem };
  }
  return { sq: 'sq z10 ' + groupSq(n, 'collapsed', c.data.goal.st), word: cardCount(n), tx: 'tx-plain', why: '', path, agent: '', sem };
}

/** The DAG card (node or band) at the cursor: 现在 in replay, 归属, 负责, 语义, 正在跑, 缺项. */
export function dagCard(c: CardCtx, id: string, S: StatesAt, sel: string | null): NodeCard {
  const n = c.tree.byId.get(id);
  if (!n) return { sq: 'sq', name: '', word: '', tx: '', why: '', rows: [], dlCls: 'hc-dl', hint: '' };
  const at = S.live ? '' : '（' + timeText(S.t) + '）';
  const now = S.live ? '' : '（现在）';
  const hint = (id === sel ? '再点一次取消选中' : '点一下看详情') + ' · 双击固定';
  const card = taskCard(c, n);
  const rows: CardRow[] = [];
  if (n.kind === 'task') {
    const x = S.map.get(id) ?? { st: n.st, word: wordOf(n.st), why: n.why, act: false };
    if (!S.live) rows.push({ k: '现在', v: card.word + card.why, cls: '' });
    if (card.path) rows.push({ k: '归属', v: card.path, cls: '' });
    if (card.agent) rows.push({ k: '负责', v: card.agent + now, cls: '' });
    if (card.sem) rows.push({ k: '语义', v: card.sem, cls: 'hc-sem' });
    if (n.source.running) rows.push({ k: '正在跑', v: runningValue(n.source.running, true, S.live), cls: '' });
    if (n.source.gaps) rows.push({ k: '缺项', v: n.source.gaps + now, cls: '' });
    const why = S.live ? liveWhy(c.tree, c.M, c.N, id, x.why) : x.why;
    return { sq: 'sq z10 ' + sqAt(x.st), name: n.name, word: x.word, tx: 'tx-' + x.st, why: (why ? '：' + why : '') + (S.live ? taskNote(n) : '') + at,
      rows, dlCls: rows.some((r) => r.k.length > 2) ? 'hc-dl k3' : 'hc-dl', hint };
  }
  const g = groupAt(n, S);
  if (card.path) rows.push({ k: '归属', v: card.path, cls: '' });
  if (card.agent) rows.push({ k: '负责', v: card.agent + now, cls: '' });
  if (card.sem) rows.push({ k: '语义', v: card.sem, cls: 'hc-sem' });
  return { sq: 'sq z10 ' + g.sq, name: n.name, word: g.line, tx: 'tx-plain', why: at, rows, dlCls: 'hc-dl', hint };
}

/** The outline card's last line: what a click does here. */
export function cardHint(id: string, row: { canOpen: boolean; open: boolean } | undefined, sel: string | null): string {
  if (row && row.canOpen && !row.open) return '点一下展开并选中，固定在详情里';
  const what = row && row.canOpen ? (id === sel ? '再点一次收起' : '点一下看详情') : id === sel ? '再点一次取消选中' : '点一下看详情';
  return what + ' · 双击固定';
}

/** The Goal's unassigned source requests: one line to the Plan page; unread (null) shows nothing. */
export function pendingWorkText(data: TaskMapData): string {
  const n = data.pendingSourceRequests;
  return typeof n === 'number' && n > 0 ? '之后加的工作：' + String(n) + ' 条请求等你确认' : '';
}
