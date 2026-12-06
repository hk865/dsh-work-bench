# `@dsh-workbench/quality-gate` 模块设计导读

> **包路径**：[packages/quality-gate/src/](../../packages/quality-gate/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么拦截与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

多 Agent 自动写代码时，最容易出现的两个质量翻车点是：

1. **模型“口头汇报完成了”但没跑过真校验，或者带着隐蔽外部副作用推了 PR**：如果只等它把 PR 建出来或 `git push` 上去再人工看，坏代码已经流出去了；而测试全绿也不代表安全——万一 Worker 刚才跑过一段未知效果的 Shell 命令或外部调用（K3 未知副作用），依然得让人看一眼。
2. **让看重旧架构文档的审阅者去审新代码，容易先入为主放过真 Bug**：Reviewer 必须保持“盲审独立性”，只能看源码、diff、测试结果和任务契约，绝不能偷看 `.workbench/` 里的既定架构假设。

`@dsh-workbench/quality-gate` 专门在**PR 出口处拦住质量风险，并全程看紧 Reviewer 盲审边界**。由于实查上游 DSH / Superagent 源码并不存在 `before_pr` 回调钩子，本包没有去魔改上游，而是直接在 Cordis 运行时工具管道 `tools/pre-execute` 上拦截 `gh pr create`、`git push` 和提请结算的 `orchestrator_report`，并用 `tools.guard` 对 Reviewer 做全工具链运行时阻断。

---

## 2. 内部维护了什么数据结构

`quality-gate` 的状态由 **SQLite 门禁流水表**、**本地未知副作用复核台账** 和 **内存 K3 滑动窗口** 组成：

1. **SQLite 主表 `workbench_gate_runs`**（6 张共享表之一，通过 `workbenchGraph.getSqlStore()` 复用或延迟注入重绑）：
   - 核心列：`id`、`ticket_id`、`pr_number`、`attempt`、`verdict`（`'pass' | 'retry' | 'escalated'`）、`k3_effects`（`'none' | 'changed' | 'unknown'`）、`reviewer_session_id`、`evidence_json`、`created_at`。
   - `evidence_json` 不仅保留每轮命令、正式架构 diff 和盲审输出，还维护独立于历史 `pass` 记录的**连续失败链**（`ordinal` 与 `predecessorRunId`），用来判断是否触发连续返工上限。
2. **K3 未知副作用观测窗口 & 复核台账**（[k3-effects.ts](../../packages/quality-gate/src/k3-effects.ts)、[unknown-call-review.ts](../../packages/quality-gate/src/unknown-call-review.ts)）：
   - **进程内 `AgentK3Tracker`**：按 `agentId` 追踪两次门禁之间的工具调用（未命中 `UNKNOWN_CALL_KIND_TABLE` 明确分类的调用记为 `unknown`），门禁落库后立即 `rotateWindow(agentId)` 清零窗口；
   - **持久化的 `UnknownCallReviewStore`**：记录每条待人看的 `UnknownCallReviewRecord`（`runId`、`ticketId`、`status: 'open' | 'held' | 'resolved'`、`observations[]`），落地在 `.workbench/local/unknown-call-reviews/<runId>.json` 并支持随共享库还原。
3. **双轴纯函数归约模型**：[reduceVerification](../../packages/quality-gate/src/status-reducer.ts#L118) 把一轮验证严格拆成两个互不混淆的轴——**结论轴**（过没过、为什么阻塞）与**覆盖轴**（到底跑全了没有、哪项没测），供 `canRelease` 和前端状态徽标统一消费。

---

## 3. 对外暴露了什么，与其他模块怎么联动

本包对宿主和其余 4 个模块暴露两条运行时拦截管道与 [QualityGateService](../../packages/quality-gate/src/gate-service.ts#L300)：

```mermaid
flowchart TB
  PRE["tools/pre-execute\n拦截 gh pr create / git push / ready 汇报\n同步更新 K3 观测窗口"]
  GUARD["tools.guard\n单调拦截 Reviewer 读/搜/写 .workbench/"]
  GS["QualityGateService.evaluatePrePrGate\n三层 Grader + 双轴归约 canRelease"]
  WG["@dsh-workbench/workbench-graph\n共享 SQLite + compareArchitecture"]
  CA["@dsh-workbench/code-analysis\n重复代码检查 + Reviewer diff 净化"]
  RE["@dsh-workbench/roles-epic\nhandleNodeOutcome 结算 / 升级"]
  UI["@dsh-workbench/workbench-ui\nDecide 复核单 / Tasks 徽标 / Eval 证据"]

  PRE --> GS
  GUARD -->|"Reviewer 硬拒绝"| GS
  WG <-->|"rebindSqlStore() + arch:formal_diff"| GS
  CA <-->|"duplicateCheck + 剔除 .workbench/"| GS
  GS -->|"pass / retry / escalated"| RE
  GS -->|"workbench_gate_runs + unknownReviews"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 1. Pre-PR 时按配置调用 `compareArchitecture`（[gate-service.ts](../../packages/quality-gate/src/gate-service.ts#L535)）<br>2. 启动后支持 `ctx.inject(['workbenchGraph'])` 调用 [rebindSqlStore](../../packages/quality-gate/src/gate-service.ts#L349) | 把未声明跨模块导入和运行时循环依赖作为确定性门禁挡在 PR 前；就算插件加载顺序倒挂，最终也能安全切回共享 6 表库；同时和 `RoleContextProvider` 一起守住 Reviewer 盲审。 |
| **`@dsh-workbench/code-analysis`** | 调用重复代码分析；向盲审模型递交 diff 前剥除 `.workbench/` 变更 | 确保三层验证里的确定性重复检查可靠，并从 diff 输入源头消除盲审偏见。 |
| **`@dsh-workbench/roles-epic`** | 门禁返回的 `pass` / `retry` / `escalated` 喂给调度器 `handleNodeOutcome` | 门禁放行后才允许合并 Worktree；连续返工达上限直接把节点升成 `blocked/escalated` 等人工介入。 |
| **`@dsh-workbench/workbench-ui`** | 消费 `workbench_gate_runs`、未知副作用复核记录与 [summarizeNodeStates](../../packages/quality-gate/src/status-reducer.ts#L390) | UI 的 Decide 页面直接展现 `unknownCallReview` 给人审批，Tasks 折叠时精准报出“一共失败多少（不折叠漏掉第 #13 号失败节点）”。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（工具观测 → PR 拦截 → 三层检查 → 放行或升梯）

1. **Worker 施工期间无感追踪副作用（K3）**：Worker 每次调用常规工具（非 PR 命令）前，[index.ts](../../packages/quality-gate/src/index.ts#L254) 的 `tools/pre-execute` 先让 `k3Tracker.recordPreExecute` 记一笔（若后续被别处拒绝或取消则自动回滚 `cancelPreExecute`），工具执行完汇总到当前运行窗口。
2. **尝试推流或建 PR 时当场拦截**：Worker 调用 `bash`/`pwsh` 执行 `gh pr create` / `git push`，或汇报 `orchestrator_report` 准备就绪时，钩子匹配为 Pre-PR 拦截目标，暂停原工具执行并进入 [evaluatePrePrGate](../../packages/quality-gate/src/gate-service.ts#L453)。
3. **三层验证逐级过筛，结论持久化并轮转窗口**：门禁按顺序执行确定性命令与正式架构比对、不变量校验器、以及按需盲审模型裁判；跑完后持久化记录进 `workbench_gate_runs`，调用 `k3Tracker.rotateWindow` 防止上一轮绿灯混进下次重试。
4. **放行、打回返工或升级人工**：通过且没有未处理 `unknownCallReview` 时调用 `next()` 放行真实命令；失败则返回 `{ kind: 'deny', reason }` 并带上截断到 8 KiB 的 `stderr` 让 Worker 针对性返工；连续返工超上限则切为 `escalated` 停机交人。

### 4.1 三层 Grader 与双轴归约放行

- **三层固定顺序**：第一层 `deterministic`（配置的构建/单测命令、`arch:formal_diff`、重复代码扫描）→ 第二层 `invariants`（可插拔不变量）→ 第三层 `model_judge`（`ReviewerJudgePort`）。一旦前两层确定性规则挂掉，根本不指望后面的模型裁判来“打圆场”。
- **双轴纯函数判放行（[canRelease](../../packages/quality-gate/src/status-reducer.ts#L294)）**：除了看最近一次门禁是不是 `pass`，还要同时核对：当前工作区锚点有没有比跑验证时发生漂移（防止“测试通过后又顺手改了两行没测的代码直接推了”）、是否触发连续失败封顶 `auto_rework_cap_reached`（默认 `maxRetries = 3`）、以及是否带有有效人类豁免 `HumanApprovalRecord`。
- **防第 #13 号失败节点被 UI 隐藏**：[summarizeNodeStates](../../packages/quality-gate/src/status-reducer.ts#L390) 先统计全量失败/阻塞节点计数再生成摘要，保证前端列表折叠展示时也不会把排在后面的失败节点吞成“全部正常”。

> **这一步沉淀出的不变量**
> - **模型裁判 `passed` 永远无法覆盖确定性检查或不变量失败**：代码构建或测试不过，模型说再好听也必须打回。
> - **人工豁免必须强绑定工作区锚点**：`canRelease` 只在“当前无在途执行且批准记录里的 `anchor` 仍等于当前工作区锚点”时才放行；一换分支或一改代码，旧批准自动作废。
> - **外部中止（`signal.aborted`）透传 `cancel` 而不写虚假记录**：避免把用户中途点停止误记成模型能力失败。

### 4.2 K3 未知副作用与 Reviewer 四层盲审隔离

- **为什么有未知副作用复核（K3）**：对于不在安全已知类别里的外部副作用工具调用，系统不会瞎猜“没事”——门禁如果撞到 `k3Facts` 存在未闭环未知副作用，会在 `UnknownCallReviewStore` 落盘一条状态为 `open` 的人工复核请求。只要这条记录还处于 `open` 或 `held`，哪怕本次单测全绿，PR 拦截照样返回 `deny`（`unknown_call_review_pending`）。
- **Reviewer 四层防线缺一不可**：[index.ts L365](../../packages/quality-gate/src/index.ts#L365) 在 Cordis 工具管道里挂载单调拒绝守卫 `tools.guard`，与另外几个包共同围出四道防线——① Preset 白名单无图谱工具且不订阅上下文；② `RoleContextProvider` 先于读库回 `restricted`；③ `tools.guard` 硬拦 5 个图谱工具、路径含 `.workbench`、Shell 命令匹配 `WORKBENCH_SHELL_REF_RE` 以及受限 `skill` 读取；④ `code-analysis` 过滤 `.workbench/` 且 `evaluatePrePrGate` 在把 diff 喂给裁判前再剔除一次 `.workbench/` 路径。

> **这一步沉淀出的不变量**
> - **只要存在未结 `open`/`held` 的 `unknownCallReview`，严禁放行 PR**：宁可让人类看一眼点确认，也不放未知副作用偷偷出库。
> - **Reviewer 全链路看不到 `.workbench/`**：哪怕前面某一层因为配置缺失漏了，后几层也会继续单调拒掉。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/quality-gate/src/index.ts) | Cordis 插件入口、挂载 `tools/pre-execute` 拦截、Reviewer `tools.guard` 与 `rebindSqlStore` |
| [gate-service.ts](../../packages/quality-gate/src/gate-service.ts) | `QualityGateService` 门面、三层 Grader 编排、验证链与 `.workbench/` diff 剔除 |
| [status-reducer.ts](../../packages/quality-gate/src/status-reducer.ts) | 纯函数双轴归约 `reduceVerification`、发布检查 `canRelease` 与全量摘要 `summarizeNodeStates` |
| [k3-effects.ts](../../packages/quality-gate/src/k3-effects.ts) | 工具副作用分类表 `UNKNOWN_CALL_KIND_TABLE` 与每会话窗口追踪器 `AgentK3Tracker` |
| [unknown-call-review.ts](../../packages/quality-gate/src/unknown-call-review.ts) | `UnknownCallReviewStore` 本地持久化与跨重启状态还原 |

### 当前真实边界与下一步演进

- **已落地边界**（单元测试 **12/12** + 真实 `dsh@0.2.3-alpha.4` Host CLI E2E **3/3** 通过）：
  - `feat/host-gate-dsh-e2e`（Track 3）已完成并升级适配 DSH `0.2.3`：通过 [dsh-host.e2e.test.ts](../../tests/e2e/dsh-host.e2e.test.ts) 在隔离 `$DSH_HOME` 中动态加载全部 5 个插件产物（`cordis.patch.yml`），实测验证 `dsh --dump-config`、`dsh --profile web`（`/workbench/`、跨站 `403` 纯文本 `'forbidden'` / JSON 拒绝、SSE `ready`）、`tools/pre-execute` 拦截 `gh pr create`、`tools.guard` `QUALITY_GATE_RETRY`、Reviewer 4 层隔离、Skills 过滤与严格 6 张 SQLite 表；
  - `tools/pre-execute` 前置环节与 `roles-epic` 已协同 Pre-PR Scribe 批裁定收口。
- **下一步优化方向**（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)）：
  - 在注入 `DEEPSEEK_API_KEY` 后结合 `../.eval-bench --runner dsh` 扩充真实大模型触发 K3 与门禁返工的回归用例集。
