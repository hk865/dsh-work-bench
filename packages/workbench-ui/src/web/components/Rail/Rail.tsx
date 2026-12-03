import { useEffect, useState, type ReactNode } from 'react';
import { useRailShell, type RailShell } from '../AppShell/index.js';
import { Button } from '../Button/index.js';
import { Icon } from '../Icon/index.js';
import type { RailView } from './rail-view.js';
import { RailFoot } from './RailFoot.js';
import { RailGoals } from './RailGoals.js';
import { RailInbox } from './RailInbox.js';
import { RailLines } from './RailLines.js';
import { RailStrip, type StripSec } from './RailStrip.js';

/** The project name (ruling 11: the workspace's own name from bootstrap, no longer a fixed word), and the rail's own
 * controls after it (the shell's 收起左栏). */
export function RailProject({ name, children }: { name: string; children?: ReactNode }) {
  return <div className="proj"><span className="ellipsis">{name}</span>{children}</div>;
}

/** The centre folded away while the rail is open: one row at the top brings it back (on the strip it is an icon). */
function FoldedRow({ folded }: { folded: NonNullable<RailShell['folded']> }) {
  return (
    <div className="rail-sec">
      <button className="row" type="button" title={'恢复' + folded.name + '（回到收起前的宽度）'} onClick={folded.restore}>
        <span className="row-lead"><Icon name={folded.icon} size="sm" /></span>
        <span className="row-name">{folded.name + '已收起'}</span>
        {folded.count !== null ? <span className="row-meta">{folded.count.n}</span> : null}
      </button>
    </div>
  );
}

export type RailProps = {
  project: string;
  /** The rows from the navigation read; null until it answers (the project and the foot only). */
  view: RailView | null;
  settingsTo: string;
};

/**
 * The left rail's content, inside `AppShell`'s `<nav class="rail">`: project, inbox, Goals, work lines, foot. Inside the
 * shell it follows the rail's state (layout 121-176): the full rail with 收起左栏 beside the project, the icon strip,
 * or nothing. A strip icon that opens the rail lands on its section: the section scrolls into view and its current
 * (or first) row takes the focus.
 */
export function Rail({ project, view, settingsTo }: RailProps) {
  const shell = useRailShell();
  const shows = shell?.shows ?? 'open';
  const [seek, setSeek] = useState<StripSec | null>(null);
  useEffect(() => {
    if (shows !== 'open' || seek === null) return;
    setSeek(null);
    const sec = document.querySelector<HTMLElement>('nav.rail [data-sec="' + seek + '"]');
    if (sec === null) return;
    sec.scrollIntoView?.({ block: 'nearest' });
    (sec.querySelector<HTMLElement>('[aria-current]') ?? sec.querySelector<HTMLElement>('a[href], button'))?.focus();
  }, [shows, seek]);

  if (shell !== null && shows === 'hidden') return null;
  if (shell !== null && shows === 'strip') {
    return <RailStrip view={view} settingsTo={settingsTo} shell={shell} open={(sec) => {
      setSeek(sec);
      shell.setMode('open');
    }} />;
  }
  return (
    <>
      <RailProject name={project}>
        {shell !== null ? (
          <Button kind="icon" size="sm" icon="railHide" className="rail-toggle" aria-label="收起左栏" title="收起成图标边条"
            keys="rail" onClick={() => shell.setMode('strip')} />
        ) : null}
      </RailProject>
      {shell?.folded ? <FoldedRow folded={shell.folded} /> : null}
      {view !== null ? (
        <>
          <RailInbox {...view.inbox} />
          <RailGoals {...view.goals} />
          <RailLines {...view.lines} />
        </>
      ) : null}
      <RailFoot settingsTo={settingsTo} />
    </>
  );
}
