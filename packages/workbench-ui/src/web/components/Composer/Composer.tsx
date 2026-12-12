import type { ReactNode } from 'react';
import { keyIs } from '../Help/keys.js';
import { Icon } from '../Icon/index.js';
import { Tip } from '../Tip/index.js';
import {
  ComposerQuote, ComposerRef, ComposerTo, type ComposerQuoteProps, type ComposerRefProps, type ComposerToProps,
} from './ComposerParts.js';

export type ComposerProps = {
  /** The box's id (composer-input, plan-input, ask-input, goals-composer, lv-input) and its hidden label. */
  id: string;
  label: string;
  placeholder: string;
  /** The draft lives with the page (it is kept across opening a line and coming back), never in here. */
  draft: string;
  onDraft(value: string): void;
  /** The line view's way to send (a `ModeSwitch`) and its hover card, in `.lv-mode-row` above everything. */
  modeRow?: ReactNode;
  to?: ComposerToProps | null | undefined;
  reference?: ComposerRefProps | null | undefined;
  quotes?: ReadonlyArray<ComposerQuoteProps & { key: string }> | undefined;
  /**
   * The quiet `.to` words before the send button, in order: the send failure, who it goes to, the quotes' note.
   * An empty string still draws its span (the line view's foot always has one).
   */
  notes?: ReadonlyArray<string> | undefined;
  /** The send failure as the Goals box draws it (Goals:276): its own `.tx-failed` alert after the notes. */
  alert?: string | undefined;
  /** `label` names the round button (发送, or the line view's 问一问 / 发给 …); `off` leaves it pale and inert. */
  send: { label?: string | undefined; off: boolean; onSend(): void };
};

/**
 * The message box (kit.css `.composer`, Main:993-1022, the line view's Main:1323-1365): what it goes to and what it
 * is about, the file quotes taken into the draft, the box, and the foot with its notes and the send button. Every
 * page's box is this one; a page leaves out the parts it does not have.
 */
export function Composer({ id, label, placeholder, draft, onDraft, modeRow, to, reference, quotes = [], notes = [], alert, send }: ComposerProps) {
  const sendLabel = send.label ?? '发送';
  return (
    <div className="composer">
      {modeRow ? <div className="lv-mode-row">{modeRow}</div> : null}
      {to ? <ComposerTo {...to} /> : null}
      {reference ? <ComposerRef {...reference} /> : null}
      {quotes.map(({ key, ...quote }) => <ComposerQuote key={key} {...quote} />)}
      <label className="sr-only" htmlFor={id}>{label}</label>
      <textarea id={id} rows={2} placeholder={placeholder} value={draft} onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          /* Ctrl or ⌘ with Enter sends; Enter alone stays a new line (polish 121-178 第 5 包, ruling 16 reopened) */
          if (!keyIs('send', event.nativeEvent)) return;
          event.preventDefault();
          if (!send.off) send.onSend();
        }}></textarea>
      <div className="composer-foot">
        <span className="to">Ctrl / ⌘ + Enter 发送，Enter 换行</span>
        {notes.map((note, index) => <span className="to" key={index}>{note}</span>)}
        {alert ? <span className="tx-failed" role="alert">{alert}</span> : null}
        <Tip text={sendLabel} keys="send">
          <button className={'send' + (send.off ? ' is-off' : '')} type="button" aria-label={sendLabel}
            aria-disabled={send.off} onClick={() => { if (!send.off) send.onSend(); }}>
            <Icon name="send" size="sm" />
          </button>
        </Tip>
      </div>
    </div>
  );
}
