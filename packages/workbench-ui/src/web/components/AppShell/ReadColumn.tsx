import { useCallback, type ReactNode } from 'react';
import { READ_DEFAULT, READ_GAP, READ_MIN, useReadRoom } from './AppShell.js';
import { useSize, useUiScale } from './prefs.js';
import { SplitHandle, useBoxSize } from '../SplitHandle/index.js';

/**
 * A centre page's reading column (kit `.col`; polish 121-178 第 5 包, review WI-2): its width is its own, kept in this
 * browser in rem (`workbench.readWidth`) and the same on every centre page; app-shell.css draws it at that width or the
 * centre's, the narrower (its margins shrink with the centre, review R-2), and the composer as wide as its text. Its
 * edges set it (they show on hover), from 28rem to the centre less its margins, or to the centre itself while the column
 * drawn is wider than that (a narrow centre), so a drag back, → and End reach it again: an edge reads the width drawn,
 * and a drag or a key starts from it. In a centre wider than the column (dragged, without the panes, Goals) both edges
 * move it, the column staying in the middle; a centre never dragged is the column and its margins, so the one edge on
 * its right takes the centre along (`useReadRoom().follow`). ← → move 1rem (Shift 4rem); Home or a double click go back
 * to 40rem. The centre is measured from the first frame, so the edges' range is right before they are touched.
 */
export function ReadColumn({ className, children }: { className?: string; children: ReactNode }) {
  const scale = useUiScale();
  const [width, setWidth] = useSize('read');
  const room = useReadRoom();
  const follow = room?.follow ?? null;
  const [centre, watch] = useBoxSize();
  const watchCentre = useCallback((column: HTMLDivElement | null) => watch(column?.closest('main') ?? null), [watch]);
  const range = (total: number) => {
    const space = follow ?? total / scale;
    const top = Math.min(width ?? READ_DEFAULT, space) > space - READ_GAP ? space : space - READ_GAP;
    return [READ_MIN, Math.max(READ_MIN, Math.round(top))] as const;
  };
  const edge = (half?: 'start' | 'end') => (
    <SplitHandle axis="x" dir={half === 'start' ? -1 : 1} className="for-read" label="调整正文宽度"
      title="拖动或用左右方向键调整正文宽度；双击恢复" within="main" half={half}
      value={width} total={centre?.w ?? 0} scale={scale} onChange={setWidth}
      onDragging={(on) => room?.dragging(on)} defaultOf={() => READ_DEFAULT} range={range} />
  );
  return (
    <div className={'col' + (className === undefined ? '' : ' ' + className)} ref={watchCentre}>
      {children}
      {follow === null ? <>{edge('start')}{edge('end')}</> : edge()}
    </div>
  );
}
