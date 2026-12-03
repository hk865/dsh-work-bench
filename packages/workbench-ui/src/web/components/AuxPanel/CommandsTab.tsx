import type { ReactNode } from 'react';
import type { CommandRowView } from './views.js';

/** 命令 (Main.dc.html:1916-1936): the note line and the rows (`CommandRow`, one per installed check). */
export function CommandsTab({ note, children }: { note: string; children: ReactNode }) {
  return (
    <>
      <p className="pnote fnote">{note}</p>
      <div className="pbody"><div className="cmds">{children}</div></div>
    </>
  );
}

export type CommandRowProps = { row: CommandRowView; on: { run(): void; cancel(): void; toggle(): void } };

/** One check: run (再运行), cancel while it runs, its state word, and its output folded or shown. */
export function CommandRow({ row, on }: CommandRowProps) {
  return (
    <div className="cmd">
      <span className="cmd-name">{row.name}</span>
      <span className="cmd-acts">
        {row.canRun ? (
          <button className={'btn btn-sm btn-line' + (row.runOff ? ' is-off' : '')} type="button" aria-disabled={row.runOff}
            title={row.runTip === '' ? undefined : row.runTip} onClick={() => { if (!row.runOff) on.run(); }}>{row.runLabel}</button>
        ) : null}
        {row.canCancel ? (
          <button className={'btn btn-sm btn-line' + (row.stopBusy ? ' is-off' : '')} type="button" aria-disabled={row.stopBusy}
            onClick={() => { if (!row.stopBusy) on.cancel(); }}>取消</button>
        ) : null}
        {row.error !== '' ? <span className="tx-failed" role="alert">{row.error}</span> : null}
        {row.hasOut ? <button className="btn btn-sm" type="button" onClick={on.toggle} aria-expanded={row.shown}>{row.toggleLabel}</button> : null}
      </span>
      <span className="cmd-line" title={row.line}>{row.line}</span>
      <span className="cmd-st"><span className={row.dot} aria-hidden="true" />{row.word}</span>
      {row.shown ? <div className="cmd-out">{row.out}</div> : null}
      {row.kept ? <span className="cmd-kept">{row.keptText}</span> : null}
    </div>
  );
}
