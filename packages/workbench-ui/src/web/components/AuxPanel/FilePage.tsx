import { useId, useState, type MouseEvent, type SyntheticEvent } from 'react';
import type { AuxFilePage } from '../../view-model/aux-panel.js';

/** A quote for the draft: a line range (`a`/`b`) or the whole file (null); a dirty page quotes its draft. */
export type FileQuote = { path: string; a: number | null; b: number | null; snip: string; snap: boolean; snapText?: string };

/** The save's state: in flight, its failure text, or the disk changed after the read (`source_stale`). */
export type FileWriteState = { busy?: boolean; error?: string; conflict?: boolean };

export type FilePageProps = {
  path: string;
  /** The last `files/read` of this path; null when it is not read yet or failed. */
  file: AuxFilePage | null;
  /** Why there is no file: the read's failure text, or 文件不在了. */
  readNote: string;
  draft: string | undefined;
  /** The last thing done to the page after the read: saved, or reloaded from the disk. */
  after: 'saved' | 'reloaded' | null;
  write: FileWriteState;
  /** Quotes of this file already in the draft. */
  quoted: number;
  on: {
    edit(text: string): void; save(): void; overwrite(): void; reload(): void; compare(): void; dismiss(): void;
    /** Unset: the page has no draft to quote into (Decide), so there is no quote button (lead 12-01). */
    quote?: ((q: FileQuote) => void) | undefined;
  };
};

type Sel = { anchor: number; a: number; b: number };

const selectedText = (a: number, b: number) => (a === b ? '已选第 ' + a + ' 行' : '已选第 ' + a + '–' + b + ' 行');

/**
 * A file page (Plan.dc.html:1401 = Done.dc.html:1320, the newest copy: save failure, 仍然保存 busy, read note, the
 * quote button's off state and tip): view or edit, select lines by their numbers (Shift for a range), quote them
 * into the draft, save; a save the disk has overtaken draws the conflict bar.
 */
export function FilePage({ path, file, readNote, draft, after, write, quoted, on }: FilePageProps) {
  const [wrap, setWrap] = useState(true);
  const [editing, setEditing] = useState(false);
  /* one per page: two panes can edit a file each */
  const editId = useId();
  const [sel, setSel] = useState<Sel | null>(null);
  const known = file !== null;
  const dirty = draft !== undefined;
  const lines = draft !== undefined ? draft.split('\n') : file?.lines ?? [];
  const busy = write.busy === true;
  const conflict = known && write.conflict === true;
  const saveOff = !dirty || !known || busy || conflict;
  const isEditing = editing && known;

  const pick = (no: number) => (event: MouseEvent) => {
    if (event.shiftKey && sel !== null) setSel({ anchor: sel.anchor, a: Math.min(sel.anchor, no), b: Math.max(sel.anchor, no) });
    else if (sel !== null && sel.a === no && sel.b === no) setSel(null);
    else setSel({ anchor: no, a: no, b: no });
  };
  const onSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const t = event.currentTarget;
    if (t.selectionStart === t.selectionEnd) return;
    const a = t.value.slice(0, t.selectionStart).split('\n').length;
    const b = t.value.slice(0, Math.max(t.selectionStart, t.selectionEnd - 1)).split('\n').length;
    setSel({ anchor: a, a, b });
  };
  /* the first non-blank line of the range, cut to 56 characters */
  const snippet = (a: number, b: number) => {
    const t = (lines.slice(a - 1, b).find((x) => x.trim() !== '') ?? '').trim();
    return t.length > 56 ? t.slice(0, 55) + '…' : t;
  };
  const quote = () => {
    if (!known || on.quote === undefined) return;
    const q: FileQuote = sel !== null
      ? { path, a: sel.a, b: sel.b, snip: snippet(sel.a, sel.b), snap: dirty }
      : { path, a: null, b: null, snip: snippet(1, lines.length), snap: dirty };
    if (dirty) q.snapText = sel !== null ? lines.slice(sel.a - 1, sel.b).join('\n') : draft;
    on.quote(q);
    setSel(null);
  };
  const state = !known ? '' : dirty ? '未保存的修改' : after === 'saved' ? '已保存' : after === 'reloaded' ? '已重新载入' : '载入于 ' + file.readAtText;
  const barText = sel !== null ? selectedText(sel.a, sel.b) + (dirty ? '（未保存，引用的是草稿快照）' : '')
    : quoted > 0 ? '已引用到草稿（' + quoted + ' 条），还没有发送'
      : known ? (isEditing ? (on.quote === undefined ? '' : '在编辑框里选中几行，再引用') : '点行号选中一行，按住 Shift 再点一行选中一段') : '';

  return (
    <div className="fpage">
      <div className="fp-head">
        <span className="fp-path" title={path}>
          {path.split('/').map((x, k, a) => <span key={k}>{k < a.length - 1 ? x + '/' : x}</span>)}
        </span>
        <span className={'fp-state' + (dirty ? ' tx-waiting' : '')}>{state}</span>
        {known ? (
          <span className="fp-acts">
            <button className="btn btn-sm" type="button" onClick={() => setEditing(!editing)}>{isEditing ? '查看' : '编辑'}</button>
            <button className={'btn btn-sm btn-line' + (saveOff ? ' is-off' : '')} type="button" aria-disabled={saveOff}
              onClick={() => { if (!saveOff) on.save(); }}>保存</button>
            {write.error ? <span className="tx-failed" role="alert">{write.error}</span> : null}
          </span>
        ) : null}
      </div>
      {conflict ? (
        <div className="fp-note" role="alert">
          <p><span className="tx-decide">文件在磁盘上改过了</span>：磁盘内容在你读取后有了更新。保存会覆盖它的改动。</p>
          <div className="acts">
            <button className="btn btn-sm btn-line" type="button" onClick={() => { if (!busy) { setSel(null); on.reload(); } }}>重新载入</button>
            <button className="btn btn-sm btn-line" type="button" onClick={on.compare}>比较</button>
            <button className={'btn btn-sm btn-line' + (busy ? ' is-off' : '')} type="button" aria-disabled={busy}
              onClick={() => { if (!busy) on.overwrite(); }}>仍然保存</button>
            <button className="btn btn-sm" type="button" onClick={() => { if (!busy) on.dismiss(); }}>先不保存</button>
          </div>
        </div>
      ) : null}
      {isEditing ? (
        <div className="fcode is-edit">
          <label className="sr-only" htmlFor={editId}>编辑 {path.split('/').pop()}</label>
          <textarea id={editId} className="fedit" spellCheck={false} value={lines.join('\n')}
            onChange={(event) => on.edit(event.target.value)} onSelect={onSelect} />
        </div>
      ) : (
        <div className={wrap ? 'fcode is-wrap' : 'fcode'} aria-label="文件内容">
          {readNote !== '' ? <p className="pnote">{readNote}</p> : null}
          {known ? lines.map((text, k) => {
            const no = k + 1;
            const on2 = sel !== null && no >= sel.a && no <= sel.b;
            return (
              <div key={no} className={'fl' + (on2 ? ' is-sel' : '')}>
                <button className="fl-n" type="button" onClick={pick(no)} aria-label={'选中第 ' + no + ' 行；按住 Shift 再点一行，选中一段'}>{no}</button>
                <span className="fl-t">{text}</span>
              </div>
            );
          }) : null}
        </div>
      )}
      <div className="fp-bar">
        {!isEditing && <button className="btn btn-sm" type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{wrap ? '取消换行' : '自动换行'}</button>}
        <span className="t">{barText}</span>
        {sel !== null ? <button className="btn btn-sm" type="button" onClick={() => setSel(null)}>清除选择</button> : null}
        {on.quote === undefined ? null : (
          <button className={'btn btn-sm btn-line' + (known ? '' : ' is-off')} type="button" aria-disabled={!known}
            title={known ? '加入当前草稿' : '读到文件后可以引用'} onClick={quote}>{sel !== null ? '引用到草稿' : '把整个文件引用到草稿'}</button>
        )}
      </div>
    </div>
  );
}
