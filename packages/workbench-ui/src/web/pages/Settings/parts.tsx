/**
 * The settings page's small pieces (page spec §2 “小部件”), drawn with the settings draft's classes
 * (`settings.css`): a group, a block head, the notes list, a text field, the fold button, the saved line and the
 * “已保存，尚未生效 · 重试” pair.
 */
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { Icon } from '../../components/Icon/index.js';
import type { WriteState } from './actions.js';

/** One settings group (`.sx`, `#g-*`): its title and lead line, then its blocks. */
export function Section({ id, title, lead, children }: { id: string; title: string; lead: string; children: ReactNode }) {
  return (
    <section className="sx" id={id} aria-labelledby={id + '-t'}>
      <div className="sx-head">
        <h2 className="sx-title" id={id + '-t'}>{title}</h2>
        <p className="sx-lead">{lead}</p>
      </div>
      {children}
    </section>
  );
}

export function BlockHead({ name, scope }: { name: string; scope: string }) {
  return <div className="blk-head"><span className="blk-name">{name}</span><span className="blk-scope">{scope}</span></div>;
}

export function Notes({ items }: { items: readonly string[] }) {
  return <ul className="blk-notes">{items.map((item) => <li key={item}>{item}</li>)}</ul>;
}

/** 备注 9: Esc in a field only leaves the field; it never reaches the page's Esc (back to the workbench). */
export function blurOnEsc(event: KeyboardEvent<HTMLInputElement>): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.blur();
}

/** A field of the settings draft: `.in` in one of three widths, `.is-bad` when the page refused its value. There is
 *  no Enter submit; only the block's 保存 saves (spec §6). */
export function Field({ width, bad = false, value, label, placeholder, date = false, onChange }: {
  width: 'l' | 'm' | 's'; bad?: boolean; value: string; label: string; placeholder?: string; date?: boolean;
  onChange(value: string): void;
}) {
  return (
    <input className={'in w-' + width + (bad ? ' is-bad' : '')} type={date ? 'date' : 'text'} inputMode={date ? undefined : 'numeric'}
      value={value} placeholder={placeholder} aria-label={label} onChange={(event) => onChange(event.target.value)} onKeyDown={blurOnEsc} />
  );
}

/** The fold under a list (已撤回 n 条, 已撤销 n 条). */
export function Fold({ open, text, onToggle, buttonRef }: { open: boolean; text: string; onToggle(): void; buttonRef?: Ref<HTMLButtonElement> }) {
  return (
    <button ref={buttonRef} className="rl-fold" type="button" aria-expanded={open} onClick={onToggle}>
      <Icon name="chevRight" size="xs" className={'chev' + (open ? ' is-open' : '')} />
      <span>{text}</span>
    </button>
  );
}

/** A row's “已保存，尚未生效” and its 重试, after the row's other words. */
export function RowPending({ state, onRetry }: { state: WriteState; onRetry(): void }) {
  if (state.pending === null) return null;
  return <> <span className="saved">已保存，尚未生效</span> <button className="btn-text" type="button" onClick={onRetry}>重试</button></>;
}

/** A block's saved line: “已保存 HH:MM · …”, or “已保存，尚未生效” and 重试. */
export function SavedLine({ className, state, onRetry }: { className: string; state: WriteState; onRetry(): void }) {
  return (
    <span className={'saved ' + className}>
      {state.saved}
      {state.pending === null ? null : <> 已保存，尚未生效 <button className="btn-text" type="button" onClick={onRetry}>重试</button></>}
    </span>
  );
}

/** A mode button's words, with “ · 默认” on the factory default (表一 4). */
export function withDefault(text: string, isDefault: boolean): ReactNode {
  return <>{text}{isDefault ? <> <span className="t3">· 默认</span></> : null}</>;
}
