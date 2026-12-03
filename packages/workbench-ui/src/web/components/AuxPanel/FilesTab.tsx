import { useState } from 'react';
import type { AuxChangedRow, AuxFileNode } from '../../view-model/aux-panel.js';
import { Icon } from '../Icon/index.js';
import { fileRowsOf, type AuxTabKey } from './views.js';

export type FilesTabProps = {
  /** The read's failure, 不是 git 工作区, or the changed count; empty while the listing is not read. */
  note: string;
  tree: readonly AuxFileNode[];
  changed: readonly AuxChangedRow[];
  /** Open folders by path; the page can open one from outside (a folder link in a node's detail). */
  dirs: Readonly<Record<string, boolean>>;
  current: AuxTabKey;
  on: { toggleDir(path: string): void; openFile(path: string): void };
};

/** 文件 (Main.dc.html:1855-1869): the workspace's folder tree, a changed file with git's counts. */
export function FilesTab({ note, tree, changed, dirs, current, on }: FilesTabProps) {
  const [more, setMore] = useState<Record<string, number>>({});
  const rows = fileRowsOf(tree, dirs, more, changed, current);
  return (
    <>
      <p className="pnote fnote">{note}</p>
      <div className="pbody">
        <div className="ftree" aria-label="工作区文件">
          {rows.map((f) => (
            <button key={f.key} className={f.cls} type="button" aria-expanded={f.ex} title={f.kind === 'more' ? undefined : f.path}
              onClick={() => (f.kind === 'dir' ? on.toggleDir(f.path) : f.kind === 'file' ? on.openFile(f.path)
                : setMore({ ...more, [f.path]: (more[f.path] ?? 0) + 100 }))}>
              {f.kind === 'dir' ? <Icon name="chevRight" size="xs" className="chev" /> : null}
              {f.kind === 'file' ? <span className="fsp" aria-hidden="true" /> : null}
              <span className="fname">{f.name}</span>
              {f.add !== '' ? <span className="fmeta"><span className="add">{f.add}</span> <span className="del">{f.del}</span></span> : null}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
