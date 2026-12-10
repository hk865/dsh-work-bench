# `@dsh-workbench/roles-epic` 模块设计导读

> **包路径**：[packages/roles-epic/src/](../../packages/roles-epic/src/)
>
> **阅读方式**：按“要做成什么（以及任务图为什么不放 Git） → 内部放了什么数据 → 对外提供了什么能力与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

一个复杂工程目标如果直接扔给单个长会话从头写到尾，通常会卡在两件事上：**并发改同一个模块会撞写、中途出了岔子或者进程重启会丢失现场与未合并成果**。

`@dsh-workbench/roles-epic` 专门负责解决**多角色分工**与**任务图（Epic DAG）隔离调度**：

1. **把模型职责拆成工具克制的 4 个结构化预设 + Worker 执行角色（共 5 套行动规程）**：Secretary 对齐需求并记录人类决定，Advisor 拆解任务图并拟定契约，Scribe 核验知识并维护模块边界，Reviewer 独立验证代码后核对契约。四个预设依次绑定 **9 / 10 / 10 / 9** 项工具（均含 `skill`）；Worker 由调度器经 `sessionController.create` 按节点隔离目录动态拉起，沿用宿主默认工具配置并挂载对应 Skill。
2. **用有向无环图（Epic DAG）管理长程施工**：把目标拆成有序阶段（`Phase`）和可并行子节点，按需关联模块、路径范围与契约。
3. **提供并发安全、进程重启也不丢代码的执行底座**：要么拦截路径重叠的并行任务等人类放行（`overlap_gate`），要么给每个并发节点配独立 `git worktree` 隔离目录与分支，并在结算时安全合并回主仓库当前检出分支。
4. **提供只读追问与可控安全点干预**：允许人或上级在不破坏父会话前缀 KV Cache 的前提下发起只读追问（`askReadOnly`）或下发安全点纠偏（`interveneSafepoint`）。

- **为什么“任务图 + 施工归属”不跟 `.workbench/` 一起放进 Git，而是存在 SQLite 和 `.workbench/local/`？**
  架构图和笔记是随源码长期留存的知识资产，需要进 Git 三方合并与评审；而任务图里的“当前哪个节点 `active`、本机 Worktree 路径在哪、运行到第几次尝试 `attempt` / `runId`”属于**高频变动且绑定当前宿主机的工作过程态**。如果放进 Git，每次切节点状态都会制造大量脏 diff 和冲突。因此本模块把任务图放进共享 SQLite 表 `workbench_epics`，把隔离工作树与重叠拦截文件放进 `.gitignore` 忽略的 `.workbench/local/`，同时通过 `baseCommitOid`、`moduleId`、`phaseId`、`startTreeOid`/`endTreeOid` 牢牢锚定回 Git 与架构图。

---

## 2. 内部维护了什么数据结构

`roles-epic` 管理的数据分布在 **SQLite 任务图主表**、**`.workbench/local/` 本地易失目录** 与 **进程内存态 + 静态角色预设** 里：

1. **SQLite 主存储 `workbench_epics`**（优先复用 `workbenchGraph.getSqlStore()`，否则经 `resolveSharedSqlStore` 取宿主存储或退回 `:memory:`）：
   - 主要表列：`id`、`repo_key`、`root_ticket_id`、`title`、`status`（`draft | awaiting_confirm | active | done | cancelled`）、`mode`（`plan_only | execute`）、`contracts_json`、`dag_json`、`created_at`、`updated_at`。
   - `contracts_json`（与 `dag_json` 同级，存放 `EpicContract[]`）：挂载到模块的跨工作区契约，带版本号（新契约默认 `v1`），供多 Worktree 共享。
   - `dag_json` 内的 `StoredDagEnvelopeV2`（[epic-service.ts](../../packages/roles-epic/src/epic-service.ts#L209-L221)，读取兼容旧版纯节点数组）：记录 `goal`、`acceptanceCriteria`、`lineRef`、`baseCommitOid`、`baseArchSnapshotId`、`revisions[]`、`phases[]`（`EpicPhase`）与 `nodes[]`（`EpicDagNode`）：
     - `nodes[]`：`moduleId`、`phaseId`、`claimPaths[]`（均为可选）、`assigneeRole`、`dependsOn[]`、**正交状态**（9 种执行状态 `status` × 5 种处置意图 `disposition`：`active | future_intent | deferred | cancelled | superseded`）与 `attempts[]`；
     - `attempts[]`（`EpicNodeRun`）：`runId` 标识该次记录、`attempt` 记录真实尝试序号、`isLaunchFailureAudit` 区分启动失败审计记录（不占活跃状态），另有 `sessionId`、`lineRef`、`startTreeOid`/`endTreeOid`、`gateRunId` 及**跨重启恢复所需的 `repoRoot`、`worktreeId`、`worktreePath`**。
2. **本地易失运行时目录 `.workbench/local/`（不入 Git）**：
   - `.workbench/local/overlap-gates/<epicId>.json`：记录重叠拦截与人工放行标记；
   - `.workbench/local/worktrees/<worktreeId>/`：隔离工作树目录及 `wb/<worktreeId>` 临时分支。
3. **进程内调度状态与静态预设**：
   - `EpicDispatcher.claimedNodeKeys`（Dispatcher 实例内首个 `await` 前原子认领 `${epicId}\0${nodeId}`）、同进程共享的 Worktree 操作锁（按规范化仓根 + `worktreeId` 串行建树/删树）、`worktreeBindingsByRun`、以及有界历史缓存（碰撞历史每 Epic 50 / 全局 200，Scribe 批历史 20 / 100）；
   - `GitWorktreeManager.leases`：工作树租约映射；
   - [WORKBENCH_ROLE_PRESETS](../../packages/roles-epic/src/presets.ts#L40)（4 个独立预设 `order: 92–95`）与 [WORKBENCH_ROLE_SKILLS](../../packages/roles-epic/src/role-skills.ts#L68)（5 角色中文行动/写作规程）。

---

## 3. 对外暴露了什么，与其他模块怎么联动

### 3.1 面向模型预设、工具与动态上下文暴露的能力

- **唯一计划工具 `epic_plan`**：通过 [createAdvisorEpicTools](../../packages/roles-epic/src/tools.ts#L285) 仅挂载给 Advisor，动作枚举为 **`propose` / `revise` / `inspect` / `steer_node`**（需要列表时传 `inspect` 且省略 `epic_id`，最多返回 10 条；`steer_node` 复用 `interveneSafepoint`，不增加第 11 个工具）。
- **4 个结构化预设 + 按角色动态上下文注入**：对已有 Agent 及 `agent/created` 事件按可信 preset 绑定工具白名单（Secretary 9 / Advisor 10 / Scribe 10 / Reviewer 9，均含 `skill`）、对非 Reviewer 会话挂载 [registerWorkbenchSkillProvider](../../packages/roles-epic/src/role-skills.ts#L379)（Reviewer 排除工作区 `.workbench/skills/` 覆盖，仅保留自身内置审阅 Skill）；并通过 [buildRoleContextText](../../packages/roles-epic/src/index.ts#L255) 在 **`12 KiB`（`12,288` 字节）** 总预算内从 `workbench-graph` 注入尾部上下文（非 Reviewer 订阅非空时自动追加 `shared_contracts`）。
- **Secretary 保存人类对齐结果。** `note_record` 只接受决定 `decision`、偏好 `preference`、待定问题 `open_question`、取舍 `tradeoff` 和约定 `convention`。新建时缺省为 `decision`，以 `trust_state: 'observed'` 留存。不能写 `flow`、`link` 或 `reflection`，不能设 `verified` 或 `supersedes`。正式架构图和源码只读，`graph_maintain` 由 Scribe 使用。
- **Reviewer 分两阶段工作。** 9 个工具为 `read`、`glob`、`grep`、`code_symbols`、`workspace_diff`、`graph_look`、`graph_find`、`bash`、`skill`。`defaultContextSlices: []` 保证 Pass 1 没有预注入摘要，静态工具使用 `freshnessMode: 'strict'`，结合 `advisoryEvidence` 形成初判。`isSafeReviewerVerificationCommand` 仅放行只读探查、测试、构建和类型检查，拒绝写文件、改 Git、外网及访问 `.workbench/local`、`.git/`、`.env`。Pass 2 以 `hideKnowledgeDir: false` 主动查询契约和人类决策，把陈旧条目交 Scribe。整个会话都没有源码写工具、`note_record` 或 `graph_maintain`。
- **两轮注水式预算分配**：先探明各订阅切片实际大小，返回 `unavailable` 或无正文切片退出（`stale` 提示计入总预算）；总需求超 `12 KiB` 时先保全短切片，剩余预算均分重投影并用码点兜底截断，保证中文多字节字符不被切碎。

### 3.2 面向其他 4 个模块暴露的服务与联动

本包向 Cordis 上下文提供 `ctx.rolesEpic`（[index.ts](../../packages/roles-epic/src/index.ts#L487-L488)，接口 [RolesEpicService](../../packages/roles-epic/src/index.ts#L92)），同时支持 `findNodesByModule` / `findNodesByPath` / `findNodeBySession` 反查：

```mermaid
flowchart LR
  WG["@dsh-workbench/workbench-graph\n6 表库 + RoleContextProvider + Overlay/Scribe/Reflection"]
  CA["@dsh-workbench/code-analysis\nTree Probe OID"]
  RE["@dsh-workbench/roles-epic\n4 预设+Worker / Epic DAG / Dispatcher / Worktree"]
  QG["@dsh-workbench/quality-gate\nPre-PR requestPrePrScribeBatch"]
  UI["@dsh-workbench/workbench-ui\nTasks / ArchWorkScope / SSE 事件流"]

  WG -->|"getSqlStore() + 12 KiB 投影 + Overlay/Scribe"| RE
  CA -->|"captureWorktreeTreeOid()"| RE
  QG -.->|"Pre-PR 时请求 requestPrePrScribeBatch"| RE
  RE -->|"onEpicEvent() + listEpics() + WorkScope"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 共享 `workbenchGraph.getSqlStore()`（[index.ts](../../packages/roles-epic/src/index.ts#L350-L352)）；消费 `createRoleContextProvider`（[L586-L596](../../packages/roles-epic/src/index.ts#L586-L596)）；并在 `workbenchGraph` 晚就绪时补挂 Overlay/Scribe 端口 | 两包事务共用同一 SQLite（上下文切片由 graph 侧 SQL 下推与增量快照分页承接）；Secretary/Advisor/Scribe 获取受控架构切片，Reviewer 保持空默认切片，第二阶段通过只读图工具核对契约；触发 `projectWorktreeOverlay`、`detectOverlayCollisions`、`buildScribeInvalidationBatch` 与 `recordEpicReflection`。 |
| **`@dsh-workbench/code-analysis`** | `dispatcher.ts` 注入 [captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) | 节点派发前拍可空的 `startTreeOid`、结算时拍 `endTreeOid`（实际变更路径/行数需另结合快照比较或 `diffWorktree` 计算），绝不污染宿主 `.git/objects`。 |
| **`@dsh-workbench/quality-gate`** | Pre-PR 拦截返回后，door/gate 宿主调用 `rolesEpic.requestPrePrScribeBatch` 组装 `<= 16 KiB` Scribe 批（`scribe_batch_ready`）；[handleNodeOutcome](../../packages/roles-epic/src/dispatcher.ts#L1451) 接收调用方显式传入的 `passed / retry / failed / escalated / cancelled` | 当前已自动接线 **Pre-PR Scribe 批整理**；注意 `quality-gate` 目前尚**不**在生产代码里直接调用 `handleNodeOutcome` 驱动合入（合入由调用方在获得结果后显式传入 `outcome`）。 |
| **`@dsh-workbench/workbench-ui`** | 订阅 `onEpicEvent`（含边界/契约/合入冲突、碰撞雷达与 `scribe_batch_ready`）推动 SSE；UI 查询 `listEpics`、叠加 `WorkScope` 与 `architecture/overlays` | 在 Tasks 与 Goals 视图展示各阶段 9×5 节点状态及冲突决策卡；注意后端 WorkScope/Overlay API 已接通，**Arch 画布上的 Overlay/碰撞前端渲染在 UI 矩阵中仍标记未完成**。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（拟定 → 确认 → 隔离施工 → 结算 → 合回检出分支）

```mermaid
flowchart LR
  ADV["1. Advisor\nepic_plan(propose)\n锁死 plan_only"] -->|"人工确认 confirmAndDispatch"| DISP["2. EpicDispatcher\n首个 await 前 claimedNodeKeys 占位"]
  DISP -->|"worktree 模式 (共享锁)"| WTA["3a. 隔离树 wb/<id>\n拍 startTreeOid + 写 attempts[]"]
  DISP -->|"worktree 模式 建树失败"| WTB["跳过节点 (绝不回退主区)"]
  WTA -->|"调用方传 outcome=passed"| SETTLE{"5. resolveWorktreeBindingForSettlement\n工作树目录存在?"}
  SETTLE -->|"目录在"| MERGE["git add -A + 提交 + mergeWorktree(--no-ff)\n并回 repoRoot 当前分支"]
  MERGE -->|"成功"| NEXT["清 Overlay/line_merged 对账 + 解锁下游\nemitEvent 推 UI"]
  MERGE -->|"冲突"| FC1["git merge --abort\n标记 blocked/escalated"]
  SETTLE -->|"目录缺失"| CHECKBR["isBranchMergedOrAbsent 核验\n已并入/无分支 -> done | 有未并提交 -> blocked/escalated"]
```

1. **Advisor 拟定计划（草稿锁）**：Advisor 调 `epic_plan(propose)`，[EpicDagService](../../packages/roles-epic/src/epic-service.ts) 先跑 Kahn 环检验并写入 `workbench_epics`（Advisor 提案入口强制 `plan_only / awaiting_confirm`；工具在建图后按需调 `detectClaimOverlaps` 返回重叠预警；宿主侧 `createEpic` 亦支持显式 `mode` 与 `defaultPlanOnly` 配置）。
2. **人工确认并同步占位派发**：用户在 UI 点“采用并开工”，触发 `confirmAndDispatch` 切到 `active / execute`，进入 [EpicDispatcher.dispatchRunnable](../../packages/roles-epic/src/dispatcher.ts#L1051) 选出可执行节点并在首个 `await` 前完成占位；同时支持在初次调度时于 WAL 事务内原子写入权威 `baseCommitOid`（`setBaseCommitOidIfUnset`）并在获 Worktree 锁后重读。
3. **隔离建树与启动 Worker**：`worktree` 模式下先拿进程内同仓库工作树共享锁，调用 [GitWorktreeManager.ensureWorktree](../../packages/roles-epic/src/worktree-manager.ts#L132) 签出独立目录与 `wb/<id>` 分支，拍 `startTreeOid`，由 [createDshWorkerLauncher](../../packages/roles-epic/src/dispatcher.ts#L388) 启动 `worker-` 会话并用 [recordNodeAttemptStart](../../packages/roles-epic/src/epic-service.ts#L1002) 落盘 `attempts[]`。建树失败跳过节点（若无节点启动且受隔离阻断可报 `blocked_by_overlap`）；若 `launcher.launch` 抛错则保护预存目录和活跃 attempt，对孤立新建树尽力清理并附加可由 `getWorktreeLaunchFailureDiagnostic` 提取的诊断与 `isLaunchFailureAudit` 记录后重抛。
4. **结算、合入与下游推进**：调用方将真实结果传给 [handleNodeOutcome](../../packages/roles-epic/src/dispatcher.ts#L1451)（先发 `node_settled`，且仅当仍有活跃 attempt 时维持 `active`，所有真实尝试收尾后按编号最大真实 attempt 确定最终状态）；`passed` 时在工作树内自动暂存并提交未暂存变更，以 `--no-ff` 合回 **`repoRoot` 当前检出分支**（非硬编码 `main`），落盘 [recordNodeAttemptFinish](../../packages/roles-epic/src/epic-service.ts#L1136)，清理未复用分支与 Overlay 并触发 `line_merged` 对账；若全部阶段/Epic 完成或命中阈值，分别唤醒 Scribe `<= 16 KiB` 批整理并在有效配置下写入 `kind = 'reflection'` 反思（失败不阻断完成）。

### 4.1 计划校验、并发占位与正交处置语义

- **重叠风险预警与运行时拦截**：[detectClaimOverlaps](../../packages/roles-epic/src/epic-service.ts#L435) 计算 DAG 可达矩阵，对无先后依赖、非完成态且路径/模块重叠节点生成预警；运行时仅针对活跃、已认领与同批候选做拦截。
- **并发请求不重跑同一节点**：`dispatchRunnable` 在任何异步 `await` 之前（[dispatcher.ts L1064–L1118](../../packages/roles-epic/src/dispatcher.ts#L1064-L1118)），同步计算槽位（1075）并写入 `claimedNodeKeys`（1111），结合同进程 Worktree 锁防并发撞树；清理时亦复查活跃租约并保护复用现场（清理失败记 `worktree_cleanup_failed`，不撤销已完成的合入/取消状态）。
- **`overlap_gate` 持久化与正交处置态准确语义**：重叠放行状态先记内存再尽力写净化名称的 JSON；正交处置中，**仅 `deferred`、`cancelled`、`superseded` 直接豁免下游与整体完成判定**——`future_intent` 节点自身虽不参与自动派发，但只要仍处于 `future_intent`，即使被手工标 `done`，Epic 全体完成判定仍为**假**（必须显式激活或转为延后/取消/替代后才算结项）。

> **这一步沉淀出的不变量**
> - **`epic_plan(propose)` 硬编码锁死 `mode: 'plan_only'`**：模型自己无法通过该工具跳过人工确认直接派发 Worker。
> - **显式 `worktree` 模式创建失败绝不静默回退共享工作区**：分配失败直接跳过节点并保留诊断，绝不制造并发写冲突。

### 4.2 跨重启 Worktree 结算与只读/安全点交互原语

- **重启后照样能合并、不丢代码**：[resolveWorktreeBindingForSettlement](../../packages/roles-epic/src/dispatcher.ts#L1376) 按三层顺序恢复绑定：内存 `worktreeBindingsByRun` → `attempts[]` 持久化坐标（仅 `repoRoot` + `worktreeId` 亦可重建路径）→ 旧格式 `wb/<id>` 路径或回退根。
- **合入保护与目录失踪校验**：调用 [mergeWorktree](../../packages/roles-epic/src/worktree-manager.ts#L248) 遇冲突默认立即 `git merge --abort` 并把节点改判 `escalated`（保留分支现场）；工作树目录缺失时调用 [isBranchMergedOrAbsent](../../packages/roles-epic/src/worktree-manager.ts#L329) 用 `git merge-base --is-ancestor` 核实分支是否已全并入 `HEAD`（已并入或无分支按 `passed` 结算，仍有未并提交则升级 `escalated`）。
- **只读「问一问」与安全点干预**：[askReadOnly](../../packages/roles-epic/src/interaction.ts#L136) 按 `seq` `sessions.fork` 后绑定 6 个只读工具（`read / glob / grep / code_symbols / graph_look / graph_find`）才返回子会话 ID（无法绑定则尽力关闭删除、返 `unrestricted` 绝不泄露可写分叉）；[interveneSafepoint](../../packages/roles-epic/src/interaction.ts#L253) 可选 `cancel({ keepInbox: true })` + `steer`，但派发回执中**恒返回 `safepointReached: false`、`k3Status: 'pending'`、`requiresK3Check: true`**（等待后续安全点实锤后再进 K3），且独立上报上级通知成功与否。

> **这一步沉淀出的不变量**
> - **Worktree 目录缺失但 `wb/*` 仍有未合入提交时 Fail-Closed**：强制升级为 `escalated`（`blocked`），严禁虚报 `done` 丢掉 Worker 写的成果。
> - **`askReadOnly` 无法绑定只读工具限制时立即销毁派生会话**：返回 `unrestricted`，绝不泄露可写分叉会话出去。
> - **工作区 `.workbench/skills/` 覆盖绝不注入 Reviewer**：[registerWorkbenchSkillProvider](../../packages/roles-epic/src/role-skills.ts#L379) 及 [index.ts](../../packages/roles-epic/src/index.ts#L508-L512) 使 Reviewer 使用内置审阅规程并从空默认切片启动。主动查询正式契约走只读图工具。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/roles-epic/src/index.ts) | Cordis 插件入口、`RolesEpicService`、4 预设挂载、工作区 Skill 隔离与 `12 KiB` 注水式 `buildRoleContextText` |
| [epic-service.ts](../../packages/roles-epic/src/epic-service.ts) | `workbench_epics` 读写、Kahn 验环、`detectClaimOverlaps`、`contracts_json`、`attempts[]` 持久化与 `baseCommitOid` WAL 条件写入 |
| [dispatcher.ts](../../packages/roles-epic/src/dispatcher.ts) | `claimedNodeKeys` 原子占位、同进程 Worktree 锁、双模式调度、碰撞雷达、Scribe 触发、重启可恢复结算与启动失败清理 |
| [worktree-manager.ts](../../packages/roles-epic/src/worktree-manager.ts) | 受管 Worktree 建树、暂存提交、`--no-ff` 合入当前检出分支、冲突回滚与分支未合入核验 |
| [presets.ts](../../packages/roles-epic/src/presets.ts) & [role-skills.ts](../../packages/roles-epic/src/role-skills.ts) | 4 个结构化角色白名单（9/10/10/9 工具）、通讯策略与 5 角色中文行动/写作规程 |
| [interaction.ts](../../packages/roles-epic/src/interaction.ts) | `askReadOnly` 只读追问与 `interveneSafepoint` 安全点干预原语 |
| [tools.ts](../../packages/roles-epic/src/tools.ts) | Advisor 唯一聚合工具 `epic_plan`（`propose` / `revise` / `inspect` / `steer_node`） |

### 当前真实边界与下一步演进

- **已验证基线**：最新 Node 24 Vitest 全仓实测中本包 **42/42** 单测通过（全仓 247 单测 + 3 项真实 `dsh@0.2.3-alpha.4` Host CLI E2E = 250 通过）；已涵盖 `upsertEpicContract`、`epic_plan(steer_node)`、碰撞雷达、阶段/Pre-PR/Epic 完成 Scribe 批触发与 `reflection` 写入，以及 Phase 5A P0-4（WAL 原子 `baseCommitOid`、同进程共享 Worktree 锁、活跃 attempt 保护、`isLaunchFailureAudit` 审计隔离与乱序结算正确性）。
- **当下真实边界**：
  - 编排姿态仍围绕**模块边界 + 前置 DAG + `plan_only` 审批**的软件交付流水构建，尚不支持轻入口 Explore 模式、任务进行中运行时监控、或动态“强主代理 + 按需委托”；
  - `quality-gate` 目前自动触发 Pre-PR Scribe 批整理，尚未直接生产调用 `handleNodeOutcome` 驱动合入；WorkScope/Overlay 查询 API 已通，但 Web 画布可视化在 UI 矩阵仍待落地。
- **尚未开启的工程债（Phase 5A P1，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第一部分）**：
  - `dispatchRunnable`（[dispatcher.ts](../../packages/roles-epic/src/dispatcher.ts#L1068-L1073)）在过滤已认领节点时仍线性 `.find`（`getRunnableNodes` 已有局部索引），`worktree` 准备（[#L1173-L1225](../../packages/roles-epic/src/dispatcher.ts#L1173-L1225)）仍是顺序 `await` 循环，两项均未开启优化。
- **思考中的演进草案（未冻结、未立项，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第二部分）**：
  - 主线 A（运行时在线监控）、主线 B（通用 `Coordinate / AnchorProvider` + 五态认识论记忆）与主线 C（**Explore × Build 双模式入口与按阶段/按需轻量委托**）均仍在思考对比中，优先级、角色收缩形态及物理承载待拍板。
