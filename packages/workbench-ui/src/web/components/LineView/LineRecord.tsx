import { createContext, Fragment, useContext, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { MainRunStepStop, MainRunSteps } from '../../view-model/main.js';
import { ReadColumn } from '../AppShell/index.js';
import { AgentProse } from '../Conversation/index.js';
import { Icon } from '../Icon/index.js';
import { RunBlock, densityFlags, useRunSteps, type Density } from '../RunBlock/index.js';
import { TextParts } from '../Text/index.js';
import { runHeadOf, type RecordItem } from './line-view.js';

/**
 * What a Run block of the line needs to read its own steps (A6): the page's workspace, each drawn Run's own workspace
 * and the raw-record link. Given by `LineViewContainer`; without it (a component test) a block shows the steps the
 * record already carries and reads nothing.
 */
export type LineRunReader = {
  pageScope: CoreScope;
  runOf(runId: string): { ref: RunRef; scope: CoreScope | null } | null;
  rawTo: string | null;
};

export const LineRunReaderContext = createContext<LineRunReader | null>(null);

type RunHandlers = {
  density: Density;
  isOpen(key: string, byDefault: boolean): boolean;
  toggle(key: string, open: boolean): void;
  onOpenPath(path: string): void;
  onStop(stop: MainRunStepStop, failKey: string, opener: HTMLElement): void;
};

type RunItem = Extract<RecordItem, { kind: 'run' }>;

function RunRow({ item, steps, open, more, rawTo, run }: {
  item: RunItem; steps: MainRunSteps | null; open: boolean; more: (() => void) | null; rawTo: string | null; run: RunHandlers;
}) {
  const head = runHeadOf(item, steps);
  return (
    <RunBlock {...head} live={item.entry.live} open={open} onToggle={() => run.toggle(item.key, open)} steps={steps}
      density={run.density} onOpenPath={run.onOpenPath} onStop={run.onStop} onMore={more} rawTo={rawTo} />
  );
}

function ReadRun({ item, target, reader, open, run }: {
  item: RunItem; target: { ref: RunRef; scope: CoreScope | null }; reader: LineRunReader; open: boolean; run: RunHandlers;
}) {
  const { view, more } = useRunSteps({
    scope: target.scope, pageScope: reader.pageScope, runRef: target.ref, ended: !item.entry.live, open, rawTo: reader.rawTo,
  });
  return <RunRow item={item} steps={view ?? item.entry.runSteps} open={open} more={more} rawTo={view?.rawHref ?? null} run={run} />;
}

/** One Run of the record: a live or 详细 / 完全展开 block opens by default (Main lvView `runItem`). */
function LineRun({ item, run }: { item: RunItem; run: RunHandlers }) {
  const reader = useContext(LineRunReaderContext);
  const open = run.isOpen(item.key, item.entry.live || densityFlags(run.density).autoOpen);
  const target = reader === null ? null : reader.runOf(item.entry.id);
  if (reader === null || target === null) {
    return <RunRow item={item} steps={item.entry.runSteps} open={open} more={null} rawTo={item.entry.runSteps?.rawHref ?? null} run={run} />;
  }
  return <ReadRun item={item} target={target} reader={reader} open={open} run={run} />;
}

const ROW_ICON = { check: 'checklist', query: 'ask', talk: 'talk' } as const;

export type LineRecordProps = RunHandlers & {
  banner: string;
  items: readonly RecordItem[];
  /** Member's lines under the record (重新启用 / 换手 notes). */
  notes?: readonly string[] | undefined;
  /** Member's first block (the continuation brief). */
  top?: ReactNode;
};

/** The line's record as the conversation's rows (`div.thread.lv-thread`, Main:1167-1307); kit.css draws it from the
 * bottom (`column-reverse`), so it opens at its newest rows. */
export function LineRecord({ banner, items, notes, top, ...run }: LineRecordProps) {
  return (
    <div className="thread lv-thread">
      <ReadColumn className="lv-col">
        {banner ? <div className="sys-line lv-note"><Icon name="history" size="sm" /><span>{banner}</span></div> : null}
        {top}
        {items.map((item) => {
          switch (item.kind) {
            case 'day': return <div className="lv-day" key={item.key}>{item.text}</div>;
            case 'sep': return <div className="attempt-sep" key={item.key}>{item.text}</div>;
            case 'mark':
              return (
                <div className="sys-line" key={item.key}>
                  <span className={item.sq} aria-hidden="true"></span><span>{item.text}</span><span className="t">{item.t}</span>
                </div>
              );
            case 'run': return <LineRun key={item.key} item={item} run={run} />;
            case 'row':
              return (
                <div className="lv-row" key={item.key} title={item.title}>
                  <Icon name={ROW_ICON[item.ic]} size="sm" />
                  <span className="lv-rt">{item.parts?.length ? <TextParts parts={item.parts} /> : item.head}
                    {item.word ? <><span className="lv-dot" aria-hidden="true">·</span><span className={item.wordCls}>{item.word}</span></> : null}
                    {item.wake ? <><span className="lv-dot" aria-hidden="true">·</span><span className="lv-w tx-plain">{item.wake}</span></> : null}
                  </span>
                  <span className="t">{item.time}</span>
                </div>
              );
            case 'say': return <div className="lv-msg" key={item.key}><AgentProse text={item.text} from={item.from} time={item.t} /></div>;
            case 'act':
              return (
                <div className="lv-msg" key={item.key}>
                  <div className="msg-user">
                    <div className="bubble">{item.text}</div>
                    <span className="msg-time">{item.t}</span>
                    <span className={'deliv' + (item.rejected ? ' is-rejected' : '')} aria-label={item.label}>
                      <span>直接干预</span><span className="sep">·</span>
                      {item.track.map((step, index) => (
                        <Fragment key={step.word}>
                          {index > 0 ? <span className="sep">→</span> : null}
                          <span className={step.on ? 'on' : ''}>{step.word}</span>
                        </Fragment>
                      ))}
                    </span>
                    <p className="pnote">{item.note}</p>
                  </div>
                  {item.reply ? <AgentProse text={item.reply} /> : null}
                </div>
              );
          }
        })}
        {notes?.map((note, index) => <div className="sys-line" key={String(index)}>{note}</div>)}
      </ReadColumn>
    </div>
  );
}
