import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { PANE_MIN, PANE_MIN_H } from '../AppShell/index.js';

export type PaneHandleProps = {
  /** v: a vertical line dragged sideways; h: a horizontal one dragged up and down. */
  dir: 'v' | 'h';
  area: string;
  label: string;
  /** The split as a fraction of the area, and the room it has between its neighbours. */
  value: number;
  bounds: readonly [number, number];
  /** The area's length along the drag in the 13px design's px, measured when a drag or key starts. */
  measure(): number;
  scale: number;
  /** A new split; null goes back to the layout's default. */
  onChange(value: number | null): void;
  /** A side dragged below the smallest pane (0 before the line, 1 after it): its pane folds into the right strip. */
  onFold(side: 0 | 1): void;
  onDragging(dragging: boolean): void;
};

/**
 * A divider between panes (layout 121-176): the shell's divider look (kit.css §15.1) in the area's grid. Drag it with
 * the primary button, or focus it and use the arrows (16px, 64px with Shift; ← → on a vertical one, ↑ ↓ on a horizontal
 * one) and Home (back to the default); a double click also goes back. It only resizes: a side taken below the smallest
 * pane (320 wide, 160 high) folds that pane into the right strip, the split goes back to where the drag began, and the
 * drag ends.
 */
export function PaneHandle({ dir, area, label, value, bounds, measure, scale, onChange, onFold, onDragging }: PaneHandleProps) {
  const [drag, setDrag] = useState<{ at: number; value: number; length: number } | null>(null);
  const least = dir === 'v' ? PANE_MIN : PANE_MIN_H;
  const live = useRef({ dragging: false, onDragging });
  live.current = { dragging: drag !== null, onDragging };
  /* a fold can take this divider away mid-drag: the area must not stay in its dragging look */
  useEffect(() => () => { if (live.current.dragging) live.current.onDragging(false); }, []);
  const pos = (event: PointerEvent<HTMLDivElement>) => (dir === 'v' ? event.clientX : event.clientY);
  /** Takes the split to `next`, or folds the side it took below the smallest pane; true when it folded. */
  const go = (next: number, length: number, start: number): boolean => {
    const [lo, hi] = bounds;
    if ((next - lo) * length < least || (hi - next) * length < least) {
      if (start !== value) onChange(start);
      onFold((next - lo) * length < least ? 0 : 1);
      return true;
    }
    onChange(next);
    return false;
  };
  const end = () => {
    setDrag(null);
    onDragging(false);
  };
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ at: pos(event), value, length: measure() });
    onDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    if (go(drag.value + (pos(event) - drag.at) / scale / drag.length, drag.length, drag.value)) end();
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const back = dir === 'v' ? 'ArrowLeft' : 'ArrowUp';
    const on = dir === 'v' ? 'ArrowRight' : 'ArrowDown';
    if (event.key === 'Home') {
      event.preventDefault();
      onChange(null);
      return;
    }
    if (event.key !== back && event.key !== on) return;
    event.preventDefault();
    const length = measure();
    const step = (event.shiftKey ? 64 : 16) / length;
    go(value + (event.key === on ? step : -step), length, value);
  };
  return (
    <div
      className={'split-handle pane-handle is-' + dir + (drag ? ' is-drag' : '')}
      style={{ gridArea: area }}
      role="separator"
      aria-orientation={dir === 'v' ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round((value - bounds[0]) / (bounds[1] - bounds[0]) * 100)}
      tabIndex={0}
      title={'拖动或用方向键调整大小，拖到 ' + String(least) + ' 以下这一侧收进右边条；双击恢复'}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => { if (drag !== null) end(); }}
      onPointerCancel={() => { if (drag !== null) end(); }}
      onKeyDown={key}
      onDoubleClick={() => onChange(null)}
    ></div>
  );
}
