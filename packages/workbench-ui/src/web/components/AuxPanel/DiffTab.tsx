import type { AuxChangedRow } from '../../view-model/aux-panel.js';
import type { DiffRowView } from './views.js';

export type DiffTabProps = {
  files: readonly AuxChangedRow[];
  /** The row shown (Git ↔ 工作区); null while comparing the disk with a draft. */
  picked: string | null;
  head: string;
  /** Comparing the disk with a draft (the conflict bar's 比较): offer the way back. */
  comparing: boolean;
  /** The file shown in Git ↔ 工作区, offered as its file page. */
  openPath: string | null;
  rows: readonly DiffRowView[];
  note: string;
  on: { pick(path: string): void; backToGit(): void; openFile(path: string): void };
};

/** Diff (Main.dc.html:1938-1961, the five boards alike): the changed files, a head line, the rows or the reason. */
export function DiffTab({ files, picked, head, comparing, openPath, rows, note, on }: DiffTabProps) {
  return (
    <>
      <div className="dfiles" aria-label="改动的文件">
        {files.map((f) => {
          const parts = f.path.split('/');
          return (
            <button key={f.path} className={'frow d0' + (!comparing && picked === f.path ? ' is-on' : '')} type="button"
              onClick={() => on.pick(f.path)} title={f.path}>
              <span className="fname">{parts[parts.length - 1]}</span><span className="fdir">{parts.slice(0, -1).join('/')}</span>
              <span className="fmeta">
                <span className="add">{f.added === null ? '' : '+' + f.added}</span> <span className="del">{f.deleted === null ? '' : '−' + f.deleted}</span>
              </span>
            </button>
          );
        })}
      </div>
      <div className="diff-head">
        <span className="ellipsis">{head}</span>
        {comparing ? <button className="btn-text" type="button" onClick={on.backToGit}>回到 Git ↔ 工作区</button> : null}
        {openPath !== null ? (
          <button className="btn-text" type="button" onClick={() => on.openFile(openPath)} title={'在文件页里打开 ' + openPath}>打开文件</button>
        ) : null}
      </div>
      <div className="pbody diff-body">
        <div className="diff" aria-label="逐行差异">
          {rows.map((d, i) => (d.hunk ? <div key={i} className="dl-hunk">{d.text}</div> : (
            <div key={i} className={d.cls}><span className="n">{d.o}</span><span className="n">{d.n}</span><span className="s">{d.sign}</span><span className="t">{d.text}</span></div>
          )))}
        </div>
        {note !== '' ? <p className="pnote">{note}</p> : null}
      </div>
    </>
  );
}
