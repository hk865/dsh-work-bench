# src/web/pages/Goals/：目标页

`/workbench/goals?goal=<目标>`，取代 `src/ui/boards/Goals.dc.html`（前端重写的 Goals 页规格，`docs/refactor/design/frontend-2026-11/` 的裁定 1–23）。一个项目里所有目标的先后顺序和它们之间的冲突：中栏是目标列表（上移、下移，点开看进度、工作线、改动、自治、原因、在等什么）、第一张冲突卡（等前一个目标 / 调整顺序 / 接受风险并行）、这一页的记录，需要时底部弹出发给秘书的输入框；右栏是共用的辅助区，任务图、架构图两个页签画这次冲突。没有左栏（`AppShell` 不传 `rail`，根类名 `gx`）。

地址里只有 `goal`：它只决定“当前目标”那一行（`aria-current`）、问秘书记在哪个目标下和跨页链接；读的范围是这个目标所在的工作区（没有 `goal` 时第一个工作区，当前目标 = 按顺序第一个没完成的）。展开、选项、草稿、右栏页签都是页内状态（裁定 4）。

| 文件 | 负责什么 |
| --- | --- |
| `GoalsPage.tsx` | 路由页：读地址、页内状态（展开的行、选的处理办法、详情、动作失败的字、记录、输入框和引用、地图的范围/视图/选中/悬停），外框里放中栏（页头、顺序、冲突、记录、输入框）和右栏（`AuxPanelContainer`，地图和节点详情由本页传）。动作失败的字写在页头副标题末尾、“冲突”标题右侧和冲突卡脚三处，下一次 `goals/list` 读到新回答就清掉。读取中、整页读失败（带重试）、断流横条用共用状态件（裁定 10）。 |
| `queries.ts` | `useGoalsRead`：`?goal=` 的工作区（`scopeOfGoal`，同设置页）、`goals/list`、`lines/list`、`goals/conflicts`（只用 `cards[0]`，规格 Q5）、列表里 phase 为空的每行 `goals/display`、每个目标的 `tasks/query`（`not_found` 算没有计划）、有冲突卡时 `architecture/read`、每个 RUNNING 目标的 `workflow/driver-read`（`not_found` 跳过，别的失败只记控制台）。按接口分查询、互不依赖的并行（裁定 7），全部读到后用 view-model 的 `adaptGoals` 转一次；之后哪个读拿到新的答复（按答复对象本身，不按时刻）才再转。 |
| `actions.ts` | `useGoalsWrites`、`movedOrder`（移一步后的顺序，已在两端是 null）：上移/下移（`goals/reorder`，整个新顺序、钉每个目标的版本；已在两端不发）、冲突卡的“确定”（决定卡共用的 `useAnswerCard`：卡自己的 source 和 pins，调整顺序带列表顺序）、问秘书的发送（共用的 `useSubmitRequest`，`components/Composer/submit.ts`：`requests/submit` 带当前目标，再读一次 `requests/read` 取答复）。失败的字取 `api/error-text.ts`。文件页保存、命令行在共用右栏里。 |
| `GoalOrder.tsx` | “顺序”一节：每个目标一行（序号、名字（`InlineText`，行内代码和粗体照画）、状态行、上移/下移（纯图标的 `Button`，名字是提示条）、需要你决定数、方格），点名字展开 `kv`；标签行的说明是一行可关的提示（`Hint` 的 `goal-order`）。DOM 按目标 id 排、用 CSS `order` 摆位，移动后焦点还在那个目标的箭头上（规格 §6）。 |
| `ConflictSection.tsx` | “冲突”一节：冲突卡（标题、范围、要决定；详情的检测时间是本地 `localShortAt`；两个目标都要改的文件，点了在架构图里选中、不发请求；详情；三个处理办法用共用的 `DecisionOptions`，说明是 `view-model/goals.ts` 的 `CONFLICT_HOW`（需要你决定、主对话卡位、计划页的冲突卡同一套，决定 121-178 第 4 包）；问秘书、提示字、确定），答过后一行“已接受并行风险：… / 已决定”。“改主意”没接通（121-34），不画（裁定 9）。 |
| `GoalsMap.tsx` | 右栏两张图：架构图画两个目标都要改的文件的路径（或“两个目标的文件”），任务图画两个目标里改重叠文件的任务；每层其余节点是梳子上的小格子。工具行（树/大纲、图例（共用 `MapLegend` 的浮层，内容 `goalsLegendOf`）、任务图的整页查看）、范围开关和说明（放不下时截短，悬停看全文，共用规则 1）、共用 `MapThumb` 画行、悬停卡（共用 `HoverCard`）、节点详情（共用 `NodeDetail`；路径用共用的 `crumbRow`：项目名 / 目标 n / …，目标全名在悬停里）。悬停、点选、右键开节点页签都不读 Host（G33、G36）。地图卡和详情的“负责”是旧页的桩（恒为“未分配”），卡上不画；详情里写“—”（规格 Q2）。 |
| `pair.ts` | 两张图的纯数据（旧页 `pairModel`、`pairTaskModel` 和它们的计数句、卡、详情）：架构图每个文件挂上两个目标改它的任务，冲突卡没答时重叠文件是“需要你决定”；任务图是“项目 → 两个目标 → 阶段 → 任务”，改重叠文件的任务点亮；没有图时兜底的根也写项目名。布局本身在 `maps/`。导出：`pairCtxOf`、`archModel`、`taskModel`（三份模型），`pathTo`（到根的路径），`archRest`、`taskRest`（梳子那一行的话），`archTip`、`taskTip`、`taskSq`（悬停字、方格），`archCard`、`taskCard`（悬停卡），`archDetail`、`taskDetail`（节点详情），`fmt`（千分位）。 |
| `goals.css` | 旧画板 `<style>` 里这页独有的规则（两栏 + 分隔的网格、行、记录），选择器包成 `:where([data-page="goals"])`；任务图缩略的 `.tp-*` 在 `styles/shared.css`。 |

测试：`tests/web/pages/Goals.test.tsx`（规格第 9 节的业务流程，场景 `tests/web/scenes/Goals.scene.mjs`），`tests/e2e/goals.e2e.test.ts`（真 Host + Chromium）。
