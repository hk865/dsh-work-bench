import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import type { Density } from '../RunBlock/run-steps.js';
import { DEFAULT_SPLITS, isPaneLayout, type PaneLayout } from './panes.js';

/**
 * This browser's own preferences (lead ruling 15): the theme, the widths, whether the right panel is shown, the
 * conversation's 显示档, the 字号, the rail's state, which pages have their centre folded away, and the pane area's
 * layout, splits and folded panes (layout 121-176), the big pane's height over them (lead ruling 12-01), the dock's
 * height while a decision card is open, the two maps' side widths and the maps' lines over their detail and their
 * track (and whether those parts are folded), the reading column's width and the teaching lines dismissed (polish
 * 121-178).
 * They live in localStorage and every page reads the same value. Every read and write is wrapped: a browser that
 * refuses storage (private mode, a full quota) keeps the value for this tab only, and the page works the same.
 */
const KEYS = {
  theme: 'workbench.theme',
  panel: 'workbench.panel',
  rail: 'workbench.railWidth',
  panelWidth: 'workbench.panelWidth',
  density: 'workbench.density',
  fontSize: 'workbench.fontSize',
  railMode: 'workbench.railMode',
  centreWidth: 'workbench.centreWidth',
  centreOff: 'workbench.centreOff',
  paneLayout: 'workbench.paneLayout',
  paneSplits: 'workbench.paneSplits',
  paneFolds: 'workbench.paneFolds',
  bigSplit: 'workbench.bigSplit',
  dock: 'workbench.dockHeight',
  sideTasks: 'workbench.mapSide.tasks',
  sideArch: 'workbench.mapSide.arch',
  mapDetail: 'workbench.mapDetailSplit',
  dagTrack: 'workbench.dagTrackSplit',
  decideDetail: 'workbench.decideDetailSplit',
  mapDetailFold: 'workbench.mapDetailFolded',
  dagTrackFold: 'workbench.dagTrackFolded',
  decideDetailFold: 'workbench.decideDetailFolded',
  read: 'workbench.readWidth',
  hints: 'workbench.hintsSeen',
} as const;
type PrefKey = (typeof KEYS)[keyof typeof KEYS];

const tabOnly = new Map<PrefKey, string>();
const listeners = new Set<() => void>();

function readPref(key: PrefKey): string | null {
  try {
    const stored = window.localStorage.getItem(key);
    if (stored !== null) return stored;
  } catch {
    // storage refused: this tab's own copy below
  }
  return tabOnly.get(key) ?? null;
}

function writePref(key: PrefKey, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    tabOnly.delete(key);
  } catch {
    if (value === null) tabOnly.delete(key);
    else tabOnly.set(key, value);
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function usePref(key: PrefKey): [string | null, (value: string | null) => void] {
  const value = useSyncExternalStore(subscribe, () => readPref(key));
  return [value, useCallback((next: string | null) => writePref(key, next), [key])];
}

export type Theme = 'dark' | 'light';

/** The theme (dark unless light was chosen); the label is the theme button's, as on the boards (Main:5679). */
export function useTheme(): { theme: Theme; label: string; toggle(): void } {
  const [stored, write] = usePref(KEYS.theme);
  const theme: Theme = stored === 'light' ? 'light' : 'dark';
  return { theme, label: theme === 'light' ? '切换到深色' : '切换到浅色', toggle: () => write(theme === 'light' ? 'dark' : 'light') };
}

/** Whether the right panel is shown (it is unless it was hidden). */
export function usePanelShown(): [boolean, (shown: boolean) => void] {
  const [stored, write] = usePref(KEYS.panel);
  return [stored !== 'hidden', useCallback((shown: boolean) => write(shown ? null : 'hidden'), [write])];
}

const DENSITIES: readonly Density[] = ['简洁', '标准', '详细', '完全展开'];

/** The conversation's 显示档 (ruling 15; 标准 unless another was chosen), the same on every page that has the menu. */
export function useDensity(): [Density, (density: Density) => void] {
  const [stored, write] = usePref(KEYS.density);
  const density = DENSITIES.find((level) => level === stored) ?? '标准';
  return [density, useCallback((next: Density) => write(next === '标准' ? null : next), [write])];
}

/** The 字号 choices (layout 121-176): 13 is the designed size; a smaller one scales the whole page down with it. */
export const FONT_SIZES = [13, 12, 11, 10] as const;
export type FontSize = (typeof FONT_SIZES)[number];

const fontSizeOf = (stored: string | null): FontSize => FONT_SIZES.find((size) => String(size) === stored) ?? 13;

/** The 字号 (13 unless another was chosen), the same on every page. */
export function useFontSize(): [FontSize, (size: FontSize) => void] {
  const [stored, write] = usePref(KEYS.fontSize);
  return [fontSizeOf(stored), useCallback((next: FontSize) => write(next === 13 ? null : String(next)), [write])];
}

/** The interface scale, 字号 / 13 (1 at the default): see `scale.ts` for where it is applied. */
export function useUiScale(): number {
  return useFontSize()[0] / 13;
}

/** The same scale at this moment, for an event handler measuring the page. */
export function uiScale(): number {
  return fontSizeOf(readPref(KEYS.fontSize)) / 13;
}

/** The root font size for a 字号: the CSS is rem with 1rem = 16px at 13 (kit.css), so 16 × size / 13 px. */
export const rootFontSizeOf = (size: FontSize): string => String(16 * size / 13) + 'px';

/** The mounted users of the 字号 on `<html>`: Main and the big pane's page inside it both put it there. */
let rootUsers = 0;

/**
 * Puts the 字号 on `<html>` while a workbench page (a `.kit` root) is mounted, before it is painted; the page's rem
 * sizes follow at once, no reload. Leaving the last such page hands `<html>` back to the browser (the Host gate's plain
 * lines): closing the big pane inside Main leaves Main's 字号 where it was.
 */
export function useRootFontSize(): void {
  const [size] = useFontSize();
  useLayoutEffect(() => {
    const root = document.documentElement;
    rootUsers += 1;
    root.style.fontSize = rootFontSizeOf(size);
    return () => {
      rootUsers -= 1;
      if (rootUsers === 0) root.style.fontSize = '';
    };
  }, [size]);
}

export type RailMode = 'open' | 'strip' | 'hidden';
const RAIL_MODES: readonly RailMode[] = ['open', 'strip', 'hidden'];

/** The left rail's state (layout 121-176): the full rail unless the icon strip or hidden was chosen. */
export function useRailMode(): [RailMode, (mode: RailMode) => void] {
  const [stored, write] = usePref(KEYS.railMode);
  const mode = RAIL_MODES.find((each) => each === stored) ?? 'open';
  return [mode, useCallback((next: RailMode) => write(next === 'open' ? null : next), [write])];
}

const pagesOf = (stored: string | null) => (stored ?? '').split(',').filter((name) => name !== '');

/**
 * Whether this page's centre is folded into the left strip (layout 121-176). Each page keeps its own (one list of
 * page names): a link to another page opens that page's centre as it was left there.
 */
export function useCentreOff(page: string | undefined): [boolean, (off: boolean) => void] {
  const [stored, write] = usePref(KEYS.centreOff);
  const set = useCallback((off: boolean) => {
    if (page === undefined) return;
    const others = pagesOf(readPref(KEYS.centreOff)).filter((name) => name !== page);
    const next = off ? [...others, page] : others;
    write(next.length === 0 ? null : next.join(','));
  }, [page, write]);
  return [page !== undefined && pagesOf(stored).includes(page), set];
}

/** The teaching lines dismissed with 知道了 (`Help/hints.ts`, polish 121-178), by id; the ? table brings them back. */
export function useHintsSeen(): [readonly string[], (ids: readonly string[]) => void] {
  const [stored, write] = usePref(KEYS.hints);
  const seen = useMemo(() => pagesOf(stored), [stored]);
  return [seen, useCallback((ids: readonly string[]) => write(ids.length === 0 ? null : ids.join(',')), [write])];
}

const SIZES = {
  rail: KEYS.rail, centre: KEYS.centreWidth, panel: KEYS.panelWidth, dock: KEYS.dock, 'side.tasks': KEYS.sideTasks, 'side.arch': KEYS.sideArch,
  read: KEYS.read,
} as const;

/**
 * A divider's size in the 13px design's px (the page multiplies it by the scale), or null for the CSS size; a value
 * that is not a size counts as unset. The pages with a rail keep the centre's width (the panel takes the rest, layout
 * 121-176); Goals, without one, keeps the panel's. `dock`: the dock's height (`Dock`); `side.tasks`, `side.arch`: the
 * two maps' side widths, each its own (`MapSide`); `read`: the reading column's width (`ReadColumn`, polish 121-178
 * 第 5 包), kept in rem as the CSS draws it (1rem is 16 of the design's px at every 字号).
 */
export function useSize(name: keyof typeof SIZES): [number | null, (size: number | null) => void] {
  const [stored, write] = usePref(SIZES[name]);
  const unit = name === 'read' ? 16 : 1;
  const size = stored === null ? null : Number(stored) * unit;
  return [size !== null && Number.isFinite(size) && size > 0 ? size : null,
    useCallback((next: number | null) => write(next === null ? null : String(next / unit)), [write, unit])];
}

const SHARES = { big: KEYS.bigSplit, mapDetail: KEYS.mapDetail, dagTrack: KEYS.dagTrack, decideDetail: KEYS.decideDetail } as const;

/**
 * A line's share of its parent's height, as last dragged; null for the CSS one. `big`: the big pane's over the other
 * panes (lead ruling 12-01; null is two thirds); `mapDetail`, `decideDetail`: the node detail's under Main's and
 * 需要你决定's map, each page its own; `dagTrack`: the track's under the DAG (polish 121-178 package 3).
 */
export function useShare(name: keyof typeof SHARES): [number | null, (share: number | null) => void] {
  const [stored, write] = usePref(SHARES[name]);
  const share = stored === null ? null : Number(stored);
  return [share !== null && share > 0 && share < 1 ? share : null,
    useCallback((next: number | null) => write(next === null ? null : String(Math.round(next * 10000) / 10000)), [write])];
}

const FOLDS = { mapDetail: KEYS.mapDetailFold, dagTrack: KEYS.dagTrackFold, decideDetail: KEYS.decideDetailFold } as const;

/** Whether a map's lower part (the same three as `useShare`) is folded to its one line, as the person last left it by
 * hand: kept beside its share, across pages and reloads (W1, W2). */
export function useFolded(name: keyof typeof FOLDS): [boolean, (off: boolean) => void] {
  const [stored, write] = usePref(FOLDS[name]);
  return [stored === '1', useCallback((off: boolean) => write(off ? '1' : null), [write])];
}

/** The pane area's layout (layout 121-176): one pane unless another was chosen. */
export function usePaneLayout(): [PaneLayout, (layout: PaneLayout) => void] {
  const [stored, write] = usePref(KEYS.paneLayout);
  return [isPaneLayout(stored) ? stored : 'one', useCallback((next: PaneLayout) => write(next === 'one' ? null : next), [write])];
}

const foldsOf = (stored: string | null): number[] =>
  [...new Set((stored ?? '').split(',').filter((each) => /^[0-2]$/.test(each)).map(Number))].sort();

/**
 * The folded panes, by their cell in the chosen layout (layout 121-176), the same on every page. The setter takes the
 * list or a change to the list as it is stored now (two folds in one event both count).
 */
export function usePaneFolds(): [number[], (next: readonly number[] | ((was: number[]) => readonly number[])) => void] {
  const [stored, write] = usePref(KEYS.paneFolds);
  const folds = useMemo(() => foldsOf(stored), [stored]);
  return [folds, useCallback((next: readonly number[] | ((was: number[]) => readonly number[])) => {
    const list = foldsOf((typeof next === 'function' ? next(foldsOf(readPref(KEYS.paneFolds))) : next).join(','));
    write(list.length === 0 ? null : list.join(','));
  }, [write])];
}

type Splits = Partial<Record<PaneLayout, readonly number[]>>;

function splitsOf(stored: string | null): Splits {
  try {
    const parsed: unknown = JSON.parse(stored ?? '{}');
    if (parsed === null || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter(([layout, splits]) => isPaneLayout(layout) && Array.isArray(splits)
      && splits.length === DEFAULT_SPLITS[layout].length && splits.every((each) => typeof each === 'number' && each > 0 && each < 1)));
  } catch {
    return {};
  }
}

/** Each layout's splits (fractions of the area) as last dragged; a layout never dragged, or set back, has its default. */
export function usePaneSplits(): [(layout: PaneLayout) => readonly number[], (layout: PaneLayout, splits: readonly number[] | null) => void] {
  const [stored, write] = usePref(KEYS.paneSplits);
  const all = useMemo(() => splitsOf(stored), [stored]);
  return [
    useCallback((layout: PaneLayout) => all[layout] ?? DEFAULT_SPLITS[layout], [all]),
    useCallback((layout: PaneLayout, splits: readonly number[] | null) => {
      const next: Splits = { ...splitsOf(readPref(KEYS.paneSplits)) };
      if (splits === null) delete next[layout];
      else next[layout] = splits.map((each) => Math.round(each * 10000) / 10000);
      write(Object.keys(next).length === 0 ? null : JSON.stringify(next));
    }, [write]),
  ];
}
