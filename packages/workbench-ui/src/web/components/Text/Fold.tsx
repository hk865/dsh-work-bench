import { useState, type CSSProperties, type ReactNode } from 'react';
import { Button } from '../Button/index.js';
import { useBoxSize } from '../SplitHandle/index.js';

/**
 * A long field folded to its first `lines` lines with 展开 / 收起 (polish 121-178 第 3 包: a node detail's 目标原文 and 语义,
 * two lines; 第 4 包: a decision card's 详情 rows, about four). The button is there only while something is cut, measured
 * again whenever the box changes size (a side or a pane dragged narrower cuts what fitted). What is cut is clipped, not
 * scrolled (rule 2), and the focus going into it opens it, so the keyboard never stops on what cannot be seen.
 */
export function Fold({ lines, children }: { lines: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [box, watchBox] = useBoxSize();
  const [body, watchBody] = useBoxSize();
  const over = box !== null && body !== null && body.h > box.h + 1;
  return (
    <>
      <div ref={watchBox} className={'fold' + (open ? ' is-open' : '')} style={{ '--fold-lines': lines } as CSSProperties}
        onFocus={() => { if (!open && over) setOpen(true); }}>
        <div ref={watchBody}>{children}</div>
      </div>
      {over || open ? <Button kind="text" className="fold-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}</Button> : null}
    </>
  );
}
