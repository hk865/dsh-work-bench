# MapThumb/：右栏的地图

右栏任务图、架构图的树和大纲（`Main.dc.html:1740-1823`）。行和坐标来自 `src/web/maps/`（`thumbLayout`、`thumbOffset`、`thumbBar`），这里只画和接事件，不再自己算布局。主对话和需要你决定的右栏都用这里的件（计划页的地图是它自己的一棵树，只用 `MapThumb`）。

- `MapThumb`（`MapThumb.tsx`）：树上方那行字和“回到起点”、可拖的视口、行、依赖连线、语义弧、悬停卡（页面给 `HoverCard`）。
- `TreeRow`（`TreeRow.tsx`）：一行（组 + 小方格梳，或带名字的行，或折叠行）。根行的名字（目标或项目）用 `InlineText` 画，行内代码和粗体照画；根行方格按钮的 aria 去掉这些记号（`plainOf`）。点、双击（固定）、右键（新标签打开）、悬停和聚焦都交给页面；折叠行只有点。
- `usePanZoom`（`usePanZoom.ts`）：拖动和滚轮。只有主键、树比视口大时才拖；移动满 5px 才捕获指针（单纯的点仍落到方格上）；松开没回到视口的拖动在下一次不按键的移动时丢掉；Shift + 滚轮横向。平移、尺寸和量到的视口都是 13px 设计稿的 px：指针、滚轮、视口的真实 px 除以字号比例（满 5px 才算拖仍按真实 px）；`MapThumb` 画树的位置和连线时乘回比例，所以缩小后树照样跟着指针走。
- `map-card.ts`：地图上的字和叠加物，照旧画板数据模式（Main = Decide）。
  - 字：`STATE_WORDS`（状态字）、`countLine`（组的计数行；任务图上没有任务的组写“0/0 已满足”，SPEC-12）。
  - 悬停卡：`taskCardOf`（归属是目标和节点之间的层，没有就写父节点，目标写“目标 n”（`crumbNameOf`，决定 121-178 第 3 包）；后接 `graph/hover` 的模块名，T-B10；不画负责：没有页读到真负责人，lead 12-01 第 8 条和切换；没开始的任务空心）、`archCardOf`（文件列出改它的最多 3 个任务）、`archSemOf`（文件取上级或模块的语义）、`mapCardOf`（放在视口里或行下，最后一行写点、双击、右键各做什么）。
  - 连线：`relatedOf`（选中任务的依赖和后续，行上标“相关”）、`relLineOf`（悬停详情里的一个关系时，从依赖画到选中的任务）。
  - 点和固定：`pickNode`（组先展开、再选中、再收起；叶子点一下选中、再点取消；组的小方格选中它并展开所在行；折叠行展开那一串）、`pinOpens`（双击一个组要展开的行）、`withPin`/`withoutPin`（最多固定 3 个，新的在后）、`detailIdOf`（详情显示选中的，没有就显示最新固定的）。
  - `archSourceOf`、`depsOf`：读架构节点和任务节点自带的字段（模块职责、路径、改它的任务；依赖）。
- `useMapNodes.ts`：`useMapNodes`（主对话右栏两张图共用的悬停、详情里悬停的关系、固定、两张图各自进入的层级、架构图的选中；需要你决定把这些放在它自己的 `MapUi` 里）；`useTaskModules`（任务图打开时读一次 `graph/hover`，给每个任务的模块名；没有计划的目标回 not_found/unavailable 就没有名字，树照画）。

`index.ts` 是对外导出。
