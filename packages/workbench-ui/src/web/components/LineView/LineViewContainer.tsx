import { useMemo, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { linePageHref } from '../../hrefs.js';
import { FOLLOW_UP_RECEIPT } from '../../view-model/goals.js';
import type { LineKey, NavData } from '../../view-model/nav.js';
import type { Density } from '../RunBlock/index.js';
import { useLineActions } from './actions.js';
import type { LineTaskLink } from './LineFacts.js';
import type { LineBack } from './LineHead.js';
import { LineRunReaderContext, type LineRunReader } from './LineRecord.js';
import { LineView } from './LineView.js';
import { useLineRead } from './queries.js';

export type LineViewContainerProps = {
  scope: CoreScope;
  /** The page's navigation read: the rail's rows (the open line's row and bucket), the Goals, the selected Goal and its
   * task graph. */
  nav: NavData;
  /** The open line, from the address (`lineProject`, `lineSession`; ruling 4). */
  lineKey: LineKey;
  back: LineBack;
  backLabel?: string | undefined;
  backTip?: string | undefined;
  task?: LineTaskLink | undefined;
  density: Density;
  onTogglePanel?: (() => void) | undefined;
  /** A1: a read step's path → the auxiliary panel's file page. */
  onOpenPath(path: string): void;
  extraActions?: ReactNode;
  notes?: readonly string[] | undefined;
  dockSlot?: ReactNode;
};

const sameKey = (a: LineKey, b: LineKey) => a.projectId === b.projectId && a.sessionId === b.sessionId;

/** The line view with its reads and writes. Each line is its own view: opening another one starts from its own
 * state (its drafts stay, per line). A line the rail no longer lists draws nothing (ruling 4: the page shows its
 * default). */
export function LineViewContainer(props: LineViewContainerProps) {
  return <LineViewReading key={props.lineKey.projectId + '/' + props.lineKey.sessionId} {...props} />;
}

function LineViewReading({ scope, nav, lineKey, density, onOpenPath, ...shown }: LineViewContainerProps) {
  /* A7: a line Run's raw record is this line on Chain. */
  const rawTo = linePageHref('chain', nav.selectedGoalId, lineKey);
  const read = useLineRead(scope, nav, lineKey, rawTo);
  const actions = useLineActions(scope, read.line, read.write);
  const reader = useMemo<LineRunReader>(() => ({ pageScope: scope, rawTo, runOf: (runId) => read.runs.get(runId) ?? null }),
    [scope, rawTo, read.runs]);
  const row = nav.lines.find((line) => sameKey(line.key, lineKey)) ?? nav.archived.find((line) => sameKey(line.key, lineKey));
  if (row === undefined) return null;
  /* §2.6: the page links carry the Goal the head shows (the line's own, else the selected one) and the line's key. */
  const goalId = read.line?.goalId ?? nav.selectedGoalId;
  const goal = nav.goals.find((entry) => entry.goalId === read.line?.goalId);
  const phase = goal?.displayPhase ?? goal?.phase;
  return (
    <LineRunReaderContext.Provider value={reader}>
      <LineView {...shown} row={row} archivedBucket={nav.archived.some((line) => sameKey(line.key, lineKey))}
        line={read.line} branched={read.state === 'branched'} record={read.record} density={density}
        pageTo={{ member: linePageHref('member', goalId, lineKey), chain: linePageHref('chain', goalId, lineKey) }}
        busy={actions.busy} sending={actions.sending} error={actions.error}
        receipt={phase === 'COMPLETED' || phase === 'ACCEPTED_PARTIAL' ? FOLLOW_UP_RECEIPT : ''}
        on={{ pause: actions.pause, resume: actions.resume, cancel: actions.cancel, requeue: actions.requeue,
          hold: actions.hold, releaseHold: actions.releaseHold, send: actions.send, openPath: onOpenPath }} />
    </LineRunReaderContext.Provider>
  );
}
