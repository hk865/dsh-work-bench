import { Link } from 'react-router';
import type { MainRunStepStop, MainRunSteps } from '../../view-model/main.js';
import { Icon } from '../Icon/index.js';
import { RunSteps } from './RunSteps.js';
import type { Density } from './run-steps.js';

export type RunBlockProps = {
  head: string;
  /** The result word after the head's `·` (已完成, 已暂停，可继续 …) and its colour class; empty draws no word. */
  word: string;
  tx: string;
  time: string;
  live: boolean;
  open: boolean;
  onToggle(): void;
  /** Note 2: the steps read is one sentence (`not_started`, `not_entered`, `unknown`, a failed read): the head says
   * it, the block has no chevron, does not open and a click does nothing. */
  sentenceOnly: boolean;
  /** The Run's steps; `null` when its workspace could not be read (no steps, only the counts note). */
  steps: MainRunSteps | null;
  density: Density;
  stopFailures?: Readonly<Record<string, string>> | undefined;
  onOpenPath(path: string): void;
  onStop(stop: MainRunStepStop, failKey: string, opener: HTMLElement): void;
  /** A6: 再看 50 步, only while more steps remain. */
  onMore?: (() => void) | null | undefined;
  /** A7: 看原始记录, only when a think step was cut. */
  rawTo?: string | null | undefined;
  /** The counts line under a block without a steps read (步骤 n · 编辑 m；…). */
  note?: string | undefined;
};

/**
 * One Run of the line's record (`div.lv-it`, Main:1213-1240): the head button (chevron, head · word, time) and, open,
 * its steps with 再看 50 步, 看原始记录 and the note under them.
 */
export function RunBlock({ head, word, tx, time, live, open, onToggle, sentenceOnly, steps, density, stopFailures,
  onOpenPath, onStop, onMore, rawTo, note }: RunBlockProps) {
  const shown = open && !sentenceOnly;
  const hasWord = !sentenceOnly && word !== '';
  return (
    <div className="lv-it">
      <button className={'run lv-run' + (shown ? ' is-open' : '') + (live ? ' is-live' : '')} type="button"
        onClick={sentenceOnly ? undefined : onToggle} aria-expanded={shown} title="" aria-disabled="false">
        {sentenceOnly ? null : <Icon name="chevRight" size="sm" className="chev" />}
        <span className={'lv-rt' + (live ? ' live-tx' : '')}>
          {sentenceOnly && word !== '' ? head + ' · ' + word : head}
          {hasWord ? <><span className="lv-dot" aria-hidden="true">·</span><span className={'lv-w ' + (tx || 'tx-plain')}>{word}</span></> : null}
        </span>
        <span className="t">{time}</span>
      </button>
      {shown ? (
        <div className="steps">
          {steps === null ? null
            : <RunSteps steps={steps} live={live} density={density} stopFailures={stopFailures} onOpenPath={onOpenPath} onStop={onStop} />}
          {onMore ? <button className="btn-text plink" type="button" onClick={onMore}>再看 50 步</button> : null}
          {rawTo ? <Link className="btn-text plink" to={rawTo}>看原始记录</Link> : null}
          {note ? <p className="lv-snote">{note}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
