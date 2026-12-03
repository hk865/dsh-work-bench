import type { CSSProperties } from 'react';
import type { IconName } from '../Icon/index.js';

/**
 * The pane area's rules (layout 121-176), pure: up to three panes, each with its own tabs, in one of six layouts chosen
 * at the top of the area. Cells are numbered left to right, top to bottom; a pane is the slot of its cell in the chosen
 * layout. The cells sit in a CSS grid with zero-width divider tracks (like the shell's); a split is a fraction of the
 * area. Lengths are the 13px design's px.
 */
export type PaneLayout = 'one' | 'cols2' | 'rows2' | 'l1r2' | 'cols3' | 't2b1';

export const PANE_LAYOUTS: ReadonlyArray<{ id: PaneLayout; name: string; icon: IconName }> = [
  { id: 'one', name: '一个', icon: 'layoutOne' },
  { id: 'cols2', name: '两个并排', icon: 'layoutCols2' },
  { id: 'rows2', name: '两个叠放', icon: 'layoutRows2' },
  { id: 'l1r2', name: '左一右二', icon: 'layoutL1R2' },
  { id: 'cols3', name: '三个并排', icon: 'layoutCols3' },
  { id: 't2b1', name: '上二下一', icon: 'layoutT2B1' },
];

export const isPaneLayout = (value: string | null): value is PaneLayout => PANE_LAYOUTS.some((each) => each.id === value);

const CELLS: Record<PaneLayout, number> = { one: 1, cols2: 2, rows2: 2, l1r2: 3, cols3: 3, t2b1: 3 };
export const cellsOf = (layout: PaneLayout): number => CELLS[layout];

/** Panes side by side in the widest row: the area is at least this many smallest panes wide. */
export const PANE_COLUMNS: Record<PaneLayout, number> = { one: 1, cols2: 2, rows2: 1, l1r2: 2, cols3: 3, t2b1: 2 };

/** The smallest pane (layout 121-176): a drag below it folds the pane into the right strip. */
export const PANE_MIN = 320;
/** The lowest stacked pane (lead ruling 12-01): a drag below this height folds it into the right strip the same way, in
 * every stacked layout and under the big pane. Widths keep 320; heights are scarcer, so they get half. */
export const PANE_MIN_H = 160;
/** The lowest the big pane goes over the other panes (lead ruling 12-01): its divider stops there. */
export const BIG_STACK_MIN = 320;
/** The right strip, as wide as the left one (2.75rem). */
export const PANE_STRIP_W = 44;
/** A pane's width before a drag when two or three stand side by side and the window has room (the one panel's 480). */
export const PANE_WIDE = 480;

/**
 * The big pane (layout 121-176 “任务图、架构图”): the task map's or the architecture's whole page as a pane beside the
 * conversation, at least 640 wide. Where it goes for the room there is, in the 13px design's px: `room` the window,
 * `rail` the rail as drawn, `centre` the conversation's smallest (360; 0 while it is folded away), `rest` the other
 * panes' smallest (0 with none shown). Side by side with the other panes while they all fit; then over them in one
 * column (并排改叠放); then the whole page. The conversation's own width never decides it: it is squeezed first.
 */
export const BIG_MIN = 640;
export type BigFit = 'side' | 'stack' | 'full';
export function bigFitOf(room: number, rail: number, centre: number, rest: number): BigFit {
  const left = room - rail - centre;
  if (left >= BIG_MIN + rest) return 'side';
  return left >= Math.max(BIG_MIN, rest) ? 'stack' : 'full';
}

/**
 * The layout on screen with some panes folded, and the panes (slots) that fill its cells in order: the chosen layout
 * less the folded cells. Two of three left: 左一右二 without its left pane and 上二下一 without a top one stack the two;
 * otherwise they stand side by side. None left: null, the area is the strip alone.
 */
export function shownPanesOf(layout: PaneLayout, folded: readonly number[]): { layout: PaneLayout | null; slots: number[] } {
  const all = Array.from({ length: CELLS[layout] }, (_, slot) => slot);
  const slots = all.filter((slot) => !folded.includes(slot));
  if (slots.length === all.length) return { layout, slots };
  if (slots.length === 0) return { layout: null, slots };
  if (slots.length === 1) return { layout: 'one', slots };
  const gone = all.find((slot) => !slots.includes(slot));
  const stacked = (layout === 'l1r2' && gone === 0) || (layout === 't2b1' && gone !== 2);
  return { layout: stacked ? 'rows2' : 'cols2', slots };
}

/** The pane area as drawn: the layout on screen (null with every pane folded) and its panes (slots) in cell order, the
 * panes without room (on the right strip, not folded), whether the right strip shows, the area's smallest width (its
 * columns of smallest panes and the strip), and with two or three columns side by side the range of its width before a
 * drag (from that smallest width up to 480 a column). */
export type PaneArea = {
  layout: PaneLayout | null; slots: number[]; roomless: number[]; strip: boolean; min: number; wide: { min: number; max: number } | null;
};

/**
 * The pane area for the room the window leaves it (layout 121-176): the chosen layout less its folds; while its columns
 * (and the strip) do not fit, a pane fewer, until they fit or one column is left. The pane left out is the one used
 * longest ago (`recent`: the panes by last use, the one new tabs open in first; one never used goes before one used, the
 * later cell among those), so the pane new tabs open in always stays. Those panes go to the right strip for this room
 * only, they are not folds: a wider window or a smaller 字号 brings them back, as it brings the big pane back beside the
 * conversation (lead ruling 12-02).
 */
export function paneAreaOf(chosen: PaneLayout, folds: readonly number[], room: number, recent: readonly number[] = []): PaneArea {
  const off = [...folds];
  const minOf = (shown: { layout: PaneLayout | null; slots: number[] }) => (shown.layout === null ? PANE_STRIP_W
    : PANE_COLUMNS[shown.layout] * PANE_MIN + (shown.slots.length < CELLS[chosen] ? PANE_STRIP_W : 0));
  const ageOf = (slot: number) => (recent.includes(slot) ? recent.indexOf(slot) : Infinity);
  let shown = shownPanesOf(chosen, off);
  while (shown.layout !== null && PANE_COLUMNS[shown.layout] > 1 && minOf(shown) > room) {
    off.push(shown.slots.reduce((a, b) => (ageOf(b) >= ageOf(a) ? b : a)));
    shown = shownPanesOf(chosen, off);
  }
  const min = minOf(shown);
  const strip = shown.slots.length < CELLS[chosen];
  const columns = shown.layout === null ? 0 : PANE_COLUMNS[shown.layout];
  const wide = columns > 1 ? { min, max: columns * PANE_WIDE + (strip ? PANE_STRIP_W : 0) } : null;
  return { ...shown, roomless: off.slice(folds.length), strip, min, wide };
}

/**
 * Where a tab sits until it is opened into or moved to a pane: with one pane, there; with two, the maps in the first and
 * the rest in the second; with three, 任务图, 架构图 and the rest in one each.
 */
export function homeSlotOf(key: string, cells: number): number {
  if (cells === 1 || key === 'task') return 0;
  if (key === 'arch') return cells === 3 ? 1 : 0;
  return cells - 1;
}

/** Each layout's splits before a drag: the first column's width, or the top part's height (三个并排: its two lines). */
export const DEFAULT_SPLITS: Record<PaneLayout, readonly number[]> = {
  one: [], cols2: [0.5], rows2: [0.5], l1r2: [0.5, 0.5], cols3: [1 / 3, 2 / 3], t2b1: [0.5, 0.5],
};

export type PaneHandleSpec = {
  split: number;
  /** v: a vertical line dragged sideways; h: a horizontal one dragged up and down. */
  dir: 'v' | 'h';
  area: string;
  /** The cells on its left (above) and on its right (below). */
  before: readonly number[];
  after: readonly number[];
};

const HANDLES: Record<PaneLayout, readonly PaneHandleSpec[]> = {
  one: [],
  cols2: [{ split: 0, dir: 'v', area: 'v', before: [0], after: [1] }],
  rows2: [{ split: 0, dir: 'h', area: 'h', before: [0], after: [1] }],
  l1r2: [{ split: 0, dir: 'v', area: 'v', before: [0], after: [1, 2] }, { split: 1, dir: 'h', area: 'h', before: [1], after: [2] }],
  cols3: [{ split: 0, dir: 'v', area: 'v', before: [0], after: [1] }, { split: 1, dir: 'v', area: 'w', before: [1], after: [2] }],
  t2b1: [{ split: 0, dir: 'v', area: 'v', before: [0], after: [1] }, { split: 1, dir: 'h', area: 'h', before: [0, 1], after: [2] }],
};
export const paneHandlesOf = (layout: PaneLayout): readonly PaneHandleSpec[] => HANDLES[layout];

/** A split's room: 三个并排's two lines keep their order; the others go from edge to edge. */
export function splitBoundsOf(layout: PaneLayout, splits: readonly number[], split: number): readonly [number, number] {
  if (layout !== 'cols3') return [0, 1];
  return split === 0 ? [0, splits[1] ?? 1] : [splits[0] ?? 0, 1];
}

const AREAS: Record<PaneLayout, string> = {
  one: '"a"', cols2: '"a v b"', rows2: '"a" "h" "b"', l1r2: '"a v b" "a v h" "a v c"', cols3: '"a v b w c"', t2b1: '"a v b" "h h h" "c c c"',
};
const fr = (value: number) => 'minmax(0, ' + String(Math.round(value * 10000) / 10000) + 'fr)';
const ONE = 'minmax(0, 1fr)';

/** The area's grid for a layout and its splits. */
export function paneGridOf(layout: PaneLayout, splits: readonly number[]): CSSProperties {
  const [a = 0.5, b = 0.5] = splits;
  const cols = layout === 'cols3' ? [fr(a), '0', fr(b - a), '0', fr(1 - b)].join(' ')
    : layout === 'one' || layout === 'rows2' ? ONE : [fr(a), '0', fr(1 - a)].join(' ');
  const y = layout === 'rows2' ? a : b;
  const rows = layout === 'rows2' || layout === 'l1r2' || layout === 't2b1' ? [fr(y), '0', fr(1 - y)].join(' ') : ONE;
  return { gridTemplateAreas: AREAS[layout], gridTemplateColumns: cols, gridTemplateRows: rows };
}

/** A cell's grid area and its edges: a 1px line on the side another pane is (left, top). */
export function paneCellOf(layout: PaneLayout, cell: number): { area: string; left: boolean; top: boolean } {
  const area = ['a', 'b', 'c'][cell] ?? 'a';
  const left = (layout !== 'one' && layout !== 'rows2' && cell === 1) || ((layout === 'cols3' || layout === 'l1r2') && cell === 2);
  const top = (layout === 'rows2' && cell === 1) || (layout === 'l1r2' && cell === 2) || (layout === 't2b1' && cell === 2);
  return { area, left, top };
}

/** The cell at the area's top right: its strip holds the area's own buttons (布局, 放大, 隐藏). */
export const PANE_TOP_RIGHT: Record<PaneLayout, number> = { one: 0, cols2: 1, rows2: 0, l1r2: 1, cols3: 2, t2b1: 1 };

/** A cell's share of the area's width (a page that lays its map out by width, Goals). */
export function paneShareOf(layout: PaneLayout, splits: readonly number[], cell: number): number {
  const [a = 0.5, b = 0.5] = splits;
  if (layout === 'cols3') return [a, b - a, 1 - b][cell] ?? 1;
  if (layout === 'cols2' || layout === 'l1r2') return cell === 0 ? a : 1 - a;
  if (layout === 't2b1') return cell === 2 ? 1 : cell === 0 ? a : 1 - a;
  return 1;
}
