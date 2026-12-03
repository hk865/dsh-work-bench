import { useState, type CSSProperties, type ReactNode } from 'react';
import { px, useSize, useUiScale } from '../AppShell/index.js';
import { SplitHandle } from '../SplitHandle/index.js';

/** The dock's smallest height (a card's head, a line of its body and its foot) and what it leaves above it unless the
 * page measures that (the head and three rows of the conversation), in the 13px design's px; kit.css §10
 * `.dock.is-limited` says the same. */
const DOCK_MIN = 128;
const KEEP = 304;
const SHARE = 0.55;

export type DockProps = {
  /** A decision card is open in it: the dock has its limit and its line above (polish 121-178 rule 3). */
  limit: boolean;
  /** What the dock leaves above it as the page measured it (the queue's three rows, 需要你决定), in the 13px design's
   * px; the head and three rows of the conversation when not given. */
  keep?: number | undefined;
  children: ReactNode;
};

/**
 * The dock under a page's conversation or queue (kit.css §10 `.dock`, `.dock-col`): the Goal bar, a card, the
 * composer. While a decision card is open the dock is at most 55% of the column (or as high as its line was last
 * dragged, kept in this browser) and always leaves three rows above it; the card's body scrolls between its head and
 * its foot, so the buttons stay on screen. The line is the shared divider turned (drag, ↑ ↓, Home, double click);
 * ↑ makes the dock taller.
 */
export function Dock({ limit, keep = KEEP, children }: DockProps) {
  const scale = useUiScale();
  const [height, setHeight] = useSize('dock');
  const [total, setTotal] = useState(720);
  const style = limit ? { '--dock-keep': px(keep, scale), ...(height === null ? {} : { '--dock-h': px(height, scale) }) } as CSSProperties : undefined;
  return (
    <>
      {limit ? (
        <SplitHandle axis="y" dir={-1} label="调整决定卡的高度" title="拖动或用上下方向键调整决定卡的高度，上面至少留三行；双击恢复"
          value={height} total={total} scale={scale} onChange={setHeight} onMeasure={setTotal}
          range={(column) => [DOCK_MIN, Math.max(DOCK_MIN, Math.round(column / scale) - keep)] as const}
          defaultOf={(column) => Math.round((column / scale) * SHARE)} />
      ) : null}
      <div className={'dock' + (limit ? ' is-limited' : '')} style={style}>
        <div className="dock-col">{children}</div>
      </div>
    </>
  );
}
