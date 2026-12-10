# `dsh-workbench` 文档导航与模块地图（Diátaxis 指南）

> **当前基线**：`main`（`6fbedd1`），已在 DSH `0.2.3-alpha.4` 验证。五包 284 项单测与 3 项宿主 E2E 全部通过，共 287 项。宿主 `orchestrator.sqlite` 的 `schema v3` 严格保留 6 张逻辑表，`.workbench/local/index.sqlite` 是独立、可重建的派生索引。
>
> **模块能力**：角色上下文同步注入，笔记按 `noteKind` 排序，全文检索支持连字归一化与大小写折叠。K3 跟踪副作用，RunStep 记录耗时与 token 用量，Skill 支持跨 Epic 去重。代码分析支持多语言持久符号索引与 Git 差异批读，知识索引支持逐文档增量同步。默认 `knowledgeMode` 在仓库已有 `.workbench/` 时使用仓内目录，否则使用仓外 shadow 目录。各包覆盖范围与仓外评测入口见 [模块能力对齐总表](ROADMAP-NEXT-FEATURES.md#11-全景能力对齐总表)。
>
> **诚实声明**：本导航严格区分 **已实现并有测试覆盖** 的能力与 **待开发演进规划**；各篇文档均标明了面向读者与体裁，按需选读，**无需从头通读**。

---

## 1. 按角色与目的选择文档（Diátaxis 四象限分流）

| 你现在想做什么 / 你的角色 | 推荐文档 | 体裁定位 | 建议读法 |
| :--- | :--- | :--- | :--- |
| **初次接手，想用 10 分钟顺着一次真实任务跑通核心代码** | [CODE-WALKTHROUGH.md](CODE-WALKTHROUGH.md) | **源码导读 + 教程视角** | 按“拟定 → 派发 → 门禁 → 结算 → 推送 UI” 6 阶段函数链顺序阅读 |
| **需要理解为什么要这样设计、各角色和产品体验红线** | [PRODUCT.md](PRODUCT.md) | **愿景与设计理由（Explanation）** | 重点看第 2 节（交互原则）、第 3 节（五角色）、第 4 节（三层语义节拍） |
| **了解架构图 × 任务图跨包联动锚点、数据结构与状态机** | [ARCH-AND-TASK-GRAPH-DESIGN.md](ARCH-AND-TASK-GRAPH-DESIGN.md) | **双图联动专题（Deep Dive）** | 按“双图锚点 → 架构图模型 → 任务图状态机 → 角色/UI 联动”阅读 |
| **深挖 6 表 DDL、DSH 宿主集成、工程巧思与引擎选型** | [ARCHITECTURE.md](ARCHITECTURE.md) | **全系统架构白皮书（Whitepaper + Reference）** | 第 1–2 节看宿主集成点，第 3 节查 6 表唯一 DDL，第 4.3 节看底层巧思与技术选型 |
| **从用户视角验收整个工作台** | [UI-E2E-TEST-MATRIX.md](UI-E2E-TEST-MATRIX.md) | **测试矩阵** | 按 §1 的纯看屏口径覆盖十个页面，按用例对照操作前后的截图 |
| **遇到报错、环境异常、Worktree 卡死或测试失败** | [RUNBOOK.md](RUNBOOK.md) | **运维与排障手册（Runbook / How-to）** | 直接按症状目录检索排查命令与恢复动作 |
| **对齐当下各模块能力、查看待审查缺口与下一阶段思考草案** | [ROADMAP-NEXT-FEATURES.md](ROADMAP-NEXT-FEATURES.md) | **模块能力对齐 + 思考草案（Audit & Draft）** | **先核对第 1 节「各模块实际能力与待审查清单」**，再按需参考第 2 节通用化/Explore 演进草案；Track 0–4 历史规划已归档至 [archive/ROADMAP-TRACKS-0-TO-4.md](archive/ROADMAP-TRACKS-0-TO-4.md) |

---

## 2. 系统包拓扑与功能从属图

仓库采用 5 个核心 Cordis 插件包 + 1 个仓外独立评测工具包的分层拓扑，各包职责单向依赖、严禁循环引用：

```mermaid
flowchart TB
  HOST["DSH Host / Cordis Runtime\n(sessions / tools / systemPrompt / webServer / orchestrator.store)"]

  subgraph CORE["dsh-workbench 五大插件包"]
    CA["@dsh-workbench/code-analysis\nTS / Python / C / C++ 持久符号索引、Git 批读、Tree Probe"]
    WG["@dsh-workbench/workbench-graph\n仓内或 shadow 知识目录、宿主 6 表、独立派生索引、RoleContextProvider"]
    QG["@dsh-workbench/quality-gate\nPre-PR 硬性检查、建议证据与两阶段审阅"]
    RE["@dsh-workbench/roles-epic\n5 角色预设与 Skill、Epic DAG、Dispatcher、GitWorktreeManager"]
    UI["@dsh-workbench/workbench-ui\nHTTP Adapter 投影、SSE ChangeFeed、Trace 导出、Web UI"]
  end

  EVAL["仓外评测工具 ../.eval-bench/\n金标基准、配对 A/B、三阶段需求变更、多代理运行与历史统计"]

  CA --> WG
  WG --> QG
  CA --> QG
  WG --> RE
  CA --> RE
  WG --> UI
  CA --> UI
  QG --> UI
  RE --> UI
  HOST -.->|注入 Cordis Context 与共享 store| CORE
  EVAL -.->|"通过 --patch dsh-workbench/cordis.patch.yml 加载"| CORE
```

---

## 3. 能力成熟度诚实总表（已实现 vs 待开发）

为防止将路线图设计误当成现成能力，下表对照当前仓库实际交付边界：

| 能力领域 | 当前状态（`main` @ `788e12c`，247 单测 + 3 E2E 全绿） | 明确未覆盖 / 下一阶段演进 |
| :--- | :--- | :--- |
| **静态分析与增量缓存** | **已实现（31 tests）**：TS / Python / C++ 符号、文件导入图、非破坏性 `GIT_OBJECT_DIRECTORY` Tree Probe、TS/JS + Python 声明级符号签名摘要与 `ParsedFileFacts` 缓存、`workspace/runtime-paths.ts` 跨平台自动探测 Python / libclang 路径 | 将 `git cat-file --batch` 批读与路径导入解析收拢复用（Phase 5A P1）；增量签名计算峰值内存实测 |
| **架构图与语义笔记** | **已实现（103 tests）**：`.workbench/` 编解码、`bootstrapArchitecture`、2 层 `deepenArchitecture`、`formal-diff`、FTS5 `trigram` + `RRF(k=60)` 混合记忆源（双显式 Reviewer 隔离与分页 Fail-Closed）、1-hop suspect ledger + `<=16KiB` Scribe 批处理队列、`kind=reflection` 反思笔记、中文适配 `P0/P1/P2` Doc Linter，以及 **Phase 5A P0 SQL 下推分页 / 单次 `stmt.iterate()` / `wb_scope_hash` 等 UDF、依据感知写钩子与统一 `basisFiles` 读修复** | 接入外部向量/跨仓记忆后端，按需深化通用坐标与记忆演进 |
| **任务图与 Worktree 隔离** | **已实现（42 tests）**：`plan_only` 强制审批、`EpicDispatcher` 并发占位、`overlap_gate` / `worktree` 隔离、重启恢复 Fail-Closed、`12 KiB` 注水式上下文、`upsertEpicContract`、`steer_node` 路由安全点、Worktree 碰撞雷达、`epic_completed` Scribe/Reflection 收口，以及 **Phase 5A P0 首次调度 WAL 事务唯一 `setBaseCommitOidIfUnset` 与 Worktree 启动失败清理诊断（`getWorktreeLaunchFailureDiagnostic`）** | `dispatchRunnable` 索引化与独立仓准备有界并发（Phase 5A P1） |
| **质量门禁与独立审阅** | `gh pr create` 与 `git push` 经过命令、不变量和 K3 检查。架构差异与重复候选默认形成 `advisoryEvidence`，项目可分别设为 `blocking`。Reviewer 先验证代码，再只读核对正式契约。发布判定沿用 `reduceVerification` 与 `unknownCallReview`。宿主 CLI 联调入口为 `pnpm test:e2e` | 持续扩展真实模型触发的 K3 边界与跨插件长链路压测样本 |
| **UI 投影与 SSE 推流** | **已实现（59 tests + 3 E2E tests）**：Arch/Tasks/Decide/Done/Settings 全套投影与 SSE ChangeFeed、Worktree Overlay（`1 Base + N Overlays`）、`skill_candidate` Decide 审批与 fd 锚定安全落盘 `.workbench/skills/`、**Phase 5A P0 同 fd `fstat` 边界安全读取与 DSH `0.2.3` `.segments/sessions.sqlite`（`sessions` + `cold_segments`）只读归档回退**，以及 **2560×1440 UI E2E 矩阵与 Settings/注记身份/favicon/D10 观测边模块聚合分层布局修复** | `routes-executions.ts` 按修订复用投影索引（Phase 5A P1）；补齐前端组件与真 Host 接线自动化回归测试 |
| **A/B 评测基准工具** | **已实现（11 tests）**：`.eval-bench` 单变量提示、`cordis.patch.yml` Fail-Fast、分工具调用统计，已适配 `dsh`（`0.2.1-rc.3` / `0.2.3-alpha.4`）`--profile headless` CLI | 当前环境未配置 `DEEPSEEK_API_KEY`，待注入密钥后完成真实 LLM `--runner dsh` 留出集 A/B 跑分与 Eval-to-Skill 效果闭环 |

---

## 4. 模块级深度文档（`docs/modules/`）与语义层活样板

想进一步深入单一核心包的多场景状态、边界保护与源码细节，请按包直接跳转：

| 包名 | 深度文档 | 重点涵盖多场景与边界 |
| :--- | :--- | :--- |
| `@dsh-workbench/code-analysis` | [modules/code-analysis.md](modules/code-analysis.md) | 三语言快路径、4 路缓存一致性、隔离 Tree Probe 失效与 Reviewer 严格新鲜度查询 |
| `@dsh-workbench/workbench-graph` | [modules/workbench-graph.md](modules/workbench-graph.md) | 编解码、`hybrid` vs `strict` 设计取舍、2 层深化、Formal Diff、FTS5 与投影预算 |
| `@dsh-workbench/roles-epic` | [modules/roles-epic.md](modules/roles-epic.md) | Secretary 对齐笔记与 Reviewer 只读权限、9×5 正交状态、Worktree 隔离与重启结算 |
| `@dsh-workbench/quality-gate` | [modules/quality-gate.md](modules/quality-gate.md) | Pre-PR 硬性条件、项目检查模式、Reviewer 两阶段裁决、双轴归约与 K3 复核 |
| `@dsh-workbench/workbench-ui` | [modules/workbench-ui.md](modules/workbench-ui.md) | 领域投影、Worktree Overlay、DSH 历史归档源与 `skill_candidate` 审批、SSE 背压与 Trace 导出 |

> **L2 语义层自举样板（Dogfood）**：本仓根目录 [`.workbench/`](../.workbench/architecture.json) 已按「微型 ADR (`decision`) / 设计目标代价 (`tradeoff`) / 排雷卡 (`pitfall`) / 信息槽心智模型 (`understanding`) / 跨模块运行时边 (`link`)」写入 **7 条**示范注记（含 `code-analysis` 引擎选型与工具钩子维护注记），并经真实 `WorkbenchGraphService.lintKnowledge` 验证通过（`clean`）。
