/**
 * The workbench route table (ruling 3), generated from the one page table `WORKBENCH_PAGES`. `/` and any
 * unknown segment go to `main`, keeping the query and the anchor. Every route loads its new page from
 * `REBUILT_PAGES` on first visit (all ten pages are rebuilt; the old boards stay where the Host serves them, ruling 21).
 */
import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from 'react';
import { Navigate, Outlet, useLocation, type RouteObject } from 'react-router';
import { WORKBENCH_PAGES, type WorkbenchPage } from '@dsh-workbench/workbench-contracts/host-http';
import { HelpLayer } from './components/Help/index.js';
import { HostGate } from './components/status/HostGate.js';
import { PageLoading } from './components/status/PageStates.js';
import { REBUILT_PAGES } from './pages/rebuilt.js';

/** One `lazy` per page chunk, made once, so a page's chunk loads on its first visit only; routes that share a chunk
 * (main, tasks, architecture: layout 121-176) share the component, so moving between them keeps the page mounted. */
const BY_CHUNK = new Map<(typeof REBUILT_PAGES)[WorkbenchPage['route']], LazyExoticComponent<ComponentType>>();
const LAZY_PAGES = new Map<WorkbenchPage['route'], LazyExoticComponent<ComponentType>>(
  WORKBENCH_PAGES.map((page) => {
    const chunk = REBUILT_PAGES[page.route];
    if (!BY_CHUNK.has(chunk)) BY_CHUNK.set(chunk, lazy(chunk));
    return [page.route, BY_CHUNK.get(chunk)!];
  }),
);

function ToMain() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/main', search, hash }} replace />;
}

export const routes: RouteObject[] = [
  { index: true, element: <ToMain /> },
  ...WORKBENCH_PAGES.map((page): RouteObject => {
    const Page = LAZY_PAGES.get(page.route)!;
    return { path: page.route, element: <Suspense fallback={<PageLoading />}><Page /></Suspense> };
  }),
  { path: '*', element: <ToMain /> },
];

/** The app's routes: every page behind the Host gate (no token, bootstrap loading or failed); the ? table beside them. */
export const appRoutes: RouteObject[] = [{ element: <><HostGate><Outlet /></HostGate><HelpLayer /></>, children: routes }];
