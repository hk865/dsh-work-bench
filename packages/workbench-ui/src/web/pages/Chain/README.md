# src/web/pages/Chain/：执行链页

`/workbench/chain?goal=<目标>&lineProject=<项目>&lineSession=<会话>`，取代 `src/ui/boards/Chain.dc.html`（前端重写的 Chain 页规格，`docs/refactor/design/frontend-2026-11/` 的裁定 1–23）。一条工作线（通常是执行者线）的执行链：最近 10 次尝试，每次的接续说明、领取时的计划、连过的主机、过程（Run 的步骤）和每轮正式检查；“轨迹”页签列原始记录，点一行在右栏看整条。底部任务条是任务状态、原因、自动返工次数和这条线的控制。

地址里有什么（裁定 4，replace）：`goal`（没带时补上读到的那个）和打开的线 `lineProject`、`lineSession`（两个成对才算；没有时用这个目标的第一条执行者线，再没有用第一条不是秘书的线）。点左栏别的线就把中间换成那条线的执行链，线也写进地址；本页一开始看的线是“自己的线”，看别的线时页头有“回到 <它>”（规格 Q2）。旧页在执行链下面多画的那块线视图不搬（裁定 13），它的“整页查看”（链到成员页，只在执行者线上）放在页头。

| 文件 | 负责什么 |
| --- | --- |
| `ChainPage.tsx` | 路由页：读地址、页内状态（对话/轨迹、筛选、选中的记录、过程组/检查轮/单步的展开、取消确认卡），外框里放左栏（共用 `RailContainer`，秘书线链到主对话）、中栏（页头、执行链或轨迹、任务条）、右栏（只在轨迹选了一行时开）。四种页面状态：加载中、整页读失败带重试、三句空状态、中栏顶的断流横条。 |
| `queries.ts` | `useChainRead`（和 `goalRefOf`、`defaultLineOf`）：boot `readChain` 按接口拆开。导航读和左栏同一份；线的 `lines/read`、执行记录（`lines/page` 翻到末页，留最新 10 条）、本目标的“需要你决定”数并行；再对每个画出的 Run 并行读 `executions/read`、`executions/history`（只读 200 条，不往后翻）、`executions/brief`（有接续的）、`verification/round`（先按 Run 读主题轮，再按链上每轮读）、`network/read`（已结束的读到就不再读）、步骤第一页；线的任务属于别的目标时读那个目标的 `tasks/query`；轨迹里选中的 artifact 记录读 `materials/open`。`controls/read` 不读（裁定 7）。转换用 view-model 的 `adaptChain`。 |
| `actions.ts` | `useChainActions`：线视图的写 hook（`components/LineView/actions.ts` 的 `useLineActions`，同一时刻只发一次、控制自己的版本、继续走暂停中断任务的 `continue`），重新入队的理由是“人工重新入队”。失败的字只属于写它的那个任务条：下一次点就清掉，换了任务条不显示。 |
| `ChainThread.tsx` | 对话页签：每次尝试的头一行（时间是本地 `localShortAt`）、接续说明、计划和主机两行、过程组（共用 `useRunSteps` 读步骤：再看 50 步、开着的在跑 Run 5 秒续读、长命令的“正在跑，已 n 分钟”和“停止”（规格 Q3，开任务条的取消确认卡）；行是这页的一行一步按钮，点开看详情和“在轨迹里看原始记录”；步骤的路径和命令用等宽字，类由 `RunBlock` 的 `stepObjClassOf` 给）、每轮正式检查（先列没过的，“其余 n 项通过”展开；检查的命令用等宽字，见证和审阅结论不是命令、照常；检查行 `.stp.is-check` 一行只缩命令：命令一行、带省略号和悬停全文，结果字不缩；点开后详情里是完整命令（`Code`，能展开、复制）和原因一行，决定 121-178）。接续说明里失败的检查一条一行（阶段写中文、报告写 12 位短号，悬停看全值）。完全展开时过程组不画头。 |
| `ChainTrace.tsx` | 轨迹页签：上面一行可关的说明（`Hint` 的 `chain-trace`）；按尝试分节的原始记录表，每行的时间是本地的时分秒（view-model 算好的 `time`，`localClockOf` 带秒；同一次尝试同一天），摘要结尾的路径或命令用等宽字（view-model 的 `mono`，和对话里的步骤一样，决定 121-178）；筛选全部/推理/工具调用/消息（“检查”筛选没接通，不画，裁定 9）；右栏的整条记录（json 原文，或读来的正文）。 |
| `ChainDock.tsx` | 任务条：共用 `GoalBar` 的任务变体（状态、原因、自动返工、跳到最新、暂停/继续/取消/重新入队/我来处理/继续）和就地的“取消这次执行”确认卡。没有任务（目标没有计划）就没有任务条，不算错。 |
| `chain.css` | 旧画板 `<style>` 里这页独有的规则，选择器前缀包成 `:where([data-page="chain"])`；页面底色和 `body` 边距、左栏工作线的两行行（和成员页同值）在 `styles/shared.css`。 |

测试：`tests/web/pages/chain.test.tsx`（规格第 9 节的业务流程，场景 `tests/web/scenes/Chain.scene.mjs`、`Chain-archived.scene.mjs`），`tests/e2e/chain.e2e.test.ts`（真 Host + Chromium）。
