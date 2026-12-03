# src/web/maps/：地图的布局纯函数

右栏的方格树缩略、大纲、当前工作、查找定位用的布局计算。原来在各画板里各抄一份（`finishTree` 7 处、`flatTree`/`focusTree` 各 5 处、`flatOutline`/`focusOutline` 各 4 处、`posMap`、`focusSets`、`tpThumb`），这里合成一份有类型的纯 TypeScript（components.md §12，裁定 12）。

只做计算：输入是 view-model 的原始树（`GoalsTaskNode`、`GoalsArchNode`，`view-model/goals.ts` 的 `goalTaskTree`、`catalogArchTree`）和调用方给的选项，输出是行、坐标、折叠、连线。不碰 DOM、React、网络；画行的组件（MapThumb、TreeRow）和拖动（usePanZoom）在后面的右栏包。类名和行高照 kit.css §12–13、§18。所有长度（行高、格子、间距、卡片位置、连线坐标）是 13px 设计稿的 px，不随字号变；画到页面上时由组件乘字号比例，量到的页面长度先除以比例再传进来（`components/AppShell/scale.ts`，决定 121-176）。

## 文件

| 文件 | 负责什么 |
| --- | --- |
| `state.ts` | 状态码：`STATE_RANK`（最坏在前，`empty` 最后）和 `stateRank`、`worstState`、`isActiveState`、`sqClassOf`（未开始的任务空心 `s-notyet`，决定 27；空组 `s-none`）。 |
| `tree.ts` | `finishTree(原始树, 'task' | 'file')` 加 parent、depth 和叶子计数（leaves/sat/touched/idle/cnt/worstAll/worstAct），返回新树不改输入；`crumbsOf`、`isUnder`、`findUnder`；`crumbNameOf`（路径和悬停卡“归属”里的短名：有序号的目标写“目标 n”，别的照名字，决定 121-178 第 3 包）。 |
| `rows.ts` | 行的类型（`BranchRow`、`LineRow`、`FoldRow`）、调用方选项 `MapRowOptions`/`FocusRowOptions`、`TREE_GEO`/`OUTLINE_GEO`/`rowGeo`、`focusSets`（选中路径、查找、相关、变暗）、`rowMarks`（各种排行共用的槽线、肘、选中和变暗的类名）。 |
| `flat-tree.ts` | 树：`flatTree`；整页的已满足组折叠 `doneGroupItems` 和折叠行的字 `doneGroupsWords`；`childLit`（一个子位在不在亮路径上，大纲也用）。 |
| `flat-outline.ts` | 大纲：`flatOutline`（已满足 / 未来意图 / 未改动成串折叠）。 |
| `focus-tree.ts` | 当前工作：`focusTree`、`focusOutline`（只画到工作节点的路径，其余是小方格和一行字）。 |
| `positions.ts` | `posMap`（方格位置和悬停卡锚点）、`posOf`、`cardBox`（悬停卡的锚点框：从锚点 x 到方格右边、行高或方格高，平移的图加上平移；卡由 `FloatingCard` 放，决定 121-178）、`CardBox`、`relPath`（依赖连线）。 |
| `squares.ts` | 组的方格颜色：`doneShare`、`taskSquare`、`archSquare`。 |
| `rest-line.ts` | 小方格那一层的一行字：`taskRestLine`（缩略图）、`archRestLine`（架构图，DESIGN §7.7）、`panelTextWidth`。 |
| `dag.ts` | 任务图整页的 DAG（决定 26，TaskMap 页用）：`dagGraph`（真依赖边、未排定带、只作画图提示的隐含边）、`layered`（最长路径分层、跨层哑点、重心排序、前后两次排开取平均）、`dagLayout`（页面的节点宽、目标验收拉齐、隐含边绕开节点；名字截断的宽 `nameCap` 由页面按画布宽给，默认 112；进同一个节点的两条以上的线在节点上方 11 处并成一段再进去，决定 121-178 第 3 包）、`pathOf`、`textWidth`。 |
| `track.ts` | 轨道（决定 25、30，TaskMap 页用）：`trackModel`（条和 Host 重启，活条画到 now）、结果字表 `RESULT_VIEW`/`resultOf`（原型的结果键 `resultKeyOf`、键的类和字 `resultView`）、条在 t 时是否在跑 `barAt`、`workLines`、`unitStats`、按角色/模块/任务的 `trackUnits`、`lineStateAt`/`replayBarText`（回放时页条那句）、`trackWindow`（今天/本周/全部/某天/某小时的窗口和 x 比例、竖条范围）、`concurrency`（收起的组的深浅条）、`isLongWindow`。 |
| `calendar.ts` | 活动日历（TaskMap 页用）：`calendarActs`（照 `activity/calendar` 给的天和小时，完整的一天补真零）、`unknownText`（决定 49·03 的“未知：…”）、`hourCalendar`（短窗口的小时格和卡）、`yearCalendar`（超过 14 天的年历、选中一天的小时行、面包屑）、`trackTicks`（轴上刻度和 Host 重启；给了轴宽（按刻度字号算的 em）时，从左往右只留和上一个留下的字隔开字宽加 0.5em 的字，别的刻度留着、不写字，lead 12-01 裁定）。 |
| `time.ts` | 时间小工具：绝对分钟进（`minuteOf`）、浏览器本地日历出（`dayOf`、日的 `YYYY-MM-DD` `dateOf`、`dayStart`/`dayEnd`、`hourSlots`（夏令时日 23/25 小时）、`dateLabel`、`weekday`、`hm`、`dur`、`stamp`、`timeText`；分位 `fmtCount` 在 `view-model/text.ts`）。 |
| `thumb.ts` | 右栏缩略图：`thumbLayout`（树放不下时退到当前工作、空心方格、`tp-more`、宽高估计）、`thumbViewport`、`panLimits`、`clampPan`、`thumbOffset`（平移和把选中滚进来）、`thumbBar`（树上方那行字和“回到起点”：树放不下时那句说明；不然只在挪过或展开过时画“回到起点”，怎么读、怎么挪归图例，决定 121-178 第 3 包）、`thumbCardAt`（悬停卡的锚点框，平移的图加上平移；平移的图上装着更多层的小格子带“点一下展开”）、`thumbHitSquare`。 |
| `arch-repo.ts` | 架构图整页（ArchOverview 页用）的仓库模型和层内引用：`repoFromData`（view-model `ArchRepoModel` → 树 `ArchNode`、引用索引、文件所在目录、WorkGraph 按文件夹的对照节点，`ArchRepo`）、`levelEdges`（一层的子节点之间的边 `LevelEdge`，种类 `EdgeKind`：无、顺、逆；出入这一层的引用 `BoundaryRef`；强连通 `Scc`；`LevelEdges`）、`countCycles`、`fileCycles`、`cycleText`（标题区那句“文件之间没有环”）、`filesUnder`、`isCode`、`WG`、`FileRef`。 |
| `arch-layout.ts` | 架构图整页的分层布局（`ArchOverview.dc.html:1299-1771` 真数据一侧，数字照旧）：`graphLayout`（项目那一层：模块按引用最长路径分层、不画分组框，没有引用的支撑目录成一行框“支撑”（只有一行时就一行），别的层不参与引用的成一行“不参与引用”，决定 121-178 第 3 包；最长路径分层 `lpLayers`、每行四个 `layerRows`、依赖主干 `transitiveReduction`、重心排位 `placeX`、走线车道和端口 `planEdges`、圆角折线 `routePaths`/`roundPath`/`edgeBox`、引用数避让 `placeLabels`（没有字的线不放），`nodeSize`、`edgeText`（没有数的线不标数，不写“还没接通”））、文件层 `filesLayout`、文件弧线 `arcPath`；`ArchMap` 是一次读的缓存（节点、层内边、布局、按需画的线 `extra`、循环那句）。一个模块都没有时横向从 0 起算：出来的数都是有限数（决定 121-178 规则 6）。类型 `GraphLayout`、`FilesLayout`、`LevelLayout`、`SpecRow`、`NodeSize`、`NodePos`、`EdgePlan`、`EdgeBox`、`RoutedPath`、`LabelPos`、`FileEdge`、`ExtraRoute`。 |

## 每个函数取了哪份

逐份比过（去空白后比哈希，再逐行 diff）；画板是当时的 `src/ui/boards/<板>.dc.html`（切换时已删，冻结原型在 `docs/ui-reference/`）。测试里的期望值是旧函数在同样输入上算出来的，见 `tests/web/maps/`。

- `finishTree`：取 Main（Decide、Goals 与它逐字相同）。补 TaskMap 的空阶段（E3-2 裁定 4：没有叶子的阶段不算叶子、状态 `empty`；子节点全空的组也是 `empty`），叶子种类按 `auxLeafCountsOf`（lead 11-12 第 3 条：任务树数 task、架构树数 file；没有状态的文件读 `none`，取自 ArchOverview）。新加：`byId` 同一个 id 保留先出现的祖先——目录模块把自己的目录列成 path，`catalogArchTree` 给出和模块同 id 的文件，旧板按 id 往上找父节点会死循环。丢：Done 的 `opt`、Plan 的 `isNew` 计数（没有 adapter 给这两个字段）、ArchOverview 的 `code` 计数和 `aggregate`（架构图整页）。
- `focusSets`：取 Main（= Decide = Done）。补 Goals 的 `o.lit` 和 Plan 的 `o.lit0`（合成 `lit`，不认识的 id 跳过），补 TaskMap 的 `near`（选中、查找、相关的路径）。
- `geo`/`rowGeo`：取 Main。TaskMap 少 mini 两项，Plan 只有树一份，丢。
- `flatTree`：取 Main。补 TaskMap 整页作为 `variant: 'page'`：任务组也能展开、两个以上已满足的组折成一行、选中的任务写原因、行不带 title。两份“旁边有组展开时其余组只留方格”的规则合成一条（按能不能展开算）。丢：Decide、Done 的 `'s-' + st`（未开始不空心，早于决定 27），Done 少了“点一下展开”的提示，Plan 的 `rowDefaults` 写法。
- `flatOutline`：取 Main。补 TaskMap 的组折叠（`page`）。TaskMap 删了“未改动”一串（任务没有 `none`），这里留着，架构大纲要用。丢 Decide 的 `'s-' + st`。
- `focusTree`：取 Main。补 Plan 的 `whyOf`（叶子行写原因）。丢：Goals、Done 不传 room 的 `restLine` 调法；Plan 在函数里自算 room（Main 交给 `restLine` 回调，同一件事）；Decide、Done 的 `'s-' + st`。
- `focusOutline`：取 Main，Goals、Done、Decide 的差别同上，丢。
- `posMap`：取 Main。补 TaskMap 的行框 `rowTop/rowBottom`、方格中心 `my`、文字结尾 `end`（`ends` 参数）和 `row` 标记。TaskMap 不认 mini 节距、Plan 不跳过折叠行（它没有折叠行），丢。
- `posOf`、`relPath`：取 Main（各板相同）；Main 的 `cardPos`（卡开在行下、近底时朝上）换成 `cardBox` 锚点，上下由 Floating UI 判（决定 121-178）。TaskMap 的行到行连线和行尾卡片归 TaskMap 页（见下）。
- `doneShare`：取 Main（Decide、Goals、Plan、TaskMap 相同），补 Done 的“全部已取消读 `s-cancelled`”。
- `taskSq`/`archSq` → `taskSquare`/`archSquare`：取 Main；目标根的状态改成参数传入（TaskMap 读自己的 `goalSt()`）。
- `restLine` → `archRestLine`：取 Main（放不下时去掉文件数）。丢：“段”（`slice`，只在示例语义树里有，裁定 5）；Plan 的“方案新加 / 本方案不改”归 Plan 页；Decide、Goals、Done 是没有 room 的旧版。
- `tpRestLine`、`tpTextW` → `taskRestLine`、`panelTextWidth`：五份相同。
- `tpThumb` → `thumb.ts`：Main、Decide、Done、Plan 相同，Goals 只改了内部变量名。拆成纯函数；拖动、滚轮、指针捕获和写状态留给组件（usePanZoom）。行都带 `node`，Plan 手搭的没有 node 的行不再按 id 补查。

## 不在这里的布局

只有一页用、归页面包的：

- 任务图整页（TaskMap 页包，已做）：DAG、轨道、日历的纯计算放进了这里的 `dag.ts`、`track.ts`、`calendar.ts`、`time.ts`（上表）；只有这页用的默认展开、行到行连线、行尾卡片在 `pages/TaskMap/OutlineView.tsx`，轨道的行和冻结顺序在 `pages/TaskMap/track-view.ts`。原出处：DAG（`TaskMap.dc.html:160-274` 的模板、`view-model/task-map.ts` 的 `adaptTaskMap`）；轨道和工作线（`Main.dc.html:1487-1676`、`TaskMap.dc.html:348-568`，`tpWin`/`tpConc`/`tpUnits`/`tpLanes` 在 `Main.dc.html:8113` 起）；活动日历和年历（`Main.dc.html:1554` 起、`TaskMap.dc.html:388-448`）；默认展开 `autoOpen`/`leafGroup`（`TaskMap.dc.html:1174`）；行尾估计 `rowEnd`/`textW`（`TaskMap.dc.html:1197-1205`）；行到行连线 `relPath(a, b, lane)` 和行尾卡片 `cardPos(p, cardX, m, room)`（`TaskMap.dc.html:1227-1256`，用这里 `posMap` 给的 `my`/`end`/行框）。
- 架构图整页（ArchOverview 页包，已做）：分层布局和层内引用的纯计算放进了这里的 `arch-repo.ts`、`arch-layout.ts`（上表）；只有这页用的字、详情、语义层分组和一次画在 `pages/ArchOverview/facts.ts`、`semantic.ts`、`view.ts`；语义联系的数据层是 `view-model/arch-overview.ts` 的 `adaptArchSemantics`。
- Plan 页：`restLine` 的“方案新加 / 本方案不改”（`Plan.dc.html:2677`）和 `finishTree` 的 `added/addTouched`（`Plan.dc.html:1931`）。
- Done 页：`finishTree` 的 `opt`（`Done.dc.html:1867`）。

## 可以复用

- 状态顺序和“最坏”只在 `state.ts`。`view-model/goals.ts` 的 `WORST_ORDER`/`worstState`、`view-model/arch-overview.ts` 的 `RANK`/`worst` 是同一张表的旧副本；`view-model/aux-panel.ts` 的 `auxLeafCountsOf` 数的就是 `finishTree` 的 `leaves`/`cnt`。右栏包接上以后可以改用这里。
