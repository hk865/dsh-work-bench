import type { KeyboardEvent } from 'react';
import { Button } from '../../components/Button/index.js';
import { SearchField } from '../../components/SearchField/index.js';

export type AttnItem = { key: string; name: string; word: string; sq: string; on: boolean; title: string; go(): void };
export type FindBarProps = {
  q: string; note: string; clearLabel: string | null;
  attn: { label: string; now: boolean; items: AttnItem[] };
  list: { label: string; rows: Array<{ id: string; name: string; sq: string; path: string }>; more: string } | null;
  on: { q(text: string): void; enter(): void; clear(): void; pick(id: string): void };
};

/** 查找 + 需要关注 and the found rows (TaskMap.dc.html:116-156), on the DAG and the 大纲. */
export function FindBar({ q, note, clearLabel, attn, list, on }: FindBarProps) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') on.enter();
    /* ruling 12: the first Esc clears the words and the marks (the results fold away); on an empty field it leaves */
    if (event.key === 'Escape' && clearLabel !== null) { event.preventDefault(); on.clear(); }
  };
  return (
    <>
      <div className="tm-tools">
        <div className="tm-find">
          <SearchField placeholder="查找任务" value={q} note={note || null} onChange={on.q} onKeyDown={keyDown} />
          {clearLabel !== null ? <Button kind="icon" size="xs" icon="close" onClick={on.clear} aria-label={clearLabel} /> : null}
        </div>
        <div className={'tm-attn' + (attn.now ? '' : ' is-now')} role="group" aria-label={attn.label}>
          <span>{attn.label}</span>
          {attn.items.map((a) => (
            <button key={a.key} className={'tm-ai' + (a.on ? ' is-on' : '')} type="button" onClick={a.go} aria-pressed={a.on} title={a.name + ' · ' + a.title}>
              <span className={a.sq} aria-hidden="true"></span>
              <span className="nm">{a.name}</span>
              <span className="w">{a.word}</span>
            </button>
          ))}
          {attn.items.length === 0 ? <span>现在没有需要你决定、失败或受阻的任务。</span> : null}
        </div>
      </div>
      {list ? (
        <div className="qlist" aria-label={list.label}>
          {list.rows.map((h) => (
            <button key={h.id} className="qrow" type="button" onClick={() => on.pick(h.id)}>
              <span className={h.sq} aria-hidden="true"></span>
              <span className="qname">{h.name}</span>
              <span className="qpath">{h.path}</span>
            </button>
          ))}
          {list.more ? <span className="qmore">{list.more}</span> : null}
        </div>
      ) : null}
    </>
  );
}
