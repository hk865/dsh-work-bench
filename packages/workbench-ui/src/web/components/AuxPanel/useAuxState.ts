import { useCallback, useState } from 'react';
import type { AuxCommandView } from '../../view-model/aux-panel.js';
import { cellsOf, homeSlotOf, shownPanesOf, usePaneFolds, usePaneLayout, type PaneLayout } from '../AppShell/index.js';
import type { FileWriteState } from './FilePage.js';
import { cmdNumberOf, type AuxNodePage, type AuxTabKey } from './views.js';

const without = <T,>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const out = { ...record };
  delete out[key];
  return out;
};

/**
 * The pane area's own state (Main.dc.html:2048, `axState` with the data-mode resets; panes: layout 121-176): which tabs
 * are open and in which pane, each pane's open tab, the pane new tabs open in, open folders, file drafts and their
 * saves, the Diff row and the draft compare, and the commands each 命令 page started. The page owns it, so a node's
 * detail, a map and the panes open the same file page or folder. The layout and the folded panes are this browser's
 * (`AppShell` prefs, the same on every page); what sits in which pane is this page's.
 */
export function useAuxState(initial: AuxTabKey = 'task') {
  const [layout, setLayout] = usePaneLayout();
  const [stored, setFolds] = usePaneFolds();
  const cells = cellsOf(layout);
  const folds = stored.filter((slot) => slot < cells);
  /* a tab opened into or moved to a pane; the others sit in their home pane (homeSlotOf) */
  const [where, setWhere] = useState<Record<string, number>>({});
  /* each pane's open tab, by its slot */
  const [chosen, setChosen] = useState<Record<number, AuxTabKey>>({ 0: initial });
  /* the panes by last use, latest first; the first is the pane new tabs open in */
  const [used, setUsed] = useState<number[]>([0]);
  const focus = used[0] ?? 0;
  const touch = (slot: number) => setUsed((was) => (was[0] === slot ? was : [slot, ...was.filter((each) => each !== slot)]));
  const [tools, setTools] = useState<string[]>(['files', 'cmd', 'diff']);
  const [pages, setPages] = useState<string[]>([]);
  const [extra, setExtra] = useState<AuxNodePage[]>([]);
  const [dirs, setDirs] = useState<Record<string, boolean>>({});
  const [diffPath, setDiffPath] = useState<string | null>(null);
  const [cmp, setCmp] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /* the digest a draft was started from: the save's expected revision */
  const [versions, setVersions] = useState<Record<string, string>>({});
  const [writes, setWrites] = useState<Record<string, FileWriteState>>({});
  const [after, setAfter] = useState<Record<string, 'saved' | 'reloaded'>>({});
  /* 121-45: a node review card keeps the Diff to its step's files (Main:2178-2190, boot:4661); null shows them all */
  const [only, setOnly] = useState<readonly string[] | null>(null);
  /* 121-147 Q6: each 命令 page's own handles by check; kept here so a folded pane counts its running ones */
  const [runs, setRuns] = useState<Record<string, Record<string, string>>>({});
  const [phases, setPhases] = useState<Record<string, AuxCommandView['phase']>>({});

  const keys: AuxTabKey[] = ['task', 'arch', ...tools, ...pages.map((path) => 'f:' + path), ...extra.map((page) => page.key)];
  const slotOf = (key: AuxTabKey) => Math.min(where[key] ?? homeSlotOf(key, cells), cells - 1);
  const tabsIn = (slot: number) => keys.filter((key) => slotOf(key) === slot);
  const currentIn = (slot: number): AuxTabKey | null => {
    const tabs = tabsIn(slot);
    const picked = chosen[slot];
    return picked !== undefined && tabs.includes(picked) ? picked : tabs[0] ?? null;
  };
  const shown = shownPanesOf(layout, folds);
  const focusNow = shown.slots.includes(focus) ? focus : shown.slots[0] ?? Math.min(focus, cells - 1);
  const current = currentIn(focusNow) ?? 'task';

  /** Shows a tab in its pane, makes that pane the one new tabs open in, and brings it back if it was folded. */
  const show = (key: AuxTabKey, slot = slotOf(key)) => {
    setChosen((c) => ({ ...c, [slot]: key }));
    touch(slot);
    if (folds.includes(slot)) setFolds((was) => was.filter((each) => each !== slot));
  };
  const place = (key: AuxTabKey, slot: number) => {
    setWhere((w) => ({ ...w, [key]: slot }));
    show(key, slot);
  };
  const withTool = (key: string) => {
    if (tools.includes(key)) show(key);
    else {
      setTools((t) => (t.includes(key) ? t : [...t, key]));
      place(key, focusNow);
    }
  };
  const openNodePage = (page: AuxNodePage) => {
    if (extra.some((y) => y.key === page.key)) show(page.key);
    else {
      setExtra((x) => (x.some((y) => y.key === page.key) ? x : [...x, page]));
      place(page.key, focusNow);
    }
  };
  const notePhase = useCallback((commandId: string, phase: AuxCommandView['phase']) => {
    setPhases((p) => (p[commandId] === phase ? p : { ...p, [commandId]: phase }));
  }, []);

  return {
    /** The open tab of the pane new tabs open in. */
    current,
    tools, pages, extra, dirs, diffPath, cmp, drafts, versions, writes, after, only,
    /** The panes: the chosen layout and its cells, the pane new tabs open in (never one folded), the panes by last use
     * with that one first (the shell draws the panes it has room for, `usePaneArea`, leaving out the one used longest
     * ago), and which tabs each pane has. */
    panes: { layout, cells, focus: focusNow, recent: [focusNow, ...used], slotOf, tabsIn, currentIn },
    /** The Diff shows only these files (a node review card's step), from its first one; null lifts the filter. */
    diffOnly(paths: readonly string[] | null) {
      setOnly(paths);
      if (paths === null) return;
      setDiffPath(null); setCmp(null); withTool('diff');
    },
    pick: (key: AuxTabKey) => show(key),
    /** + in a pane: a tool tab opens there; one open in another pane moves there. */
    openTool(key: string, slot = focusNow) {
      if (!tools.includes(key)) {
        setTools((t) => (t.includes(key) ? t : [...t, key]));
        place(key, slot);
      } else if (slotOf(key) !== slot) place(key, slot);
      else show(key);
    },
    close(key: AuxTabKey) {
      if (key === 'files' || key === 'diff' || key === 'cmd' || cmdNumberOf(key) > 0) {
        setTools((t) => t.filter((k) => k !== key));
        setRuns((r) => without(r, key));
      } else if (key.startsWith('f:')) setPages((p) => p.filter((path) => 'f:' + path !== key));
      else setExtra((x) => x.filter((y) => y.key !== key));
      setWhere((w) => without(w, key));
    },
    openFile(path: string) {
      if (pages.includes(path)) show('f:' + path);
      else {
        setPages((p) => (p.includes(path) ? p : [...p, path]));
        place('f:' + path, focusNow);
      }
    },
    openDiff(path: string) { setDiffPath(path); setCmp(null); withTool('diff'); },
    /** 文件 opened at a folder: it and every folder above it open. */
    revealDir(path: string) {
      const parts = path.split('/');
      setDirs((d) => ({ ...d, ...Object.fromEntries(parts.map((_, i) => [parts.slice(0, i + 1).join('/'), true])) }));
      withTool('files');
    },
    openNodePage,
    /** A page's tab that is there while the page has something for it (the decision card's 详情, polish 121-178 第 4 包):
     * off takes it away; on, it is added like a node page, into the pane new tabs open in, and `show` shows it. */
    keepPage(page: AuxNodePage, on: boolean, show: boolean) {
      const has = extra.some((y) => y.key === page.key);
      if (!on) {
        if (!has) return;
        setExtra((x) => x.filter((y) => y.key !== page.key));
        setWhere((w) => without(w, page.key));
        /* its pane shows its first tab again; back later, the page is not in front until it is shown */
        setChosen((c) => Object.fromEntries(Object.entries(c).filter(([, key]) => key !== page.key)));
        return;
      }
      if (show) openNodePage(page);
      else if (!has) {
        setExtra((x) => (x.some((y) => y.key === page.key) ? x : [...x, page]));
        setWhere((w) => ({ ...w, [page.key]: focusNow }));
      }
    },
    toggleDir: (path: string) => setDirs((d) => (d[path] ? without(d, path) : { ...d, [path]: true })),
    pickDiff(path: string) { setDiffPath(path); setCmp(null); },
    compare(path: string) { setCmp(path); withTool('diff'); },
    backToGit: () => setCmp(null),
    edit(path: string, text: string, digest: string) {
      setDrafts((d) => ({ ...d, [path]: text }));
      setVersions((v) => (v[path] === undefined ? { ...v, [path]: digest } : v));
    },
    markWrite: (path: string, state: FileWriteState) => setWrites((w) => ({ ...w, [path]: state })),
    /** A save went through: a later edit survives (its base is the saved file). */
    saved(path: string, sent: string) {
      setDrafts((d) => (d[path] === sent ? without(d, path) : d));
      setVersions((v) => without(v, path));
      setAfter((a) => ({ ...a, [path]: 'saved' }));
    },
    /** 重新载入: the draft and the save's state go; the page reads the file again. */
    reloaded(path: string) {
      setDrafts((d) => without(d, path));
      setVersions((v) => without(v, path));
      setWrites((w) => ({ ...w, [path]: {} }));
      setAfter((a) => ({ ...a, [path]: 'reloaded' }));
    },

    /** The pane a click or focus went to: new tabs open there. */
    focusPane: touch,
    /** A tab dragged (or 移到) to another pane. */
    move: (key: AuxTabKey, slot: number) => place(key, slot),
    /** A pane dragged below the smallest width goes into the right strip (with the panes without room, lead 12-02). */
    fold: (slots: readonly number[]) => setFolds((was) => [...was, ...slots]),
    /** A pane back from the right strip. */
    unfold(slot: number) {
      setFolds((was) => was.filter((each) => each !== slot));
      touch(slot);
    },
    /** A layout chosen: all its panes show. */
    chooseLayout(next: PaneLayout) {
      setLayout(next);
      setFolds([]);
    },
    /** 关闭窗格 (only drawn with two panes or more on screen, so a cell is left): its tabs join the first pane left; the
     * layout steps down a cell, the panes after it move up one. */
    closePane(slot: number) {
      const renumber = (each: number) => (each === slot ? 0 : each > slot ? each - 1 : each);
      setWhere(Object.fromEntries(keys.map((key) => [key, renumber(slotOf(key))])));
      setChosen((c) => Object.fromEntries(Object.entries(c).filter(([each]) => Number(each) !== slot).map(([each, key]) => [renumber(Number(each)), key])));
      setUsed((was) => [...new Set(was.map(renumber))]);
      setFolds((was) => was.filter((each) => each !== slot).map(renumber));
      setLayout(shownPanesOf(layout, [slot]).layout!);
    },

    /** A 命令 page's handles by check. */
    runsOf: (tab: AuxTabKey): Readonly<Record<string, string>> => runs[tab] ?? {},
    started: (tab: AuxTabKey, check: string, commandId: string) => setRuns((r) => ({ ...r, [tab]: { ...r[tab], [check]: commandId } })),
    /** The last phase a command was read in (its row reports it while it is on screen). */
    notePhase,
    /** The commands a 命令 page started that were running when last read. */
    runningIn: (tab: AuxTabKey) => Object.values(runs[tab] ?? {}).filter((id) => phases[id] === 'running' || phases[id] === 'stopping').length,
  };
}

export type AuxState = ReturnType<typeof useAuxState>;
