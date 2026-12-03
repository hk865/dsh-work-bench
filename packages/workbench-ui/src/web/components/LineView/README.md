# src/web/components/LineView/：线视图

在中栏打开一条工作线时画的那一块：页头、事实和控制、它的记录、问一问（只读）/直接干预的输入框，或者取代输入框的“取消这次执行”确认卡（共用组件规格 §5；裁定 13：只有一个线视图，以 Main = Plan 那份为准，Main、Plan、Decide、Member 都用它）。DOM 结构、类名、aria 和文字照 `Main.dc.html:1029-1369` 的模板，样式全在 kit.css §19，没有自己的 CSS。

| 文件 | 负责什么 |
| --- | --- |
| `LineView.tsx` | 展示组件：只吃数据和回调。管界面状态：哪张悬停卡开着（`useHoverCard`）、确认卡开没开（焦点照 `useConfirmFocus`）、问一问还是直接干预、哪个 Run 块展开（按 Run 记，活的和“详细/完全展开”默认展开）、发出直接干预后脚注的回执、信息块收没收（`收起工作线信息` / `展开工作线信息`；没点过时，窗口 760px 高或更矮就收着；收着只剩状态 · 任务 · 尝试一行，决定 121-178）。信息块最多占中栏 40%、内部滚，记录至少留 7.5rem。 |
| `LineHead.tsx` | 页头：回到主对话（按钮或链接）、线名、目标、整页查看（任务线去执行链，别的去成员页）、右栏按钮。 |
| `LineFacts.tsx` | 事实：状态（活的点、推进中的按钮、静止）、任务（选中 / 链接 / 纯字，Main 和 Plan 用纯字）、负责、尝试、工作记录、正在做 / 原因 / 最近一步。状态、任务、尝试带 `.is-sum`（收起时留下的那一行：只有任务名缩，带省略号，状态和尝试不缩；外框 clip，kit.css）。任务名的悬停是“全名 · 点了做什么”，纯字没有说明时只写全名。 |
| `LineControls.tsx` | 控制：暂停、继续、取消、重新入队、我来处理、继续（放开核对记录），六个共用一个“写入中”；后面接 Member 的按钮（`extraActions`）。 |
| `LineRecord.tsx` | 记录：横幅（裁定 16）、日分隔、尝试分隔、Run 块（`RunBlock`）、检查 / 咨询 / 对话行（平台发的消息用 `TextParts`，整行悬停是原文；正文读不到时照旧写“对话回合”）、智能体发来的消息（`AgentProse`：来自谁、两个词、悬停的时间，正文按 Markdown）、你发的直接干预（气泡、已排队 → 已送达 → 已生效 / 被拒绝、原因、回复）；后面接 Member 的提示行（`notes`）。kit.css 让它从底部画起，打开就是最新的几行。`LineRunReaderContext`：容器给每个 Run 块自己读步骤用；没有它（组件测试）就画记录里已有的步骤。 |
| `LineComposer.tsx` | 输入框：两种发法的单选、草稿（每条线每种发法各一份，页签开着就留着）、脚注、发送。线视图发的话不带主草稿的引用（SPEC-18）。 |
| `line-view.ts` | 纯规则：从左栏的行、线的读（`MemberLine`）和记录（`LvRecord`）算出页头、事实、控制、横幅（`lineViewOf`）、记录的行（`recordItemsOf`；线消息按 `voice` 分：智能体的是 `say`，平台的对话行带 `parts`/`title`）、Run 行的头（`runHeadOf`）、悬停卡的字（`tipCardOf`）、脚注（`footOf`）、取消卡的句子（`confirmLineOf`）。 |
| `LineViewContainer.tsx` | 连上数据的容器：按地址里的线（`lineKey`，裁定 4）读、写，左栏里已经没有这条线就什么都不画（页面回到默认显示）。 |
| `queries.ts` | `useLineRead`：照 boot `readLineFacts` 读一条线，一次读一个路由，互不依赖的并行；消息正文读到一次就不再重读（裁定 7）；每个 Run 先读第一页步骤。整块读齐之前、分叉的线、读失败时只画左栏那一行（SPEC-6）；读齐过一次之后，后来的读没回来时照旧显示上一次的。 |
| `actions.ts` | `useLineActions`（线可以是 Member 的整条线，也可以是 Chain 任务条要的几项 `LineWriteTarget`；重新入队的理由可换，Chain 是“人工重新入队”）：暂停 / 继续 / 取消（`controls/submit`，带控制自己的版本）、暂停中断的任务的继续（`tasks/requeue`）、重新入队、我来处理和放开（`unknown-call-reviews/hold`、`release-hold`）、问一问（`queries/ask`）、直接干预（`messages/send`，`person_intervention`）。失败的字照 boot 用 `error-text.ts` 的函数，写在输入框脚注里，下一次写入时清掉（SPEC-9）。 |
| `index.ts` | 对外导出：`LineView`、`LineViewContainer` 和它们的类型；成员页自己组装线视图用的 `useLineRead`、`useLineActions`、`LineRunReaderContext`。 |

成员页的槽（都是可选的，别的页不给就和原来一样）：`headExtra`（页头里“整页查看”之前：对话 / 轨迹、显示档位）；`body`（代替记录：轨迹、在中间查看的旧记录）；`recordTop`（记录最前：接续说明）；`factCards`（状态静止时的悬停卡，如等回复在等谁；任务链接的悬停卡，如领取时用的计划）；`leadFacts`（状态后面加的事实：成员页的“职责”“负责范围”）；`dockSlot` 给了就占输入框的位置（取消卡优先）；`pageTo` 的一项给 `''` 时不画“整页查看”（成员页自己）。记录按真实时刻排序（`LvEntry`/`LvAct` 的 `ms`，Member 规格 Q13），不按显示的 `MM-DD HH:mm`。

## 用法

```tsx
<LineViewContainer scope={nav.scope} nav={nav} lineKey={{ projectId, sessionId }} density={density}
  back={{ kind: 'button', onBack: closeLine }} onTogglePanel={panel.toggle} onOpenPath={openFileInAux} />
```

Decide、Member、执行链这类中栏不是主对话的页，`back` 用 `{ kind: 'link', to }` 回到本页；Member 用 `extraActions`、`notes`、`dockSlot` 放它自己的认定结果、重新启用、归档、换手和它们的卡（见 `pages/Member/MemberCentre.tsx`：它直接用 `LineView` 和上面两个 hook 组装，好让自己的写和线视图的控制共用一个脚注和“写入中”）。

## 不搬的

示例模式的本地模拟（`lvCtl`、`lvLog`、时钟、“到达安全点”、只读副本的回答）、示例里的引用气泡、Member 的“填入示例”（裁定 5）。参与者页、接续说明、待核对的 Query、`sessions/facts` 线视图不画，不读（裁定 7）。
