import { marked, type MarkedToken, type Token } from 'marked';
import { Fragment, useMemo, type ReactNode } from 'react';
import { Code } from './Code.js';

/** GitHub-comment Markdown: one newline is a break (polish.md). */
export const MARKDOWN_OPTIONS = { gfm: true, breaks: true } as const;

/** Only an explicit http(s) destination keeps an href (old `src/ui/markdown.ts` safeHref; polish.md drops mailto). A
 * control character disqualifies it, and an entity- or case-obfuscated scheme does not start with either prefix. */
function safeHref(href: string): string | null {
  for (const character of href) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return href.startsWith('https://') || href.startsWith('http://') ? href : null;
}

/** The named entities an escaper writes; marked decodes the numeric ones itself and leaves these as written, which the
 * old HTML output let the browser decode. */
const ENTITY: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

/** Words of a text token with the named entities read as their characters. */
export function wordsOf(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ENTITY[name]!);
}

/** marked's tokens as React elements, never HTML: raw HTML stays text, an image is its words, a heading is one bold
 * line of the same size (one page, three font sizes at most). */
function nodesOf(tokens: readonly Token[]): ReactNode[] {
  return tokens.map((raw, key) => {
    const token = raw as MarkedToken;
    switch (token.type) {
      case 'paragraph': return <p key={key}>{nodesOf(token.tokens)}</p>;
      case 'heading': return <p key={key} className="md-h">{nodesOf(token.tokens)}</p>;
      case 'list': {
        const items = token.items.map((item, at) => <li key={at}>{nodesOf(item.tokens)}</li>);
        return token.ordered ? <ol key={key} start={token.start === '' ? undefined : token.start}>{items}</ol> : <ul key={key}>{items}</ul>;
      }
      case 'blockquote': return <blockquote key={key}>{nodesOf(token.tokens)}</blockquote>;
      case 'code': return <Code key={key} text={token.text} lang={token.lang?.match(/\S+/)?.[0]} block />;
      case 'table': return (
        <div key={key} className="md-table">
          <table>
            <thead><tr>{token.header.map((cell, at) => <th key={at}>{nodesOf(cell.tokens)}</th>)}</tr></thead>
            <tbody>{token.rows.map((row, at) => <tr key={at}>{row.map((cell, i) => <td key={i}>{nodesOf(cell.tokens)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      case 'hr': return <hr key={key} />;
      case 'strong': return <strong key={key}>{nodesOf(token.tokens)}</strong>;
      case 'em': return <em key={key}>{nodesOf(token.tokens)}</em>;
      case 'del': return <del key={key}>{nodesOf(token.tokens)}</del>;
      case 'codespan': return <code key={key}>{token.text}</code>;
      case 'br': return <br key={key} />;
      case 'link': {
        const href = safeHref(token.href);
        const label = nodesOf(token.tokens);
        return href === null ? <Fragment key={key}>{label}</Fragment>
          : <a key={key} href={href} title={token.title ?? undefined} target="_blank" rel="noreferrer noopener">{label}</a>;
      }
      case 'image': return <span key={key} className="md-image">{token.text}</span>;
      case 'checkbox': return <Fragment key={key}>{token.checked ? '[x] ' : '[ ] '}</Fragment>;
      case 'text': return <Fragment key={key}>{token.tokens === undefined ? wordsOf(token.text) : nodesOf(token.tokens)}</Fragment>;
      case 'html': return token.block ? <p key={key}>{token.text}</p> : <Fragment key={key}>{token.text}</Fragment>;
      case 'escape': return <Fragment key={key}>{token.text}</Fragment>;
      default: return null; // space, def
    }
  });
}

/** Text an agent wrote (polish.md “文字件”): marked's lexer turned into React elements, never innerHTML. `className`
 * sets the type size (kit `.prose` for an answer; empty inside a step detail, which has its own). */
export function Markdown({ text, className = 'prose' }: { text: string; className?: string }) {
  /* a long thread re-renders often; the same text is lexed once */
  const nodes = useMemo(() => nodesOf(marked.lexer(text, MARKDOWN_OPTIONS)), [text]);
  return <div className={'md' + (className === '' ? '' : ' ' + className)}>{nodes}</div>;
}
