/**
 * The Plan page's conversation (Plan:287-609, data mode `planBoardVals` :6305-6446): the Goal's main conversation
 * rows (your words, each round's Run block, the secretary's answers), the local bubbles still on their way, then the
 * conflict card, the confirmed goal-card lines, the goal-card draft, the plan card, the adopted version lines, the
 * plan notices and, last, the current-state gap rows. Every value comes from `PlanData`; the cards are this page's.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { ReadColumn } from '../../components/AppShell/index.js';
import { Hint } from '../../components/Help/index.js';
import { AgentProse, SysLine, UserBubble, useStickToBottom } from '../../components/Conversation/index.js';
import { Icon } from '../../components/Icon/index.js';
import { densityFlags, RunSteps, useRunSteps, type Density } from '../../components/RunBlock/index.js';
import { InlineText } from '../../components/Text/index.js';
import { linePageHref } from '../../hrefs.js';
import type { MainRunStepStop } from '../../view-model/main.js';
import type { RoundRun } from './queries.js';

/** The board's sentence on the gap row's and the stop card's 让秘书补检查 (Plan:1500). */
export const ASK_CHECK_TIP = '在下面的输入框里预填一句，你补上要查什么再发；秘书会起草带新检查的计划，采用后生效。';

type RunProps = {
  run: RoundRun;
  pageScope: CoreScope | null;
  goalId: string | null;
  density: Density;
  /** The person's own open/closed choice; unset follows the density (详细 and 完全展开 open). */
  saved: boolean | undefined;
  onToggle(open: boolean): void;
  onOpenPath(path: string): void;
  onStopQuery(stop: Extract<MainRunStepStop, { kind: 'query' }>, failKey: string): void;
  stopFailures: Readonly<Record<string, string>>;
};

/** One round's Run block (Plan:322-350; A4 121-147): its own `executions/steps`, the same steps as the line view. */
function ThreadRun({ run, pageScope, goalId, density, saved, onToggle, onOpenPath, onStopQuery, stopFailures }: RunProps) {
  const runScope = { projectId: run.runRef.projectId, workspaceId: run.runRef.workspaceId };
  const wanted = saved ?? densityFlags(density).autoOpen;
  const rawTo = run.session === null ? null : linePageHref('member', goalId, run.session);
  const { view, more } = useRunSteps({ scope: runScope, pageScope, runRef: run.runRef, ended: false, open: wanted, rawTo });
  /* Note 2: a one-sentence answer (not started, not entered, unknown, a failed read) has no chevron and never opens. */
  const sentenceOnly = view !== null && view.sentence !== '';
  const open = !sentenceOnly && view !== null && wanted;
  const live = view?.live === true;
  return (
    <div>
      <button className={'run' + (open ? ' is-open' : '') + (live ? ' is-live' : '')} type="button"
        onClick={sentenceOnly ? undefined : () => onToggle(!wanted)} aria-expanded={open}>
        {sentenceOnly ? null : <Icon name="chevRight" size="sm" className="chev" />}
        <span>{view === null ? '' : view.sentence || view.head}</span>
        <span className="t">{view?.time ?? ''}</span>
      </button>
      {open && view !== null ? (
        <div className="steps">
          <RunSteps steps={view} live={live} density={density} stopFailures={stopFailures} onOpenPath={onOpenPath}
            onStop={(stop, failKey) => { if (stop.kind === 'query') onStopQuery(stop, failKey); }} />
          {more ? <button className="btn-text plink" type="button" onClick={more}>再看 50 步</button> : null}
          {view.rawHref ? <Link className="btn-text plink" to={view.rawHref}>看原始记录</Link> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A plan line (Plan:359-367): a confirmed goal card or an adopted version, one quiet row. A version's reason is the
 * secretary's words: its inline code is drawn (`InlineText`) and the whole sentence wraps, never cut to one line. */
export function PlanLine({ text }: { text: string }) {
  return (
    <div className="plan-line">
      <Icon name="checklist" size="sm" />
      <InlineText text={text} wrap />
    </div>
  );
}

export type ThreadRow =
  | { kind: 'user'; key: string; text: string }
  | { kind: 'agent'; key: string; text: string }
  /** The platform's own round (polish.md R7): one quiet line. */
  | { kind: 'sys'; key: string; text: string }
  | { kind: 'run'; key: string; run: RoundRun };

export type PlanThreadProps = {
  rows: readonly ThreadRow[];
  pageScope: CoreScope | null;
  goalId: string | null;
  density: Density;
  runs: Readonly<Record<string, boolean>>;
  onRun(key: string, open: boolean): void;
  onOpenPath(path: string): void;
  onStopQuery(stop: Extract<MainRunStepStop, { kind: 'query' }>, failKey: string): void;
  stopFailures: Readonly<Record<string, string>>;
  /** The first read failed: its sentence and 重试 lead the column. */
  readError: { text: string; onRetry(): void } | null;
  /** The cards, version lines, notices and gap rows after the conversation. */
  children?: ReactNode;
};

export function PlanThread({ rows, readError, children, runs, onRun, ...run }: PlanThreadProps) {
  /* Ruling 16: the page opens at the end; new rows follow only while the person is at the end; another Goal starts over. */
  const stick = useStickToBottom<HTMLDivElement>(rows, run.goalId);
  return (
    <div className="thread" ref={stick}>
      <ReadColumn>
        {readError ? (
          <SysLine text={readError.text} after={<button className="btn-text" type="button" onClick={readError.onRetry}>重试</button>} />
        ) : null}
        {rows.map((row) => row.kind === 'user' ? <UserBubble key={row.key} text={row.text} time="" />
          : row.kind === 'agent' ? <AgentProse key={row.key} text={row.text} />
            : row.kind === 'sys' ? <SysLine key={row.key} text={row.text} />
            : <ThreadRun key={row.key} {...run} run={row.run} saved={runs[row.key]} onToggle={(open) => onRun(row.key, open)} />)}
        {children}
      </ReadColumn>
    </div>
  );
}

/** A plain system row (a plan notice) or the current-state gap row with its 让秘书补检查 (Plan:298-312). */
export function PlanSysRow({ text, onAskCheck }: { text: string; onAskCheck?: (() => void) | undefined }) {
  return (
    <SysLine text={text} time="" after={onAskCheck
      ? <button className="btn-text" type="button" onClick={onAskCheck} title={ASK_CHECK_TIP}>让秘书补检查</button> : null} />
  );
}

/** 轨迹 (Plan:612-624): the raw records, ids and enums only here. */
export function TraceLedger({ rows }: { rows: ReadonlyArray<{ at: string; type: string; id: string; summary: string }> }) {
  return (
    <div className="thread">
      <ReadColumn className="narrow">
        <Hint id="plan-trace" />
        <div className="lg" aria-label="原始记录列表">
          <div className="lg-row lg-th" aria-hidden="true"><span className="lg-c">时间</span><span className="lg-c">类型</span><span className="lg-c">编号</span><span className="lg-c">摘要</span></div>
          {rows.map((row, index) => (
            <div className="lg-row" key={String(index) + row.id}>
              <span className="lg-c num">{row.at}</span><span className="lg-c">{row.type}</span>
              <span className="lg-c mono">{row.id}</span><span className="lg-c lg-w">{row.summary}</span>
            </div>
          ))}
        </div>
      </ReadColumn>
    </div>
  );
}
