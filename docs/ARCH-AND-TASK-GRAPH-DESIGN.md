# `dsh-workbench` 架构图与任务图系统设计文档

> **文档基线**：`main`（commit `75e571c`，SQLite `schema v3`）  
> **阅读导引**：第 1–6 章描述当前仓库**已落地实现**的架构图（Architecture Graph）与任务图（Task Graph / Epic DAG）体系；第 7 章专门标明**下一阶段演进设计（待开发：`feat/worktree-arch-overlay`、`feat/scribe-semantic-invalidation`）**如何生长在既有底座之上。

---

## 1. 全局定位与双图联动总览

`dsh-workbench` 围绕“**确定性基础设施层** + **模型推理层（Agent）**”双层边界设计，避免把高噪音的状态探测塞进 LLM 上下文，也避免用脆弱的正则脚本替代模型做语义判断：

| 层次 | 承担主体 | 核心职责 | 设计红线 |
| :--- | :--- | :--- | :--- |
| **确定性基础设施层** | TypeScript 服务 + Git / SQLite / Tree Probe | 零 Token 工作树快照（`captureWorktreeTreeOid`）、多语言文件/符号/导入图捕获、6 表持久化索引、Worktree 与重叠门禁隔离、Pre-PR 验证链、Reviewer `.workbench/` 四层盲审隔离 | 严禁编写脆弱命令解析器判断文件变更；严禁不经模型裁定直接销毁或覆写知识语义 |
| **模型推理层（Agent）** | Secretary / Advisor / Scribe / Reviewer / Worker | 需求方案权衡（Secretary）、目标拆解与契约建模（Advisor）、架构细化与知识漂移裁定（Scribe）、盲审质量把关（Reviewer）、按节点范围编码交付（Worker） | 严禁无节制全仓扫描与定时轮询；通过 KV-Cache 友好的紧凑切片（`<= 4096 B`）与事件按需驱动 |

### 1.1 双图职责与联动关系

1. **架构图（Architecture Graph）**——由 `@dsh-workbench/code-analysis` 与 `@dsh-workbench/workbench-graph` 共同构成：
   - 回答**“系统由哪些模块与边界组成、真实代码依赖与正式架构声明有何偏差、历史决策/坑点/调用流沉淀在何处”**。
   - 同时维护**正式目录（Adopted Catalog）**（`.workbench/architecture.json`、`.workbench/modules/*.json`）、**锚定语义笔记（Anchored Notes）**（`.workbench/notes/<bucket>/<noteId>.md`，含 `link` 与 `flow` 多跳语义网）、以及**观测源码图（Observed File Graph）**（`ProjectFileGraphV1`）。
2. **任务图（Task Graph / Epic DAG）**——由 `@dsh-workbench/roles-epic` 与 `@dsh-workbench/quality-gate` 共同构成：
   - 回答**“工程目标如何分解为有序阶段（Phase）与无环子任务（DAG）、并发节点如何隔离推进、每轮执行尝试如何绑定架构快照与门禁验收链”**。
3. **双图双向联动锚点**：
   - **Epic 级联动**：`EpicRecord` 绑定 `lineRef`（目标工作线）、`baseCommitOid`（基线提交）、`baseArchSnapshotId`（基线架构对比快照 ID）与 `contracts[]`（每个 `EpicContract` 显式绑定 `moduleId` 与 `paths[]`）。
   - **Node 与 Run 级联动**：每个 `EpicDagNode` 通过 `moduleId` 与 `claimPaths[]` 锚定架构图中的模块与源码路径；每次执行尝试 `EpicNodeRun` 自动捕获工作树起止 Tree OID（`startTreeOid` / `endTreeOid`）、`commitOid`、`archSnapshotId` 与 `gateRunId`。
   - **双向反查能力**：`RolesEpicService` 提供 `findNodesByModuleOrPath(repoKey, { moduleId, path })` 与 `findNodeBySession(sessionId, repoKey)`，将代码模块、会话与任务节点实时串联。

```mermaid
flowchart LR
  CA["@dsh-workbench/code-analysis\nAST/LSP/Tree-Probe 静态分析"] -->|ProjectFileGraphV1 / TreeOID| WG["@dsh-workbench/workbench-graph\n.workbench/ 目录 + SQLite 索引 + ContextProvider"]
  WG -->|AdoptedCatalog / Snapshots / RoleContextProvider| RE["@dsh-workbench/roles-epic\nEpic DAG + Dispatcher + GitWorktreeManager"]
  RE -->|NodeRun / ChangedPaths / Anchors| QG["@dsh-workbench/quality-gate\nPre-PR Gate + K3Effects + Reviewer 隔离守卫"]
  QG -->|GateRunRecord / VerificationChain| RE
  WG -->|FormalDiff / DriftReport / SemanticLinks| QG
  WG --> UI["@dsh-workbench/workbench-ui\nAdapter 投影 + HTTP API + SSE ChangeFeed"]
  RE --> UI
  QG --> UI
```

---

## 2. 存储分层与 SQLite Schema v3（严格 6 表）

系统采用**三层存储架构**：Git 跟踪的 `.workbench/` 是跨分支协作的真源（Source of Truth）；`.workbench/local/` 与临时探针目录存放不入库的本地运行时隔离态；共享 SQLite（`schema v3`）承担增量索引、全文检索、快照与执行状态存储。

### 2.1 三层物理存储分布

#### （1）Git 跟踪真源层（`<workspaceRoot>/.workbench/`）

定义于 `packages/workbench-graph/src/codec.ts` 与 `packages/roles-epic/src/role-skills.ts`：

| 路径模式 | 对应 Schema | 职责与规范化约束 |
| :--- | :--- | :--- |
| `.workbench/architecture.json` | `ArchitectureFileV1` | 声明顶层 `modules[]`、`crossWorkspace.{ dependsOn, contains }` 及可选 `baseline` |
| `.workbench/modules/<moduleId>.json` | `ModuleFileV1` | 模块职责、归属 `paths[]`、`interfaces[]`、2 层子模块 `contains[]`、`dependsOn[]` |
| `.workbench/notes/<bucket>/<noteId>.md` | `NoteFileV1` | 锚定笔记、ADR 决策、跨模块 `link` 与业务 `flow`（首行 `--- knowledge-note@1`） |
| `.workbench/skills/<slug>.md` | 工作区 Skill 覆盖 | `registerWorkbenchSkillProvider` 按 `rank: 180` 加载（对 Reviewer 严格不可见） |

写入与边界约束：
- 所有 JSON 采用 `canonicalPrettyJson` 递归按键 ASCII 排序后序列化，保障跨平台/多 Agent 写入**字节级确定性**，避免无意义 Git diff。
- 通过 `writeFileAtomicUnderRoot`（先写入同目录临时文件再 `rename`）保证原子落盘。
- 受 `isSafeCatalogPath` 与 `PathBoundary` 保护，拒绝 `.git`、`.workbench/local`、`.env`（`KNOWLEDGE_DENIED_PREFIXES`），单文件上限 `MAX_KNOWLEDGE_FILE_BYTES = 4 MiB`。

#### （2）本地易失态层（`.workbench/local/` 及临时探针目录）

- `.workbench/local/overlap-gates/<epicId>.json`：`EpicDispatcher` 持久化的 `OverlapGateRecord[]`。
- `.workbench/local/worktrees/<worktreeId>/`：`GitWorktreeManager` 分配的隔离工作树，分支命名约定为 `wb/<worktreeId>`（如 `wb/<epicId前8位>-<nodeId>`）。
- **进程级非破坏性 Git 探针存储**（`packages/code-analysis/src/tree-probe.ts`）：位于系统 `tmpdir()/dsh-wb-probe-<pid>-<hash>/objects`，通过 `GIT_OBJECT_DIRECTORY` 配合 `GIT_ALTERNATE_OBJECT_DIRECTORIES`（指向真实 `.git/objects`）执行 `read-tree`、`add`、`write-tree` 与 `diff-tree`，**零污染真实 `.git/objects` 与暂存区**。

#### （3）共享 SQLite Schema v3（`packages/workbench-graph/src/schema.ts`）

- `resolveSharedSqlStore` 优先复用宿主 `ctx.orchestrator.store`，独立运行或单测回退到 `node:sqlite`（`createStandaloneSqlStore`，文件库自动开启 `WAL`、`synchronous = NORMAL`、`foreign_keys = ON`）。
- 事务基于嵌套 `SAVEPOINT`（`store.atomic()`）；版本号写入 `kv['workbench-schema'] = '3'`（绝不覆写宿主 `kv['schema']`），支持 `v1 -> v2 -> v3` 幂等迁移并**拒绝静默降级未来版本**。

**红线约束：严格维持 6 张表（含 1 张 FTS5 虚表），字段与索引明细如下：**

1. **`workbench_knowledge_files`**（知识文件索引与乐观锁状态表）
   - 列：`doc_id INTEGER PRIMARY KEY`、`repo_key TEXT`、`line_ref TEXT`、`path TEXT`、`kind TEXT`（`'architecture' | 'module' | 'note'`）、`blob_sha TEXT`（Git SHA-1 blob OID）、`verify_state TEXT`（`'needs_verification' | NULL`）、`verify_reason TEXT`、`meta_json TEXT`、`updated_at TEXT`、`entity_id TEXT`（模块 ID 或 noteId）、`codec_rev INTEGER`（当前 `CURRENT_CODEC_REV = 4`）、`write_rev INTEGER`（CAS 修订号）。
   - 约束与索引：`UNIQUE (repo_key, line_ref, path)`；`workbench_kf_blob (repo_key, line_ref, blob_sha)`；`workbench_kf_entity (repo_key, line_ref, kind, entity_id, path) WHERE entity_id IS NOT NULL`。
2. **`workbench_notes_fts`**（FTS5 `trigram` 全文检索虚表）
   - 列：`repo_key UNINDEXED`、`note_id UNINDEXED`、`anchor`、`topic`、`conclusion`、`body`，`tokenize = 'trigram'`。
   - **Rowid 对齐**：写入时显式令 `workbench_notes_fts.rowid = workbench_knowledge_files.doc_id`，从而按 `(repo_key, line_ref)` 精确 JOIN。
3. **`workbench_arch_snapshots`**（架构对比与 Formal Diff 快照表）
   - 列：`id TEXT PRIMARY KEY`、`repo_key TEXT`、`commit_oid TEXT`、`kind TEXT`、`summary_json TEXT`、`payload_json TEXT`、`created_at TEXT`。
   - 索引：`workbench_arch_repo_time (repo_key, created_at DESC)`。
4. **`workbench_epics`**（任务图持久化表）
   - 列：`id TEXT PRIMARY KEY`、`repo_key TEXT`、`root_ticket_id TEXT`、`title TEXT`、`status TEXT`、`mode TEXT`、`dag_json TEXT`（`StoredDagEnvelopeV2`）、`contracts_json TEXT`（`EpicContract[]`）、`created_at TEXT`、`updated_at TEXT`。
   - 索引：`workbench_epics_repo (repo_key, status, updated_at DESC)`。
5. **`workbench_gate_runs`**（门禁验证链与复核记录表）
   - 列：`id TEXT PRIMARY KEY`、`ticket_id TEXT`、`pr_number INTEGER`、`attempt INTEGER`、`verdict TEXT`、`k3_effects TEXT`、`reviewer_session_id TEXT`、`evidence_json TEXT`、`created_at TEXT`。
   - 索引：`workbench_gate_ticket (ticket_id, attempt DESC)`。
6. **`workbench_code_files`**（静态分析文件级符号与导入缓存表）
   - 列：`file_id INTEGER PRIMARY KEY`、`repo_key TEXT`、`scope_id TEXT`、`path TEXT`、`language TEXT CHECK (language IN ('typescript', 'python', 'cpp'))`、`blob_algo TEXT`、`blob_sha TEXT`、`parser_key TEXT`、`coverage TEXT CHECK (coverage IN ('full', 'partial', 'error'))`、`exact INTEGER CHECK (exact IN (0, 1))`、`byte_size INTEGER CHECK (byte_size >= 0)`、`non_blank_lines INTEGER`、`facts_json TEXT`、`updated_at TEXT`、`write_rev INTEGER`。
   - 约束：`UNIQUE (repo_key, scope_id, path)`。

```mermaid
erDiagram
  workbench_knowledge_files ||--o| workbench_notes_fts : "doc_id == rowid (notes)"
  workbench_knowledge_files }o--o{ workbench_code_files : "repo_key + basisFiles"
  workbench_arch_snapshots ||--o{ workbench_epics : "baseArchSnapshotId / archSnapshotId"
  workbench_epics ||--o{ workbench_gate_runs : "node.ticketId -> ticket_id"
  workbench_knowledge_files {
    int doc_id PK
    string repo_key
    string line_ref
    string path
    string kind
    string blob_sha
    string verify_state
    string verify_reason
    int codec_rev
    int write_rev
  }
  workbench_notes_fts {
    string note_id
    string anchor
    string topic
    string conclusion
    string body
  }
  workbench_arch_snapshots {
    string id PK
    string repo_key
    string commit_oid
    string kind
  }
  workbench_epics {
    string id PK
    string repo_key
    string status
    string mode
    string dag_json
    string contracts_json
  }
  workbench_gate_runs {
    string id PK
    string ticket_id
    int attempt
    string verdict
    string k3_effects
    string evidence_json
  }
  workbench_code_files {
    int file_id PK
    string repo_key
    string scope_id
    string path
    string language
    string blob_sha
    string coverage
  }
```

---

## 3. 架构图（Architecture Graph）数据结构与核心机制

### 3.1 核心数据结构（`codec.ts` & `service-types.ts`）

#### 1. 正式架构与模块目录
- **`ArchitectureFileV1`**（`.workbench/architecture.json`）：
  - `modules: string[]`：正式纳入目录的模块 ID 列表。
  - `crossWorkspace: { dependsOn: { from, to, reason }[], contains: { parent, child }[] }`：跨区或顶层补充分层/依赖关系。
  - `baseline?: { description, constraints: { name, scope }[] }`：可选架构基线约束。
- **`ModuleFileV1`**（`.workbench/modules/<id>.json`）：
  - `id`、`name`、`responsibility`、`paths: string[]`（模块声明的源码路径前缀）。
  - `interfaces: ModuleInterfaceV1[]`（`{ id, description, paths[] }`，标识模块边界入口文件组）。
  - `contains?: string[]`（第 2 层子模块 ID 集合）。
  - `dependsOn: ModuleDependencyV1[]`（`{ to, reason }`）。
- **`AdoptedArchitectureV1` 与冲突检测**（`buildAdoptedArchitecture`）：
  汇总目录并同步产出 5 类结构冲突（`KnowledgeConflictKind`）：
  - `duplicate_module_id`（重复模块 ID）
  - `dangling_reference`（依赖边指向不存在模块）
  - `module_without_file`（`architecture.json` 列出但缺失 `.workbench/modules/<id>.json`）
  - `path_claimed_by_two_modules`（同一路径被多模块同时声明）
  - `cycle`（通过迭代式 Tarjan SCC 算法 `detectModuleCycles` 检出模块级强连通环）

#### 2. 锚定语义笔记、多跳链接与轻量路由卡
- **`NoteFileV1`（`.workbench/notes/<bucket>/<noteId>.md`）**：
  - 9 种 `NoteKindV1`：`convention`、`pitfall`、`tradeoff`、`open_question`、`preference`、`decision`、`understanding`、`link`、`flow`。
  - 主锚点 `anchor` + 附加锚点 `extraAnchors`（`NoteAnchorV1`）：支持 `module:<id>`、`interface:<moduleId>/<interfaceId>`、`file:<relPath>`。
  - **可信元数据**：
    - `trustState?: 'observed' | 'verified'`（由工具闭包注入 `actorRole`；`worker` 新建或未显式升级时默认标注 `'observed'`，防止模型伪造署名提升可信级别）。
    - `updatedBy`、`updatedAt`（严格 ISO-8601）、`supersedes?: string`（ADR 替代旧 `noteId` 链）。
    - `basisFiles: string[]` 与 `basisHashes?: Record<string, string>`：写入或核验时立即计算各依据文件当前 Git SHA-1 并**写入笔记头部随 Git 提交**，确保跨 worktree checkout 或重建 SQLite 索引时**不丢失漂移基线**。
- **语义链接（`SemanticLinkRecord`）与调用流（`SemanticFlowRecord`）**（`semantic-links-ops.ts`）：
  - `kind: 'link'` 的笔记在正文支持指令 `relation:`、`from_symbol:`、`to_symbol:`，以 `anchor` 为起点、`extraAnchors[0]` 为终点（同锚点也支持单文件跨符号链接）。校验时实时检查端点的 `anchorStatus: 'live' | 'retired'` 与符号行号范围 `range`，产出 `SemanticVerificationState`（`verified | suspect | broken`）。
  - `kind: 'flow'` 的笔记支持正文 `steps: <linkNoteId1>, <linkNoteId2>, ...`，串联多条语义链接构成端到端业务流，自动检验相邻两步端点是否衔接并在断裂索引处标出 `gapsAfter[]`。
- **轻量路由卡（`NoteRoutingCard`）**：
  在 `graph_look` 查看模块或文件时，仅投影笔记摘要与状态标记，**刻意剥离大体积逐文件 `basisHashes`**，确保不挤爆 `MAX_OUTPUT_BYTES = 16 KiB` 工具输出预算。

### 3.2 核心运行机制

#### 1. 冷启动生成与 2 层架构深化（`architecture-bootstrap.ts`）
- **冷启动（`bootstrapArchitecture`）**：
  1. 调用 `CodeAnalysisService.captureFileGraph` 采集项目源码节点与导入边。
  2. 按目录规则（`moduleGroupingForPath`）分桶，默认上限 `maxModules = 20`（超出按文件数排序截断，尾部归入 `misc`）。
  3. **自动消除 `src/*` 分层环**：若单一源码包按 `src/<subDir>` 切分后形成相互引用环（Tarjan SCC），自动将成环的纯 `src/*` 子桶合并回父模块 `src`，保证冷启动生成**合法无环 DAG**。
- **确定性 2 层深化（`deepenArchitecture`）**：
  1. 针对缺乏 `interfaces[]` 的模块，按边界文件名正则 `/(?:^|\/)(index|main|routes|router|service|tools|adapter|client|schema|presets|dispatcher|codec)\.[^/]+$/i` 自动提取边界接口（每模块最多 6 组）。
  2. 在 `maxDepth >= 2` 时，扫描父模块下属源码子目录（若首层为单一 `src/` 则自动下钻一层），将源码数 `>= minFilesPerChild`（默认 2）的核心子目录拆分为 `${parentId}--${safeSeg}` 子模块（每父最多 12 个、至少存在 2 个合格子目录才拆分），并更新父模块 `contains[]` 与 `crossWorkspace.contains`。
  3. 为新建子模块计算静态引用依赖 `dependsOn[]`（逐边用 `detectModuleCycles` 验环，跳过成环边），且**默认不覆盖已存在的子模块**（除非 `force: true`）。

#### 2. Formal vs Observed 正式-现实架构比对（`formal-diff.ts` & `architecture-ops.ts`）
- **最长合法前缀归属原则（`pathOwnershipOf`）**：给定文件同时匹配多个模块前缀时，**前缀字符长度最长者胜出**（`.` 记为 0）；若等长并列多个模块，返回 `tie` 并在 diff 中报告 `ambiguous`。
- **6 类 `FormalObservedFindingKind`**：
  1. `ungrouped`：源码文件未被任何正式模块路径覆盖（`certainty: 'unknown'`）。
  2. `ambiguous`：最长前缀同时命中多模块（`certainty: 'unknown'`）。
  3. `unresolved`：源码存在静态分析未解析的导入 specifier（`certainty: 'unknown'`）。
  4. `import_undeclared`：静态代码存在跨模块依赖，但正式架构未声明（`certainty: 'proven'`）。
  5. `cycle`：基于**非 `typeOnly` 运行时边**检测出的文件级运行时循环依赖（`import type` 不构成运行时环）（`certainty: 'proven'`）。
  6. `dependency_missing`：正式声明依赖但在源码边中未观测到——若源模块存在未解析导入、解析跳过/失败文件、或跨到未归属文件，则保守降级为 `certainty: 'unknown'`，避免静态分析不完备时的误报。
- **窗口锚点一致性（`anchor.ts`）**：分析前后分别采集 `knowledge` 与 `workspace` 锚点并做窗口一致性校验（`reconcileCaptureWindowAnchor`），结果可选持久化到 `workbench_arch_snapshots`。

#### 3. 对账调度与三态新鲜度模型（`reconcile-ops.ts` & `reconcile-scheduler.ts`）
- **5 类触发时机（`ReconcileTrigger`）**：`startup`、`run_end`、`joined`、`line_merged`、`manual`。
- **7 类待核验原因及严格优先级（`VERIFY_REASON_PRIORITY`）**：
  `basis_missing` > `basis_changed` > `decode_error` > `external_edit` > `merged` > `joined_existing_checkout` > `basis_unbaselined`。
  同一份知识文件可同时累积多条原因（保存在 `meta.verifyReasons`），对外只投影最高优先级原因。
- **增量跳过优化**：对账时若 `blob_sha`、`kind`、`codec_rev === 4` 未变且无 `decodeError`（笔记还需确认 `workbench_notes_fts` rowid 存在），直接跳过重解码。
- **代次合并调度器（`ReconcileScheduler`）**：按 `(repoKey, lineRef)` 维护 `requestedGen` 与 `appliedGen`，并发写入时自动合并请求，若在途执行期间又有新写入则自动**闭环补跑**至代数收敛（连续失败上限 `MAX_CONSECUTIVE_FOLLOWUP_FAILURES = 3`）。
- **三种新鲜度模式（`FreshnessMode`）**：
  - `cache_first`：零阻塞，直接读 SQLite 缓存。
  - `hybrid`（默认）：仅当存在未应用变更代次或状态探针提示变化时才等待/对账；干净状态下 **0 磁盘/Git I/O**。
  - `strict`：等待先前在途扫描落盘后重新实盘校验（Reviewer 工具闭包强制使用）。
- **事件自动接线（`workbench-graph/src/index.ts`）**：监听 `tools/result`（识别文件写工具落入 `.workbench/` 时直接 `markDirty` + 对账；运行 `bash`/`pwsh` 后触发 `probeGitStatusV2` 轻量探针），监听 `agent/status === 'idle'`（跳过 `master` 与 `reviewer`），支持可选 `reconcileIntervalMs`。

#### 4. 确定性知识体检 Linter（`doc-linter.ts`）
`lintKnowledge` 零 LLM 介入，纯布尔谓词严格按 **`P0 > P1 > P2`** 归约出整体 `DriftSeverity`（`required` / `recommended` / `advisory` / `clean`）：
- **P0（`required` — 硬损坏）**：目录结构冲突（`catalogConflicts > 0`）、文件解码失败（`decodeErrors`）、断链锚点（`brokenAnchors`）、依据文件丢失（`missingBasisFiles`）。
- **P1（`recommended` / `advisory` — 语义漂移风险）**：
  - 高优先级笔记（`decision` / `flow` / `link`）的 `basisHashes` 变化（`p1:high_priority_basis_changed`）；
  - 变更笔记数 `>= 3`（`minStaleNotes`）且占总笔记比例 `>= 0.25`（`minStaleRatio`）；
  - 未归属任何模块的源码目录 `>= 1` 或源码文件 `>= 5`（`minUnownedFiles`）；
  - 依据文件访问异常（`too_large` / `denied` / `io_error`）或缺失基线哈希（`basis_unbaselined`）。
- **P2（`advisory` — 上下文卫生）**：
  - 单条笔记正文超 `4096 B`（`maxNoteBodyBytes`）；
  - 单模块笔记超 `8` 条或累计正文超 `8192 B`：`classifyFragmentedModule` 统计**仅属于该模块的源码子目录分布数**（排除 `docs/PRD.md` 等外部引用），当且仅当子目录 `>= 2` 且模块源码文件数 `>= 10` 时建议 `consider_split_module`，否则建议 `compress_notes`；
  - `trustState === 'observed'` 未复核草稿堆积 `>= 6`（`maxObservedNotes`）。

#### 5. 静态分析增量缓存与 Tree Probe（`code-analysis/src/tree-probe.ts`）
- `captureWorktreeTreeOid`：借用临时 `GIT_INDEX_FILE` + 进程级隔离 `GIT_OBJECT_DIRECTORY`，按 `PathBoundary` 过滤白名单路径后生成工作区唯一 `treeOid`。
- `probeDirtyPathsCore`：对 `baselineTreeOid` 与 `currentTreeOid` 执行 `git diff-tree -r --name-only -z`，仅对发生变化的路径精准失效 `CodeAnalysisService` 内存与 SQLite `workbench_code_files` 缓存；若变更路径数超过 `BASH_PROBE_MAX_INCREMENTAL_PATHS = 200` 或探测异常，自动降级为 `full_fallback` 全量失效。

#### 6. 混合全文检索（`query-ops.ts` `runFind`）
- 针对笔记同时支持中英文及短词查询：将 `>= 3` 字符词项送入 `workbench_notes_fts` 执行 FTS5 `trigram` + 加权 `bm25(anchor:4, topic:6, conclusion:2, body:1)` 初筛；针对 `< 3` 字符短词（如 1–2 字中文）直接在候选集按字段精确子串匹配；最终按 `matchTier`（整词短语精确命中 > 全词命中）→ `fieldTier`（`topic` 3 > `anchor/conclusion` 2 > `body` 1）→ `intraScore` 排序分页。

---

## 4. 任务图（Task Graph / Epic DAG）数据结构与核心机制

### 4.1 核心数据结构（`packages/roles-epic/src/epic-service.ts`）

`workbench_epics.dag_json` 使用零表变更的前向兼容封装 `StoredDagEnvelopeV2`（兼容早期数组形态 v1 读入，写入统一为 `version: 2`）：

- **Epic 顶层模型（`EpicRecord`）**：
  - 标量状态：`status`（`draft` | `awaiting_confirm` | `active` | `done` | `cancelled`）、`mode`（`plan_only` | `execute`）。
  - 目标与架构锚定：`objective`、`acceptanceCriteria[]`、`lineRef`、`baseCommitOid`、`baseArchSnapshotId`、`phases?: EpicPhase[]`、`contracts: EpicContract[]`（存于 `contracts_json`）。
  - 变更审计：`revision` 与 `revisions?: EpicRevisionRecord[]`，每次 `reviseEpic` 精确记录 `addedNodes`、`modifiedNodes`、`removedNodes` 及修订原因，供 UI Plan/Decide 展示 diff 影响面。
- **节点双维度正交模型（`EpicDagNode`）**：
  1. **执行阶段状态（`EpicNodeStatus`，9 态）**：`pending`、`ready`、`active`、`verifying`、`awaiting_decision`、`paused`、`done`、`failed`、`blocked`。
  2. **正交处置状态（`EpicNodeDisposition`，5 态）**：`active`（默认）、`future_intent`（未来规划意向，不自动参与当前调度）、`deferred`（延后）、`cancelled`（取消）、`superseded`（被 `replacedByTaskId` 替代）。其中后三者属于 `isDispositionDropped`，不阻塞 Epic 整体达成 `done` 判定。
- **执行尝试轨迹（`EpicNodeRun`）**：
  记录 `runId`、`attempt`、`sessionId`、`lineRef`、`commitOid`、`startTreeOid`、`endTreeOid`、`archSnapshotId`、`gateRunId`、`startedAt`、`finishedAt`、`status`（`running` | `passed` | `retry` | `failed` | `escalated` | `cancelled`）及 `summary`。
- **静态校验与并发重叠预警**：
  - `validateDag` 使用 Kahn 拓扑排序严格拒绝自依赖、悬空依赖与任何环依赖；若声明了 `phases[]`，校验 `phaseId` 引用有效。
  - `detectClaimOverlaps` 先构建传递闭包可达矩阵 `buildReachability`，对无前后序偏序关系的节点对检查是否同 `moduleId`（`same_module_unserialized`）或 `claimPaths` 前缀交叉（`overlapping_claim_path`）。

### 4.2 核心调度、隔离与门禁联动机制

#### 1. `plan_only` 强制审批红线与原子派发（`dispatcher.ts` & `tools.ts`）
- **只拟不发红线**：Advisor 调用 `epic_plan(action: 'propose')` 创建计划时强制固定 `mode = 'plan_only'`（新节点初始入 `awaiting_confirm`），必须通过人工 `confirmEpic` / `confirmAndDispatch` 转为 `status === 'active' && mode === 'execute'` 后，`EpicDispatcher.dispatchRunnable` 才允许派发。
- **同步原子占位**：在 `dispatchRunnable` 首个 `await` 之前，同步计算 `availableSlots = maxConcurrency - activeNodes - inFlightClaimed`（默认 `maxConcurrency = 2`），从 `getRunnableNodes`（未认领、非 `future_intent`/`dropped`、所有非 dropped 前置依赖均为 `done`）中筛选候选节点，并在 `claimedNodeKeys`（`Set<string>`，键 `${epicId}\0${nodeId}`）完成占位，防止并发重复调度同一节点。

#### 2. 双模式并发隔离（`EpicIsolationMode`）
- **`overlap_gate` 模式（默认）**：若候选节点与当前活跃或已占位节点存在同 `moduleId` 或 `claimPaths` 前缀重叠，检查 `.workbench/local/overlap-gates/<epicId>.json`；若尚无已放行门禁，则写入一条 `status: 'open'` 的 `OverlapGateRecord` 并跳过派发，直到人工 `releaseOverlapGate`。
- **`worktree` 模式**：由 `GitWorktreeManager.ensureWorktree` 在 `<repoRoot>/.workbench/local/worktrees/<epicId前8位>-<nodeId>` 挂载独立 git worktree 与分支 `wb/<id>`：
  - 若 worktree 创建失败，**绝不静默退化为共享工作区**，直接跳过该节点并保留失败原因；
  - 若 `launcher.launch()` 抛错且 worktree 为本轮新建，自动回收 worktree 与临时分支。

#### 3. 节点结算与自动流转（`handleNodeOutcome`）
1. 采集收尾 `endTreeOid`（若未外部传入）。
2. **Worktree 合并保护**（若为 `worktree` 模式）：
   - 当 `outcome === 'passed'` 时，`GitWorktreeManager.mergeWorktree` 先将 worktree 中未提交改动自动 checkpoint 到 `wb/<id>`，再在主仓执行 `git merge --no-ff`；合入成功则卸载 worktree 并删除临时分支；**若发生合并冲突，立即 `git merge --abort` 保持主工作区干净，保留 worktree 与分支现场，并将节点 `outcome` 升级为 `escalated`**（绝不静默丢弃 Worker 成果）。
   - 当 `outcome === 'cancelled'` 时自动清理对应 worktree 与分支。
3. 写回 `recordNodeAttemptFinish` 并广播生命周期事件（`node_settled`、`node_escalated`、`epic_completed`）：
   - `passed` → 若 Epic 全部非 dropped 节点均完成，Epic 自动流转为 `done`；否则**立即递归调用 `dispatchRunnable`** 解锁下游依赖已满足的节点；
   - `retry` → 节点回到 `ready`；`failed` → 记为 `failed`；
   - `escalated` → 节点进入 `blocked`，仅挂起当前依赖子树，其余无依赖兄弟分支继续独立推进。

```mermaid
sequenceDiagram
  participant User as "用户 / UI"
  participant Advisor as "Workbench Advisor"
  participant Dispatcher as "EpicDispatcher"
  participant WT as "GitWorktreeManager / OverlapGate"
  participant Worker as "Worker Session"
  participant Gate as "QualityGateService"

  Advisor->>Dispatcher: "epic_plan(propose) -> mode=plan_only, status=awaiting_confirm"
  User->>Dispatcher: "confirmAndDispatch(epicId)"
  Dispatcher->>Dispatcher: "校验 active+execute & 同步 claimedNodeKeys 占位"
  alt "isolationMode == worktree"
    Dispatcher->>WT: "ensureWorktree -> .workbench/local/worktrees/<id> (wb/<id>)"
  else "isolationMode == overlap_gate 且存在模块/路径重叠"
    Dispatcher->>WT: "写入 OverlapGateRecord(open) 并阻断候选项"
  end
  Dispatcher->>Worker: "capture startTreeOid + sessionController.create/prompt"
  Worker->>Gate: "尝试 bash(gh pr create / git push) 触发 tools/pre-execute"
  Gate->>Gate: "执行 commands + formalDiff + invariants + Reviewer 盲审 + unknownCallReview"
  Gate-->>Dispatcher: "handleNodeOutcome(passed | retry | escalated)"
  opt "worktree 模式且 passed"
    Dispatcher->>WT: "mergeWorktree(--no-ff)；成功清理工作树 / 冲突则 abort 并 escalated"
  end
  Dispatcher->>Dispatcher: "节点 done 后自动解锁并派发下游可运行节点"
```

#### 4. 质量门禁与双轴状态归约（`packages/quality-gate`）
- **PR/Push 强制拦截**：`quality-gate/src/index.ts` 通过 `tools/pre-execute` waterfall 拦截匹配 `/\bgh\s+pr\s+create\b|\bgit\s+(?:-[^\s]+\s+)*push\b/i` 的 shell 调用，在放行前强制执行 `evaluatePrePrGate`。
- **三层 Grader（`GraderTier`）与验证链**：
  - `deterministic`（`cmd:checks`、`arch:formal_diff`、`code:duplicates`）
  - `invariants`（可插拔 `InvariantChecker`）
  - `model_judge`（独立盲审 `ReviewerJudgePort`——**其 `passed` 永远无法覆盖确定性检查或不变量失败**）
  - 持久化至 `workbench_gate_runs`，在 `evidence_json` 内维护 `ordinal`、`predecessorRunId`、`consecutiveFailures`、工作区 `anchor` 及 `unknownCallReview`（若调用中发现未知外部副作用且未完结复核，阻止 PR 放行）。
  - 达到 `maxRetries`（默认 3）或连续返工上限 `reworkCap` 时产生 `stopReason: 'auto_rework_cap_reached'` 并升级救援等级（`tier1_direction` 人工纠偏 / `tier2_handoff` 交接重置）。
- **双轴状态归约与发布判定（`status-reducer.ts`）**：
  - `reduceVerification` 产出**结论轴（`VerificationConclusion`）**：`verified_pass | verified_fail | in_flight | stale | unverified`，与**覆盖轴（`VerificationCoverage`）**：`complete | partial | none`，严禁在途或旧锚点绿灯回退伪造通过。
  - `canRelease` 检查 `hasOpenUnknownCallReview` 与 `auto_rework_cap_reached`；若走人工豁免放行（`HumanApprovalRecord`），强制要求不得处于 `in_flight` 且审批签名携带的 `anchor` 必须与 `currentAnchor` 一致（`current`）。
  - `summarizeNodeStates` 在前端折叠或分页截断前先全量计数并提升最高严重度节点（`failed > stale > blocked > in_flight > active > unverified`），杜绝“第 #13 号失败节点被折叠隐藏”。

---

## 5. Agent 角色体系、工具预算与隔离设计

### 5.1 角色预设与工具权限矩阵（`presets.ts` & `workbench-graph/src/index.ts` & `roles-epic/src/index.ts`）

所有结构化预设工具预算硬约束 `6 <= allowTools.length <= 10`（全局上限 `MAX_ROLE_TOOLS = 15`）：

| 角色（Preset / ID） | 工具数量 | `allowTools` 白名单 | `.workbench/` 可见与写入策略 | 动态上下文切片（`defaultContextSlices`） | 人机交互通道 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Workbench Secretary**<br>(`dsh-workbench-secretary`) | 8 | `read`, `glob`, `grep`, `code_symbols`, `workspace_diff`, `graph_look`, `graph_find`, `skill` | 只读（`workbench-graph` 明确**过滤掉 `note_record`**） | `architecture_summary`, `project_memory` | `canRequestHumanDecision: true` (`decide`) |
| **Workbench Advisor**<br>(`dsh-workbench-advisor`) | 10 | `read`, `glob`, `grep`, `code_symbols`, `workspace_diff`, `graph_look`, `graph_find`, `note_record`, `epic_plan`, `skill` | 可写笔记；独占 `epic_plan` (`propose`/`revise`/`inspect`) | `architecture_summary`, `stale_knowledge`, `domain_knowledge`, `project_memory` | `canRequestHumanDecision: true` (`decide`) |
| **Workbench Scribe**<br>(`dsh-workbench-scribe`) | 10 | `read`, `glob`, `grep`, `code_symbols`, `graph_look`, `graph_find`, `note_record`, `graph_lint`, `graph_maintain`, `skill` | 唯一持有 `graph_lint` 与 `graph_maintain` 全量图谱维护权 | `stale_knowledge`, `notes_digest`, `architecture_summary` | `canRequestHumanDecision: true` (`decide`) |
| **Workbench Reviewer**<br>(`dsh-workbench-reviewer`) | 7 | `read`, `glob`, `grep`, `bash`, `code_symbols`, `workspace_diff`, `skill` | `hideKnowledgeDir: true`（四层纵深屏蔽 `.workbench/`） | `[]`（空，禁止任何切片） | `canRequestHumanDecision: false` (`folded_notify`) |
| **Worker**<br>(`worker-*`) | 宿主基础 + 插件增量 | 不覆盖其基础编码工具；挂载 `code_symbols`, `workspace_diff`, `graph_look`, `graph_find`, `note_record` 与工作区 Skill | 写入笔记由可信闭包绑定 `actorRole: 'worker'`，默认 `trustState: 'observed'` | 通过 `dsh-workbench-stale-knowledge` 注入陈旧摘要（受角色规则约束） | 按目标向主通道收敛 |

### 5.2 自研扁平 Agent 工具清单

所有自研工具均通过注册期**可信闭包注入** `workspaceRoot`、`actorRole` 与 Reviewer 安全策略，**绝不向模型参数暴露路径逃逸或角色伪造字段**；返回输出受 `16 KiB` 上限裁剪：

| 所属包 | 工具名 | 核心功能 |
| :--- | :--- | :--- |
| `code-analysis` | `code_symbols` | TS / Python / C++ 只读静态查询：`symbols` / `definitions` / `references` / `imports` / `calls`（Reviewer 自动强制 `strict + excludeKnowledgeDir`） |
| `code-analysis` | `workspace_diff` | 对比 `HEAD` 或指定 commit 的文件改动、增删行数、重复声明与字面量候选检测 |
| `workbench-graph` | `graph_look` | 按目标查看正式架构（`architecture`）、模块与轻量笔记卡（`module:<id>`）、单条完整笔记（`note:<id>`）或文件归属/符号 |
| `workbench-graph` | `graph_find` | FTS5 `trigram` + 短词子串混合搜索笔记、模块与知识文件 |
| `workbench-graph` | `note_record` | 原子创建或按 `note_id` 原地修订 `.workbench/notes/<bucket>/<id>.md`；支持 `extra_anchors`、`basis_paths`、CAS `expected_write_rev` 与 `supersedes` |
| `workbench-graph` | `graph_lint` | 仅 Scribe 可见：执行确定性 P0/P1/P2 Doc Linter 体检并输出触发规则与 flow/link 覆盖率 |
| `workbench-graph` | `graph_maintain` | 仅 Scribe 可见：schema 校验的架构全量替换（`upsert_architecture` / `upsert_module`）、`verify_note`、`archive_note`、`deepen_architecture` |
| `roles-epic` | `epic_plan` | 仅 Advisor 可见：`propose`（强制 `plan_only`）、`revise`（生成修订 diff）、`inspect`（附带 `runnableNodeIds` 与 `overlaps` 预警） |

### 5.3 KV-Cache 友好的上下文注入与运行时交互

1. **静态前缀 + 尾部动态切片（`roles-epic/src/index.ts` & `context-projection.ts`）**：
   - 角色职责说明书挂载在静态 `systemPrompt.section()`，保持多轮对话底层 KV 前缀缓存不失效。
   - 架构/笔记/外部记忆投影通过 `systemPrompt.context()` 尾部挂载，每次总预算严格截断在 `MAX_ROLE_CONTEXT_TOTAL_BYTES = 4096 B`（均分给各订阅切片，单切片保底 `>= 256 B`）。
   - `RoleContextProvider` 支持 5 种切片：`architecture_summary`、`stale_knowledge`、`notes_digest`、`domain_knowledge`、`project_memory`（后两者经可插拔 `KnowledgeMemorySource` 接入）。内部按 **Unicode 码点边界**做 UTF-8 裁剪，携带含 `sourceVersion` 的 `base64url` 游标防止翻页漂移，并先算 `hiddenAnomalySummary` 避免省略项中的异常被掩盖。
2. **只读分支追问 `askReadOnly` 与安全点干预 `interveneSafepoint`（`interaction.ts`）**：
   - `askReadOnly` 调用 `sessions.fork` 分叉只读子会话，绑死 `tools.restrict({ allow: READONLY_ASK_TOOLS })`（`read, glob, grep, code_symbols, graph_look, graph_find`）。遵循 **Fail-Closed**：若未能确认限制生效，立即关闭并删除分叉句柄、返回 `unrestricted`。
   - `interveneSafepoint` 发送 `agent.cancel('user_intervene', { keepInbox: true })` 并以 `mode: 'steer'` 注入引导指令；异步派发当拍诚实返回 `safepointReached: false, k3Status: 'pending', requiresK3Check: true`，再异步通知上级（失败不回滚或重发干预）。

### 5.4 Reviewer `.workbench/` 四层纵深隔离

为消除“先看架构假设文档再审查源码”的确认偏见（Confirmation Bias），独立审阅者处于 4 重独立防线之下：
1. **工具注册与策略层**：`workbench-graph` 对 Reviewer 不注册任何知识工具且不注入 `stale-knowledge`；`roles-epic` 不挂载 `dsh-workbench-role-context` 与 `.workbench/skills/` 覆盖；`code-analysis` 在闭包内对其强制开启 `freshnessMode: 'strict'` 与 `excludeKnowledgeDir: true`。
2. **运行时守卫层**：`quality-gate` 在 `tools.guard` 注册钩子，直接拒绝 Reviewer 调用 5 个图谱工具（`graph_look`/`graph_find`/`note_record`/`graph_lint`/`graph_maintain`）、路径参数含 `.workbench` 或 shell 命令命中 `WORKBENCH_SHELL_REF_RE`。
3. **上下文投影层**：`createWorkbenchContextProvider` 首步门禁直接返回 `restricted`（隐藏总条数、版本号与异常摘要）；外部 `KnowledgeMemorySource` 必须显式满足 `containsKnowledgeAssumptions === false && allowedRoles.includes('reviewer')` 双重白名单。
4. **门禁裁判输入层**：`QualityGateService` 向 `ReviewerJudgePort` 递交 `changedPaths` 前自动剔除所有 `withinKnowledgeDirectory`（`.workbench/`）路径。

---

## 6. Workbench UI 投影与实时联动（`packages/workbench-ui`）

`workbench-ui` 采用“适配器投影 + 契约化 HTTP 路由 + SSE 增量流”实现双图可视化联动：

- **投影拆分（`packages/workbench-ui/src/adapter/`）**：
  - `project-architecture.ts`：投影 `AdoptedArchitecture`、M1 观测边/节点图、目录冲突、Doc Linter 报告、语义链接与业务调用流。
  - `project-tasks.ts`：投影 Epic 阶段（Phase）、节点状态、正交处置（含 `deferred`/`cancelled`/`superseded` 删除线）、Worktree 隔离态与工作线汇总。
  - `project-decisions.ts`：聚合 `OverlapGateRecord`、`escalated` 节点、`unknownCallReview` 与待人工审批事项为结构化决策卡。
  - `project-activity.ts` & `run-step-store.ts`：按时间轴汇集运行步骤与工具轨迹。
  - `trace-exporter.ts`：导出 `EpicEvalBundle`（双轨重组 Epic 尝试、`startTreeOid..endTreeOid` diffstat、门禁验证链与存取事件）并提取结构化 `EvalSkillCandidate`（`rework_pattern` / `unknown_side_effect` / `concurrency_overlap`）。
- **SSE 实时变更流（`sse.ts` `WorkbenchChangeFeed`）**：
  - 单调游标 `h0000000001` 配合最近 512 条环形缓冲区，支持客户端 `Last-Event-ID` 断点续传；若游标过期或非法，发送 `reset` 事件后紧接 `ready`。
  - 默认并发上限 4 条 SSE 流（超限返回 HTTP 429 `capacity`）、15s 发送 `: hb` 心跳、监控 64 KiB 背压上限。`EpicDispatcher.onEvent`、知识对账与门禁变更通过 `ChangeKind` 实时推送驱动界面局部刷新。

---

## 7. 下一阶段演进设计（待开发特性规划）

> **[注意] 本章描述的是尚未合入 `main` 的下一阶段演进设计（规划出自 [ROADMAP-NEXT-FEATURES.md](file:///home/hyh001/projects/agent-platform/dsh-workbench/docs/ROADMAP-NEXT-FEATURES.md)），以下设计严格遵守“SQLite 维持 6 张表”与“Reviewer 四层隔离”两项架构红线。**

### 7.1 `feat/worktree-arch-overlay`：1 Base + N Worktree 架构叠加层与事件驱动语义协作

#### 核心要解决的问题
目前 `EpicDispatcher` 的 `worktree` 模式虽然消除了多 Worker 并行写文件的编译/Git 冲突，但每个 Worker 工作在独立 `.workbench/local/worktrees/<id>` 内：Worker-A 在 Worktree-A 修改了跨模块公共导出签名，Worker-B 在 Worktree-B 与 Advisor 无法及时感知，导致“物理隔离但语义失联”的并发碰撞隐患。

#### 架构扩展设计（零新表复用）
1. **1 Base + N Overlays 分层索引**：
   - **Base 层**：主分支（如 `line_ref = 'HEAD'`）继续读取与维护 `.workbench/` 正式架构及锚定笔记。
   - **Overlay 层**：直接复用 `workbench_knowledge_files` 的唯一键 `(repo_key, line_ref, path)`，以每个活跃 Worktree 的分支标识 `line_ref = 'wb/<epicId8>-<nodeId>'` 写入增量符号变更摘要与临时边界状态，**不直接写入或污染主干 `.workbench/` 目录**。
   - 节点完成并通过 `handleNodeOutcome` 合并回主分支时，随 `reconcile(..., { trigger: 'line_merged' })` 清理该 `line_ref` 的 Overlay 缓存并将沉淀笔记归入主线。
2. **零 Token 跨 Worktree 碰撞雷达**：
   - 利用既有 `CodeAnalysisService.captureFileGraph` 与外部导出符号查询（`listFileExternalSymbols`），比较同一 Epic 下所有活跃 Worktree 的已改路径、`claimPaths` 与导出符号签名前后差分。
   - 一旦两个并发 Worktree 改到同一个被外部引用的导出符号、共享契约边界文件，或引入未声明的跨模块导入边，**确定性雷达**立即发出 `OverlayCollisionEvent`（不消耗 LLM Token，不做定时轮询）。
3. **两类知识分层与事件驱动 Advisor 纠偏**：
   - **实时共享契约笔记**：将关键接口契约挂在既有 `workbench_epics.contracts_json`（或当前 Epic 作用域），通过 `RoleContextProvider` 新增受控切片（如 `shared_contracts`，对 Reviewer 严格返回 `restricted`）实时投影给并发同级 Worker，实现**“代码物理隔离 + 契约语义实时共享”**（严禁开放 Worker ↔ Worker 自由群聊）。
   - **沉淀经验笔记**：开发过程中产生的理解/坑点随目标代码合入主干后再纳入主线 `.workbench/notes/`。
   - **事件驱动 Advisor 受控下行纠偏**：仅在碰撞雷达触发 `boundary_changed` / `contract_changed` / `worktree_merge_conflict` 时唤醒 Advisor，优先在现有 `epic_plan` 内扩展 `action: 'steer_node'`（复用既有 `interveneSafepoint`，不增加工具总数，仍守住 10 项预算）对受影响同级 Worker 定向发送 `steer` 纠偏指令。

### 7.2 `feat/scribe-semantic-invalidation`：符号指纹 + 1-hop 传播与 Scribe 语义失效批处理

#### 核心要解决的问题
当前 `reconcile-ops.ts` 与 `doc-linter.ts` 以 `basisHashes`（依据文件整文件 Git SHA-1 blob OID）作为唯一漂移判据：
- 修改源码内部几行局部逻辑或注释但未改变任何导出签名时，同样会将关联笔记标为 `needs_verification`（假阳性告警）；
- 一旦涉及行为约定变化或跨文件调用影响，单靠确定性哈希对比无法判断哪些笔记真正语义过期、哪些需要改写结论或归档；同时必须避免按每次文件修改或每个小节点频繁唤醒 Scribe，导致 Token 与延迟浪费。

#### 三层节拍与两阶段演进设计
1. **第一阶段：零 Token 常驻记账 + 符号指纹预筛 + 1-hop 传播**：
   - **符号/声明级指纹**：在 `code-analysis` 扩展声明指纹提取函数，对笔记 `anchor` 与 `basisFiles` 关联符号提取稳定的声明摘要/指纹（存入 `workbench_code_files.facts_json` 或笔记索引 `meta_json`）。
   - **降噪分流**：当文件整文件 `blob_sha` 发生变化但关联声明签名集合未改变时，降级标记为轻量级实现改动（不直接作为高优阻塞漂移）。
   - **1-hop Import 传播**：当被依赖文件（exporter）的导出签名发生破坏性变更时，沿 `ProjectFileGraphV1` 导入边仅向相邻依赖方传播 **1 跳**，筛选出直接引用该边界的相邻模块笔记，与本文件命中笔记共同记入**疑似漂移账本（Suspect Notes）**（**只记账、不立刻调 LLM**）。
2. **节点内实时解释：直接复用 Worker 热上下文**：
   - 通过任务图节点验收规程与 Worker Skill，要求修改了接口或模块边界的 Worker 在节点收尾前趁上下文最热顺手调用 `note_record` 补记变更说明与坑点（默认 `trustState: 'observed'`），实现零额外 Agent 启动开销的实时语义解释。
3. **第二阶段：阶段收口 / Pre-PR 批量唤醒 Scribe 裁定**：
   - **收紧触发时机**：禁止每次源码改动、每个普通小节点结算或空闲轮询高频唤醒 Scribe；仅在 **Epic 阶段收口（Phase 完成 / `epic_completed`）、Pre-PR 门禁前置核验、或 Suspect / `observed` 积压超过阈值（及高优契约破坏）** 时按需触发（Secretary 彻底不审细粒度笔记，仅在阶段切换时帮人提供下一阶段方向选项）。
   - **紧凑批次组装**：按单批不超过 `16 KiB` 组装 `{ changedDiffSummary, symbolSignatureDelta, suspectNotes[], observedDrafts[] }` 交给 Scribe Agent。
   - **复用既有维护工具闭环**：Scribe 仅通过既有 `graph_maintain` 与 `note_record` 作出三类精确动作：
     1. 语义仍成立 → `graph_maintain(action: 'verify_note')` 刷新基线并将 `observed` 升级为 `verified`；
     2. 契约或实现逻辑变化 → `note_record` 修订或新建并通过 `supersedes` 链接旧笔记；
     3. 职责或符号已废弃 → `graph_maintain(action: 'archive_note')` 归档清理。

---

## 8. 核心源码索引

- **SQLite Schema 与知识编解码**：[schema.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/schema.ts)、[codec.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/codec.ts)、[service-types.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/service-types.ts)
- **架构图构建、对比、对账与体检**：[architecture-bootstrap.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/architecture-bootstrap.ts)、[architecture-ops.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/architecture-ops.ts)、[formal-diff.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/formal-diff.ts)、[reconcile-ops.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/reconcile-ops.ts)、[reconcile-scheduler.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/reconcile-scheduler.ts)、[doc-linter.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/doc-linter.ts)、[semantic-links-ops.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/semantic-links-ops.ts)、[query-ops.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/query-ops.ts)、[anchor.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/anchor.ts)
- **上下文投影与知识图谱工具**：[context-projection.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/context-projection.ts)、[tools.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/tools.ts)、[index.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-graph/src/index.ts)
- **静态分析与 Tree Probe**：[service-types.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/code-analysis/src/service-types.ts)、[tree-probe.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/code-analysis/src/tree-probe.ts)、[tools.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/code-analysis/src/tools.ts)
- **任务图、调度、Worktree 与角色预设**：[epic-service.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/epic-service.ts)、[dispatcher.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/dispatcher.ts)、[worktree-manager.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/worktree-manager.ts)、[presets.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/presets.ts)、[role-skills.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/role-skills.ts)、[interaction.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/interaction.ts)、[tools.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/tools.ts)、[index.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/roles-epic/src/index.ts)
- **质量门禁、双轴归约与 Reviewer 守卫**：[gate-service.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/quality-gate/src/gate-service.ts)、[status-reducer.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/quality-gate/src/status-reducer.ts)、[index.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/quality-gate/src/index.ts)
- **UI 投影与 SSE 实时推送**：[project-architecture.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-ui/src/adapter/project-architecture.ts)、[project-tasks.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-ui/src/adapter/project-tasks.ts)、[trace-exporter.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-ui/src/trace-exporter.ts)、[sse.ts](file:///home/hyh001/projects/agent-platform/dsh-workbench/packages/workbench-ui/src/sse.ts)
