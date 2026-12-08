# `dsh-workbench` 端到端源码导读（Code Walkthrough）

> **基线声明**：本文基于 `main`（`f21f9fe`，含 Track 0、Tracks 1–4、UI Polish / D10 布局、Phase 5A P0-1~P0-4、DSH `0.2.3-alpha.4` 升级，以及「单一拓扑知识实体 + 4 类按需视图 + 读侧维护信号与权限封洞」升级与加固，264 单测 + 3 E2E）；SQLite 保持 `schema v3` 严格 6 张逻辑表（5 张普通表 + 1 张 FTS5 虚表，不含影子表）。
>
> **读者对象**：首次接手项目，或准备修改任务图调度、Worktree 隔离合并、Pre-PR 门禁与 UI 投影的工程师。按“一条工程目标从提出到落地 UI”的真实调用链串联全系统，做到**单篇自洽、无需来回跳链就能读通**。
>
> **主链增补能力说明**：在原 M1–M4 主链基础上，仓库现已集成：① `worktree` 模式下的跨 Worktree 架构 Overlay（`1 Base + N Overlays`）、导出符号碰撞雷达与 `epic_plan(steer_node)` 路由（[project-architecture.ts](../packages/workbench-ui/src/adapter/project-architecture.ts)）；② TS/Python 外部符号签名摘要、1-hop suspect ledger 与阶段收口/Pre-PR Scribe `<=16KiB` 批裁定（[scribe-invalidation.ts](../packages/workbench-graph/src/scribe-invalidation.ts)）；③ FTS5 + `RRF(k=60)` 混合记忆、SQL 下推分页/增量范围投影（[projection-sql.ts](../packages/workbench-graph/src/projection-sql.ts)）、`epic_completed` 写入 `kind=reflection` 反思笔记、Eval-to-Skill Decided 审批落盘 `.workbench/skills/`、`setBaseCommitOidIfUnset` WAL 原子持久化，以及 DSH `0.2.3` 历史归档会话源。

---

## 1 分钟看清整条主线要做成什么

这条主线负责把用户的一个工程目标，安全地拆成多条并行工作流跑完并合回主干：先让 Advisor 产出受人类审批保护的无环任务图（`plan_only`），人工确认后再在各自独立的 Worktree 中隔离派发 Worker 施工、顺手记下一线 `observed` 说明；提交 PR 前由三层门禁与盲审 Reviewer 把关，通过后再防丢合并回主干，并把实时状态与诚实的边界提示推给前端工作台。下面沿 **6 个真实执行阶段** 展开代码是如何接力的——每个阶段背后沉淀出的保护不变量也会顺着因果一并讲清。

---

## 全链路全景时序图

```mermaid
sequenceDiagram
  participant User as "用户 / UI"
  participant Adv as "Advisor (epic_plan)"
  participant ES as "EpicDagService"
  participant Disp as "EpicDispatcher"
  participant WT as "GitWorktreeManager"
  participant WG as "workbench-graph"
  participant QG as "QualityGate (tools/pre-execute)"
  participant UI as "workbench-ui (SSE + Adapter)"

  User->>Adv: "提出工程目标"
  Adv->>ES: "createEpic(..., mode='plan_only')"
  Note over ES: "validateDag + detectClaimOverlaps"
  User->>Disp: "confirmAndDispatch(epicId)"
  Disp->>WT: "ensureWorktree (isolationMode='worktree')"
  Disp->>ES: "recordNodeAttemptStart (落盘 repoRoot/worktreeId/startTreeOid)"
  Disp->>WG: "Worker 执行中调用 graph_look/find + note_record(observed)"
  Disp->>QG: "Worker 调用 gh pr create / git push / orchestrator_report"
  QG->>QG: "evaluatePrePrGate + reduceVerification + canRelease"
  QG-->>Disp: "handleNodeOutcome(passed | retry | escalated)"
  Disp->>WT: "resolveWorktreeBindingForSettlement + mergeWorktree / isBranchMergedOrAbsent"
  Disp->>UI: "emitEvent('node_settled') -> WorkbenchChangeFeed.publish"
```

---

## 阶段 1：Advisor 拟定无环任务图与“先确认后执行”草稿锁

- **这一步要守住什么**：在大改动开始前，先把“要改哪些模块、接口契约是什么、哪些并发节点可能撞车”固化成可校验的数据结构，并物理封死模型直接开工的权限。
- **状态变化**：`workbench_epics` 新增一条记录，`status = 'awaiting_confirm'`，`mode = 'plan_only'`，`dag_json` 存入规范化的 `StoredDagEnvelopeV2`（含节点列表、依赖边与阶段顺序），`contracts_json` 存入模块级接口契约 `EpicContract[]`。

**关键调用链与设计意图：**

1. **只暴露一个聚合工具，守住角色工具预算**：在 `dsh-workbench` 中，Advisor 预设每轮总共只挂载 10 个工具（不含 `skill` 前仅 9 个，远低于 `<= 15` 上限），任务图操作全部收口在 [createAdvisorEpicTools](../packages/roles-epic/src/tools.ts#L225) 注册的 `epic_plan` 工具内（`propose` / `revise` / `inspect` / `list`）。
2. **上下文注入为什么不会击穿 KV Cache**：Advisor 会话创建时，[buildRoleContextText](../packages/roles-epic/src/index.ts#L216) 从只读 `RoleContextProvider` 拉取 `architecture_summary`、`stale_knowledge`、`domain_knowledge`、`project_memory`，通过 `systemPrompt.context()` 挂到消息尾部（总上限 `MAX_ROLE_CONTEXT_TOTAL_BYTES = 12288`，即 `12 KiB`）。并且这里采用**两轮注水式重分配**：当 `domain_knowledge` / `project_memory` 未接入返回 `unavailable` 时，它们的预算自动让渡给有效切片，不会白白切碎 `architecture_summary`。
3. **硬编码草稿锁**：当 Advisor 调用 `epic_plan(action: 'propose')` 时，工具闭包内部在调用 `epics.createEpic(...)` 时**强制写死 `mode: 'plan_only'`**，即使提示词或参数里试图开启执行也无效。
4. **入库前的两项图校验**：`EpicDagService.createEpic` 在写库前做两件事——
   - 通过 Kahn 拓扑排序执行 `validateDag`，严格拒绝任何自环、环形依赖或缺失的前置节点；
   - 调用 [detectClaimOverlaps](../packages/roles-epic/src/epic-service.ts#L427) 计算 DAG 可达矩阵：凡是**拓扑上不存在先后偏序关系（即可能并发执行）**、且声明了相同 `moduleId` 或 `claimPaths` 前缀互为包含的兄弟节点，都会生成显式冲突预警随图一起呈现给用户。

> **延伸阅读**：角色工具白名单与 `MAX_ROLE_CONTEXT_TOTAL_BYTES` 实现见 [roles-epic 模块手册](modules/roles-epic.md)；“先计划确认再开工”产品定位见 [PRODUCT.md](PRODUCT.md) §2、§5。

---

## 阶段 2：人工确认、并发占位与 Worktree 隔离派发

- **这一步要守住什么**：并发调度时，同一个可运行节点绝不能因为连续触发两次 `dispatchRunnable` 而被起两个 Worker；隔离建树失败时绝不能退回共享工作区污染主干；宿主进程哪怕在节点运行途中崩溃重启，也不能丢失这轮运行对应的 Worktree 绑定。
- **状态变化**：
  - `workbench_epics`：`status: 'awaiting_confirm' -> 'active'`，`mode: 'plan_only' -> 'execute'`；
  - 内存态：`EpicDispatcher.claimedNodeKeys` 在首个 `await` 之前同步加入 `${epicId}\0${nodeId}`；
  - 磁盘态（`worktree` 模式）：`.workbench/local/worktrees/<epic8>-<nodeId>` 签出独立分支 `wb/<epic8>-<nodeId>`；
  - `attempts[]` 落盘：[recordNodeAttemptStart](../packages/roles-epic/src/epic-service.ts#L897) 将节点推为 `active`，并把 `runId`、`sessionId`、`lineRef`、`startTreeOid` 以及 **`repoRoot`、`worktreeId`、`worktreePath`** 一并写入 `dag_json`。

**关键调用链与“为什么这么写”：**

1. **为什么并发占位必须发生在首个 `await` 之前**：用户点击“采用并开工”后调用 `confirmAndDispatch`，经 [confirmEpic](../packages/roles-epic/src/epic-service.ts#L753) 解锁可执行态并进入 [EpicDispatcher.dispatchRunnable](../packages/roles-epic/src/dispatcher.ts#L316)。由于后续 `ensureWorktree` 和 `launcher.launch` 都是异步 I/O，如果等它们返回再标节点 `active`，并发进来的第二个调度请求就会重复领走同一个节点。因此，[dispatcher.ts L360-L384](../packages/roles-epic/src/dispatcher.ts#L360-L384) 在任何 `await` 之前同步算好 `availableSlots`、跳过冲突节点并填满 `claimedNodeKeys`。
2. **两种隔离策略与绝不静默降级**：
   - `overlap_gate`（默认）：当候选节点与当前运行中节点或刚认领节点路径/模块冲突、且未在 `.workbench/local/overlap-gates/<epicId>.json` 查到 `released` 人工放行记录时，持久化拦截记录并跳过该节点。
   - `worktree`：为每个节点分配独立工作树目录并调用 [GitWorktreeManager.ensureWorktree](../packages/roles-epic/src/worktree-manager.ts#L118)。**注意 L418-L423**：一旦创建失败，捕获错误直接记录原因并 `continue` 跳过该节点——绝不回退到在主目录里硬跑；而如果工作树建好了但随后的 `launcher.launch` 抛错，[L447-L449](../packages/roles-epic/src/dispatcher.ts#L447-L449) 会自动清理新建的工作树避免遗留僵尸目录。
3. **非破坏性 Tree OID 探针**：起跑前调用 [captureWorktreeTreeOid](../packages/code-analysis/src/tree-probe.ts#L102)。它的技巧在于使用临时目录 `/tmp/dsh-wb-probe-.../objects` 作为 `GIT_OBJECT_DIRECTORY`，只读挂载真实 `.git/objects` 作为 `GIT_ALTERNATE_OBJECT_DIRECTORIES` 来算当前工作树快照 OID，**既能抓到未暂存修改，又对宿主 `.git/objects` 与暂存区做到零污染**。
4. **重启恢复的伏笔**：早期版本只把 `runId -> worktreeBinding` 放在进程内存 `Map` 中，如果宿主重启就会丢失合并路径；现在 `recordNodeAttemptStart` 把 `repoRoot`、`worktreeId`、`worktreePath` 同步持久化到 `attempts[]` 里，为阶段 5 的跨重启合入提供锚点。

> **延伸阅读**：调度锁与 `GitWorktreeManager` 细节见 [roles-epic 模块手册](modules/roles-epic.md)；探针实现见 [code-analysis 模块手册](modules/code-analysis.md)；非侵入扩展点见 [ARCHITECTURE.md](ARCHITECTURE.md) §2.3。

---

## 阶段 3：Worker 执行、静态查询与一线 `observed` 笔记

- **这一步要守住什么**：既要让 Worker 高效看懂模块边界与符号引用、并在热上下文里顺手记下“我刚改了什么、为什么要改”，又要防止 Worker 越权篡改经过核验的架构真源、或被上层 `tools.restrict()` 屏蔽掉 Workbench 工具。
- **状态变化**：Worker 在隔离目录读写源码；若顺手记笔记，`.workbench/notes/<bucket>/<noteId>.md` 原子更新并带最新依据 SHA-1（`basisHashes`），SQLite 表 `workbench_knowledge_files` 递增 `write_rev` 并对齐 `workbench_notes_fts` 行，`trustState` 自动标为 `'observed'`。

**关键调用链与“为什么这么写”：**

1. **为什么必须在 `agent/created` 现场挂载自有工具**：上游 `dsh-superagent` 会对 Worker 会话调用 `agent.ctx.tools.restrict({ allow: ... })` 限制全局注册的工具，但 DSH 框架本身会放行直接挂在 `agent.ctx.tools`（即 `own.candidates`）上的工具。因此 `code-analysis` 与 `workbench-graph` 都在 `agent/created` 事件中就地绑定只属于当前会话的工具闭包：
   - 静态分析工具（`code_symbols`、`workspace_diff`）：经 `PathBoundary` 过滤 `.git`/`.workbench/local`/`.env`，并用 Tree Probe 与失效代次机制精准刷掉改过路径的 L1 LRU / L2 `workbench_code_files` 缓存，防止异步慢解析返回“已过期旧符号”把新缓存写脏。
   - 知识图谱工具（`graph_look`、`graph_find`、`note_record`）：在 [createWorkbenchGraphTools](../packages/workbench-graph/src/tools.ts#L67) 中通过**可信闭包绑定 `actorRole`**，绝不把这个字段暴露给模型传参；`graph_look` 支持 `doc` / `tree`（零冷扫描 `file_graph` 快照）/ `trace`（`flow.steps` 逐步独立核验），`graph_find` 支持 `format: 'md' | 'json'` 与安全 `supersedes` 同域折叠。
2. **一线热笔记怎么写才既实时又不频频惊动 Scribe**：当 Worker 调用 `note_record` 解释修改或记录踩坑时，[runRecordNote](../packages/workbench-graph/src/note-ops.ts#L326)（与 `note_record` 均在省略 `kind` 时保留原值）自动锁定 `updatedBy = actorRole`、禁止非 `scribe`/`human` 角色写入 `trustState: 'verified'` 或声明/清除 `supersedes`、对实质内容改动把既有 `verified` 笔记修订重置为 `observed` 并剥离 `verifiedBy`（默认 `basisPolicy: 'content'`，仅显式 `'export-contract'` 启用导出签名豁免），采集依据源码 SHA-1 写入笔记头 `basisHashes`，经宿主隔离锁目录 `<tmpdir>/dsh-workbench-locks-<uid>/<repoKey>/` 的跨进程 `flock`、磁盘 `writeFileAtomicUnderRoot` 和库内 `write_rev` CAS 提交（活租约下冲突有条件回滚磁盘）。这保证了一线意图在节点内**零额外模型调用、即时可检索**；只有等攒到阶段收口或 Pre-PR 时，才由 Scribe 一次复核收编，平时 Linter 对未复核 `observed` 草稿容忍到 `16` 条才亮黄灯。

> **延伸阅读**：缓存失效代次见 [code-analysis 模块手册](modules/code-analysis.md)；CAS 与 FTS5 `trigram` 细节见 [workbench-graph 模块手册](modules/workbench-graph.md)。

---

## 阶段 4：Pre-PR 门禁拦截与 Reviewer 四层盲审隔离

- **这一步要守住什么**：Worker 试图提交代码、推流或开 PR 时，绝不能只在口头汇报后靠自觉检查；同时负责审查 diff 的独立 Reviewer 绝不允许读取 `.workbench/` 里的既定架构假设，以免带着滤镜放过真实违例。
- **状态变化**：`workbench_gate_runs` 新增一条门禁流水，记录 `attempt`、`verdict`（`'pass' | 'retry' | 'escalated'`）、`k3_effects`（`'none' | 'changed' | 'unknown'`）以及完整证据快照 `evidence_json`。

**关键调用链与“为什么这么写”：**

1. **为什么拦截 `tools/pre-execute` 而不是调 `before_pr`**：实查上游仓库并不存在 `before_pr` 事件。[quality-gate/src/index.ts](../packages/quality-gate/src/index.ts#L254) 因此在 `ctx.on('tools/pre-execute', ...)` 拦截 Worker 的 `gh pr create`、`git push` 或提请结算动作，直接调用 [evaluatePrePrGate](../packages/quality-gate/src/gate-service.ts#L453)。每次执行完都会轮转（`rotateWindow`）该 Worker 的 K3 副作用观测窗口，避免上一轮的“干净信号”延续到新一轮返工。
2. **三层 Grader 逐层把关**：
   - `deterministic`：跑配置的构建/测试命令、跑 `workbench-graph` 的正式-观测架构比对（`arch:formal_diff`）以及重复代码检查；
   - `invariants`：执行可插拔不变量校验器；
   - `model_judge`：按需派发独立盲审 `ReviewerJudgePort`。
3. **Reviewer 的四层隔离网（防单点绕过）**：
   - **L1 Preset 层**：白名单剔除 `graph_look`/`graph_find`/`note_record`/`graph_lint`/`graph_maintain` 且 `defaultContextSlices = []`；
   - **L2 上下文层**：`workbench-graph` 的 `RoleContextProvider` 先于读取拦截，直接回 `restricted`，`roles-epic` 不给挂载工作区 `.workbench/skills`；
   - **L3 Guard 层**：[quality-gate tools.guard](../packages/quality-gate/src/index.ts#L365) 对 Reviewer 调用禁用工具、参数路径命中 `.workbench`、Shell 命令引用 `.workbench` 或试图通过 `skill` 读取禁区一律硬拒；
   - **L4 输入净化层**：`code-analysis` 对 Reviewer 强制锁定 `strict + excludeKnowledgeDir`，`GateService` 递交 diff 前显式剔除 `.workbench/` 路径。
4. **双轴纯函数收敛放行决定**：[reduceVerification](../packages/quality-gate/src/status-reducer.ts#L118) 分开计算**结论轴**与**覆盖轴**（例如命令全过但某项静态检查没覆盖到，绝不会混成一个笼统的绿色）；最终 [canRelease](../packages/quality-gate/src/status-reducer.ts#L294) 核对工作区锚点未漂移、无确定性失败、未超连败返工上限（默认 3 轮）、且不存在未结 `unknownCallReview` 后，才允许放行 `next()`。

> **延伸阅读**：K3 副作用追踪与双轴归约详情见 [quality-gate 模块手册](modules/quality-gate.md)。

---

## 阶段 5：节点结算、Worktree 安全合入与 Fail-Closed

- **这一步要守住什么**：Worker 和门禁都过关后，代码必须真正确保回到主工作区（或在冲突/异常时原样保住成果分支），绝不允许出现“数据库显示 `done`，实际上改的代码还在孤立 Worktree 里没合并”的丢代码事故。
- **状态变化**：`workbench_epics` 中对应 `runId` 写入 `status: 'passed' | 'retry' | 'failed' | 'escalated' | 'cancelled'`、`endTreeOid` 与合并结论摘要；节点转为 `done` / `blocked` / `failed`；若分支成功合入，受管 `.workbench/local/worktrees/<id>` 与 `wb/<id>` 分支被卸载删除。

**关键调用链与“为什么这么写”：**

1. **三层兜底重建 Worktree 绑定**：门禁得出结论后进入 [EpicDispatcher.handleNodeOutcome](../packages/roles-epic/src/dispatcher.ts#L588)，首先通过 [resolveWorktreeBindingForSettlement](../packages/roles-epic/src/dispatcher.ts#L513) 拿回工作树坐标——先查内存 `worktreeBindingsByRun`；若进程重启内存已空，则依次从已落盘的 `attempts[].{repoRoot, worktreeId, worktreePath}` 以及旧格式 `wb/<id>` 路径标记中确定性还原。
2. **通过（`outcome === 'passed'`）时的两条保护分支**：
   - **工作树目录健在**：调用 [GitWorktreeManager.mergeWorktree](../packages/roles-epic/src/worktree-manager.ts#L233) 先把 Worktree 内可能遗留的未暂存修改自动 checkpoint 到 `wb/<id>` 分支，再切回 `repoRoot` 执行 `git merge --no-ff`。成功才删除 Worktree 与临时分支；**一旦遇到冲突，立即执行 `git merge --abort` 保住主干干净**，保留冲突 Worktree 现场，并把节点结案状态从 `passed` 强制降级改写为 **`escalated`（节点变 `blocked`）**。
   - **工作树目录神秘失踪**：不能因为目录没了就跳过合并直接记 `done`。代码调用 [GitWorktreeManager.isBranchMergedOrAbsent](../packages/roles-epic/src/worktree-manager.ts#L314) 用 `git merge-base --is-ancestor` 核查对应 `wb/<id>` 分支：只要检测到本地还有未合入 `HEAD` 的分支提交，**Fail-Closed 升级为 `escalated`（`blocked`）** 并报错“工作树缺失且分支尚未合入主干”。
3. **落盘与波次推进**：[recordNodeAttemptFinish](../packages/roles-epic/src/epic-service.ts#L980) 更新数据库并对外发布 `node_settled`（若升级还会补发 `node_escalated`）；只有节点真的变为 `done` 且整个 Epic 仍处于 `active` 时，才会自动接续下一轮 `dispatchRunnable` 解锁下游就绪节点。

> **延伸阅读**：Worktree 生命周期管理见 [roles-epic 模块手册](modules/roles-epic.md)。

---

## 阶段 6：UI 适配器投影、SSE 增量推送与状态诚实原则

- **这一步要守住什么**：UI 是给人监督多路 Agent 的控制面，最怕两件事——前端高频轮询拖垮后端，以及后端没接入某些历史字段时硬凑假 `0` 误导操作者。
- **状态变化**：`WorkbenchChangeFeed` 发布递增游标事件通知前端局部刷新；HTTP 投影接口返回只读视图模型（对缺失数据源显式给出 `unavailable` 语义）。

**关键调用链与“为什么这么写”：**

1. **轻量通知 + 按需拉取 + Eval/反思闭环**：[adapter.ts](../packages/workbench-ui/src/adapter.ts) 订阅生命周期事件后调用 [WorkbenchChangeFeed.publish](../packages/workbench-ui/src/sse.ts) 推流（512 条缓冲、最多 4 路并发 SSE）；`epic_completed` 时自动经 [reflection-ops.ts](../packages/workbench-graph/src/reflection-ops.ts) 生成 `kind: 'reflection'` 笔记；统一收归 `@dsh-workbench/quality-gate` 的 [trace-exporter.ts](../packages/quality-gate/src/trace-exporter.ts) 与 [skill-candidates.ts](../packages/quality-gate/src/skill-candidates.ts) 负责双轨 Eval 导出与 `skill_candidate` 审批后经 fd 锚定安全写入 `.workbench/skills/`。
2. **诚实投影示例（`lines/archived` 与 DSH 历史会话接入）**：前端拉取 [routes-executions.ts](../packages/workbench-ui/src/adapter/routes-executions.ts) 时，`case 'lines/archived'` 除投影本仓已归档 Epic 工作线外，还会合并 [archived-sessions.ts](../packages/workbench-ui/src/adapter/archived-sessions.ts) 与 [archived-session-read.ts](../packages/workbench-ui/src/adapter/archived-session-read.ts) 读取的独立 DSH 历史会话头（同时支持 JSONL 同 fd `fstat` 边界安全读取，以及 DSH `0.2.3` `.segments/sessions.sqlite` `sessions`/`cold_segments` 拒绝软链的只读回退）；此时 `withoutArchivedAt` 根据真实读取覆盖情况返回 `{ status: 'exact', value }`、目录扫描达上限时的 `{ status: 'partial', value, reason }`，或在宿主未注入/无归档源时显式返回 `{ status: 'unavailable', reason }`，绝不伪造假 `0`。

> **延伸阅读**：鉴权、CSP 与四区 UI 投影细节见 [workbench-ui 模块手册](modules/workbench-ui.md)；交互设计与诚实计数规则见 [PRODUCT.md](PRODUCT.md) §2 与 [ARCHITECTURE.md](ARCHITECTURE.md) §2.3。

---

## 出错返回与 Fail-Closed 速查表

| 触发异常条件 | 拦截位置 | 返回 / 落地状态 | 核心保护目标 |
| :--- | :--- | :--- | :--- |
| **DAG 存在环依赖或缺失前置** | `EpicDagService.validateDag` | 抛出异常，工具返回 `{ status: 'rejected' }` | 禁止非法拓扑落库执行 |
| **Worktree 隔离模式下建树失败** | [dispatcher.ts](../packages/roles-epic/src/dispatcher.ts#L418-L423) | 跳过该节点，返回 `blocked_by_overlap` + 原因 | 严禁静默退化到共享主工作区写冲突 |
| **Worktree 合入冲突或重启后目录失踪分支未并** | [dispatcher.ts](../packages/roles-epic/src/dispatcher.ts#L618-L635) | `git merge --abort` 并强制升级为 `escalated`（`blocked`） | 保留分支成果现场，严禁丢代码或假 `done` |
| **PR 前检查失败 / 超 3 轮返工 / 未结 `unknownCallReview`** | [quality-gate/src/index.ts](../packages/quality-gate/src/index.ts#L254-L354) | 返回 `{ kind: 'deny' }` 并附截断 `stderr` 或 `auto_rework_cap_reached` | 阻止坏代码或未知副作用推流建 PR |
| **Reviewer 试图读取 `.workbench/`** | `tools.guard` + `RoleContextProvider` + `code-analysis` | Guard 拒绝执行 / 切片返回 `restricted` | 消除确认偏见，保证盲审独立性 |
| **`askReadOnly` 无法绑定只读工具限制** | [askReadOnly](../packages/roles-epic/src/interaction.ts#L136) | 立即关闭并删除派生会话，返回 `unrestricted` | Fail-Closed，绝不泄露可写分叉会话 |
