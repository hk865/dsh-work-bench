import type { KeyboardEvent } from 'react';
import { Button } from '../Button/index.js';
import { SearchField } from '../SearchField/index.js';

/** One hit; without `onGo` a plain row that is not on the map (a conflict's file the architecture does not hold). */
export type MapSearchResult = { key: string; sq: string; name: string; path: string; onGo?: (() => void) | undefined };

export type MapSearchProps = {
  placeholder: string;
  value: string;
  /** n 个，在 …; 没有匹配; or another note beside the field. */
  note: string | null;
  onChange(value: string): void;
  /** Enter: go to the first hit. */
  onEnter(): void;
  /** 清除查找 is offered (a search, or Goals' conflict hits). */
  clearable: boolean;
  onClear(): void;
  /** Extra classes on the field (`ov-search`). */
  className?: string | undefined;
};

/**
 * The map's search field and its clear button (Main.dc.html:1429-1441). Esc (lead ruling 12, `SearchField`): the
 * first press clears the words, which also folds the results; a press on an empty field leaves it.
 */
export function MapSearch({ placeholder, value, note, onChange, onEnter, clearable, onClear, className }: MapSearchProps) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === 'Enter') onEnter(); };
  return (
    <>
      <SearchField placeholder={placeholder} value={value} note={note} onChange={onChange} onKeyDown={keyDown} className={className} />
      {clearable ? <Button kind="icon" size="xs" icon="close" onClick={onClear} aria-label="清除查找" title="清除查找" /> : null}
    </>
  );
}

/** A conflict card's files on an architecture map (polish 121-178 package 3): the note counts the card's files and,
 * when the map lacks some, how many it holds; the ones it lacks are plain rows. */
export function conflictRows(files: readonly string[], onMap: (path: string) => boolean): { note: string; off: MapSearchResult[] } {
  const off = files.filter((path) => !onMap(path));
  return {
    note: '两个目标都要改 ' + String(files.length) + ' 个文件' + (off.length > 0 ? '，图上找到 ' + String(files.length - off.length) + ' 个' : ''),
    off: off.map((path) => ({ key: 'off:' + path, sq: 'sq z8 s-none', name: path, path: '不在架构图里' })),
  };
}

/** The hits under the toolbar (≤ 6 rows, Main.dc.html:1456-1467) and how many more stay lit on the map. */
export function MapSearchResults({ rows, more }: { rows: readonly MapSearchResult[]; more: string }) {
  if (rows.length === 0) return null;
  return (
    <div className="qlist" aria-label="查找结果">
      {rows.map((h) => {
        const body = <><span className={h.sq} aria-hidden="true" /><span className="qname">{h.name}</span><span className="qpath">{h.path}</span></>;
        return h.onGo ? <button key={h.key} className="qrow" type="button" onClick={h.onGo}>{body}</button>
          : <p key={h.key} className="qrow is-plain">{body}</p>;
      })}
      {more !== '' ? <span className="qmore">{more}</span> : null}
    </div>
  );
}
