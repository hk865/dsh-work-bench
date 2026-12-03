import { useRef, useState, type PointerEvent } from 'react';

/** What a press on the canvas leaves alone: the controls (a click, a slider, a divider) and lines of text. */
const NOT_BLANK = 'button, a, input, textarea, select, label, [role="slider"], [role="separator"], p';
/** A press that moves less than this (real px) is a click (polish 121-178 package 3). */
const SLOP = 4;

type Press = { id: number; x: number; y: number; left: number; top: number; moved: boolean };

/**
 * Dragging a map's canvas by its blank space (polish 121-178 package 3, the task map's DAG and the architecture's
 * canvas): the primary button held on a blank spot pans the scroll box under the hand (the cursor is a hand); a press
 * that moves less than 4px stays a click. The wheel is the box's own (Shift: sideways). Spread `bind` on the scroll
 * box; `className` is its cursor.
 */
export function useCanvasPan(): { className: string; bind: Record<'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel', (event: PointerEvent<HTMLElement>) => void> } {
  const press = useRef<Press | null>(null);
  const [panning, setPanning] = useState(false);
  const end = (event: PointerEvent<HTMLElement>) => {
    const was = press.current;
    press.current = null;
    if (was === null || !was.moved) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setPanning(false);
  };
  return {
    className: 'is-pannable' + (panning ? ' is-panning' : ''),
    bind: {
      onPointerDown(event) {
        if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest(NOT_BLANK) !== null) return;
        const box = event.currentTarget;
        press.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: box.scrollLeft, top: box.scrollTop, moved: false };
      },
      onPointerMove(event) {
        const p = press.current;
        if (p === null || p.id !== event.pointerId) return;
        /* released off the canvas before it moved enough to be held */
        if ((event.buttons & 1) === 0) { press.current = null; return; }
        const dx = event.clientX - p.x;
        const dy = event.clientY - p.y;
        if (!p.moved) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
          p.moved = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          window.getSelection()?.removeAllRanges();
          setPanning(true);
        }
        event.currentTarget.scrollLeft = p.left - dx;
        event.currentTarget.scrollTop = p.top - dy;
      },
      onPointerUp: end,
      onPointerCancel: end,
    },
  };
}
