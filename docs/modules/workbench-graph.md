# `@dsh-workbench/workbench-graph` 模块设计导读

> **包路径**：[packages/workbench-graph/src/](../../packages/workbench-graph/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么能力 → 核心流程怎么跑、为什么逼出了这些不变量”的顺序展开。通篇尽量用平实的话把因果讲透，可以直接当模块入门导读看。

---

## 1. 这个模块要做什么，以及为什么这样设计

把多 Agent 用到真实工程仓库里，单靠“对话历史”和“静态文件”很快就会撞墙：

1. **要维护一份“活的架构地图 + 锚定笔记”**：不仅记录系统有哪些模块、各自负责什么边界、对外暴露什么接口、允许依赖谁，还要把设计决策、踩坑经验和跨模块调用链路直接挂到具体模块、接口或文件上。
2. **要把“口头声明的架构”和“代码里真实的 `import`”对上号**：自动找出还没归属模块的新目录、声明外偷偷引入的跨模块依赖，以及不应该出现的循环依赖。
3. **要在代码改完后知道“哪些旧知识可能过期了”**：用确定性算法算出脏清单，方便 Scribe 或人在合适时机复核，不用每次全仓让大模型重新读一遍。
4. **要按角色控制“谁能看到多少、谁必须被屏蔽”**：让 Secretary / Advisor / Scribe 拿到紧凑够用的上下文，同时保证代码审查者（Reviewer）看不到未证实的架构假设，免得先入为主漏掉 Bug。

为了做成这 4 件事，`@dsh-workbench/workbench-graph` 采用了 **“`.workbench/` Git 明文真源 + SQLite 本地加速索引”** 的双层设计：

- **为什么真源一定要放在 Git 跟踪的 `.workbench/` 明文目录，而不是只放数据库？**
  - **支持分布式协作与未来三方合并**：多人、多机、多分支并行补充模块说明和笔记时，规范化的按键排序 JSON 与“一笔记一文件”的文本布局，让 Git 原生三方合并成为可能；相比之下，二进制 SQLite 文件天然无法做代码级合并。
  - **支撑当前多分支与 Worktree 并发版本管理**：配合任务图的分支或 Worktree 隔离执行（每条工作线对应自己的 `line_ref`），每个并行工作区天然持有一份与当下源码严格对齐的架构与笔记版本，支持分支切换、版本回溯和冲突隔离。
  - **方便 Eval 轨迹与 PR 审阅的呈现与管理**：知识变更和源码变更在同一个 Commit、PR 或 Eval 评测轨迹里并排展示，人或评测器能清楚回溯“Agent 当时依据了什么约束、顺手更新了哪条笔记、为什么做这个改动”，也能直接复用 Git 历史做 diff、归档与回滚。
- **既然有了 Git 明文，为什么还要 SQLite？**
  - Git 目录适合当真源和做协作，但不适合高频检索与多包共享状态：每次查询都去遍历整个 `.workbench/`、解码几十份 JSON/Markdown、算全文匹配，延迟太高；同时任务图、Pre-PR 门禁和静态符号缓存也需要持久化和跨包事务。所以本模块用 SQLite 做本地可重建的加速索引与共享库——哪怕把库删掉，只靠 Git 里的 `.workbench/` 也能随时重建回来。

---

## 2. 内部维护了什么数据结构

`workbench-graph` 内部管理的数据分成三层：**磁盘上的明文真源**、**SQLite 里的 6 张共享表**、**进程内存里的运行时状态**。

### 2.1 磁盘真源层（`.workbench/`，随 Git 提交）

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
   - **定位锚点**：主锚点 `anchor`（支持 `module:<id>`、`interface:<mod>/<iface>`、`file:<path>`）以及用于串联跨模块关系的 `extraAnchors[]`。
   - **知识分类 `kind`**：`convention`、`pitfall`、`tradeoff`、`open_question`、`preference`、`decision`、`understanding`、`link`、`flow`、`reflection` 共 **10 类**（`reflection` 用于 `epic_completed` 收口反思笔记，写入 `.workbench/notes/reflections/`）。
   - **核心摘要与溯源依据**：`topic`、`conclusion`、`basisFiles[]`（这条笔记所依据的源码或文档路径）与 `basisHashes`（写入或核验时随文件一起落盘的 `gitBlobId` SHA-1 指纹）。
   - **可信度与替代链**：`trustState`（`'observed'` 一线草稿 / `'verified'` 已核验）、`updatedBy`、`updatedAt`、`supersedes`（新决策替代旧决策时指向旧 `noteId`）。

### 2.2 SQLite 索引层（严格 6 张表，Schema v3）

由 [schema.ts](../../packages/workbench-graph/src/schema.ts) 统一建表并做 `v1 -> v2 -> v3` 幂等迁移，版本号单独记在 `kv['workbench-schema'] = '3'`，不覆盖宿主 `kv['schema']`。

**本模块直接读写的核心 3 张表：**

1. **`workbench_knowledge_files`**：知识文件状态主表。以 `(repo_key, line_ref, path)` 为唯一键，`doc_id` 主键、`blob_sha` 记录当前磁盘文件内容哈希、`write_rev` 做乐观锁并发控制、`verify_state`（`NULL | 'needs_verification'`）和 `verify_reason` 记录是否过期，解析出的结构化信息缓存进 `meta_json`。
2. **`workbench_notes_fts`**：基于 `SQLite FTS5`（`tokenize = 'trigram'`）的全文检索虚表，索引 `anchor`、`topic`、`conclusion`、`body`。插入时**显式令 `workbench_notes_fts.rowid = workbench_knowledge_files.doc_id`**，这样检索命中后能精确按 `(repo_key, line_ref)` 关联回主表，不会搜出别的分支或工作树的笔记。
3. **`workbench_arch_snapshots`**：保存 `observed`、`formal_diff` 和 `duplicates` 架构快照及双锚点摘要（`summary_json` + `payload_json`），供门禁、UI 与 Eval 对比追溯。

**同库托管给兄弟包共用的另外 3 张表：**

4. **`workbench_epics`**：由 `@dsh-workbench/roles-epic` 读写，存放任务图拓扑、运行尝试和模块契约（`dag_json`、`contracts_json`）。
5. **`workbench_gate_runs`**：由 `@dsh-workbench/quality-gate` 读写，存放 Pre-PR 门禁流水与 K3 副作用评估。
6. **`workbench_code_files`**：通过本模块提供的 `SqlCodeIndexStore` 端口，交由 `@dsh-workbench/code-analysis` 读写单文件符号与导入的 L2 缓存。

### 2.3 进程内运行时状态（内存态，重启自动重建）

- **`ReconcileScheduler.scopes`**：以 `${repoKey}\0${lineRef}` 为键，维护请求代数 `requestedGen`、已同步代数 `appliedGen`、在途扫描 Promise `inFlight` 以及上次探针基线 `baseline`。
- **`noteLocks`**：以 `${realRoot}\0${noteId}` 为键的互斥排队队列，确保同一进程内对同一条笔记的写入/核验/归档顺序执行。
- **`knowledgeSources`**：外部知识源插件注册表（`KnowledgeMemorySource`），内置 FTS5 (`createFtsKnowledgeMemorySource`) 与多源 `RRF(k=60)` (`createHybridRrfMemorySource`) 融合，严格执行双显式 Reviewer 白名单与分页 Fail-Closed 保护。

---

## 3. 对外暴露了什么，支撑了哪些角色与模块

### 3.1 面向 Agent 会话暴露的工具

通过 [tools.ts](../../packages/workbench-graph/src/tools.ts) 在宿主 `agent/created` 钩子中按角色挂载（把敏感内部参数收进闭包，不暴露给模型传参）：

- **常规读/查/记 3 工具**（挂载给 `Worker`、`Secretary`、`Advisor`、`Scribe`）：
  - `graph_look`：按目标下钻看架构总览、`module:<id>`、`file:<path>` 或 `note:<id>`（看模块时返回裁剪掉大块 `basisHashes` 的轻量路由卡，总返回控制在 `16 KiB` 以内）。
  - `graph_find`：按关键词同时检索笔记正文/标题、模块说明和文件路径。
  - `note_record`：原子创建或修订一条结构化笔记，支持指定 `supersedes` 与 `expected_write_rev`。
- **园丁维护专属 2 工具**（仅挂载给 `Scribe`）：
  - `graph_lint`：跑一遍确定性 P0/P1/P2 知识库体检，输出需要修剪的清单。
  - `graph_maintain`：执行结构化维护操作——全量替换架构/模块文件（`upsert_architecture` / `upsert_module`）、核验并清脏笔记（`verify_note`）、归档旧笔记（`archive_note`）以及自动深化模块到 2 层（`deepen_architecture`）。
- **`Reviewer`**：以上工具全部不挂载，且读写切片全部拦截。

### 3.2 面向其他 4 个模块暴露的服务与联动闭环

`workbench-graph` 注册 `ctx.workbenchGraph`（[WorkbenchGraphService](../../packages/workbench-graph/src/service.ts#L89)），是其余 4 个模块围绕“架构与知识”发生交互的中枢：

```mermaid
flowchart LR
  CA["@dsh-workbench/code-analysis\n静态文件/符号图 + TreeProbe"]
  WG["@dsh-workbench/workbench-graph\n.workbench/ 真源 + 6 表库 + 投影控制面"]
  RE["@dsh-workbench/roles-epic\n任务图 + 角色上下文 + Worktree 调度"]
  QG["@dsh-workbench/quality-gate\nPre-PR 门禁 + Reviewer 隔离"]
  UI["@dsh-workbench/workbench-ui\n架构画布 + 人审清脏 + Eval 轨迹"]

  CA -->|"ProjectFileGraphV1 / PathBoundary / gitBlobId"| WG
  WG -->|"SqlCodeIndexStore (L2 缓存表)"| CA
  WG -->|"getSqlStore() + ContextProvider + 图工具"| RE
  WG -->|"getSqlStore() + compareArchitecture() + 盲审屏蔽"| QG
  WG -->|"语义链 / verifyNote(human) / traceDiff"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/code-analysis`** | 1. 注入 `SqlCodeIndexStore`（[index.ts](../../packages/workbench-graph/src/index.ts#L143)）<br>2. 消费 `ProjectFileGraphV1`、`PathBoundary`、`gitBlobId` | 为静态分析提供第 6 张表做 L2 缓存；同时用真实的导入边与符号列表驱动建图、正式-观测对比、未归属文件检查以及语义 `link`/`flow` 的行号核验。 |
| **`@dsh-workbench/roles-epic`** | 1. 共享 `getSqlStore()`（[roles-epic/src/index.ts](../../packages/roles-epic/src/index.ts#L311)）<br>2. 消费 `createRoleContextProvider`（[roles-epic/src/index.ts](../../packages/roles-epic/src/index.ts#L499)） | 两包事务共用同一份 SQLite；Secretary / Advisor / Scribe 启动时按角色权限拿取尾部 `12 KiB` 动态架构与过期清单。 |
| **`@dsh-workbench/quality-gate`** | 1. Pre-PR 调 `compareArchitecture`（[gate-service.ts](../../packages/quality-gate/src/gate-service.ts#L535)）<br>2. 共享库与延迟注入（[quality-gate/src/index.ts](../../packages/quality-gate/src/index.ts#L207)） | 当启用 `arch:formal_diff` 时把未声明跨模块依赖和运行时循环依赖拦在建 PR 之前；同时共守 Reviewer 四层盲审隔离。 |
| **`@dsh-workbench/workbench-ui`** | 1. 架构画布与语义链（[routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts#L143-L280)）<br>2. 人审批准笔记（[routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts#L466)）<br>3. Eval 轨迹导出（[trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts#L411)） | UI 直接展示架构和 `flow`/`link`、触发建图深化；人在审批卡点批准 `note_review` 后调用 `verifyNote(..., { updatedBy: 'human' })` 清脏；Eval/任务轨迹导出器调用 `compareArchitecture` 把架构差异附进评测报告。 |

---

## 4. 核心行为是怎么跑起来的（以及为什么会沉淀出这些不变量）

### 4.0 一次标准的主线流程（以本模块视角看增删查改与合流）

在真正展开各部分实现细节前，先看一张全链路时序图——多 Agent 日常干活时，本模块如何伴随读写事件把“查、写、标脏、门禁、合入、整理、沉淀”串成闭环：

```mermaid
sequenceDiagram
  participant Agent as "Agent / Worker"
  participant Hooks as "Cordis Hooks (tools/result + idle)"
  participant WG as "workbench-graph (盘/SQLite/Scheduler)"
  participant QG as "quality-gate (Pre-PR)"
  participant RE as "roles-epic (merge)"
  participant Scribe as "Scribe / Human"

  Agent->>WG: "1. 启动注入 12 KiB 上下文 + graph_look / graph_find"
  Agent->>WG: "2. 改代码后顺手 note_record (observed + basisHashes)"
  Note right of WG: "原子落盘 .workbench/notes/ + write_rev CAS + FTS5"
  Agent->>Hooks: "3. 宿主 write/edit 或会话 idle 触发"
  Hooks->>WG: "markDirty() / probeGitStatusV2()"
  WG->>WG: "ReconcileScheduler 合并 runReconcile (标 needs_verification)"
  Agent->>QG: "4. 尝试 gh pr create / git push"
  QG->>WG: "compareArchitecture() (查越界导入与运行时环)"
  RE->>WG: "5. Worktree 合回主干 -> reconcile(line_merged)"
  Scribe->>WG: "6. 阶段收口 graph_lint + verify_note / archive_note / deepen"
  Note right of WG: "verified 明文随源码进 Git，trace-exporter 导架构 diff"
```

对应到源码里的 6 个环节：

1. **起步查图与搜知识（读）**：Secretary / Advisor / Scribe 会话启动时，`roles-epic` 通过 `RoleContextProvider` 把架构摘要和待核验清单挂进尾部 `12 KiB` 上下文；Worker 或其他角色动手前，按需调用 `graph_look`、`graph_find` 摸清模块边界、接口与历史坑点。
2. **施工中顺手写笔记（增 / 改）**：Worker 改完节点内的代码，顺手调用 `note_record` 补充模块说明或新踩的坑；本模块自动将它标为 `observed`、采集依据源码的 `basisHashes`、原子落盘到 `.workbench/notes/`，并同步更新 SQLite 与 FTS5。
3. **写钩子与空闲事件自动标脏（依据感知 + 零感维护语义缓存）**：宿主 `tools/result` 最先拦截 Reviewer（零读库）后，对写工具通过 `isRelevantWriteTarget` 判定是否命中 `.workbench/`、已注册 `basisFiles` 或覆盖其目录前缀（冷库/未知路径自动降级 `probeFirst: true` 探测）；对 `bash`/`pwsh` 或非 Master/Reviewer 会话 `idle` 状态与可选周期定时器 `reconcileIntervalMs` 触发探针。`ReconcileScheduler` 为每个 `(repoKey, lineRef)` 串行化 `probeInFlight`/`probePending`，在 Git 下结合 `probeGitIgnoredPaths` 覆盖 `.gitignore` 规则下的依据文件，在非 Git 下同时比对 `.workbench/` 与依据指纹，最终合并跑一次 `runReconcile`，结合声明级签名指纹区分“纯实现改动（`implOnlyChangedPaths`）”与“破坏性声明漂移（`basis_changed`）”。
4. **Pre-PR 门禁校验与分支合入（检查 + 合并）**：Worker 准备推流或建 PR 时，`quality-gate` 调用 `compareArchitecture` 检查有没有越界依赖或运行时循环；节点代码从 Worktree 合回主干后，触发 `reconcile({ trigger: 'line_merged' })` 把工作线切换与图谱重新对齐。
5. **阶段收口批量整理（核验 / 归档 / 深化）**：到一个阶段结束时，Scribe 先跑 `graph_lint` 看体检单，再集中用 `graph_maintain` 做 `verify_note`（刷新 `basisHashes` 转 `verified`）、`archive_note`（归档废弃笔记）、`upsert_module` / `deepen_architecture`（更新模块结构）；人也可以直接在 UI 决策卡里点批准，触发 `verifyNote(..., { updatedBy: 'human' })` 清脏。
6. **沉淀进 Git 与 Eval 轨迹（留档）**：核验好的 `.workbench/` 明文随代码进 Git 参与分布式协作与三方合并；如果要做评测复盘，`workbench-ui` 的 `trace-exporter.ts` 会调用 `compareArchitecture` 把架构前后差异一起打包进 Eval 轨迹。

### 4.1 建图、架构比对与跨模块语义链：`bootstrapArchitecture` / `deepenArchitecture` / `compareArchitecture`

接手一个还没有 `.workbench/` 的仓库时，用户不需要手写模块文件：

1. [runBootstrapArchitecture](../../packages/workbench-graph/src/architecture-bootstrap.ts#L118) 从 `code-analysis` 拉取真实文件与导入图，按源码顶级目录分桶（默认上限 20 个模块，溢出归入 `misc`），写出初始 `architecture.json` 与 `modules/*.json`。如果某个大包在按子目录切分后，几个 `src/*` 子目录之间存在互依环，算法用 **Tarjan 强连通分量** 把成环子桶折叠回父模块，确保产出的初始化图是无环 DAG。
2. 需要更细的模块边界时，[runDeepenArchitecture](../../packages/workbench-graph/src/architecture-bootstrap.ts#L291) 识别入口模式抽取 `interfaces[]`，并把大模块拆出 `${parent}--${child}` 第 2 层子模块，同时绕开已经手工改过的条目以免覆盖人工判断。
3. 之后每当 `quality-gate` 或用户发起对比，[compareFormalObservedGraphs](../../packages/workbench-graph/src/formal-diff.ts#L88) 先用 [pathOwnershipOf](../../packages/workbench-graph/src/formal-diff.ts#L51) 按**最长合法目录前缀**确定每个源码文件归哪个模块，再比对声明依赖与实际 `import`，报出 6 类偏差（`ungrouped` 未归属、`ambiguous` 多重归属冲突、`unresolved`、`import_undeclared` 未声明越界引入、`cycle` 循环依赖、`dependency_missing`）。
4. **跨模块语义链核验**：[semantic-links-ops.ts](../../packages/workbench-graph/src/semantic-links-ops.ts) 解析 `kind: 'link'` / `'flow'` 笔记里的 `extraAnchors` 与步骤定义，并通过 `listSemanticLinks` / `listSemanticFlows` / `checkSemanticLinks` 结合 `code-analysis` 的真实符号表核对端到端跳点是否还真实存在。

> **这一步沉淀出的不变量**
> - **判环只看运行时 `import`，忽略 `import type`**：TypeScript 经常为了类型标注互相 `import type`，不产生运行时耦合，算进判环会制造大量假告警。
> - **静态分析没扫全时降级标注 `certainty: 'unknown'`**：解析有缺失时，本包不会拿残缺证据断言“某条声明的依赖没用到”。

### 4.2 写入、修订与核验笔记：`runRecordNote` / `runVerifyNote`

当 Worker 在节点内顺手解释改动、或 Scribe 在收口时修订一条决策笔记，[runRecordNote](../../packages/workbench-graph/src/note-ops.ts#L118) 按以下顺序处理并发与数据一致：

1. **校验与排队**：检查锚点格式和路径安全性（拒绝对 `.git`、`.workbench/local`、`.env` 的访问），再用 `withNoteLock` 让同进程内针对同一个 `noteId` 的操作依次排队；接着查盘核库（[resolveUniqueNoteLocation](../../packages/workbench-graph/src/knowledge-store-ops.ts#L114)），发现两个目录下存在同名 `noteId` 立即拒绝，防止真源分裂。
2. **双保险防覆盖**：若传了 `expectedWriteRev`，先核对 SQLite `write_rev`，再读磁盘原文件算 `gitBlobId`；哪怕 `write_rev` 没变，只要磁盘文件内容已经被外部编辑器改过，立刻返回 `status: 'conflict'`，逼调用方先对账看清楚再写。
3. **保留既有字段并采样依据指纹**：修订已有 `noteId` 时，调用方省略 `kind`、`basisPaths`、`extraAnchors`、`supersedes` 都会**沿用原值**（显式传 `[]` 才清空），免得只想改几行说明却把依据链弄丢。随后调用 `computeBasisHashes` 读取所有 `basisFiles` 此刻的 Git SHA-1 写入笔记头。
4. **先原子落盘，再带 CAS 更新索引**：通过临时文件 + `rename` 写盘后，在 `store.atomic()` 事务内再次核对 `doc_id` 和 `write_rev`，通过后写入 `workbench_knowledge_files`（`write_rev + 1`）并同步刷新 `workbench_notes_fts`。

配套的核验入口 [runVerifyNote](../../packages/workbench-graph/src/note-ops.ts#L378) 用于 Scribe 或人工审批后刷新 `basisHashes` 并清除脏标。

> **这一步沉淀出的不变量**
> - **Worker 笔记强制标为 `observed`**：`tools.ts` 通过可信闭包传入 `actorRole`，Worker 无法自己填参数伪造 `trustState: 'verified'`。
> - **依据文件丢失或不可读时拒绝清脏**：`runVerifyNote` 会重新读取所有 `basisFiles`；哪怕少了一个文件，也宁可留着过期标记绝不假装核验通过。

### 4.3 对账、检索与确定性体检：`ReconcileScheduler` / `runFind` / `lintKnowledge`

1. **怎么既不漏掉变化、又不在每次查询时慢吞吞全仓扫盘？**
   [ReconcileScheduler](../../packages/workbench-graph/src/reconcile-scheduler.ts#L74) 对每个 `(repoKey, lineRef)` 维护请求代数 `requestedGen`、完成代数 `appliedGen`、基线纪元 `baselineEpoch`、读修复观测去重集合 `observedRepairKeys` 与串行探针状态 `probeInFlight`/`probePending`。已知命中的写钩子直接递增 `requestedGen`，shell / 空闲 / 定时及未知写事件先触发只读探针按需对账；真正跑对账时合并等同一个在途 Promise，只要跑完时发现 `requestedGen` 又涨了就自动补跑，停机 `close()` 同时等待 `inFlight` 与 `probeInFlight` 全部落定。
   - **`ReconcileScheduler.ensureFresh('hybrid')` 语义**：当无待办代数且无在途任务时，`ReconcileScheduler.ensureFresh('hybrid')` **严格 0 次 Git / 磁盘扫描 / 依据哈希 I/O**；而写钩子匹配（`isRelevantWriteTarget`）执行 `realpath` 与 SQLite 元数据查询，外部事件/定时器探针运行 Git 状态与目录/依据指纹检查，`graph_look("note:<id>")` 按需读取笔记明文与流式校验 `basisFiles` 指纹，`module:` / `file:` 查询则按既定路径加载架构目录与符号；体检和敏感场景切到 `strict` 模式实盘确认。
2. **对账与只读下钻如何统一评估 `basisFiles` 并在读时安全自愈？**
   [runReconcile](../../packages/workbench-graph/src/reconcile-ops.ts#L120) 与 `graph_look(note)`（[query-ops.ts](../../packages/workbench-graph/src/query-ops.ts)）共用 [evaluateNoteBasisFreshness](../../packages/workbench-graph/src/note-helpers.ts)：经 `computeBasisHashes(..., { onFileBytes })` 流式读取单文件字节即时算 `computeSymbolSignatureMapFromBytes` 后立即释放缓冲（消除 TOCTOU 竞态、二次读盘与全量内存驻留），按 8 级优先级（含 `basis_access_error`，且访问异常绝不抹除既往 `basis_changed`/`basis_missing`，同时独立保留 `basis_unbaselined`）收敛出 `verifyReasons`、`implOnlyChangedPaths` 与 `effectiveFreshness`。当 `graph_look(note)` 发现实时状态、笔记 `blob_sha` 或文件缺失/解码异常与索引不一致时，**只同步调用 `scheduler.markDirtyForObservation(...)` 发出读修复信号而不直接写库**，由下一次 `hybrid` 查询或对账自然落盘；对 `module:<id>` / `file:<path>` 视图则通过 [listNotesLinkedToModule / listNotesLinkedToFile](../../packages/workbench-graph/src/knowledge-store-ops.ts) 进行 SQL 下推查询（`json_each` + `substr` 前缀匹配，兼容重复 JSON 键并避免全表物化），且 `module:<id>` 在 `depth=1` 时保持 0 次 `codeAnalysis` 调用。
3. **为什么中英文混合检索能搜到 1–2 个字的短词？**
   SQLite FTS5 的 `trigram` 分词器要求词长至少 3 个字符，短词直接查索引会漏检。所以 [runFind](../../packages/workbench-graph/src/query-ops.ts#L118) 把关键词拆成两路：`>= 3` 字符走 FTS5 加权 BM25，`< 3` 字符走精确小写子串过滤，再统一排位。
4. **知识库体检（[runLintKnowledge](../../packages/workbench-graph/src/lint-ops.ts#L117)）输出什么？**
   经 [evaluateKnowledgeDrift](../../packages/workbench-graph/src/doc-linter.ts#L185) 按 **P0（解码损坏、断链锚点、依据丢失）> P1（关键笔记依据变化、脏占比过高、未归属目录）> P2（卫生提醒）** 产出诊断单。阈值已按中文 3 字节/字和“阶段收口批整理”放宽；模块笔记偏多时，[classifyFragmentedModule](../../packages/workbench-graph/src/doc-linter.ts#L159) 只统计本模块自有源码子目录（排除外链文档）再决定建议拆模块还是压缩合并（探针参数、BM25 权重与各 P2 默认阈值见 [ARCHITECTURE.md](../ARCHITECTURE.md) §4.3）。

> **这一步沉淀出的不变量**
> - **对账时严禁按当前磁盘源码重采 `basisHashes`**：只能拿笔记头随 Git 带进来的历史指纹去和现行代码比；否则代码改了而笔记没改时，永远测不出过期。
> - **确定性基础设施只标脏和报错，绝不擅自改写或删除知识**：清理合并必须由 Scribe 或人决定。

### 4.4 按角色与预算裁剪上下文：`createWorkbenchContextProvider`

不同角色只需要各自关心的最小切片：Secretary 要看全局架构与项目记忆，Advisor 还要看过期清单，Scribe 额外看笔记摘要。[createWorkbenchContextProvider](../../packages/workbench-graph/src/context-projection.ts#L486) 按角色订阅切片，并使用 [sliceUtf8ByCodePoints](../../packages/workbench-graph/src/context-projection.ts#L192) 按 Unicode 码点严格卡字节数，避免截断中文多字节字符出乱码；游标分页还会把源版本哈希 `sourceVersions` 编进游标，版本一变就提示重新拉取。在消费端 `@dsh-workbench/roles-epic` 中，尾部总预算为 `12 KiB`，遇到返回 `unavailable` 的切片会把余量自动让给有效切片。

> **这一步沉淀出的不变量**
> - **权限检查必须先于任何文件与 SQL 读取**：[isSliceAllowedByBinding](../../packages/workbench-graph/src/context-projection.ts#L225) 在读库之前判定角色，一旦来者是 Reviewer，直接返回固定空对象 `availability: 'restricted'`——连总数、版本号和异常提示都不泄漏，配合 `quality-gate` 的 `tools.guard` 和 `code-analysis` 的路径排除一起保住盲审独立性。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [service.ts](../../packages/workbench-graph/src/service.ts) | 整个包的服务门面 `WorkbenchGraphService` 与并发锁 `withNoteLock` |
| [schema.ts](../../packages/workbench-graph/src/schema.ts) | 严格 6 张 SQLite 表 DDL、幂等迁移（v1→v3）与宿主共享库适配 |
| [codec.ts](../../packages/workbench-graph/src/codec.ts) | `.workbench/` 三类真源文件的编解码、Tarjan 消环与路径规范化 |
| [note-ops.ts](../../packages/workbench-graph/src/note-ops.ts) | 笔记的写入、修订保留语义、乐观锁 CAS、核验清脏与归档 |
| [reconcile-scheduler.ts](../../packages/workbench-graph/src/reconcile-scheduler.ts) & [reconcile-ops.ts](../../packages/workbench-graph/src/reconcile-ops.ts) | 代次合并调度、`hybrid/strict` 一致性策略与 `basisHashes` 标脏核对 |
| [architecture-bootstrap.ts](../../packages/workbench-graph/src/architecture-bootstrap.ts) & [formal-diff.ts](../../packages/workbench-graph/src/formal-diff.ts) | 目录冷启动建图、2 层深化与正式-观测依赖对比 |
| [query-ops.ts](../../packages/workbench-graph/src/query-ops.ts) | `graph_look` 路由卡、`graph_find` FTS5 + 短词混合召回与对比快照落库 |
| [projection-sql.ts](../../packages/workbench-graph/src/projection-sql.ts) & [sqlite-hash.ts](../../packages/workbench-graph/src/sqlite-hash.ts) & [note-helpers.ts](../../packages/workbench-graph/src/note-helpers.ts) | Phase 5A P0 SQL 下推分页（单次流式 `stmt.iterate()`）、`inSqliteReadSnapshot` / `wb_scope_hash` 等 SQLite UDF、以及 Unicode 折叠与精确扫描规划 |
| [lint-ops.ts](../../packages/workbench-graph/src/lint-ops.ts) & [doc-linter.ts](../../packages/workbench-graph/src/doc-linter.ts) | 零 LLM 的 P0/P1/P2 知识库体检规则与模块拆合建议 |
| [semantic-links-ops.ts](../../packages/workbench-graph/src/semantic-links-ops.ts) | 跨模块 `link` 与多跳 `flow` 的解析及源码行号真实性核验 |
| [scribe-invalidation.ts](../../packages/workbench-graph/src/scribe-invalidation.ts) | Track 2 签名指纹比对、1-hop suspect ledger 与 `<= 16 KiB` Scribe 批处理失效队列（含 `readGitFilesAtRefBatch`） |
| [memory-source.ts](../../packages/workbench-graph/src/memory-source.ts) & [reflection-ops.ts](../../packages/workbench-graph/src/reflection-ops.ts) | Track 4 内置 FTS5 + `RRF(k=60)` 混合记忆源、双显式 Reviewer 隔离与 `recordEpicReflection` (`kind=reflection`) |
| [context-projection.ts](../../packages/workbench-graph/src/context-projection.ts) | 权限先行拦截、Unicode 安全截断、增量 `sqlScopeRevision` 游标与外部记忆扩展点 |
| [tools.ts](../../packages/workbench-graph/src/tools.ts) | 按可信角色注入到会话里的 3 个基础工具与 Scribe 专属 2 工具 |

### 当前真实边界与下一步演进

- **已落地边界**（单元测试 **103/103** 通过，严格保持 6 张 SQLite 表）：
  - 已落地 `1 Base + N Worktree Overlays`、`shared_contracts` 切片与碰撞检查支撑（Track 1）；
  - 已通过 `scribe-invalidation.ts` 实现“符号签名指纹 + 1-hop 依赖传播 + `<= 16 KiB` 批整理队列”（Track 2）；
  - 已实现 `createFtsKnowledgeMemorySource` + `createHybridRrfMemorySource`（`k=60` RRF、双显式 Reviewer 白名单、次页异常/超 1,000 页 Fail-Closed 返回 `unavailable`）以及 `recordEpicReflection` 反思笔记闭环（Track 4）；
  - 已落地 **Phase 5A P0-1 & P0-2**（`projection-sql.ts`、`sqlite-hash.ts`、`note-helpers.ts`）：将内置切片/异常计数与游标分页下推至 SQL 读取端，采用单次 `stmt.iterate()` 严格守住预算上限，配合 `wb_scope_hash` 等确定性 UDF 与 Unicode 精确扫描规划消除大库全量物化；
  - 已完成 **Freshness/Caching/Query 加固**：`basisFiles` 感知写钩子（含 `lineRef` 透传与工作区符号链接路径解析）与 `probeGitIgnoredPaths`、串行探针纪元/观测指纹保护与 `close()` 双排空、统一 `evaluateNoteBasisFreshness`（含流式 `onFileBytes`、`basis_access_error` 与只读 `markDirtyForObservation` 读修复）、以及 `listNotesLinkedToFile`/`listNotesLinkedToModule` SQL 下推与 `depth=1` 零 `codeAnalysis` 调用。
- **下一步优化方向**（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)）：
  - 按需挂载真实外部向量记忆或跨仓检索 `KnowledgeMemorySource` 实现，以及面向通用非代码证据坐标的演进支持。

> **延伸对照**：双图产品动机见 [PRODUCT.md](../PRODUCT.md) §4；宿主集成与 DDL 全文见 [ARCHITECTURE.md](../ARCHITECTURE.md) §2–3；跨包联动专题见 [ARCH-AND-TASK-GRAPH-DESIGN.md](../ARCH-AND-TASK-GRAPH-DESIGN.md)。
