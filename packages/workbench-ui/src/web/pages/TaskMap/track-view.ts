/**
 * 轨道's rows for the template (TaskMap.dc.html `wlView` 2695-3078, its row part): which units are visible, their
 * order (taken once when the view opens or a switch changes, then frozen while you look: "顺序已变 · 重新排序"),
 * the packing of a group's lines into rows, each row's bars, links and marks, the 已归档 row and the bar card.
 * Pure over the track model; `frozen` is the page's memory of the order.
 */
import { attemptHow, attemptText, type StatesAt } from './model.js';
import { dur, hm, minuteOf, stamp } from '../../maps/time.js';
import {
  barAt, concurrency, resultOf, resultView, type Bar, type TrackBy, type TrackModel, type TrackTask, type TrackUnit, type TrackUnits, type TrackWindow, type WorkLines,
} from '../../maps/track.js';
import type { TaskMapTimeData } from '../../view-model/task-map.js';

export type Frozen = { key: string; units: string[]; groups: string[] } | null;
export type BarView = { id: string; x: number; w: number; cls: string; tip: string; unit: string };
export type Strip = { cls: string; x: number; w: number };
export type Mark = { cls: string; x: number; tip: string };
export type LaneRow = {
  key: string; kind: 'grp' | 'line' | 'fold' | 'arch'; h: number; top: number; cls: string; name: string; title: string; sub: string;
  closed: boolean; ex: boolean | null; chev: string; conc: Strip[]; links: Strip[]; bars: BarView[]; marks: Mark[];
  /** A single line's row can pin it (not in 任务, not a packed row). */
  pin: TrackUnit | null; pinned: boolean; group: string;
};
export type BarCard = {
  sq: string; name: string; word: string; tx: string; why: string;
  rows: Array<{ k: string; v: string }>; hint: string;
};
export type TrackRows = { rows: LaneRow[]; height: number; stale: boolean; card: BarCard | null; focus: boolean; attnCount: number; selUnit: TrackUnit | null };

export type TrackRowInput = {
  M: TrackModel; WL: WorkLines; U: TrackUnits; Wn: TrackWindow; S: StatesAt; std: ReadonlyMap<string, TrackTask>;
  time: TaskMapTimeData | null | undefined; by: TrackBy; full: boolean; tCur: number;
  st: { wlArch: boolean; wlAttn: boolean; wlClosed: Readonly<Record<string, boolean>>; wlSel: string | null; wHover: string | null;
    sel: string | null; relHover: string | null; wlSort: number };
  win: string; day: string | null; cell: string | null;
};

const r1 = (v: number) => Math.round(v * 100) / 100;

export function trackRows(I: TrackRowInput, frozen: { current: Frozen }): TrackRows {
  const { M, WL, U, Wn, S, std, by, tCur, st, day, cell } = I;
  const X = Wn.X; const now = M.now; const replay = tCur < now;
  const uById = new Map(U.units.map((u) => [u.id, u] as const));
  const pins = by === 'task' ? [] : WL.list.filter((L) => L.pinned).map((L) => L.id);
  const inWinU = (u: TrackUnit) => u.bars.some((b) => Wn.inWin(b.s0, Math.max(b.e0, b.s0 + 0.5))) || (u.waitTo !== null && Wn.inWin(u.last ?? 0, u.waitTo));
  const actAt = (u: TrackUnit) => u.bars.some((b) => barAt(b, tCur)) || (!!u.task && !!S.map.get(u.task)?.act && u.bars.some((b) => b.s0 <= tCur));
  const attn = st.wlAttn;
  const visible = U.units.filter((u) => (st.wlArch || !u.archived || (!!day && inWinU(u))) && (!attn || u.attn < 9));
  const ordOf = new Map([...std.keys()].map((id, i) => [id, i] as const));
  const rank = (u: TrackUnit): [number, number, number] => (by === 'task'
    ? [0, u.task && ordOf.has(u.task) ? ordOf.get(u.task)! : 1000, u.first ?? 0] : [pins.includes(u.id) ? 0 : 1, u.attn, -(u.last ?? 0)]);
  const cmp = (a: TrackUnit, b: TrackUnit) => { const p = rank(a); const q = rank(b); for (let i = 0; i < 3; i += 1) if (p[i] !== q[i]) return p[i]! - q[i]!; return 0; };
  const freshU = visible.slice().sort(cmp).map((u) => u.id);
  const gs = U.groups.filter((g) => visible.some((u) => u.group === g.key));
  const best = (key: string) => visible.filter((u) => u.group === key).sort(cmp)[0]!;
  const freshG = gs.slice().sort((a, b) => (by === 'task' ? a.base - b.base : cmp(best(a.key), best(b.key)) || a.base - b.base)).map((g) => g.key);
  const fzKey = [I.full ? 'lanes' : 'dag', by, I.win, day ?? '', cell ?? '', st.wlArch ? 1 : 0, attn ? 1 : 0, pins.join(','), st.wlSort].join('|');
  if (!frozen.current || frozen.current.key !== fzKey) frozen.current = { key: fzKey, units: freshU, groups: freshG };
  const arrange = (fresh: string[], kept: string[]) => { const known = kept.filter((id) => fresh.includes(id)); return known.concat(fresh.filter((id) => !known.includes(id))); };
  const uOrder = arrange(freshU, frozen.current.units); const gOrder = arrange(freshG, frozen.current.groups);
  const stale = uOrder.join() !== freshU.join() || gOrder.join() !== freshG.join();
  const hovRun = st.wHover?.startsWith('b:') ? st.wHover.slice(2) : null;
  const hovUnit = hovRun ? U.unitOfRun.get(hovRun) ?? null : null;
  const selUnit = st.wlSel && uById.has(st.wlSel) ? st.wlSel : null;
  const lit = (u: TrackUnit) => u.id === hovUnit || u.id === selUnit || (!!st.sel && u.task === st.sel) || (!!st.relHover && u.task === st.relHover) || (replay && actAt(u));
  const focus = replay || !!hovUnit || !!selUnit || (!!st.sel && U.units.some((u) => u.task === st.sel));
  const tracks = new Map<string, { bars: BarView[]; links: Strip[]; marks: Mark[]; n: number; lit: boolean }>();
  const track = (u: TrackUnit) => {
    const known = tracks.get(u.id);
    if (known) return known;
    const mine = u.bars.filter((b) => Wn.inWin(b.s0, Math.max(b.e0, b.s0 + 0.5)));
    const ends: number[] = []; const rowOf = new Map<string, number>();
    for (const r of mine) {
      const want = r.prev !== null && rowOf.has(r.prev) ? rowOf.get(r.prev)! : null;
      let row = want !== null && ends[want]! <= r.s0 + 0.01 ? want : ends.findIndex((e) => e <= r.s0 + 0.01);
      if (row < 0) row = ends.length < 3 ? ends.length : 2;
      rowOf.set(r.id, row); ends[row] = Math.max(ends[row] ?? 0, r.e0);
    }
    const L = lit(u); const on = L ? ' on' : '';
    const bars = mine.map((b): BarView => {
      const R = resultOf(M, b);
      const x = X(Wn.mode === 'span' ? Math.max(b.s0, Wn.w0) : b.s0); const x2 = X(Wn.mode === 'span' ? Math.min(b.e0, Wn.w1) : b.e0);
      return { id: b.id, unit: u.id, x: r1(x), w: r1(Math.max(0, x2 - x)),
        cls: 'tl-b k-' + b.kind + ' ' + R[1] + ' w' + rowOf.get(b.id) + (b.live ? ' is-live' : '') + on + (u.id === selUnit ? ' is-sel' : ''),
        tip: (u.archived ? '已归档 · ' : '') + barName(b, std) + '，' + R[0] + '，' + hm(b.s0) + '–' + (b.live ? '现在' : hm(b.e0)) };
    });
    const links: Strip[] = []; const marks: Mark[] = [];
    for (const b of mine) {
      const p = b.prev ? M.byId.get(b.prev) : undefined;
      if (p && rowOf.has(p.id)) { const a = X(p.e0); const c = X(b.s0); if (c - a > 0.05) links.push({ cls: 'tl-link w' + rowOf.get(b.id) + on, x: r1(a), w: r1(c - a) }); }
      if (!Wn.inWin(b.e0 - 0.1, b.e0)) continue;
      if (['interrupted', 'paused', 'unknown', 'cancelled'].includes(b.res) && !b.live) marks.push({ cls: 'tl-mark w' + rowOf.get(b.id) + ' ' + resultView(b.res)[1] + on, x: r1(X(b.e0)), tip: resultOf(M, b)[0] });
    }
    for (const b of mine) {
      if (!Wn.inWin(b.e0 - 0.1, b.e0)) continue;
      for (const p of b.pauses) {
        const a0 = minuteOf(p.from); const z0 = p.to ? minuteOf(p.to) : now;
        if (!Wn.inWin(a0, z0)) continue;
        const a = X(a0); const c = X(z0);
        if (c - a > 0.05) links.push({ cls: 'tl-link wait w' + rowOf.get(b.id) + on, x: r1(a), w: r1(c - a) });
      }
    }
    /* the Task's last bar in a window that still contains now: an incomplete check, a decision at its end */
    const tb = mine.filter((b) => b.task === u.task);
    const lb = Wn.inWin(now, now + 0.1) ? tb[tb.length - 1] : undefined;
    if (u.task && lb && u.st !== 'satisfied') {
      const why = std.get(u.task)?.why ?? '';
      const row = rowOf.get(lb.id)!;
      const wait = () => { const a = X(lb.e0); const c = X(now); if (c - a > 0.05) links.push({ cls: 'tl-link wait w' + row + on, x: r1(a), w: r1(c - a) }); };
      if (lb.kind === 'check' && lb.res === 'incomplete' && !lb.live) {
        marks.push({ cls: 'tl-mark w' + row + ' s-blocked' + on, x: r1(X(lb.e0)), tip: '检查不完整，等重新检查' + (why ? '：' + why : '') });
        wait();
      }
      if (u.st === 'decide') {
        marks.push({ cls: 'tl-mark w' + row + ' s-decide' + on, x: r1(X(lb.e0)), tip: why ? why + '，需要你决定' : '需要你决定' });
        wait();
      }
    }
    const t = { bars, links, marks, n: Math.max(1, Math.min(3, ends.length)), lit: L };
    tracks.set(u.id, t);
    return t;
  };
  const rows: LaneRow[] = []; let y = 0;
  /* the bars drawn: a card opens only at one of them */
  const drawn = new Set<string>();
  let curG = '';
  const blank = { closed: false, ex: null, chev: '', sub: '', title: '', conc: [], links: [], bars: [], marks: [], pin: null, pinned: false };
  const push = (r: Omit<LaneRow, 'top' | 'group'>) => { rows.push({ ...r, top: y, group: curG }); y += r.h; return rows[rows.length - 1]!; };
  const rowH = (n: number) => (n >= 3 ? 60 : n === 2 ? 44 : 28);
  const rowName = (units: TrackUnit[]) => {
    const at = (u: TrackUnit) => uOrder.indexOf(u.id);
    const byRank = units.slice().sort((p, q) => at(p) - at(q));
    const p = byRank.find(actAt) ?? byRank.find((u) => (u.first ?? Infinity) <= tCur && tCur <= (u.end ?? -Infinity)) ?? byRank[0]!;
    const others = units.filter((u) => u !== p);
    if (others.length === 1) {
      const other = others[0]!;
      const suffix = (other.end ?? 0) <= tCur ? '（已结束）' : '（在后）';
      return p.short + ' + ' + other.short + suffix;
    }
    const ended = others.filter((u) => (u.end ?? 0) <= tCur).length; const later = others.length - ended;
    const parts = [ended ? ended + ' 条已结束' : '', later ? later + ' 条在后' : ''].filter(Boolean);
    return p.short + (parts.length ? ' + ' + parts.join('、') : '');
  };
  const lineRow = (units: TrackUnit[], inPacked: boolean, quietSub = '') => {
    const packed = units.length > 1;
    const T = units.map(track); const n = T.reduce((a, t) => Math.max(a, t.n), 1);
    const u0 = units[0]!;
    const pinned = u0.line?.pinned === true;
    const r = push({ ...blank, key: 'L:' + units.map((u) => u.id).join(','), kind: 'line', h: rowH(n),
      cls: 'lane r' + n + ' wl-row' + (units.some(actAt) ? ' is-act' : '') + (T.some((t) => t.lit) ? ' is-lit' : '') + (units.some((u) => u.id === selUnit) ? ' is-sel' : '')
        + (units.every((u) => u.archived) ? ' is-arch' : '') + (packed ? ' is-packed' : ''),
      name: inPacked ? (packed ? rowName(units) : u0.short) : u0.name,
      title: units.map((u) => (u.line && u.line.tasksText ? u.name + '：' + u.line.tasksText : u.name + (u.line && (u.line.sessions ?? 0) > 1 ? '（工作记录 ' + u.line.sessions + ' 段）' : ''))).join('；'),
      pin: !packed && by !== 'task' && u0.line ? u0 : null, pinned, sub: quietSub, bars: [], links: [], marks: [] });
    units.forEach((u, i) => {
      const t = T[i]!;
      if (packed && t.bars.length) r.marks.push({ cls: 'wl-start', x: t.bars.reduce((a, b) => Math.min(a, b.x), 100), tip: '工作线：' + u.name });
      r.bars.push(...t.bars); r.links.push(...t.links); r.marks.push(...t.marks);
      for (const b of t.bars) drawn.add(b.id);
    });
  };
  for (const gk of gOrder) {
    curG = gk;
    const g = U.groups.find((x) => x.key === gk);
    const gu = uOrder.map((id) => uById.get(id)).filter((u): u is TrackUnit => !!u && u.group === gk);
    if (!g || !gu.length) continue;
    const act = gu.filter(inWinU); const quiet = gu.filter((u) => !inWinU(u));
    const single = by === 'role' && !g.packed && U.units.filter((u) => u.group === gk).length === 1;
    const closed = !single && !!st.wlClosed[gk];
    const prow: TrackUnit[][] = [];
    if (g.packed) {
      for (const u of act.slice().sort((a, b) => (a.first ?? 0) - (b.first ?? 0))) {
        let i = -1;
        prow.forEach((pr, k) => { const end = pr[pr.length - 1]!.end ?? 0; if (end <= (u.first ?? 0) && (i < 0 || end > (prow[i]![prow[i]!.length - 1]!.end ?? 0))) i = k; });
        if (i < 0) { prow.push([]); i = prow.length - 1; }
        prow[i]!.push(u);
      }
      const at = (u: TrackUnit) => uOrder.indexOf(u.id);
      prow.sort((p, q) => Math.min(...p.map(at)) - Math.min(...q.map(at)));
    }
    const C = concurrency(act, Wn);
    const none = !act.length;
    const sub = none ? '这段时间没有活动（' + quiet.length + ' ' + g.unit[0] + '）'
      : g.packed && prow.length ? '本段 ' + act.length + ' ' + g.unit[0] + '，最多同时 ' + prow.length + ' ' + g.unit[1] + '，在做的最多 ' + C.k + ' ' + g.unit[1]
        : '本段 ' + act.length + ' ' + g.unit[0] + '，最多同时在做 ' + C.k + ' ' + g.unit[1];
    const subShort = none ? '这段时间没有活动' : '本段 ' + act.length + ' ' + g.unit[1] + '，最多同时在做 ' + C.k + ' ' + g.unit[1];
    if (!single) {
      push({ ...blank, key: 'G:' + gk, kind: 'grp', h: closed ? 40 : 26, cls: 'lane wl-grp' + (closed ? ' is-closed' : ''), name: g.name,
        sub: closed ? subShort : sub, title: none ? quiet.map((u) => u.name).join('、') : sub, closed, ex: !closed,
        chev: closed ? 'm6 4 4 4-4 4' : 'm4 6 4 4 4-4', conc: closed ? C.segs : [] });
      if (closed) continue;
    }
    if (g.packed) prow.forEach((pr) => lineRow(pr, true));
    else if (single && none) lineRow(gu, false, cell ? '这一小时没有活动' : '这段时间没有活动');
    else act.forEach((u) => lineRow([u], false));
    if (quiet.length && !none) {
      const quietNames = quiet.map((u) => u.name).join('、');
      push({ ...blank, key: 'F:' + gk, kind: 'fold', h: 26, cls: 'lane wl-fold',
        name: '另 ' + quiet.length + ' ' + g.unit[0] + '这段时间没有活动' + (quiet.length <= 2 && quietNames ? '（' + quietNames + '）' : ''),
        title: quietNames });
    }
  }
  if (attn && !visible.length) push({ ...blank, key: 'F:attn', kind: 'fold', h: 26, cls: 'lane wl-fold', name: by === 'task' ? '没有需要关注的任务' : '没有需要关注的工作线', title: '需要你决定、失败、受阻或待核对的都没有' });
  const archCount = I.time?.archivedCount ?? null;
  const archKnown = !!archCount && archCount.known && archCount.text !== '0';
  const archTasks = by === 'task' && WL.list.some((L) => L.archived);
  const nArch = archKnown && !archTasks ? Number(archCount.text) : U.units.filter((u) => u.archived).length;
  const archText = archKnown && !archTasks && !archCount.complete ? archCount.text : String(nArch);
  const archUnit = archTasks ? ' 个任务' : ' 条';
  const archAct = st.wlArch ? [] : U.units.filter((u) => u.archived && actAt(u) && !(day && inWinU(u)));
  const archIn = st.wlArch || !day ? 0 : U.units.filter((u) => u.archived && inWinU(u)).length;
  curG = '';
  if ((nArch || archKnown) && !attn) {
    push({ ...blank, key: 'A', kind: 'arch', h: 28, cls: 'lane wl-archrow' + (archAct.length ? ' is-lit' : ''), ex: st.wlArch,
      name: st.wlArch ? '收起已归档的 ' + archText + archUnit : '已归档 ' + archText + archUnit
        + (archCount && !archCount.complete && !archTasks ? '（未读全）' : '')
        + (archAct.length ? ' · 竖条处有 ' + archAct.length + ' ' + (by === 'task' ? '个在做：' : '条在做：') + archAct.map((u) => u.short).join('、') : '')
        + (archIn ? '；' + (cell ? '这一小时' : '这一天') + '做过事的 ' + archIn + (by === 'task' ? ' 个' : ' 条') + '照常画在上面' : ''),
      title: archAct.length ? '点一下显示已归档的' + (by === 'task' ? '任务' : '工作线') : '' });
  }
  let card: BarCard | null = null;
  const b = hovRun ? M.byId.get(hovRun) : undefined;
  if (b && drawn.has(b.id)) {
    const R = resultOf(M, b); const L = WL.byId.get(WL.lineOfRun.get(b.id) ?? '');
    const rowsC: Array<{ k: string; v: string }> = [{ k: '工作线', v: L ? L.name + (L.archived ? '（已归档）' : '') : '' }];
    const segI = L && (L.sessions ?? 0) > 1 ? L.chainSessions.indexOf(b.sref) : -1;
    if (L && segI >= 0) rowsC.push({ k: '记录', v: '工作记录第 ' + (L.sessions! - segI) + ' 段，共 ' + L.sessions + ' 段' });
    if (b.kind === 'check') { if (b.round !== null) rowsC.push({ k: '尝试', v: '第 ' + b.round + ' 轮正式检查' }); }
    else if (b.kind === 'run') {
      const tried = [attemptText(b.attempt?.ordinal), attemptHow(b.attempt, std.get(b.task ?? '')?.reworkCap, 'card')].filter(Boolean).join(' · ');
      if (tried) rowsC.push({ k: '尝试', v: tried });
    } else rowsC.push({ k: '类型', v: b.kind === 'query' ? '只读副本回答，不写回工作记录' : '工作记录里的一轮' });
    rowsC.push({ k: '时间', v: stamp(b.s0) + (b.live ? ' 起，已 ' + dur(b.s0, now) : '–' + hm(b.e0) + ' · ' + dur(b.s0, b.e0)) });
    if (b.checksBegun !== null) rowsC.push({ k: '检查', v: '已启动 ' + b.checksBegun + ' 项' });
    if (b.pauses.length) rowsC.push({ k: '暂停', v: b.pauses.some((p) => !p.to) ? '进行中' : String(b.pauses.length) + ' 次' });
    const act = [b.n.st ? '步骤 ' + b.n.st : '', b.n.ed ? '编辑 ' + b.n.ed : '', b.n.ck ? '检查 ' + b.n.ck + ' 项' : ''].filter(Boolean).join(' · ');
    if (act || b.kind === 'run') rowsC.push({ k: '活动', v: act || '暂无步骤记录' });
    card = { sq: 'sq z10 ' + R[1], name: barName(b, std), word: R[0], tx: R[2],
      why: b.why ? '：' + b.why : '', rows: rowsC,
      hint: selUnit === U.unitOfRun.get(b.id) ? '再点一次取消选中' : by === 'task' ? '点一下选中这个任务，看详情' : '点一下选中这条工作线和它的任务' };
  }
  return { rows, height: y, stale, card, focus, attnCount: U.units.filter((u) => !u.archived && u.attn < 9).length, selUnit: selUnit ? uById.get(selUnit)! : null };
}

/** A bar's name: its Task, else what kind of round it was; a Task-less run is the Goal's acceptance. */
export function barName(b: Bar, std: ReadonlyMap<string, TrackTask>): string {
  return b.task && b.task !== 'GOAL' && std.has(b.task) ? std.get(b.task)!.name : b.kind === 'talk' ? '对话回合' : b.kind === 'query' ? '咨询（只读副本）' : '目标验收';
}
