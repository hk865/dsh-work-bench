# src/web/pages/：每页一个文件夹

`rebuilt.ts` 的 `REBUILT_PAGES` 是页面的唯一一张表（按小写路由名，十页都在，类型要求每个路由一行）：`../routes.tsx` 用它懒加载这里的页面，一页一个包块，放在 `HostGate` 后面（没令牌的页面不加载它）。主对话、任务图、架构图三个路由是同一个 `workbench.tsx` 的 `Workbench`（决定 121-176）：任务图、架构图是对话旁边的大窗格，三个路由共用一个组件，开关大窗格时主对话不重挂（草稿、窗格都在）；Main、任务图、架构图各自仍是一个包块。宽屏打开 `/tasks`、`/architecture` 是主对话 + 大窗格，按 `useBigFit` 并排、叠放或放大成整页；窄屏直接打开是原来的整页（不挂 Main，页条左上角“回到对话”），窗口变宽后进来对话。主对话里“在大窗格里打开”“完整架构图”，和大窗格的“回到对话”“关闭大窗格”，都带着地址里开着的线（lead 12-01），放大、还原不改地址，对话不跳回秘书主对话。手动放大只对点它的那张图：回到对话、关闭或换成另一张图就结束，下次打开在对话旁边。左栏换目标时大窗格按目标重新开（页的 `key` 是目标）。拖左栏、改窗口时外框每帧重算，`Workbench` 只在画面真的变了（哪张图、目标、单独整页、放大、有没有地方）时重建页面，主对话和大窗格里的页不跟着每帧重画。

每页一个文件夹（做法见 [../README.md](../README.md)“怎么加一页”）：`<页>Page.tsx`、`queries.ts`（读）、`actions.ts`（写）、`<页>.css`、只给这页用的子组件、`README.md`。页面只用 `api/` 的 hook 读写，用 `components/` 的共用组件画，用 `view-model/` 的纯函数把回答变成页面数据（裁定 5–17）。

- 页面根元素（有外框的页是 `AppShell` 的 `page`）带 `data-page="<路由名>"`：`main`、`tasks`、`plan`、`decide`、`settings`、`done`、`member`、`chain`、`goals`、`architecture`。
- 页面 CSS 的选择器前缀一律包成 `:where([data-page="<路由名>"])`：直接写 `[data-page]` 会抬高优先级，压掉 kit 的焦点框（设置页截图查出）。
- `body` 的 `margin: 0` 和底色只在 `styles/shared.css` 写一条，页面 CSS 不再写。

| 文件夹 | 页 | 地址 |
| --- | --- | --- |
| [`Main/`](Main/README.md) | 主对话 | `/workbench/main?goal=&lineProject=&lineSession=` |
| [`TaskMap/`](TaskMap/README.md) | 任务图（主对话旁的大窗格，窄屏整页） | `/workbench/tasks?goal=&view=&task=` |
| [`Plan/`](Plan/README.md) | 计划 | `/workbench/plan?goal=&lineProject=&lineSession=` |
| [`Decide/`](Decide/README.md) | 需要你决定 | `/workbench/decide?goal=&tab=&card=`（开着线时加 `lineProject`、`lineSession`） |
| [`Settings/`](Settings/README.md) | 设置 | `/workbench/settings?goal=&from=` |
| [`Done/`](Done/README.md) | 交付 | `/workbench/done?goal=` |
| [`Member/`](Member/README.md) | 成员 | `/workbench/member?goal=&lineProject=&lineSession=` |
| [`Chain/`](Chain/README.md) | 执行链 | `/workbench/chain?goal=&lineProject=&lineSession=` |
| [`Goals/`](Goals/README.md) | 目标顺序与冲突 | `/workbench/goals?goal=` |
| [`ArchOverview/`](ArchOverview/README.md) | 架构图（主对话旁的大窗格，窄屏整页） | `/workbench/architecture?goal=&sem=&level=&node=` |

每页的测试在 `tests/web/pages/`（场景假 Host），真 Host + 真浏览器的冒烟在 `tests/e2e/<页>.e2e.test.ts`。
