import { useState } from 'react';
import { Link } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { Icon } from '../../components/Icon/index.js';
import { RunSteps, useRunSteps, type Density } from '../../components/RunBlock/index.js';
import { linePageHref } from '../../hrefs.js';
import type { MainRunStepStop } from '../../view-model/main.js';
import { useStopQueryRun } from './actions.js';
import type { MainRunSource } from './queries.js';

export type MainRunRowProps = {
  source: MainRunSource;
  /** The page's workspace: the one running-commands read. */
  pageScope: CoreScope | null;
  goalId: string | null;
  open: boolean;
  density: Density;
  onToggle(): void;
  onOpenPath(path: string): void;
};

/**
 * A round's own Run block in the conversation (Main:562-590, A1/A2/A6–A8): a `.run` button (chevron, head, time) and,
 * open, its steps with 再看 50 步 and 看原始记录. The block reads its own steps (`useRunSteps`: a live Run polls only
 * its steps while open, an ended one is read once). A one-sentence answer (not started, not entered, unreadable, a
 * failed read) is the whole block: no chevron, it does not open. A Query step's 停止 cancels the round; its failure
 * stays under that step until the next click there.
 */
export function MainRunRow({ source, pageScope, goalId, open, density, onToggle, onOpenPath }: MainRunRowProps) {
  const { runRef, session } = source;
  const { view, more } = useRunSteps({
    scope: { projectId: runRef.projectId, workspaceId: runRef.workspaceId }, pageScope, runRef, ended: source.ended, open,
    /* A7: a secretary round's raw record is its Session's member page. */
    rawTo: session === null ? null : linePageHref('member', goalId, session),
  });
  const stop = useStopQueryRun();
  const [stopFail, setStopFail] = useState<Record<string, string>>({});
  const sentenceOnly = view === null || view.sentence !== '';
  const shown = open && !sentenceOnly;
  const onStop = (step: MainRunStepStop, failKey: string) => {
    if (step.kind !== 'query') return;
    setStopFail((was) => {
      const next = { ...was };
      delete next[failKey];
      return next;
    });
    void stop.run({ scope: { projectId: step.queryRunRef.projectId, workspaceId: step.queryRunRef.workspaceId }, queryRunRef: step.queryRunRef })
      .then((done) => { if (!done.ok) setStopFail((was) => ({ ...was, [failKey]: done.error.message })); });
  };
  return (
    <div>
      <button className={'run' + (shown ? ' is-open' : '') + (view?.live ? ' is-live' : '')} type="button"
        onClick={sentenceOnly ? undefined : onToggle} aria-expanded={shown}>
        {sentenceOnly ? null : <Icon name="chevRight" size="sm" className="chev" />}
        <span>{view === null ? '' : view.sentence || view.head}</span>
        <span className="t">{view?.time ?? ''}</span>
      </button>
      {shown && view !== null ? (
        <div className="steps">
          <RunSteps steps={view} live={view.live} density={density} stopFailures={stopFail} onOpenPath={onOpenPath} onStop={onStop} />
          {more ? <button className="btn-text plink" type="button" onClick={more}>再看 50 步</button> : null}
          {view.rawHref ? <Link className="btn-text plink" to={view.rawHref}>看原始记录</Link> : null}
        </div>
      ) : null}
    </div>
  );
}
