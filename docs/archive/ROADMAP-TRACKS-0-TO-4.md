# [已归档] `dsh-workbench` 历史演进路线图：Track 0 与 Tracks 1–4

> [!NOTE]
> **归档说明**：本文保留的是 M1–M5 之后、Track 0 与 Tracks 1–4 的历史设计与执行规划快照（均已完整实现并合入 `main`）。
> - 查看**当下 5 包实际能力对齐清单与下一阶段思考草案**：[../ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)
> - 查看**现行全系统架构白皮书与 6 表 DDL 真源**：[../ARCHITECTURE.md](../ARCHITECTURE.md)

---

# `dsh-workbench` 下一阶段演进路线图与 Swarm 协作设计（Next-Phase Roadmap）

> **相关文档**：[PRODUCT.md](../PRODUCT.md)（产品原则与体验红线） · [ARCHITECTURE.md](../ARCHITECTURE.md)（DSH 契约与扩展点） · [ARCH-AND-TASK-GRAPH-DESIGN.md](../ARCH-AND-TASK-GRAPH-DESIGN.md)（双图技术设计全解）
>
> **基线状态**：`main`（`788e12c`：已包含 M1–M5、Track 0、Tracks 1–4、可移植性收口、UI Polish / D10 分层布局、Phase 5A P0-1~P0-4 与 DSH `0.2.3-alpha.4` 升级，5 包 **239** 单测 + **3** E2E 全通过）
>
> **核心约束**：**SQLite 严格维持 6 张表（`schema v3`）**；**严禁修改 `refs/` 目录源码**；**所有新增 TypeScript 代码与测试使用中文注释**；**所有 Node/pnpm 验证命令使用 Node 24（含 `node:sqlite`）**。

---

## 当前开发进度与待办总表（Living Plan — 防走丢清单）

> 无论正在审阅文档、修改文风还是暂停切换分支，看这一张表就能立刻接上“当前做到哪了、下一步该干啥”。
>
> **分支与包联动命名规范**：统一采用 `<type>/<pkg-scope>-<topic>` 格式（`ca` = `code-analysis` · `graph` = `workbench-graph` · `epic` = `roles-epic` · `gate` = `quality-gate` · `ui` = `workbench-ui` · `host` = DSH Host/全栈），从分支名即可一眼看出改了哪些大模块。

### 已完成基线
- [x] `main`（`4c5e0df`）：M1–M5 五包底座落地；Worktree 重启恢复与缺失目录 Fail-Closed 修复（`roles-epic`）；`lines/archived` 真实分页与 `unavailable` 诚实态修复（`workbench-ui`）；[PRODUCT.md](../PRODUCT.md) 与 [ARCH-AND-TASK-GRAPH-DESIGN.md](../ARCH-AND-TASK-GRAPH-DESIGN.md) 初版落地。
- [x] 仓外 `../.eval-bench/`：修复 `cordis.patch.yml` 路径查找（Fail-Fast）与 A/B 单变量对照提示，11/11 tests 通过。

### Track 0：基线已封版（已提交至 `main`）
- [x] **语义层容量与动态上下文**：`MAX_ROLE_CONTEXT_TOTAL_BYTES` 提升至 `12 KiB` 并改为注水式动态重分配；P2 阈值放宽为单模块 `12` 条 / `16 KiB`、`observed` `16` 条；5 包单测 **83/83 通过**。
- [x] **4 层 Repo Harness + 活 `.workbench/` 自举**：更新 [AGENTS.md](../../AGENTS.md)、[RUNBOOK.md](../RUNBOOK.md)、7 条真实示范笔记（含 2 条 `code-analysis` 引擎选型与工具钩子维护注记），并通过 `lintKnowledge`（`clean`）。
- [x] **模块导读与文风打磨**：已按“做什么/为什么 → 内部数据结构 → 对外与联动 → 标准主线与因果行为（末尾归纳不变量）”统一重写 5 篇 [modules/*.md](../modules/workbench-graph.md) 与 [CODE-WALKTHROUGH.md](../CODE-WALKTHROUGH.md)，底层细节收口到 `ARCHITECTURE.md` §4.3 与 `.workbench/notes/`，全库补齐 19 张 Mermaid 图解。
- [x] **顶层架构文档收口（方案 A）**：已将 [ARCHITECTURE.md](../ARCHITECTURE.md) 升级为唯一全系统白皮书 + 6 表 DDL 唯一真源 + 「核心工程巧思与技术选型」；将 [ARCH-AND-TASK-GRAPH-DESIGN.md](../ARCH-AND-TASK-GRAPH-DESIGN.md) 瘦身为跨包双图联动专题，并清理重复 DDL 与未落地第 7 章草案。
- [x] **提交 Track 0 基线**：已于 `main` 提交封版基线，并切出 Track 1 特性分支 `feat/graph-epic-ui-worktree-overlay` 准备开始功能开发。

### Track 1–4：后续特性开发队列（按顺序/契约并行推进）
- [x] **Track 1 — `feat/graph-epic-ui-worktree-overlay`（已完成并合入本地 `main`｜涉及 `code-analysis` / `workbench-graph` / `roles-epic` / `workbench-ui`）**：`1 Base + N Worktree Overlays`（零新表）、M1 `FileGraphLruCache`/`ExternalFileFactCache`/增量构图与轻量 Git 探针、零 Token 导出符号碰撞雷达、`shared_contracts` 切片、`epic_plan(steer_node)` 与 UI Overlay/决策卡高亮；经 `gpt-6.2-astra` 6 轮复核签核，5 包 **104/104 单测通过**、`lintKnowledge clean`（详见第 2 章）。
- [x] **Track 2 — `feat/ca-graph-epic-scribe-invalidation`（已完成并合入本地 `main`｜涉及 `code-analysis` / `workbench-graph` / `quality-gate` / `roles-epic` / `workbench-ui`）**：TS/Python 声明级签名指纹（`computeSymbolSignatureMap`）+ `surf1:` 压缩 + 0/1-hop Suspect 账本（含 `git cat-file --batch` 可二分拆批与 Fail-Closed 兜底）+ 阶段收口 / Pre-PR Worktree 分离 `<= 16 KiB` Scribe 批整理 + `Reviewer` `.workbench/` 读取前物理屏障；经 `gpt-6.2-astra` 终审并闭合全部 P1，5 包 **115/115 单测通过**、`lintKnowledge clean`（详见第 3 章）。
- [x] **Track 3 — `feat/host-gate-dsh-e2e`（已完成并合入本地 `main`｜涉及 `package.json#test:e2e` / `tests/e2e` / 仓外 `../.eval-bench`）**：新增真实 `dsh` Host CLI 端到端套件（`pnpm test:e2e` **3/3 通过**）：`--dump-config` 发现全部 5 插件、真实 `dsh --profile web` `/workbench` HTML/API/`SSE ready`/403 安全边界与干净退出、动态加载 5 个 `dist/index.js` 共用 `orchestrator.store.db` 验证 `tools/pre-execute` / `tools.guard` / `skills` 隔离与严格 6 张 `workbench_*` 表；同步修正 `../.eval-bench` 适配 `dsh 0.2.1-rc.3` CLI 参数（**11/11 单测通过**；注：当前环境未配置 `DEEPSEEK_API_KEY`，`.eval-bench --runner dsh` 真人模型 A/B 待注入密钥后可一键运行）；经 `gpt-6.2-astra` 2 轮复审 `APPROVED`（详见第 4 章）。
- [x] **Track 4 — `feat/graph-ui-memory-skill-loop`（已完成并合入本地 `main`｜涉及 `workbench-graph` / `workbench-ui` / `roles-epic`）**：实现 SQLite FTS5 + RRF(`k=60`) 混合 `KnowledgeMemorySource`（严格双显式 Reviewer 隔离与分页 Fail-Closed）、`recordEpicReflection` `kind=reflection` 反思笔记、Eval-to-Skill 审批卡片与 `/proc/self/fd`+`O_NOFOLLOW` 原子落盘 `.workbench/skills/`、DSH 历史归档会话源（替换 `withoutArchivedAt` 的 `unavailable`），5 包 **120/120** 单测（`code-analysis` 24、`workbench-graph` 49、`quality-gate` 12、`roles-epic` 22、`workbench-ui` 13）+ **3/3** E2E 全通过，经 `gpt-6.2-astra` 5 轮复审 `APPROVED`（详见第 5 章）。

### Track 4 之后已合入 `main`（`788e12c`）的稳定性、性能与宿主升级基线
- [x] **`feat/dist-portability`（`8d44fc8`）**：移除宿主机硬编码路径，补齐 `package.json#files` 发布白名单与 `code-analysis` `workspace/runtime-paths.ts` 跨平台探测（`code-analysis` 升至 31 单测）。
- [x] **`feat/ui-polish-and-e2e-matrix`（`c1730de`）& `feat/arch-d10-layered-layout`（`825e2ca`）**：落地 `2560×1440` UI E2E 审计矩阵（[UI-E2E-TEST-MATRIX.md](../UI-E2E-TEST-MATRIX.md)），修复设置页单位、注记身份、`/workbench/favicon.ico` 与 D10 观测边模块聚合/分层画布自适应布局。
- [x] **`feat/phase5a-p0-correctness`（`dadc8f8`）& `feat/phase5a-p0-perf`（`d791064`）**：落地 `archived-session-read.ts` 同 fd `fstat` 边界安全读取、`setBaseCommitOidIfUnset` WAL 原子持久化与 `getWorktreeLaunchFailureDiagnostic`、以及 `workbench-graph` SQL 下推分页 / 单次 `stmt.iterate()` / `wb_scope_hash` 等 UDF 与增量范围版本缓存（`projection-sql.ts`、`sqlite-hash.ts`、`note-helpers.ts`）。
- [x] **`feat/dsh-0.2.3-upgrade`（`788e12c`）**：升级至 `engines.dsh: "^0.2.3-alpha.1"`（实测 `@deepseek-ai/dsh@0.2.3-alpha.4`、`cordis 4.2.0-alpha.3`、`schemastery 3.20.0-alpha.3`，peerDeps 兼容 `4.0.5-alpha.1` / `3.18.5-alpha.1`）；新增 DSH `0.2.3` `.segments/sessions.sqlite`（`sessions` + `cold_segments`）只读归档回退与 host-webserver 跨站 `403` 纯文本 `'forbidden'` 适配；当前全仓 **239 单测**（`31+95+12+42+59`）+ **3 E2E** 全通过。

---

## 0. 全局架构原则：确定性代码层 vs LLM Agent 层

经过 M1–M5 的落地与多轮审查加固，`dsh-workbench` 确立如下分层与低噪音节拍红线，后续 4 个特性分支均严格遵守：

| 层次 | 承担主体 | 负责能力 | 禁止事项 |
| :--- | :--- | :--- | :--- |
| **确定性基础设施层** | TypeScript 服务 + Git / SQLite / Tree Probe | 零 Token 状态观测（`captureWorktreeTreeOid`、隔离临时对象库 diff-tree）、文件/导入拓扑图捕获、符号与声明签名提取、Worktree 隔离与重启合并保护、严格 6 表存储、测试/构建/不变量门禁、Reviewer `.workbench/` 四层盲审隔离 | **严禁**编写脆弱的 shell 命令文本语法解析器；**严禁**在确定性层臆断语义是否失效 |
| **模型推理层（Agent）** | Secretary / Advisor / Scribe / Worker / Reviewer | 节点内 Worker 热上下文实时记录 `observed` 修改解释；Advisor 拆解 DAG、制定契约并在碰撞时受控下行纠偏；Scribe 在**阶段收口 / Pre-PR** 批处理核验语义笔记与深化模块结构；Secretary 仅在阶段切换做方案对齐；Reviewer 盲审源码 | **严禁**按每次改文件或每个小节点高频唤醒 Scribe/Secretary；**严禁**开放 Worker 间自由群聊或无节制全仓扫描 |

### 三层低噪音语义维护节拍（红线约定）
1. **零 Token 常驻记账**：确定性扫描仅维护 Suspect 漂移账本与跨 Worktree 导出符号碰撞状态，**不立刻拉起 LLM**。
2. **节点内实时解释（直接复用 Worker 热上下文）**：Worker 改完代码时，由任务图节点规程引导其顺手用 `note_record` 补充所触达模块/接口的修改解释（默认 `trustState: 'observed'`），实现零额外会话启动开销的实时说明。
3. **阶段收口批处理（按需唤醒 Scribe / Secretary）**：仅在 **Epic 阶段收口（Phase 完成 / `epic_completed`）、Pre-PR 门禁前置核验、或 Suspect/`observed` 积压超过阈值（及高优契约破坏）** 时，才将 `<= 16 KiB` 紧凑批次一次性交给 Scribe 核验转 `verified` 并整理模块结构；Secretary 仅在阶段告一段落、准备开启下一阶段时提供 2–3 个方向方案，不逐条审笔记。

### 既有 SQLite Schema（6 张逻辑表，红线不可突破）
1. `workbench_knowledge_files` — `UNIQUE (repo_key, line_ref, path)`（多分支/多 worktree 叠加层复用 `line_ref`，**不增表**）
2. `workbench_notes_fts` — FTS5（`trigram` 分词）
3. `workbench_arch_snapshots` — 架构与 Formal Diff 快照
4. `workbench_epics` — Epic DAG、阶段与契约（含 `contracts_json`）
5. `workbench_gate_runs` — 门禁验证链与权威 `evidence_json`（含 `unknownCallReview`）
6. `workbench_code_files` — 静态符号/导入导出事实缓存

---

## 1. 特性分支规划与开发顺序

```mermaid
flowchart LR
  MAIN["main (4c5e0df)\nM1-M5 + 3项稳定性加固"] --> T0["Track 0 (当前收尾)\n12 KiB 上下文 + 文档/Harness + L2 笔记"]
  T0 --> B1["Branch 1: feat/graph-epic-ui-worktree-overlay\n(workbench-graph + roles-epic + workbench-ui + ca雷达)"]
  B1 --> B2["Branch 2: feat/ca-graph-epic-scribe-invalidation\n(code-analysis + workbench-graph + roles-epic)"]
  B1 --> B3["Branch 3: feat/host-gate-dsh-e2e\n(DSH Host + quality-gate + .eval-bench A/B)"]
  B2 --> B4["Branch 4: feat/graph-ui-memory-skill-loop\n(workbench-graph + workbench-ui)"]
  B3 --> B4
```

按依赖关系建议依次或契约先行并行推进以下 4 条 `<type>/<pkg-scope>-<topic>` 分支：

1. `feat/graph-epic-ui-worktree-overlay` — **1 Base + N Worktree 架构叠加层与事件驱动语义协作**
2. `feat/ca-graph-epic-scribe-invalidation` — **符号指纹 + 1-hop 传播与 Scribe 语义失效批处理**
3. `feat/host-gate-dsh-e2e` — **真实 DSH Host（`dsh` CLI + `cordis.patch.yml`）端到端集成测试**
4. `feat/graph-ui-memory-skill-loop` — **`KnowledgeMemorySource` 记忆融合、周期反思与 Eval-to-Skill 闭环**

---

## 2. Branch 1：`feat/graph-epic-ui-worktree-overlay`

### 2.1 目标与核心问题
多 Worker 在各自独立的 `git worktree`（`wb/<id>`）内并发修改代码时：
- **禁止**让多个并发写 Worker 共享同一个物理工作区（否则会破坏编译、单测、Git 暂存与回滚原子性）。
- **必须**解决信息孤岛冲突：A Worker 在 Worktree-A 修改公共导出签名或架构边界时，B Worker 在 Worktree-B 如何零轮询地感知并避免无用功或语义冲突。

### 2.2 架构设计：1 Base + N Overlays + 共享契约笔记

```mermaid
flowchart TB
  MAIN["main (Base 层 .workbench/)\nline_ref = 'HEAD'"] -->|"派发隔离分支"| WTA["Worktree A (wb/<epic>-nodeA)"]
  MAIN -->|"派发隔离分支"| WTN["Worktree B (wb/<epic>-nodeB)"]
  WTA -->|"增量符号/边界 -> line_ref Overlay"| OV["workbench_knowledge_files\n(1 Base + N Overlays, 零新表)"]
  WTN -->|"增量符号/边界 -> line_ref Overlay"| OV
  WTA -->|"改动已导出符号"| RADAR["零 Token 碰撞雷达\n(code-analysis captureFileGraph + externalSymbols)"]
  WTN -->|"改动已导出符号"| RADAR
  RADAR -->|"OverlayCollisionEvent"| ADV["Advisor: epic_plan(steer_node)"]
  CONTRACTS["contracts_json + shared_contracts 切片\n(仅非 Reviewer 实时可见)"] -.->|"受控语义同步"| WTA
  CONTRACTS -.->|"受控语义同步"| WTN
  ADV -->|"steer 纠偏"| WTN
  WTA -->|"mergeWorktree + line_merged 清理 Overlay"| MAIN
```

1. **数据落点（零新表）**：
   - **Base 层**：主工作线（`line_ref = 'HEAD'` 或主分支名）保存在 `workbench_knowledge_files` 与 `.workbench/architecture.json` + `.workbench/modules/*.json`。
   - **Overlay 层**：每个活跃 Worktree（`lineRef = 'wb/<epicPrefix>-<nodeId>'`）的增量符号变化、临时接口变更与状态摘要通过既有 `line_ref` 维度写入 `workbench_knowledge_files`（或进程内只读叠加投影），**不直接污染主工作线 `.workbench/` 文件**；在 `handleNodeOutcome` 合并主干后随 `reconcile(..., { trigger: 'line_merged' })` 清理 Overlay 视图并将沉淀笔记归入主线。
2. **零 Token 跨 Worktree 碰撞雷达**：
   - 基于 `CodeAnalysisService.captureFileGraph` 与 `listFileExternalSymbols`，对比各活跃 Worktree 的已改文件路径、修改到的被外部引用导出符号（exported symbols）及 `claimPaths` 归属模块。
   - **确定性雷达事件**（不消耗模型 Token）：当检测到两个并发 Worktree 修改同一导出符号、同一接口边界文件或存在未声明跨模块边时，触发 `OverlayCollisionEvent`。
3. **两类知识分层、受控通信与事件驱动 Advisor 纠偏**：
   - **共享契约笔记（Contract Notes，实时共享）**：`kind: 'contract'` / `note_record` 挂在 `workbench_epics.contracts_json` 或当前 Epic `line_ref`，通过 `RoleContextProvider` 实时投影到同一 Epic 下所有并发 Worker（不含 Reviewer），实现**代码物理隔离 + 契约语义实时共享**（**禁止开放 Worker ↔ Worker 自由群聊**）。
   - **沉淀/经验笔记（结算入主线）**：节点完成并合入主分支后随目标代码一同进入主线 `.workbench/notes/`。
   - **受控下行纠偏与角色 Skill 协议**：Advisor 下行纠偏优先在现有 `epic_plan` 内扩展 `action: 'steer_node'`（复用 `interveneSafepoint`，**不增加工具数量，仍守住 `<= 10` 预算**）；仅在碰撞雷达触发 `boundary_changed` / `contract_changed` / `worktree_merge_conflict` 时唤醒 Advisor 定向 `steer` 受影响 Worker。相关契约升级与协同规程直接写进现有 Worker Skill 与 Advisor Skill（不单独拆分通信 Skill）。

### 2.3 核心接口与涉及文件
- `packages/workbench-graph/src/`：
  - 新增 `overlay-ops.ts`（或扩展 `architecture-ops.ts`、`context-projection.ts`）：`projectWorktreeOverlay`、`detectOverlayCollisions`、`publishSharedContractNote`。
  - `service.ts`：暴露 Overlay 查询与清理方法；扩展 `ContextSlice` 支持 `shared_contracts`（仅非 Reviewer 角色切片）。
- `packages/roles-epic/src/`：
  - `dispatcher.ts`：在 `dispatchRunnable` 与 `handleNodeOutcome` 间挂接 Worktree 碰撞雷达检查与 `OverlayCollisionEvent` 广播，连接冲突时触发 Advisor 边界协调。
  - `tools.ts` & `role-skills.ts`：`epic_plan` 新增 `steer_node` 封装 `interveneSafepoint`；补充 Worker/Advisor 任务图协同规程。
  - `epic-service.ts`：维护 `workbench_epics.contracts_json` 读写与版本递进。
- `packages/workbench-ui/src/`：
  - `adapter/project-architecture.ts`、`adapter/routes-architecture.ts`：在 `/workbench/architecture` 与 `goals/overlap-gates` 返回活跃 Worktree Overlay 叠加高亮与碰撞提示。

### 2.4 并行 Swarm Worker 切片建议
- **Worker-A（Graph Overlay + 共享契约投影）**：负责 `packages/workbench-graph/src/overlay-ops.ts`、`context-projection.ts`、`service.ts` 及对应单测。
- **Worker-B（Dispatcher 碰撞雷达与 `steer_node` / Skill 规程）**：负责 `packages/roles-epic/src/dispatcher.ts`、`epic-service.ts`、`tools.ts`、`role-skills.ts`、`worktree-manager.ts` 扩展及测试（遵循与 Worker-A 事先锁定的接口签名）。
- **Worker-C（UI Adapter Overlay 视图聚合）**：负责 `packages/workbench-ui/src/adapter/project-architecture.ts`、`routes-architecture.ts`、`routes-goals-tasks.ts`。
- **Reviewer / Verifier（只读隔离审查与全量回归）**：核查 6 表红线、Reviewer 隔离零泄露与并发碰撞复现用例。

### 2.5 验收标准
- 两个并发 Worktree 修改同一外部被引用导出符号时，确定性碰撞雷达 **100% 检出**并触发一次 `OverlayCollisionEvent`（非定时轮询）；Advisor 经 `epic_plan(steer_node)` → `interveneSafepoint` 仅向受影响 Worker 发送纠偏消息。
- 合并完成后，`wb/<id>` 的 Overlay 临时键被清理且无残留污染 `main` `.workbench/`；Reviewer 访问 `RoleContextProvider` / `graph_look` 依旧被完全阻断。

---

## 3. Branch 2：`feat/ca-graph-epic-scribe-invalidation`

### 3.1 目标与核心问题
当前 M2 知识漂移检测（`reconcile-ops.ts`）以整文件 `blobSha` 对比作为唯一依据：
- 修改源码中一个注释或函数体内部两行不涉及导出签名的实现，也会将引用该文件的笔记全部标记为 `needs_verification`（假阳性漂移）。
- 如果在每次文件修改或每个小节点结束时高频唤醒 Scribe 或 Secretary 逐条审查，会导致 Token 与延迟暴涨；且刚改完代码的 Worker 本身拥有最热的上下文。因此应采用 **“零 Token 常驻记账 + 节点内 Worker 热上下文顺手写 `observed` + 阶段收口/Pre-PR 时 Scribe 按 `<= 16 KiB` 批次一次整理”**。

### 3.2 架构设计：符号指纹预筛 + 1-hop 记账 + 节点内解释 + 阶段收口 Scribe 批裁定
1. **第一阶段（确定性常驻记账 — 零 LLM Token）**：
   - **符号/声明指纹（Symbol Digest）**：利用 `CodeAnalysisService.querySymbols` / `listFileExternalSymbols` 对笔记 `anchor` 与 `basisPaths` 提取声明级摘要（符号名、kind、一行签名、起止行哈希/AST 结构指纹）缓存入 `workbench_code_files.facts_json` 或笔记 `meta_json`。
   - 若文件 `blobSha` 变化但相关声明签名集合完全一致，降级记录为轻量 `impl_only_changed`，避免误报阻塞。
   - **1-hop Import 传播**：当被依赖文件（exporter）的导出符号签名发生破坏性变更时，沿 `ProjectFileGraphV1` 仅向前/向后传播 **1 跳**，将本文件及直接依赖方命中的笔记登记进**疑似漂移账本（Suspect Notes）**，**仅记账不立刻拉起 LLM**。
2. **节点内实时解释（直接复用 Worker 热上下文，零额外 Agent 启动）**：
   - 在任务图节点 `acceptanceCriteria` 与 Worker Skill 中引导刚改完代码的 Worker 在节点收尾前顺手调用 `note_record`，针对本次触达的模块/接口补充修改说明或坑点更新（自动标注 `trustState: 'observed'`）。
3. **第二阶段（阶段收口 / Pre-PR 按需唤醒 Scribe 批处理）**：
   - **收紧触发时机（严禁高频逐条救火）**：**去掉**按单次源码改动、每个普通小节点 `node_settled` 或高频空闲轮询自动唤醒 Scribe 的触发；仅在以下收敛点按需拉起：
     1. **阶段收口**：Epic Phase 完成或 `epic_completed`（开发告一段落、准备整理进入下一阶段）；
     2. **Pre-PR 门禁前置核验**；
     3. **积压/高危阈值命中**：Suspect 或未核验 `observed` 草稿超过阈值，或出现 P0/高优契约破坏。
     - （Secretary 彻底不审核细粒度笔记，仅在阶段切换时帮人总结并给出下一阶段 2–3 个方向方案。）
   - **紧凑上下文拼装**：按单次 `<= 16 KiB` 预算组装 `{ changedDiffSummary, symbolSignatureDelta, suspectNotes[], observedDrafts[] }` 批次，交由 Scribe Agent（使用既有 `note_record`、`graph_maintain(verify_note | archive_note | deepen_architecture)` 工具）一次性集中整理：
     - 结论仍成立 → `verify_note` 刷新基线并将 `observed` 升级为 `verified`；
     - 契约/行为变化 → `note_record` 改写并建立 `supersedes` 链路；
     - 符号或职责已消亡 → `archive_note`；
     - 模块边界膨胀 → 按需深化子模块，为下一阶段清地基。

### 3.3 核心接口与涉及文件
- `packages/code-analysis/src/`：`symbol-query.ts` / `external-symbols.ts` 补充导出声明指纹生成函数 `computeSymbolSignatureMap`。
- `packages/workbench-graph/src/`: `reconcile-ops.ts`、`note-helpers.ts`、`lint-ops.ts` 升级漂移判定、Suspect 账本与 1-hop 疑似筛选，新增 `buildScribeInvalidationBatch(workspaceRoot, opts)`。
- `packages/roles-epic/src/`: `role-skills.ts`（更新 Worker 节点内热上下文顺手记录 `observed` 规程 + Scribe 阶段收口批处理规程）与 `dispatcher.ts`（仅在阶段收口 / Pre-PR / 阈值命中时按需触发 Scribe 批次，不对普通小改动高频唤醒）。

### 3.4 并行 Swarm Worker 切片建议
- **Worker-A（CodeAnalysis 符号指纹计算）**：`packages/code-analysis/src/` 添加 TS/Python 声明级签名稳定哈希与单测。
- **Worker-B（Graph 1-hop 传播、Suspect 账本与紧凑批次组装）**：`packages/workbench-graph/src/reconcile-ops.ts`、`lint-ops.ts`、`note-helpers.ts`。
- **Worker-C（节点内 Worker Skill 自解释规程 + 阶段收口/Pre-PR 批次触发接线）**：`packages/roles-epic/src/` + `packages/workbench-ui/src/adapter/project-decisions.ts` 展示 Suspect/收口批次来源。

### 3.5 验收标准
- 仅修改内部实现或注释（未改变导出签名）时，对应 `note` 不再错误升级为强阻塞失效；普通小改动与单节点结束不额外唤醒 Scribe，仅零 Token 更新 Suspect 账本。
- 修改导出函数参数或重命名导出符号时，确定性预筛精确命中本文件笔记与 1-hop 直接依赖方笔记；阶段收口 / Pre-PR 时生成的 Scribe 裁定批次体积严格 `<= 16 KiB` 并一次性完成核验与归档。

---

## 4. Branch 3：`feat/host-gate-dsh-e2e`

### 4.1 目标与核心问题
目前 `dsh-workbench` 的 5 包单测主要通过真实 `Cordis Context` 配合轻量端口验证；尚缺针对真实 **DSH Host 二进制 / CLI + `cordis.patch.yml` Bundle 加载流程** 的端到端集成测试，需要真实验证：
- Bundle 发现与 patch 叠加顺序（`$DSH_HOME`、`package.json#dsh.bundle.patch`）。
- 真实 `@deepseek-ai/dsh-tools` 注册、`tools/pre-execute` waterfall 链路、`tools.guard`、`SkillRegistry.registerProvider` 与 Reviewer 盲审隔离。
- 真实 `webServer.register({ kind: 'prefix', path: '/workbench', auth: 'anonymous' })`、`webserver/entry-url` 广播、以及真实浏览器打开路由与回环/Peer 鉴权。

### 4.2 架构设计
- 新建 `packages/dsh-host-e2e`（私有测试包，或独立 Vitest E2E 套件 `tests/e2e/dsh-host.e2e.test.ts`），严禁修改 `refs/deepseek-harness`。
- 启动参数严格采用 `DSH_HOME=<tmpdir>` 环境变量隔离（遵守 DSH `.env` 禁止 `DSH_*` 约定），必要时根据宿主机环境启用 `landlock` 沙箱探测并在可控标志下（或 `DSH_PERMISSION_MODE`）运行完整生命周期验证。
- 若 DSH WebServer 使用真实 HTTP loopback socket 测试：覆盖 `GET /workbench/`、`/workbench/api/real/core/bootstrap`、SSE `/workbench/api/real/core/changes`、POST `architecture/overview` 与非回环 IP 拒绝（403）。

### 4.3 并行 Swarm Worker 切片建议
- **Worker-A（Harness Boot + Patch 验证用例）**：搭建隔离 `$DSH_HOME` + `cordis.patch.yml` 启动脚手架与工具/Skill 隔离 E2E 用例。
- **Worker-B（WebServer HTTP/SSE + Pre-PR Gate 真实链路 E2E 用例）**：覆盖 `/workbench` 挂载、`tools/pre-execute` waterfall、K3 + unknown review 阻断与 SQLite 6 表校验。

### 4.4 验收标准
- 在无需手工介入且不修改 `refs/` 的前提下，一条 `pnpm test:e2e`（或对应 vitest 命令）即可完成真实 DSH Bundle 启动、插件加载、工具拦截、Web 前缀服务与干净退出（无僵尸子进程或残留临时目录）。

---

## 5. Branch 4：`feat/graph-ui-memory-skill-loop`

### 5.1 目标与核心问题
`workbench-graph/src/context-projection.ts` 已预留 `KnowledgeMemorySource` 接口与 `registerMemorySource` 扩展点，M5-D 已实现 `trace-exporter.ts` 的 `exportEpicEvalBundle` 与 `EvalSkillCandidate` 结构化提取。本阶段将打通“跨会话记忆检索 + 周期反思 + Eval-to-Skill 进化闭环”：

### 5.2 架构设计
1. **`KnowledgeMemorySource` 外部记忆/向量融合**：
   - 基于既有 `workbench_notes_fts`（FTS5 trigram）构建内置 `FtsKnowledgeMemorySource`，同时支持注入可选外部向量检索适配器（RRF 混合重排 `score` 融合），通过 `RoleContextProvider` 注入到 Secretary/Advisor/Scribe/Worker（**Reviewer 严格屏蔽**）。
2. **周期反思摘要生成**：
   - 在 Epic 完成（`epic_completed`）或里程碑节点结算后，由 Scribe/Advisor 将零散验证失败、重叠冲突与契约调整归纳为带 `kind: 'reflection'` 的结构化 `.workbench/notes/` 笔记（受既有 6 表索引覆盖，不新增表）。
3. **Eval-to-Skill 自动候选 -> 人工审核写入 `.workbench/skills/`**：
   - 从 `exportEpicEvalBundle` 产出的 `skillCandidates` 经 `/workbench/decide` 生成“Skill 沉淀建议卡”；人拍板确认后写入 `<workspaceRoot>/.workbench/skills/<slug>.md`（符合 `loadWorkspaceSkillOverrides` 的渐进披露格式，下一轮自动以 `rank: 180` 生效，且对 Reviewer 隔离）。

### 5.3 核心文件与 Swarm 切片
- **Worker-A（混合记忆检索与 `KnowledgeMemorySource` 实现）**：`packages/workbench-graph/src/context-projection.ts`、`memory-source.ts`。
- **Worker-B（Eval-to-Skill 候选落地与决策写入）**：`packages/workbench-ui/src/trace-exporter.ts`、`adapter/project-decisions.ts`、`adapter/routes-requests-decisions.ts` + Skill 写入边界校验。
- **Worker-C（UI Decide/Done 面板展示 Skill 候选采纳闭环）**：`packages/workbench-ui/src/web/` 对应视图模型与组件测试。

### 5.4 验收标准
- `RoleContextProvider` 可融合 FTS 与外部记忆源结果，严格受限于切片预算且对 Reviewer 返回空；
- 用户在 Decide 批准一条 Eval Skill 候选后，`.workbench/skills/` 落盘合规 Skill 文件并可被非 Reviewer Worker 通过 `registerWorkbenchSkillProvider` 以 `rank: 180` 发现，同时对 Reviewer 不可见。

---

## 6. 日常 `/swarm` 协作纪律与基线检查命令

### Swarm 协作启动约定
1. **单写分支、契约先行**：每条特性分支启动 `/swarm` 时，Coordinator 先向各 Worker 明确各自专属目录与冻结接口类型（避免多 Worker 编辑同一核心文件造成合并冲突）。
2. **写作者隔离**：同时编辑代码/运行的 Worker 务必使用 `workspace: "share"`；仅做调研和最终审查的只读 Reviewer / Verifier 使用默认 `inherit`。
3. **收敛门禁**：合并全部 Worker 改动前，必须在主工作区执行完整 4 连验证：

```bash
# 确保 node -v 为 Node 24（或 >= 22.19，需具备内置 node:sqlite）
pnpm -r build && pnpm -r typecheck
for pkg in code-analysis workbench-graph quality-gate roles-epic workbench-ui; do
  pnpm --dir "packages/$pkg" test
done
git diff --check
```
