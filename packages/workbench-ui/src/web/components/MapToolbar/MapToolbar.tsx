import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { FullPageLink, TASK_MAP_BIG_TITLE } from '../FullPageLink/index.js';
import { MapLegend, type LegendBody } from '../MapLegend/index.js';
import { MoreMenu, type MoreRow } from '../MoreMenu/index.js';
import { Seg, type SegOption } from '../Seg/index.js';

export type MapToolbarProps<V extends string> = {
  view: V;
  views: ReadonlyArray<SegOption<V>>;
  onView(view: V): void;
  /** `MapSearch`, when the map has one. */
  search?: ReactNode;
  /** 语义联系 (the architecture map). */
  semantic?: { on: boolean; onToggle(): void } | null | undefined;
  /** 图例 and what this map's legend holds (its popover hangs under this row); none while there is no map. */
  legend?: { on: boolean; onToggle(): void; body: LegendBody } | undefined;
  /** 在大窗格里打开 (the task map's big pane); none while the big pane already shows this map. */
  fullPageTo?: string | null | undefined;
};

const SEM_TITLE = 'Agent 写下的联系和流程，不是代码依赖';

/**
 * The map's tool row (Main.dc.html:1421-1454): 树 / 大纲, the search, 语义联系, 图例 and 在大窗格里打开 (was 整页查看).
 * A narrow pane folds the last three into … (kit.css `.ptools`, polish 121-178 rule 4); the search keeps its room. The
 * legend is a popover under the row's end (`MapLegend`), not a block that pushes the map down.
 */
export function MapToolbar<V extends string>({ view, views, onView, search, semantic, legend, fullPageTo }: MapToolbarProps<V>) {
  const navigate = useNavigate();
  const more: MoreRow[] = [
    ...(semantic ? [{ label: '语义联系', checked: semantic.on, toggle: true, title: SEM_TITLE, onSelect: semantic.onToggle }] : []),
    ...(legend ? [{ label: '图例', checked: legend.on, toggle: true, onSelect: legend.onToggle }] : []),
    ...(fullPageTo ? [{ label: '在大窗格里打开', title: TASK_MAP_BIG_TITLE, onSelect: () => { void navigate(fullPageTo); } }] : []),
  ];
  return (
    <div className="ptools">
      <Seg label="视图" value={view} options={views} onChange={onView} />
      {search}
      <div className="pt-2nd">
        {semantic ? (
          <button className={'seg-btn' + (semantic.on ? ' is-on' : '')} type="button" aria-pressed={semantic.on} onClick={semantic.onToggle}
            title={SEM_TITLE}>语义联系</button>
        ) : null}
        {legend ? <button className={'seg-btn' + (legend.on ? ' is-on' : '')} type="button" onClick={legend.onToggle} aria-pressed={legend.on}>图例</button> : null}
        {fullPageTo ? <FullPageLink to={fullPageTo} title={TASK_MAP_BIG_TITLE}>在大窗格里打开</FullPageLink> : null}
      </div>
      <MoreMenu className="pt-more" label="地图工具" trigger="更多工具" groups={[{ rows: more }]} />
      {legend?.on ? <MapLegend body={legend.body} within=".pane, [data-page]" onClose={legend.onToggle} /> : null}
    </div>
  );
}
