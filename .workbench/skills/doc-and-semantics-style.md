---
name: dsh-workbench-doc-style
description: dsh-workbench 文档分层、Mermaid 可视化与平实因果写作规范（适用于人类导读、架构白皮书、路线图与语义注记）。
---

# `dsh-workbench` 文档分层、可视化与语言风格规范

编写或审校 `docs/`、模块导读、架构设计及 `.workbench/notes/` 时按本规范执行，确保既能让人类顺畅建立心智模型，又不产生多处重复维护的腐烂文档。

## 1. 文档分层与唯一落点

| 层次 / 路径 | 面向读者与目标 | 放什么（不放什么） |
| :--- | :--- | :--- |
| **L0** `AGENTS.md` | Agent 冷启动入口 | 仓库红线与导航链接；不讲长篇背景 |
| **L1 导航与总导读**<br>`docs/README.md`、`docs/CODE-WALKTHROUGH.md` | 首次接手者 10 分钟跑通主线 | Diátaxis 选读路由、端到端 6 阶段主线与真实成熟度表 |
| **L1 模块逻辑导读**<br>`docs/modules/<pkg>.md` | 开发者 3–5 分钟建立单包心智模型 | 按「要做什么与为什么 → 内部数据结构 → 对外与跨包联动 → 标准主线图与行为（末尾引出不变量） → 源码入口」组织；**允许局部自洽复述，不堆底层常量与调优参数** |
| **L1 全系统技术白皮书**<br>`docs/ARCHITECTURE.md` | 改底层机制或做评审的工程师 | 宿主非侵入接入点、SQLite 6 表 DDL 唯一真源、底层工程巧思、缓存/探针参数与轻量语言引擎选型 |
| **L1 双图专题 & Living Plan**<br>`docs/ARCH-AND-TASK-GRAPH-DESIGN.md`、`docs/ROADMAP-NEXT-FEATURES.md` | 查双图联动与当前进度防走丢 | 架构图（Git `.workbench/`）与任务图（SQLite `workbench_epics`）联动状态机；顶部 Living Plan 防走丢待办清单与 Track 规划 |
| **L2 语义注记**<br>`.workbench/notes/<module>/<id>.md` | 改具体文件前速查与 Agent 检索 | 自带 `basisHashes` 的原子卡片（`decision` / `tradeoff` / `pitfall` / `understanding` / `link` / `flow` / `reflection` 等 `NOTE_KINDS`） |

## 2. 分支命名与包联动规范

所有特性分支遵循 `<type>/<pkg-scope>-<topic>`，从分支名即可看出涉及哪些大模块：
- 包缩写：`ca`（`code-analysis`）、`graph`（`workbench-graph`）、`epic`（`roles-epic`）、`gate`（`quality-gate`）、`ui`（`workbench-ui`）、`host`（DSH Host / 全栈集成）。
- 示例：`feat/graph-epic-ui-worktree-overlay`、`feat/ca-graph-epic-scribe-invalidation`。

## 3. 可视化规范（什么时候画图 + Mermaid 语法）

1. **四类必配图场景**：跨模块交互拓扑、标准主线执行/时序流、分支与 Worktree 分叉合流（含冲突/Fail-Closed 分支）、多表 ER 或正交状态机。
2. **Mermaid 安全语法**：
   - 仅使用受支持类型：`flowchart LR` / `flowchart TB`、`sequenceDiagram`、`erDiagram`、`stateDiagram-v2`、`classDiagram`、`xychart-beta`（**禁止使用 `gitGraph`**）。
   - 凡节点标签含括号、中括号、斜杠或冒号，必须用双引号包裹，例如 `id["节点 (说明)"]`；**严禁在图内写入 `<br>`、`<b>` 等 HTML 标签**（换行用 `\n`）。

## 4. 语言风格与因果叙述纪律

- **先因果、后不变量，绝不反着教条式开篇**：讲清“要解决什么问题 → 内部数据与外部联动 → 流程怎么走 → 所以逼出了哪条不变量”。不要在开头甩一排“死守红线”压人，也不要把一句话塞满内部符号和行号做成“信息压缩式报菜名”。
- **导读允许单篇自洽**：人类看 `docs/modules/*.md` 或 `CODE-WALKTHROUGH.md` 时，开头用一两段平实话讲清动机即可直接往下读，外链仅作延伸对照，避免读三行就被踢走查三份文件。
- **笔记体裁守恒**：
  - `tradeoff` 必须从**设计目标**出发（追求目标 → 主动放弃的保障 → 露怯失效场景 → 不可妥协红线），禁止复述实现代码；
  - `understanding` 按「核心不变量 / 非显而易见边界 / 现状局限与换手态」信息槽组织，仅受 `4 KiB` 正文上限约束，不硬卡固定条目数。
- **诚实原则**：严格区分已落地代码（附实测依据）、待开发分支规划与 `unavailable` 未接入能力，绝不把设计稿写成现有能力，也不伪造 `0`。
