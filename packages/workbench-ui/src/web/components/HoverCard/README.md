# src/web/components/HoverCard/：悬停信息卡

左栏的线、地图上的节点、线视图的事实和控制旁边那张卡（kit.css §11 `.hcard`、`.hc-*`，§19.1、§19.3 的左栏和线视图位置；共用组件规格 §7）。只画已经读到的数据，不为它另读。位置都交给 Floating UI（`@floating-ui/react-dom`，决定 121-178 规则 5）。

| 文件 | 负责什么 |
| --- | --- |
| `FloatingCard.tsx` | `FloatingCard`：卡在原来那个位置画一个看不见的锚点 `.hc-at`（`at` 给了就是被悬停的东西在卡的定位框里的框，13px 设计稿的 px，按字号换算；没给就是整个定位框：左栏的行、线视图的事实），卡本身 `fixed`，开 offset、flip、shift、size：先开在 `side`（`below` 下方、`above` 上方、`below-end` 下方靠右、`beside` 右侧），放不下按顺序换一边（右侧换左侧、下方、上方），不盖住锚点；推回 `within` 指的框里（离锚点最近的窗格、画布、左栏；不给就是页面）；卡宽照 CSS（`fit` 时和锚点一样宽），高度按那一边的空间封顶，放不下的裁掉（卡不接指针，滚不了）；滚动、窗口变化时跟着走。`anchor` 给了（轨道的条、日历的格，持有者自己记着被悬停的元素）就拿它当锚点、不画 `.hc-at`。`role` 默认 `tooltip`；地图的图例浮层用 `dialog` 和 `label`（人在里面点、能一直开着，决定 121-178 第 3 包）。`CardSide`。 |
| `HoverCard.tsx` | `HoverCard`：名字前的方块或点（`lead`，view-model 给的类名）、状态字和后面的原因（`state`）、键值行（`rows`，`clamp2` 是两行截断的 `.hc-sem`）、带方块的小列表和“还有 n 个”（`items`）、提示行（`hint`）。三种位置都经 `FloatingCard`：`rail`（`.lv-card`，行下方、和行一样宽，`up` 时先开在上方，在左栏里）、`map`（节点的框 `box`、`side` 下方或右侧、`within` 窗格或画布）、`anchor`（线视图的事实、控制、发送方式行，`side` 下方 / 下方靠右 / 上方）。`role="tooltip"`，不接指针，出现的短延时是 CSS 动画。 |
| `float.ts` | `FLOAT_GAP`（离锚点 6）、`FLOAT_EDGE`（贴边留 8），13px 设计稿的 px：悬停卡、图例浮层和提示条（`Tip`）共用的一份；文件不引别的，`Tip` 直接引它，不经 `index.ts`（经那里会绕外框回到 `Button` → `Tip` 成环）。 |
| `useHoverCard.ts` | `useHoverCard`：一组行里开着哪张卡；鼠标进出和键盘聚焦、失焦一样开关（`bind(id, 默认朝上)`，“朝上”是卡先开的那一边，放不下由 `FloatingCard` 翻过去）。 |
| `index.ts` | 对外导出。 |
