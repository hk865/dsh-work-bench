import { useLayoutEffect, useRef, useState } from 'react';

/** A command longer than this many lines is folded (polish.md). */
const COMMAND_LINES = 3;

export type CodeProps = {
  text: string;
  /** A fenced block's language, shown in its bar when given. */
  lang?: string | undefined;
  /** A fenced block the model wrote: scrolls sideways with 换行 and 复制 (old `src/ui/markdown.ts`). Without it the
   * text is a command, check or path: always wrapped, folded past three lines with 展开, and 复制. */
  block?: boolean;
};

/** Commands, checks, paths and code blocks in mono (polish.md “文字件”): a hairline box, never a filled chip. */
export function Code({ text, lang, block = false }: CodeProps) {
  /* a command: unfolded; a block: wrapped */
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  /* a folded command whose wrapped lines still run past three (one long line in a narrow card) */
  const [tall, setTall] = useState(false);
  const shown = useRef<HTMLElement>(null);
  const lines = text.split('\n');
  const many = lines.length > COMMAND_LINES;
  useLayoutEffect(() => {
    const box = shown.current;
    if (block || open || box === null) return undefined;
    const measure = () => setTall(box.scrollHeight > box.clientHeight + 1);
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(box);
    return () => sizes.disconnect();
  }, [text, open, block]);
  const folds = !block && (many || tall);
  const copy = (
    <button className="btn-text" type="button" onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false)); }}
      onBlur={() => setCopied(false)}>{copied ? '已复制' : '复制'}</button>
  );
  return (
    <div className={'code-box' + (block ? ' is-block' : ' is-cmd' + (open ? ' is-open' : '')) + (block && open ? ' is-wrap' : '')}>
      {block ? (
        <div className="code-bar">
          {lang ? <span className="code-lang">{lang}</span> : null}
          {copy}
          <button className="btn-text" type="button" aria-pressed={open} onClick={() => setOpen(!open)}>换行</button>
        </div>
      ) : null}
      <pre><code ref={shown}>{many && !open ? lines.slice(0, COMMAND_LINES).join('\n') : text}</code></pre>
      {block ? null : (
        <div className="code-acts">
          {folds ? (
            <button className="btn-text" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? '收起' : many ? '展开（共 ' + String(lines.length) + ' 行）' : '展开'}
            </button>
          ) : null}
          {copy}
        </div>
      )}
    </div>
  );
}
