# src/web/components/MapFrame/：地图的框

任务图和架构图两张图共用的框（决定 121-178 第 3 包，审查 M7、M11、M12、occ-05；用户：“这个窗口可以拉，不是滑动条”“这个任务图的也是需要可以调整的”，12-03 的拖动画布）。分隔本身是 [SplitHandle](../SplitHandle/README.md)。

| 文件 | 负责什么 |
| --- | --- |
| `MapSide.tsx` | `MapSide`：图右边的侧栏做成检查器。左边缘是竖分隔（`调整侧栏宽度`，240 到“窗格一半、最多 640”，13px 设计稿的 px，跟字号缩放；两张图各记各的 `workbench.mapSide.tasks`、`.arch`；双击、Home 回页面给的默认宽（`defaultOf(窗格宽)`，没拖过的宽只在这里算一份）；拖过的宽或默认宽总写在 `--side-w`，页面 CSS 只留 `clamp(15rem, var(--side-w), min(40rem, 50%))`，E11）。头上“收起侧栏”（`chevRight`）收成右边一条细边（`map-side-strip`，还是那个名字的区域），同一颗按钮变成“展开侧栏”（`chevLeft`，`aria-expanded`），点它回来；两种样子是同一个 `aside`、同一颗按钮，键盘按了以后焦点还在它上面（E5；`panel` 图标只给整个右栏，C4）；`pick`（页面给的“最后一次点了什么”）变成新的值时展开。画布会窄于 400 时（量父元素的宽，`useBoxSize`）默认收起，有 `pick` 才展开；不做覆盖层。≤960px 一栏排时不按窄收起，`pick` 变了就把侧栏里的 `.detail` 滚进视野（`scrollIntoView({ block: 'nearest' })`）。 |
| `LowerSplit.tsx` | `LowerSplit`：图下面那块（主对话右栏地图下的节点详情 `mapDetail`、需要你决定页右栏地图下的 `decideDetail`、任务图 DAG 下的轨道 `dagTrack`）上面一条横线：拖、↑ ↓、Home、双击；比例记在 `useShare`；下面那块至少 `min`、上面留 `keep`；没拖过时高度照页面 CSS（`className`），拖过写 `--lower-h` 加 `is-set`；`folded` 时没有线，那块用自己的一行（收没收由用的地方给，人亲手收起、展开都用 `useFolded` 记在本机，W1）。`DetailUnder`（`page` 是 `main` 或 `decide`）：主对话和需要你决定页右栏地图下的节点详情，套 `LowerSplit`（至少 96、上面留 200），把“收起详情”的开关交给详情；比例和收起两页各记各的（W1、W2）。 |
| `useCanvasPan.ts` | `useCanvasPan`：画布按住空白处拖动平移（主键；按在按钮、链接、输入框、滑块、分隔或一段字上不算）；移动不到 4px 不算拖（那还是一次点）；动了才捕获指针、清掉选中的字；滚轮是滚动框自己的（Shift 横向）。返回滚动框上要挂的 `bind` 和光标类 `is-pannable`（小手）/ `is-panning`。和 `MapThumb/usePanZoom` 是同一种“按下、移够了才算拖”，动的东西不同（那个移缩略图里平移的树，这里移原生滚动框，选中节点的滚动、聚焦的滚动都用同一个滚动位置），门槛各按来源：缩略图 5px（横竖相加）来自冻结画板，大画布 4px（取较大的一边）来自第 3 包（E9）。 |
| `now.ts` | `bringNowIntoView(box)`：“回到当前”，把滚动框里标了 `data-now` 的节点放到中间；`keepNowInView(box)`：它不全在框里时才这样做（架构图一次选中打开了盖住它的侧栏）。 |
| `map-frame.css` | 侧栏头、细边（里面还是那个头，不吸顶；≤960 时是一行）、平移的光标，地图下详情的高度（`.map-detail`：没拖过按内容、最多 48%）和详情头上收起按钮的位置（`.btn ~ .btn`：开着的提示条是按钮的下一个兄弟，E1）。 |
| `index.ts` | 对外导出。 |
