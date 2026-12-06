# `@dsh-workbench/roles-epic` 模块设计导读

> **包路径**：[packages/roles-epic/src/](../../packages/roles-epic/src/)
>
> **阅读方式**：按“要做成什么（以及任务图为什么不放 Git） → 内部放了什么数据 → 对外提供了什么能力与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

一个复杂工程目标如果直接扔给单个长会话从头写到尾，通常会卡在两件事上：**并发改同一个模块会撞写、中途出了岔子或者进程重启会丢失现场与未合并成果**。

`@dsh-workbench/roles-epic` 专门负责解决**多角色分工**与**任务图（Epic DAG）隔离调度**：

1. **把模型能力拆成各司其职、工具克制的 5 类角色**：Secretary（需求方案权衡）、Advisor（拆任务图与定契约）、Scribe（阶段收口整理笔记与模块边界）、Reviewer（独立盲审）、Worker（按节点范围编码交付），每个预设只拿 6–10 个工具，保持工作记忆清晰。
2. **用有向无环图（Epic DAG）管理长程施工**：把目标拆成有序阶段（`Phase`）和可并行子节点，把每个节点精确钉到仓库的某个（子）模块、路径范围与契约上。
3. **提供并发安全、进程重启也不丢代码的执行底座**：要么拦截路径重叠的并行任务等人类放行（`overlap_gate`），要么给每个并发节点配独立 `git worktree` 隔离目录与分支，并在结算时确保把代码安全合并回主干。
4. **提供只读追问与可控安全点干预**：允许人或上级在不破坏父会话前缀 KV Cache 的前提下发起只读追问（`askReadOnly`）或停下纠偏（`interveneSafepoint`）。

- **为什么“任务图 + 施工归属”不跟 `.workbench/` 一起放进 Git，而是存在 SQLite 和 `.workbench/local/`？**
  架构图和笔记是随源码长期留存的知识资产，需要进 Git 三方合并与评审；而任务图里的“当前哪个节点 `active`、本机 Worktree 路径在哪、运行到第几次重试 `runId`”属于**高频变动且绑定当前宿主机的工作过程态**。如果放进 Git，每次切节点状态都会制造大量脏 diff 和冲突。因此本模块把任务图放进共享 SQLite 表 `workbench_epics`，把隔离工作树与重叠拦截文件放进 `.gitignore` 忽略的 `.workbench/local/`，同时通过 `baseCommitOid`、`moduleId`、`phaseId`、`startTreeOid`/`endTreeOid` 牢牢锚定回 Git 与架构图。

---

## 2. 内部维护了什么数据结构

`roles-epic` 管理的数据分布在 **SQLite 任务图主表**、**`.workbench/local/` 本地易失目录** 与 **进程内存态 + 静态角色预设** 里：

1. **SQLite 主存储 `workbench_epics`**（由 `workbench-graph` 统一创建的 6 表之一）：
   - 表列：`id`、`repo_key`、`root_ticket_id`、`title`、`status`（`draft | awaiting_confirm | active | done | cancelled`）、`mode`（`plan_only | execute`）、`contracts_json`、`dag_json`。
   - `dag_json` 内的 `StoredDagEnvelopeV2`（[epic-service.ts](../../packages/roles-epic/src/epic-service.ts#L26-L119)）：
     - `phases[]`（`EpicPhase`）：长程任务划分的有序阶段；
     - `nodes[]`（`EpicDagNode`）：每个节点的 `moduleId`（可指向顶层模块或 `parent--child` 子模块）、`phaseId`、`claimPaths[]`、`assigneeRole`、`dependsOn[]`、**正交状态**（9 种执行状态 `status` × 5 种处置意图 `disposition`：`active | future_intent | deferred | cancelled | superseded`）与 `attempts[]`；
     - `attempts[]`（`EpicNodeRun`）：记录每轮执行的 `runId`、`sessionId`、`lineRef`、`startTreeOid` / `endTreeOid`、`gateRunId`，以及**跨重启合并所需的 `repoRoot`、`worktreeId`、`worktreePath`**；
     - `contracts_json`（`EpicContract[]`）：挂载到模块的接口契约，供后续多 Worktree 共享。
2. **本地易失运行时目录 `.workbench/local/`（不入 Git）**：
   - `.workbench/local/overlap-gates/<epicId>.json`：记录被重叠拦截的节点以及人工放行标记；
   - `.workbench/local/worktrees/<worktreeId>/`：为并发节点签出的隔离工作树目录及 `wb/<worktreeId>` 临时分支。
3. **进程内调度状态与静态预设**：
   - `EpicDispatcher.claimedNodeKeys`（同步原子占位集合 `${epicId}\0${nodeId}`）与 `worktreeBindingsByRun`（运行期快速查找缓存）；
   - `GitWorktreeManager.leases`：工作树租约映射；
   - [WORKBENCH_ROLE_PRESETS](../../packages/roles-epic/src/presets.ts#L40)（4 个独立预设 `order: 92–95`）与 [WORKBENCH_ROLE_SKILLS](../../packages/roles-epic/src/role-skills.ts#L68)（5 角色行动与笔记写作规程）。

---

## 3. 对外暴露了什么，与其他模块怎么联动

### 3.1 面向模型预设、工具与动态上下文暴露的能力

- **唯一计划工具 `epic_plan`**：通过 [createAdvisorEpicTools](../../packages/roles-epic/src/tools.ts#L225) 仅挂载给 Advisor，收口 `propose` / `revise` / `inspect` / `list` 动作（不单独拆出一堆碎片工具）。
- **4 个结构化角色预设 + 按角色动态上下文注入**：在 `agent/created` 钩子中按可信预设绑定工具白名单（固定 6–10 个，含 `skill`）、挂载 [registerWorkbenchSkillProvider](../../packages/roles-epic/src/role-skills.ts#L370) 提供的分级 Skill；并通过 [buildRoleContextText](../../packages/roles-epic/src/index.ts#L216) 从 `workbench-graph` 拿取最高 **`12 KiB`（`MAX_ROLE_CONTEXT_TOTAL_BYTES = 12288`）** 的尾部动态上下文。
- **两轮注水式预算分配**：`buildRoleContextText` 先探明各订阅切片实际大小，返回 `unavailable` 的切片零消耗；总需求超 `12 KiB` 时先保全短切片，剩余预算均分给超长切片重投影，确保中文多字节字符绝不被切碎。

### 3.2 面向其他 4 个模块暴露的服务与联动

本包向 Cordis 上下文提供 `ctx.rolesEpic`（[index.ts](../../packages/roles-epic/src/index.ts#L64)），把计划、调度、反查和介入能力串进整个系统：

```mermaid
flowchart LR
  WG["@dsh-workbench/workbench-graph\n6 表库 + RoleContextProvider"]
  CA["@dsh-workbench/code-analysis\nTree Probe OID"]
  RE["@dsh-workbench/roles-epic\n5 角色 + Epic DAG + Dispatcher + Worktree"]
  QG["@dsh-workbench/quality-gate\nPre-PR 门禁 Verdict"]
  UI["@dsh-workbench/workbench-ui\nTasks / ArchWorkScope / SSE 事件流"]

  WG -->|"getSqlStore() + 12 KiB 上下文切片"| RE
  CA -->|"captureWorktreeTreeOid()"| RE
  QG -->|"门禁结论 -> handleNodeOutcome()"| RE
  RE -->|"onEpicEvent() + findNodesByModuleOrPath() + WorkScope"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 共享 `workbenchGraph.getSqlStore()`（[index.ts](../../packages/roles-epic/src/index.ts#L311)）；消费 `createRoleContextProvider`（[L499](../../packages/roles-epic/src/index.ts#L499)） | `workbench_epics` 与知识索引共享同一事务库；Secretary / Advisor / Scribe 获取受控架构切片，而 Reviewer 彻底被屏蔽。 |
| **`@dsh-workbench/code-analysis`** | `dispatcher.ts` 注入 [captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) | 节点派发与结案自动采集无污染的起止 `startTreeOid` / `endTreeOid`，精准量化这轮 Worker 改了多少代码。 |
| **`@dsh-workbench/quality-gate`** | 门禁跑出的 `pass` / `retry` / `escalated` 结论驱动 [handleNodeOutcome](../../packages/roles-epic/src/dispatcher.ts#L588) | 只有门禁通过后，调度器才执行 Worktree 合入主干并推进下一波可执行节点。 |
| **`@dsh-workbench/workbench-ui`** | 订阅 `onEpicEvent` 推送 SSE；`project-tasks.ts` 和 `project-architecture.ts` 调用 `listEpics` | 在任务视图展示各阶段与 9×5 节点状态，同时在架构画布上动态叠加“哪个 Worker 正在哪个阶段改哪个模块/文件”。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（拟定 → 确认 → 隔离施工 → 门禁结算 → 合回主干）

```mermaid
flowchart LR
  ADV["1. Advisor\nepic_plan(propose)\n锁死 plan_only"] -->|"人工确认 confirmAndDispatch"| DISP["2. EpicDispatcher\n首个 await 前 claimedNodeKeys 占位"]
  DISP -->|"worktree 模式"| WTA["3a. 隔离树 wb/<epic>-nodeA\n拍 startTreeOid + 写 attempts[]"]
  DISP -->|"worktree 模式"| WTB["3b. 隔离树 wb/<epic>-nodeB\n(建树失败绝不回退主区)"]
  WTA --> QG["4. quality-gate\nPre-PR 三层验收"]
  WTB --> QG
  QG -->|"passed"| MERGE["5. resolveWorktreeBinding\nmergeWorktree (--no-ff) 回 main"]
  MERGE -->|"成功"| NEXT["清理分支 + 解锁下游\nemitEvent 推 UI"]
  MERGE -->|"冲突 / 失踪且分支未并"| FC["git merge --abort\nFail-Closed 标 blocked/escalated"]
```

1. **Advisor 拟定计划（草稿锁）**：Advisor 调 `epic_plan(propose)`，[EpicDagService](../../packages/roles-epic/src/epic-service.ts) 跑 Kahn 环检验与路径重叠检测后，存入 `workbench_epics`（停留在 `awaiting_confirm` / `plan_only`）。
2. **人工确认并同步占位派发**：用户在 UI 点“采用并开工”，触发 `confirmAndDispatch` 切到 `active / execute`，接着进入 [EpicDispatcher.dispatchRunnable](../../packages/roles-epic/src/dispatcher.ts#L316) 选出可执行节点，在第一个 `await` 前完成并发占位。
3. **隔离建树与启动 Worker**：若是 `worktree` 模式，[GitWorktreeManager.ensureWorktree](../../packages/roles-epic/src/worktree-manager.ts#L118) 签出独立目录和 `wb/<id>` 分支，先拍 `startTreeOid`，通过 [createDshWorkerLauncher](../../packages/roles-epic/src/dispatcher.ts#L108) 拉起 Worker，并立即用 [recordNodeAttemptStart](../../packages/roles-epic/src/epic-service.ts#L897) 把会话和 Worktree 坐标落盘到 `attempts[]`。
4. **门禁验证后结算合并**：Worker 交卷并经 `quality-gate` 通过后，[handleNodeOutcome](../../packages/roles-epic/src/dispatcher.ts#L588) 先在 `worktree` 目录自动 checkpoint 未暂存变更、切回主仓 `git merge --no-ff` 并卸载临时分支；落盘 [recordNodeAttemptFinish](../../packages/roles-epic/src/epic-service.ts#L980) 记为 `done`，然后自动递归触发下一轮 `dispatchRunnable` 解锁下游节点，同时发 `node_settled` 事件通知 UI。

### 4.1 计划校验、并发占位与双模式隔离

- **重叠风险早发现**：建图时 [detectClaimOverlaps](../../packages/roles-epic/src/epic-service.ts#L427) 先算 DAG 可达矩阵，把拓扑上没有先后依赖、却声称要改同一 `moduleId` 或路径前缀互为包含的节点标成重叠预警。
- **并发请求不重跑同一节点**：`dispatchRunnable` 在任何异步 I/O 之前（[dispatcher.ts L360-L384](../../packages/roles-epic/src/dispatcher.ts#L360-L384)），同步计算剩余并发槽位 `availableSlots` 并把选中节点加入 `claimedNodeKeys`。
- **`overlap_gate` vs `worktree` 双隔离**：默认 `overlap_gate` 会持久化重叠拦截到 `.workbench/local/overlap-gates/<epicId>.json` 等人放行；`worktree` 模式为每个节点分配独立分支 `wb/<id>`，若 `launcher.launch` 抛错则自动清理新建目录以免遗留垃圾。
- **正交处置态不阻断整体收敛**：`future_intent`、`deferred`、`cancelled`、`superseded` 等节点虽然记录在图里用于追踪后续设想或被替代方案，但不会卡死当前 Epic 的完成判定。

> **这一步沉淀出的不变量**
> - **`epic_plan(propose)` 硬编码锁死 `mode: 'plan_only'`**：模型自己无法绕过人类确认直接派发 Worker。
> - **显式 `worktree` 模式创建失败绝不静默回退共享工作区**：分配失败直接跳过节点并报错，宁可不跑也不制造并发写冲突。

### 4.2 跨重启 Worktree 结算与只读/安全点交互原语

- **重启后照样能合并、不丢代码**：以前只靠进程内存 `Map` 记工作树绑定，一旦宿主重启就会漏合代码。现在 [resolveWorktreeBindingForSettlement](../../packages/roles-epic/src/dispatcher.ts#L513) 会按三层顺序恢复绑定：内存 `Map` → `attempts[]` 里持久化的 `repoRoot`/`worktreeId`/`worktreePath` → 旧格式 `wb/<id>` 路径推导。
- **合入保护与目录失踪校验**：调用 [mergeWorktree](../../packages/roles-epic/src/worktree-manager.ts#L233) 遇冲突时立即 `git merge --abort` 并把节点改判 `escalated`（保留分支现场）；如果重启后发现工作树目录已经不在了，调用 [isBranchMergedOrAbsent](../../packages/roles-epic/src/worktree-manager.ts#L314) 用 `git merge-base --is-ancestor` 核实对应分支是不是真的已经全部并入 `HEAD`。
- **只读「问一问」与安全点干预**：[askReadOnly](../../packages/roles-epic/src/interaction.ts#L136) 使用 `sessions.fork` + `tools.restrict({ allow: READONLY_ASK_TOOLS })` 派生轻量追问而不污染主会话；[interveneSafepoint](../../packages/roles-epic/src/interaction.ts#L253) 通过 `agent.cancel(..., { keepInbox: true })` + `steer` 注入纠偏消息，若当拍尚未停稳则如实回报 `safepointReached: false, requiresK3Check: true`。

> **这一步沉淀出的不变量**
> - **Worktree 目录缺失但 `wb/*` 仍有未合入提交时 Fail-Closed**：强制升级为 `escalated`（`blocked`），严禁虚报 `done` 丢掉 Worker 写的成果。
> - **`askReadOnly` 无法绑定只读工具限制时立即销毁派生会话**：返回 `unrestricted`，绝不泄露一个可写分叉会话出去。
> - **工作区 `.workbench/skills/` 覆盖绝不注入 Reviewer**：通过 [registerWorkbenchSkillProvider](../../packages/roles-epic/src/role-skills.ts#L370) 在非 Reviewer 作用域单独挂接，防止绕道 Skill 泄漏架构假设。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/roles-epic/src/index.ts) | Cordis 插件入口、`RolesEpicService` 导出与 `12 KiB` 注水式 `buildRoleContextText` |
| [epic-service.ts](../../packages/roles-epic/src/epic-service.ts) | `workbench_epics` 读写、Kahn 验环、`detectClaimOverlaps` 与 `attempts[]` 尝试持久化 |
| [dispatcher.ts](../../packages/roles-epic/src/dispatcher.ts) | `claimedNodeKeys` 原子占位、双模式调度、事件广播与重启可恢复结算 |
| [worktree-manager.ts](../../packages/roles-epic/src/worktree-manager.ts) | 受管 Worktree 建树、checkpoint、`--no-ff` 合入、冲突回滚与分支未合入核验 |
| [presets.ts](../../packages/roles-epic/src/presets.ts) & [role-skills.ts](../../packages/roles-epic/src/role-skills.ts) | 4 个结构化角色白名单（6–10 工具）、通讯策略与 5 角色中文行动/写作规程 |
| [interaction.ts](../../packages/roles-epic/src/interaction.ts) | `askReadOnly` 只读追问与 `interveneSafepoint` 安全点干预原语 |
| [tools.ts](../../packages/roles-epic/src/tools.ts) | Advisor 唯一聚合工具 `epic_plan`（`propose` / `revise` / `inspect` / `list` / `steer_node` 安全点路由） |

### 当前真实边界与下一步演进

- **已落地边界**（单元测试 **42/42** 通过）：
  - **Track 1**：已补齐 `upsertEpicContract`（契约版本号递增，复用 6 张表 `contracts_json`）、`epic_plan(steer_node)`（保持 Advisor `<= 10` 工具预算并校验跨区/已结算节点保护）、事件驱动 `checkOverlayCollisions` 碰撞雷达与 worktree 合入联动、`shared_contracts` 切片隔离；
  - **Track 2 & 4**：已接线 Scribe 在阶段收口 / `epic_completed` / Pre-PR 批整理唤醒，并在 `epic_completed` 时自动触发 `workbench-graph` 的 `recordEpicReflection` 写入 `kind=reflection` 反思笔记；
  - **Phase 5A P0-4**：`setBaseCommitOidIfUnset` 已支持 WAL 事务内原子写入并返回权威 `baseCommitOid`（含多线程真实 WAL 竞争验证），且 `getWorktreeLaunchFailureDiagnostic` 已提供启动失败回滚与残留清理诊断。
- **下一步优化方向**（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)）：
  - 为 `dispatchRunnable` 增加 `nodeId -> node` 索引并对独立仓 Worktree 准备实施有界并发。
