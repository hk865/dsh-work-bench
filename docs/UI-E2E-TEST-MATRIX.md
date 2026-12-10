# `dsh-workbench` Web UI 端到端测试矩阵（Stage 1C 定稿）

> **适用视口：`2560 × 1440` CSS px**（DPR 1、浏览器缩放 100%、字号 13、无已保存布局偏好、右栏显示、窗格布局 `one`）。所有布局断言以该视口为准；其它视口仅在 §1.1 的断点用例中作为对照。
>
> **基线**：`dsh-workbench` 工作树 `8d44fc8`（2026-12-05 只读核对）。本文是 Stage 1C 定稿：只定义测试目标与验收断言；**本阶段不修改任何业务源码、`tests/` 或 `../refs/*`**。
>
> **依据**：所有“真实行为”均来自当前源码逐行核对（§6 源码索引）。浏览器渲染、hit-test、favicon 实际请求、键盘实际位移等运行态事实在本文中标 **【未实跑】**，由 Stage 2 执行时采集。
>
> **给 Stage 2 的交付口径**：本文 §3 是 `seed_e2e_env.mjs` 的种子需求契约；§4 是结果记录与门禁；§5 是已确认缺陷与“修复后必过”清单。

---

## 0. 审计结论（先读这一节）

### 0.1 四处重点映射的裁定

| 主题 | 裁定 | 权威依据（路径:行） | 对矩阵的直接影响 |
|---|---|---|---|
| `note_review` 的权威字段 | **当前卡上没有“笔记标题 / 可辨 ID / 真实来源时间”三者**。笔记的展示身份由 `renderNoteHeader` 组合（类别 + 锚点 + `conclusion`），契约里**没有 `title` 字段**；`noteId` 是唯一权威 ID；笔记 head 契约**没有 `updatedAt`**（只有 `createdAt` 与 version `at`），文件层 meta 才有可选 `updatedAt`（`verify_note` 成功时写入当前时间）。adapter 只把 `noteId/path/changedPaths` 投影到卡，时间用 `openedAt = nowIso`。 | `packages/workbench-ui/src/contracts/note.ts:265-279,316-355`；`packages/workbench-graph/src/codec.ts:94-119`；`packages/workbench-graph/src/doc-linter.ts:42-47`；`packages/workbench-graph/src/knowledge-store-ops.ts:500-560`；`packages/workbench-ui/src/adapter/project-decisions.ts:384-433`；`packages/workbench-ui/src/web/view-model/decide.ts:535-539,1786-1797,1815-1816` | E2E-04a 的标题/ID/时间断言当前必 FAIL，必须标 **【S2】**；04a 的路径还缺 `all=1`，否则 project-subject 卡被过滤 |
| “四种正交处置”（`deferred / cancelled / superseded / future_intent`） | **分层纠正**：Plan/Task 契约的 `Disposition` 是 `active / deferred / cancelled / superseded`（4 值，含 active）；`future_intent` 是 **Epic 节点层** `EpicNodeDisposition`（5 值）的一个原始值，adapter 把它折叠成 **`active + executionIntent:'plan_only'`** → UI 显示 `future` / “未来意图”，**不是** Task 的第 4 种处置。真正落到 UI 的非 active 处置是 `deferred`（已延后，可入“未排定”带或正常节点）、`cancelled`、`superseded`（后两者不画在图里，只计数）。Tasks 与 Decide 共用同一 `TaskRow.disposition`：TaskMap 用 band/dropped 分词，Decide 不按处置过滤、只在动作层对 inactive 只留恢复/取消，gate 任务永不给处置动作；Decide 的 counts 不分处置。 | `packages/workbench-ui/src/contracts/plan.ts:6-7`；`packages/roles-epic/src/epic-service.ts:11-22`；`packages/workbench-ui/src/adapter/project-tasks.ts:158-166`；`packages/workbench-ui/src/web/view-model/task-map.ts:248-261,750-763,817-821` | E2E-03 必须按“Epic 9 态 → 契约 Phase 7 态 → UI 显示 14 词”三层断言；删除“future_intent 是处置态”的写法 |
| `deepenArchitecture` 与正式采纳 | **能深化 ≠ 能正式采纳，但深化会直接写正式 catalog**。`workspaces/exploration/deepen` 调 `deepenArchitecture`，真实落盘 `.workbench/architecture.json` 与 `.workbench/modules/*.json`，`architecture/read` 立即读到（未 git commit 也读得到）；正式 `architecture/adopt-initial\|revise\|capture`、`proposals/read`、`versions`、`compare*`、`impact`、`initialization/adopt` 只有契约声明、无 handler → 404 `未实现的核心路由`；UI 无任何“采纳/修订架构”入口；唯一的“提交”是 `knowledge/commit`（git 提交 `.workbench`），不是采纳。 | `packages/workbench-ui/src/adapter/routes-architecture.ts:282-321`；`packages/workbench-graph/src/architecture-bootstrap.ts:291-524`；`packages/workbench-ui/src/contracts/host-http.ts:234-246,448`；`packages/workbench-ui/src/adapter.ts:477-487`；`packages/workbench-ui/src/web/pages/ArchOverview/ArchOverviewPage.tsx:181-206` | E2E-02c 改为 **API mutation** 用例；UI 的“再深一层/停止探索/继续探索”**当前不可达**（`role-lines/operations` 恒返回空数组），标 **【BLOCKED】**；正式采纳改 404 契约负例 |
| `defer` API 与前端“稍后处理/推迟” | **没有 defer 路由**；UI“稍后处理”是**纯本地关掉卡**（清 `card` 查询参数 + `cardClosed`，不发请求、不切下一张）；“下一条”才是本地换卡。真实“推迟”只有两条：① 卡选项 `effect:'defer'` → `decisions/answer`（服务端只认 `optionId`，`effect` 无消费者；`note_review` 的 `defer_note` 无域写，只把回答记进内存 `answeredCards`）；② Task 卡“延后任务” → `plans/propose` + `plans/apply`（本 adapter 两个路由是 **stub**，不改变节点处置）。`deferred` 处置态 ≠ defer 回答。 | `packages/workbench-ui/src/web/components/DecisionCard/DecisionCardHead.tsx:20-21,35-37`；`packages/workbench-ui/src/web/pages/Decide/DecidePage.tsx:144`；`packages/workbench-ui/src/adapter/routes-requests-decisions.ts:364-392,462-485`；`packages/workbench-ui/src/web/pages/Decide/actions.ts:122-172` | E2E-04e 必须拆成“本地关卡 / 卡选项回答 / Task 计划改动（stub）”三条路径，并明确刷新与 Host 重启两种生命周期 |

### 0.2 必须从 Astra 草案删除或改写的断言

> 本节表格左列引号中的“四区”“`line-through`”“`PaneSplit`”“`RightBar`”等是**待废弃的草案/历史文档术语**，仅用于对照说明；真实 UI 不使用这些词（真实结构见 §1.1 与 §6）。

| 草案原话/位置 | 真实情况 | 定稿处理 |
|---|---|---|
| “四区”布局 | 真实是 **五列 grid**（`rail｜0｜main(=centre)｜0｜panel`），Main 打开大窗格时 **七列**；“四区”只在历史 docs 出现，不是 UI 事实 | 全部改写为“五列壳 / 大窗格七列”，见 §1.1、E2E-01a |
| “`line-through`”删除线 | `packages/` 与 `docs/` 均 0 处；取消/归档只灰化 | 保留“无删除线要求”，不新增任何删除线断言 |
| `PaneSplit` / `RightBar` | 两个组件**不存在**（`PaneSplit` 只是 `usePaneSplits` 子串）；真实等价物是 `SplitHandle`、`Panes/PaneGrid`+`PaneHandle`、`aside.panel`+`AuxPanel/*` | 所有选择器改用真实组件/aria/class |
| 2560 下默认 rail/panel = 232/480 | 实际 **rail 232 / main 728 / panel 1600**；480 只是 `--panel-w` 基准（1440 时约等于 480）；`/tasks`、`/architecture` 是 232/728/1120(big)/480(rest) | 见 §1.1 实测推导表 |
| “前端最多读取 1000 行” | `allPages` 的 guard 是 **1000 页 × 每页 100 行**（最多约 10 万行）；真正 `partial` 来自后端扫描 **500 个目录** | E2E-05c 改写 |
| 归档 `exact/partial/unavailable` 有 UI 文案 | 前端 `useArchivedLines` 只取 `rows`；`withoutArchivedAt` 唯一引用是 `chain.ts:677` 且上游恒 `null`；**UI 无三态出口** | 05c/05d 改为 `【API】` 断言 + 记录 UI 缺口（D08） |
| 归档数量“已归档 n”= 展开行数 | n 来自 `lines/list.counts.archived`，**只等于 Epic 已完成节点投影**；展开列表 = Epic ∪ DSH 会话，可能不等；DSH-only 归档时 `counts.archived=0` → 入口消失 | 05a/05b 分开断言 |
| 归档读取失败“显示并可恢复” | 失败静默（`rows=null`，无文案/无重试，只有 2s 自动重试） | 05d 记 D08，当前断言为“静默失败” |
| `/decide?goal=A&tab=open` 能看 note 卡 | `goal` 过滤会丢弃 **project-subject** 的 note 卡；必须 `&all=1` 或不带 goal | 04a 路径改正 |
| note 卡“标题/ID/时间”可区分 | 标题恒 `注记复核`；可见区无 noteId；行时间 = `openedAt=nowIso` 每次读都变；Dock 卡不显示时间；详情为空 | 04a 标 **【S2】**，见 D01 |
| “答复待应用”中间态 | 本 adapter `answeredPendingApplication` 恒空、`countsComplete` 恒 true、`sections` 入参被忽略、作答即 `state:'applied'` | 04b/04d/04g 删除该状态；R4 的 `countsComplete=false` 前置改为不可构造 |
| “UI‘稍后处理’只是切卡” | 它是**关卡**（清 card 参数），不是切卡；“下一条”才是换卡；两者都无请求 | 04e 改写 |
| Goals 冲突“三种处理办法” | 后端 `goals/conflicts` 当前只产 **2 个选项**（`唤醒 Advisor 定向纠偏受影响节点`、`串行化重叠工作流`）；`CONFLICT_HOW` 的 `wait/order/parallel` 三词无数据命中 | 06a 改为“按实际选项断言”，记 D12 |
| Plan 页“选版本” | 无版本选择控件；只有“已采用的计划 · 第 n 版”文本；`plans/versions` 是读，不是选择器 | 03c 改写 |
| Chain“切两种行视图” | 密度菜单 4 档：`每次尝试一行 / 每段过程一行 / 过程和检查展开 / 每个步骤一行` | 03c 改写 |
| favicon 探针“应成功或有效无内容” | `index.html` 无 icon；`/workbench/favicon.ico` → 404 JSON `未知工作台路径 favicon.ico`；独立服根 `/favicon.ico` → 404 `路径不在 /workbench 前缀内` | **S2 已修复**（Stage 2A）：07b 断言 200 |
| SSE “未知 head → reset” | 服务端从不产生 `head_unknown`（仅契约类型有）；超前游标是 `cursor_unknown` | 07d 改正为三种 reason |
| Settings “填回默认值”按钮 | TokenBlock **没有**该按钮；回默认 = 清空输入框后保存（发 `null`）；该按钮只在工作线上限与命令资源块 | 06d 改写 |
| Settings “真实存储可读写” | `settingsState` 是 adapter **进程内对象**；页面刷新保留，**Host 重启丢失** | 06d/08c 区分浏览器刷新与 Host 重启 |
| 其余“运行/进度/停止/继续探索”UI | 当前 `role-lines/operations` 恒空 → 这些控件永不出现 | 02c 标 **【BLOCKED】** |

### 0.3 本次审计新增的分支

- 五列/七列壳与 2560 精确像素、1240/960 断点、分隔条 16/64 键盘步长（E2E-01a）。
- 归档 `withoutArchivedAt` 三态 **API 级**断言、`counts.archived` 与展开行的差异、DSH-only 入口不可达（E2E-05）。
- Settings 单位 bug 的 4 处可见文本、保存不自动重读、服务端无 max 夹紧（E2E-06c/d/e）。
- SSE 双 cursor（SSE `id` 与 `change.data.cursor`）、驱逐边界 513 次 publish、容量与 hidden 语义（E2E-07）。
- 计划处置写路径为 stub 的“假成功”断言（E2E-03e）、`tasks/requeue` 与 `tasks/hold/release` 的真实 SQLite 写（E2E-03f）。
- 架构：深化直接改 catalog、`moduleId` 入参 bug、回执恒成功、停止 no-op、继续探索重写 catalog、正式采纳 404（E2E-02c/02f）。
- 观测：读时懒捕获（404 只能由未注入 `CodeAnalysisService` 或 capture 失败构造）、观测边 UI 永不渲染（E2E-02a/02b）。
- overlay：真实服务 `overlayAvailability` 恒 `ready`、`catalogIncomplete` 被丢弃的“伪零碰撞”风险（E2E-02e）。
- 决策队列：`sections` 被忽略、三数组恒返回、goal 过滤后 counts 不重算、通知分类坍缩（E2E-04g）。

### 0.4 架构探索/提交的 UI 触发条件与按钮文案（重点核查项）

| 动作 | 逐字按钮文案 | 出现/可用条件（源码） | 真实写路径与边界 |
|---|---|---|---|
| 再深一层 | `再深一层` | ArchOverview 节点详情；需选中 catalog 模块，且该 workspace 有 completed 的 `cold_start:<projectId>` 或 `workspace_join:<workspaceId>` operation（`role-lines/operations` 提供）；当前该路由恒返回 `[]` → **永不出现** | `workspaces/exploration/deepen`；当前 handler 读 `input.input.module.moduleId` 而前端放在 `input.module` → 恒 `undefined`，等价全量深化；真实写 catalog 文件；回执恒 `{explored:true,deepened:true}` |
| 停止探索 / 继续探索 | `停止探索` / `继续探索` | 初始化探索行（cold_start / workspace_join）phase 为 accepted/running；`result.status='waiting'` 显示 `继续探索`，否则 `停止探索`；follow-up 被 hold 且无 cold_start/join 时另出一行 `继续探索`；当前同样因 operations 恒空而**永不出现** | `workspaces/exploration/stop` 是 no-op；`workspaces/exploration/continue` 会调 `bootstrapArchitecture` 重写 catalog/baseline |
| 提交架构图和注记 | `提交架构图和注记`（ConfirmCard 内 `提交` / `不提交`） | 标题区在 `knowledge/status.dirty > 0` 且 workspace 非 `knowledgeLocalOnly` 时出现；默认说明 `更新架构图和注记（n 个文件）` | `knowledge/commit`：真实 `git add -- .workbench` + `git commit`；失败 409 `git_error`；**不是采纳** |
| 采纳 / 修订架构 | 无控件（不存在） | 无 UI 触发条件 | `architecture/adopt-initial\|revise\|capture`、`proposals/read`、`versions`、`compare*`、`impact`、`initialization/adopt` 均无 handler → 404 `未实现的核心路由` |

> 说明：上表按钮文案来自 ArchOverview 源码；`再深一层`/`停止探索`/`继续探索` 在当前实现不可达，E2E-02c 因此标 **【BLOCKED】**。正式采纳没有 UI，也没有 handler，E2E-02f 只做 404 契约负例。

---

## 1. 执行口径

### 纯看屏浏览器验收（Screen-Only Browser Agent E2E）

接口级 Vitest 联调验证请求、响应和状态变化。纯看屏验收回答另一个问题：用户能否在真实页面上找到入口、完成操作并看懂结果。主控 Agent 可通过 DSH `dsh-browser-use` 使用 Playwright MCP、Chrome DevTools MCP 或 Stagehand，也可使用 `computer-use` 或委托 Antigravity 的 `browser` subagent。无论选用哪个驱动，Agent 都只从截图观察界面，通过点击、输入、按键、滚动和切页操作，不读取 DOM、可访问性树或网络响应，不执行页面脚本，也不绕过前端直调后端。

使用 §3 的既有夹具，按 E2E-08a/b 走完 `/workbench` 下的十个页面。按所见控件完成用例，例如从主页打开任务图并选择节点，或在设置页输入上限、保存并刷新。将动作前后截图与夹具的预期对象、文案和计数对应，逐项记录 `PASS`、`FAIL` 或 `BLOCKED`。控件被遮挡导致无法点击时记录失败，缺少必要入口时按用例记录阻塞。§1.1 的 DOM 尺寸、§1.3 的 HTTP/SSE 事实及 `【API】` 断言由独立联调采集，不能代替屏幕操作证据。

### 1.1 视口、布局与默认值（2560 × 1440）

执行约定：DPR 1、缩放 100%、字号 13（`useUiScale=1`，1 rem = 16 px）、清空 `workbench.*` 偏好、右栏显示、窗格布局 `one`、不拖动分隔条。宽度为按源码公式的静态推导，执行时用 `getBoundingClientRect()` 与 `getComputedStyle()` 复核（**【未实跑】**）。

真实壳层 DOM：`div.kit.app.is-split[data-page]` → `nav.rail[aria-label="项目、目标与工作线"]` / `.split-handle.for-rail` / `main.main`（其内是 centre/正文列）/ `.split-handle.for-panel` / `section.big-pane`（仅 Main 的 tasks/architecture）/ `aside.panel[aria-label=<页面给的辅助区名>]`；`/goals` 用 `.gx` 无 rail，`/settings` 用 `.kit.st` 整页。真实组件是 `SplitHandle`、`Panes/PaneGrid`+`PaneHandle`、`AuxPanel/*`；**没有** `PaneSplit`/`RightBar` 组件，也没有“四区”DOM。

| 页面 | 预期布局（2560 × 1440） | 说明 |
|---|---|---|
| `/main`、`/plan`、`/decide`、`/done`、`/member`、`/chain`（右栏显示） | `nav.rail` **232**、`main.main` **728**、`aside.panel` **1600**；正文列 `--read-w` 640 居中；分隔条 DOM 宽 0、命中区约 8 px | 右栏 = `max(480, 窗口−rail−640−88)`，上限 `窗口−rail−360`；2560 下余量全给右栏 |
| `/tasks`、`/architecture` | `nav.rail` 232、中栏 **728**、`section.big-pane` **1120**、`aside.panel` **480**（七列）；大窗格 aria `大窗格：任务图` / `大窗格：完整架构图` | 2560 足够并排，`bigFit='side'`；**不是独立整页** |
| `/chain`（无原始记录/右栏收起） | rail 232、`main.main` 2328（无 panel 列） | `.no-panel` 两列 |
| `/goals` | 无 `nav.rail`；`.gx` 三列：中栏 **2080**、右栏 **480** | 只有 Goals 无左栏 |
| `/settings` | 整页，无 rail/panel 网格 | 页面自带 `.kit.st` |

断点与键盘：

- `≤1240`：默认 rail **208** / panel **420**；`1240→1241` 存在跳变（208/612/420 → 232/529/480）。
- `≤960`：单列，Rail 落页底（order 3），右栏落在中栏下方，无分隔条。
- 分隔条键盘：**方向键 16 设计 px、Shift+方向键 64 设计 px**；`Home`=CSS 默认、`End`=最大、双击=默认；`role="separator"` 且 `aria-valuemin/max/now` 存在。
- 字号 12/11/10：所有 rem 宽度按 `16×字号/13` 缩放；窗口固定 2560 时右栏公式吃余量，**不是等比缩放**，只做“无横向溢出/无遮挡”断言。
- 页面不应出现横向滚动条；任何两栏内容不得覆盖相邻栏的可点击区域。

**视觉采集**：每个视觉断言行附 `2560×1440` 截图（默认字号），并记录 `nav.rail/main.main/section.big-pane/aside.panel/.split-handle` 的 `getBoundingClientRect()` 与关键按钮的可见性/命中测试结果。

### 1.2 数据、生命周期与业务真值

| 记号 | 执行约定 |
|---|---|
| `C` 干净库 | 仅有一个可打开的受信工作区、隔离 `DSH_HOME` 与有效 Host 身份；业务对象从零开始。首次打开前不得访问丰富库或预热业务缓存。 |
| `R` 丰富库 | 按 §3 种子的真实仓库、SQLite、DSH 会话、运行与架构夹具。每个写入分支从同一基线的独立副本开始。 |
| `F` 故障变体 | 从 `C` 或 `R` 派生，只改变用例声明的来源、游标、能力或响应；记录注入点（§3.3）。 |
| `同 adapter 刷新` | 同一 Host 进程、同一 adapter、同一 URL，浏览器 reload 后重读。 |
| `新 adapter` | 仍使用同一隔离存储，但重启 Host / 新建 adapter 实例后重开；用于区分内存态与持久化。 |
| 业务真值 | 种子装载器输出独立 `manifest.json`（实体 ID、关系、状态、时间、预期计数、路径、内容摘要、来源完整性）。断言按“manifest → API → DOM”三方核对；**不得用受测页面自己算出的值作预期**。 |
| 裁定 | `PASS` 必须附断言证据；`FAIL` 记录观察值、影响对象与截图/响应；`BLOCKED` 仅用于必要夹具、产品契约或观察入口确实缺失。已知缺陷命中记 `FAIL(Dxx)`，不得记通过。 |

### 1.3 HTTP、SSE 与观测约定

- 页面路由前缀 `/workbench`，闭集 10 条：`main / tasks / plan / decide / done / member / chain / goals / architecture / settings`；`/` 与未知段在 **已加载 SPA** 内回 `/main` 并保留 search/hash。
- 业务读端点相对 `/workbench/api/real/core/`；设置端点相对 `/workbench/api/real/settings/`。
- **读请求** body：`{ scope, input }`；**写请求** body：`{ scope, request: { input, meta: { requestId, expected } } }`；**settings 写** body 直接是输入对象（无 `scope` 包装）。
- 鉴权只认 `x-platform-token`（从 `/workbench/` HTML 的 `meta[name=platform-token]` 取得）；无 token/错误 token → `403 invalid_token`；跨源 → 403 `forbidden`；方法错误 → 405；body > 1 MiB → 413；坏 JSON → 400；未知/未实现 core 路由 → 404 `未实现的核心路由 <route>`。
- 业务信封：读 `{status:'ready', value}`；写 `{status:'committed', value}`；拒绝 `{status:'rejected', code, reason}`。
- SSE：`GET /workbench/api/real/core/changes`（fetch 带 token，EventSource 不能带 header）。帧只有 `ready` / `change` / `reset`；`change` 的 `data.cursor` 是项目提交游标（可为 null），SSE `id` 是宿主序号 `h…`，**两者分开记录**。心跳 `: hb` 每 15s；断流 2s 重连；hidden 关流；最多 4 路连接，第 5 路 `429 capacity`。
- 观测门禁见 §4.2（N0/N1/W/V）。

### 1.4 选择器、可访问名与文本精度

- 优先按**可访问名称**定位；图标按钮只有 `aria-label`：`稍后处理`、`下一条`、`清除筛选`、`看全部目标`、`上移`/`下移`（见各页）。
- 决策队列行唯一锚点：`[data-nav="<cardKey>"]`；打开的 Dock 卡 `section.decision` 的 `aria-label` 只到级别词（`要决定`/`请知悉`/`已处理`/`待落实`），**不按卡唯一标识**，单卡身份断言落到行上。
- `已处理` tab 的 accessible name 在有历史时包含角标数字（`已处理 <n>`），用 `/^已处理/` 匹配。
- 文本逐字匹配：中文引号、全角/半角、括号与空格按源码；例如 Decide 空态是 `现在没有需要你处理的事。处理过的在“已处理”里。`（全角双引号）。
- 时间：队列行显示浏览器本地 `MM-DD HH:mm`（无年份、无秒）；Dock 卡不显示时间。断言固定时区与时钟，并对“服务端值”和“显示值”分别校验。
- 不要依赖不存在的选择器（`PaneSplit`/`RightBar`/`.ov-*碰撞记录` 等）；源码索引见 §6。

### 1.5 断言标记

| 标记 | 含义 |
|---|---|
| **【现】** | 当前实现下应 PASS 的行为断言 |
| **【S2】** | Stage 2 修复后必过；当前执行记 `FAIL(Dxx)`，不计入“当前健康通过” |
| **【缺陷】** | 已确认产品/适配层缺陷（§5），断言当前失败并记录影响 |
| **【API】** | UI 无出口，只通过 HTTP 契约/响应断言 |
| **【BLOCKED】** | 必要前置在当前实现不可构造（如 UI 控件不可达），需 Stage 2 决定修产品还是保留 API 用例 |
| **【位】** | 视觉/布局/可达性检查（V1–V4） |
| **【未实跑】** | 需浏览器实测确认的运行态事实 |

---

## 2. 场景与用例

> 所有用例默认 `2560×1440`。表中“前置”引用 §3 的 Seed ID；“路径”中的路由省略 `/workbench` 前缀。每个用例执行前清空浏览器上下文或声明复用关系。

### E2E-01　主页、五列壳与会话/目标流转

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-01a 壳层基线【现】【位】** | `C` 或 `R`，清空 `workbench.*` 偏好 | 打开 `/main`；再开 `/tasks?goal=A&view=dag`、`/architecture?goal=A`、`/goals`、`/settings`；在 1241/1240/960 三个宽度重载；对分隔条用方向键、Shift+方向键、Home、End、双击 | 按 §1.1 精确断言：/main 232/728/1600；/tasks、/architecture 232/728/1120/480 且大窗格 aria 正确；/goals 无 rail；/settings 整页无 rail/panel；分隔条 rect 宽 0、命中区 8 px；方向键 +16、Shift +64、Home/双击回默认；≤1240 208/420；≤960 单列 Rail 落页底；无横向溢出、无遮挡 | `V1/V2`；存每档截图与 rect JSON |
| **E2E-01b 干净库首开【现】** | `C` | 首次打开 `/main`，等待 bootstrap、目标列表与主页读结束；检查中栏引导与 Rail | 无目标标题冒用、无虚构工作线/决定卡；空对话引导可读（`怎么开始` 区与三条示例存在）；无数据时不发带虚构目标 ID 的业务读；Rail 只显示项目名、收件行与底栏；`lines/list.counts.working/standby/archived` 与 manifest 一致 | `V1`；引导/输入区/辅助区边界清楚，空白不遮点击 |
| **E2E-01c 丰富库/目标切换【现】** | `R1/R3/R4`：目标 A（开放决定、未读通知、工作线 LA）与目标 B（不同对象） | `/main?goal=A` → 点 Rail 目标 B → 再点 A；点 `需要你决定`；点 `请知悉`；点工作线 LA | 主标题、目标选择、决定卡/通知、工作线引用逐步匹配 manifest；Main 的收件行**本地有卡时内联打开**，无本地卡但有 decide 来源时跳 `/decide?all=1`；B 的卡/消息不得串入；切换后 URL `goal` 与新读一致 | `V1/V2`；左栏底部设置、中栏 Dock、右栏辅助区可操作 |
| **E2E-01d 写入/刷新/竞态【现】** | `R1/R3`；两目标两线；清空布局偏好 | A/LA → B/LB；右栏 `显示或隐藏右栏` 隐藏 → 刷新 → 恢复；拖动分隔条/键盘改宽 → 刷新；快速 A→B 切换 | 隐藏状态写 `workbench.panel='hidden'` 并跨刷新保持；宽度键持久化；URL 与重读对象均指向 B；A 的旧响应不得覆盖 B；恢复后辅助区可用 | `V1/V2`；恢复后中栏 Dock 不被覆盖；16/64 步长与显示宽度一致 |
| **E2E-01e 错误/边界【现】** | `F`：首次 `main/read` 失败；另设无 token 上下文；另设 Host 直达未知 tail | `/main?goal=A` 失败后点 `重试`；无 token 打开页面；SPA 内访问 `/main/unknown?x=1#y`；Host 直接 GET `/workbench/unknown` | 失败显示读失败文案 + `重试`，恢复后读回 A；无 token 显示 `没有连上 Host。请用启动工作台时命令行打印的地址打开这一页。` 且无业务请求；SPA 未知段回 `/main` 保留 search/hash；Host 直达未知 tail 返回 404 JSON `未知工作台路径 unknown` | `V2`；错误提示与重试首屏可见；四类日志分别归因 |
| **E2E-01f main↔tasks↔architecture 共享壳【现】** | `R2/R3` | `/main?goal=A` → 右栏 `任务图` → `在大窗格里打开` → 切 `/architecture?goal=A` → 切回 `/main`；期间展开 Rail 已归档 | 三路由共用同一 `workbench` chunk，切换不重挂 Main；Main 的对话、选中线、右栏页签、Rail 展开态保持；URL 的 goal 保留 | `V1/V3`；切回后对话滚动位置与输入草稿保持 |

### E2E-02　架构图：正式 catalog、观测、overlay 与采纳边界

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-02a 正式 catalog 渲染【现】【API】** | `R2`：真实 `.workbench/architecture.json` + 模块文件 + `CodeAnalysisService`；至少两个正式模块、正式依赖/包含关系；长标签与边缘节点 | `/architecture?goal=A` → 点正式模块 → 查看节点详情 → 切 `语义分组（声明）`/`按文件夹观测`（仅当 catalog 含 `src/core/work-graph` 模块时后者出现）→ 开 `只看当前工作` | `architecture/read` 的模块/依赖被一一对应渲染；SYS 层声明依赖以虚线出现；节点详情路径/归属/关系与 manifest 一致；`只看当前工作` 只**变淡**（加 dim class），不删除节点/边，标题区出现“正在处理 n 个文件，在 m 个模块，其余变淡”；overlay 触达文件不成为正式模块 | `V3/V4`；左上/右下/最长标签节点各点一次，详情打开时右缘节点可达 |
| **E2E-02b 空态/部分就绪【现】【API】** | `C`（无 catalog）；`R2` 变体“有 catalog、未注入 `CodeAnalysisService`”；`F` 变体 capture 失败 | 打开 `/architecture`；再打开有 catalog 的变体 | 无 catalog：canvas/右栏显示 `还没有采用的架构图`，**不会**同时出现“还没有观测结果”；有 catalog 无观测：显示 `· 还没有观测结果`；`architecture/observation-state` 404 正文逐字 `尚未采集文件依赖观测图`（只能由未注入 service/capture 失败构造，不能由“没先 capture”构造）；两组均不得显示虚构观测边（UI 本就不画观测边，见 02a/02f） | `V2/V3`；loading/empty/error 时右栏空 `.ov-intro` 单独截图（已知缺陷 D13） |
| **E2E-02c 深化 API 与 UI 可达性【API】【BLOCKED】** | `R2`：可深化模块（有多个子目录）；catalog/模块文件与 git 基线摘要 | ① API：POST `workspaces/exploration/deepen`，body `{scope,request:{input:{workspace:scope,module:{projectId,moduleId}},meta:{requestId,expected:[]}}}`；再读 `architecture/read`；② UI：在节点详情寻找 `再深一层`、`停止探索`/`继续探索` | API：返回 `committed {explored:true,deepened:true}`；`.workbench/architecture.json` 与 `modules/*.json` 被真实改写（新增 `<parent>--<child>` 模块/contains），`architecture/read` **未 commit 前**即读到新值；`knowledge/status.dirty` 增大；**没有** proposal/baseline revision/审批记录。注意当前 handler 读 `input.input.module.moduleId`，前端放在 `input.module` → `moduleId` 恒 `undefined`，等价全量深化；`stop` 是 no-op；`continue` 会调 `bootstrapArchitecture` 重写 catalog。UI：`role-lines/operations` 恒返回 `[]` → 三个控件**永不出现**，本用例 UI 步骤标 BLOCKED（D09） | `V2/V3`；API 断言附操作前后 catalog 与 git diff 摘要 |
| **E2E-02d 提交架构图和注记【现】** | `R2`：预先把 `.workbench` 弄脏且 git `user.name/email` 已配置 | 打开 `/architecture` → 标题区 `提交架构图和注记` → ConfirmCard → `提交`；另测 `不提交`；另测未配置 git user 的变体 | 脏时出现“架构图和注记有 n 处改动还没提交”；ConfirmCard label/title 为 `提交架构图和注记`，按钮 `提交`/`不提交`，含“提交说明” textarea；`提交` 发 `knowledge/commit`（body `{message}`），成功返回 `ready` 且 git 产生真实 commit；`不提交` 无请求；未配置 git → 409 `git_error` 且失败文案可见；clean 时该行不出现 | `V2/V4`；提交后刷新无该行，git log 新 commit |
| **E2E-02e overlay/碰撞 API【API】** | `R2`：一个 Base、至少两个独立 `lineRef`/worktree；三类碰撞各一 + 无碰撞对照 | 直接读 `architecture/work-scope`、`architecture/overlays`、`goals/conflicts`；在 Goals/TaskMap 打开冲突卡 | work-scope 顶层含 `worktreeOverlays/overlayCollisions/overlayAvailability`，files/modules 含 `activeOverlays/hasCollision`；碰撞种类 `exported_symbol_conflict/boundary_file_conflict/undeclared_cross_module_edge` 与 `lineRefs/nodeIds/target/reason` 与清单一致；overlays 无 `base` 字段；overlay 不计入正式模块；真实服务 `overlayAvailability` 恒 `ready`；Web 仅在 Goals/TaskMap 显示冲突卡（目标对/文件），**无 kind/lineRefs/reason 明细**，无法从 Web 核对“碰撞记录” | `V3/V4`；只对 API 与冲突卡做断言；UI 明细缺失记 D10 |
| **E2E-02f 正式采纳/修订否定路径【API】【现】** | 任意 `R2` | 逐个 POST `architecture/adopt-initial`、`architecture/revise`、`architecture/capture`、`architecture/proposals/read`、`architecture/versions`、`architecture/compare`、`architecture/compare-formal`、`architecture/impact`、`initialization/adopt`；全 UI grep 点击入口 | 全部 404 `未实现的核心路由 <route>`；UI 无任何调用/无“采纳/修订架构”控件；“提交架构图和注记”只触发 `knowledge/commit`，与采纳无关；`architecture/proposal-batch-files` 恒 `{files:[]}`，`architecture/overlays` 是契约外实现路由（可 200） | `V2`；负例日志与健康日志分开（N1） |

### E2E-03　任务图、处置语义与计划写入边界

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-03a 三层状态模型与计数【现】【位】** | `R1`：Epic 至少三阶段、分叉汇合、9 种 `EpicNodeStatus` 各一；真实 `disposition`（`active/deferred/cancelled/superseded`）与 `future_intent` 原始值各一 | `/tasks?goal=A&view=dag` → 切 `大纲`/`轨道`；展开“另有…不画在图里”；检查图例 | 状态链：Epic 9 态（`pending/ready/active/verifying/awaiting_decision/paused/done/failed/blocked`）→ 契约 `Phase` 7 态（`active→running`、`done→satisfied`、`awaiting_decision/paused→blocked`）→ UI 词（`待执行/可领取/执行中/验证中/受阻/失败/已满足/需要你决定/已暂停，可继续/未来意图/已延后/已取消/已替代/本目标未改动`）；`future_intent` 显示 `未来意图` 且 disposition 为 `active`、`executionIntent='plan_only'`；`cancelled/superseded` **不画节点**，只出现在 `另有已取消 x 个、已替代 y 个任务，不画在图里`；全部灰化、无删除线；图例含 `未来意图/已延后` 等且无 `s-empty` 样本（已知图例缺陷单列） | `V3/V4`；检查汇合边、最宽阶段、末列、图例文字可辨 |
| **E2E-03b 未排定带与关键路径【现】** | `R1`：至少一个 `future/deferred` 任务无入边/出边/非 gate/无验收义务；另有一个有依赖的未来任务 | `/tasks?goal=A&view=dag` → 点 `关键路径` → `回到当前` → `未排定 n` 带内点节点 | `未排定 n` = 同时满足“无 incoming、无 outgoing、非 gate、无 acceptance obligation”的任务数（`band`）；点击后详情正确；`关键路径` 只标到目标验收最长未完成依赖串；`回到当前` 把选中/进行中节点放回视野；有依赖的未来任务进图而不是未排定；同一节点不得同时出现在图与带内 | `V3/V4`；底栏不遮挡未排定最后一行 |
| **E2E-03c 跨页证据链【现】** | `R1/R3/R6`：A 有采用计划与版本；LA 有多次尝试、RunStep JSONL、正式检查轮次 | `/main?goal=A` 右栏 `任务图` → `在大窗格里打开`；切 `/plan?goal=A`；`/chain?goal=A&lineProject=P&lineSession=LA` | 大窗格、整页 `/tasks`、辅助页签的入口与 URL 与 manifest 一致；`/plan` 显示 `已采用的计划 · 第 n 版` 且**无版本选择器**；`plans/versions` 只是读；`/chain` 密度菜单四档（`每次尝试一行 / 每段过程一行 / 过程和检查展开 / 每个步骤一行`）、`在轨迹里看原始记录` 可切到轨迹并选中该行；`executions/history/steps`、`verification/round` 与尝试/步骤/检查逐项匹配 | `V1/V3`；大窗格与右栏同屏、放大/还原；原始记录末行可达 |
| **E2E-03d 空态与无计划 404【现】** | `C`；`R1` 内 B（无计划）、LC（无线执行记录） | 依次访问 `/tasks`、`/plan`、`/chain`；B 深链；LC 深链 | 文案逐字：`这个项目还没有目标。`、`这个目标还没有采用的计划。`、`这个目标还没有工作线`、`这条线还没有执行记录`；`tasks/query` 无计划返回 404 `该目标尚未制定执行计划`；切换对象后不得残留上一目标的图/详情 | `V2`；整页与右栏空态分别截图，禁止旧图残影 |
| **E2E-03e 处置写入（当前 stub）【缺陷】【S2】** | `R1`：可处置任务 T 与同阶段对照 U；独立副本 | 打开 T 详情 → `延后任务`（确认卡 `延后这个任务？` → `延后任务`）；另一副本走 `取消任务`；再从 dropped 列表点 `恢复` | 请求：`plans/propose`（draft 带 taskId+disposition+reason）→ 成功后 `plans/apply`，两次都带 `meta.expected=[{Goal pin, goalRevision}]`；当前 adapter 两个路由是 stub：返回 `committed {applied:true}` 但**刷新后 disposition 不变**、节点不移动；U 的计数不变；UI 的成功提示不得被当作持久化证据。Stage 2 修复后：`tasks/query` 的 `task.disposition` 变为 `deferred/cancelled/active`，dropped/band/计数同步，刷新与重启仍成立 | `V3/V4`；动作后选中节点/排序/计数可定位；假成功与真失败分开记录 |
| **E2E-03f 真实写与读取失败【现】** | `R1`：可 requeue 的 blocked 节点、有 hold 的任务；`F`：首次 `graph/detail` 或 `executions/steps` 失败 | `tasks/requeue`（经任务卡/详情真实入口）；`tasks/hold/release`（`撤销暂缓`）；失败对象 → 切另一节点 → 恢复后重开 | `tasks/requeue` 真实把 SQLite 节点改回 `pending` 并 emit change；`tasks/hold/release` 只在节点 `blocked` 时改回 `pending`；两者刷新后状态保持。读取失败只影响对应详情，不把旧对象详情挂到新标题、不把失败显示成“0 步”；恢复后身份/步骤数正确 | `V2/V3`；详情错误区不盖返回/换节点控件 |

### E2E-04　裁决闭环：note_review 身份、回答、defer 与计数

> `tab=open|done` 只改变前端选取的 section；adapter 的 `decisions/queue` **忽略 `sections` 入参**，三数组恒返回。`answeredPendingApplication` 恒空，`countsComplete` 恒 true。`/workbench/decide?tab=done` 是“已处理”，`/workbench/done` 是交付页（E2E-08）。

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-04a note_review 身份【S2】【缺陷】** | `R4`：3 个不同 `noteId`、不同 `conclusion/topic`、不同 `updatedAt` 的漂移笔记（`p1Drift.changedBasisNotes` 天然按 noteId 去重） | `/decide?goal=A&all=1&tab=open`（**必须 `all=1` 或不带 goal**）→ 逐张打开卡；用 `card=<cardKey>` 深链重开；对照请求体与 `data-nav` **状态：Stage 2A 已修复**（D01）。原缺陷：3 张卡标题全为 `注记复核`；卡头 path 为 `目标 / `；时间只在队列行，值来自 `openedAt=nowIso`（刷新/切 tab/SSE 重读会变）；可见区无 noteId；详情为空；三卡只能靠位置区分；`card` 深链值必须是 `note-stale:<noteId>`，找不到静默回落首行。**Stage 2 修复后必过【S2】**：卡标题显示笔记身份（`renderNoteHeader` 风格或等价，含可辨尾段）；可见区可读到 `noteId`；时间显示笔记 `updatedAt`（固定时区、稳定格式），刷新不漂移；交换任意两卡的标题/ID/时间能触发断言失败；长公共前缀仍可区分 | `V4`；列表 + 请求体/队列 JSON 并排作为身份证据；截图默认字号 |
| **E2E-04b verify_note 与历史【现】【缺陷】** | `R4`；3 张 note 卡；独立副本 | 选第二张 → 选 `确认笔记仍有效并刷新基线` → `确定`；捕获 `decisions/answer`；`已处理` tab；刷新；再重启 Host 重开 | 请求 identity 在 `input.source.key='note-review:<noteId>'`、`source.pins`、`meta.expected`、`selection.optionId='verify_note'`，**不在 cardKey**；成功时 `verifyNote` 真实重写笔记文件（`trustState='verified'`、`updatedAt=now`、basisHashes 刷新）并 emit change；下一份队列里该卡因来源消失**同时离开待处理与历史**（不会在“已处理”回显）；回执统一 `committed {state:'applied'}`，无按卡回执；其余两张仍开放。失败注入（只读/冲突）时 `verifyNote(...).catch()` **静默吞掉**，UI 仍显示已落实并可能把卡移入历史（D02） | `V2/V4`；并排“答复前/后队列 JSON”，记录 note 文件前后摘要 |
| **E2E-04c skill_candidate 写盘【现】** | `R7`：可重算候选、合法 slug（`^[a-z0-9][a-z0-9-]{0,63}$`）、目标文件原本不存在；隔离边界哨兵 | 打开候选卡 → 查看依据 → 选 `采纳并写入 .workbench/skills/` → `确定`；重读队列/已处理/刷新 | 业务成功回执含 `{state:'applied', skillSlug, skillPath}`；隔离仓真实出现 `.workbench/skills/<slug>.md`，类型/内容与候选匹配；刷新不重复写；非目标文件与边界外哨兵不变；失效候选（队列里找不到）返回 404 且可见；直接乱传 slug/正文不会被信任（服务端重算） | `V2/V4`；候选证据、采用状态可辨 |
| **E2E-04d 未知调用/重叠/升级卡【现】** | `R4`：K3 `unknown_review`（含 held）、`goal_conflict` 重叠卡、gate `escalated` 卡 | 分别从卡深链打开 → 查看证据 → 选实际提供的有效选项并确认 → 切已处理 | unknown：`hold` 走 `qualityGate.holdUnknownCallReview`（真实域写），`approve/rework` 走 `resolveUnknownCallReview`；重叠：实际只有 2 个选项 `串行化重叠批次`/`忽略并继续执行`（`effect` 不影响服务端），只记 answeredCards；gate：`重新运行 Pre-PR 检查`/`暂缓处理`；回读队列状态与域写一致；**不存在**“等待应用/答复待落实”中间态 | `V2/V4`；长调用信息、两条工作线、升级原因可追溯 |
| **E2E-04e defer 三条路径与“稍后处理”【现】【缺陷】** | `R4`：note 卡、可“延后任务”的 goal_cause 卡、gate defer 卡 | ① 点卡头 `稍后处理`（wait 图标）；② 点 `下一条`；③ note 卡选 `稍后交由书记员更新` + `确定`；④ Task 卡 `延后任务` → 步进表单 → 确认；⑤ 从 `撤销暂缓` 对照 `tasks/hold/release` | ① `稍后处理` = 纯本地关卡：清 URL `card` 参数 + `cardClosed:true`，**0 请求**、不换下一张、队列不变；浏览器刷新后恢复打开第一行；② `下一条` = 本地换卡（改 URL `card`），无决定写请求；③ note `defer_note` → `decisions/answer`（含 `optionId`），无域写，回答在内存 `answeredCards` 中，卡进 `history(state:'applied')` 仅当来源仍在；刷新同 adapter 保留、Host 重启丢失；④ “延后任务” → `plans/propose+apply` stub，返回成功但刷新不变（D04）；⑤ `tasks/hold/release` 只改 `blocked→pending`，与“推迟”无关 | `V2/V4`；焦点随当前卡变化；区分“关卡/换卡/回答/计划改动” |
| **E2E-04f 空态与 tab【现】** | `C`；无卡无历史 | `/decide?tab=open` → `已处理` → 刷新 `?tab=done`；另测 `goal` 过滤与 `清除筛选`/`看全部目标` | 空态逐字：`现在没有需要你处理的事。处理过的在“已处理”里。`（全角引号）；`还没有处理过的事。`；`待处理/已处理` 是 `role=tab`，`已处理` 的 accessible name 用 `/^已处理/`；无卡时 Dock 不渲染；无过滤时页头副标题文本是 `全部目标`，有过滤时控件是 `清除筛选` 与 `看全部目标`（不是“全部目标”按钮）；refresh 后 tab 保持 | `V2`；空提示与 tab 可见 |
| **E2E-04g 队列计数/过滤/通知坍缩【现】** | `R4`：3 张 note 卡 + 1 张 goal 卡；未读通知 | 读 `decisions/queue` 原始响应；对比 `?goal=A` 与 `?all=1`；切 open/done | `sections` 入参被忽略；`waitingAnswer/answeredPendingApplication/history/notices` 与 counts 恒三数组返回；`answeredPendingApplication` 恒空；`countsComplete` 恒 true；`counts.waitingAnswer` 为全工作区值，**不随 goal 过滤重算**（页面可能显示全量计数而列表为空）；`counts.notices` 的所有通知被塞进 `{note_review: 总数}`，分类名不可信；`doneTotal` 在待处理 tab 也出现；`countsComplete=false` 前置不可构造 | `V2`；记录响应计数与 UI 计数差异 |
| **E2E-04h 卡深链/参数【现】** | `R4` | 用 `card=<cardKey>`、`card=<source.key>`、不存在 key 三种访问；对比 `tab` 切换 | `card` 只接受 cardKey（`note-stale:<id>`）；`source.key`（`note-review:<id>`）找不到 → 静默回落首行；深链只在当前 tab sections 内查找；`review=1` 在 Main 第一次读到队列时打开节点审核卡并从地址移除参数；`tab` 非法值回落 `open` | `V2`；URL 与卡行 `data-nav` 同时留证 |


### E2E-05　Rail 活跃工作线与已归档懒加载

> 重要口径：`lines/list.counts.archived` 只统计 **Epic 已完成节点投影**（恒 `exact`），不等于 `lines/archived` 合并后的行数（Epic ∪ DSH 会话）。`withoutArchivedAt` 三态只存在于 **API**，前端当前不读；因此 05c/05d 拆成“UI 可达性/静默失败”与“API 三态”两层。**Done 页与 `decide?tab=done` 的页面/队列内容均不展示已归档工作线**；归档入口只在 Rail 底部（这两页仍渲染 Rail，展开后仍可见归档行）。

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-05a 懒加载/exact/分页【现】** | `R5-exact`：Epic 已完成节点投影至少 1 条（使入口出现）；DSH 归档会话含本仓、缺 `archivedAt`、外仓对照；冷缓存 | `/main` 首次加载并记录网络；点 Rail 底部 `已归档 n`；翻页到底；重新收起再展开 | 初次展开前 `lines/archived` 请求数 **0**；展开触发 `POST /workbench/api/real/core/lines/archived`，body `{"scope":{...},"input":{"workspace":{...},"page":{"limit":100}}}`；后续页带 `cursor`（非负整数字符串偏移）；不因展开额外重读 `lines/list`；展开盒 `div.row-more.rail-archived[aria-label="已归档的工作线"]`；行按 `lastActivityAt` 降序、同刻 `sessionId` 升序；外仓项不出现；API `withoutArchivedAt={status:'exact',value:n}` 与独立扫描一致；UI 的 `已归档 n` 与展开行数分别记录（可能不等） | `V1/V2`；入口可达，列表滚到最后一行，底栏不盖行 |
| **E2E-05b 空库/精确零【现】** | `C`（无 Epic 归档）；另设“有 Epic 归档行、无缺时间记录”的 exact 变体 | 打开 Rail；记录入口是否出现；对可展开变体展开并读 API | `C` 无入口是允许的（`counts.archived=0` 且无 rows）；变体必须有入口（`counts.archived>0`）且 API `withoutArchivedAt={status:'exact',value:0}`；禁止用“入口消失”证明没有归档（DSH-only 归档时入口会消失，D08）；折叠区缺省不留下不可点击的假行 | `V1/V4`；有归档行的变体存入口与空 `withoutArchivedAt` 证据 |
| **E2E-05c partial 与前端上限【API】【缺陷】** | `R5-partial`：真实 DSH 会话目录超过 **500 个目录**（或注入 `incomplete:true` 的 source）；另备跨 100 行分页样本 | 展开归档；同时直接读 `lines/archived`；对照前端分页 | API：`withoutArchivedAt={status:'partial', atLeast:n, reason:'历史会话目录超过单次扫描上限 (500)，计数仅反映已扫描部分'}`（或注入的 reason）；前端 `allPages` 是 **1000 页 × 每页 100 行** 的 guard，不存在“1000 行上限”；分页 cursor/顺序/去重/终止正确；**UI 不显示 partial 文案**（D08）——只断言 API，并把“UI 无出口”记为缺陷 | `V2/V4`；记录每页行数、cursor、终止条件 |
| **E2E-05d unavailable/读取失败/入口消失【API】【缺陷】** | `F` 两份：①无 `DSH_HOME`/宿主 sessions 但仍有 Epic 归档投影；②有入口但 `lines/archived` 请求失败；另设 counts.archived 缺失与 DSH-only 归档变体 | 分别展开；恢复源后重试；对比入口 | ①API `withoutArchivedAt={status:'unavailable', reason:'仅投影当前仓库任务图已归档工作线，历史会话归档源尚未接入'}`（或具体 `未提供 DSH_HOME…`/`DSH_HOME 会话目录不存在：…`）；②请求失败时前端**静默**（`rows=null`、无文案、无重试按钮，仅 query-client 2s 自动重试）；两态都不得用精确 `0` 或“没有已归档的工作线”掩盖未知；counts.archived 缺失/`unavailable` → 入口消失；仅 DSH 归档（counts=0）时入口不可达（D08） | `V2/V4`；错误/恢复过程截图；API 响应全文留证 |
| **E2E-05e 归档查看只读【现】** | `R5-exact`：可打开的归档线 LD | 展开 → 点 LD → 查看工作线详情/记录 → 切换页面再返回 → 刷新并重新展开 | LD 身份、归档标记与详情一致；只读 banner 含 `已归档`/`只能问一问（只读）`；无提交控制、不重新激活、不增加待处理数；`controls` 不可用；离开导致组件重挂（main↔tasks↔architecture 共享壳**不重挂**，需单独记录）；同页收起再展开命中缓存（staleTime Infinity、gcTime 5min；期间有 change 会标脏重读）；刷新后默认折叠 | `V1/V2`；灰化行仍可读可点，归档身份在详情中可辨 |

### E2E-06　Goals、Member 与 Settings 运行上限

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-06a Goals 顺序与冲突【现】【缺陷】** | `R1/R2`：两目标有冲突；overlay 碰撞可聚合 | `/goals`（无 rail）→ `上移`/`下移`；打开冲突卡 → 选一项 → `确定` → 关闭后再开 | `goalOrder` 由 `goals/reorder`（body 全量 order + 每目标 revision）改内存 override：同 adapter 刷新保持、Host 重启丢失；首/末行箭头不发请求；冲突卡实际提供 **2 个选项**（`唤醒 Advisor 定向纠偏受影响节点`、`串行化重叠工作流`），`CONFLICT_HOW` 的 `wait/order/parallel` 无数据命中；未选中时提示 `先选一种处理办法` 且 `确定` `aria-disabled`；回答走 `decisions/answer`（只记 answeredCards）；已答显示 `已接受并行风险：…` 或 `已决定`；无“改主意” | `V2/V3`；pair 图与冲突文件定位；确认框不遮取消/关闭 |
| **E2E-06b Goals/Member 空态【现】** | `C`；另设“有目标但无线”的 `R1` 变体 | 依次访问 `/goals`、`/member` | Goals 0 目标时正文空白（仅副标题 `<项目名> · 0 个目标`），记录引导缺口；Member 无线时只画 `工作线` 页头，无虚构对象/可提交控制；读取失败与“没有”区分；Member 有导线时事实/控制与 manifest 一致 | `V2`；空态与失败态分别截图 |
| **E2E-06c token 默认值与单位【缺陷】【S2】** | `C` 或 `R8`：无保存覆盖 | Rail 脚 `设置` → 分组 `运行上限`（`#g-lim`）→ 读“每次执行的 token 上限” | API：`settings/snapshot.workRunTokenBudget={saved:null, effective:200000, max:2000000}`；输入框 `value/placeholder` 是原始整数；默认保存按钮禁用。**状态：Stage 2A 已修复**（D05）。原缺陷：4 处提示文本为 `现在是 0 亿（默认）。`、`要 1 到 2000000（0.02 亿）之间的整数`、`1 到 0.02 亿 的整数；清空就回默认`、输入 200000 时 `= 0 亿` / 2000000 时 `= 0.02 亿`。**Stage 2 修复后必过【S2】**：默认描述必须为 `现在是 20 万（默认）。`；上限提示必须含 `200 万` 且不得含 `0.02 亿`；合法输入换算必须为 `= 20 万` / `= 200 万`；整组可见文本不得再出现 `0 亿`/`0.02 亿`（引号、空格等排版细节按 Stage 2 实现验收） | `V4`；数字/单位/括号/输入框尾部/上限提示逐字截图 |
| **E2E-06d 保存/刷新/重启【现】【缺陷】** | `R8`：可写 settings | 输入 `2000000` → `保存`；刷新；改为中间值保存；清空 → 保存；再直接调 API 存 `2000001` | 写请求 `POST /workbench/api/real/settings/run-budget/save`，body 直接 `{workRunTokenBudget:2000000}`（无 scope 包装）；成功用响应快照更新（**不自动再发 `settings/snapshot`**）；浏览器刷新重读 snapshot 得到新值；清空发 `null`，effective 回 `200000`；与原值相同不发请求；**Host 重启后全部回默认（进程内内存态，D06）**；服务端只校验 `finite && >0`，无 max 夹紧（直接 API 可存 2000001） | `V2/V4`；状态文案更新后保存按钮不出可达区域 |
| **E2E-06e 校验/失败/待生效【现】** | `R8/F`：合法已保存值；可注入一次保存失败；只读 settings 变体 | 依次输入空、`0`、负数、小数、非数字、`2000001`、与原值相同；合法变更 → 保存失败 → 重试；尝试构造“已保存，尚未生效” | 空 = 回默认（不是非法）；`0`/负/小数/非数字/`>max` 被控件拒收、**不发请求**；相同值不发请求；`1` 可用；失败显示 `没有保存成功，可以重试`，重读仍为旧值，故障解除后一次有效写入；`已保存，尚未生效` + `重试` 的代码路径存在，但本 adapter 的 settings 写不会返回该原因 → 用单元/注入验证，不当作 E2E 必过；无“填回默认值”按钮（TokenBlock） | `V2/V4`；校验提示可读，disabled/失败/保存中可区分 |
| **E2E-06f Member 控制【现】** | `R3`：working/standby 线；可暂停/继续/取消的 Run | 打开 `/member?goal=A&lineProject=P&lineSession=LA` → 切工作记录/改动；点 `暂停`/`继续`/`取消`/`重新入队`；`取消` 确认 | 控制组 aria `控制这条工作线`；按钮 `暂停`/`继续`/`取消`/`重新入队`（存在才画）；取消确认卡 `确认取消这次执行？` / `取消执行`；写走 `controls/submit`；失败文案可见；只读线无可用控制；右栏 `工作记录与改动` 有内容 | `V2`；确认卡不遮取消操作 |

### E2E-07　SSE 增量、重连、安全与 favicon

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-07a 增量刷新【现】** | `R1/R4/R9`：可产生真实变更（如 `decisions/answer` 的 skill 写、`nodes/commit`、`tasks/requeue`） | 保持 `/main?goal=A` 可见并展开辅助页 → 等 `ready` → 后台触发真实写 → 观察帧与 DOM；再触发另一目标的通知 | 每次变更有 `change` 帧；记录 SSE `id`（`h…`）与 `data.cursor`（项目游标，可为 null）**两个值**；按实际 `kinds` 与 `invalidation.ts` 映射核对重读查询；页面不整页导航，未受影响的选中项/焦点/窗格保持；全局流可收到其他目标通知，UI 不得串目标；不要求帧名等于领域事件名 | `V1/V3`；固定前后截图对比局部变化 |
| **E2E-07b 心跳/favicon/健康门禁【缺陷】** | `C` 与健康 `R`；新上下文空缓存 | 首次导航 → 等 `ready` → 静置跨过一次 15s 心跳；单独 GET `/workbench/favicon.ico`、根 `/favicon.ico`；检查浏览器实际请求 | 流响应头 `text/event-stream; charset=utf-8`、`cache-control: no-store`、`connection: close`；15s `: hb` 注释帧被忽略，不触发业务重读；**状态：Stage 2A 已修复**（D07）。原缺陷：`/workbench/favicon.ico` → 404 JSON `未知工作台路径 favicon.ico`；根 `/favicon.ico` → 404 `路径不在 /workbench 前缀内`；浏览器默认会请求根 `/favicon.ico`（**【未实跑】**）；因此独立服下 N0“0 HTTP≥400”**必失败**（D07/D15），健康门禁须单列该预登记 404；**Stage 2 修复后必过【S2】**：存在有效 icon，favicon 请求 200（或 204）且类型正确 | `V1`；静默期无栏位跳动/异常提示/重载闪屏；favicon 请求单独计数 |
| **E2E-07c 合法续传/重连【现】** | `R9`：记录最后已消费 `Last-Event-ID` H；断线期间产生两个真实变更 | 强制断流 → 保持页面可见等待重连 → 切隐藏 → 恢复可见 | 重连约 2s 发起，带最后已消费的 `Last-Event-ID`；补发 `change`（两条）后 `ready`；最终节点/卡计数正确、无重复行；hidden 关流（状态 idle，不显示断流条），可见后恢复并在 open 时全量重读；连接槽释放 | `V2`；重连后阅读位置与选中对象保持 |
| **E2E-07d 游标边界【API】【现】** | `R9`：已知 head；准备非法格式、超前值、被 512 条驱逐的旧值（513 次 publish 后 `h0000000000`，`h0000000001` 仍可补发） | 逐组以指定 `Last-Event-ID` 重连；至少一组让真实前端 hub 收到 `reset` | 三种 reason：`cursor_invalid` / `cursor_unknown`（超前）/ `cursor_too_old`（被驱逐）；**服务端从不产生 `head_unknown`**（只在契约类型）；`reset{cursor,reason}` 后 `ready`；前端收到 reset 全量重读并恢复新快照；合法未驱逐游标补 `change` 再 `ready`；仅协议探针看到 reset 不足以通过 UI 分支 | `V1/V2`；全量重读后无重叠面板/旧计数残影 |
| **E2E-07e 鉴权/跨源【现】** | `F`：受信回环 Host；错误 token、跨源 Origin、非回环请求分开；业务副作用有基线 | 错误 token 请求 `changes` 与 core；有效身份但跨源上下文；对正常 UI 的流制造一次失效身份并恢复 | 错误 token → 403 `invalid_token`；跨源 → 403 `forbidden`（reason 可见）；非回环 → 对应 403；跨源无业务数据/写入；浏览器预检阻断与 Host 实收分别留证；UI 对可恢复 403 重新取 token（只有 token 真变了才重发一次）并连回；持续失败不得虚报在线 | `V2`；错误/恢复状态可读，恢复后无重复面板 |
| **E2E-07f 并发容量【现】** | `R9` 专用 Host，初始占用 0 | 建 4 条已 `ready` 的流 → 第 5 个可见页面连接 → 释放 1 条 → 该页重连 | 第 5 条 429 JSON `{code:'capacity',reason:'too many open change streams'}`；前端映射 `too_many_pages`，显示 `这台主机同时打开的页面太多，这一页暂时不自动更新；关掉别的页签后会自己接上。`；已有 4 条仍可读；释放后新连接成功；hidden 标签自动关流要排除，防假通过 | `V2`；容量提示与恢复入口在大屏可见，布局稳定 |

### E2E-08　十路由冷启、交付页与生命周期/隔离

| 用例 / 类型 | 前置 | 操作路径 | 可机检的通过条件 | 视觉/门禁 |
|---|---|---|---|---|
| **E2E-08a 十路由冷启【现】【缺陷】** | `C`，每条首次导航使用独立新上下文；无 token 上下文另列 | 依次直达 `/main`、`/tasks`、`/plan`、`/decide`、`/done`、`/member`、`/chain`、`/goals`、`/architecture`、`/settings`；另查 `/decide?tab=done` | 每页记录文档状态、页头、业务请求、空态/默认值：Main 引导、Tasks `这个项目还没有目标。`、Done `还没有目标` 或 `选一个已完成的目标查看交付`、Decide 空态两句、Chain `还没有目标`、Goals 0 目标正文空白、Architecture `还没有采用的架构图`、Settings 默认值 `200000/2000000`；契约性 404（favicon、可选读）与冷启 N0 实测值并列报告；**不得**把 favicon 404 算成健康通过 | 每页默认首屏；分别核查有 Rail/无 Rail/整页设置/大窗格布局 |
| **E2E-08b 十路由丰富库【现】** | `R1–R9`：每页至少一个夹具实体；`R2` 需 catalog + `CodeAnalysisService`；有已完成交付目标 D | 用相同路由清单加真实 goal/line 参数重跑；`/done?goal=D` 核对五段交付卡；分别走 `知道了`、`我要审查`、`有问题` | 每页命中夹具实体；`/done` 五段逐字 `验收要求与证据 / 改动的文件 / 没有做的 / 返工与接续 / 用量`，与 obligations/requirements/checks/delivery.nodes 对应；三动作实际导航/受理/写回；`/architecture?goal=A` 必须 catalog（否则 `还没有采用的架构图`）且注入 `CodeAnalysisService`（否则 observation 404 与 N0 冲突）；给 `?goal=` 时该目标必须有计划（否则 `tasks/query` 404）；交付历史与决定历史计数独立 | `V2/V4`；五段尾部操作可达，长检查项与侧栏无重叠 |
| **E2E-08c 生命周期/持久化【现】【缺陷】** | `R4/R7/R8` 独立副本 | 完成一次 note 回答、一次技能采用、一次设置保存 → 同 adapter 刷新 → 重启 Host/新 adapter 重开三处 | 同 adapter 刷新：技能文件保留、设置保留、note 回答保留（若来源仍在）；新 adapter/重启：技能文件保留、设置**回默认**（D06）、`answeredCards` 丢失（D03）；仓库副作用不因重开重复执行；`ui-state.json` 只写不读，不得当作持久化承诺 | `V2/V4`；历史少/回退时显示正确空态或剩余项 |
| **E2E-08d 隔离/未知深链【现】** | 干净上下文先绑定 `R`，另起只绑定 `C` 的 Host 与浏览器上下文；无效实体引用 | 从丰富库复制带目标/线/卡的深链，在 `C` 的受信地址打开；从已加载 SPA 与直接 HTTP 分别访问未知段 | 旧引用不可读时不泄露 R 的标题、行、文件或历史；不允许对错误 scope 写入；SPA 未知段回 `/main` 并保留 search/hash；Host 直达未知 tail → 404 JSON `未知工作台路径 <tail>`；前缀外 → 404 `路径不在 /workbench 前缀内`；此负例与正常十路由分开计数 | `V2`；回退后无上一库缓存画面，错误提示完整可见 |


## 3. 种子数据需求（供 Stage 2 `seed_e2e_env.mjs` 构造与验收对齐）

### 3.1 总约束

- **隔离**：独立 `DSH_HOME`、独立 SQLite 状态目录、独立浏览器存储；不得读取或修改用户 `~/.dsh/` 的凭据/配置；不得触碰 `../refs/*`。
- **真实**：种子必须让后端走真实投影路径（Epic SQLite、`.workbench/architecture.json`、DSH 归档会话、RunStep JSONL、skill 文件、git），不能用拦截 API 替代业务真值。
- **确定**：所有 ID、时间、排序键、随机量固定；时间用固定时区；同一 note 去重、同一 session 去重；对等时间加 `sessionId/taskId` 次序键。
- **manifest**：装载后输出 `manifest.json`（业务真值），至少含：实体 ID/关系/状态/时间、预期 counts（working/standby/archived、waitingAnswer、band/dropped、五段交付节点数）、路径与内容摘要、来源完整性（exact/partial/unavailable）、git 基线 HEAD 与 dirty 摘要、adapter 生命周期要求。测试断言只读 manifest，不读页面自算值。
- **可注入故障**：`F` 必须可声明“第 n 次读某路由失败/延迟/返回指定状态”“缺少某服务（`CodeAnalysisService`/`workbenchGraph` 方法）”“`lines/archived` source incomplete/unavailable”“SSE 断流/容量占满/指定游标”。故障注入点记录在结果里。
- **生命周期**：同一场景内区分“同 adapter 浏览器刷新”“新 adapter”“Host 重启”；内存态（`answeredCards`、`seenThrough`、`settingsState`、`goalOrderOverride`、`goalAutonomy`、`pinnedSessions`、`requestThreads`）不得跨重启期待保留。

### 3.2 种子清单

| ID | 最少真实对象与关系 | 装载验真与用例映射 |
|---|---|---|
| `R0` 工作区 | 一个真实 git 根，受信 `projectId/workspaceId/root`（`repoKey=realpath(root)`）；隔离 Host、SQLite、`DSH_HOME`、浏览器存储；另设外仓目录与无敏感内容哨兵；git `user.name/email` 已配置 | 打开受信地址能 bootstrap；`repoKey` 与 realpath 对齐；外仓/哨兵版本不变。映射：全部用例 |
| `R1` 目标与 Epic DAG | 活跃目标 A、无采用计划目标 B、已完成交付目标 D；A 至少三阶段、分叉汇合、跨阶段依赖；9 种 `EpicNodeStatus` 各一；`disposition` 为 `active/deferred/cancelled/superseded` 各一，另有一个原始 `future_intent` 节点；`replacedByTaskId` 至少一处；至少一个未排定节点（无入/出边、非 gate、无义务）与一个“有依赖的未来任务” | 列出每节点状态/处置/阶段/依赖/计数归属；`tasks/query` 与 manifest 一致；确认 `future_intent` 投影为 `active+plan_only`。映射：E2E-03a/b/e/f、08b |
| `R2` 正式架构/观测/overlay | 真实格式 `.workbench/architecture.json`（`{modules:string[], crossWorkspace:{dependsOn:[{from,to,reason}], contains:[{parent,child}]}, baseline?}`）+ `.workbench/modules/<id>.json`；至少两个正式模块、正式依赖/包含；真实 TS 文件与 `CodeAnalysisService` 注入；一个 Base、两个独立 `lineRef`/worktree；三类碰撞各一 + 无碰撞对照；为目录视图分支显式造 `src/core/work-graph` 模块；长标签/边缘节点 | `architecture/read`、`observation-state`、`query`、`work-scope`、`overlays`、`goals/conflicts` 交叉核对；overlay 必须经 `projectWorktreeOverlay` 写 SQLite（不能写 state 文件）；碰撞字段含 kind/lineRefs/nodeIds/target/reason；catalog 缺失变体用于 404 构造。映射：E2E-02a/b/e/f、08b |
| `R3` 工作线与执行 | A 的 LA、另一目标 LB、无运行记录 LC、归档 LD；working/standby 均非零；LA 有多次尝试、不同状态、run ID、真实 RunStepV1 JSONL（`executions/history/steps` 可读）、正式检查轮次与原始记录；blocked 节点与 hold 任务各一 | `lines/list/read/page`、`executions/read/history/steps`、`verification/round` 的线/任务/run/时间可串接；Member 的可用控制写入 manifest。映射：E2E-01c/d、03c/f、06f、08b |
| `R4` 裁决与通知 | 3 个不同 noteId + 不同 `conclusion/topic` + 不同 `updatedAt` 的漂移笔记（`p1Drift.changedBasisNotes`）；至少一张可应用技能候选；K3 未决调用（含 held）、重叠卡、升级 gate 卡；未读请知悉通知；下一张可切换卡；支持“延后任务”的 goal_cause 卡；同一 adapter 预答一张独立卡用于历史 | 保存领域对象 → 队列卡 → 实际动作映射；记录 `openedAt` 来源与显示精度；`answeredCards` 仅在内存。映射：E2E-01c、04a–h、08b/c |
| `R5` 归档来源 | 真实 `$DSH_HOME/sessions/**`：本仓已归档（`session.v4.jsonl` 首行或 `meta.json`，头部 ≤8 KiB）、缺 `archivedAt`、外仓；Epic 已完成节点投影至少 1 条（入口）；exact/partial（>500 目录）/unavailable/读取抛错四组；跨 100 行分页样本 | 独立记录 eligible 行、缺时间数、扫描范围、投影身份、排序（`lastActivityAt` 降序）、cursor 边界；入口出现条件按 `counts.archived>0 \|\| archived.length>0`。映射：E2E-05a–e |
| `R6` 计划与交付 | 一个已采用计划与可对照版本；D 有 obligations/requirements/checks/delivery nodes 支撑五段交付卡；一个无计划目标 B | `plans/versions`、`tasks/query`、`verification/round`、`goals/delivery` 形成同一目标证据链；`/plan` 的“第 n 版”可核对。映射：E2E-03c/d、08a/b |
| `R7` 技能写入 | 可重算的真实 Eval-to-Skill 候选；合法、原本不存在的 slug（正则 `^[a-z0-9][a-z0-9-]{0,63}$`）；失效候选；安全写入失败条件；已有非目标文件与隔离哨兵 | 操作前后记录真实路径/类型/摘要/预期片段；业务文件与本地状态文件分开。映射：E2E-04c、08c |
| `R8` 设置 | 无覆盖默认快照（`saved=null,effective=200000,max=2000000`）；真实可写 settings；已保存中间值；一次性失败变体 | 装载记录 `saved/effective/max`；保存成功后不自动重读 snapshot 的行为单独记录；Host 重启丢失。映射：E2E-06c/d/e、08c |
| `R9` SSE | 可发布真实变化的 change feed、已知 head、两条可补发事件、足够驱逐旧游标的事件量（513 次 publish）、容量可控的专用 Host、可断流/隐藏的页面 | 记录变更前后 head、领域动作、预期 invalidation、活跃连接数与释放时点；能恢复一次正常连接与业务读取。映射：E2E-07a–f |
| `R10` 故障注入 | 路由级失败（次数/状态码/延迟）、缺 `CodeAnalysisService`、partial `archivedSessionsSource`、partial `workbenchGraph`（缺 overlay 方法）、无 token、跨源、SSE 容量/断流/游标 | 每个故障有注入点与恢复步骤；负例日志独立。映射：各 `F` 用例 |

### 3.3 `seed_e2e_env.mjs` 必须产出/支持

1. `manifest.json`（路径由参数指定），含 §3.1 的最小字段；每次运行同一 profile 输出字节稳定（除时间戳可由参数固定）。
2. 三种数据档：`empty`（C）、`rich`（R，含 R0–R9）、`fault:<name>`（F/变体）；同库局部空对象用独立副本或局部清空实现。
3. adapter 生命周期参数：`same-adapter`（只 reload 浏览器）、`new-adapter`（重建 adapter、同存储）、`host-restart`（重起 Host、同存储）。
4. 真实架构夹具必须用 codec 格式；不要沿用 `tests/worktree-overlay.test.ts` 的旧 JSON 形状（`{version,modules:[obj],dependencies,containment}`）。
5. overlay 必须通过 `projectWorktreeOverlay` 写 SQLite，禁止写 `.workbench/overlay/state.json` 文件。
6. `answeredCards/seenThrough/settingsState/goalOrderOverride/goalAutonomy/pinnedSessions` 等内存态通过 API 在同一 adapter 内构造；`ui-state.json` 只写不读，不能作为种子入口。
7. 归档源：优先真实宿主 `sessions` 服务；若用 `DSH_HOME` 扫描，按 `sessions/<id>/session.v4.jsonl` 首行或 `meta.json`（≤8 KiB）构造；外仓 cwd 必须在根外。
8. 预先弄脏 `.workbench` 并配置 git user，才能测“提交架构图和注记”；`.workbench/local/` 被 gitignore。
9. 提供“无 Console Error/Page Error/HTTP≥400”采集窗口切换：健康用例从首次导航前开始记录；负例单独上下文。

---

## 4. 结果记录与发布门禁

### 4.1 每条用例记录格式

至少包含：**用例 ID、seed profile/变体、adapter 生命周期、入口与最终 URL、对象 ID、操作、期望、实测、结论、证据链接、缺陷 ID（如有）、S2 标记**。

- 网络证据：端点、请求 body（敏感 token 脱敏）、业务信封、错误计数、SSE 帧（frame 名、id、data.cursor、kinds、reason）。
- 视觉证据：`2560×1440` 截图 + 关键元素 `getBoundingClientRect()`/命中测试；视觉差异附“设计内 vs 裁切/遮挡”判断。
- 写盘证据：操作前后文件摘要、git 状态/HEAD、SQLite 前后查询（只读对比）、隔离哨兵。
- 生命周期：浏览器刷新 / 新 adapter / Host 重启分别记录，不合并结论。

### 4.2 门禁

| 编号 | 采集与通过条件 |
|---|---|
| `N0` 健康 | **0 Console Error、0 未捕获 pageerror、0 HTTP ≥400**（含文档、静态资源、favicon、API、SSE 与后台刷新）。**豁免状态**：D07 已于 Stage 2A 修复，favicon 200 计入健康路径，豁免取消。SSE 等到 `ready` 与页面稳定信号，不等待全网空闲。 |
| `N1` 契约负例 | 每个负例单独上下文与日志窗口；按端点/动作/状态码/次数登记预期错误；不得豁免同时段其他错误；合法 404（未实现路由、无计划、无关系视图）必须列原始计数与对应 UI。 |
| `W` 写入 | 捕获一次用户动作对应的请求、目标身份、真实动作值、业务信封、刷新后重读；HTTP 200 不足以证明写入；真实副作用核对存储差异，回执型操作只核对承诺状态；敏感请求头脱敏。 |
| `V1` 布局 | 固定 viewport/DPR/缩放/字号/偏好；记录 rail/main/panel/big-pane/handle 的 rect；默认值与 §1.1 对照；内容不得覆盖相邻栏可点击区；无横向溢出。 |
| `V2` 可见可操作 | 主操作/关闭/返回/当前选中项可见、可聚焦、滚入后命中测试可点；内部滚动时最后一项与底部按钮可达；透明遮挡排除。 |
| `V3` 图与窗格 | 节点/标签/选中态/详情边界在容器坐标内比较；保留前后截图；设计内平移/滚动允许，边缘节点可重新完整显示并点击。 |
| `V4` 卡片与数字 | 长中文标题、相似前缀、ID 尾段、日期、单位、徽标、主操作边界与换行；省略时仍有可达入口读取完整身份；默认字号截图。 |

### 4.3 发布门槛与优先阻断

**优先阻断项**（任一命中即不得宣布 Stage 1C/2 通过）：

1. `note_review` 无法按标题/ID/时间区分（D01）。
2. 错误候选写盘或越界写入（E2E-04c/08d）。
3. 未知归档数显示精确零或入口消失掩盖（D08）。
4. Settings 单位错误或合法值保存后刷新丢失（D05/D06）。
5. SSE 漏更新造成错误业务状态（E2E-07a/c）。
6. 跨源/失效身份获得受保护数据（E2E-07e）。
7. 标准视口（2560×1440）主操作被遮挡且无法恢复（E2E-01a）。
8. 健康路径任何 Console Error/未捕获异常/HTTP ≥400（D07 已于 Stage 2A 修复，favicon 不再豁免）。
9. 把 stub 写入的“成功”当作持久化通过（E2E-03e/04e）。

### 4.4 Stage 2 修复后必过清单（与缺陷编号对应）

- `note_review`：标题/可辨 ID/真实来源时间、刷新不漂移（D01，**Stage 2A 已修复**）；`verify_note` 失败可见且不得进成功历史（D02，仍 open）。
- `Settings`：`20 万（默认）`/`200 万` 自适应单位；4 处提示文本不再出现 `0 亿`/`0.02 亿`（D05，**Stage 2A 已修复**）。
- `favicon`：有效 icon，健康路径无 404（D07，**Stage 2A 已修复**）。
- `Decide` 卡标题与时间戳：按卡型可区分；note 卡标题/时间来自笔记而非 `nowIso`（D01）。
- 若产品把“再深一层/停止/继续探索”纳入 Stage 2：修 `role-lines/operations` 与 `deepen` 入参/回执，UI 路径从 BLOCKED 转必过（D09）。
- 若产品把处置写入纳入 Stage 2：`plans/propose|apply` 真实落库或等价 API，E2E-03e 从“假成功”转持久化必过（D04）。

---

## 5. 已确认缺陷与“修复后必过”登记

| 编号 | 当前行为（源码依据） | 期望（Stage 2） | 影响用例 |
|---|---|---|---|
| `D01` | `note_review` 标题恒 `注记复核`；无可见 noteId；时间 = `openedAt=nowIso`（每次读变）；详情空 | **已修复（`gpt-6.2-sol` R5 APPROVED）**：标题经 `NoteHead` aggregate 对象结构化输出 `注记复核：笔记「<noteId>」：<摘要>`；`objects[0].label` 可读 noteId 与依据文件；时间用笔记 `updatedAt`（文件 `lstat` `fileMtimeAt`/`fileCreatedAt` 次之，全缺才回退） | 04a/04b/08c |
| `D02` | `verify_note` 失败被 `.catch()` 静默；仍记 answeredCards/显示已落实 | 失败可见，不得进成功历史，回执区分 | 04b/04g |
| `D03` | `answeredCards/seenThrough` 仅进程内存；`ui-state.json` 只写不读 | 明确“浏览器刷新 vs Host 重启”语义，或持久化 | 04b/04e/08c |
| `D04` | `plans/propose\|apply` 是 stub：处置写入/恢复/取消/添加修复任务均“假成功” | 真实写 `EpicNodeDisposition`（或等价）并刷新可见 | 03e、04e |
| `D05` | `yiOf` 用“亿”：`200000→0 亿`、`2000000→0.02 亿`，4 处文本错 | **Stage 2A 已修复**：`formatTokenUnit` 自适应 `20 万`/`200 万`/`3 亿`，4 处调用全部替换 | 06c |
| `D06` | `settingsState` 进程内；Host 重启丢失；服务端 `run-budget/save` 无 max 夹紧 | 明确持久语义；服务端夹紧 max | 06d/e、08c |
| `D07` | `index.html` 无 icon；`/workbench/favicon.ico` 与根 `/favicon.ico` 均 404 | **已修复（`gpt-6.2-sol` R5 APPROVED）**：HTML 内联 SVG `<link rel="icon">`；`/workbench/favicon.ico` 与独立服根 `/favicon.ico` 返回 200 `image/svg+xml`；真实浏览与交互 0 个 Console/Page/HTTP>=400（注：DSH Web Host 根 `/favicon.ico` 归属宿主外壳而非 `/workbench` 前缀插件） | 07b、08a、N0 |
| `D08` | 归档三态无 UI 出口；读取失败静默；`counts.archived` 只算 Epic 投影；DSH-only 入口消失；`archivedSub` 死参；展开后 tip 不变 | UI 表达 exact/partial/unavailable 与失败重试；入口条件纳入会话源计数；去掉死参 | 05a–e |
| `D09` | `role-lines/operations` 恒空 → “再深一层/停止探索/继续探索”永不出现；deepen `moduleId` 入参错位；回执恒成功；stop no-op；continue 重写 catalog | 真实 operation 投影；入参/回执/停止对齐；continue 不再覆盖 catalog | 02c |
| `D10` | 观测边在 UI 永不渲染（file 端被丢弃）；overlay/collision 无 Web 展示；`catalogIncomplete` 被丢弃（伪零碰撞风险） | **已修复（`feat/arch-d10-layered-layout`）**：`projectFileGraphToObserved` 按最长合法路径前缀把 `file:` 依赖聚合成 `module:<from> -> module:<to>` 边（保留原有 `file:` 边；同模块内部边与并列平局跳过；`count` 累加真实文件引用次数），SYS 层因此呈现真实的非 `decl` 引用边与引用次数，不再全部标成 `未用`；纯声明态（无观测命中）回退用正式声明边纵向分层；图布局按 `.ov-canvas` 实测宽度自适应每行节点上限（1–4）与居中舞台（不再用 1040px 偏移把行推出右边界）；回归单测 `packages/workbench-ui/tests/arch-d10-layout.test.ts`。**仍开放**：overlay/collision 无 Web 展示；`catalogIncomplete` 仍被丢弃（伪零碰撞风险）。02b 中“UI 本就不画观测边”的旧断言随本修复失效，执行时以本行为准 | 02a/e |
| `D11` | 正式采纳/修订/捕获无 handler；UI 无入口；架构写不校验 `writeAllowed` | 明确定义为未实现（404 负例），或补正式路径 | 02f、08b |
| `D12` | Goals 冲突只有 2 个 adapter 选项，`CONFLICT_HOW` 三词无命中；Plan 无版本选择器 | 统一选项/按实际数据；删除版本选择假设 | 06a、03c |
| `D13` | 同值 `?sem=` 不重开语义层；loading/empty/error 右栏空 `.ov-intro`；图例缺 `s-empty` 样本；`.s-empty` 无样式 | 同值可重开；空态不渲染空容器；图例/样式补齐 | 02a/b |
| `D14` | `decisions/queue` 忽略 `sections`；三数组恒返回；`answeredPendingApplication` 恒空；`countsComplete` 恒 true 且前端不读；counts 不随 goal 过滤重算；通知分类坍缩；`doneTotal` 待处理 tab 就出现 | 服务端按 sections 过滤/重算；真实 incomplete 口径 | 04b/d/g |
| `D15` | 健康门禁与 favicon 404 冲突；SSE `head_unknown` 永不产生 | N0 单列预登记 404；SSE reason 表对齐 | 07b/d、N0 |
| `D16` | 探索/架构回执丢弃真实结果（deepenedModules 等）；`architecture/overlays` 不在契约 union | 回执带真实结果；契约补路由或删除 | 02c/e |

> **Stage 2A–2C 修复登记（2026-12，分支 `feat/ui-polish-and-e2e-matrix`）**：`D01`、`D05`、`D07` 已修复并补中文单测（`packages/workbench-ui/tests/decide-note-review.test.ts`、`ui-polish-fixes.test.ts`），经 `gpt-6.2-sol` R5 `APPROVED` 与 `2560×1440` 真实 Chrome 走查验证通过；`D02`–`D04`、`D06`、`D08`–`D16` 仍未修，本表继续保留其 open 记录。
>
> **D10 修复登记（2026-12，分支 `feat/arch-d10-layered-layout`）**：观测文件边按模块聚合（`adapter/project-architecture.ts`）、纯声明态纵向分层兜底与 `.ov-canvas` 宽度自适应每行上限/居中舞台（`web/maps/arch-layout.ts`、`web/pages/ArchOverview/ArchCanvas.tsx`/`ArchOverviewPage.tsx`/`view.ts`）已完成，并补中文单测 `packages/workbench-ui/tests/arch-d10-layout.test.ts`；overlay/collision 的 Web 展示与 `catalogIncomplete` 暴露仍为 open 项，不随本次修复关闭。

---

## 6. 源码索引（只读核对依据）

| 领域 | 文件 |
|---|---|
| 路由/契约 | [host-http.ts](../packages/workbench-ui/src/contracts/host-http.ts)、[plan.ts](../packages/workbench-ui/src/contracts/plan.ts)、[note.ts](../packages/workbench-ui/src/contracts/note.ts)、[work-line.ts](../packages/workbench-ui/src/contracts/work-line.ts)、[goal-decisions.ts](../packages/workbench-ui/src/contracts/goal-decisions.ts) |
| Host/HTTP | [routes.ts](../packages/workbench-ui/src/routes.ts)、[adapter.ts](../packages/workbench-ui/src/adapter.ts)、[security.ts](../packages/workbench-ui/src/security.ts)、[sse.ts](../packages/workbench-ui/src/sse.ts) |
| 适配投影 | [project-decisions.ts](../packages/workbench-ui/src/adapter/project-decisions.ts)、[project-tasks.ts](../packages/workbench-ui/src/adapter/project-tasks.ts)、[project-architecture.ts](../packages/workbench-ui/src/adapter/project-architecture.ts)、[archived-sessions.ts](../packages/workbench-ui/src/adapter/archived-sessions.ts) |
| 路由处理器 | [routes-requests-decisions.ts](../packages/workbench-ui/src/adapter/routes-requests-decisions.ts)、[routes-goals-tasks.ts](../packages/workbench-ui/src/adapter/routes-goals-tasks.ts)、[routes-architecture.ts](../packages/workbench-ui/src/adapter/routes-architecture.ts)、[routes-executions.ts](../packages/workbench-ui/src/adapter/routes-executions.ts)、[routes-settings.ts](../packages/workbench-ui/src/adapter/routes-settings.ts) |
| 前端入口 | [App.tsx](../packages/workbench-ui/src/web/App.tsx)、[routes.tsx](../packages/workbench-ui/src/web/routes.tsx)、[rebuilt.ts](../packages/workbench-ui/src/web/pages/rebuilt.ts)、[workbench.tsx](../packages/workbench-ui/src/web/pages/workbench.tsx)、[hrefs.ts](../packages/workbench-ui/src/web/hrefs.ts) |
| 壳层 | [AppShell.tsx](../packages/workbench-ui/src/web/components/AppShell/AppShell.tsx)、[prefs.ts](../packages/workbench-ui/src/web/components/AppShell/prefs.ts)、[ReadColumn.tsx](../packages/workbench-ui/src/web/components/AppShell/ReadColumn.tsx)、[SplitHandle.tsx](../packages/workbench-ui/src/web/components/SplitHandle/SplitHandle.tsx)、[PaneGrid.tsx](../packages/workbench-ui/src/web/components/Panes/PaneGrid.tsx)、[kit.css](../packages/workbench-ui/src/web/styles/kit.css)、[app-shell.css](../packages/workbench-ui/src/web/components/AppShell/app-shell.css) |
| Rail | [RailContainer.tsx](../packages/workbench-ui/src/web/components/Rail/RailContainer.tsx)、[rail-view.ts](../packages/workbench-ui/src/web/components/Rail/rail-view.ts)、[RailLines.tsx](../packages/workbench-ui/src/web/components/Rail/RailLines.tsx)、[queries.ts](../packages/workbench-ui/src/web/components/Rail/queries.ts) |
| 页面 | [MainPage.tsx](../packages/workbench-ui/src/web/pages/Main/MainPage.tsx)、[TaskMapPage.tsx](../packages/workbench-ui/src/web/pages/TaskMap/TaskMapPage.tsx)、[DecidePage.tsx](../packages/workbench-ui/src/web/pages/Decide/DecidePage.tsx)、[ArchOverviewPage.tsx](../packages/workbench-ui/src/web/pages/ArchOverview/ArchOverviewPage.tsx)、[PlanPage.tsx](../packages/workbench-ui/src/web/pages/Plan/PlanPage.tsx)、[ChainPage.tsx](../packages/workbench-ui/src/web/pages/Chain/ChainPage.tsx)、[DonePage.tsx](../packages/workbench-ui/src/web/pages/Done/DonePage.tsx)、[GoalsPage.tsx](../packages/workbench-ui/src/web/pages/Goals/GoalsPage.tsx)、[MemberPage.tsx](../packages/workbench-ui/src/web/pages/Member/MemberPage.tsx)、[SettingsPage.tsx](../packages/workbench-ui/src/web/pages/Settings/SettingsPage.tsx) |
| 视图模型 | [decide.ts](../packages/workbench-ui/src/web/view-model/decide.ts)、[task-map.ts](../packages/workbench-ui/src/web/view-model/task-map.ts)、[arch-overview.ts](../packages/workbench-ui/src/web/view-model/arch-overview.ts)、[nav.ts](../packages/workbench-ui/src/web/view-model/nav.ts)、[settings.ts](../packages/workbench-ui/src/web/view-model/settings.ts) |
| 决策卡 | [DecisionCardHead.tsx](../packages/workbench-ui/src/web/components/DecisionCard/DecisionCardHead.tsx)、[DecisionCard.tsx](../packages/workbench-ui/src/web/components/DecisionCard/DecisionCard.tsx)、[actions.ts](../packages/workbench-ui/src/web/components/DecisionCard/actions.ts)、[queue.ts](../packages/workbench-ui/src/web/components/DecisionCard/queue.ts) |
| 图/SSE 前端 | [change-stream.ts](../packages/workbench-ui/src/web/api/change-stream.ts)、[change-hub.ts](../packages/workbench-ui/src/web/api/change-hub.ts)、[invalidation.ts](../packages/workbench-ui/src/web/api/invalidation.ts)、[client.ts](../packages/workbench-ui/src/web/api/client.ts) |
| Graph | [codec.ts](../packages/workbench-graph/src/codec.ts)、[doc-linter.ts](../packages/workbench-graph/src/doc-linter.ts)、[lint-ops.ts](../packages/workbench-graph/src/lint-ops.ts)、[note-ops.ts](../packages/workbench-graph/src/note-ops.ts)、[overlay-ops.ts](../packages/workbench-graph/src/overlay-ops.ts)、[architecture-bootstrap.ts](../packages/workbench-graph/src/architecture-bootstrap.ts) |
| Epic | [epic-service.ts](../packages/roles-epic/src/epic-service.ts) |
| 现有 E2E | [dsh-host.e2e.test.ts](../tests/e2e/dsh-host.e2e.test.ts)、工程铁律 [AGENTS.md](../AGENTS.md) |

---

## 7. 未实跑与后续

- **未实跑**：`2560×1440` 实际 `getBoundingClientRect()`、浏览器是否请求根 `/favicon.ico`、localStorage 跨刷新、键盘 16/64 实际位移、真实 SSE 心跳/断流/容量、真实 git commit、hit-test 遮挡。均需 Stage 2 浏览器执行采集。
- **未覆盖**（本文范围外）：refs 原型视觉细节、真实模型闭环（`.eval-bench`）、质量门禁与 PR 流程、`.workbench` 语义注记的内容质量。
- **Stage 2 建议执行顺序**：先落 `seed_e2e_env.mjs` 与 N0/N1 采集器 → 跑 `C` 十路由与 `R` 十路由 → 再跑写入/裁决/归档/SSE 分支 → 最后跑 `F` 与 S2 缺陷断言；每轮把 §5 的缺陷状态（open/fixed）写回结果清单。
- **本文与 Astra 草案的关系**：Astra 草案的用例骨架保留（E2E-01～08），但 §0.2 列出的断言已按源码修正；新增分支见 §0.3；任何未在本文出现的“四区/删除线/PaneSplit/RightBar/1000 行/三种冲突处理/版本选择器/favicon 成功/head_unknown”均视为**不得使用**的旧断言。
