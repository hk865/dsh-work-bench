/**
 * The centre of the Member page: the line drawn by the one shared line view (ruling 13), with what only this page
 * adds in its slots — the head's 对话 / 轨迹 tabs and 显示档位 menu, the continuation brief, the 状态 card of a waiting
 * line and the 任务 card of the claimed plan, the 认定结果 / 重新启用 / 归档 / 换手 buttons, their receipts and their
 * cards in the dock, and 轨迹 or an earlier record in place of the record. It composes `LineView` with the shared
 * line read and writes (as `LineViewContainer` does) so this page's own writes share the composer's foot and the
 * controls' in-flight state (Member:2443-2453).
 */
import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { usePanel, useDensity } from '../../components/AppShell/index.js';
import { Button } from '../../components/Button/index.js';
import { useConfirmFocus } from '../../components/ConfirmCard/index.js';
import { ConvTabs, type ConvView } from '../../components/ConvTabs/index.js';
import { DensityMenu } from '../../components/DensityMenu/index.js';
import {
  LineRunReaderContext, LineView, useLineActions, useLineRead, type FactCard, type LineRunReader,
} from '../../components/LineView/index.js';
import { hrefOf, linePageHref } from '../../hrefs.js';
import { FOLLOW_UP_RECEIPT } from '../../view-model/goals.js';
import { lineNameOfSession, type NavData, type NavLine } from '../../view-model/nav.js';
import { useMemberWrites, type MemberNote } from './actions.js';
import { BriefBlock, PastRecord } from './PastRecord.js';
import { MemberDock } from './MemberDock.js';
import { reactivationExplanation } from './lifecycle.js';
import type { MemberUi } from './MemberPage.js';
import { useMemberExtras, useTrace } from './queries.js';
import { groupsOf } from './records.js';
import { TracePane } from './TracePane.js';

export type MemberCentreProps = {
  scope: CoreScope;
  nav: NavData;
  row: NavLine;
  pane: ConvView;
  onPane(pane: ConvView): void;
  ui: MemberUi;
  setUi(patch: Partial<MemberUi>): void;
};

/** The 职责 fact (Member:2486, its `DUTY` words at :3006): the line's own text, else the duty's words, else its name. */
const DUTY: Readonly<Record<string, string>> = { secretary: '和你对话、提方案、汇总进展', advisor: '模块边界、架构目录', reviewer: '规格条目、验收与正式检查' };
const dutyTextOf = (duty: { code: string; word: string; text: string }) => duty.text || DUTY[duty.code] || duty.word;

export function MemberCentre({ scope, nav, row, pane, onPane, ui, setUi }: MemberCentreProps) {
  const panel = usePanel();
  const [density, setDensity] = useDensity();
  const key = row.key;
  /* A7: a Run's raw record is this line on Chain. */
  const rawTo = linePageHref('chain', nav.selectedGoalId, key);
  const read = useLineRead(scope, nav, key, rawTo);
  const actions = useLineActions(scope, read.line, read.write);
  const extras = useMemberExtras(scope, nav, key, read);
  const writes = useMemberWrites(scope, read.line);
  const trace = useTrace(scope, key, pane === 'trace');
  const focus = useConfirmFocus();
  const reader = useMemo<LineRunReader>(() => ({ pageScope: scope, rawTo, runOf: (runId) => read.runs.get(runId) ?? null }),
    [scope, rawTo, read.runs]);
  const line = read.line;
  const goalId = line?.goalId ?? nav.selectedGoalId;
  const goal = nav.goals.find((entry) => entry.goalId === line?.goalId);
  const phase = goal?.displayPhase ?? goal?.phase;
  const lines = [...nav.lines, ...nav.archived];
  const past = ui.cview === null || line === null ? null
    : groupsOf(line, extras.brief).find((group) => group.rows.some((_, index) => group.key + ':' + String(index) === ui.cview)) ?? null;

  /* §6: one foot for the line; every write of the line clears this page's failure first. */
  const clear = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { writes.clearError(); run(...args); };
  /* Member:2366-2367: an open lifecycle card (not the attest card) greys the lifecycle buttons too. */
  const off = actions.busy || writes.busy || (writes.card !== null && writes.card.kind !== 'attest');
  const canReactivate = line?.controls.some((control) => control.kind === 'reactivate' && control.availability === 'available') === true;
  const canArchive = line?.controls.some((control) => control.kind === 'archive' && control.availability === 'available') === true;
  const canHandoff = line !== null && line.duty.code === 'secretary' && line.archived === null && !line.readOnly;
  const opened = (open: () => void) => (event: { currentTarget: EventTarget | null }) => { focus.opened(event); open(); };
  const extra = (
    <>
      {line?.attest ? <Button size="sm" onClick={opened(writes.openAttest)}>认定结果</Button> : null}
      {canReactivate ? <Button size="sm" busy={off} onClick={writes.reactivate}>重新启用</Button> : null}
      {canArchive ? <Button size="sm" busy={off} onClick={opened(writes.openArchive)}>归档</Button> : null}
      {canHandoff ? <Button size="sm" busy={off} onClick={opened(writes.openHandoff)}>换手</Button> : null}
    </>
  );
  const noteText = (note: MemberNote) => (typeof note === 'string' ? note
    : '已换手给 ' + (lineNameOfSession(lines, note.successor) || '新秘书'));
  const explanation = line !== null && line.archived !== null ? reactivationExplanation(line) : '';
  /* S7: a waiting line's 状态 card says whom it waits for, with the deadline; B3: the task card, the claimed plan. */
  const stateCard: FactCard | null = line === null || line.status.word !== '等回复' ? null : {
    name: '在等什么', word: '等回复',
    rows: extras.waits.map((wait) => ({ k: '在等', v: wait.name + ' 的回复' + (wait.deadline === null ? '' : '，期限 ' + wait.deadline) })),
  };
  const taskCard: FactCard | null = line?.task ? {
    name: line.task.name, lead: 'sq z8 s-' + (line.task.st === 'pending' ? 'notyet' : line.task.st), word: line.task.tip, rows: line.claimedPlan,
  } : null;
  const body = pane === 'trace'
    ? <TracePane rows={trace.rows} error={trace.error} picked={ui.trow} onPick={(trow) => setUi({ trow })} />
    : past !== null && line !== null
      ? <PastRecord group={past} id={ui.cview!} density={density} onBack={() => setUi({ cview: null })} onOpenPath={() => undefined} />
      : undefined;

  return (
    <LineRunReaderContext.Provider value={reader}>
      <LineView row={row} archivedBucket={nav.archived.some((entry) => entry.id === row.id)} line={line}
        branched={read.state === 'branched'} record={read.record} density={density}
        pageTo={{ member: '', chain: linePageHref('chain', goalId, key) }}
        back={{ kind: 'link', to: hrefOf('main', { goal: goalId }) }} task={{ kind: 'link', to: hrefOf('main', { goal: goalId }) }}
        busy={actions.busy || writes.busy} sending={actions.sending} error={writes.error || actions.error}
        receipt={phase === 'COMPLETED' || phase === 'ACCEPTED_PARTIAL' ? FOLLOW_UP_RECEIPT : ''}
        onTogglePanel={panel.toggle}
        headExtra={<>
          <ConvTabs label="工作线视图" value={pane} onChange={onPane} />
          {pane === 'chat' ? <DensityMenu value={density} onChange={setDensity} /> : null}
        </>}
        body={body}
        recordTop={extras.brief === null ? null : <BriefBlock rows={extras.brief} />}
        factCards={{ state: stateCard, task: taskCard }}
        leadFacts={line === null ? undefined : [{ k: '职责', v: dutyTextOf(line.duty) }, { k: '负责范围', v: <span className="mono">{line.scopeText}</span> }]}
        extraActions={extra}
        notes={[...(explanation === '' ? [] : [explanation]), ...writes.notes.map(noteText)]}
        dockSlot={writes.card === null || line === null ? null
          : <MemberDock card={writes.card} line={line} writes={writes} attestWhy={extras.attestWhy} focus={focus} />}
        on={{ pause: clear(actions.pause), resume: clear(actions.resume), cancel: clear(actions.cancel), requeue: clear(actions.requeue),
          hold: clear(actions.hold), releaseHold: clear(actions.releaseHold),
          send: (mode, text) => { writes.clearError(); return actions.send(mode, text); },
          openPath: () => undefined }} />
    </LineRunReaderContext.Provider>
  );
}
