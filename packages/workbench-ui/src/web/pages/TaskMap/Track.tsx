import { Fragment, useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type SyntheticEvent } from 'react';
import { Button } from '../../components/Button/index.js';
import { hourCalendar, trackTicks, yearCalendar, type Acts, type CalCard, type CalGrid, type CalTasks } from '../../maps/calendar.js';
import { hm, stamp } from '../../maps/time.js';
import type { TrackBy, TrackModel, TrackUnits, TrackWin, TrackWindow, WorkLines } from '../../maps/track.js';
import type { TaskMapTimeData } from '../../view-model/task-map.js';
import type { StatesAt, TmTree } from './model.js';
import { Tip } from '../../components/Tip/index.js';
import { TmCard } from './TmCard.js';
import { trackRows, type Frozen, type LaneRow } from './track-view.js';

export type TrackState = {
  wlBy: TrackBy; wlWin: TrackWin; wlCell: string | null; wlDay: string | null; wlClosed: Readonly<Record<string, boolean>>; wlArch: boolean;
  wlAttn: boolean; wlSort: number; wlSel: string | null; wHover: string | null; sel: string | null; relHover: string | null;
  backfillBusy: boolean; backfillError: string | null; pinError: string | null;
};
export type TrackProps = {
  full: boolean; tree: TmTree; time: TaskMapTimeData | null | undefined; M: TrackModel; WL: WorkLines; U: TrackUnits; S: StatesAt; acts: Acts;
  /** The window, the calendar's window (a picked hour narrows only the lanes), and whether 全部 is the year view. */
  Wn: TrackWindow; Cal: TrackWindow; long: boolean; day: string | null; cell: string | null;
  tCur: number; unsched: number; calTasks: CalTasks; st: TrackState; frozen: { current: Frozen };
  canBackfill: boolean;
  /** The dock under the DAG folds to one line (polish 121-178 package 3); the full track does not fold. */
  fold?: { off: boolean; toggle(): void } | undefined;
  on: {
    by(by: TrackBy): void; win(win: TrackWin): void; toggleAttn(): void; clearCell(): void; crumb(level: 'all' | 'day'): void; resort(): void; backNow(): void;
    cell(key: string | null): void; day(key: string | null): void; hover(key: string, event?: SyntheticEvent<HTMLElement>): void; unhover(): void;
    toggleGroup(key: string): void; toggleArch(): void; pin(row: LaneRow): void; selPin(): void; selClear(): void;
    pickBar(unit: string, bar: string): void; setT(minute: number): void; backfill(): void;
  };
};

/** The axis's width in whole ems of its labels' font size (rounded down: a pixel's drag draws nothing again), live, and
 * the ref that watches it (lead ruling 12-01: a narrow axis keeps every few labels); null before a layout, every label
 * then. */
function useAxisEm(): [number | null, (box: HTMLDivElement | null) => (() => void) | undefined] {
  const [em, setEm] = useState<number | null>(null);
  const watch = useCallback((box: HTMLDivElement | null) => {
    if (box === null) return undefined;
    const sizes = new ResizeObserver(() => {
      const font = parseFloat(getComputedStyle(box).fontSize);
      setEm(box.clientWidth > 0 && font > 0 ? Math.floor(box.clientWidth / font) : null);
    });
    sizes.observe(box);
    return () => sizes.disconnect();
  }, []);
  return [em, watch];
}

const BYL: Record<TrackBy, string> = { role: '角色', module: '模块', task: '任务' };
const WINS: Array<[TrackWin, string]> = [['today', '今天'], ['week', '本周'], ['all', '全部']];

/** A calendar card at the hovered cell (`anchor`, the element the hover came from). */
function CalCardView({ card, anchor }: { card: CalCard; anchor: Element | null }) {
  return <TmCard anchor={anchor} sq={card.sq} name={card.name} word={card.word} tx="tx-plain" dlCls="hc-dl k3" tasks={card.tasks} more={card.more}
    mem={card.mem} hint={card.hint} hintAlways={false} />;
}

function HourGrid({ grid, card, anchor, on }: { grid: CalGrid; card: CalCard | null; anchor: Element | null; on: TrackProps['on'] }) {
  return (
    <div className={grid.cls} aria-label="活动日历：每格一小时，越深活动越多">
      <span className="cal-d" aria-hidden="true"></span>
      {grid.head.map((h, i) => <span key={i} className="cal-h" aria-hidden="true">{h}</span>)}
      {grid.rows.map((row) => (
        <Fragment key={row.label}>
          <span className="cal-d">{row.label}</span>
          {row.cells.map((c) => (
            <button key={c.key} className={c.cls} type="button" aria-label={c.tip} onClick={c.pickable ? () => on.cell(c.on ? null : c.key) : undefined}
              onMouseEnter={(e) => on.hover('cell:' + c.key, e)} onMouseLeave={on.unhover} onFocus={(e) => on.hover('cell:' + c.key, e)} onBlur={on.unhover}></button>
          ))}
        </Fragment>
      ))}
      {card ? <CalCardView card={card} anchor={anchor} /> : null}
    </div>
  );
}

/** 轨道 (TaskMap.dc.html:348-568): the dock under the DAG, or the whole canvas with the activity calendar. */
export function Track(p: TrackProps) {
  const { full, M, Wn, S, st, long, day, cell, tCur } = p;
  const [em, watchAxis] = useAxisEm();
  /* the bar or cell a card opens at: the element the hover (mouse or focus) came from */
  const hovered = useRef<Element | null>(null);
  const on: TrackProps['on'] = { ...p.on, hover: (key, event) => { hovered.current = event?.currentTarget ?? null; p.on.hover(key, event); } };
  const now = M.now; const replay = tCur < now;
  const at = replay ? '竖条在 ' + stamp(tCur) : '竖条在现在 ' + hm(now);
  if (p.fold?.off) {
    return (
      <div className="wl-block is-dock is-folded">
        <div className="tl-tools wl-tools">
          <Button kind="icon" size="xs" icon="chevUp" aria-label="展开轨道" title="展开轨道" aria-expanded={false} onClick={p.fold.toggle} />
          <span className="wl-at">{['轨道', '按' + BYL[st.wlBy], WINS.find(([k]) => k === st.wlWin)![1], at].join(' · ')}</span>
          {replay ? <button className="btn btn-sm btn-line" type="button" onClick={on.backNow}>回到现在</button> : null}
        </div>
      </div>
    );
  }
  const R = trackRows({ M, WL: p.WL, U: p.U, Wn, S, std: p.tree.std, time: p.time, by: st.wlBy, full, tCur, win: st.wlWin, day, cell,
    st: { wlArch: st.wlArch, wlAttn: st.wlAttn, wlClosed: st.wlClosed, wlSel: st.wlSel, wHover: st.wHover, sel: st.sel, relHover: st.relHover, wlSort: st.wlSort } }, p.frozen);
  const hover = st.wHover;
  const hourCal = long ? null : hourCalendar(p.acts, p.Cal, now, { win: st.wlWin, cell, hover, tasks: p.calTasks, WL: p.WL, unsched: p.unsched });
  const yr = long ? yearCalendar(p.acts, p.time, now, { day, cell, hover, tasks: p.calTasks, WL: p.WL, unsched: p.unsched }) : null;
  const { ticks, evs } = trackTicks(M, Wn, { long, full, cell, em });
  const r1 = (v: number) => Math.round(v * 100) / 100;
  const cx = Wn.X(tCur);
  const show = tCur >= Wn.w0 - 0.01 && tCur <= Wn.w1 + 0.01 && (Wn.mode !== 'days' || Wn.inWin(tCur, tCur + 0.1));
  const nowX = Wn.X(now);
  const nowTag = replay && Math.abs(nowX - cx) > 9 && nowX > 0 && nowX <= 100;
  const under = (k: { x: number; cls: string }) => show && (/day/.test(k.cls) ? cx >= k.x && cx - k.x < 7 : Math.abs(k.x - cx) < 3.2);
  const winOn = (w: TrackWin) => (long ? day === null : !cell) && st.wlWin === w;
  const sel = R.selUnit;
  const selSub = !sel ? '' : st.pinError ? st.pinError
    : [sel.line && sel.line.sessions !== null ? '工作记录 ' + sel.line.sessions + ' 段' : '', sel.first !== null ? stamp(sel.first) + ' 起' : ''].filter(Boolean).join(' · ');
  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 60 : 5; let v: number | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') v = tCur - step; else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') v = tCur + step;
    else if (e.key === 'PageUp') v = tCur - 60; else if (e.key === 'PageDown') v = tCur + 60; else if (e.key === 'Home') v = Wn.lo; else if (e.key === 'End') v = Wn.hi;
    if (v === null) return;
    e.preventDefault();
    on.setT(v);
  };
  const fromEvent = (e: PointerEvent<HTMLElement>): number | null => {
    const el = e.currentTarget; const box = el.closest('.tl-over') ?? el; const b = box.getBoundingClientRect();
    return b.width ? Wn.inv(Math.max(0, Math.min(100, (e.clientX - b.left) / b.width * 100))) : null;
  };
  const drag = {
    onPointerDown: (e: PointerEvent<HTMLElement>) => { try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ } dragging.on = true; const v = fromEvent(e); if (v !== null) on.setT(v); },
    onPointerMove: (e: PointerEvent<HTMLElement>) => { if (!dragging.on) return; const v = fromEvent(e); if (v !== null) on.setT(v); },
    onPointerUp: (e: PointerEvent<HTMLElement>) => { dragging.on = false; try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* released */ } },
    onPointerCancel: (e: PointerEvent<HTMLElement>) => { dragging.on = false; try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* released */ } },
  };
  const card = R.card;
  return (
    <div className={'wl-block ' + (full ? 'is-full' : 'is-dock')}>
      <div className="tl-tools wl-tools">
        {full ? <span className="t3">步骤含工具调用和对话轮次，编辑只计成功操作，统计包含已归档工作线。</span> : null}
        {p.fold ? <Button kind="icon" size="xs" icon="chevDown" aria-label="收起轨道" title="收起轨道" aria-expanded onClick={p.fold.toggle} /> : null}
        <div className="seg" role="group" aria-label="工作线按什么分组">
          {(['role', 'module', 'task'] as const).map((k) => (
            <button key={k} className={'seg-btn' + (st.wlBy === k ? ' is-on' : '')} type="button" aria-pressed={st.wlBy === k} onClick={() => on.by(k)}>{BYL[k]}</button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="时间范围">
          {WINS.map(([k, label]) => (
            <button key={k} className={'seg-btn' + (winOn(k) ? ' is-on' : '')} type="button" aria-pressed={winOn(k)} onClick={() => on.win(k)}>{label}</button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="筛选">
          <button className={'seg-btn' + (st.wlAttn ? ' is-on' : '')} type="button" aria-pressed={st.wlAttn} onClick={on.toggleAttn}
            title={(st.wlAttn ? '再点一次显示全部' : '只留下需要你决定、失败、受阻或待核对的') + '（现在 ' + R.attnCount + (st.wlBy === 'task' ? ' 个' : ' 条') + '）'}>只看需要关注的</button>
        </div>
        {hourCal && cell ? (
          <span className="tl-cell">只看 {hourCal.cellLabel}
            <Button kind="icon" size="xs" icon="close" onClick={on.clearCell} aria-label="不再只看这一小时" title="回到整段时间" />
          </span>
        ) : null}
        {yr && yr.crumbs.length ? (
          <nav className="crumbs wl-crumbs" aria-label="日历里看到哪一层">
            {yr.crumbs.map((c, i) => (
              <Fragment key={c.level}>
                {i > 0 ? <span className="sep" aria-hidden="true">›</span> : null}
                {c.here ? <span className="c is-on" aria-current="location">{c.label}</span>
                  : <button className="c" type="button" onClick={() => on.crumb(c.level === 'all' ? 'all' : 'day')}>{c.label}</button>}
              </Fragment>
            ))}
          </nav>
        ) : null}
        {R.stale ? <button className="btn-text wl-stale" type="button" onClick={on.resort} title="打开视图、换分组或时间范围、固定时排好的顺序，看的时候不动；点一下按现在的情况重新排">顺序已变 · 重新排序</button> : null}
        <span className="sp"></span>
        <span className="wl-at">{replay ? at + '，任务图显示那时的状态' : at}</span>
        {replay ? <button className="btn btn-sm btn-line" type="button" onClick={on.backNow}>回到现在</button> : null}
      </div>
      {full ? (
        <div className="tm-act">
          {yr ? (
            <div className="cal yr full" aria-label="活动日历：每列一周，每格一天，越深活动越多">
              <span className="cal-d" aria-hidden="true"></span>
              {['周一', '', '周三', '', '周五', '', '周日'].map((w, i) => <span key={i} className="cal-d" aria-hidden="true">{w}</span>)}
              {yr.weeks.map((wk, w) => (
                <Fragment key={w}>
                  <span className="yr-m" aria-hidden="true">{wk.label}</span>
                  {wk.days.map((d) => (d.on
                    ? <button key={d.key} className={d.cls} type="button" aria-label={d.tip} onClick={d.pickable ? () => on.day(d.picked ? null : d.key) : undefined}
                      onMouseEnter={(e) => on.hover('day:' + d.key, e)} onMouseLeave={on.unhover} onFocus={(e) => on.hover('day:' + d.key, e)} onBlur={on.unhover}></button>
                    : <span key={d.key} className={d.cls} aria-hidden="true"></span>))}
                </Fragment>
              ))}
              {yr.card ? <CalCardView card={yr.card} anchor={hovered.current} /> : null}
            </div>
          ) : null}
          {hourCal ? <HourGrid grid={hourCal.grid} card={hourCal.card} anchor={hovered.current} on={on} />
            : yr?.day ? <HourGrid grid={yr.day} card={yr.dayCard} anchor={hovered.current} on={on} /> : null}
          <div className="tm-act-side">
            <p className="tl-sum">{hourCal ? hourCal.sum : yr?.sum}</p>
            {p.canBackfill ? <button className="btn-text" type="button" disabled={st.backfillBusy} onClick={on.backfill}>补算这一段</button> : null}
            {st.backfillError ? <span className="tx-failed">{st.backfillError}</span> : null}
            <span className="cal-legend" aria-hidden="true">少<span className="cal-c cal-l0"></span><span className="cal-c cal-l1"></span><span className="cal-c cal-l2"></span><span className="cal-c cal-l3"></span><span className="cal-c cal-l4"></span>多</span>
          </div>
        </div>
      ) : null}
      {sel ? (
        <div className="wl-selbar">
          <span className="t3">已选</span><span className="wl-selname">{sel.name}</span><span className="t3">{selSub}</span>
          <span className="sp"></span>
          {st.wlBy !== 'task' && sel.line ? <button className="btn-text" type="button" onClick={on.selPin} aria-pressed={sel.line.pinned}>{sel.line.pinned ? '取消固定' : '固定'}</button> : null}
          <Button kind="icon" size="xs" icon="close" onClick={on.selClear} aria-label="取消选中这条工作线" title="取消选中" />
        </div>
      ) : null}
      <div className={'tl full wl now-row' + (R.focus ? ' focus' : '') + (replay ? ' is-replay' : '')}>
        <div className="wl-scroll">
          <div className="wl-axrow">
            <span className="wl-axname">{st.wlBy === 'task' ? '每行一个任务' : '工作线 · 按' + BYL[st.wlBy]}</span>
            <div className="wl-axis" {...drag} ref={watchAxis}>
              {ticks.map((k, i) => <span key={i} className={k.cls + (under(k) ? ' is-under' : '')} style={{ left: k.x + '%' }}>{k.label}</span>)}
              {nowTag ? <span className="wl-now-l" style={{ left: r1(nowX) + '%' }}>现在</span> : null}
              {show ? (
                <div className={'wl-cur' + (cx > 90 ? ' at-end' : cx < 8 ? ' at-start' : '')} style={{ left: r1(cx) + '%' }} role="slider" tabIndex={0}
                  aria-label="时间竖条：拖动或用方向键回放任务图" aria-disabled={false} aria-valuemin={Math.round(Wn.lo)} aria-valuemax={Math.round(Wn.hi)}
                  aria-valuenow={Math.round(tCur)} aria-valuetext={(replay ? '回放到 ' : '现在 ') + stamp(tCur)} onKeyDown={keyDown}>
                  <span className="wl-cur-l">{(replay ? '' : '现在 ') + stamp(tCur)}</span>
                </div>
              ) : null}
            </div>
          </div>
          <div className="wl-body">
            {R.rows.map((l) => <Lane key={l.key} l={l} on={on} />)}
            <div className="tl-over">
              {evs.map((ev, i) => <span key={i} className="wl-ev" style={{ left: ev.x + '%' }}><span className="wl-ev-l">{ev.label}</span></span>)}
              {nowTag ? <span className="wl-nowline" style={{ left: r1(nowX) + '%' }}></span> : null}
              {show ? (
                <>
                  <span className="wl-curline" style={{ left: r1(cx) + '%' }}></span>
                  <span className="wl-grab" style={{ left: r1(cx) + '%' }} aria-hidden="true" {...drag}></span>
                </>
              ) : null}
            </div>
          </div>
        </div>
        {card ? <TmCard anchor={hovered.current} sq={card.sq} name={card.name} word={card.word} tx={card.tx} why={card.why} rows={card.rows}
          dlCls="hc-dl k3" hint={card.hint} /> : null}
      </div>
      <p className="wl-note"></p>
    </div>
  );
}

const dragging = { on: false };

function Lane({ l, on }: { l: LaneRow; on: TrackProps['on'] }) {
  return (
    <div className={l.cls}>
      {l.kind === 'grp' ? (
        <button className="lane-name wl-gname" type="button" onClick={() => on.toggleGroup(l.key.slice(2))} aria-expanded={l.ex ?? undefined} title={l.title}>
          <svg className="ico xs" viewBox="0 0 16 16" aria-hidden="true"><path d={l.chev}></path></svg>
          <span className="wl-gtext"><span className="wl-gn">{l.name}</span>{l.closed ? <span className="wl-gs">{l.sub}</span> : null}</span>
        </button>
      ) : null}
      {l.kind === 'line' ? (
        <span className="lane-name wl-lname"><span className="wl-ln" title={l.title}>{l.name}</span>
          {l.pin ? (
            <Tip text={l.pinned ? '取消固定这条工作线' : '固定这条工作线（排在最前）'}>
              <button className={'btn btn-icon btn-xs wl-pin' + (l.pinned ? ' is-on' : '')} type="button" onClick={() => on.pin(l)} aria-pressed={l.pinned}
                aria-label={l.pinned ? '取消固定这条工作线' : '固定这条工作线（排在最前）'}>
                <svg className="ico xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.25h4l-.6 4.25 2.35 2.25H4.25L6.6 6.5Z"></path><path d="M8 8.75v5"></path></svg>
              </button>
            </Tip>
          ) : null}
        </span>
      ) : null}
      {l.kind === 'fold' ? <span className="lane-name wl-fname" title={l.title}>{l.name}</span> : null}
      {l.kind === 'arch' ? <button className="lane-name wl-arch" type="button" onClick={on.toggleArch} aria-expanded={l.ex ?? undefined} title={l.title}>{l.name}</button> : null}
      <div className="lane-track">
        {l.conc.map((c, i) => <span key={'c' + i} className={c.cls} style={{ left: c.x + '%', width: c.w + '%' }}></span>)}
        {l.links.map((k, i) => <span key={'k' + i} className={k.cls} style={{ left: k.x + '%', width: k.w + '%' }}></span>)}
        {l.bars.map((b) => (
          <button key={b.id} className={b.cls} type="button" style={{ left: b.x + '%', width: b.w + '%' }} aria-label={b.tip}
            onClick={() => on.pickBar(b.unit, b.id)} onMouseEnter={(e) => on.hover('b:' + b.id, e)} onMouseLeave={on.unhover}
            onFocus={(e) => on.hover('b:' + b.id, e)} onBlur={on.unhover}></button>
        ))}
        {l.marks.map((m, i) => <span key={'m' + i} className={m.cls} style={{ left: m.x + '%' }} title={m.tip}></span>)}
        {l.kind !== 'grp' && l.sub ? <span className="lane-sub">{l.sub}</span> : l.kind === 'grp' && !l.closed ? <span className="lane-sub">{l.sub}</span> : null}
      </div>
    </div>
  );
}
