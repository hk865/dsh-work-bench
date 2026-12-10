# `@dsh-workbench/quality-gate` 模块设计导读

> **包路径**：[packages/quality-gate/src/](../../packages/quality-gate/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么拦截与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

多 Agent 自动写代码时，最容易出现的两个质量翻车点是：

1. **模型“口头汇报完成了”但没跑过真校验，或者带着隐蔽外部副作用推了 PR**：如果只等它把 PR 建出来或 `git push` 上去再人工看，坏代码已经流出去了；而测试全绿也不代表安全——万一 Worker 刚才跑过一段未知效果的 Shell 命令或外部调用（K3 未知副作用），依然得让人看一眼。
2. **让看重旧架构文档的审阅者去审新代码，容易先入为主放过真 Bug**：Reviewer 先用当前源码、diff 与测试结果形成独立初判，再只读核对 `.workbench/` 中的正式契约和人类决定。这样既能发现代码违例，也能发现文档已经过期。

`@dsh-workbench/quality-gate` 专门在**Pre-PR 出口处拦住质量风险、约束 Reviewer 的验证与写入权限，并统一承载项目内在线 Eval 基础设施**（双轨轨迹导出与 Eval-to-Skill 候选派生/落盘，原位于 `workbench-ui`，现已收口归位本包，离线 A/B 基准继续留在仓外 `../.eval-bench/`）。由于 DSH 上游运行时本身没有内置面向“PR 提交前门禁”的 `before_pr` 拦截点，本包直接挂在 Cordis 运行时工具管道 `tools/pre-execute` 上（仅对 `worker-` 前缀会话拦截 `gh pr create`、`git ... push` 以及 `pr_number` 非空或 `state === 'ready'` 的 `orchestrator_report`），并用 `tools.guard` 检查 Reviewer 的验证命令、工具权限与敏感路径。

---

## 2. 内部维护了什么数据结构

`quality-gate` 的状态由 **SQLite 门禁流水表（唯一权威状态源）**、**内存 K3 观测窗口与派生 JSON 视图** 和 **双轴纯函数归约模型** 组成：

1. **SQLite 主表 `workbench_gate_runs`**（6 张共享表之一，优先复用 `workbenchGraph.getSqlStore()` 或经 `resolveSharedSqlStore` 兜底后再按条件重绑）：
   - 核心列：`id`、`ticket_id`、`pr_number`、`attempt`（按 ticket 累计）、`verdict`（`'pass' | 'retry' | 'escalated'`）、`k3_effects`（`'none' | 'changed' | 'unknown'`）、`reviewer_session_id`、`evidence_json`、`created_at`。
   - `evidence_json` 不仅保留每轮命令结果、静态检查的 `advisoryEvidence`、独立审阅元数据及计数，还持久化 **unknownCallReview 权威复核状态**，以及由 `ordinal` 与 `predecessorRunId` 串起的**验证链**（可含同 Epic/节点下其他 ticket，仅 `consecutiveFailures` 遇到历史 `pass` 时停止向前回数）。
2. **K3 未知副作用观测窗口 & 复核台账**（[k3-effects.ts](../../packages/quality-gate/src/k3-effects.ts)、[unknown-call-review.ts](../../packages/quality-gate/src/unknown-call-review.ts)）：
   - **进程内 `AgentK3Tracker`**：按 `agentId` 维护生命周期观测窗口（无 TTL；表外工具类别回退 `process` 且 `containedByHostStop = false`；冷启动、未配对/孤儿/出错调用及表外调用均归为 `unknown`；已列入表的受控 Shell 配对干净时可计为 `counted`），门禁落库后立即 `rotateWindow(agentId)` 清零并重新回到冷启动；
   - **复核内存索引与 `.workbench/local/unknown-call-reviews/<runId>.json` 派生视图**：初始复核与门禁 run 在同一 SQLite 事务写入 `evidence_json.unknownCallReview`（`status: 'open' | 'held' | 'resolved'`），内存按 `(resolve(workspaceRoot), runId)` 隔离；本地 JSON 仅为尽力同步的派生视图（磁盘仅补充库中缺失项，旧 `k3_effects = 'unknown'` 行可恢复为 `'open'`）。
3. **双轴纯函数归约模型**：[reduceVerification](../../packages/quality-gate/src/status-reducer.ts#L118) 把一轮验证严格拆成两个互不混淆的轴——**结论轴**（过没过、为什么阻塞）与**覆盖轴**（必需键缺失、disabled、`duplicates` 或策略不接受的 `not_applicable` 等），供 `canRelease` 与 `evaluateReleaseGate` 统一消费。
4. **双轨 Eval 评测包与 Skill 候选模型**（[trace-exporter.ts](../../packages/quality-gate/src/trace-exporter.ts)、[skill-candidates.ts](../../packages/quality-gate/src/skill-candidates.ts)）：
   - `EpicEvalBundle` / `EpicEvalMetrics` / `EvalTrajectoryEvent`：汇总控制面（Epic DAG / `attempts[]` / `startTreeOid..endTreeOid` diffstat / Overlap Gate）与运行时（执行步骤 / `code-analysis` 读写轨迹 / 验证链与未知副作用复核 / 架构差异）为统一脱敏时间线与指标（`firstPassRate`、`avgReworkRounds`、`readToWriteRatio` 等），支持 `formatEvalBundleJsonl`；
   - `EvalSkillCandidate` / `EpicSkillCandidateEntry`：从多次返工、K3 未知副作用与同模块重叠阻塞中派生三类候选（`rework_pattern` / `unknown_side_effect` / `concurrency_overlap`），并提供 `O_DIRECTORY | O_NOFOLLOW` + `/proc/self/fd` 锚定原子写盘器 `writeWorkspaceSkillOverrideSafe` 落盘至 `.workbench/skills/<slug>.md`。

---

## 3. 对外暴露了什么，与其他模块怎么联动

本包对宿主和其余模块暴露运行时拦截/守卫管道、[QualityGateService](../../packages/quality-gate/src/gate-service.ts#L300)（含 `evaluatePrePrGate`、`evaluateReleaseGate`、`getLatestCheckRunView`、`listVerificationChain`、`registerInvariant` 与独立导出的 `runWitnessCheck`），以及统一收口后的**在线 Eval 工具集**（`exportEpicEvalBundle`、`formatEvalBundleJsonl`、`redactSecretText`、`extractSkillCandidatesFromEvidence`、`deriveWorkspaceSkillCandidates`、`candidateSlugOf`、`sanitizeSkillSlug`、`renderSkillOverrideMarkdown`、`writeWorkspaceSkillOverrideSafe`）：

```mermaid
flowchart TB
  PRE["tools/pre-execute (worker-*)\n拦截 gh pr create / git push / ready 汇报\n非 PR 工具同步喂入 K3Tracker"]
  GUARD["tools.guard\nReviewer: 受控验证命令、只读图工具与敏感路径检查\nWorker: 非 pass 复核硬拒"]
  GS["QualityGateService.evaluatePrePrGate\n三层 Grader + 事务落库 + 调 requestPrePrScribeBatch"]
  EVAL["trace-exporter.ts + skill-candidates.ts\n双轨 Eval 轨迹导出 + Eval-to-Skill 派生与安全落盘"]
  REL["evaluateReleaseGate / canRelease\n双轴归约 + 在途锁定 + 复核单 + 锚点/人工批准"]
  WG["@dsh-workbench/workbench-graph\n共享 SQLite + strict compareArchitecture"]
  CA["@dsh-workbench/code-analysis\n重复候选、严格新鲜度查询与 Tree Probe diffstat"]
  RE["@dsh-workbench/roles-epic\nEpic DAG/OverlapGate + Pre-PR Scribe 批"]
  UI["@dsh-workbench/workbench-ui\nDecide 复核/Skill 卡 + traces/export 路由"]

  PRE --> GS
  GS -->|"pass 且无 open/held 复核"| ALLOW["next() 放行工具调用"]
  GS -->|"请求 Pre-PR Scribe 批"| RE
  GUARD -->|"Reviewer/Worker 违规"| DENY["拒绝执行"]
  WG <-->|"rebindSqlStore() + compareArchitecture"| GS
  CA <-->|"当前工作树差异与重复候选"| GS
  CA --> EVAL
  WG --> EVAL
  RE --> EVAL
  GS --> EVAL
  GS -->|"workbench_gate_runs + unknownReviews"| UI
  EVAL -->|"EpicEvalBundle + SkillCandidate"| UI
  REL -.->|"独立发布决定端口"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 1. 启用 `arch:formal_diff` 时调 `compareArchitecture(..., { freshnessMode: 'strict', persistSnapshot: false })`（[gate-service.ts](../../packages/quality-gate/src/gate-service.ts#L535)）；Eval 导出亦可选调用架构差异对比（[trace-exporter.ts](../../packages/quality-gate/src/trace-exporter.ts#L463)）<br>2. 启动后支持 `ctx.inject(['workbenchGraph'])` 调用 [rebindSqlStore](../../packages/quality-gate/src/gate-service.ts#L349) | 报告已观测到的未声明导入、依赖环与目录冲突，供 Reviewer 对照项目契约解释。`formalDiffMode: 'blocking'` 才将该检查的失败直接用于拦截。仅当自有兜底库尚无门禁行时切回共享 6 表库，已有记录则返回 `false` 并保留原库。 |
| **`@dsh-workbench/code-analysis`** | 启用 `runDuplicateCheck` 时对当前工作树运行 `strict` 重复检测（非 Git 返回 `not_applicable`）。[trace-exporter.ts](../../packages/quality-gate/src/trace-exporter.ts#L219) 复用 `getWorkspaceProbeGitEnv` 与 `getAccessTrace` | 为 Reviewer 定位相似实现，按 `duplicateCheckMode` 决定是否直接阻断，并使用隔离探针提取节点 `startTreeOid..endTreeOid` 的变更统计和读写轨迹。 |
| **`@dsh-workbench/roles-epic`** | `evaluatePrePrGate` 返回后经 `rolesEpic.requestPrePrScribeBatch` 请求至多 `16 KiB` Pre-PR Scribe 批整理（[index.ts](../../packages/quality-gate/src/index.ts#L326-L364)）；`trace-exporter.ts` 与 `skill-candidates.ts` 读取 Epic DAG、节点尝试与重叠门禁（本包已在 `package.json` 显式依赖 `roles-epic`，维持严格 5 包无环 DAG） | 已打通 Pre-PR Scribe 批整理与双轨 Eval 数据汇聚；**注意：当前生产代码尚无 `quality-gate` 直接调用 `roles-epic.handleNodeOutcome` 驱动 Worktree 合入的链路**（调度结算由调用方显式传入 `outcome`）。 |
| **`@dsh-workbench/workbench-ui`** | UI 读取 `workbench_gate_runs` 与 `unknownCallReview` 流水投影至 Decide / Tasks，经 `traces/export` 与 Decide 路由直接调用本包 `exportEpicEvalBundle` / `deriveWorkspaceSkillCandidates` / `writeWorkspaceSkillOverrideSafe`；另导出 `summarizeNodeStates` 纯函数（[status-reducer.ts](../../packages/quality-gate/src/status-reducer.ts#L390)） | UI 的 Decide 页面直接展现 `unknownCallReview` 与 `skill_candidate` 审批卡片并复用本包安全写盘器；注：`summarizeNodeStates` 目前已在单测中验证，UI 生产路由暂未直接接入调用。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（工具观测 → PR 拦截 → 三层检查 → 放行或升梯）

1. **Worker 施工期间无感追踪副作用（K3）**：Worker 每次调用常规工具（非 PR 命令）前，[index.ts](../../packages/quality-gate/src/index.ts#L254) 的 `tools/pre-execute` 先让 `k3Tracker.recordPreExecute` 按调用 ID（无 ID 时按工具名 FIFO）配对记录，后续若未 `allow` 则在微任务/取消路径自动 `cancelPreExecute`，工具执行完经 `tools/result`（[index.ts](../../packages/quality-gate/src/index.ts#L242)）汇总结果；若直接调服务且省略 `k3Facts` 则默认 `none`。
2. **尝试推流或建 PR 时当场拦截**：`worker-` 前缀会话通过 `bash`/`pwsh` 执行 `gh pr create` / `git ... push`，或通过 `orchestrator_report` 传非空 `pr_number` / `state === 'ready'` 时，暂停原管道进入 [evaluatePrePrGate](../../packages/quality-gate/src/gate-service.ts#L453)。
3. **三层执行、事务落库与 Scribe 触发**：门禁默认 `commands = []` 与两项静态开关均为 `false`（由配置打开）；跑完三层检查后原子写入 `workbench_gate_runs`（若本轮 `k3Effects === 'unknown'` 则同事务创建 `'open'` 复核单）、轮转 K3 窗口，并在命中 Epic 时请求 Pre-PR Scribe 批整理。
4. **两条返回路径（工具放行 vs 发布判定）**：
   - **工具管道**：本轮 `verdict === 'pass'` 且同 ticket、同工作区无 `'open' | 'held'` 复核单时调用 `next()` 放行宿主命令；否则返回 `{ kind: 'deny' }`（若本轮 `pass` 却命中未决复核，报错 `unknown_call_review_pending`；失败时附带**首个失败命令截断至 `8 KiB` 的 UTF-8 stderr 尾部**，由 `/bin/sh -c` 顺序执行、单条超时 120s/缓冲上限 4 MiB）；触发双阈值（`consecutiveFailures >= reworkCap` 标记 `auto_rework_cap_reached`，或 `attempt >= maxRetries` 默认 3）即升级 `'escalated'` 并标明 `rescueTier`（`tier1_direction` / `tier2_handoff`）。
   - **发布接口 `evaluateReleaseGate`**：另行结合最近 run（经 `getLatestCheckRunView()` 强置在途 `verdict=null/anchor=null`）、SQLite 复核单（同意复核不改写原 run 为 `pass`，若非 pass 且最新复核已裁定 `rework` 会追加 `unknown_call_review_rework_requested`）、当前锚点（省略时回退最近 run 锚点，显式 `null` 保未知）与人工批准联合裁定 `canRelease`。

### 4.1 三层门禁如何使用同一轮证据

1. **物理与执行底座。** `PathBoundary` 限制路径，Worktree 锁保护并发操作，结算时检查合入完整性。评测前还原不可变文件，门禁按 `commands[]` 的真实退出码判定并保留 stderr，执行注册的 `invariantCheckers`。本轮 `k3Effects === 'none'` 是通过条件。
2. **项目级规范与契约。** 仓库配置、`.workbench/` 和 `.workbench/skills/` 声明项目边界和规程。`runFormalDiff`、`runDuplicateCheck` 决定是否采集对应证据。启用后，`formalDiffMode`、`duplicateCheckMode` 各自默认 `'advisory'`，发现写入 `advisoryEvidence`，摘要标为 `[ADVISORY]`。项目可对任一项显式配置 `'blocking'`，使该项失败直接阻断 Pre-PR。
3. **Agent 语义裁决。** Reviewer 判断新依赖是否符合契约、相似代码是否需要重构。Advisor 根据保留的分支与契约确定冲突消解方案，返工触顶时检查失败链并重拟计划。Scribe 对照代码重验陈旧知识。

执行记录仍按 `deterministic`、`invariants`、`model_judge` 归类。宿主或调用方注入 `invokeReviewer` 时才触发模型审阅。门禁流水保留检查结果、原因、计数与 `reviewerSessionId`，便于回溯本轮判定。
- **双轴纯函数判放行（[canRelease](../../packages/quality-gate/src/status-reducer.ts#L294)）**：核对覆盖轴完整性、无 `open/held` 复核阻塞、非在途态、且满足“主路放行（`pass` 且无 `auto_rework_cap_reached` 且锚点一致）”或“合规人工豁免（策略允许、`approvedBy` 非空且批准 `anchor === current`）”。
- **独立摘要函数（[summarizeNodeStates](../../packages/quality-gate/src/status-reducer.ts#L390)）**：先对全量节点统计失败/阻塞数并产出 `topSeverityNodeId` 与 `attentionNodeIds`，防止 UI 截取前 N 条（`visibleNodes.slice(0, limit)`）时把第 #13 号失败节点埋成看似“全部正常”。

> **这一步沉淀出的不变量**
> - **模型裁判 `passed` 永远无法覆盖确定性检查或不变量失败**：命令、自定义不变量或显式 `blocking` 检查失败时，Reviewer 的通过结论不能放行。
> - **人工豁免必须强绑定工作区锚点与非在途态**：`canRelease` 要求当前无在途评估且 `HumanApprovalRecord.anchor === currentAnchor`；代码一改或切分支即自动作废。
> - **外部中止（`signal.aborted`）透传 `cancel` 而不写虚假记录**：评估落库前被取消时直接返回取消态，避免误记为模型失败。

### 4.2 K3 未知副作用与 Reviewer / Worker `tools.guard`

- **为什么有未知副作用复核（K3）**：本轮 `k3Effects === 'changed'` 或 `'unknown'` 都会直接导致门禁非 `pass`（`changed` 计入证据不建 review 单，`unknown` 建 `open` 单）；复核单支持 `hold`（转 `'held'` 仍阻塞）、解除（回 `'open'`）与 `approve`/`rework`（转 `'resolved'`），即使某轮确定性测试全部通过，只要还有历史 `'open'/'held'` 复核未结，PR 拦截仍报错 `unknown_call_review_pending` 拒绝放行。
- **Worker 的提交守卫。** 该 ticket 最近一次 `verdict` 非 `'pass'` 时，`tools.guard` 按 `QUALITY_GATE_RETRY` 或 `ESCALATED` 拒绝提交。
- **Pass 1 独立审阅代码。** Reviewer 保持 `defaultContextSlices: []`，使用 `read`、`glob`、`grep` 定位源码，用 `code_symbols`、`workspace_diff` 在 `freshnessMode: 'strict'` 下核实当前工作树和 `advisoryEvidence`。受控 `bash` 通过 `isSafeReviewerVerificationCommand` 放行只读探查、测试、构建与类型检查，拒绝写文件、修改 Git、访问外网或读取 `.workbench/local`、`.git/`、`.env`。
- **Pass 2 只读核对知识。** `hideKnowledgeDir: false`，Reviewer 用 `graph_find` 查人类决策、用 `graph_look` 对照正式契约。若发现过期说明，在审阅结论中指出依据并交 Scribe 修订。连同角色规程工具 `skill` 共 9 个工具，`note_record`、`graph_maintain` 和源码写工具均不在白名单内。

> **这一步沉淀出的不变量**
> - **只要存在未结 `open`/`held` 的 `unknownCallReview`，严禁放行 PR**：宁可由人类查看决定，也不放未知副作用偷偷出库。
> - **审阅独立且只读。** 空切片保护第一阶段的独立判断，第二阶段主动查证。两个阶段都不能修改被审实现或其契约。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/quality-gate/src/index.ts) | Cordis 插件入口（`tools/pre-execute`、`tools/result`、Reviewer/Worker `tools.guard`、`rebindSqlStore` 与有序卸载清理） |
| [gate-service.ts](../../packages/quality-gate/src/gate-service.ts) | `QualityGateService`（`evaluatePrePrGate`、`evaluateReleaseGate`、`getLatestCheckRunView`、`listVerificationChain`、`registerInvariant`、`rebindSqlStore`） |
| [status-reducer.ts](../../packages/quality-gate/src/status-reducer.ts) | 纯函数双轴归约 `reduceVerification`、发布判定 `canRelease` 与全量摘要 `summarizeNodeStates` |
| [k3-effects.ts](../../packages/quality-gate/src/k3-effects.ts) | `UNKNOWN_CALL_KIND_TABLE`、`AgentK3Tracker` 生命周期窗口及独立导出的 `runWitnessCheck`（`PASS`/`FAIL`/`INCONCLUSIVE`） |
| [unknown-call-review.ts](../../packages/quality-gate/src/unknown-call-review.ts) | 按 `(workspaceRoot, runId)` 隔离的本地 `UnknownCallReview` JSON 派生视图读写与恢复辅助 |
| [trace-exporter.ts](../../packages/quality-gate/src/trace-exporter.ts) | `exportEpicEvalBundle`、`formatEvalBundleJsonl`、`redactSecretText`、`extractSkillCandidatesFromEvidence`（双轨 Eval 轨迹导出与指标聚合） |
| [skill-candidates.ts](../../packages/quality-gate/src/skill-candidates.ts) | `deriveWorkspaceSkillCandidates`、`candidateSlugOf`、`sanitizeSkillSlug`、`renderSkillOverrideMarkdown`、`writeWorkspaceSkillOverrideSafe`（fd 锚定安全落盘 `.workbench/skills/`） |

### 当前真实边界与下一步演进

- **已验证基线**：最新 Node 24 Vitest 全仓实测中本包 **15/15** 单测通过（含新增 [eval-infrastructure.test.ts](../../packages/quality-gate/tests/eval-infrastructure.test.ts) 3 项在线 Eval 导出/脱敏/Skill 安全落盘单测），全仓共享 **3/3** 真实 `dsh@0.2.3-alpha.4` Host CLI E2E（[dsh-host.e2e.test.ts](../../tests/e2e/dsh-host.e2e.test.ts) 分别验证：① `--dump-config` 发现 5 插件；② `dsh --profile web` `/workbench/`、跨站 403、SSE `ready`；③ Cordis 动态加载 5 产物配模拟宿主服务验证 `tools/pre-execute`、`QUALITY_GATE_RETRY`、Reviewer 工具/Skill/`tools.guard` 与严格 6 表 SQLite；总计全仓 **269 + 3 = 272** 通过）。
- **当下真实边界**：
  - 已完成现有在线 Eval 基础设施（轨迹导出 + Skill 候选派生/落盘）向本包的收口，但重心仍落在 **Pre-PR 出口拦截与事后轨迹导出**，尚无任务进行中的低延迟在线不变量监控、流式早停探针，或针对注记命中增益/误导率的在线归因；
  - `compareArchitecture` 仅核对静态正式架构图（`strict` 新鲜度），不监控运行时调用环；`quality-gate` 目前自动触发 Pre-PR Scribe 批整理，尚未直接驱动 `roles-epic.handleNodeOutcome` 结算/合并；`summarizeNodeStates` 已单测但 UI 暂未生产调用；
  - 默认 `apply` 未自动注入独立 Reviewer（需由外部宿主/测试提供 `invokeReviewer`）。
- **待补验证与下一步记录**：
  - 下一步完整演进规划已沉淀为结构化架构注记 [plan-eval-closed-loop-and-agentic-git.md](../../.workbench/notes/quality-gate/plan-eval-closed-loop-and-agentic-git.md)（围绕任务图作架构入口、可 Eval 注记格式与假设隔离、在线 Eval 归因闭环及离线 `.eval-bench` 实网验证）；
  - 当前环境尚无 `DEEPSEEK_API_KEY`，仓外 `../.eval-bench/`（11 单测）使用 `--runner dsh` 跑真人模型留出集 K3 / 返工 A/B 回归分数尚未取得；
  - Phase 5A P1 工程债均归属兄弟包（`code-analysis` 持久批读、`roles-epic` 调度索引、`workbench-ui` 投影复用）。
- **思考中的演进草案（未冻结、未立项，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第二部分）**：
  - 路线图第二部分正探讨 **主线 A · 任务进行中运行时监控（Runtime Monitors & Oracle-First）**、通用 `Coordinate / AnchorProvider` 与认识论五态记忆，以及 Explore × Build 双模式入口（优先级与实现方式尚待拍板）。
