import type { MainQuote } from '../../view-model/main.js';
import { QuoteRef } from './QuoteRef.js';

export type UserBubbleProps = {
  text: string;
  /** Shown on hover (`.msg-time`). */
  time: string;
  /** The files the message quoted, drawn before its words. */
  quotes?: ReadonlyArray<MainQuote> | undefined;
  /**
   * M1: where the request went (交给 秘书 2). With `onGo` it opens that line (its row is on the rail); without, the
   * words stay plain (Main:557-558).
   */
  to?: { label: string; onGo?: (() => void) | undefined } | null | undefined;
};

/** Your message (kit.css `.msg-user`): the raised bubble on the right, its time, and where it went. */
export function UserBubble({ text, time, quotes = [], to }: UserBubbleProps) {
  return (
    <div className="msg-user">
      <div className="bubble">
        {quotes.map((quote, index) => <QuoteRef key={String(index) + quote.path} quote={quote} />)}
        {text}
      </div>
      <span className="msg-time">{time}</span>
      {to && to.onGo ? (
        <button className="btn-text plink" type="button" onClick={to.onGo} title="打开这条秘书线">{to.label}</button>
      ) : null}
      {to && !to.onGo ? <span className="msg-from">{to.label}</span> : null}
    </div>
  );
}
