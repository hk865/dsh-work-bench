# src/web/pages/Done/：交付页

`/workbench/done?goal=<目标>`，取代 `src/ui/boards/Done.dc.html`（前端重写的 Done 页规格，`docs/refactor/design/frontend-2026-11/` 的裁定 1–23）。一个目标做完以后看交付：中栏是五段折叠的交付（验收要求与证据、改动的文件、没有做的、返工与接续、用量）和本页加的对话行，底部是目标栏、“请知悉”交付卡（知道了、我要审查、有问题、问秘书）和输入框；右栏是这个目标的任务图和架构图（当前工作 = 这个目标改过的文件），旁边是文件、命令、Diff。没完成的目标也能打开：五段照画，底部只有输入框。

地址里有什么（裁定 4，replace）：`goal`（地址没带时用导航读选的那个补上）；左栏换目标改地址、留在本页。左栏的线链到成员页（裁定 13）。入口：主对话目标栏的“查看交付”和左栏（裁定 18）。不画（裁定 9）：轨迹页签、“与任务书不同”、用量的请求数和工作时长；验收段末尾的完成策略说明旧页从没画出来过，也不画，`completion-policies/read` 随之不读（lead 12-01 第 5 条）。

| 文件 | 负责什么 |
| --- | --- |
| `DonePage.tsx` | 路由页：读地址、页内状态（草稿和引用、问秘书/有问题、卡的“稍后处理”和“详情”、本页加的行，裁定 17），外框里放左栏、中栏（`DoneCentre`：页头、交付、本页的行、底部的目标栏 + 交付卡 + 输入框）、右栏（`DonePanel`）。卡上三个写的失败进对话的系统行，问秘书的失败进输入框脚注；在途时再点不再写。 |
| `queries.ts` | `useDoneRead`：导航读（和左栏、目标栏同一份）、唯一验收关口的验收轮、交付（只在目标已完成时）、`architecture/change-scope`、每个任务一次 `graph/detail` 摘要（并行、按任务缓存）、改动文件的工作区加减行数、返工和接续的 Run 与续做说明、用量（Run 都读完再读一次）、点开的报告正文（`materials/open`，读一次就留着）。互不依赖的并行；转换用 view-model 的 `adaptDone`。交付读被拒只让卡的三个动作变灰，单个 Run 读不到只少一行，报告读不到只在报告下写一句。 |
| `actions.ts` | `useDoneWrites`：知道了（`goals/accept-delivery`，钉交付读到的目标和阶段版本）、我要审查（`queries/ask`，问句带目标名，成功后链到秘书的线）、有问题（`messages/send` 人工干预）、问秘书（`requests/submit` + `requests/read`）。失败的字取 `api/error-text.ts`。 |
| `DeliveryCard.tsx` | 交付的五段：段头开合（“完全展开”档默认全开，换档重来），验收要求行和详情（一条检查写它的命令，几条写“n 条检查”；详情里每条检查各写命令（`Code`）和各轮结果，轮次行去重、只在两项之间放“·”，检查人是“你”；报告名是按钮（悬停是 `sha256:` 全值），点开后报告按 `StructuredOutput` 画成检查、命令、结果、输出尾部，原文折起；不跑命令的平台见证检查的报告画它的 `reportText`（Markdown），原文折起；不是 JSON 的报告照原样一段字），按模块分组的文件和改动它的任务，以后再做和提交与推送，返工与接续行，用量表（角色和 token 两列，数字分位）。 |
| `DoneMap.tsx` | 右栏的两张图：任务图（树 / 大纲、查找、进入一层、固定、悬停卡、依赖线、节点详情；选中任务用共用的 `readNodeDetail` 读 `graph/detail` 详情），架构图（当前工作画本目标改过的子模块，全部画整棵；只是本地切换）；两张图右键开节点页（`DoneNodePage`：只画详情，没有固定和进入这一层，`useAuxState` 的 `openNodePage`，同计划页、主对话）。图例（工具条的浮层，内容 `doneLegendOf`）和状态词是本页的；悬停卡的归属和节点详情的路径里目标写“目标 n”（路径用共用的 `crumbRow`），架构树的根写项目名（决定 121-178 第 3 包）。 |
| `done.css` | 旧画板 `<style>` 里这页独有的规则，选择器前缀包成 `:where([data-page="done"])`；页面底色和 `body` 边距在 `styles/shared.css`。 |

测试：`tests/web/pages/Done.test.tsx`（规格第 9 节的业务流程，场景 `tests/web/scenes/Done.scene.mjs`），`tests/e2e/done.e2e.test.ts`（真 Host + Chromium）。
