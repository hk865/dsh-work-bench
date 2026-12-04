# `dsh-workbench` 文档导航与模块地图（Diátaxis 指南）

> **当前基线**：`main`（commit `4c5e0df`，SQLite `schema v3` 严格 6 张表）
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
| **遇到报错、环境异常、Worktree 卡死或测试失败** | [RUNBOOK.md](RUNBOOK.md) | **运维与排障手册（Runbook / How-to）** | 直接按症状目录检索排查命令与恢复动作 |
| **规划下一步开发、切特性分支或用 `/swarm` 拆包协作** | [ROADMAP-NEXT-FEATURES.md](ROADMAP-NEXT-FEATURES.md) | **特性 RFC 路线图（Proposal）** | **先看最顶部的「Living Plan 防走丢清单」**，按 `<type>/<pkg-scope>-<topic>` 分支名查看切片归属与验收标准 |

---

## 2. 系统包拓扑与功能从属图

仓库采用 5 个核心 Cordis 插件包 + 1 个仓外独立评测工具包的分层拓扑，各包职责单向依赖、严禁循环引用：

```mermaid
flowchart TB
  HOST["DSH Host / Cordis Runtime\n(sessions / tools / systemPrompt / webServer / orchestrator.store)"]

  subgraph CORE["dsh-workbench 五大插件包"]
    CA["@dsh-workbench/code-analysis\nTS / Python / C++ 静态图、符号、Tree Probe"]
    WG["@dsh-workbench/workbench-graph\n.workbench/ 真源目录、SQLite 6 表、FTS5、RoleContextProvider"]
    QG["@dsh-workbench/quality-gate\nPre-PR 门禁、K3 观测、Reviewer 四层防线"]
    RE["@dsh-workbench/roles-epic\n5 角色预设与 Skill、Epic DAG、Dispatcher、GitWorktreeManager"]
    UI["@dsh-workbench/workbench-ui\nHTTP Adapter 投影、SSE ChangeFeed、Trace 导出、Web UI"]
  end

  EVAL["仓外 A/B 评测工具\n(../.eval-bench/ : run-ab + Codex Judge)"]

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

| 能力领域 | 当前状态（`main` @ `4c5e0df`） | 明确未覆盖 / 下一阶段分支 |
| :--- | :--- | :--- |
| **静态分析与增量缓存** | **已实现（20 tests）**：TS / Python / C++ 符号、文件导入图、非破坏性 `GIT_OBJECT_DIRECTORY` Tree Probe | 声明级签名稳定哈希（`feat/ca-graph-epic-scribe-invalidation`） |
| **架构图与语义笔记** | **已实现（30 tests）**：`.workbench/` 编解码、`bootstrapArchitecture`、2 层 `deepenArchitecture`、`formal-diff`、FTS5 `trigram`、中文适配 `P0/P1/P2` Doc Linter | 整文件 `blobSha` 升级为“符号指纹 + 1-hop 传播 + 阶段收口 Scribe 批裁定”（`feat/ca-graph-epic-scribe-invalidation`） |
| **任务图与 Worktree 隔离** | **已实现（15 tests）**：`plan_only` 强制审批、`EpicDispatcher` 并发占位、`overlap_gate` / `worktree` 隔离、重启恢复 Fail-Closed、`12 KiB` 注水式上下文 | 多 Worktree `1 Base + N Overlays`、零 Token 碰撞雷达与 `epic_plan(steer_node)`（`feat/graph-epic-ui-worktree-overlay`） |
| **质量门禁与盲审隔离** | **已实现（12 tests）**：`gh pr create` / `git push` 拦截、双轴归约 `reduceVerification`、`unknownCallReview`、Reviewer 四层隔离 | 真实 DSH Host CLI + `cordis.patch.yml` 全链进程 E2E（`feat/host-gate-dsh-e2e`） |
| **UI 投影与 SSE 推流** | **已实现（6 tests + Playwright 9 页无错）**：Arch/Tasks/Decide/Track 等路由、`lines/archived` 真实分页与 `unavailable` 诚实态 | 外部 DSH 历史会话归档源（`withoutArchivedAt` 目前诚实报 `unavailable`）；Eval-to-Skill 候选确认落地（`feat/graph-ui-memory-skill-loop`） |
| **A/B 评测基准工具** | **已实现（11 tests）**：`.eval-bench` 单变量提示、`cordis.patch.yml` Fail-Fast、分工具调用统计 | 大规模真实任务跑分调优与向量记忆融合（`feat/graph-ui-memory-skill-loop`） |

---

## 4. 模块级深度文档（`docs/modules/`）与语义层活样板

想进一步深入单一核心包的多场景状态、边界保护与源码细节，请按包直接跳转：

| 包名 | 深度文档 | 重点涵盖多场景与边界 |
| :--- | :--- | :--- |
| `@dsh-workbench/code-analysis` | [modules/code-analysis.md](modules/code-analysis.md) | 三语言快路径、4 路缓存一致性、隔离 Tree Probe 失效与 Reviewer 过滤 |
| `@dsh-workbench/workbench-graph` | [modules/workbench-graph.md](modules/workbench-graph.md) | 编解码、`hybrid` vs `strict` 设计取舍、2 层深化、Formal Diff、FTS5 与投影预算 |
| `@dsh-workbench/roles-epic` | [modules/roles-epic.md](modules/roles-epic.md) | 9×5 正交状态、`overlap_gate` / `worktree` 双隔离、重启 Fail-Closed 与交互原语 |
| `@dsh-workbench/quality-gate` | [modules/quality-gate.md](modules/quality-gate.md) | PR 拦截 waterfall、三层 Grader、双轴归约、`unknownCallReview` 与四层盲审防线 |
| `@dsh-workbench/workbench-ui` | [modules/workbench-ui.md](modules/workbench-ui.md) | 领域投影、诚实 `unavailable` 分页、SSE 背压与双轨 Trace 导出 |

> **L2 语义层自举样板（Dogfood）**：本仓根目录 [`.workbench/`](../.workbench/architecture.json) 已按「微型 ADR (`decision`) / 设计目标代价 (`tradeoff`) / 排雷卡 (`pitfall`) / 信息槽心智模型 (`understanding`) / 跨模块运行时边 (`link`)」写入 **7 条**示范注记（含 `code-analysis` 引擎选型与工具钩子维护注记），并经真实 `WorkbenchGraphService.lintKnowledge` 验证通过（`clean`）。
