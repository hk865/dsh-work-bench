/**
 * 回到当前 (polish 121-178 package 3): puts the canvas's current node in the middle of its scroll box. The canvas marks
 * it `data-now`: the selected node, else the one being worked on (the task map falls back to its first node, so its
 * first screen always shows one).
 */
export function bringNowIntoView(box: Element | null): void {
  const el = box?.querySelector('[data-now]');
  if (box == null || el == null) return;
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  box.scrollLeft += r.left + r.width / 2 - (b.left + b.width / 2);
  box.scrollTop += r.top + r.height / 2 - (b.top + b.height / 2);
}

/** The same, only when the current node is not wholly in the box (a pick that opened the side over it). */
export function keepNowInView(box: Element | null): void {
  const el = box?.querySelector('[data-now]');
  if (box == null || el == null) return;
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.left < b.left || r.right > b.right || r.top < b.top || r.bottom > b.bottom) bringNowIntoView(box);
}
