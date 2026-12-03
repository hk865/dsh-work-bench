import { marked, type MarkedToken, type Token } from 'marked';
import { Fragment, useMemo, type ReactNode } from 'react';
import { MARKDOWN_OPTIONS, wordsOf } from './Markdown.js';

/** One block or inline token flattened to a line: bold and inline code stay, everything else is its words. */
function flatOf(tokens: readonly Token[], key: string): ReactNode[] {
  const out: ReactNode[] = [];
  tokens.forEach((raw, at) => {
    const token = raw as MarkedToken;
    const k = key + '.' + String(at);
    switch (token.type) {
      case 'strong': out.push(<strong key={k}>{flatOf(token.tokens, k)}</strong>); return;
      case 'codespan': out.push(<code key={k}>{token.text}</code>); return;
      case 'list': token.items.forEach((item, i) => { if (i > 0) out.push(' · '); out.push(...flatOf(item.tokens, k + ':' + String(i))); }); return;
      case 'table': out.push(token.header.map((cell) => cell.text).join(' · ')); return;
      case 'paragraph': case 'heading': case 'blockquote': case 'em': case 'del': case 'link':
        out.push(<Fragment key={k}>{flatOf(token.tokens, k)}</Fragment>); return;
      case 'text': out.push(token.tokens === undefined ? wordsOf(token.text) : <Fragment key={k}>{flatOf(token.tokens, k)}</Fragment>); return;
      case 'br': out.push(' '); return;
      case 'code': case 'html': case 'escape': case 'image': out.push(token.text); return;
      default: return; // space, hr, def, checkbox
    }
  });
  return out;
}

/** A short place (a card or row title, a rail sub-row; polish.md): inline code and bold only, block marks dropped, a
 * list joined with “ · ”, one line ending in an ellipsis; `wrap`: a title shown whole on as many lines as it takes (a
 * node detail's, polish 121-178 package 3). */
export function InlineText({ text, className, wrap = false }: { text: string; className?: string; wrap?: boolean }) {
  /* a rail redrawn on every read draws the same names; each is lexed once */
  const parts = useMemo(() => marked.lexer(text, MARKDOWN_OPTIONS).filter((token) => token.type !== 'space')
    .flatMap((block, at) => [...(at > 0 ? [' '] : []), ...flatOf([block], String(at))]), [text]);
  return <span className={'md-inline' + (wrap ? '' : ' ellipsis') + (className === undefined ? '' : ' ' + className)}>{parts}</span>;
}
