/**
 * 轨道 (decisions 25, 30): work lines over time, from `adaptTaskMapTime`'s rows. One bar model for every layout
 * (`trackModel`, the board's `tlData`/`tlModel`), the lines with their first/last activity and attention rank
 * (`workLines`, `unitStats`), the units of the three groupings (`trackUnits`), what a line does at an instant
 * (`lineStatusAt`, `lineCountsAt`), the visible window and its x scale (`trackWindow`), and the concurrency strip of a
 * closed group (`concurrency`). Pure: TaskMap.dc.html:1449-2063, 2588-2694, moved without behaviour changes.
 */
import type { TaskMapTimeBar, TaskMapTimeData } from '../view-model/task-map.js';
import { dayEnd, dayOf, dayStart, minuteOf, stamp } from './time.js';

/** The read's time facts plus what the track read adds: the complete execution index (未排期, the cursor's start). */
export type TrackTime = TaskMapTimeData & { executionsComplete?: boolean; executions?: ReadonlyArray<{ taskId: string; startAt: string }> };

export type BarKind = 'run' | 'check' | 'query' | 'talk';

/** One bar on one line: the adapter's facts with absolute minutes `s0`/`e0`; a live bar ends at `now`. */
export type Bar = {
  id: string; m: string; task: string | null; kind: BarKind;
  s0: number; e0: number; live: boolean; res: string; why: string; prev: string | null;
  n: { st: number; ed: number; ck: number };
  cf: { definite: number; possible: number; possiblyIncomplete: boolean } | null;
  round: number | null; checksBegun: number | null;
  pauses: Array<{ from: string; to: string | null }>;
  attempt: TaskMapTimeBar['attempt']; sref: string;
};

export type TrackModel = {
  runs: Bar[]; byId: ReadonlyMap<string, Bar>;
  /** Host restarts, as absolute minutes. */
  events: Array<{ at: number; label: string }>;
  now: number; first: number;
};

const RESULT: Record<string, Record<string, string>> = {
  run: { running: 'running', completed: 'ended', failed: 'execfail', budget_exhausted: 'budget', cancelled: 'cancelled', paused: 'paused',
    interrupted: 'interrupted', outcome_unknown: 'unknown', yielded: 'yielded' },
  check: { open: 'checking', PASS: 'passed', FAIL: 'failed', INCONCLUSIVE: 'incomplete' },
  query: { running: 'answering', answered: 'answered', completed: 'answered', failed: 'execfail', cancelled: 'cancelled', unknown: 'unknown',
    timeout: 'timeout', gap: 'gap', not_entered: 'notentered' },
};

/** A real result in the prototype's own keys, so the existing classes and words carry it. */
export function resultKeyOf(kind: string, result: string): string {
  return RESULT[kind === 'talk' ? 'query' : kind]?.[result] ?? (kind === 'check' ? 'failed' : 'unknown');
}

/** A result's word, its colour class and its word class. */
export const RESULT_VIEW: Readonly<Record<string, readonly [string, string, string]>> = {
  ended: ['已结束', 'r-ok', 'tx-plain'], handoff: ['已交给正式检查', 'r-ok', 'tx-plain'], running: ['执行中', 's-running', 'tx-running'],
  paused: ['已暂停，可继续', 's-waiting', 'tx-waiting'], execfail: ['执行失败', 's-failed', 'tx-failed'], budget: ['执行失败（预算耗尽）', 's-failed', 'tx-failed'],
  interrupted: ['平台中断', 's-blocked', 'tx-blocked'], cancelled: ['已取消', 's-cancelled', 'tx-cancelled'], unknown: ['执行结果待核对', 's-decide', 'tx-decide'],
  passed: ['通过', 's-satisfied', 'tx-satisfied'], failed: ['检查未通过', 's-failed', 'tx-failed'], incomplete: ['检查不完整', 's-blocked', 'tx-blocked'],
  checking: ['检查中', 's-verifying', 'tx-verifying'], answered: ['已回答', 'r-q', 'tx-plain'], answering: ['正在回答', 'r-q', 'tx-running'],
  timeout: ['超时', 'r-q', 'tx-plain'], gap: ['没有正式回答', 'r-q', 'tx-plain'], notentered: ['没有开始', 'r-q', 'tx-plain'],
  yielded: ['已让出', 's-waiting', 'tx-waiting'],
};

export function resultView(res: string): readonly [string, string, string] {
  return RESULT_VIEW[res] ?? RESULT_VIEW['unknown']!;
}

/** A pause that a later bar of the chain went on from reads 已暂停, not 已暂停，可继续. */
export function resultOf(M: TrackModel, bar: Bar): readonly [string, string, string] {
  const view = resultView(bar.res);
  return bar.res === 'paused' && M.runs.some((r) => r.prev === bar.id) ? ['已暂停', view[1], view[2]] : view;
}

/** The bars of every row in the prototype's raw-run shape; `now` is the read's minute (else the clock's). */
export function trackModel(time: TaskMapTimeData | null | undefined): TrackModel {
  const now = time && Number.isFinite(time.nowMinute) ? time.nowMinute : Date.now() / 60000;
  const runs: Bar[] = [];
  const byKey = new Map<string, Bar>();
  for (const row of time?.rows ?? []) {
    const own: Array<{ bar: Bar; previousKey: string }> = [];
    for (const b of row.bars) {
      const live = b.endAt === null;
      const s0 = Number.isFinite(b.startMinute) ? b.startMinute : minuteOf(b.startAt);
      const e0 = live ? now : b.endMinute !== null && Number.isFinite(b.endMinute) ? b.endMinute : s0;
      const kind: BarKind = b.kind === 'query' && b.via === 'turn' ? 'talk' : b.kind;
      const bar: Bar = {
        id: b.id, m: row.id, task: b.taskId ? 'task:' + b.taskId : null, kind, s0, e0, live,
        res: resultKeyOf(b.kind, b.result), why: b.kind === 'run' ? b.reason || '' : '', prev: null,
        n: { st: b.activity ? b.activity.steps : 0, ed: b.activity ? b.activity.edits : 0, ck: 0 },
        cf: b.activity?.changedFiles ?? null, round: b.ordinal, checksBegun: b.checksBegun,
        pauses: b.pauses.map((p) => ({ from: p.from, to: p.to })), attempt: b.attempt, sref: b.sessionRef || '',
      };
      own.push({ bar, previousKey: b.previousId || '' });
      runs.push(bar);
      byKey.set(String(b.id).replace(/^[a-z]+:/, ''), bar);
    }
    for (const { bar, previousKey } of own) bar.prev = previousKey !== '' ? byKey.get(previousKey)?.id ?? null : null;
  }
  const byId = new Map(runs.map((r) => [r.id, r] as const));
  const events = (time?.hostRestarts ?? []).map((e) => ({ at: minuteOf(e.at), label: 'Host 重启' }));
  const first = runs.reduce((a, r) => Math.min(a, r.s0), now);
  return { runs, byId, events, now, first };
}

/** A bar runs at t (a bar still going runs up to now). */
export function barAt(b: Bar, t: number): boolean {
  return b.s0 <= t && (t < b.e0 || (b.live && t <= b.e0 + 0.01));
}

/** What the track needs of a plan Task. */
export type TrackTask = { id: string; name: string; st: string; why: string; stageId: string | null; reworkCap: number | null };

export type UnitStats = { first: number | null; last: number | null; st: string | null; waitTo: number | null; end: number | null; attn: number };

/** First and last activity, an open real pause as the wait to now, and the attention rank (0 decide … 3 unsure, 9 none). */
export function unitStats(bars: readonly Bar[], task: string | null, std: ReadonlyMap<string, TrackTask>, now: number): UnitStats {
  const st = task ? std.get(task)?.st ?? null : null;
  if (bars.length === 0) return { first: null, last: null, st, waitTo: null, end: null, attn: 9 };
  const first = bars.reduce((a, b) => Math.min(a, b.s0), Infinity);
  const last = bars.reduce((a, b) => Math.max(a, b.e0), 0);
  const lastBar = bars.reduce((a, b) => (b.e0 >= a.e0 ? b : a));
  const waitTo = lastBar.pauses.some((p) => !p.to) ? now : null;
  const attn = lastBar.res === 'unknown' ? 3 : ({ decide: 0, failed: 1, blocked: 2 } as Record<string, number>)[st ?? ''];
  return { first, last, st, waitTo, end: waitTo ?? last, attn: attn ?? 9 };
}

export type WorkLine = UnitStats & {
  id: string; projectId: string; sessionId: string; role: string; name: string; task: string | null;
  bars: Bar[]; sessions: number | null; archived: boolean; area: string | null; pinned: boolean;
  chainSessions: string[]; tasksText: string;
};

export type WorkLines = { list: WorkLine[]; byId: ReadonlyMap<string, WorkLine>; lineOfRun: ReadonlyMap<string, string> };

/** One line per `lines/list` row (its continuation Sessions included); role, task and module are its own fields. */
export function workLines(time: TaskMapTimeData | null | undefined, M: TrackModel, std: ReadonlyMap<string, TrackTask>): WorkLines {
  const list: WorkLine[] = [];
  const lineOfRun = new Map<string, string>();
  for (const row of time?.rows ?? []) {
    const bars = M.runs.filter((r) => r.m === row.id).sort((a, b) => a.s0 - b.s0);
    const exact = /^\d+$/.test(String(row.sessionCount));
    const groupTask = row.groups.task?.taskId ?? '';
    const task = groupTask === '' ? null : 'task:' + groupTask;
    const L: WorkLine = {
      id: row.id, projectId: row.projectId, sessionId: row.sessionId, role: row.role || 'unknown', name: row.name, task,
      bars, sessions: exact ? Number(row.sessionCount) : null, archived: row.archived === true,
      area: row.groups.module?.moduleId || null, pinned: row.pinned === true, chainSessions: row.chainSessions, tasksText: row.tasksText || '',
      ...unitStats(bars, task, std, M.now),
    };
    for (const b of bars) lineOfRun.set(b.id, L.id);
    list.push(L);
  }
  return { list, byId: new Map(list.map((L) => [L.id, L] as const)), lineOfRun };
}

export type TrackBy = 'role' | 'module' | 'task';

export type TrackUnit = UnitStats & {
  id: string; kind: 'task' | 'line'; task: string | null; role: string; name: string; short: string; group: string;
  bars: Bar[]; line: WorkLine | null; lines: string[]; archived: boolean;
};
export type TrackGroup = { key: string; name: string; base: number; packed: boolean; unit: readonly [string, string] };
export type TrackUnits = { units: TrackUnit[]; groups: TrackGroup[]; unitOfRun: ReadonlyMap<string, string> };

const LINES_UNIT = ['条工作线', '条'] as const;

/** The rows of 轨道 by 角色 / 模块 / 任务: a unit is a line (角色, 模块) or a Task (任务). */
export function trackUnits(by: TrackBy, WL: WorkLines, M: TrackModel, std: ReadonlyMap<string, TrackTask>,
  stages: ReadonlyArray<{ id: string; name: string }>, moduleNames: Readonly<Record<string, string>>): TrackUnits {
  const units: TrackUnit[] = [];
  let groups: TrackGroup[] = [];
  const unitOfRun = new Map<string, string>();
  const blank = { first: null, last: null, st: null, waitTo: null, end: null, attn: 9, archived: false };
  if (by === 'task') {
    const map = new Map<string, TrackUnit>();
    const unitOf = (task: string | null, m: string): TrackUnit => {
      const id = task ? 'K:' + task : 'K:' + m;
      let u = map.get(id);
      if (u === undefined) {
        const line = task ? null : WL.byId.get(m) ?? null;
        const n = task ? std.get(task) ?? null : null;
        const name = n ? n.name : line ? line.name : m;
        u = { ...blank, id, kind: task ? 'task' : 'line', task, role: task ? 'task' : 'talk', name, short: name,
          group: task && n && n.stageId ? 'stage:' + n.stageId : 'talk', bars: [], line: null, lines: [] };
        map.set(id, u);
        units.push(u);
      }
      if (!u.lines.includes(m)) u.lines.push(m);
      return u;
    };
    for (const r of M.runs.slice().sort((a, b) => a.s0 - b.s0)) { unitOf(r.task, r.m).bars.push(r); unitOfRun.set(r.id, 'K:' + (r.task ?? r.m)); }
    for (const L of WL.list) unitOf(L.task, L.id);
    groups = stages.map((x, i): TrackGroup => ({ key: x.id, name: x.name, base: i, packed: false, unit: ['个任务', '个'] }))
      .concat([{ key: 'talk', name: '对话（不属于任务）', base: 99, packed: false, unit: LINES_UNIT }]);
  } else {
    for (const L of WL.list) {
      const short = L.task && std.has(L.task) ? std.get(L.task)!.name : L.name;
      const group = by === 'module' ? (L.role === 'executor' ? (moduleNames[L.area ?? ''] ? L.area! : '其它') : 'conv') : L.role;
      units.push({ ...blank, id: L.id, kind: 'line', task: L.task, role: L.role, name: L.name, short, group, bars: L.bars.slice(), line: L, lines: [] });
      for (const b of L.bars) unitOfRun.set(b.id, L.id);
    }
    if (by === 'module') {
      const areas: string[] = [];
      for (const u of units) if (u.group !== 'conv' && !areas.includes(u.group)) areas.push(u.group);
      areas.forEach((a, i) => groups.push({ key: a, name: moduleNames[a] || a, base: i, packed: true, unit: LINES_UNIT }));
      groups.push({ key: 'conv', name: '对话、咨询与验收', base: 98, packed: false, unit: LINES_UNIT });
    } else {
      groups = ([['secretary', '秘书'], ['adviser', '参谋'], ['scribe', '书记'], ['reviewer', '审阅者'], ['executor', '执行者'], ['unknown', '未分组']] as const)
        .map(([key, name], i) => ({ key, name, base: i, packed: key === 'executor', unit: LINES_UNIT }));
    }
  }
  for (const u of units) {
    u.bars.sort((a, b) => a.s0 - b.s0);
    Object.assign(u, unitStats(u.bars, u.task, std, M.now));
    /* a Task is archived when all its work is on archived lines */
    u.archived = u.line !== null ? u.line.archived : u.lines.length > 0 && u.lines.every((m) => WL.byId.get(m)?.archived === true);
  }
  return { units, groups, unitOfRun };
}

/** A Task's state at an instant, as the track reads it. */
export type StateAt = { st: string; why: string; act: boolean };

/** What a line does at t: a bar of it spans t, its Task is active then, it is archived, or it is idle. */
export function lineStateAt(L: WorkLine, t: number, at: (task: string) => StateAt | undefined): 'doing' | 'waiting' | 'idle' | 'archived' {
  if (L.archived) return 'archived';
  if (L.bars.some((b) => barAt(b, t))) return 'doing';
  const x = L.task ? at(L.task) : undefined;
  if (x && x.act) return 'waiting';
  return 'idle';
}

/** The page bar's replay sentence: lines with a bar across t (archived ones too), and the live lines waiting then. */
export function replayBarText(WL: WorkLines, t: number, at: (task: string) => StateAt | undefined): string {
  const doing = WL.list.filter((L) => L.bars.some((b) => barAt(b, t))).length;
  const waiting = WL.list.filter((L) => lineStateAt(L, t, at) === 'waiting').length;
  return (doing ? doing + ' 条工作线工作中' : '没有工作线在工作') + (waiting ? ' · ' + waiting + ' 条在等' : '') + '（' + stamp(t) + '）';
}

export type TrackWin = 'today' | 'week' | 'all';

export type TrackWindow = {
  mode: 'span' | 'days'; w0: number; w1: number; d0: number; nd: number;
  /** A minute's x in percent of the track. */
  X(min: number): number;
  /** The minute at an x in percent. */
  inv(pct: number): number;
  inWin(from: number, to: number): boolean;
  /** The cursor's range: from the Goal's first execution (when the complete index knows it) to min(window end, now). */
  lo: number; hi: number;
  slots: Array<{ i: number; start: number; end: number; a: number; b: number }>;
};

/** The visible window: 今天, 本周, 全部, a picked year day or one picked hour. */
export function trackWindow(time: TrackTime | null | undefined, M: TrackModel, win: TrackWin, cell: string | null, day: string | null): TrackWindow {
  const C = time?.calendar ?? null;
  const now = M.now;
  const today = dayOf(now);
  const dayMap = new Map((C?.days ?? []).map((d) => [d.dayIndex, d] as const));
  const hours = C?.hours ?? [];
  const slot = (i: number) => {
    const d = dayMap.get(i);
    /* a day bucket that really spans the civil day uses its own bounds; otherwise the local day's real bounds */
    const full = d !== undefined && Date.parse(d.endAt) - Date.parse(d.startAt) >= 20 * 3600000;
    const at = (h: number) => { const x = new Date(i * 86400000); return new Date(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate(), h).getTime() / 60000; };
    return { i, start: full ? Date.parse(d.startAt) / 60000 : dayStart(i), end: full ? Date.parse(d.endAt) / 60000 : dayEnd(i), a: at(8), b: at(20) };
  };
  let mode: 'span' | 'days' = 'span';
  let w0: number; let w1: number; let d0 = today; let nd = 1;
  const slots: TrackWindow['slots'] = [];
  if (cell) {
    const h = hours.find((x) => x.key === cell);
    w0 = h ? Date.parse(h.startAt) / 60000 : dayStart(today);
    w1 = h ? Date.parse(h.endAt) / 60000 : w0 + 60;
  } else if (day) {
    const d = (C?.days ?? []).find((x) => x.localDate === day);
    const i = d ? d.dayIndex : dayOf(Date.parse(day + 'T00:00:00') / 60000);
    d0 = i;
    const st = slot(i);
    /* min(08:00, its first activity) to max(20:00, its last), inside the day; today ends as 今天 does */
    const mine = M.runs.filter((r) => r.e0 > st.start && r.s0 < st.end);
    const a = mine.reduce((x, r) => Math.min(x, Math.max(r.s0, st.start)), st.a);
    const b = mine.reduce((x, r) => Math.max(x, Math.min(r.e0, st.end)), st.b);
    w0 = Math.max(st.start, Math.floor(a / 60) * 60);
    w1 = Math.min(st.end, i === today ? Math.max(w0 + 360, Math.ceil((now + 45) / 60) * 60) : Math.ceil(b / 60) * 60);
    slots.push(st);
  } else if (win === 'week') {
    mode = 'days';
    d0 = today - (new Date(today * 86400000).getUTCDay() + 6) % 7; nd = 7;
    for (let i = 0; i < 7; i += 1) slots.push(slot(d0 + i));
    w0 = slots[0]!.start; w1 = slots[6]!.end;
  } else if (win === 'all') {
    mode = 'days';
    d0 = Math.min(...(C?.days ?? []).map((d) => d.dayIndex), today); nd = today - d0 + 1;
    for (let i = 0; i < nd; i += 1) slots.push(slot(d0 + i));
    w0 = slots[0]!.start; w1 = slots[slots.length - 1]!.end;
  } else {
    /* 今天: from 08:00 (or the first activity today) to the next hour after now + 45 minutes, at least six hours */
    const ds = dayStart(today); const de = dayEnd(today);
    const firstToday = M.runs.filter((r) => dayOf(r.s0) === today).reduce((a, r) => Math.min(a, r.s0), now);
    w0 = Math.max(ds, Math.min(ds + 480, Math.floor(firstToday / 60) * 60));
    w1 = Math.min(de, Math.max(w0 + 360, Math.ceil((now + 45) / 60) * 60));
  }
  if (slots.length === 0) for (let i = 0; i < nd; i += 1) slots.push(slot(d0 + i));
  if (!(w1 > w0)) w1 = w0 + 60;
  const ex = time?.executionsComplete === true && time.executions
    ? time.executions.map((e) => Date.parse(e.startAt) / 60000).filter(Number.isFinite) : [];
  const hi = Math.min(w1, now);
  const lo = Math.min(hi, Math.max(w0, ex.length ? Math.min(...ex) : w0));
  const s0 = w0; const s1 = w1;
  const X = (min: number): number => {
    if (mode !== 'days') return Math.max(0, Math.min(100, (min - s0) / (s1 - s0) * 100));
    if (min <= slots[0]!.start) return 0;
    if (min >= slots[slots.length - 1]!.end) return 100;
    for (let i = 0; i < slots.length; i += 1) {
      const sl = slots[i]!;
      if (min < sl.end || i === slots.length - 1) {
        /* a day column is its 08:00–20:00; earlier and later minutes sit on its edges */
        const f = (Math.max(sl.a, Math.min(sl.b, min)) - sl.a) / Math.max(1, sl.b - sl.a);
        return Math.max(0, Math.min(100, (i + f) / slots.length * 100));
      }
    }
    return 100;
  };
  const inv = (pct: number): number => {
    const p = Math.max(0, Math.min(100, pct));
    if (mode !== 'days') return s0 + (s1 - s0) * p / 100;
    const at = p / 100 * slots.length; const i = Math.min(slots.length - 1, Math.floor(at)); const f = at - i;
    const sl = slots[i]!;
    return sl.a + (sl.b - sl.a) * f;
  };
  return { mode, w0, w1, d0, nd, X, inv, inWin: (from, to) => to > s0 && from < s1, lo, hi, slots };
}

/** A closed group's strip: where its units worked at once, darker for more (wl-c1 … wl-c4), and the peak `k`. */
export function concurrency(units: ReadonlyArray<{ bars: readonly Bar[] }>, Wn: TrackWindow):
  { k: number; segs: Array<{ cls: string; x: number; w: number }> } {
  const ev: Array<[number, number]> = [];
  for (const u of units) {
    const iv = u.bars.map((b): [number, number] => [b.s0, Math.max(b.e0, b.s0 + 0.5)]).filter((p) => Wn.inWin(p[0], p[1])).sort((p, q) => p[0] - q[0]);
    const merged: Array<[number, number]> = [];
    for (const p of iv) { const m = merged[merged.length - 1]; if (m && p[0] <= m[1]) m[1] = Math.max(m[1], p[1]); else merged.push([p[0], p[1]]); }
    for (const p of merged) { ev.push([p[0], 1]); ev.push([p[1], -1]); }
  }
  ev.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  let c = 0; let k = 0; let last: number | null = null;
  const segs: Array<[number, number, number]> = [];
  for (const e of ev) {
    if (last !== null && c > 0 && e[0] > last && Wn.inWin(last, e[0])) { segs.push([last, e[0], c]); k = Math.max(k, c); }
    c += e[1]; last = e[0];
  }
  const r1 = (v: number) => Math.round(v * 100) / 100;
  return { k, segs: segs.map((g) => {
    const x = Wn.X(Wn.mode === 'span' ? Math.max(g[0], Wn.w0) : g[0]); const x2 = Wn.X(Wn.mode === 'span' ? Math.min(g[1], Wn.w1) : g[1]);
    return { cls: 'wl-c wl-c' + Math.min(4, g[2]), x: r1(x), w: r1(Math.max(0.2, x2 - x)) };
  }).filter((g) => g.w > 0) };
}

/** 全部 longer than 14 real days draws the year-style calendar. */
export function isLongWindow(time: TaskMapTimeData | null | undefined, M: TrackModel, win: TrackWin): boolean {
  if (win !== 'all') return false;
  const C = time?.calendar ?? null;
  if (C && C.days.length) {
    return (Date.parse(C.days[C.days.length - 1]!.endAt) - Date.parse(C.days[0]!.startAt)) / 86400000 > 14;
  }
  return dayOf(M.now) - dayOf(M.first) + 1 > 14;
}
