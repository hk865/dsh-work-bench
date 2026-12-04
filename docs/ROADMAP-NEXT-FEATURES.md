# `dsh-workbench` 下一阶段演进路线图与 Swarm 协作设计（Next-Phase Roadmap）

> **相关文档**：[PRODUCT.md](PRODUCT.md)（产品原则与体验红线） · [ARCHITECTURE.md](ARCHITECTURE.md)（DSH 契约与扩展点） · [ARCH-AND-TASK-GRAPH-DESIGN.md](ARCH-AND-TASK-GRAPH-DESIGN.md)（双图技术设计全解）
>
> **基线状态**：`main`（已包含 M1–M5 落地及三项稳定性加固：`.eval-bench` A/B 单变量与 `cordis.patch.yml` Fail-Fast、Worktree 重启恢复 Fail-Closed、`lines/archived` 真实分页与 `unavailable` 语义）
>
> **核心约束**：**SQLite 严格维持 6 张表（`schema v3`）**；**严禁修改 `refs/` 目录源码**；**所有新增 TypeScript 代码与测试使用中文注释**；**所有 Node/pnpm 验证命令使用 Node 24（含 `node:sqlite`）**。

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

按依赖关系建议依次或契约先行并行推进以下 4 条 `<type>/<topic>` 分支：

1. `feat/worktree-arch-overlay` — **1 Base + N Worktree 架构叠加层与事件驱动语义协作**
2. `feat/scribe-semantic-invalidation` — **符号指纹 + 1-hop 传播与 Scribe 语义失效批处理**
3. `feat/dsh-host-e2e` — **真实 DSH Host（`dsh` CLI + `cordis.patch.yml`）端到端集成测试**
4. `feat/memory-knowledge-integration` — **`KnowledgeMemorySource` 记忆融合、周期反思与 Eval-to-Skill 闭环**

---

## 2. Branch 1：`feat/worktree-arch-overlay`

### 2.1 目标与核心问题
多 Worker 在各自独立的 `git worktree`（`wb/<id>`）内并发修改代码时：
- **禁止**让多个并发写 Worker 共享同一个物理工作区（否则会破坏编译、单测、Git 暂存与回滚原子性）。
- **必须**解决信息孤岛冲突：A Worker 在 Worktree-A 修改公共导出签名或架构边界时，B Worker 在 Worktree-B 如何零轮询地感知并避免无用功或语义冲突。

### 2.2 架构设计：1 Base + N Overlays + 共享契约笔记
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

## 3. Branch 2：`feat/scribe-semantic-invalidation`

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

## 4. Branch 3：`feat/dsh-host-e2e`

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

## 5. Branch 4：`feat/memory-knowledge-integration`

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
export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
pnpm -r build && pnpm -r typecheck
for pkg in code-analysis workbench-graph quality-gate roles-epic workbench-ui; do
  pnpm --dir "packages/$pkg" test
done
git diff --check
```
