# `@dsh-workbench/workbench-graph` 模块设计导读

> **包路径**：[packages/workbench-graph/src/](../../packages/workbench-graph/src/)
>
> **基线状态**：`main`（`6fbedd1`），本包 129 项单测通过。
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么能力 → 核心流程怎么跑、为什么逼出了这些不变量”的顺序展开。通篇尽量用平实的话把因果讲透，可以直接当模块入门导读看。

---

## 1. 这个模块要做什么，以及为什么这样设计

把多 Agent 用到真实工程仓库里，单靠“对话历史”和“静态文件”很快就会撞墙：

1. **要维护一份“活的架构地图 + 锚定笔记”**：不仅记录系统有哪些模块、各自负责什么边界、对外暴露什么接口、允许依赖谁，还要把设计决策、踩坑经验和跨模块调用链路直接挂到具体模块、接口或文件上。
2. **要把“口头声明的架构”和“代码里真实的 `import`”对上号**：自动找出还没归属模块的新目录、声明外偷偷引入的跨模块依赖，以及不应该出现的循环依赖。
3. **要在代码改完后知道“哪些旧知识可能过期了”**：用确定性算法算出脏清单，方便 Scribe 或人在合适时机复核，不用每次全仓让大模型重新读一遍。
4. **要按角色控制“谁能看到多少、谁必须被屏蔽”**：让 Secretary / Advisor / Scribe 拿到紧凑够用的上下文，Reviewer 则从空默认切片启动，先独立验证代码，再主动读取正式契约和人类决策。这样既保留了初审的独立性，也能查出与当前实现不符的知识。

为了做成这 4 件事，`workbench-graph` 用 `.workbench/` 明文保存知识真源，用 SQLite 加速检索并保存跨包状态。[knowledge-storage.ts](../../packages/workbench-graph/src/knowledge-storage.ts) 根据 `knowledgeMode: auto | repo | shadow | off` 选择存储位置：`auto` 自动选择，`repo` 使用仓内 `.workbench/`，`shadow` 使用仓外 `$DSH_HOME/workbench-shadows/<repoHash>/.workbench`，`off` 关闭知识存储。Shadow 模式沿用同一套明文布局，知识文件与本地索引都留在仓外，Git 工作树保持干净。

`graph_maintain` 的 `storage_status` 用于查看当前存储状态。将知识纳入版本管理时，使用 `promote_to_repo`，对应 `migrateKnowledge` / `migrateKnowledgeStorage` 的 `shadow_to_repo` 方向。将知识迁至仓外时，使用 `move_to_shadow`，对应 `repo_to_shadow` 方向。

- **为什么需要随源码协作时选择 `repo` 模式？**
  - **支持分布式协作与未来三方合并**：多人、多机、多分支并行补充模块说明和笔记时，规范化的按键排序 JSON 与“一笔记一文件”的文本布局，让 Git 原生三方合并成为可能；相比之下，二进制 SQLite 文件天然无法做代码级合并。
  - **支撑当前多分支与 Worktree 并发版本管理**：Base 工作区保留随源码进入 Git 的正式 `.workbench/` 明文；多个并发 Worktree 的临时覆盖状态与共享契约按各自 `lineRef` 隔离写入 SQLite 虚拟行（`kind = 'overlay' | 'shared_contract'`，不向磁盘写临时 `.workbench/` 污染主工作区）。
  - **方便 Eval 轨迹与 PR 审阅的呈现与管理**：知识变更和源码变更在同一个 Commit、PR 或 Eval 评测轨迹里并排展示，人或评测器能清楚回溯“Agent 当时依据了什么约束、顺手更新了哪条笔记、为什么做这个改动”，也能直接复用 Git 历史做 diff、归档与回滚。
- **有了明文真源，为什么还要 SQLite？**
  - 逐文件解码会拖慢高频查询。[derived-index.ts](../../packages/workbench-graph/src/derived-index.ts) 在当前知识根下维护 `.workbench/local/index.sqlite`，这份派生索引可随时删除，再从明文重建。
  - 宿主 `orchestrator.sqlite` 仍严格保留 6 张逻辑表。快照、Epic、门禁、Overlay 与共享契约另有持久化状态，仅凭 `.workbench/` 明文无法恢复共享库。

---

## 2. 内部维护了什么数据结构

`workbench-graph` 内部管理的数据分成三层：**磁盘上的明文真源**、**SQLite 存储**（6 张共享表与独立的本地派生索引）、**进程内存里的运行时状态**。

### 2.1 磁盘真源层（`.workbench/`，仓内与 Shadow 共用布局）

1. **总览清单 `.workbench/architecture.json`**（定义于 [codec.ts](../../packages/workbench-graph/src/codec.ts#L38) 的 `ArchitectureFileV1`）：
   ```ts
   {
     modules: string[]; // 已收录模块 id 列表
     crossWorkspace: {
       dependsOn: { from: string; to: string; reason: string }[];
       contains: { parent: string; child: string }[]; // 显式父子模块层级
     };
     baseline?: {
       description: string;
       constraints: { name: string; scope: string }[];
     };
   }
   ```
2. **模块描述 `.workbench/modules/<moduleId>.json`**（`ModuleFileV1`）：
   ```ts
   {
     id: string;
     name: string;
     responsibility: string;          // 模块职责一句话
     paths: string[];                 // 声明归属的目录前缀，例如 ['packages/workbench-graph']
     interfaces: { id: string; description: string; paths: string[] }[];
     contains?: string[];             // 2 层深化后的子模块 id
     dependsOn: { to: string; reason: string }[]; // 声明允许依赖的模块及原因
   }
   ```
3. **锚定笔记 `.workbench/notes/<bucket>/<noteId>.md`**（`NoteFileV1`）：
   文件首行固定为 `--- knowledge-note@1`，紧接一段规范化 JSON 头部，空行后是 Markdown 正文：
   - **定位锚点（`NodeAnchorV1 | EdgeAnchorV1`）**：主锚点 `anchor` 与 `extraAnchors[]` 均支持节点锚点（`module:<id>`、`interface:<mod>/<iface>`、`file:<path>`）以及边锚点 `EdgeAnchorV1`（`edge:formal:<enc(from)>-><enc(to)>#<enc(key)>`、`edge:import:<enc(from)>-><enc(to)>`、`edge:dynamic:<enc(from)>-><enc(to)>#<enc(key)>`，拒绝嵌套 edge）；索引投影通过 `meta_json.anchors[]` 去重汇总 `anchor + extraAnchors`（**绝不混入 `flow.steps` 中间节点**）。
   - **知识分类 `kind`**：`convention`、`pitfall`、`tradeoff`、`open_question`、`preference`、`decision`、`understanding`、`link`、`flow`、`reflection` 共 **10 类**（`reflection` 用于 `epic_completed` 收口反思笔记，写入 `.workbench/notes/reflections/`）。
   - **按需视图与结构化流程扩展（均可选，省略时保持旧版字节级兼容）**：`docOrder`（模块 Doc 置顶排序非负整数）、`basisPolicy`（`'content'` 默认任意字节改动标 `basis_changed`，仅显式 `'export-contract'` 允许导出签名一致时豁免纯实现修改）、`verifiedBy`（核验角色署名，仅 `scribe`/`human` 触发安全 `supersedes` 折叠）、`steps`（仅 `kind === 'flow'` 允许的非空首尾相连 `EdgeAnchorV1` 步骤链，供 `Trace` 视图全量逐步独立核验）。
   - **核心摘要与溯源依据**：`topic`、`conclusion`、`basisFiles[]`（所依据的源码或旧文档相对路径；`edge(dynamic)` 主锚点强制非空）、`basisHashes`（写入或核验时落盘的 `gitBlobId` SHA-1 指纹）以及可选的 `basisSymbolDigests`（按路径保存公开导出符号声明指纹，超 12 个导出或含特殊导出名时压缩为 `surf1:` 聚合摘要；旧笔记可能不含这两类基线）。
   - **可信度、待核验状态与替代链**：`trustState`（`'observed'` / `'verified'`）、`updatedBy`、`verifiedBy`、`updatedAt`、`supersedes`（新决策替代旧决策时指向旧 `noteId`）；索引投影另维护可并存的 `verifyReasons[]` 与优先展示的最高优先级 `verifyReason`（以及仅 `export-contract` 触发的 `implOnlyChangedPaths[]`）。

### 2.2 SQLite 索引层（严格 6 张逻辑表：5 张普通表 + 1 张 FTS5 虚表，不含内部影子表，Schema v3）

由 [schema.ts](../../packages/workbench-graph/src/schema.ts) 统一建表并做 `v1 -> v2 -> v3` 幂等迁移（行编解码标记 `CURRENT_CODEC_REV = 6`，升版时对账自动重编码索引补齐 `meta_json.anchors[]`）：优先复用宿主 `orchestrator.store`，回退 `:memory:` 或独立文件库（独立文件启用 WAL、`5,000 ms` busy timeout、外层 `BEGIN IMMEDIATE` 与嵌套 `SAVEPOINT`）；存在兼容 `kv` 表时单独把库版本记在 `kv['workbench-schema'] = '3'`（检测更高版本拒绝降级），不覆盖宿主 `kv['schema']`。

**本模块直接读写的核心 3 张逻辑表（含关联 FTS5）：**

1. **`workbench_knowledge_files`**：知识文件与 Worktree 虚拟投影主表。以 `(repo_key, line_ref, path)` 为唯一键，`doc_id` 主键、`blob_sha` 记录内容哈希、`write_rev` 做乐观锁并发控制、`verify_state`（`NULL | 'needs_verification'`）和 `verify_reason` 记录待核验最高优先原因，结构化信息（含 `anchors[]`、`docOrder`、`basisPolicy`、`steps`）缓存进 `meta_json`；并发工作树还复用此表写入 `kind = 'overlay' | 'shared_contract'` 虚拟行。
2. **`workbench_notes_fts`**：基于 `SQLite FTS5`（`tokenize = 'trigram'`）的全文检索虚表，索引 `anchor`、`topic`、`conclusion`、`body`。插入时**显式令 `workbench_notes_fts.rowid = workbench_knowledge_files.doc_id`**，这样检索命中后能精确按 `(repo_key, line_ref)` 关联回主表，不会搜出别的分支或工作树的笔记。
3. **`workbench_arch_snapshots`**：保存 `kind = 'formal_diff'` 架构对比快照与双锚点摘要（`summary_json` + `payload_json`）、`kind = 'file_graph'`（`id = 'fg_' + repoKey`）折叠聚合观测文件依赖图快照，以及 `kind = 'file_graph_seq'`（`id = 'fg_seq_' + repoKey`）单调序号凭据（`compareArchitecture`、`runLintKnowledge`、`bootstrapArchitecture`、`deepenArchitecture`、`updateWorktreeOverlay` 与 `warmObservedFileGraph` 在严格捕获窗口校验 `captureSeq` + `dirtyDigest` + `sourceStatDigest` + `knownSourcePaths` 后写入 `formatVersion: 2` / `nodesDigest` / `payloadDigest`；`Tree` / `Trace` 仅只读复用并校验 `headOid`、`dirtyDigest` 与 `payloadDigest` 结构完整性，冷/过期安全降级，绝不触发 `captureFileGraph`）。

**同库托管给兄弟包共用的另外 3 张逻辑表：**

4. **`workbench_epics`**：由 `@dsh-workbench/roles-epic` 读写，存放任务图拓扑、运行尝试和模块契约（`dag_json`、`contracts_json`）。
5. **`workbench_gate_runs`**：由 `@dsh-workbench/quality-gate` 读写，存放 Pre-PR 门禁流水与 K3 副作用复核权威状态。
6. **`workbench_code_files`**：通过本模块提供的 `SqlCodeIndexStore` 端口，交由 `@dsh-workbench/code-analysis` 读写单文件符号与导入的 L2 缓存。

### 2.3 进程内运行时状态（内存态，重启自动重建）

- **`ReconcileScheduler.scopes`**：以 `${repoKey}\0${lineRef}` 为键，维护请求代数 `requestedGen`、已同步代数 `appliedGen`、基线纪元 `baselineEpoch`、读修复观测去重集合 `observedRepairKeys`、在途扫描 `inFlight`、串行探针 `probeInFlight`/`probePending` 及上次完整验证后的探针基线 `baseline`。
- **`processNoteLocks`**：以 `${realRoot}\0${noteId}` 为键的模块级全局互斥排队队列，确保同一进程内多个服务实例对同一条笔记的写入/核验/归档顺序执行。
- **`verifiedCatalogCache` & `knowledgeAnchorsByScope`**：进程内缓存最多 `32` 个仓库经 `PathBoundary` 校验的目录快照（写架构/模块或对账后立即失效），以及按作用域保存的最近知识捕捉窗口锚点。
- **`knowledgeSources`**：外部知识源插件注册表（`KnowledgeMemorySource`），内置 FTS5 (`createFtsKnowledgeMemorySource`) 与多源 `RRF(k=60)` (`createHybridRrfMemorySource`) 融合，严格执行双显式 Reviewer 白名单与分页 Fail-Closed 保护。

---

## 3. 对外暴露了什么，支撑了哪些角色与模块

### 3.1 面向 Agent 会话暴露的工具与宿主契约

插件激活时（[index.ts](../../packages/workbench-graph/src/index.ts#L184-L270)）优先从可信 `preset`（无有效 preset 再按 `id` 前缀）判定角色，并为已有 Agent 与后续 `agent/created` 绑定角色工具与上下文（均把 `workspaceRoot`、`lineRef`、`actorRole` 等敏感参数收进闭包，不暴露给模型传参）：

- **`Worker` / `Advisor`（3 工具）**：`graph_look`、`graph_find`、`note_record`（`Master` / `unknown` 当前亦挂此 3 工具）。
  - `graph_look`：支持 `view = 'doc' | 'tree' | 'trace'`、`direction = 'downstream' | 'upstream'` 与 `cursor` 分页；按目标下钻看架构总览、`module:<id>` 3 层 Doc（`docOrder` 置顶 + 4 语义章节 + `extraAnchors` 相关说明 + 子资源下钻 + `<= 12 KiB` 块分页）、`module:<id>`/`file:<path>` 零冷扫描 `Tree`（formal/import 聚合、`downstream` 折叠 `typeOnly` / `upstream` 保留 `[typeOnly]`、`↺` 环 vs `[已见]` 钻石、非根 Hub `>= 32` 止步、`⚡` 动态桥接）、`trace:<flowId>` / `note:<flowId>(view='trace')` 逐步独立 `Trace`，或 `file:<path>` / `note:<id>`（均控制输出在 `16 KiB` 预算内；`depth=1` 0 次 `codeAnalysis` 调用，`depth=2` 将 `observed.symbols` 直接渲染进 `summary`）。
  - `graph_find`：支持 `format = 'json' | 'md'`（`md` 输出 `<= 8 KiB` 卡片边界对齐 Markdown，带 `supersededCount` 与 `staleMatchCount`）；按粗粒度相关性优先、同梯队 `verified > observed > pending > stale` 排序，并在截断前执行安全 `supersedes` 同域折叠（默认 20 条、上限 50 条）。
  - `note_record`：原子创建或修订一条结构化笔记，支持 `doc_order`、`basis_policy`、`steps`、`supersedes` 与 `expected_write_rev` 乐观锁；仅 `basis_paths` / `extra_anchors` 在工具层严格区分“省略沿用原值 vs `[]` 清空”，省略 `kind` 时保留既有笔记原 `kind`（普通新笔记默认 `'understanding'`，Secretary 新建对齐笔记默认 `'decision'`。含 `steps` 的 `'flow'` 禁止改为其他类型）。所有非 `scribe`/`human` 的角色（含 Worker / Advisor / Reviewer / 未绑定 `'unknown'`）均禁止写入 `trust_state='verified'` 或声明 `supersedes`，修订 `verified` 笔记自动重置为 `observed` 并剥离 `verifiedBy` 与库内 `verifiedBlobSha`，且 `supersedes` 拒绝自引用、磁盘缺失/损坏目标与成环。
- **`Secretary`（3 个图工具，预设共 9 个工具）。** `graph_look` 和 `graph_find` 用来核实已有约束，`note_record` 保存这次与用户对齐的结果。允许 `decision`、`preference`、`open_question`、`tradeoff`、`convention`，新建省略类型时取 `decision`，以 `trust_state: 'observed'` 写入。禁止写 `flow`、`link`、`reflection`，禁止设 `verified` 或声明 `supersedes`。Secretary 无 `graph_maintain` 或源码写权限，不能改正式架构图。
- **`Scribe`（全部 5 工具）**：在基础 3 工具外额外挂载园丁维护专属 2 工具：
  - `graph_lint`：跑一遍确定性 P0/P1/P2 知识库体检，输出待修剪清单（工具暴露body/note数/模块字节三项阈值覆盖）；
  - `graph_maintain`：执行结构化维护操作——全量替换架构/模块文件（`upsert_architecture` / `upsert_module`）、核验并清脏笔记（`verify_note`，支持 `expected_write_rev` 与四态返回）、**从索引删行并 `unlink` 磁盘明文的旧笔记删除（`archive_note`，不搬去归档副本，支持 `expected_write_rev`）**，以及自动深化模块到 2 层（`deepen_architecture`）。
- **`Reviewer`（2 个只读图工具，预设共 9 个工具）。** `defaultContextSlices: []` 避免第一阶段被动收到旧摘要。第二阶段用 `graph_find` 找到人类决策，用 `graph_look` 核对正式契约与依据，指出需由 Scribe 重验的条目。`hideKnowledgeDir: false` 开放正式知识读取，`note_record` 与 `graph_maintain` 均不挂载。
- **宿主陈旧摘要上下文**：除基础工具外，插件另在非 `Master`、非 `Reviewer` 会话的 `systemPrompt.context(order: 90)` 注入最多 **8 条**待核验路径摘要（超出附余数，干净时为空串）。

### 3.2 面向其他 4 个模块暴露的服务与联动闭环

`workbench-graph` 注册 `ctx.workbenchGraph`（[WorkbenchGraphService](../../packages/workbench-graph/src/service.ts#L138)），并向宿主提供 `workbenchCodeIndexStore`（[index.ts](../../packages/workbench-graph/src/index.ts#L202)）：

```mermaid
flowchart LR
  CA["@dsh-workbench/code-analysis\n静态文件/符号图 + TreeProbe"]
  WG["@dsh-workbench/workbench-graph\n.workbench/ 真源 + 6 表库 + 投影控制面"]
  RE["@dsh-workbench/roles-epic\n任务图 + 12 KiB 角色上下文 + Worktree 调度"]
  QG["@dsh-workbench/quality-gate\nPre-PR 门禁 + Reviewer 隔离"]
  UI["@dsh-workbench/workbench-ui\n架构画布 + 人审清脏 + Eval 轨迹"]

  CA -->|"ProjectFileGraphV1 / PathBoundary / 签名指纹"| WG
  WG -->|"SqlCodeIndexStore (L2 缓存表)"| CA
  WG -->|"getSqlStore() + ContextProvider + Overlay/Scribe"| RE
  WG -->|"共享门禁流水与正式架构差异证据"| QG
  WG -->|"语义链 / verifyNote(human) / traceDiff"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/code-analysis`** | 1. 注入 `SqlCodeIndexStore`（[index.ts](../../packages/workbench-graph/src/index.ts#L202)）<br>2. 消费 `ProjectFileGraphV1`、`PathBoundary`、`computeSymbolSignatureMapFromBytes` / `computeSymbolSignatureMap`、`gitBlobId` | 为静态分析提供第 6 张表做 L2 缓存；同时用真实导入边、符号列表与声明签名支撑建图、`Formal vs Observed` 对比、`basisFiles` 漂移评估以及语义 `link`/`flow` 核验。 |
| **`@dsh-workbench/roles-epic`** | 1. 共享 `getSqlStore()`（[roles-epic/src/index.ts](../../packages/roles-epic/src/index.ts#L350-L352)）<br>2. 消费 `createRoleContextProvider`（[roles-epic/src/index.ts](../../packages/roles-epic/src/index.ts#L586-L596)；图包入口 [service.ts](../../packages/workbench-graph/src/service.ts#L245)）<br>3. 调度 `projectWorktreeOverlay` / `detectOverlayCollisions` / `buildScribeInvalidationBatch` / `recordEpicReflection` | 两包共用同一 SQLite；Secretary/Advisor/Scribe 由 `roles-epic` 在 `12 KiB` 尾部总预算内拉取 `architecture` / `stale` / `domain` / `project` / `shared_contracts`（单切片上限 `64 KiB`）；阶段/Pre-PR 自动汇总 `<= 16 KiB` 批清单并在 `epic_completed` 写入反思。 |
| **`@dsh-workbench/quality-gate`** | 1. 门禁启用 `arch:formal_diff` 时调用 `compareArchitecture(..., { freshnessMode: 'strict', persistSnapshot: false })`（[gate-service.ts](../../packages/quality-gate/src/gate-service.ts#L535)）<br>2. 共享库与延迟注入（[quality-gate/src/index.ts](../../packages/quality-gate/src/index.ts#L207)） | 启用 `runFormalDiff` 时报告未声明依赖、依赖环和目录冲突。`formalDiffMode` 默认 `'advisory'`，门禁将发现写入 `advisoryEvidence` 并生成 `[ADVISORY]` 摘要，供 Reviewer 判断契约是否被违反。显式 `'blocking'` 时该项失败直接阻断。 |
| **`@dsh-workbench/workbench-ui`** | 1. 架构、深化与语义链路由（[routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts#L174-L217) / [#L295-L312](../../packages/workbench-ui/src/adapter/routes-architecture.ts#L295-L312)）<br>2. 决策批准卡分派（[routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts#L481-L486)）<br>3. Eval 轨迹导出调用 `compareArchitecture`（[trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts#L459-L466)） | UI 直接展示架构和 `flow`/`link`、触发建图深化；人审批 `note_review` 选 `verify_note` 时调 `verifyNote(..., { actorRole: 'human', updatedBy: 'human' })` 清脏；Eval 导出器把前后架构 diff 打包进评测报告（DSH `0.2.3` 会话归档回退、跨站 403 与 D10 布局能力属 UI 包，见 UI 导读）。 |

---

## 4. 核心行为是怎么跑起来的（以及为什么会沉淀出这些不变量）

### 4.0 一次标准的主线流程（以本模块视角看增删查改与合流）

先看一张全链路时序图——多 Agent 日常干活时，本模块如何伴随读写事件把“查、写、标脏、门禁、合入、整理、沉淀”串成闭环：

```mermaid
sequenceDiagram
  participant Role as "Worker / Secretary / Advisor / Scribe"
  participant Hooks as "Cordis Hooks (tools/result + idle + timer)"
  participant WG as "workbench-graph (盘/SQLite/Scheduler)"
  participant QG as "quality-gate (Pre-PR)"
  participant RE as "roles-epic (merge)"
  participant Scribe as "Scribe / Human"

  Role->>WG: "1. 角色消费 12 KiB 切片 (Sec/Adv/Scribe) + 最多 8 条 stale (非 Master/Reviewer) + graph_look/find"
  Role->>WG: "2. 改代码后顺手 note_record (Worker 省略 trust_state 则 observed)"
  Note right of WG: "原子落盘 .workbench/notes/ + write_rev CAS + FTS5"
  Role->>Hooks: "3. 非 Reviewer 写工具 / bash / pwsh / idle / 定时器触发"
  Hooks->>WG: "命中则 markDirty(lineRef) / 否则按需 probeGitStatusV2+check-ignore"
  WG->>WG: "ReconcileScheduler 合并 runReconcile (流式算签名, 区分 implOnly vs basis_changed)"
  Role->>QG: "4. 尝试 gh pr create / git push (若配置 arch:formal_diff)"
  QG->>WG: "compareArchitecture(strict, persistSnapshot: false)"
  RE->>WG: "5. Worktree 合回当前分支 -> reconcile(root, { trigger: 'line_merged', lineRef })"
  Scribe->>WG: "6. 阶段收口 graph_lint + verify_note / archive_note / deepen"
  Note right of WG: "verified 明文随源码进 Git，trace-exporter 导架构 diff"
```

对应到源码里的 6 个环节：

1. **起步查图与搜知识（读）**：Secretary / Advisor / Scribe 会话启动时，由 `roles-epic` 通过 `RoleContextProvider` 把各自订阅切片挂进尾部 `12 KiB` 总预算上下文；Worker 及非 Master/Reviewer 会话另通过本插件 `systemPrompt.context` 收到最多 8 条陈旧摘要，随后按需调用 `graph_look`、`graph_find`。
2. **施工中顺手写笔记（增 / 改）**：Worker 改完代码后调用 `note_record` 补充说明，省略 `trust_state` 时默认落为 `observed`，系统采集 `basisHashes`（与可选 `basisSymbolDigests`）原子写入 `.workbench/notes/` 并带 CAS 更新 SQLite 与 FTS5。
3. **写钩子与空闲事件自动标脏（依据感知 + 无感维护语义缓存）**：宿主 `tools/result` **最先放行 Reviewer（零读库）**后，按从会话/工作区解析的 `lineRef` 分三支处理写工具——命中 `.workbench/`（排除 `.workbench/local`）、已注册 `basisFiles`（含工作区内符号链接/祖先别名）或其目录前缀时**直接 `markDirty` 并异步 `scheduleReconcile`**；`bash`/`pwsh`、工具失败、`patch`/`apply_patch`、提不出路径或冷库未知范围先跑 **`probeFirst: true` 探针**；明确无关路径**零动作退出**。非 Master/Reviewer 的 `idle` 事件与可选周期定时器仅对已跟踪作用域跑只读探针。`ReconcileScheduler` 为每个 `(repoKey, lineRef)` 串行化 `probeInFlight`/`probePending`，在 Git 下用 `probeGitIgnoredPaths` 补齐 `.gitignore` 依据并在触发对账后用 `ReconciledProbeObservation` 校验防止 `A→B→A` 假基线，在非 Git 下同步比对 `.workbench/` 与依据指纹；最终合并执行 `runReconcile`（连续带新请求的失败补跑上限 `3`），区分仅实现修改（`implOnlyChangedPaths`）与需核验漂移。
4. **Pre-PR 门禁与分支合入（检查 + 合并）**：仅当 `quality-gate` 配置启用 `arch:formal_diff` 时，在建 PR/推送前调用 `compareArchitecture`（`strict`，不落盘快照）；Worktree 合回主检出分支后，调度器可显式传 `{ trigger: 'line_merged', lineRef }` 先清对应 Worktree Overlay 再对齐图谱（磁盘对账始终排除 `overlay` 与 `shared_contract` 虚拟行）。
5. **阶段收口批量整理（核验 / 删除 / 深化）**：Scribe 结合 `graph_lint` 与 `buildScribeInvalidationBatch`，用 `graph_maintain` 执行 `verify_note`（刷新依据指纹转 `verified`）、`archive_note`（从索引和磁盘移除旧笔记）、`upsert_module` / `deepen_architecture`；人也可在 UI `Decide` 面板点批准调用 `verifyNote(..., { updatedBy: 'human' })` 清脏。
6. **沉淀进 Git 与 Eval 轨迹（留档）**：`.workbench/` 明文随代码进 Git 协作与三方合并；评测复盘时，`workbench-ui` 的 `trace-exporter.ts` 调用 `compareArchitecture` 把架构前后 diff 写入 `EpicEvalBundle`。

### 4.1 建图、架构比对与跨模块语义链：`bootstrapArchitecture` / `deepenArchitecture` / `compareArchitecture`

接手一个还没有 `.workbench/` 的仓库时，用户不需要手写模块文件：

1. [runBootstrapArchitecture](../../packages/workbench-graph/src/architecture-bootstrap.ts#L118) 从 `code-analysis` 拉取真实文件与导入图，按源码顶级目录分桶（默认上限 20 个模块，溢出归入 `misc`），写出初始 `architecture.json` 与 `modules/*.json`。如果子目录切分后存在互依环，算法按依赖拓扑将其折叠回父模块以输出无环图（[codec.ts](../../packages/workbench-graph/src/codec.ts#L870-L889) 负责正式依赖环检测与冲突报告）。
2. 需要更细的模块边界时，[runDeepenArchitecture](../../packages/workbench-graph/src/architecture-bootstrap.ts#L291) 识别入口模式抽取 `interfaces[]`，并把大模块拆出 `${parent}--${child}` 第 2 层子模块（跳过会引环的边；默认保留手工改动模块，传 `force: true` 时可重整）。
3. 每当调用对比时，[compareFormalObservedGraphs](../../packages/workbench-graph/src/formal-diff.ts#L88) 先用 [pathOwnershipOf](../../packages/workbench-graph/src/formal-diff.ts#L51) 按**最长合法目录前缀**确定文件归属，再比对声明依赖与实际 `import`，报出 6 类偏差（`ungrouped`、`ambiguous`、`unresolved`、`import_undeclared`、`cycle`、`dependency_missing`）。
4. **跨模块语义链核验**：[semantic-links-ops.ts](../../packages/workbench-graph/src/semantic-links-ops.ts) 解析 `kind: 'link'` / `'flow'` 笔记里的 `extraAnchors` 与步骤定义，并通过 `listSemanticLinks` / `listSemanticFlows` / `checkSemanticLinks` 结合 `code-analysis` 核验跳点真实性（返回 `verified | suspect | broken`，其中 flow `currentEligible` 还要求依据无异常且全步有效无断点）。

> **这一步沉淀出的不变量**
> - **判环只看运行时 `import`，忽略 `import type`**：TypeScript 经常为了类型标注互相 `import type`，不产生运行时耦合，算进判环会制造大量假告警。
> - **静态分析没扫全时降级标注 `certainty: 'unknown'`**：解析有缺失时，本包不会拿残缺证据断言“某条声明的依赖没用到”。

### 4.2 写入、修订与核验笔记：`runRecordNote` / `runVerifyNote`

当 Worker 在节点内顺手解释改动、或 Scribe 在收口时修订一条决策笔记，[runRecordNote](../../packages/workbench-graph/src/note-ops.ts#L326) 按以下顺序处理并发与数据一致：

1. **校验与排队**：检查锚点格式和路径安全性（拒绝对 `.git`、`.workbench/local`、`.env` 的访问），再用 `withNoteLock` 结合进程内互斥队列与宿主每 UID 隔离临时锁目录 `<tmpdir>/dsh-workbench-locks-<uid>/<repoKey>/<sha>.lock`（目录 fd 逐段 `O_DIRECTORY|O_NOFOLLOW` + UID 校验，Linux 下绑定 `/usr/bin/flock` 排他锁且父进程保留 `lockFh` 直至子进程退出后释放、活租约 `lease.isValid()` 检测，非 Linux 回退 `O_CREAT|O_EXCL|O_NOFOLLOW|O_NONBLOCK` + 死进程 PID 回收）串行化写操作；涉及 `supersedes` 时按全局 `scope:__supersedes_root__` -> `note:<noteId>` 规范序加锁并逐跳查盘校验无环，同时用 [resolveUniqueNoteLocation](../../packages/workbench-graph/src/knowledge-store-ops.ts#L119) 查盘核库，发现同名多副本立即拒绝。
2. **双保险防覆盖**：若传了 `expectedWriteRev`，先核对 SQLite `write_rev`，再读磁盘原文件算 `gitBlobId`；哪怕 `write_rev` 没变，只要磁盘文件内容已经被外部编辑器改过，立刻返回 `status: 'conflict'`，逼调用方先对账看清楚再写。
3. **保留既有字段并采样依据指纹**：无论是 `runRecordNote` 服务层还是 `note_record` 工具层，修订已有 `noteId` 时省略 `kind`、`basisPaths`、`extraAnchors`、`supersedes` 均**沿用原值**（其中 `basisPaths` / `extraAnchors` 显式传 `[]` 清空，普通新笔记默认 `kind: 'understanding'`，Secretary 新建对齐笔记默认 `kind: 'decision'`。含 `steps` 的 `'flow'` 禁止改为其他类型）。随后采集 SHA-1 与可选公开声明指纹写入笔记头。所有非 `scribe`/`human` 的角色（含 `'unknown'` 缺省角色 / Worker / Advisor / Reviewer）均禁止写入 `verified` 或声明/清除 `supersedes`，且修订既有 `verified` 笔记省略 `trustState` 时仅在实质内容零改动（如仅改 `docOrder`）且服务端基线一致（非 `needs_verification` 且 `meta_json.verifiedBlobSha === row.blob_sha === prevDiskSha`）时可保留 `verified` 与原 `verifiedBy`，一旦实质内容变化立即降为 `'observed'` 并剥离 `verifiedBy` / `verifiedBlobSha`。
4. **先原子落盘，再带 CAS 更新索引**：落盘前及 `store.atomic()` 事务内双检活租约 `lease.isValid()` 与 `doc_id`/`write_rev` CAS，通过后写入 `workbench_knowledge_files`（`write_rev + 1`、服务端写入 `verifiedBlobSha`）并同步刷新 `workbench_notes_fts`；若发生 SQLite 异常或 CAS 冲突，仅在活租约 `lease.isValid()` 有效、磁盘仍为未提交 SHA 且库内行未偏离写前 `prevDbBlobSha` 时回滚磁盘，租约失效或并发已覆写时只调用 `markDirtyForObservation`。

配套的核验入口 [runVerifyNote](../../packages/workbench-graph/src/note-ops.ts#L766) 严格校验显式 `actorRole` 属于 `'scribe' | 'human'`（缺省视作 `'unknown'` 拒绝，绝不从 `updatedBy` 反推权限），刷新 `basisHashes` / `basisSymbolDigests`、写入 `verifiedBy = actorRole` 与服务端 `verifiedBlobSha` 并清除脏标；[runArchiveNote](../../packages/workbench-graph/src/note-ops.ts#L1004) 按 `scope:__supersedes_root__` -> `note:<id>` 规范序加锁、守卫活 `lease.isValid()` 并拒绝归档仍被任意磁盘/索引 `supersedes` 引用的笔记。

> **这一步沉淀出的不变量**
> - **非 `scribe`/`human` 权限封洞与可信核验署名**：`tools.ts` 与 `runRecordNote` 联合强制非受信任角色不可写入 `verified`、不可声明 `supersedes`、修订既有 `verified` 笔记立即降为 `observed` 并清除 `verifiedBy`；同时通过磁盘回读防未索引环路，仅允许携带受信任 `verifiedBy`（`scribe`/`human`）、同作用域、无环、单一且处于 `verified` 态的后继执行视图折叠（检索与详情均结合全仓 `supersedes` 投影判定）。
> - **依据文件丢失或不可读时拒绝清脏**：`runVerifyNote` 会重新读取所有 `basisFiles`；哪怕少了一个文件，也宁可留着过期标记绝不假装核验通过。

### 4.3 对账、检索与确定性体检：`ReconcileScheduler` / `runFind` / `lintKnowledge`

1. **怎么既不漏掉变化、又不在每次查询时慢吞吞全仓扫盘？**
   [ReconcileScheduler](../../packages/workbench-graph/src/reconcile-scheduler.ts#L179) 对每个 `(repoKey, lineRef)` 维护请求代数 `requestedGen`、完成代数 `appliedGen`、基线纪元 `baselineEpoch`、观测去重集合 `observedRepairKeys` 与串行探针状态 `probeInFlight`/`probePending`。已知命中写钩子直接递增 `requestedGen`，`bash`/`pwsh`/失败写/未知写/空闲/定时（周期轮询默认关闭）触发只读探针按需对账；跑对账时合并等同一个在途 Promise，若期间 `requestedGen` 再涨则自动补跑，停机 `close()` 同时等待 `inFlight`、`probeInFlight` 与 `git check-ignore` 子进程落定。
   - **`ensureFresh` 三模式与 `ReconcileScheduler.ensureFresh('hybrid')` 语义**：`cache_first` 立即返回；`strict` 先等在途扫描后再起一轮新扫描；当无待办代数且无在途任务时，`ReconcileScheduler.ensureFresh('hybrid')` **严格 0 次 Git / 磁盘扫描 / 依据哈希 I/O**。而事件与查询层各司其职：写钩子匹配（`isRelevantWriteTarget`）执行 `realpath` 与 SQLite 元数据查询，事件探针运行 Git/目录/依据指纹检查，`graph_look("note:<id>")` 读取笔记明文与校验 `basisFiles`，`module:`/`file:` 查询加载架构目录，且 **`depth=1` 下所有视图（`architecture`/`module:`/`file:`/`note:`/`doc`/`tree`/`trace`）保持 0 次 `codeAnalysis` 调用**；`lintKnowledge` 则直接执行 `reconcile({ trigger: 'manual' })` 实盘核对。
   - **`file_graph` 快照窗口并发与有界保护**：`Tree` 与 `Trace` 严禁触发 `captureFileGraph`，仅读取持久化 `kind = 'file_graph'` 快照（含精确 `completeFromPaths`）；所有写快照入口在构图前后采集 `beforeWindow`/`afterWindow`（脏文件超 `128` 个或超 `4 MiB`、非 Git、截断或读取报错统一返回 `'unknown'` 拒绝落库），事务内按 `captureStartedAtMs` 阻止慢速过期写入覆盖新快照，读取时先校验 `summary_json` 与 `dirtyDigest` 再严格解析 `payload_json`。
2. **对账与只读下钻如何统一评估 `basisFiles` 并在读时安全自愈？**
   [runReconcile](../../packages/workbench-graph/src/reconcile-ops.ts#L121) 与 `graph_look(note)` 共用 [evaluateNoteBasisFreshness](../../packages/workbench-graph/src/note-helpers.ts#L611)（参见 [reconcile-ops.ts](../../packages/workbench-graph/src/reconcile-ops.ts#L499)、[query-ops.ts](../../packages/workbench-graph/src/query-ops.ts#L420)）：通过 `computeBasisHashes(..., { onFileBytes })` 流式读取单文件字节，当存在 `basisSymbolDigests` 且哈希变化时**优先复用当次同一份字节**计算 `computeSymbolSignatureMapFromBytes` 并随即释放缓冲（减少该路径二次读盘、避免全量缓冲常驻内存，必要时仍可回退 `computeSymbolSignatureMap`）；按 8 级优先级（含 `basis_access_error`，且访问异常绝不抹除既往 `basis_changed`/`basis_missing`，并独立保留 `basis_unbaselined`）收敛 `verifyReasons` 与 `implOnlyChangedPaths`，展示层再拼合 `effectiveFreshness`。当 `graph_look(note)` 发现实时判定、笔记 `blob_sha` 或文件缺失/解码异常与索引不一致时，**只同步调用 `scheduler.markDirtyForObservation(...)` 去重发出读修复信号而不直接写库**（若对账写库发生 `write_rev` CAS 冲突且行仍在亦补标脏），由下一次 `hybrid` 或对账落盘；对 `module:<id>` / `file:<path>` 视图则分别通过 [listNotesLinkedToModule](../../packages/workbench-graph/src/knowledge-store-ops.ts#L685) 与 [listNotesLinkedToFile](../../packages/workbench-graph/src/knowledge-store-ops.ts#L614) 执行 SQL 下推查询（`json_each` + `substr` 前缀匹配，兼容重复 JSON 键并避免全表物化），且 `module:<id>` 在 `depth=1` 时保持 **0 次** `codeAnalysis` 调用。
3. **为什么中英文混合检索能搜到 1–2 个字的短词？**
   SQLite FTS5 的 `trigram` 分词器要求词长至少 3 个字符。[runFind](../../packages/workbench-graph/src/query-ops.ts#L120) 将检索拆为长短词路径（`>= 3` Unicode 码点走 FTS5 AND 条件与 BM25 加权，`< 3` 字符逐个对同作用域候选做小写子串过滤），统一排位并返回精确 `total/hasMore`。此外，内置记忆源 [memory-source.ts](../../packages/workbench-graph/src/memory-source.ts) 采用完整的 Unicode §3.13.5 full folding 与精确扫描三路规划。
4. **知识库体检（[runLintKnowledge](../../packages/workbench-graph/src/lint-ops.ts#L119)）输出什么？**
   经 [evaluateKnowledgeDrift](../../packages/workbench-graph/src/doc-linter.ts#L188) 按 **P0（解码损坏、目录冲突、断链锚点、依据丢失）> P1（关键 `decision/flow/link` 依据变化、脏占比 `>= 25%` 且 `>= 3` 条、未归属目录 `>= 1` 或文件 `>= 5`、任意依据访问异常；仅无基线或少量普通变化可为 `advisory`）> P2（超限笔记、膨胀模块、未核验草稿积压）** 产出诊断单（当存在 `import` 边笔记但捕获窗口漂移或不可用而跳过 `dangling_import_edge` 校验时，显式输出 `importEdgeCoverageStatus: 'skipped'`）。阈值按中文 3 字节/字和阶段收口放宽（默认正文 `4,096 B`、单模块 `12` 条或 `16,384 B`、草稿 `16` 条）；[classifyFragmentedModule](../../packages/workbench-graph/src/doc-linter.ts#L162) 只在模块自有目录 `>= 2` 个且源码文件 `>= 10` 个时（排除外链文档）建议拆分模块（各详细参数见 [ARCHITECTURE.md](../ARCHITECTURE.md) §4.3）。

> **这一步沉淀出的不变量**
> - **对账时严禁按当前磁盘源码重采 `basisHashes`**：只能拿笔记头随 Git 带进来的历史指纹去和现行代码比；否则代码改了而笔记没改时，永远测不出过期。
> - **确定性基础设施只标脏和报错，绝不擅自改写或删除知识**：清理合并必须由 Scribe 或人决定。

### 4.4 按角色与预算裁剪上下文：`createWorkbenchContextProvider`

不同角色只需要各自关心的最小切片：Secretary 订阅 `architecture_summary` 与 `project_memory`；Advisor 订阅 `architecture_summary`、`stale_knowledge`、`domain_knowledge` 与 `project_memory`；Scribe 订阅 `stale_knowledge`、`notes_digest` 与 `architecture_summary`；非 Reviewer 角色还会追加 `shared_contracts`。[service.ts `createRoleContextProvider`](../../packages/workbench-graph/src/service.ts#L245) 通过 [sliceUtf8ByCodePoints](../../packages/workbench-graph/src/context-projection.ts#L219) 按 Unicode 码点严格卡字节数（单切片硬上限 `64 KiB`），`stale_knowledge`、`notes_digest`、`shared_contracts` 的版本计算与分页已下推至 SQL 增量快照（`architecture_summary` 仍加载目录）；外部只读记忆源由多源融合按页返回并在单源失效时降级剔除，全部不可用才返 `unavailable`。消费端 `@dsh-workbench/roles-epic` 在 `12 KiB` 尾部总预算内注水分配。

> **这一步沉淀出的不变量**
> - **权限检查必须先于任何文件与 SQL 读取**：[context-projection.ts 权限契约](../../packages/workbench-graph/src/context-projection.ts#L49-L65) 在读库之前判定角色，一旦来者是 Reviewer，内置与非白名单切片直接回传固定空对象 `availability: 'restricted'`（外部源须同时满足 `containsKnowledgeAssumptions === false` 且 `allowedRoles` 显式含 `'reviewer'` 才放行），这项检查约束被动上下文投影。Reviewer 第二阶段主动使用 `graph_look`、`graph_find` 的只读查询走角色工具权限。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [service.ts](../../packages/workbench-graph/src/service.ts) | 整个包的服务门面 `WorkbenchGraphService`（含 `verifiedCatalogCache`、`knowledgeAnchorsByScope`、`withNoteLock`、`isRelevantWriteTarget`） |
| [schema.ts](../../packages/workbench-graph/src/schema.ts) | 严格 6 张 SQLite 逻辑表（5 张普通业务表 + 1 张 FTS5 虚表，不含 FTS5 内部影子表）DDL、幂等迁移（v1→v3）与宿主共享库/独立 WAL 适配 |
| [codec.ts](../../packages/workbench-graph/src/codec.ts) & [anchor.ts](../../packages/workbench-graph/src/anchor.ts) | `.workbench/` 三类真源文件编解码（含 `basisSymbolDigests`）、正式依赖环识别与工作区捕捉锚点 |
| [architecture-ops.ts](../../packages/workbench-graph/src/architecture-ops.ts) & [overlay-ops.ts](../../packages/workbench-graph/src/overlay-ops.ts) | 正式架构读写、`runCompareArchitecture`（`formal_diff` 快照落库）与 `1 Base + N Overlays` / 碰撞 / 共享契约投影 |
| [note-ops.ts](../../packages/workbench-graph/src/note-ops.ts) | 笔记写入、保留语义、乐观锁 CAS、核验清脏与删库/删盘归档 |
| [reconcile-scheduler.ts](../../packages/workbench-graph/src/reconcile-scheduler.ts) & [reconcile-ops.ts](../../packages/workbench-graph/src/reconcile-ops.ts) & [git-probe.ts](../../packages/workbench-graph/src/git-probe.ts) | 代次合并调度、串行探针 + `probeGitIgnoredPaths`、`baselineEpoch`/观测校验、`hybrid/strict/cache_first` 与流式依据对账 |
| [architecture-bootstrap.ts](../../packages/workbench-graph/src/architecture-bootstrap.ts) & [formal-diff.ts](../../packages/workbench-graph/src/formal-diff.ts) | 目录冷启动建图、2 层深化与正式-观测依赖对比 |
| [query-ops.ts](../../packages/workbench-graph/src/query-ops.ts) & [topology-views.ts](../../packages/workbench-graph/src/topology-views.ts) & [knowledge-store-ops.ts](../../packages/workbench-graph/src/knowledge-store-ops.ts) | `graph_look`（`doc`/`tree`/`trace` 视图与只读 `markDirtyForObservation` 修复）、`graph_find`（有效状态排位 + `md` 渲染）、安全 `supersedes` 折叠、`anchors[]` SQL 下推与 `file_graph` 快照读写 |
| [projection-sql.ts](../../packages/workbench-graph/src/projection-sql.ts) & [sqlite-hash.ts](../../packages/workbench-graph/src/sqlite-hash.ts) & [note-helpers.ts](../../packages/workbench-graph/src/note-helpers.ts) | Phase 5A P0 SQL 下推分页（单次 `stmt.iterate()`）、`inSqliteReadSnapshot` / `wb_scope_hash`、`evaluateNoteBasisFreshness` 与 Unicode 折叠规划 |
| [lint-ops.ts](../../packages/workbench-graph/src/lint-ops.ts) & [doc-linter.ts](../../packages/workbench-graph/src/doc-linter.ts) | 零 LLM 的 P0/P1/P2 知识库体检规则与模块拆合建议 |
| [semantic-links-ops.ts](../../packages/workbench-graph/src/semantic-links-ops.ts) | 跨模块 `link` 与多跳 `flow` 的解析及源码行号真实性核验 |
| [scribe-invalidation.ts](../../packages/workbench-graph/src/scribe-invalidation.ts) | 签名指纹比对、1-hop suspect ledger 与 `<= 16 KiB` Scribe 批处理失效队列（含 `readGitFilesAtRefBatch`） |
| [memory-source.ts](../../packages/workbench-graph/src/memory-source.ts) & [reflection-ops.ts](../../packages/workbench-graph/src/reflection-ops.ts) | 内置 FTS5 + `RRF(k=60)` 混合记忆源、双显式 Reviewer 隔离与 `recordEpicReflection` (`kind=reflection`) |
| [context-projection.ts](../../packages/workbench-graph/src/context-projection.ts) | 权限先行拦截、Unicode 安全截断、增量 `sqlScopeRevision` 游标与外部记忆扩展点 |
| [index.ts](../../packages/workbench-graph/src/index.ts) & [tools.ts](../../packages/workbench-graph/src/tools.ts) | Cordis 插件入口（兼容 `agent/created` / 已有 Agent / `lineRef` / `orchestrator.store`）、基础 3 工具与 Scribe 2 工具 |

### 当前真实边界与下一步演进

- **已验证基线**：SQLite 严格保持 **6 张逻辑表**（`5` 张普通业务表 + `1` 张 FTS5 虚表，`schema v3`，不含 FTS5 内部影子表）。Base 工作区以 `.workbench/` Git 明文为真源（可重建知识文件索引与 FTS），Worktree Overlay 仅按 `lineRef` 写入 SQLite 虚拟行（历史 `788e12c` 基线记录为 `247 + 3` E2E；当前工作区升级经本地 Node 24 Vitest 五包全量实测通过）。
- **已落地能力与当前真实边界**：
  - 已落地 `1 Base + N Overlays`、碰撞检查支撑、0/1-hop Suspect 账本与 `<= 16 KiB` Scribe 批、内置 FTS + `RRF(k=60)` 接口、Epic 收口 `reflection`、Phase 5A P0（SQL 下推分页、单次 `stmt.iterate()`、`wb_scope_hash` 与 Unicode 精确扫描规划），以及**单一拓扑知识实体 + 4 类按需视图与写权限封洞**（`EdgeAnchorV1`、`docOrder`/`basisPolicy`/`steps`、`file_graph` 零冷扫描快照、`Search`/`Doc`/`Tree`/`Trace` 视图、安全 `supersedes` 折叠与 Worker `verified`/`supersedes`/`updatedBy` 权限硬封）；
  - 坐标系统与真源目录仍强绑定代码仓库相对路径；默认未内置向量库或跨仓远端检索后端（需外部实现 `KnowledgeMemorySource` 接入）；尚无任务进行中在线监控或通用 Explore 坐标体系。
- **尚未开启的工程债**：Phase 5A 剩余 P1 工程债均归属兄弟包（`code-analysis` `git cat-file --batch` 持久复用、`roles-epic` `dispatchRunnable` 索引化与独立仓准备有界并发、`workbench-ui` 执行投影按修订复用）及真实模型 `.eval-bench` 留出集 A/B 实测，本包当前无独立冻结的 P1 债务，详表见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第一部分。
- **思考中的演进草案（未冻结、未立项）**：路线图第二部分正在探讨的通用 `Coordinate / AnchorProvider`、认识论五态记忆（`refuted_weak` / `refuted_hard`）、在线运行时监控与 Explore × Build 双模式均处于讨论阶段，优先级与存储边界待定，详见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第二部分。

> **延伸对照**：双图产品动机见 [PRODUCT.md](../PRODUCT.md) §4；宿主集成与 DDL 全文见 [ARCHITECTURE.md](../ARCHITECTURE.md) §2–3；跨包联动专题见 [ARCH-AND-TASK-GRAPH-DESIGN.md](../ARCH-AND-TASK-GRAPH-DESIGN.md)。
