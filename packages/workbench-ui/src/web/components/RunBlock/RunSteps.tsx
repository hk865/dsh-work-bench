import type { MouseEvent } from 'react';
import type { MainRunStepStop, MainRunSteps } from '../../view-model/main.js';
import { Icon, type IconName } from '../Icon/index.js';
import { Markdown } from '../Text/index.js';
import { densityFlags, stepRowsOf, type Density } from './run-steps.js';

const STEP_ICON: Record<MainRunSteps['steps'][number]['ic'], IconName> = {
  think: 'think', file: 'file', edit: 'edit', cmd: 'cmd', int: 'intervene',
};

export type RunStepsProps = {
  steps: MainRunSteps;
  /** The Run is still going: a live step without its own meta says 进行中, else 停在安全点. */
  live: boolean;
  density: Density;
  /** failKey → the failed Query stop's words; they stay until the next click on that 停止 (Main:8701). */
  stopFailures?: Readonly<Record<string, string>> | undefined;
  /** A1: a read step's path opens that file in the auxiliary panel. */
  onOpenPath(path: string): void;
  /** A8: the running command's 停止 (a Work Run's opens the line's cancel card; a Query round stops itself). */
  onStop(stop: MainRunStepStop, failKey: string, opener: HTMLElement): void;
};

/** The step rows of one Run (`div.step` each, Main:1221-1234): icon, verb, object, meta or `+a −d`, 停止, detail. */
export function RunSteps({ steps, live, density, stopFailures = {}, onOpenPath, onStop }: RunStepsProps) {
  const { showThink, full } = densityFlags(density);
  return (
    <>
      {stepRowsOf(steps, live, showThink, full, stopFailures).map((row) => (
        <div className={row.cls} key={row.key}>
          <Icon name={STEP_ICON[row.ic]} size="sm" />
          <span className="step-verb">{row.verb}</span><span className="step-dot">·</span>
          {row.link
            ? <button className={row.objCls + ' is-link'} type="button" onClick={() => onOpenPath(row.obj)} title="在辅助区打开这个文件">{row.obj}</button>
            : <span className={row.objCls}>{row.obj}</span>}
          {row.meta ? <span className="step-meta">{row.meta}</span> : null}
          {row.diff ? <span className="step-meta"><span className="add">{row.diff.add}</span> <span className="del">{row.diff.del}</span></span> : null}
          {row.stop ? (
            <button className="btn btn-sm btn-line" type="button" title="取消这次运行"
              onClick={(event: MouseEvent<HTMLButtonElement>) => { if (row.stop) onStop(row.stop, row.failKey, event.currentTarget); }}>停止</button>
          ) : null}
          {row.stopFail ? <> <span className="tx-failed">{row.stopFail}</span></> : null}
          {row.detail ? <div className={row.detCls}>{row.prose ? <Markdown text={row.detail} className="" /> : row.detail}</div> : null}
        </div>
      ))}
    </>
  );
}
