/**
 * The interface scale at the page's edge (layout 121-176). The layout code (maps/, the pages' views, the shell's
 * widths) keeps working in the 13px design's px, as the boards did; a length it writes into a style or an SVG path is
 * multiplied by the scale (字号 / 13, `useUiScale`), and a length measured on the page (a box, a pointer move, a
 * scroll) is divided by it before the layout code sees it. At the default 13 the scale is 1 and every helper hands
 * its input back unchanged, so the page is the one it was.
 */

const at = (v: number, scale: number): string => String(scale === 1 ? v : Math.round(v * scale * 1000) / 1000);

/** A design length as CSS px at this scale. */
export const px = (v: number, scale = 1): string => at(v, scale) + 'px';

/** An SVG path at this scale: the layout code writes absolute M, L, C and Q commands only, so every number is a coordinate. */
export const scalePath = (d: string, scale = 1): string =>
  scale === 1 ? d : d.replace(/-?\d*\.?\d+/g, (n) => String(Math.round(Number(n) * scale * 100) / 100));
