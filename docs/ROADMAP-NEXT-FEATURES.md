# `dsh-workbench` 当前模块能力对齐与下一阶段演进草案

> **相关文档**：[PRODUCT.md](PRODUCT.md)（产品愿景与核心骨架，暂保持冻结） · [ARCHITECTURE.md](ARCHITECTURE.md)（全系统架构与 6 表 DDL 真源） · [ARCH-AND-TASK-GRAPH-DESIGN.md](ARCH-AND-TASK-GRAPH-DESIGN.md)（双图联动专题） · [archive/ROADMAP-TRACKS-0-TO-4.md](archive/ROADMAP-TRACKS-0-TO-4.md)（Track 0–4 历史规划归档）
>
> **当前基线**：`main@788e12c` + 本地工作区 `workbench-graph` 新鲜度/统一 `basisFiles` 判定/安全读修复/SQL 下推加固与文档同步（5 包 **247** 单测 `31+103+12+42+59` + **3** E2E = **250** 全通过，SQLite `schema v3` 严格 **6** 张表）
>
> **阅读边界声明**：本文第一部分列出**当下各模块已验证能力与明确边界/待审查项**，供你对照代码逐包校准；第二部分汇总**讨论中的下一阶段通用化与验证演进思考草案**，**尚未拍板定型，未改动 [PRODUCT.md](PRODUCT.md) 核心产品骨架**。

---

## 一、当下各模块实际能力对齐与待审查清单（Module Capability Audit）

### 1.1 全景能力对齐总表

| 包 / 模块 | 单测 / E2E 基线 | 已落地能力（有源码与测试覆盖） | 明确边界 / 待对齐审查项 | 深度手册 |
| :--- | :--- | :--- | :--- | :--- |
| **`@dsh-workbench/code-analysis`** | **31** 单测 | TS / Python / C++ 快路径符号与文件依赖图；L1/L2/文件图/外部符号 4 路缓存；`read` 写穿预热；隔离 `GIT_OBJECT_DIRECTORY` Tree Probe；TS/JS & Python 声明级签名指纹（`computeSymbolSignatureMap`）；跨平台工具路径自动探测 | 1. 动态调用、反射、运行时注册与跨进程 RPC 仍标 `unresolved`；<br>2. C++ 模板与复杂宏展开解析深度有限；<br>3. Phase 5A P1 的 `git cat-file --batch` 批读复用尚未开启 | [code-analysis.md](modules/code-analysis.md) |
| **`@dsh-workbench/workbench-graph`** | **103** 单测 | 严格 6 表 `schema v3`；`.workbench/` 编解码、`bootstrap` 与 2 层 `deepenArchitecture`、`formal-diff`；FTS5 + `RRF(k=60)` 混合记忆源；1-hop Suspect 账本与 `<= 16 KiB` Scribe 批整理；`kind=reflection` 笔记；Worktree Overlay；Phase 5A P0 SQL 下推分页 & `wb_scope_hash`；**<br>工作区刚完成的多模型交叉审查加固**：依据感知写钩子、`probeGitIgnoredPaths`/非 Git 依据指纹、流式 `evaluateNoteBasisFreshness` + `basis_access_error`、不直接写库的 `markDirtyForObservation` 读修复、`module:`/`file:` SQL 下推与 `depth=1` 零 `codeAnalysis` 契约 | 1. 仅预留 `KnowledgeMemorySource` 与 RRF 接口，未内置向量库或跨仓远端检索后端；<br>2. 坐标系统与真源目录仍强绑定代码仓库相对路径，尚未抽象通用 `Coordinate / AnchorProvider`；<br>3. 刚落地的 10 项源代码加固与 8 组测试尚在本地工作区，待审阅提交 | [workbench-graph.md](modules/workbench-graph.md) |
| **`@dsh-workbench/quality-gate`** | **12** 单测 + **3** E2E | `tools/pre-execute` waterfall 拦截 `gh pr create` / `git push`；三层 Grader 验证链；双轴归约 `reduceVerification`；未解析调用审查（`unknownCallReview`）；Reviewer 四层物理/会话/工具/提示盲审隔离 | 1. 重心在提交前 / Pre-PR 事后门禁，尚缺**任务进行中**的低延迟在线不变量监控与流式早停探针；<br>2. 校验原语面向编译/测试/Diff，缺少非代码领域（实验指标、文献证据）的确定性判定器 | [quality-gate.md](modules/quality-gate.md) |
| **`@dsh-workbench/roles-epic`** | **42** 单测 | 5 角色预设与渐进 Skill 披露；`plan_only` 强制审批；`EpicDispatcher` 并发占位；`overlap_gate` / `worktree` 双重隔离与重启 Fail-Closed；`12 KiB` 注水切片；Worktree 碰撞雷达 + `epic_plan(steer_node)`；`epic_completed` 收口与 reflection 沉淀；Phase 5A P0 `setBaseCommitOidIfUnset` WAL 原子持久化与启动失败清理诊断 | 1. 编排姿态仍假设“五角色常驻 + 前置模块分解 + DAG 审批”，尚未解耦出轻入口高不确定性 Explore 模式或“强主代理 + 按需轻量子代理”；<br>2. Phase 5A P1 的 `dispatchRunnable` 索引化与独立仓准备有界并发尚未开启 | [roles-epic.md](modules/roles-epic.md) |
| **`@dsh-workbench/workbench-ui`** | **59** 单测 + **3** E2E | Arch / Tasks / Decide / Done / Settings 全套领域投影与 SSE ChangeFeed；Worktree `1 Base + N Overlays` 叠加高亮；`skill_candidate` Decide 审批与同 fd 锚定落盘 `.workbench/skills/`；DSH `0.2.3` `.segments/sessions.sqlite` 只读归档回退与跨站 `403` 适配；2560×1440 UI E2E 审计矩阵与 D10 分层布局 | 1. 前端与投影全围绕软件交付（模块/工作树/PR 决策）构建，尚无 Explore 假设树、区分实验与证据链对比面板；<br>2. `routes-executions.ts` 按修订复用投影索引（Phase 5A P1）与前端交互组件在真 Host 下的长期自动化矩阵待补齐 | [workbench-ui.md](modules/workbench-ui.md) |
| **E2E & 仓外评测（`tests/e2e` / `../.eval-bench/`）** | **3** E2E + **11** Eval 单测 | 真实 `dsh@0.2.3-alpha.4` CLI + `cordis.patch.yml` Bundle 加载、`/workbench` Web 挂载、门禁与 Reviewer 隔离验证；仓外单变量提示与 A/B 工具调用统计脚手架 | 当前环境未配置 `DEEPSEEK_API_KEY`，尚未跑出真人模型留出集 `--runner dsh` 的 A/B 对比分数与 Eval-to-Skill 真实收敛收益数据 | [RUNBOOK.md](RUNBOOK.md) |

### 1.2 逐模块对齐核对建议（审阅 Checklist）

- [ ] **核对工作区最新加固代码**：重点看 [workbench-graph.md](modules/workbench-graph.md) 第 4.3 节新增的不变量表述，与 [reconcile-scheduler.ts](../packages/workbench-graph/src/reconcile-scheduler.ts)、[query-ops.ts](../packages/workbench-graph/src/query-ops.ts)、[note-helpers.ts](../packages/workbench-graph/src/note-helpers.ts) 是否完全贴合你的预期。
- [ ] **盘点现有工程债优先级**：确认 Phase 5A 剩余 P1 性能项（`git cat-file --batch` 复用、`dispatchRunnable` 索引化、`routes-executions` 缓存复用）与真人模型 `.eval-bench` 留出集跑分是否排在新架构演进之前。
- [ ] **检视现有 5 包接口的“可复用底座”**：确认哪些机械能力已经足够扎实可直接当新形态地基（Worktree 隔离、`12 KiB` 注水预算、FTS5/RRF 记忆源、四层盲审、确定性 Diff/Tree Probe），哪些强耦合假设必须松绑（前置完整架构分解、固定五角色常驻、单一代码路径坐标）。
- [ ] **一键复核当前全仓库基线**（需 Node 24）：

```bash
pnpm -r build && pnpm -r typecheck && pnpm -r --workspace-concurrency=1 test && pnpm test:e2e && git diff --check
```

---

## 二、下一阶段演进草案：向通用化与高保真验证收敛（思考中，未冻结）

> [!IMPORTANT]
> 本章整理自近期关于**“任务进行中确定性监控 + 通用化协调 + 高不确定性 Explore + 2026 现实核对”**的讨论与双模型交叉调研结论，**仅供下一步设计权衡与拍板，不代表已经立项实施的承诺**。

```mermaid
flowchart TB
  BASE["当前 5 包稳定底座 (247 单测 + 3 E2E)\nWorktree · FTS5/RRF · 12KiB 注水 · 四层盲审 · Tree Probe"]
  BASE --> RC["2026 现实核对校正原则\n1. 按验证器忠实度 x 目标稳定性分流\n2. 保留五职责, 砍固定五常驻\n3. Oracle-First 与耦合写串行\n4. 三正交认识论记忆"]

  RC --> A["方向 A · 运行时确定性监控\n在线合约/边界守卫 · 停滞检测 · 根级预算闸门"]
  RC --> B["方向 B · 通用坐标与分层记忆\nCoordinate/AnchorProvider · 认识论五态 · Epoch 批注入"]
  RC --> C["方向 C · Explore x Build 双模式\n问题+反例条件轻入口 · 证据收口转 Build"]

  A --> DECIDE["待拍板：MVP 优先顺序 · 物理边界 · 角色形态"]
  B --> DECIDE
  C --> DECIDE
```

### 2.1 2026 现实核对沉淀的四条核心校正原则

| 传统预设 | 校正后的演进约束 |
| :--- | :--- |
| 用“代码确定性 vs 科研不确定性”做二分 | 改为按 **验证器（Oracle）忠实度与成本 × 目标稳定性** 分流：高忠实低成本验证器支撑大步并行；缺乏可靠验证器时先造判定/回放工具，不能靠加并发或堆更强模型硬莽 |
| 默认同时养五个固定常驻角色 | **保留五种系统职责，不再默认启动五个常驻 Agent**：强主代理 + 原子工具 + 按需派发的轻量子代理；独立审阅保留盲审视角但把最终裁决权交给确定性验证/测试/Diff/形式化工具 |
| 默认多开分支、把对话流当源码合并 | 只读查证与独立假设可并行，`ctx.sessions.fork` 按事件边界外置产物、不做对话树 `diff/merge`；强耦合代码修改收敛为少数串行写入；绝不为跨 Agent 复用近似 KV Cache 而破坏审阅隔离 |
| 成功与失败同等当记忆长期喂回 | **三正交维度**：`trustState` × `epistemicStatus`（`observed` / `challenged` / `verified` / `refuted_weak` / `refuted_hard`）× 新鲜度。只记失败会损伤效果，必须保留原文、环境指纹与可复验反例；常规历史采用低成本指针屏蔽，仅里程碑/安全点做 Epoch 批注入 |

### 2.2 三条可选演进主线（供思考取舍）

1. **方向 A · 任务进行中的确定性运行时监控（Runtime Monitors & Oracle-First）**
   - 把 `quality-gate` 目前“仅在 `gh pr create`/`git push` 时拦截”的事后姿态，前移到**任务执行期**：
     - 工具调用级在线不变量/边界越界检查（写范围漂移、契约破坏即时提示，而不等整条链路跑完）；
     - 循环停滞与冗余操作检测（基于真实文件系统差异/调用指纹，而非模型自我感觉）；
     - 根级 Token/步数/子代理原子总预算与早停条件。
2. **方向 B · 通用坐标适配器与认识论五态记忆（`Coordinate / AnchorProvider` + 分层记忆）**
   - 将 `@dsh-workbench/code-analysis` 定位收口为“代码域坐标与指纹适配器”，之上抽象通用的不可变坐标与证据引用（代码符号 / 实验与指标日志 / 文档与文献切片 / 数据分析结论）；
   - 给笔记与记忆引入**防假证伪门槛**：环境故障/缺依赖/超时的失败仅记 `refuted_weak`（不广播剪枝），仅可复现、带环境指纹与对照组证明的反例才记 `refuted_hard`；引入“安全点 Epoch 批注入（实测 API `hit_tokens` 验证缓存命中）+ 空闲期确定性/低频后台整理”。
3. **方向 C · Explore × Build 双模式入口与按需委托**
   - 保留现有 `roles-epic` 的 Build 交付重器（模块边界 + Worktree 隔离 + Pre-PR Gate）不变，在入口层解耦出轻量的 **Explore 模式**：
     - 起手要素从“模块架构 + DAG”简化为：**可检验研究问题 + 区分实验/反例条件（`falsifier`） + 根级总预算 + 收口转 Build 门槛**；
     - 允许从无法解释的异常中正式分叉新问题（Goal Branching），并在结论经独立复核确认后平滑切换/生成 Build Epic。

### 2.3 待你思考拍板的开放问题（Open Questions）

1. **近期主线优先级**：先补齐代码工作台的实用护城河（真实 LLM `.eval-bench` A/B 基准 + 运行时在线监控 + Phase 5A P1），还是先启动 Explore / 通用化纵切试点？
2. **物理架构与 6 表边界**（若做 Explore / 通用坐标）：继续在 SQLite 6 张既有表内用 `workbench_epics` 显式区分 `explore`/`build` envelope + `workbench_knowledge_files` 新工件类型，还是新增独立的瘦控制包彻底与代码交付表解耦？
3. **角色编排取舍**：现有五角色在工具栏与上下文上如何收缩为“默认单强主代理 + 按需委托（Secretary/Advisor/Scribe 退化为可按阶段/按需唤醒的轻量能力或工具化流程）”，同时不丢失你最看重的**独立盲审与确定性账本**？
4. **第一块试验田（MVP）**：是用一个**已知代码疑难故障调查**（2 个竞争假设，测 `refuted_weak` vs `refuted_hard` 与人工转 Build）验证流程，还是直接找一个**非代码实验/调研任务**（例如超参或检索策略对照）同步压测通用坐标端口？
