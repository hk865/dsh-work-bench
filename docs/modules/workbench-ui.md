# `@dsh-workbench/workbench-ui` 模块设计导读

> **包路径**：[packages/workbench-ui/src/](../../packages/workbench-ui/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么路由与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

把多 Agent 的任务图、架构图、Worktree 并发修改和门禁卡点放到人类面前监督时，UI 工作台最容易犯三个毛病：轮询太狠把宿主拖慢、缺某个后端数据时硬凑假 `0` 误导人类、以及一不小心被同机恶意网页跨站读取本地代码状态。

`@dsh-workbench/workbench-ui` 负责把底下的四个后端领域服务，收敛成一套**诚实、低开销、且带本地安全护栏的控制面与 Eval 导出器**：

1. **提供独立挂载的 `/workbench` HTTP API、SSE 增量流与 React 工作台**：覆盖主控台、架构地图（`Arch`）、任务图（`Tasks`）、待决策卡点（`Decide`）、计划与设置页。之所以单独挂载 `/workbench` 前缀，是因为上游宿主禁止重复占用 `/orchestrator` 前缀，且既有的静态页面签架构需要独立演化。
2. **用“只推变更信号 + 前端按需拉投影”替代高频全量轮询**：SSE 只广播轻量游标和变动的域类别，浏览器拿到通知再去拉取对应页签，平时悬停查看只读内存缓存，不花一分钱模型 Token。
3. **把任务执行与架构变化打包导出成 Eval 轨迹与 Skill 候选**：任务结束或做 A/B 评测时，无冗余汇聚工作树代码差异、步骤耗时、门禁复核与可复用的经验模式。

---

## 2. 内部维护了什么数据结构

`workbench-ui` 不直接建新表，维护的是**面向前端契约的投影状态、SSE 环形重放缓冲、多工作区短期缓存与运行步骤存储**：

1. **宿主适配器状态与短期缓存**（[adapter.ts](../../packages/workbench-ui/src/adapter.ts)、[run-step-store.ts](../../packages/workbench-ui/src/adapter/run-step-store.ts)）：
   - `WorkbenchHostAdapter`：按工作区维护 `5s TTL` 缓存与 In-Flight 并发去重表，避免前端多组件同时刷同一接口重复扫盘；
   - `RunStepStore`：整理每个会话/任务的步骤事件轨迹供前端展开详情与轨迹导出使用。
2. **SSE 变更馈送环形缓冲 `WorkbenchChangeFeed`**（[sse.ts](../../packages/workbench-ui/src/sse.ts#L83)）：
   - 分配严格单调游标（通过 [formatHostCursor](../../packages/workbench-ui/src/sse.ts#L55) 格式化为 `h0000000001`）；
   - 内存中保留最近 **512 条** 事件供 `Last-Event-ID` 断线补发；同时追踪活跃流连接数（硬上限 **4 路**，单连接写入背压上限 **64 KiB**）。
3. **投影 DTO 与双轨评测包**：
   - `ArchitectureWorkScopeV1`（由 [buildArchitectureWorkScope](../../packages/workbench-ui/src/adapter/project-architecture.ts#L361) 组装）：把正在运行中的任务、认领路径和 `Run` 动态叠加到架构模块与文件上；
   - `ArchivedLinePageV1`：工作线归档分页契约，包含 `rows[]`、`nextCursor` 以及显式诚实态标记 `withoutArchivedAt`；
   - `EvalBundle` + `EvalSkillCandidate`（由 [trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts) 导出）：记录起止 Tree OID diffstat、架构对比与提取出的 `rework_pattern` / `concurrency_overlap` 技能候选。

---

## 3. 对外暴露了什么，与其他模块怎么联动

本包位于五包拓扑的最上层消费端，通过 `/workbench/*` HTTP 路由、`/workbench/events` SSE 流以及 React SPA 对外服务，同时汇总消费底下 4 个模块的能力：

```mermaid
flowchart TB
  CA["@dsh-workbench/code-analysis\n观测图谱 + 隔离 probe diffstat"]
  WG["@dsh-workbench/workbench-graph\n正式架构 / 语义链 / lint / verifyNote"]
  RE["@dsh-workbench/roles-epic\nonEpicEvent / 任务图 / 活跃与归档工作线"]
  QG["@dsh-workbench/quality-gate\n门禁流水 / K3 人工复核记录"]

  ADAPT["WorkbenchHostAdapter + project-*\nDTO 投影与工作区 5s TTL 缓存"]
  SSE["WorkbenchChangeFeed (SSE)\n512 重放 + 4 流上限"]
  ROUTES["routes-*.ts + security.ts\n/workbench HTTP API + 鉴权"]
  TRACE["trace-exporter.ts\nexportEpicEvalBundle"]
  WEB["src/web/ (Vite + React 工作台)"]

  CA --> ADAPT
  WG --> ADAPT
  RE --> ADAPT
  QG --> ADAPT
  RE -->|"onEpicEvent 等变更"| SSE
  CA --> TRACE
  WG --> TRACE
  RE --> TRACE
  ADAPT --> ROUTES
  ROUTES --> WEB
  SSE --> WEB
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 1. 架构与语义链路由 [routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts#L143-L280)<br>2. 人工决策批准 [routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts#L466)<br>3. 轨迹架构对比 [trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts#L411) | 展示 `flow` / `link`、触发建图深化；人在 Decide 点批准时直接触发 `verifyNote(..., { updatedBy: 'human' })` 清脏；任务反查关联笔记，并把架构 diff 打包进 Eval 报告。 |
| **`@dsh-workbench/roles-epic`** | 订阅 `onEpicEvent` 推流；消费 [projectWorkLinesList](../../packages/workbench-ui/src/adapter/project-tasks.ts#L541) 与 [buildArchitectureWorkScope](../../packages/workbench-ui/src/adapter/project-architecture.ts#L361) | 驱动 Goals / Tasks 与工作线列表刷新，并在架构画布上实时标注“哪个 Worker 正在哪个阶段施工哪个模块”。 |
| **`@dsh-workbench/quality-gate`** | 投影 `workbench_gate_runs` 与待复核 `unknownCallReview` | 在 Decide 队列显示待人工确认的 K3 未知副作用，并在任务折叠角标上如实汇总失败数。 |
| **`@dsh-workbench/code-analysis`** | 投影 `ObservedGraph`；导出轨迹时使用 `getWorkspaceProbeGitEnv` | 渲染真实代码的模块依赖对比；导出评测包时零污染提取各节点工作树提交统计。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（事件推动 → 安全校验 → 按需投影 → 人审写回 → 轨迹导出）

1. **后端变化触发轻量通知**：当任务图状态变了（例如 `node_settled`）或架构/门禁刷新时，`adapter.ts` 订阅到回调，调用 [WorkbenchChangeFeed.publish](../../packages/workbench-ui/src/sse.ts#L114) 发出递增游标（只说哪块域数据变了，不推大包）。
2. **浏览器过安全门后拉取视图模型**：前端收到通知请求 `/workbench` 接口，[security.ts](../../packages/workbench-ui/src/security.ts) 先校验来源是不是本地环回、Origin 是否同源、Token 是否匹配；随后由 `routes-*.ts` 结合 `project-*.ts` 返回最新的 JSON DTO。
3. **人审拍板直接写回后端真源**：操作者在 Decide 卡片批准人工放行、`note_review` 或 `unknownCallReview` 后，路由处理器写回 `roles-epic`、`workbench-graph`（`verifyNote`）或 `quality-gate`，再次触发 SSE 刷新闭环。
4. **收尾导出 Eval 轨迹包**：一个 Epic 跑完需要做复盘或交给评测体系打分时，调用 [exportEpicEvalBundle](../../packages/workbench-ui/src/trace-exporter.ts#L194) 生成完整轨迹包并筛选出候选 Skill 经验。

### 4.1 架构叠加与工作线诚实分页

- **把施工进度与 Worktree Overlay 直接叠回架构画布（含 D10 分层布局）**：[projectArchitecturePayload](../../packages/workbench-ui/src/adapter/project-architecture.ts) 与前端 [arch-layout.ts](../../packages/workbench-ui/src/web/maps/arch-layout.ts) / [ArchCanvas.tsx](../../packages/workbench-ui/src/web/pages/ArchOverview/ArchCanvas.tsx) 将 `.workbench/` 正式模块、静态分析观测边聚合、纯声明分层兜底以及活跃 Worktree `1 Base + N Overlays` 与导出符号碰撞风险叠回架构与任务图（联动测试见 [worktree-overlay.test.ts](../../packages/workbench-ui/tests/worktree-overlay.test.ts) 与 [arch-d10-layout.test.ts](../../packages/workbench-ui/tests/arch-d10-layout.test.ts)）。
- **已归档工作线分页（`lines/archived`）与 DSH 历史会话接通**：[projectWorkLinesList](../../packages/workbench-ui/src/adapter/project-tasks.ts) 汇总本仓 Epic 工作线，[archived-sessions.ts](../../packages/workbench-ui/src/adapter/archived-sessions.ts) 与 [archived-session-read.ts](../../packages/workbench-ui/src/adapter/archived-session-read.ts) 以同 fd `fstat` 边界安全原语读取受限 `DSH_HOME/sessions/**/{session.v4.jsonl,meta.json}` 头信息，并在 DSH `0.2.3` 下回退只读 `.segments/sessions.sqlite`（`sessions` + `cold_segments`，拒绝软链）；[handleExecutionsRoute](../../packages/workbench-ui/src/adapter/routes-executions.ts) 按 `limit`（1..200）游标分页并返回真实 `withoutArchivedAt` 状态——全量扫描返回 `exact`，达到目录扫描上限标记 `partial`，未提供归档源时仍诚实返回 `unavailable`。
- **Eval-to-Skill 一键审批落盘**：`project-decisions.ts` 与 `routes-requests-decisions.ts` 联合 [skill-candidates.ts](../../packages/workbench-ui/src/adapter/skill-candidates.ts) 呈现 `skill_candidate` Decide 卡片，审批通过时服务端二次核验候选并使用 `O_DIRECTORY | O_NOFOLLOW` + Linux `/proc/self/fd` 目录句柄锚定与原子 `rename` 安全写入 `.workbench/skills/<slug>.md`（脱敏且目录 `0o700` / 文件 `0o600`）。

> **这一步沉淀出的不变量**
> - **缺了就诚实说 `unavailable`，严禁伪造 `exact: 0`**：对人类监督工作台来说，“数据还没接进来”和“确定是 0 条”语义完全不同，绝对不能用假数字糊弄 UI。
> - **前端悬停只看本地投影缓存**：鼠标划过模块或任务点时绝对不允许唤醒大模型或发远程写操作。

### 4.2 SSE 断线续传、本地安全护栏与双轨 Eval 导出

- **SSE 重放与背压保护**：前端重连携带 `Last-Event-ID` 时，如果在 512 条历史内就按游标精准补发；如果游标太老已经掉出缓冲区，服务端先发一条 `reset` 事件再紧接 `ready`，通知前端整页重拉一次。活跃 SSE 超过 4 路直接回 HTTP `429 capacity`，避免浏览器多开标签页拖死宿主机。
- **本地路由安全护栏**：[security.ts](../../packages/workbench-ui/src/security.ts) 定义 `SECURITY_HEADERS`，强制校 loopback `127.0.0.1`、Same-Origin 和 Launch Token，同时 `routes.ts` 限制单资源不超过 1 MiB。
- **双轨 Eval 打包（[exportEpicEvalBundle](../../packages/workbench-ui/src/trace-exporter.ts#L194)）**：汇集每个节点的 `startTreeOid..endTreeOid`、步骤轨迹与门禁证据时，读取工作区 Git diff 统一走隔离探针环境，并对敏感字段做脱敏，最后汇总成可用于自动评测或沉淀为 Skill 的候选记录。

> **这一步沉淀出的不变量**
> - **非法 Origin / 非环回来源 / 缺 Token 一律 HTTP `403`**：本地工作台能操作文件与工单，边界校验绝不松口。
> - **轨迹导出与界面刷新绝不干扰真实 Git 状态**：底层统一复用隔离探针，不触发 `.git/index` 变更。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/workbench-ui/src/index.ts) | Cordis 插件入口、嗅探绑定 4 个后端服务与注册独立 `/workbench` 前缀 |
| [adapter.ts](../../packages/workbench-ui/src/adapter.ts) | `WorkbenchHostAdapter`、5s 多工作区缓存与事件转发到 SSE |
| [project-architecture.ts](../../packages/workbench-ui/src/adapter/project-architecture.ts) | 正式/观测架构 DTO、语义链校验与多 Worktree `1 Base + N Overlays` 碰撞叠加投影 |
| [project-tasks.ts](../../packages/workbench-ui/src/adapter/project-tasks.ts) & [archived-sessions.ts](../../packages/workbench-ui/src/adapter/archived-sessions.ts) & [archived-session-read.ts](../../packages/workbench-ui/src/adapter/archived-session-read.ts) & [routes-executions.ts](../../packages/workbench-ui/src/adapter/routes-executions.ts) | Epic 阶段/任务态转换、同 fd `fstat` 安全读与 DSH `0.2.3` `.segments/sessions.sqlite` 只读回退、`lines/archived` 分页 `exact`/`partial`/`unavailable` 投影 |
| [routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts) & [routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts) & [skill-candidates.ts](../../packages/workbench-ui/src/adapter/skill-candidates.ts) | 架构深化、人工决策审批、`skill_candidate` 派生及 fd 锚定写入 `.workbench/skills/` |
| [arch-layout.ts](../../packages/workbench-ui/src/web/maps/arch-layout.ts) & [LimitsSection.tsx](../../packages/workbench-ui/src/web/pages/Settings/LimitsSection.tsx) & [decide.ts](../../packages/workbench-ui/src/web/view-model/decide.ts) | D10 观测边聚合与分层布局兜底、Settings 单位修正与注记复核卡视图模型 |
| [sse.ts](../../packages/workbench-ui/src/sse.ts) & [security.ts](../../packages/workbench-ui/src/security.ts) | `WorkbenchChangeFeed` 游标重放/背压控制与 Loopback/Token 安全护栏 |
| [trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts) | `exportEpicEvalBundle` 全链路 Eval 导出与 `EvalSkillCandidate` 提取 |

### 当前真实边界与下一步演进

- **已落地边界**（单元测试 **59/59** + 真实 `dsh@0.2.3-alpha.4` Host Web E2E 通过）：
  - 已在架构与决策投影中接入活跃 Worktree Overlay（`1 Base + N Overlays`）、导出符号碰撞告警（Track 1）及 D10 观测边模块聚合/自适应布局；
  - 已在 Decide / Done 链路打通 `skill_candidate` 审批写盘 `.workbench/skills/<slug>.md`，完成 UI Polish（Settings 单位、注记身份、`/workbench/favicon.ico`）与 `2560×1440` E2E 审计矩阵；
  - 已通过 `archived-session-read.ts` 完成同 fd `fstat` 边界安全读取（Phase 5A P0-3），并兼容 DSH `0.2.3` `.segments/sessions.sqlite`（`sessions` + `cold_segments`）只读归档会话回退与跨站 `403` 纯文本 `'forbidden'` 响应。
- **下一步优化方向**（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)）：
  - `routes-executions.ts` 按工作区数据修订复用 session 索引，减少列表与详情重复投影；
  - 补齐 React 前端组件 jsdom / 真 Host 接线自动化回归测试，并与 `../.eval-bench` 完成真实模型 Eval-to-Skill 闭环。
