import { useState, type KeyboardEvent, type PointerEvent, type SyntheticEvent } from 'react';
import './split-handle.css';

export type SplitHandleProps = {
  /** x: a line between two columns, measuring widths, moved with ← →; y: a line between two rows, measuring heights,
   * moved with ↑ ↓ (the vertical keys act as the horizontal ones). */
  axis: 'x' | 'y';
  /** 1: the value is the size before the line (left of it, above it), so → (↓) makes it larger; −1: the size after it
   * (the right panel, the dock under a conversation), so → (↓) makes it smaller. */
  dir: 1 | -1;
  /** The separator's name: what it adjusts. */
  label: string;
  /** The hover text: how to move it and what a double click does. */
  title: string;
  /** Where it sits (the shell's `for-rail`, `for-panel`…; a page's own class). */
  className?: string | undefined;
  /** The size set by hand, or null for the size the CSS gives. */
  value: number | null;
  /** The parent's size along the axis as last measured, in the page's real px. */
  total: number;
  /** The 字号 scale: `value` and the range are the 13px design's px, a pointer moves real px. */
  scale: number;
  /** The smallest and largest size for a parent this big. */
  range(total: number): readonly [number, number];
  /** The size the CSS gives for a parent this big (what null means). */
  defaultOf(total: number): number;
  onChange(value: number | null): void;
  /** The parent's size, measured with every pointer, key or focus event (a page that watches it itself leaves it out). */
  onMeasure?: ((total: number) => void) | undefined;
  /** A drag begins or ends (the shell's cursor over the whole frame). */
  onDragging?: ((dragging: boolean) => void) | undefined;
  /** The centre's divider: below the smallest width the centre folds into the left strip (layout 121-176). */
  fold?: { off: boolean; set(off: boolean): void } | undefined;
  /** The divider beside the pane area: dragged (or → at the end) past the area's smallest width, the pane beside it
   * folds into the right strip and the width goes back to the drag's start (layout 121-176). */
  spill?: (() => void) | undefined;
  /** Nothing to move (with every pane folded): out of the tab order and unread; it keeps its pointer handlers, so a drag
   * that folded the last pane still ends here. */
  idle?: boolean | undefined;
  /** One of the two edges of a column centred in its box (the reading column): a pointer move of d changes the width
   * by 2d, outwards (the caller gives the start edge `dir` −1); the start edge is the pointer's only (the end edge takes
   * the keys and is the one read out). */
  half?: 'start' | 'end' | undefined;
  /** The box measured: the parent by default; `main`, the centre, for an edge that sits on something narrower than the
   * room it moves in (the reading column's edges, polish 121-178 第 5 包). */
  within?: 'main' | undefined;
};

const clamp = (value: number, [min, max]: readonly [number, number]) => Math.round(Math.max(min, Math.min(max, value)));

/* the horizontal line's ↑ ↓ act as the vertical ones' ← → */
const TURNED: Record<string, string> = { ArrowUp: 'ArrowLeft', ArrowDown: 'ArrowRight', ArrowLeft: '', ArrowRight: '' };

/**
 * A divider (kit.css §15.1, the boards' `axView` dividers, Main:6910-6945), the same for the shell, the dock and the
 * maps (polish 121-178 package 3): drag it with the primary button (the pointer is captured), or focus it and use ← →
 * (16px, 64px with Shift), Home (back to the CSS size), End (the largest size); a double click also goes back. ← and →
 * move the divider, so with `dir` −1 → makes the value smaller. The parent's real size comes with every pointer, key
 * or focus event. The `y` line is the same divider turned: it measures heights and moves with ↑ ↓.
 * A fold: a drag (or ←) below the smallest size folds the centre away and keeps the size it had when the drag began to
 * come back to; dragging out again past the smallest size, →, Home, End or a double click bring it back.
 * A drag or a key starts from the size drawn: a kept size beyond the range (a smaller parent, another layout) is drawn
 * at the range's end.
 * The reading column's edges (polish 121-178 第 5 包) sit on the column and measure the centre (`within: 'main'`);
 * while the column is centred in a wider centre they are its two `half` edges.
 */
export function SplitHandle({
  axis, dir, label, title, className, value, total, scale, range, defaultOf, onChange, onMeasure, onDragging, fold, spill, idle,
  half, within,
}: SplitHandleProps) {
  const [drag, setDrag] = useState<{ x: number; width: number; total: number; value: number | null } | null>(null);
  /* a centred column's edge moves half the width's change */
  const pull = half === undefined ? 1 : 2;
  const quiet = idle || half === 'start';
  const flat = axis === 'y';
  const at = (event: PointerEvent<HTMLDivElement>) => (flat ? event.clientY : event.clientX);
  const measure = (event: SyntheticEvent<HTMLElement>) => {
    const box = within === 'main' ? event.currentTarget.closest('main') : event.currentTarget.parentElement;
    const width = (flat ? box?.clientHeight : box?.clientWidth) || total;
    if (width !== total) onMeasure?.(width);
    return width;
  };
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const width = measure(event);
    setDrag({ x: at(event), width: fold?.off ? 0 : clamp(value ?? defaultOf(width), range(width)), total: width, value });
    onDragging?.(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    const limits = range(drag.total);
    const next = drag.width + dir * pull * (at(event) - drag.x) / scale;
    if (fold !== undefined && next < limits[0]) {
      if (!fold.off) {
        fold.set(true);
        onChange(drag.value);
      }
      return;
    }
    if (spill !== undefined && !fold?.off && (dir > 0 ? next > limits[1] : next < limits[0])) {
      spill();
      onChange(drag.value);
      return;
    }
    if (fold?.off) fold.set(false);
    onChange(clamp(next, limits));
  };
  const up = () => {
    if (drag === null) return;
    setDrag(null);
    onDragging?.(false);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const name = flat ? TURNED[event.key] ?? event.key : event.key;
    const width = measure(event);
    const limits = range(width);
    const now = clamp(value ?? defaultOf(width), limits);
    const step = event.shiftKey ? 64 : 16;
    /* a folded centre comes back first */
    if (fold !== undefined && (fold.off || (name === 'ArrowLeft' && now <= limits[0]))) {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(name)) return;
      event.preventDefault();
      fold.set(name === 'ArrowLeft');
      if (name === 'Home') onChange(null);
      else if (name === 'End') onChange(limits[1]);
      return;
    }
    if (spill !== undefined && name === 'ArrowRight' && (dir > 0 ? now >= limits[1] : now <= limits[0])) {
      event.preventDefault();
      spill();
      return;
    }
    let next: number | null;
    if (name === 'ArrowLeft') next = clamp(now - dir * step, limits);
    else if (name === 'ArrowRight') next = clamp(now + dir * step, limits);
    else if (name === 'Home') next = null;
    else if (name === 'End') next = limits[1];
    else return;
    event.preventDefault();
    onChange(next);
  };
  const [min, max] = range(total);
  return (
    <div
      className={'split-handle' + (className ? ' ' + className : '') + (flat ? ' is-h' : '') + (idle ? ' is-idle' : '')
        + (half === 'start' ? ' is-start' : '') + (drag ? ' is-drag' : '')}
      role="separator"
      aria-orientation={flat ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={fold?.off ? 0 : clamp(value ?? defaultOf(total), [min, max])}
      aria-valuetext={fold?.off ? '已收起' : undefined}
      aria-hidden={quiet || undefined}
      tabIndex={quiet ? -1 : 0}
      title={title}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
      onDoubleClick={() => {
        fold?.set(false);
        onChange(null);
      }}
      onFocus={measure}
    ></div>
  );
}
