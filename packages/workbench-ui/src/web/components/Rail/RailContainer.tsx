import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { useBootstrap } from '../../api/hooks.js';
import { adaptNav } from '../../view-model/nav.js';
import { settingsHrefOf } from '../../hrefs.js';
import { useArchivedLines, useNav } from './queries.js';
import { Rail } from './Rail.js';
import { keptLineOrder, railViewOf, type RailOptions, type RailPage } from './rail-view.js';

export type RailContainerProps = Omit<RailOptions, 'archiveOpen' | 'onToggleArchive' | 'stale'> & {
  /** Main L05: keep the order the rail first showed and offer 顺序已变 · 重新排序 instead of moving rows. */
  keepOrder?: boolean | undefined;
  /** The Goal whose navigation read the rail shares, when it is not `goalId`: Decide's `goalId` is its queue filter,
   * and the address Goal names the workspace even while every Goal is shown. */
  navGoalId?: string | null | undefined;
};

/** Reads the archived lines while mounted and hands them up; mounting it only while 已归档 is open keeps the rail's
 * own elements (and the toggle's focus) in place. */
function ArchivedReader({ page, scope, onRows }: { page: RailPage; scope: CoreScope; onRows(rows: unknown[] | null): void }) {
  const rows = useArchivedLines(page, scope).data?.rows ?? null;
  useEffect(() => onRows(rows), [rows, onRows]);
  return null;
}

/**
 * The rail connected to the Host: the page's navigation read (shared with its Goal bar), the archived lines on
 * demand, the project's name from bootstrap (ruling 11), the settings link with this page's query. Until the read
 * answers the rail shows the project and its foot; the page's own state says loading or failed.
 */
export function RailContainer({ keepOrder = false, navGoalId, ...options }: RailContainerProps) {
  const nav = useNav(options.page, navGoalId === undefined ? options.goalId : navGoalId).data ?? null;
  const boot = useBootstrap().data;
  const { pathname, search } = useLocation();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedRows, setArchivedRows] = useState<unknown[] | null>(null);
  const [shownOrder, setShownOrder] = useState<string[] | null>(null);
  const onToggleArchive = useCallback(() => setArchiveOpen((open) => !open), []);

  const data = useMemo(() => nav === null ? null
    : adaptNav({ ...nav.reads, archived: archiveOpen && archivedRows !== null ? { rows: archivedRows } : null }, nav.selectedGoalId, nav.scope),
  [nav, archiveOpen, archivedRows]);
  const ids = useMemo(() => data?.lines.map((line) => line.id) ?? [], [data]);
  useEffect(() => {
    if (keepOrder && shownOrder === null && data !== null) setShownOrder(ids);
  }, [keepOrder, shownOrder, data, ids]);

  const project = boot?.workspaces.find((workspace) => workspace.scope.workspaceId === nav?.scope.workspaceId)?.name
    ?? boot?.workspaces[0]?.name ?? '';
  const settingsTo = settingsHrefOf(pathname, search);
  /* One `Rail` before and after the read answers, so its own state (a strip icon's section to land on) stays. */
  if (data === null || nav === null) return <><Rail project={project} view={null} settingsTo={settingsTo} />{null}</>;
  const order = keptLineOrder(ids, keepOrder ? shownOrder : null);
  const byId = new Map(data.lines.map((line) => [line.id, line]));
  const view = railViewOf({ ...data, lines: order.ids.map((id) => byId.get(id)!) }, {
    ...options, archiveOpen, onToggleArchive,
    stale: order.stale ? { tip: '工作线有新活动，左栏顺序变了；点一下按现在的顺序排', onResort: () => setShownOrder(ids) } : null,
  });
  return (
    <>
      <Rail project={project} view={view} settingsTo={settingsTo} />
      {archiveOpen ? <ArchivedReader page={options.page} scope={nav.scope} onRows={setArchivedRows} /> : null}
    </>
  );
}
