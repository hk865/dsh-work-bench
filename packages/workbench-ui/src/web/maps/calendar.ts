/**
 * The activity calendar beside 轨道 (decisions 25, 49·03): the day and hour buckets exactly as `activity/calendar`
 * returned them (`calendarActs`; a complete day's unlisted hours are real zeros, an incomplete day's stay unknown), the
 * hour grid of a short window (`hourCalendar`), the year-style grid of a 全部 longer than 14 days (`yearCalendar`), the
 * ticks and Host restarts on the axis (`trackTicks`), and the 未知 sentence (`unknownText`). Pure: TaskMap.dc.html
 * `wlActs` 2015-2062, `tlUnknown` 2004-2013, `timeView`'s calendar 1612-1783, `wlLongView` 2063-2170.
 */
import type { TaskMapCalendarData, TaskMapTimeData, TaskMapUnknownCounts } from '../view-model/task-map.js';
import { dateLabel, dateOf, dayEnd, dayOf, dayStart, hm, hourSlots, minuteOf, weekday } from './time.js';
import type { TrackModel, TrackWin, TrackWindow, WorkLines } from './track.js';

export type ActCell = {
  key: string; st: number; ed: number; ck: number; tasks: string[]; lines: string[];
  complete: boolean; future: boolean; unk: TaskMapUnknownCounts | null; moreTasks: number; moreSessions: number;
  localDate: string; localHour: number; dayIndex: number; startMinute: number; endMinute: number;
};
export type Acts = { cells: Map<string, ActCell>; days: Map<number, ActCell>; calendar: TaskMapCalendarData | null };

/** The calendar's real cells. A complete day read means its unlisted hours had no activity (a DST day has 23/25). */
export function calendarActs(time: TaskMapTimeData | null | undefined, now: number): Acts {
  const C = time?.calendar ?? null;
  const cells = new Map<string, ActCell>();
  const days = new Map<number, ActCell>();
  for (const h of C?.hours ?? []) {
    cells.set(h.key, { key: h.key, st: h.steps, ed: h.edits, ck: h.checks, tasks: h.tasks.map((t) => 'task:' + t.taskId), lines: h.sessions.slice(),
      complete: h.complete, future: h.future, unk: h.unknown, moreTasks: h.moreTasks, moreSessions: h.moreSessions, localDate: h.localDate,
      localHour: h.localHour, dayIndex: h.dayIndex, startMinute: Date.parse(h.startAt) / 60000, endMinute: Date.parse(h.endAt) / 60000 });
  }
  for (const d of C?.days ?? []) {
    days.set(d.dayIndex, { key: d.key, st: d.steps, ed: d.edits, ck: d.checks, tasks: d.tasks.map((t) => 'task:' + t.taskId), lines: d.sessions.slice(),
      complete: d.complete, future: d.future, unk: d.unknown, moreTasks: d.moreTasks, moreSessions: d.moreSessions, localDate: d.localDate,
      localHour: 0, dayIndex: d.dayIndex, startMinute: Date.parse(d.startAt) / 60000, endMinute: Date.parse(d.endAt) / 60000 });
  }
  for (const date of new Set((C?.hours ?? []).map((h) => h.localDate))) {
    const di = dayOf(Date.parse(date + 'T12:00:00') / 60000);
    if (!Number.isFinite(di)) continue;
    const done = days.get(di)?.complete === true;
    for (const sl of hourSlots(dayStart(di), dayEnd(di))) {
      if ((C?.hours ?? []).some((h) => h.localDate === date && Date.parse(h.startAt) / 60000 === sl.start)) continue;
      const hs = new Date(Math.round(sl.start) * 60000);
      const end = new Date(Math.round(sl.end) * 60000).toISOString();
      const key = date + '|' + String(hs.getHours()).padStart(2, '0') + '|' + hs.toISOString() + '|' + end;
      cells.set(key, { key, st: 0, ed: 0, ck: 0, tasks: [], lines: [], complete: done, future: sl.start >= now, unk: null,
        moreTasks: 0, moreSessions: 0, localDate: date, localHour: hs.getHours(), dayIndex: di, startMinute: sl.start, endMinute: sl.end });
    }
  }
  return { cells, days, calendar: C };
}

/**
 * 未知 and why (decision 49·03): Runs/Queries still going, then not counted. A Run counts in every cell it touches,
 * so one cell gives its reasons and two or more give 未知 alone.
 */
export function unknownText(cells: ReadonlyArray<ActCell | null | undefined>): string {
  const KEYS = ['inProgressRuns', 'inProgressQueries', 'uncountedRuns', 'uncountedQueries'] as const;
  const has = cells.filter((c): c is ActCell => !!c && !!c.unk && KEYS.some((k) => c.unk![k]));
  const u: Partial<TaskMapUnknownCounts> = has.length === 1 ? has[0]!.unk! : {};
  const two = (r: number | undefined, q: number | undefined, tail: string) =>
    (r || q ? [r ? r + ' 次执行' : '', q ? q + ' 个查询' : ''].filter(Boolean).join('、') + tail : '');
  const why = [two(u.inProgressRuns, u.inProgressQueries, '还在进行'), two(u.uncountedRuns, u.uncountedQueries, '没有统计')].filter(Boolean).join('；');
  return '未知' + (why ? '：' + why : '');
}

/** A calendar cell's hover card (`.hcard`, placed at the hovered cell by the page). */
export type CalCard = {
  sq: string; name: string; word: string;
  tasks: Array<{ name: string; sq: string }>; more: string; mem: string; hint: string;
};
export type CalCellView = { key: string; cls: string; tip: string; pickable: boolean; on: boolean };
export type CalGrid = { cls: string; head: string[]; rows: Array<{ label: string; cells: CalCellView[] }> };
export type CalTasks = ReadonlyMap<string, { name: string; sq: string }>;

const tot = (c: ActCell | undefined | null): number => (c ? c.st + c.ed + c.ck : 0);
const lvl = (n: number): number => (!n ? 0 : n < 15 ? 1 : n < 30 ? 2 : n < 45 ? 3 : 4);
const dlvl = (n: number): number => (!n ? 0 : n < 150 ? 1 : n < 300 ? 2 : n < 450 ? 3 : 4);
const p2 = (n: number): string => String(n).padStart(2, '0');
const words = (c: ActCell): string => '步骤 ' + c.st + ' · 编辑 ' + c.ed + ' · 检查 ' + c.ck + ' 次';
const tipWords = (c: ActCell): string => '步骤 ' + c.st + '，编辑 ' + c.ed + '，检查 ' + c.ck + ' 次';
const dayName = (d: number): string => dateLabel(d) + ' ' + weekday(d);

function taskRows(ids: readonly string[], tasks: CalTasks) {
  const ts = ids.filter((id) => tasks.has(id));
  return { tasks: ts.slice(0, 3).map((id) => tasks.get(id)!), more: ts.length > 3 ? '另有 ' + (ts.length - 3) + ' 个任务' : '' };
}
/** The lines named in a card: the given lines, latest first, at most three. */
function memText(names: readonly string[]): string {
  return names.slice(0, 3).join('、') + (names.length > 3 ? '，另 ' + (names.length - 3) + ' 条' : '');
}

/** The hours of one window slot, in time order. */
function slotHours(A: Acts, sl: { start: number; end: number }): ActCell[] {
  return [...A.cells.values()].filter((c) => c.startMinute >= sl.start && c.startMinute < sl.end).sort((a, b) => a.startMinute - b.startMinute);
}

/** The work lines with a bar in [t0, t1), latest activity first (the card's 工作线 row). */
function linesIn(WL: WorkLines, t0: number, t1: number): string[] {
  return WL.list.filter((L) => L.bars.some((b) => b.s0 < t1 && Math.max(b.e0, b.s0 + 0.5) > t0)).sort((a, b) => (b.last ?? 0) - (a.last ?? 0)).map((L) => L.name);
}

export type HourCalendar = { grid: CalGrid; card: CalCard | null; sum: string; cellLabel: string };

/**
 * A short window's calendar: one row per real day of the window, one cell per real local hour; a picked hour only
 * narrows the lanes, the calendar keeps its rows and rings that cell. `hover` is `cell:<key>` or null.
 */
export function hourCalendar(A: Acts, Cal: TrackWindow, now: number, o: {
  win: TrackWin; cell: string | null; hover: string | null; tasks: CalTasks; WL: WorkLines; unsched: number;
}): HourCalendar {
  const hourTitle = (c: ActCell) => dateLabel(dayOf(c.startMinute)) + ' ' + weekday(dayOf(c.startMinute)) + ' ' + hm(c.startMinute) + '–' + hm(c.endMinute);
  let card: CalCard | null = null;
  const rows = Cal.slots.map((sl) => ({ label: dayName(sl.i), cells: slotHours(A, sl).map((c): CalCellView => {
    const n = tot(c); const on = o.cell === c.key; const future = c.future || c.startMinute >= now;
    if (o.hover === 'cell:' + c.key) {
      card = { sq: 'sq z10 cal-l' + lvl(n),
        name: hourTitle(c), word: future ? '还没到这个时间' : !c.complete ? unknownText([c]) : n ? words(c) : '这一小时没有活动',
        tasks: c.tasks.filter((id) => o.tasks.has(id)).slice(0, 3).map((id) => o.tasks.get(id)!),
        more: c.moreTasks > 0 ? '另有 ' + c.moreTasks + ' 个任务' : '', mem: memText(linesIn(o.WL, c.startMinute, c.endMinute)),
        hint: future || !c.complete || !n ? '' : on ? '再点一次取消，回到整段时间' : '点一下只看这一小时' };
    }
    return { key: c.key, on, cls: 'cal-c cal-l' + lvl(n) + (future ? ' is-future' : '') + (on ? ' is-on' : ''),
      tip: hourTitle(c) + '，' + (future ? '还没到' : !c.complete ? unknownText([c]) : n ? tipWords(c) : '没有活动'),
      pickable: !future && c.complete && n > 0 };
  }) }));
  const first = Cal.slots[0];
  const head = first ? slotHours(A, first).map((c) => (c.localHour % 6 === 0 ? String(c.localHour) : '')) : [];
  const hour = o.cell ? A.cells.get(o.cell) ?? null : null;
  const cellName = hour ? dateLabel(dayOf(hour.startMinute)) + ' ' + p2(hour.localHour) : '';
  /* the sum counts at the granularity the read returned; an empty list is not a complete zero */
  const byDay = A.calendar?.granularity === 'day' && !o.cell;
  const used = byDay ? [...A.days.values()].filter((d) => Cal.slots.some((sl) => d.dayIndex === sl.i))
    : [...A.cells.values()].filter((c) => (o.cell ? c.key === o.cell : Cal.slots.some((sl) => c.startMinute >= sl.start && c.startMinute < sl.end)));
  const winWord = o.cell ? cellName + ':00 这一小时' : { today: '今天', week: '本周', all: '全部' }[o.win];
  return { grid: { cls: 'cal full', head, rows }, card, cellLabel: o.cell ? cellName + ':00–' + (hour ? hm(hour.endMinute) : '') : '',
    sum: sumLine(winWord, used, A.calendar) + (o.unsched ? ' · 未排期 ' + o.unsched : '') };
}

function sumLine(winWord: string, used: readonly ActCell[], C: TaskMapCalendarData | null): string {
  const S = used.reduce((a, c) => ({ st: a.st + c.st, ed: a.ed + c.ed, ck: a.ck + c.ck }), { st: 0, ed: 0, ck: 0 });
  const complete = used.length > 0 && used.every((c) => c.complete);
  const counts = '步骤 ' + S.st + ' · 编辑 ' + S.ed + ' · 检查 ' + S.ck + ' 次';
  const partial = S.st || S.ed || S.ck ? '已记录' + counts + '（部分活动未上报）' : unknownText(used);
  return winWord + '：' + (complete ? counts : partial + (C?.uncountedWhy ? '（' + C.uncountedWhy + '）' : ''));
}

export type YearDay = { key: string; on: boolean; cls: string; tip: string; pickable: boolean; picked: boolean };
export type YearCalendar = {
  weeks: Array<{ label: string; days: YearDay[] }>; card: CalCard | null;
  /** The picked day's real hours (one row), its card and the crumbs 全部 › 日 › 时. */
  day: CalGrid | null; dayCard: CalCard | null;
  crumbs: Array<{ label: string; level: 'all' | 'day' | 'hour'; here: boolean }>;
  sum: string;
};

/** 全部 longer than 14 days: a column per week (Monday on top), a cell per real day, then the picked day's hours. */
export function yearCalendar(A: Acts, time: TaskMapTimeData | null | undefined, now: number, o: {
  day: string | null; cell: string | null; hover: string | null; tasks: CalTasks; WL: WorkLines; unsched: number;
}): YearCalendar {
  const today = dayOf(now);
  const first = dayOf(time?.window?.fromMinute ?? now);
  const wd = (d: number) => (new Date(d * 86400000).getUTCDay() + 6) % 7;
  const pickedDay = o.day ? dayOf(minuteOf(o.day + ' 00:00')) : null;
  const hovDay = o.hover?.startsWith('day:') ? o.hover.slice(4) : null;
  const hovCell = o.hover?.startsWith('cell:') ? o.hover.slice(5) : null;
  const lineNames = (ids: readonly string[]) => ids.map((l) => o.WL.byId.get(l)).filter((L) => L !== undefined)
    .sort((a, b) => (b.last ?? 0) - (a.last ?? 0)).map((L) => L.name);
  let card: CalCard | null = null;
  let lastMo: number | null = null;
  const weeks: YearCalendar['weeks'] = [];
  const mon0 = first - wd(first);
  const nw = Math.ceil((today - mon0 + 1) / 7);
  for (let w = 0; w < nw; w += 1) {
    let label = '';
    const days: YearDay[] = [];
    for (let i = 0; i < 7; i += 1) {
      const d = mon0 + w * 7 + i; const key = dateOf(d);
      if (d < first || d > today) { days.push({ key, on: false, cls: 'cal-c is-future', tip: '', pickable: false, picked: false }); continue; }
      const mo = Number(dateLabel(d).slice(0, 2));
      if (mo !== lastMo) { label = mo + ' 月'; lastMo = mo; }
      const c = A.days.get(d); const n = tot(c); const picked = pickedDay === d; const complete = c?.complete === true;
      if (hovDay === key) {
        card = { sq: 'sq z10 cal-l' + dlvl(n), name: dayName(d) + (d === today ? '（今天）' : ''),
          word: !complete ? unknownText([c]) : n ? words(c!) : '这一天没有活动',
          hint: !complete || !n ? '' : picked ? '再点一次回到全部' : '点一下看这一天：它的 ' + Math.round((dayEnd(d) - dayStart(d)) / 60) + ' 小时和那天的轨道',
          ...taskRows(c ? c.tasks : [], o.tasks), mem: memText(lineNames(c ? c.lines : [])) };
      }
      days.push({ key, on: true, picked, pickable: complete && n > 0,
        cls: 'cal-c cal-l' + dlvl(n) + (picked ? ' is-on' : '') + (c && c.future ? ' is-future' : ''),
        tip: dayName(d) + '，' + (!complete ? unknownText([c]) : n ? tipWords(c!) : '没有活动') });
    }
    weeks.push({ label, days });
  }
  let day: CalGrid | null = null; let dayCard: CalCard | null = null;
  if (pickedDay !== null) {
    const hs = [...A.cells.values()].filter((c) => c.localDate === o.day).sort((a, b) => a.startMinute - b.startMinute);
    const cells = hs.map((c): CalCellView => {
      const n = tot(c); const future = c.future || c.startMinute >= now; const on = o.cell === c.key;
      const name = dayName(pickedDay) + ' ' + p2(c.localHour) + ':00–' + hm(c.endMinute);
      if (hovCell === c.key) {
        dayCard = { sq: 'sq z10 cal-l' + lvl(n), name,
          word: future ? '还没到这个时间' : !c.complete ? unknownText([c]) : n ? words(c) : '这一小时没有活动',
          hint: future || !c.complete || !n ? '' : on ? '再点一次取消，回到这一天' : '点一下只看这一小时',
          ...taskRows(c.tasks, o.tasks), mem: memText(lineNames(c.lines)) };
      }
      return { key: c.key, on, cls: 'cal-c cal-l' + lvl(n) + (future ? ' is-future' : '') + (on ? ' is-on' : ''),
        tip: name + '，' + (future ? '还没到' : !c.complete ? unknownText([c]) : n ? tipWords(c) : '没有活动'), pickable: !future && c.complete && n > 0 };
    });
    day = { cls: 'cal full', head: hs.map((c) => (c.localHour % 6 === 0 ? String(c.localHour) : '')), rows: [{ label: dayName(pickedDay), cells }] };
  }
  const crumbs: YearCalendar['crumbs'] = [];
  if (pickedDay !== null) {
    crumbs.push({ label: '全部', level: 'all', here: false });
    crumbs.push({ label: dayName(pickedDay), level: 'day', here: !o.cell });
    if (o.cell) { const h = A.cells.get(o.cell); crumbs.push({ label: h ? p2(h.localHour) + ':00–' + hm(h.endMinute) : '', level: 'hour', here: true }); }
  }
  const byDay = A.calendar?.granularity === 'day' && pickedDay === null && !o.cell;
  const used = byDay ? [...A.days.values()].filter((d) => d.dayIndex >= first && d.dayIndex <= today)
    : [...A.cells.values()].filter((c) => (o.cell ? c.key === o.cell : o.day ? c.localDate === o.day : true));
  const hour = o.cell ? A.cells.get(o.cell) : undefined;
  const winWord = hour ? dateLabel(dayOf(hour.startMinute)) + ' ' + p2(hour.localHour) + ':00 这一小时'
    : pickedDay !== null ? dayName(pickedDay) : '全部（' + dateLabel(first) + ' 起，' + nw + ' 周）';
  return { weeks, card, day, dayCard, crumbs, sum: sumLine(winWord, used, A.calendar) + (o.unsched ? ' · 未排期 ' + o.unsched : '') };
}

export type Tick = { x: number; label: string; cls: string };

/** A label's width in em: a CJK character 1, the rest (tabular digits, colons, dashes, spaces) at most 0.6. */
const emOf = (label: string) => [...label].reduce((sum, ch) => sum + (ch.charCodeAt(0) >= 0x2e80 ? 1 : 0.6), 0);
/** The room kept between two labels (lead ruling 12-01: “字宽加一点空”), and a day label's start right of its line
 * (kit.css `.tl-tick.day`: 0.25rem in the axis's 0.75rem font). */
const TICK_GAP = 0.5;
const DAY_PAD = 1 / 3;

/**
 * The labels that fit on an axis `em` wide (lead ruling 12-01): left to right, a label stays when it starts at least a
 * gap after the last one kept ends; the others keep their tick (a day's line) without words. Each label is where
 * kit.css draws it: centred on its x, a `last` one ending there, a day's starting there.
 */
function spaced(ticks: Tick[], em: number): Tick[] {
  let end = -Infinity;
  return ticks.map((k) => {
    const day = k.cls.split(' ').includes('day');
    const w = emOf(k.label) + (day ? DAY_PAD : 0);
    const at = (k.x / 100) * em;
    const from = day ? at : k.cls.split(' ').includes('last') ? at - w : at - w / 2;
    if (from < end + TICK_GAP) return { ...k, label: '' };
    end = from + w;
    return k;
  });
}

/**
 * The axis: a tick per day (a week's Monday in the year view), else minute steps; Host restarts in the window. With
 * the axis's width in its labels' font size (`em`), only labels that do not run into each other keep their words.
 */
export function trackTicks(M: TrackModel, Wn: TrackWindow, o: { long: boolean; full: boolean; cell: string | null; em?: number | null }):
  { ticks: Tick[]; evs: Array<{ x: number; label: string }> } {
  const r1 = (v: number) => Math.round(v * 100) / 100;
  const today = dayOf(M.now);
  const ticks: Tick[] = [];
  if (Wn.mode === 'days') {
    for (const sl of Wn.slots) {
      if (o.long) {
        if (sl.i === Wn.d0 || (new Date(sl.i * 86400000).getUTCDay() + 6) % 7 === 0) {
          ticks.push({ x: r1(Wn.X(sl.start)), label: dateLabel(sl.i), cls: 'tl-tick day' + (sl.i <= today && today < sl.i + 7 ? ' is-today' : '') });
        }
      } else ticks.push({ x: r1(Wn.X(sl.start)), label: dateLabel(sl.i) + ' ' + weekday(sl.i), cls: 'tl-tick day' + (sl.i === today ? ' is-today' : '') });
    }
  } else {
    const wide = o.long ? o.full : true;
    const step = o.cell ? 10 : Wn.w1 - Wn.w0 <= (wide ? 720 : 480) ? 60 : 120;
    for (let t = Math.ceil(Wn.w0 / step) * step; t < Wn.w1; t += step) {
      const x = r1(Wn.X(t));
      ticks.push({ x, label: hm(t), cls: 'tl-tick' + (x > 94 ? ' last' : '') });
    }
  }
  const evs = M.events.filter((e) => Wn.inWin(e.at, e.at + 0.1))
    .map((e) => ({ x: r1(Wn.X(e.at)), label: o.long && Wn.mode === 'days' ? '' : e.label + ' ' + hm(e.at) }));
  return { ticks: o.em === null || o.em === undefined ? ticks : spaced(ticks, o.em), evs };
}
