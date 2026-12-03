# src/web/pages/Plan/：计划页

`/workbench/plan?goal=<目标>`，取代 `src/ui/boards/Plan.dc.html`（前端重写的 Plan 页规格，`docs/refactor/design/frontend-2026-11/` 的裁定 1–23）。一个目标从“人提需求”到“方案采用”的那一段：冲突卡、目标卡、方案卡、版本行、计划通知、缺项行都在秘书主对话里；也能在中栏打开一条工作线。右栏是这个目标已采用的计划（任务图）和架构图，旁边是文件、命令、Diff。

地址里有什么（裁定 4，replace）：`goal`（地址没带时用读到的那个补上），开着的线 `lineProject`、`lineSession`（线已不在左栏里就回主对话）。左栏别的目标链到主对话，不在本页切（规格 Q3）。

| 文件 | 负责什么 |
| --- | --- |
| `PlanPage.tsx` | 路由页：读地址、页内状态（对话/轨迹、显示档、展开的块、草稿和引用、卡位、停止失败、右栏地图的选中），外框里放左栏、中栏（`PlanCentre`：页头、对话或轨迹、底部的目标栏 + 决定卡 + 输入框，或线视图）、右栏（`PlanPanel`）。采用遇到“正在停下受影响的工作”时按目标记在页内状态里，受影响的任务停了就用新请求号再采用一次；离开本页不续等（规格 Q7）。采用成功后候选关闭，那一版画成只读“已采用”卡。 |
| `queries.ts` | `usePlanRead`（和 `goalRefOf`，一个目标的引用）：导航读（和左栏、目标栏同一份）、`main/read` 第 1 页、卡队列（`decisions/queue` 翻到底，加卡上别的目标的任务图）、最新一轮方案的 `plans/request-candidate` 和 `decisions/candidate-card`、`plans/versions`；轨迹页签开着才读 `sessions/history`。互不依赖的并行；转换用 view-model 的 `adaptMain` + `adaptPlan`。候选读失败只让方案卡说“还没接通”，卡队列读失败只藏卡。 |
| `actions.ts` | `usePlanWrites`：确认目标卡（`goals/confirm-draft`）、选方案（`requests/select-idea`）、采用（`plans/apply`，只钉目标的版本）、问秘书（`requests/submit` + `requests/read`）、在对话里改方案（`requests/ask` regenerate）、停止查询型命令（`queries/cancel`）。失败的字取 `api/error-text.ts`，抛 `PlanWriteError`（`keep`：采用撞上 busy 时这句留到下一次采用或发送）。卡的答复和问秘书用 DecisionCard 的写 hook。 |
| `PlanThread.tsx` | 对话列（轨迹 `TraceLedger` 上面一行可关的说明 `plan-trace`）：你的话、回答（`AgentProse`：Markdown，计划回答给摘要）、平台的路由轮（一条系统行）、每一轮的 Run 块（自己读步骤，活的开着时 5 秒重读）、首读失败的一行和重试；版本行（说明用 `InlineText` 的 `wrap` 画出行内代码、整句折行，决定 121-178）、计划通知、缺项行（“让秘书补检查”预填输入框）；轨迹页签的原始记录表。 |
| `PlanCards.tsx` | 冲突卡（选中的处理办法下写它做什么，和需要你决定同一套说明，决定 121-178 第 4 包）、目标卡（草稿目标是目标全文，按 Markdown 画，决定 121-178；自治档菜单只有草稿那一档能点）、方案卡（这一版改了什么、选项和按 Markdown 画的方案说明、任务/检查、在对话里修改、采用方案 X）。旧画板灰着写“还没接通”的范围/约束明细、风险、版本行“展开”不画（裁定 9）。 |
| `PlanMap.tsx` | 右栏的两张图：任务图是“目标 → 阶段 → 梳子上的任务”，放不下时可拖；架构图分当前工作/全部，冲突卡点亮两个目标都要改的文件，范围行的说明放不下时截短、悬停看全文（共用规则 1）。悬停卡、节点详情（树上先画，任务的 `graph/detail` 用共用的 `readNodeDetail` 读，读到后换成读到的）、节点页签、Plan 自己的工具行和图例（“图例”按钮开共用 `MapLegend` 的浮层，内容 `planLegendOf`，决定 121-178 第 3 包；悬停卡的归属和节点详情的路径里目标写“目标 n”（路径用共用的 `crumbRow`），架构树的根写项目名）。示例残留（目标 1 的重叠文件表、“这一版的改动”开关）不搬。 |
| `plan.css` | 旧画板 `<style>` 里这页独有的规则，选择器前缀包成 `:where([data-page="plan"])`；页面底色和 `body` 边距在 `styles/shared.css`。 |

测试：`tests/web/pages/Plan.test.tsx`（规格第 9 节的业务流程，场景 `tests/web/scenes/Plan.scene.mjs`），`tests/e2e/plan.e2e.test.ts`（真 Host + Chromium）。
