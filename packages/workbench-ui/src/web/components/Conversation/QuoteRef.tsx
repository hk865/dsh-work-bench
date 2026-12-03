import { useState } from 'react';
import type { MainQuote } from '../../view-model/main.js';
import { Icon } from '../Icon/index.js';

/** Which lines a quote took (Main `bqItems`, Main:3293): the whole file, one line, or a range. */
export function quoteLinesText(quote: Pick<MainQuote, 'a' | 'b'>): string {
  if (quote.a === null) return '整个文件';
  return quote.a === quote.b ? '第 ' + String(quote.a) + ' 行' : '第 ' + String(quote.a) + '–' + String(quote.b) + ' 行';
}

/**
 * One sent file quote at the top of your bubble (`span.bq`, Main:555; styles in `conversation.css`): its path and
 * lines, 草稿快照 when it was an unsaved draft. A quote that kept its text folds open under the reference line on a
 * click; one without text is a plain line. Open or shut is this quote's own state.
 */
export function QuoteRef({ quote }: { quote: MainQuote }) {
  const [open, setOpen] = useState(false);
  const shown = open && quote.text !== '';
  const inner = (
    <>
      <span className="bq-path">{quote.path}</span>
      <span>{quoteLinesText(quote)}</span>
      {quote.snap ? <span className="cq-snap">草稿快照</span> : null}
    </>
  );
  return (
    <span className="bq">
      {quote.text !== '' ? (
        <button className="bq-ref" type="button" aria-expanded={shown} onClick={() => setOpen(!shown)}
          title={shown ? '收起引用的内容' : '展开引用的内容' + (quote.snap ? '（发送时的草稿快照）' : '')}>
          <Icon name="chevRight" size="xs" className={'chev' + (shown ? ' is-open' : '')} />
          {inner}
        </button>
      ) : (
        <span className="bq-ref"><Icon name="file" size="xs" />{inner}</span>
      )}
      {shown ? <span className="bq-text">{quote.text}</span> : null}
    </span>
  );
}
