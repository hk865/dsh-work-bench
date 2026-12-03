import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { px, useSize, useUiScale } from '../AppShell/index.js';
import { Button } from '../Button/index.js';
import { SplitHandle, useBoxSize } from '../SplitHandle/index.js';
import './map-frame.css';

/** The side's width range and the canvas it leaves before it starts folded, in the 13px design's px (polish 121-178
 * package 3): 240 to half the pane, at most 640; a canvas under 400 beside it folds it until a node is picked. */
const SIDE_MIN = 240;
const SIDE_MAX = 640;
const CANVAS_MIN = 400;
/** The one-column layout (kit.css): the side is under the canvas, never beside it. */
const COLUMN = '(max-width: 960px)';

export type MapSideProps = {
  /** Which map's width it keeps (each its own, `workbench.mapSide.*`). */
  map: 'tasks' | 'arch';
  /** The side's name (a complementary region, folded or not) and the page's class for it. */
  label: string;
  className: string;
  /** What the side shows for the person's last pick (a node, a search, a card), or null: a new pick opens a folded
   * side; with none, a side that would leave the canvas under 400 starts folded. */
  pick: string | null;
  /** The side's width before a drag in a pane this wide, both in the 13px design's px: the one source of it (the page's
   * CSS only clamps `--side-w`). */
  defaultOf(pane: number): number;
  children: ReactNode;
};

const clamp = (value: number, [min, max]: readonly [number, number]) => Math.round(Math.max(min, Math.min(max, value)));

/**
 * A map's right side as an inspector (polish 121-178 package 3, review M7, M12): its left edge is a divider (240 to
 * half the pane, at most 640, kept per map; its width, dragged or the page's default, is always `--side-w`); 收起侧栏
 * in its head folds it to a thin edge on the right where the same button, 展开侧栏, brings it back (the focus stays on
 * it); a new pick opens it. Beside a canvas that would be under 400 it starts folded and opens with a pick.
 * In one column (≤960) the side is under the canvas: a pick scrolls the detail into view.
 */
export function MapSide({ map, label, className, pick, defaultOf, children }: MapSideProps) {
  const scale = useUiScale();
  const [width, setWidth] = useSize(map === 'tasks' ? 'side.tasks' : 'side.arch');
  const [body, watch] = useBoxSize();
  const own = useRef<HTMLElement | null>(null);
  const watchBody = useCallback((el: HTMLElement | null) => { own.current = el; return watch(el?.parentElement ?? null); }, [watch]);
  /* folded by hand (true), opened by hand (false), or as the room and the pick say (null); a new pick clears it */
  const [shut, setShut] = useState<boolean | null>(null);
  const [seen, setSeen] = useState(pick);
  if (pick !== seen) {
    setSeen(pick);
    if (pick !== null) setShut(null);
  }
  useEffect(() => {
    if (pick !== null && window.matchMedia(COLUMN).matches) own.current?.querySelector('.detail')?.scrollIntoView({ block: 'nearest' });
  }, [pick]);
  const total = body?.w ?? 0;
  const range = (w: number) => [SIDE_MIN, Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(w / scale / 2)))] as const;
  const shown = width ?? defaultOf(total / scale);
  const narrow = body !== null && !window.matchMedia(COLUMN).matches && total / scale - clamp(shown, range(total)) < CANVAS_MIN;
  const folded = shut ?? (narrow && pick === null);
  /* one aside and one button in both shapes, so the focus stays on the button that folds and opens it */
  return (
    <>
      {folded ? null : (
        <SplitHandle axis="x" dir={-1} label="调整侧栏宽度" title="拖动或用左右方向键调整侧栏宽度，双击恢复" value={width} total={total} scale={scale}
          range={range} defaultOf={(w) => defaultOf(w / scale)} onChange={setWidth} />
      )}
      <aside className={folded ? 'map-side-strip' : className} aria-label={label} ref={watchBody}
        style={folded ? undefined : ({ '--side-w': px(shown, scale) } as CSSProperties)}>
        <div className="map-side-head">
          <Button kind="icon" size="sm" icon={folded ? 'chevLeft' : 'chevRight'} aria-expanded={!folded} aria-label={folded ? '展开侧栏' : '收起侧栏'}
            title={folded ? '展开侧栏（选中节点时也会展开）' : '收起侧栏'} onClick={() => setShut(!folded)} />
        </div>
        {folded ? null : children}
      </aside>
    </>
  );
}
