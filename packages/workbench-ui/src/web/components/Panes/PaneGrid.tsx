import { useRef, useState, type ReactNode } from 'react';
import { paneGridOf, paneHandlesOf, splitBoundsOf, type PaneLayout } from '../AppShell/index.js';
import { PaneHandle } from './PaneHandle.js';
import './panes.css';

export type PaneGridProps = {
  /** The layout on screen (the chosen one, or what a fold stepped it down to). */
  layout: PaneLayout;
  splits: readonly number[];
  /** The panes' names in cell order (窗格 1 …), for the dividers' labels. */
  names: readonly string[];
  scale: number;
  /** More than one pane on screen: the pane that takes new tabs is marked. */
  multi: boolean;
  /** The panes in cell order (each a `Pane`). */
  children: ReactNode;
  onSplit(split: number, value: number | null): void;
  /** The pane in this cell was dragged below the smallest width. */
  onFold(cell: number): void;
};

/** Until the area has a box (a page not laid out), a divider measures it as this long. */
const UNMEASURED = { v: 960, h: 720 } as const;

/**
 * The pane area (layout 121-176): a grid of the layout's cells with a zero-width track for each divider, the splits as
 * `fr` (each layout keeps its own). The dividers only resize; one dragged past the smallest pane folds it.
 */
export function PaneGrid({ layout, splits, names, scale, multi, children, onSplit, onFold }: PaneGridProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<'v' | 'h' | null>(null);
  const list = (cells: readonly number[]) => cells.map((cell) => names[cell] ?? '').join('、');
  return (
    <div ref={ref} className={'panes' + (multi ? ' is-multi' : '') + (dragging === null ? '' : ' is-dragging is-' + dragging)}
      style={paneGridOf(layout, splits)}>
      {children}
      {paneHandlesOf(layout).map((h) => (
        <PaneHandle key={layout + String(h.split)} dir={h.dir} area={h.area} scale={scale}
          label={'调整' + list(h.before) + '和' + list(h.after) + (h.dir === 'v' ? '的宽度' : '的高度')}
          value={splits[h.split] ?? 0.5} bounds={splitBoundsOf(layout, splits, h.split)}
          measure={() => {
            const box = ref.current;
            const length = box === null ? 0 : h.dir === 'v' ? box.clientWidth : box.clientHeight;
            return (length || UNMEASURED[h.dir]) / scale;
          }}
          onChange={(value) => onSplit(h.split, value)}
          onFold={(side) => onFold((side === 0 ? h.before : h.after)[0] ?? 0)}
          onDragging={(on) => setDragging(on ? h.dir : null)} />
      ))}
    </div>
  );
}
