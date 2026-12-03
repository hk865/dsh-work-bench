import { useCallback, useState } from 'react';

/** A box's size in the page's real px. */
export type BoxSize = { w: number; h: number };

/**
 * An element's size, live (a ResizeObserver), or null before it is laid out. The ref measures once as it is set, before
 * the page is painted, so the first frame already has the size (a map's side folded by default never shows open first).
 */
export function useBoxSize(): [BoxSize | null, (el: Element | null) => (() => void) | undefined] {
  const [size, setSize] = useState<BoxSize | null>(null);
  const watch = useCallback((el: Element | null) => {
    if (el === null) return undefined;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize((was) => (r.width === 0 && r.height === 0 ? null : was !== null && was.w === r.width && was.h === r.height ? was : { w: r.width, h: r.height }));
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, []);
  return [size, watch];
}
