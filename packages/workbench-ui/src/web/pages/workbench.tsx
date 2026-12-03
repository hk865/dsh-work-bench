/**
 * Main, 任务图 and 架构图 as one page (layout 121-176 “任务图、架构图”): `/tasks?goal=…` and `/architecture?goal=…` are
 * the conversation with that page as the big pane beside it. The three routes load this one component, so Main stays
 * mounted (its draft, its panes) while the big pane opens, closes or switches. Where the big pane goes is the shell's
 * rule for the window (`useBigFit`): beside or over the other panes; with no room even over them it is 放大 to the
 * whole page and comes back beside the conversation by itself once the window is wider or the 字号 smaller. Opened
 * straight in a window that narrow, the page is the whole page on its own, as before, with 回到对话 (Main mounts only
 * when there is room for it, or once the conversation was shown). Another Goal opens a fresh big pane on it. The frame
 * moves every frame of a drag of the rail or the window: the page is built again only when what it draws changes.
 */
import { lazy, Suspense, useMemo, useRef, useState, type ComponentType } from 'react';
import { useLocation } from 'react-router';
import { BigPaneProvider, useBigFit, type BigPaneState } from '../components/AppShell/index.js';
import { PageLoading } from '../components/status/PageStates.js';

type BigKind = 'tasks' | 'architecture';

/** Main in its own chunk too: the whole page opened straight on its own never loads it. One component for every route,
 * so React keeps it (and its state) when the big pane opens or closes. */
const MainPage = lazy(async () => ({ default: (await import('./Main/MainPage.js')).MainPage }));

/** The big panes' pages, each in its own chunk as before, and their names (the pane's `aria-label`). */
const BIG: Record<BigKind, { label: string; Page: ComponentType }> = {
  tasks: { label: '大窗格：任务图', Page: lazy(async () => ({ default: (await import('./TaskMap/index.js')).TaskMapPage })) },
  architecture: { label: '大窗格：完整架构图', Page: lazy(async () => ({ default: (await import('./ArchOverview/ArchOverviewPage.js')).ArchOverviewPage })) },
};
const PAGE: BigPaneState = { where: 'page', toggleMax: null };

export function Workbench() {
  const { pathname, search } = useLocation();
  const kind: BigKind | null = pathname === '/tasks' ? 'tasks' : pathname === '/architecture' ? 'architecture' : null;
  const goal = new URLSearchParams(search).get('goal') ?? '';
  const room = useBigFit() !== 'full';
  /* 放大 by hand, for the page it was asked on: closing or switching the big pane ends it */
  const [maxed, setMaxed] = useState<BigKind | null>(null);
  if (maxed !== null && maxed !== kind) setMaxed(null);
  /* once the conversation was shown, a window too narrow keeps it mounted under the big pane 放大 */
  const framed = useRef(false);
  if (kind === null || room) framed.current = true;
  const alone = !framed.current;
  const max = !room || maxed === kind;
  return useMemo(() => {
    if (kind === null) return <Suspense fallback={<PageLoading />}><MainPage /></Suspense>;
    const { label, Page } = BIG[kind];
    const page = <Suspense fallback={<PageLoading />}><Page key={goal} /></Suspense>;
    if (alone) return <BigPaneProvider value={PAGE}>{page}</BigPaneProvider>;
    const state: BigPaneState = { where: max ? 'max' : 'pane', toggleMax: room ? () => setMaxed(max ? null : kind) : null };
    return <Suspense fallback={<PageLoading />}><MainPage big={{ label, max, map: kind === 'tasks' ? 'task' : 'arch', node: <BigPaneProvider value={state}>{page}</BigPaneProvider> }} /></Suspense>;
  }, [kind, goal, alone, max, room]);
}
