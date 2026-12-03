import { useCallback, type CSSProperties, type ReactNode } from 'react';
import { px, useFolded, useShare, useUiScale } from '../AppShell/index.js';
import { SplitHandle, useBoxSize } from '../SplitHandle/index.js';
import './map-frame.css';

export type LowerSplitProps = {
  /** Whose share it keeps (`useShare`): the node detail under Main's or 需要你决定's map, or the track under the DAG. */
  share: 'mapDetail' | 'decideDetail' | 'dagTrack';
  /** The line's name and its hover text. */
  label: string;
  title: string;
  /** The lower part's smallest height and the room it leaves above it in its parent, in the 13px design's px. */
  min: number;
  keep: number;
  /** Folded to its one line (the part's own button): no line to drag, its own height. */
  folded: boolean;
  /** The lower part's class: the page's CSS gives its height before a drag (with its limit in a short window). */
  className: string;
  children: ReactNode;
};

/**
 * The lower part of a map's column under a line that drags (polish 121-178 package 3, review M7, M11, occ-05): Main's
 * map over its node detail, the DAG over its track. Before a drag the part is as high as the page's CSS gives it; a
 * drag (or ↑ ↓, Home, a double click) sets its share of the parent's height, kept in this browser, at least `min` and
 * leaving `keep` above. Folded, the part is its own one line and the line goes.
 */
export function LowerSplit({ share: name, label, title, min, keep, folded, className, children }: LowerSplitProps) {
  const scale = useUiScale();
  const [share, setShare] = useShare(name);
  const [area, watchArea] = useBoxSize();
  const [own, watchOwn] = useBoxSize();
  const watch = useCallback((el: HTMLElement | null) => {
    const off = [watchArea(el?.parentElement ?? null), watchOwn(el)];
    return () => off.forEach((stop) => stop?.());
  }, [watchArea, watchOwn]);
  const total = area?.h ?? 0;
  const tall = total / scale;
  const range = (h: number) => [min, Math.max(min, Math.round(h / scale) - keep)] as const;
  const [low, high] = range(total);
  const height = share === null || folded || tall === 0 ? null : Math.round(Math.max(low, Math.min(high, share * tall)));
  return (
    <>
      {folded ? null : (
        <SplitHandle axis="y" dir={-1} label={label} title={title} value={height} total={total} scale={scale} range={range}
          defaultOf={(h) => Math.round((own?.h ?? h * 0.4) / scale)} onChange={(next) => setShare(next === null || tall === 0 ? null : next / tall)} />
      )}
      <div className={className + (height === null ? '' : ' is-set')} ref={watch}
        style={height === null ? undefined : ({ '--lower-h': px(height, scale) } as CSSProperties)}>
        {children}
      </div>
    </>
  );
}

/** The node detail under a map, in Main's and 需要你决定's right panel (polish 121-178 package 3, review M7; W1, W2): the
 * line between them drags (the detail at least 96 high, the tab strip, the tools and some map kept above), and 收起详情
 * folds it to its head line; its share and its fold are kept in this browser, each page its own. */
export function DetailUnder({ page, children }: { page: 'main' | 'decide'; children(fold: { off: boolean; toggle(): void }): ReactNode }) {
  const share = page === 'main' ? 'mapDetail' : 'decideDetail';
  const [off, setOff] = useFolded(share);
  return (
    <LowerSplit share={share} label="调整地图和详情的高度" title="拖动或用上下方向键调整详情的高度，双击恢复" min={96} keep={200} folded={off}
      className="map-detail">
      {children({ off, toggle: () => setOff(!off) })}
    </LowerSplit>
  );
}
