# `dsh-workbench` 当前模块能力对齐与下一阶段演进草案

> **相关文档**：[PRODUCT.md](PRODUCT.md)（产品愿景与核心骨架，暂保持冻结） · [ARCHITECTURE.md](ARCHITECTURE.md)（全系统架构与 6 表 DDL 真源） · [ARCH-AND-TASK-GRAPH-DESIGN.md](ARCH-AND-TASK-GRAPH-DESIGN.md)（双图联动专题） · [archive/ROADMAP-TRACKS-0-TO-4.md](archive/ROADMAP-TRACKS-0-TO-4.md)（Track 0–4 历史规划归档）
>
> **当前基线**：`main`（`6fbedd1`）。五包 284 项单测 + 3 项真实宿主 E2E，共 287 项通过。宿主 `orchestrator.sqlite` 沿用 `schema v3`，严格保留 **6 张逻辑表**（5 张普通业务表 + 1 张 FTS5 虚表，内部影子表不计入）。`.workbench/local/index.sqlite` 单独保存可重建的派生数据。仓外 `.eval-bench` 的 76 项单测另计。
>
> **阅读边界声明**：本文第一部分列出**当下各模块已验证能力与明确边界/待审查项**，供你对照代码逐包校准；第二部分汇总**讨论中的下一阶段通用化与验证演进思考草案**，**尚未拍板定型，未改动 [PRODUCT.md](PRODUCT.md) 核心产品骨架**。

---

## 一、当下各模块实际能力对齐与待审查清单（Module Capability Audit）

### 1.1 全景能力对齐总表

| 包 / 模块 | 单测 / E2E 基线 | 已落地能力（有源码与测试覆盖） | 明确边界 / 待对齐审查项 | 深度手册 |
| :--- | :--- | :--- | :--- | :--- |
| **`@dsh-workbench/code-analysis`** | **35** 单测 | `PersistentCodeSymbolIndex` 覆盖 TS、Python 与 C / C++。Python 索引识别 docstring 和作用域，在超过 50 个文件的验证集上覆盖率为 100%。缺少 `compile_commands.json` 的 C / C++ 仓库可在零子进程下建立索引。`code_symbols` 以紧凑表格返回符号；同一工作区的并发请求共享一次 `ensureWorkspace` 初始化；快路径符号与文件依赖图；L1/L2/文件图/外部符号 4 路缓存；`read` 写穿预热；隔离 `GIT_OBJECT_DIRECTORY` Tree Probe；TS/JS & Python 声明级签名指纹（`computeSymbolSignatureMap`）；跨平台工具路径自动探测；差异流水线通过一个 `git cat-file --batch` 进程批读 Git 对象，遇到符号链接或二进制文件时回退到只读的 `git diff --numstat` 与状态查询 | 1. 动态调用、反射、运行时注册与跨进程 RPC 仍标 `unresolved`；<br>2. C++ 模板与复杂宏展开解析深度有限 | [code-analysis.md](modules/code-analysis.md) |
| **`@dsh-workbench/workbench-graph`** | **129** 单测 | 宿主 `orchestrator.sqlite` 严格 6 张逻辑表（5 普通表 + 1 FTS5 虚表，不含影子表）`schema v3`（`CURRENT_CODEC_REV=6`）；`.workbench/` 编解码（含 `EdgeAnchorV1`、`docOrder`、`basisPolicy`、`steps`、`verifiedBy`）、`bootstrap` 与 2 层 `deepenArchitecture`、`formal-diff`；`file_graph` 快照缓存（捕获窗口 + 单调 `captureSeq`）；FTS5 + `RRF(k=60)` 混合记忆源；笔记按 `noteKind` 确定优先级，FTS5 检索支持连字归一化与大小写折叠。独立派生库 `.workbench/local/index.sqlite` 使用按内容寻址的 Zstd 压缩块、采用 `unicode61` 与 CJK 二元切分的 contentless FTS5 索引，以及 `WITHOUT ROWID` 的 anchors / supersedes 表，支持逐文档增量同步与孤儿数据回收；4 类按需视图（`Search` Markdown、3 层 `Doc` 12 KiB 游标分页、零冷扫描 `Tree`、全量逐步独立 `Trace`）与受信任内容签名校验证明的安全 `supersedes` 折叠；1-hop Suspect 账本与 `<= 16 KiB` Scribe 批整理；`kind=reflection` 笔记；Worktree Overlay；默认拒绝 `'unknown'` 的角色权限封洞、跨进程租约锁、`basis_changed` 默认 `content` 策略与 `depth=1` 零 `codeAnalysis` 契约 | 1. 仅预留 `KnowledgeMemorySource` 与 RRF 接口，未内置向量库或跨仓远端检索后端；<br>2. 知识目录支持迁出仓库，代码坐标仍使用仓库相对路径，尚未抽象通用 `Coordinate / AnchorProvider` | [workbench-graph.md](modules/workbench-graph.md) |
| **`@dsh-workbench/quality-gate`** | **16** 单测 | `AgentK3Tracker` 跟踪代理操作的副作用；`tools/pre-execute` waterfall 拦截 `gh pr create` / `git push`；三层 Grader 验证链；双轴归约 `reduceVerification`；未解析调用审查（`unknownCallReview`）；Reviewer 四层物理/会话/工具/提示盲审隔离；**在线 Eval 基础设施**（`trace-exporter.ts` 双轨轨迹脱敏导出与指标聚合 + `skill-candidates.ts` Eval-to-Skill 候选派生与 fd 锚定安全落盘） | 1. 重心在提交前 / Pre-PR 事后门禁与离线轨迹导出，尚缺**任务进行中**的低延迟在线偏航监控与流式早停探针；<br>2. 尚未打通「注记命中/视图格式 → 返工率/探索轮次」在线增益归因与自动驱动 `roles-epic.handleNodeOutcome`（详见下一步注记 [plan-eval-closed-loop-and-agentic-git.md](../.workbench/notes/quality-gate/plan-eval-closed-loop-and-agentic-git.md)） | [quality-gate.md](modules/quality-gate.md) |
| **`@dsh-workbench/roles-epic`** | **43** 单测 | 5 角色预设与渐进 Skill 披露，支持跨 Epic Skill 去重；`plan_only` 强制审批；`EpicDispatcher` 并发占位；`overlap_gate` / `worktree` 双重隔离与重启 Fail-Closed；`12 KiB` 注水切片；Worktree 碰撞雷达 + `epic_plan(steer_node)`；`epic_completed` 收口与 reflection 沉淀；`setBaseCommitOidIfUnset` 通过 WAL 原子保存基准提交 OID，启动失败时提供清理诊断 | 1. 编排姿态仍假设“五角色常驻 + 前置模块分解 + DAG 审批”，尚未解耦出轻入口高不确定性 Explore 模式或“强主代理 + 按需轻量子代理”；<br>2. Phase 5A P1 的 `dispatchRunnable` 索引化与独立仓准备有界并发尚未开启 | [roles-epic.md](modules/roles-epic.md) |
| **`@dsh-workbench/workbench-ui`** | **61** 单测 | Arch / Tasks / Decide / Done / Settings 全套领域投影与 SSE ChangeFeed；Worktree `1 Base + N Overlays` 叠加高亮；消费 `@dsh-workbench/quality-gate` 在线 Eval 能力提供 `traces/export` 与 `skill_candidate` Decide 审批（保留兼容重导出）；DSH `0.2.3` `.segments/sessions.sqlite` 只读归档回退与跨站 `403` 适配；2560×1440 UI E2E 审计矩阵与 D10 分层布局 | 1. 前端与投影全围绕软件交付（模块/工作树/PR 决策）构建，尚无 Explore 假设树、区分实验与证据链对比面板；<br>2. `routes-executions.ts` 按修订复用投影索引（Phase 5A P1）与前端交互组件在真 Host 下的长期自动化矩阵待补齐 | [workbench-ui.md](modules/workbench-ui.md) |
| **E2E & 仓外评测（`tests/e2e` / `../.eval-bench/`）** | **3** 项宿主 E2E；仓外 **76** 项单测 + L1 组件基准 | E2E 覆盖真实 `dsh@0.2.3-alpha.4` CLI 加载 `cordis.patch.yml`、`/workbench` Web 挂载、门禁及 Reviewer 隔离。仓外工具提供 11 个可执行金标基准、Astra 准入门禁、真实 API 配对 A/B，以及完整的 `dsh --profile web` 多代理运行器 | 三阶段需求变更评测覆盖 `be-hono` 与 `fe-tanstack-query`，可用 `--ablation no-supersedes` 或 `--ablation no-scribe` 做消融对照。`eval-history.sqlite` 保存历次结果，`eval-cli` 可查询 `pass@k`、`pass^k` 与配对 bootstrap 置信区间；具体收益需结合对应实验结果解读 | [RUNBOOK.md](RUNBOOK.md) |

**知识目录与运行记录**。Cordis 插件支持 `knowledgeMode` 的 `auto`、`repo`、`shadow`、`off` 四种取值，运行时可通过 `setKnowledgeMode` 切换。默认 `auto` 在仓库已有 `.workbench/` 时使用仓内目录，否则将知识写入 `$DSH_HOME/workbench-shadows/<repoHash>/.workbench`，无需改动 Git 工作树。`graph_maintain` 的 `storage_status` 查询存储状态。`promote_to_repo` 将知识迁入仓库，`move_to_shadow` 将知识迁至仓外，对应的迁移方向分别为 `shadow_to_repo` 和 `repo_to_shadow`。两种操作均检查符号链接并执行原子迁移。第二波及后续波次的 worktree 继承知识模式；shadow 模式下，`RunStepStore` 也写入外部目录。RunStep 的耗时与 token 用量按实际观测记录。

**角色上下文与工具指引**。`SystemPrompt.context()` 同步提供上下文，并设置 `interpolate: false` 以保留提示文本原样。工作区按知识目录状态选择 `WORKBENCH_FULL_TOOL_GUIDE`、`WORKBENCH_SHADOW_TOOL_GUIDE` 或 `CODE_ONLY_TOOL_GUIDE`。三种指引都保留 `bash`，盲审 Reviewer 沿用独立的隔离约束。

### 1.2 逐模块对齐核对建议（审阅 Checklist）

- [ ] **核对 `workbench-graph` 最新升级（`topology-views.ts` 与写权限/视图加固）**：重点看 [workbench-graph.md](modules/workbench-graph.md) 第 2–4 节关于 `EdgeAnchorV1`、`basisPolicy`、`file_graph` 快照缓存、4 类按需视图与 Worker 权限封洞的描述，对照 [topology-views.ts](../packages/workbench-graph/src/topology-views.ts)、[query-ops.ts](../packages/workbench-graph/src/query-ops.ts)、[note-ops.ts](../packages/workbench-graph/src/note-ops.ts)。
- [ ] **盘点现有工程债优先级**：复核 `dispatchRunnable` 索引化、独立仓准备的有界并发与 `routes-executions` 缓存复用；结合 `.eval-bench` 配对实验的样本规模、消融结果与置信区间，判断哪些改动优先于下一阶段架构演进。
- [ ] **检视现有 5 包接口的“可复用底座”**：确认哪些机械能力已经足够扎实可直接当新形态地基（Worktree 隔离、`12 KiB` 注水预算、FTS5/RRF 记忆源、四层盲审、确定性 Diff/Tree Probe），哪些强耦合假设必须松绑（前置完整架构分解、固定五角色常驻、单一代码路径坐标）。
- [ ] **一键复核当前全仓库基线**（需 Node 24）：

```bash
pnpm -r build && pnpm -r typecheck && pnpm -r --workspace-concurrency=1 test && pnpm test:e2e && git diff --check
```

---

## 二、下一阶段演进草案：向通用化与高保真验证收敛（思考中，未冻结）

> [!IMPORTANT]
> 本章整理自近期关于**“任务进行中确定性监控 + 通用化协调 + 高不确定性 Explore + 2026 现实核对”**的讨论与双模型交叉调研结论，**仅供下一步设计权衡与拍板，不代表已经立项实施的承诺**。

### 2.1 要做什么（演进目标）

在**不推翻现有 5 包稳定底座**的前提下，把 `dsh-workbench` 从单一“软件架构图 + Epic DAG 交付工作台”，升级为一个**面向更通用复杂任务的高保真 Agent 协作工作台**，重点补齐三块能力：
- **支持高不确定性探索（Explore）**：能围绕“待验证问题、区分实验与反例条件”推进试探与收敛，不再强迫所有任务一上来就画模块架构和静态 DAG；
- **把校验前移到任务进行中（Runtime Guardrails）**：能在每一步动作与阶段推进中实时发现越界、循环停滞、依据漂移与虚假证伪，而不只靠最后 PR 前门禁兜底；
- **跨领域证据坐标与分层记忆**：把“静态代码文件 + 导出符号”退格为代码域适配器，让工作台能同等严谨地索引和核验实验日志、运行指标、文献/文档切片与数据分析证据。

### 2.2 为什么要做与根因分析（当下架构的四个卡点）

当前 5 包在既有软件交付链路上的确定性基础设施已经较完整，但在面对“更通用、目标不清或长程多步任务”时会感到重、硬或水土不服，根因主要有四条：

1. **入口姿态错配（把“怎么交付代码”当成了唯一的起步假设）**
   - 现状假设一启动就能划清模块边界、审批一份静态 `plan_only` DAG 并最终走 PR 合并；
   - 一旦面对边界未明的技术排查、实验对比或研究型任务，前置分解反而变成强行编造假设，导致后续大面积返工。
2. **强模型时代的瓶颈迁移（从“装不下上下文”转向“验证失真、长程债与偏见”）**
   - 当模型能力变强后，单窗口已能独立完成较多工作，“默认同时养 5 个常驻角色 + 频繁交接”不再天然划算，反而引入额外协调噪声与隐含决策冲突；
   - 真正容易翻车的短板变成：**没有低延迟可信验证器（Oracle）、步骤越跑越偏（目标/环境漂移）、模型自我确认偏见以及只做宽松 LLM 自评**。
3. **验证太靠后 + 记忆缺少认识论分层（容易“错记”与“误剪枝”）**
   - `quality-gate` 目前重心在 `gh pr create` / `git push` 的事后门禁，无法在长链路中间及时刹车；
   - 既有笔记只分 `observed` / `verified` 与新鲜度，缺少“环境报错/缺依赖引起的脆弱失败（`refuted_weak`）”与“带对照和环境指纹的可复现反例（`refuted_hard`）”区分，容易把偶然报错广播成全局教训，甚至误伤后续分支或引入记忆投毒风险。
4. **坐标系与交互强耦合代码仓**
   - `.workbench/` 的锚点（`module:` / `interface:` / `file:`）、`code-analysis` 的动态调用盲区（反射/运行时注册/跨进程 RPC）以及 `workbench-ui` 视图都深度绑定源码路径，尚无法原生承载实验 Run、指标曲线、论文切片或外部数据源。

### 2.3 怎么做的可能方向（复用底座 + 2026 现实校正）

**总体思路不是另起炉灶，而是“复用硬底座、重构控制面”**：保留 Worktree 物理隔离、`12 KiB` 注水切片预算、FTS5/RRF 混合检索、Reviewer 四层盲审隔离、Tree Probe 与 SQLite 6 表等已验证机械能力；只松绑上层编排姿态，并吸收 **2026 现实核对** 沉淀出的四条校正约束：

```mermaid
flowchart TB
  ROOT["根因诊断\n1. 入口姿态绑定前置 DAG\n2. 强模型瓶颈转向验证与长程债\n3. 事后门禁太晚 + 记忆无证伪分层\n4. 坐标与 UI 强耦合代码仓"]
  BASE["复用现有 5 包硬底座 (247 单测 + 3 E2E)\nWorktree · FTS5/RRF · 12KiB 注水 · 四层盲审 · Tree Probe · 6 表"]
  RC["怎么做的核心原则 (2026 现实核对校正)\n1. 验证器忠实度 x 目标稳定性分流\n2. 保留五职责, 按需派轻量代理 (拒固定五常驻)\n3. Oracle-First 与耦合写串行\n4. 三正交认识论记忆"]

  ROOT --> RC
  BASE --> RC

  RC --> A["主线 A · 运行时确定性监控\n在线边界/契约守卫 · 停滞检测 · 根级预算闸门"]
  RC --> B["主线 B · 通用坐标与分层记忆\nCoordinate/AnchorProvider · 认识论五态 · Epoch 批注入"]
  RC --> C["主线 C · Explore x Build 双模式\n问题+反例条件轻入口 · 证据收口转 Build"]

  A --> DECIDE["待拍板：MVP 优先顺序 · 物理边界 · 角色形态"]
  B --> DECIDE
  C --> DECIDE
```

| 传统预设 | 校正后的演进约束（怎么做的硬边界） |
| :--- | :--- |
| 用“代码确定性 vs 科研不确定性”做二分 | 改为按 **验证器（Oracle）忠实度与成本 × 目标稳定性** 分流：高忠实低成本验证器支撑大步并行；缺乏可靠验证器时先造判定/回放工具，不能靠加并发或堆更强模型硬莽 |
| 默认同时养五个固定常驻角色 | **保留五种系统职责，不再默认启动五个常驻 Agent**：强主代理 + 原子工具 + 按需派发的轻量子代理；独立审阅保留盲审视角但把最终裁决权交给确定性验证/测试/Diff/形式化工具 |
| 默认多开分支、把对话流当源码合并 | 只读查证与独立假设可并行，`ctx.sessions.fork` 按事件边界外置产物、不做对话树 `diff/merge`；强耦合代码修改收敛为少数串行写入；绝不为跨 Agent 复用近似 KV Cache 而破坏审阅隔离 |
| 成功与失败同等当记忆长期喂回 | **三正交维度**：`trustState` × `epistemicStatus`（`observed` / `challenged` / `verified` / `refuted_weak` / `refuted_hard`）× 新鲜度。只记失败会损伤效果，必须保留原文、环境指纹与可复验反例；常规历史采用低成本指针屏蔽，仅里程碑/安全点做 Epoch 批注入 |

### 2.4 三条可选演进主线（按根因展开）

1. **主线 A · 任务进行中的确定性运行时监控（Runtime Monitors & Oracle-First）**
   - *对应根因*：解决“事后门禁太晚”和“强模型长程漂移/停滞”。
   - *怎么切入*：把 `quality-gate` 的确定性校验前移到工具执行期与安全点：
     - 工具调用级在线不变量与范围边界检查（写范围漂移、导出签名破坏即时告警，而非等到 PR 阶段）；
     - 基于真实文件系统差异与调用指纹的循环停滞/冗余检测（替代模型主观汇报）；
     - 根级 Token / 步数 / 子代理原子总预算与可配置早停阈值。
2. **主线 B · 通用坐标适配器与认识论五态记忆（`Coordinate / AnchorProvider` + 分层记忆）**
   - *对应根因*：解决“只绑定代码文件坐标”和“记忆误剪枝/污染”。
   - *怎么切入*：
     - 将 `@dsh-workbench/code-analysis` 定位收口为“代码域坐标与指纹适配器”，其上抽象通用的不可变版本坐标与证据指针（代码符号 / 实验与指标日志 / 文档与文献切片 / 数据分析结论）；
     - 引入防假证伪门槛（`refuted_weak` 不广播剪枝，仅满足对照组+环境指纹的 `refuted_hard` 具备限定剪枝资格）与“安全点 Epoch 批注入（以实测 `hit_tokens` 核验缓存）+ 空闲期确定性/低频后台整理”。
3. **主线 C · Explore × Build 双模式入口与按需委托**
   - *对应根因*：解决“强绑前置架构分解/DAG”与“固定五常驻开销过大”。
   - *怎么切入*：保留现有 `roles-epic` 的 Build 交付链路（模块契约 + Worktree 隔离 + Pre-PR Gate）不变，在入口层解耦出轻量的 **Explore 模式**：
     - 起手要素收缩为：**可检验问题 + 区分实验/反例条件（`falsifier`） + 根级总预算 + 转 Build 收口门槛**；
     - 允许从无法解释的异常中正式分叉新研究问题（Goal Branching），并在结论经过独立盲视与确定性复核后平滑转为 Build Epic；日常阶段把固定五角色改为“单强主代理 + 按阶段/门槛按需委托”。

### 2.5 待你思考拍板的开放问题（Open Questions）

1. **近期主线优先级**：先补齐代码工作台的实用护城河（真实 LLM `.eval-bench` A/B 基准 + 主线 A 在线监控 + Phase 5A P1），还是先启动 Explore / 通用化纵切试点？
2. **物理架构与 6 表边界**（若做 Explore / 通用坐标）：继续在 SQLite 6 张既有表内用 `workbench_epics` 显式区分 `explore`/`build` envelope + `workbench_knowledge_files` 新工件类型，还是新增独立的瘦控制包彻底与代码交付表解耦？
3. **角色编排取舍**：现有五角色在工具栏与上下文上如何收缩为“默认单强主代理 + 按需委托（Secretary/Advisor/Scribe 退化为可按阶段/按需唤醒的轻量能力或工具化流程）”，同时不丢失你最看重的**独立盲审与确定性账本**？
4. **第一块试验田（MVP）**：是用一个**已知代码疑难故障调查**（2 个竞争假设，测 `refuted_weak` vs `refuted_hard` 与人工转 Build）验证流程，还是直接找一个**非代码实验/调研任务**（例如超参或检索策略对照）同步压测通用坐标端口？
