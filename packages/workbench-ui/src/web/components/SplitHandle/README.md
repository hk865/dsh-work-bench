# src/web/components/SplitHandle/：分隔

能拖的分隔，外框、停靠区、两张图和正文列共用一个件（决定 121-178 第 3 包；正文列的边是第 5 包的，叠树时并进来）。样子是 kit.css §15.1 的 `.split-handle`（0 宽，两侧各 4px 的抓取区，悬停出线、聚焦和拖动时线更亮）。

| 文件 | 负责什么 |
| --- | --- |
| `SplitHandle.tsx` | `SplitHandle`，照画板 `axView` 的规则（Main:6910-6945）：左键拖（捕获指针）；聚焦后 ← → 移动 16px、Shift 64px，Home 回默认，End 到上限，双击回默认；量父元素的尺寸在指针、按键、聚焦时（`onMeasure`；自己量着的页不给）；拖动、按键和读屏的值都从画出来的尺寸起（存的超出当前范围时先夹进去，存的不改）。`axis`：`x` 是两栏之间的竖线，量宽度、← → 移动；`y` 是两行之间的横线（类 `is-h`），量高度、↑ ↓ 当 ← → 用。`dir`：1 时值是线前面（左、上）那块的尺寸，→ ↓ 让它变大；−1 时是线后面那块的（右栏、停靠区、侧栏、详情、轨道），→ ↓ 让它变小。`label` 是分隔的名字（说调什么），`title` 是悬停字（怎么拖、双击做什么），`className` 是放的位置（外框的 `for-rail`、`for-panel`…）。字号比例 `scale`：值和范围是 13px 设计稿的 px，指针位移除以它。只有外框用的三样：`fold`（拖到最窄以下收起中栏，记住拖之前的宽度，往外拖、→、Home、End、双击放回）、`spill`（拖过窗格区最窄时把挨着的窗格收进右边条，宽度回到拖之前）、`idle`（没东西可调：不进 Tab 顺序、读屏不念，指针照收）。正文列的边用的两样（决定 121-178 第 5 包）：`within="main"` 量中栏（`main`）而不是父元素（边贴在列上，列比它能动的地方窄）；`half` 是居中的列左右两条边之一，指针移 d 宽度变 2d，`start` 那条只给指针（不进 Tab、读屏不念，类 `is-start`；它的 `dir` −1 由用的地方给）。 |
| `useBoxSize.ts` | `useBoxSize`：元素的尺寸（真实 px），用 ResizeObserver 跟着变；没排版时是 null。ref 设上时先量一次，在画之前，所以第一帧就有尺寸（地图侧栏按宽度默认收起时不会先开一下）。 |
| `split-handle.css` | 分隔的两种状态：横线（`is-h`，竖线转过来）、没东西可调（`is-idle`，普通光标）。 |
| `index.ts` | 对外导出。 |

用它的地方：外框的五条（`AppShell.tsx` 的 `SPLITS`），停靠区的横线（`Dock`），地图侧栏的竖线（`MapFrame/MapSide`），主对话右栏地图和详情之间的横线（`pages/Main/MainMap.tsx`），任务图 DAG 和轨道之间的横线（`pages/TaskMap`），正文列的边（`AppShell/ReadColumn`，类 `for-read`）。窗格之间的分隔是 `Panes/PaneHandle`（两边都是窗格，规则不同），只共用横线的样子。≤960px 一栏排时 kit.css 把所有分隔藏起来。
