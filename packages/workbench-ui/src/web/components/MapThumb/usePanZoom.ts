import { useRef, type PointerEvent, type WheelEvent } from 'react';
import { clampPan, panLimits } from '../../maps/thumb.js';
import { useUiScale } from '../AppShell/index.js';

export type PanZoomInput = {
  /** The layout moves at all (`thumbLayout().pans`) and is bigger than its viewport now (`thumbOffset().canPan`). */
  pans: boolean;
  canPan: boolean;
  /** Where the tree sits now (`thumbOffset`). */
  at: { x: number; y: number };
  /** The rows' width and the tree's height (`thumbLayout`). */
  size: { width: number; height: number };
  onPan(x: number, y: number): void;
  /** The viewport's measured box, for the page's `thumbViewport`. */
  onMeasure?: ((box: { w: number; h: number }) => void) | undefined;
};

type Drag = { id: number; cx: number; cy: number; x: number; y: number; moved: boolean; el: Element; lim: { x: number; y: number } };

/**
 * Dragging and wheel-scrolling the right panel's map (Main.dc.html:8039-8072, `tpThumb`'s drag). A drag starts only
 * with the main button on a tree that can move; the pointer is captured only once it moved 5px, so a plain click
 * still reaches the square under it; a drag whose release never came back is dropped at the next move without the
 * button. The wheel scrolls (Shift: sideways). The pan, the sizes and the measured box are the 13px design's px:
 * what the pointer, the wheel and the box measure on the page is divided by the 字号 scale (the 5px start stays real).
 */
export function usePanZoom(o: PanZoomInput) {
  const drag = useRef<Drag | null>(null);
  const scale = useUiScale();
  const measure = (el: Element) => {
    const b = el.getBoundingClientRect();
    const box = { w: Math.round(b.width / scale), h: Math.round(b.height / scale) };
    o.onMeasure?.(box);
    return panLimits(o.size.width, o.size.height, box.w, box.h);
  };
  if (!o.pans) return {};
  return {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (!o.canPan || event.button > 0) return;
      drag.current = { id: event.pointerId, cx: event.clientX, cy: event.clientY, x: o.at.x, y: o.at.y, moved: false, el: event.currentTarget, lim: measure(event.currentTarget) };
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const d = drag.current;
      if (d === null || d.id !== event.pointerId) return;
      if (!(event.buttons & 1)) { drag.current = null; return; }
      const dx = event.clientX - d.cx;
      const dy = event.clientY - d.cy;
      if (!d.moved) {
        if (Math.abs(dx) + Math.abs(dy) < 5) return;
        d.moved = true;
        try { d.el.setPointerCapture(event.pointerId); } catch { /* not capturable here */ }
      }
      o.onPan(clampPan(d.x + dx / scale, d.lim.x), clampPan(d.y + dy / scale, d.lim.y));
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const d = drag.current;
      drag.current = null;
      if (d !== null && d.moved) { try { d.el.releasePointerCapture(event.pointerId); } catch { /* already released */ } }
    },
    onPointerCancel() { drag.current = null; },
    onWheel(event: WheelEvent<HTMLDivElement>) {
      if (!o.canPan) return;
      const lim = measure(event.currentTarget);
      const dx = (event.shiftKey ? event.deltaY : event.deltaX) / scale;
      const dy = (event.shiftKey ? 0 : event.deltaY) / scale;
      const x = clampPan(o.at.x - dx, lim.x);
      const y = clampPan(o.at.y - dy, lim.y);
      if (x !== o.at.x || y !== o.at.y) o.onPan(x, y);
    },
  };
}
