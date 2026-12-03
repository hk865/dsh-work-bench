# MapLegend/：地图的图例

一个壳、三份内容（决定 121-178 第 3 包，审查 M8–M10）：图上常驻的字只留状态、要处理的事和动作提示，怎么操作、怎么读放进标题栏“图例”按钮打开的浮层。

- `MapLegend`（`MapLegend.tsx`，参数 `body`、`within`、`under`、`onClose`）：浮层由共用的 `FloatingCard`（`role="dialog"`、名“图例”）挂在按钮那一行下面，在 `within` 给的框（窗格或整页）里放下；整页和大窗格的两张图给 `under`（任务图各视图图上的工具行 `.dg-tools`、`.tm-tools`、`.wl-tools`，架构图的 `.ov-cap`），浮层挂在那一行下面、盖在图上，不盖工具行（“回到当前”）和侧栏头（“收起侧栏”，D9）。不挡图，图照常能点，开着也行。关上：右上的“关闭图例”；开着时焦点在这张图所在的区域（`within`：窗格或整页）里、或不在任何元素上时按 Esc（别处已经处理过、`defaultPrevented` 的和输入法组字时的不算；卡里、输入框里的 Esc 是它们自己的），焦点在开关上也行；自己关上时把焦点还给打开它时有焦点的元素（开关；从“…”菜单打开的，那一行已经不在，不动焦点）；再点开关也关上。上半是方格和线的样子（`LegendBody.states`、`rows`），下半“怎么读”默认收起（`read`）。只列这一层图上有的东西。
- 内容由用的地方给（`LegendBody`）：右栏两张缩略图用这里的 `thumbLegendOf(map, workScope)`（架构图“当前工作”时多一行小格子的说明）；整页任务图的三种视图在 `pages/TaskMap/legend.tsx`，架构图整页在 `pages/ArchOverview/legend.tsx`。样子的小件（`squares`、`HOLLOW_ROW`、`SHADES_ROW` 和对应的读法句子）也在这里，几处共用。
- 样式在 `map-legend.css`。

`index.ts` 是对外导出。
