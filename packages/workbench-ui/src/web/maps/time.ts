/**
 * The task map's time helpers (TaskMap.dc.html `tlFmt` … `tlDur`, `stamp`, `timeText`): absolute minutes in, the
 * browser's local calendar out. A civil day is an index (`dayOf`); its real bounds come from `dayStart`/`dayEnd`, so a
 * DST day is 23 or 25 hours, never an assumed 1440 minutes.
 */

let zone: string | null = null;

function fmt(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  if (zone === null) {
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { zone = 'UTC'; }
  }
  return new Intl.DateTimeFormat('zh-CN', { timeZone: zone, ...opts });
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** An ISO instant (or a minute already) as an absolute minute; NaN when unreadable. */
export function minuteOf(t: string | number): number {
  if (typeof t === 'number') return t;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? NaN : ms / 60000;
}

/** The civil day index of a minute in the browser's zone. */
export function dayOf(min: number): number {
  const d = new Date(Math.round(min) * 60000);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}

/** `YYYY-MM-DD` of a day index. */
export function dateOf(day: number): string {
  const d = new Date(day * 86400000);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

export function dayStart(day: number): number {
  const d = new Date(day * 86400000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime() / 60000;
}

export function dayEnd(day: number): number {
  return dayStart(day + 1);
}

/** The local hour boundaries of a real span: a DST day has 23 or 25 of them. */
export function hourSlots(a: number, b: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let t = a;
  for (let guard = 0; t < b && guard < 27; guard += 1) {
    const d = new Date(Math.round(t) * 60000);
    const n = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0).getTime() / 60000;
    const e = Math.min(b, n > t ? n : t + 60);
    out.push({ start: t, end: e });
    t = e;
  }
  return out;
}

const part = (parts: Intl.DateTimeFormatPart[], type: string): string => parts.find((x) => x.type === type)?.value ?? '';

/** `MM-DD` of a day index. */
export function dateLabel(day: number): string {
  const parts = fmt({ month: '2-digit', day: '2-digit' }).formatToParts(new Date(dayStart(day) * 60000));
  return part(parts, 'month') + '-' + part(parts, 'day');
}

/** 周一 … 周日. */
export function weekday(day: number): string {
  return fmt({ weekday: 'short' }).format(new Date(dayStart(day) * 60000));
}

/** `HH:MM`, 24 hours. */
export function hm(min: number): string {
  const parts = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Math.round(min) * 60000));
  return part(parts, 'hour') + ':' + part(parts, 'minute');
}

/** A duration in seconds, minutes or hours and minutes. */
export function dur(a: number, b: number): string {
  const s = Math.round((b - a) * 60);
  if (s < 60) return s + ' 秒';
  const m = Math.round(s / 60);
  return m < 60 ? m + ' 分' : Math.floor(m / 60) + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分' : '');
}

/** `MM-DD HH:MM`; '' for no minute. */
export function stamp(min: number | null | undefined): string {
  return min === null || min === undefined ? '' : dateLabel(dayOf(min)) + ' ' + hm(min);
}

/** An absolute minute in the browser's local time, `MM-DD HH:MM`. */
export function timeText(min: number): string {
  const d = new Date(Math.round(min) * 60000);
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
