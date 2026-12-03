# src/web/components/GoalBar/：目标栏

输入框上面那条目标栏和它的三张就地确认卡（共用组件规格 §4，以 Main 那份为准）。

| 文件 | 负责什么 |
| --- | --- |
| `GoalBar.tsx` | 展示组件：状态方块和词、原因（悬停看全文；栏宽 30rem 以下原因整段藏起，词和原因都在状态的悬停里，决定 121-178）、“需要你决定 n”（按钮或链接，前面是全站同一个暖色 decide 图标，和左栏、对话一样，第二批返工 C3）、进度、控制按钮（“跳到最新”是纯图标链接，说明是提示条 `Tip`）。`variant: 'task'` 是 Chain 的任务栏（“任务状态”、跳到最新、我来处理、继续）。写在途的按钮 `is-off` 加 `aria-disabled`，点了不动；失败的字画在栏上。 |
| `GoalConfirms.tsx` | `GoalCancelConfirm`（确认取消目标，列出会停下的执行）、`AcceptPartialConfirm`（要填理由才能确认）、`RequeueCopyConfirm`（复制成新目标，勾要带过去的干预）。都用 `ConfirmCard`。 |
| `goal-bar-view.ts` | `goalBarFactsOf(nav, 之后的请求数)`：状态、原因（断流、重读失败只由中栏顶的 `ConnectionNote` 说，这里不重复，裁定 10）、进度、哪些控制出现、“接受现有结果”什么时候给、目标是否已完成。 |
| `actions.ts` | 写：`useGoalControls`（暂停、继续、取消、重试恢复，一次只发一个）、`useAcceptPartial`、`useGoalAutonomy`、`useRequeueCopy`（读复制草稿，冲突时重读草稿、保留还在的勾）。每个写都用显示的那次读里的两个版本号（`shownGoalPinsOf`）。 |
| `GoalBarContainer.tsx` | 连上数据：和左栏共用导航读，三张卡开合和焦点（`useConfirmFocus`），控制回执交给页面（`onReport`）；卡开合时告诉页面（`onCardChange`：Main 的卡位和输入框让开，Plan 收起输入框）。Main 有“接受现有结果”“重试恢复”，目标完成后有“查看交付”到交付页（裁定 18）；Done 的按钮说明是补做任务的话。页面没有在显示的目标（`nav.hasGoal` 为假）时整条不画，不写空的状态和进度，由页面的空状态顶上（W8）。 |
| `goal-bar.css` | 有“接受现有结果”时栏可以换行，用不了时变淡（Main 的板内规则）。 |
| `index.ts` | 对外导出。 |
