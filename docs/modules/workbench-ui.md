# `@dsh-workbench/workbench-ui` 模块设计导读

> **包路径**：[packages/workbench-ui/src/](../../packages/workbench-ui/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么路由与联动 → 标准主线流程、核心行为与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

把多 Agent 的任务图、架构图、Worktree 并发修改和门禁卡点放到人类面前监督时，UI 工作台最容易犯三个毛病：轮询太狠把宿主拖慢、缺某个后端数据时硬凑假 `0` 误导人类、以及一不小心被同机恶意网页跨站读取本地代码状态。

`@dsh-workbench/workbench-ui` 负责把底下的四个后端领域服务，收敛成一套**诚实、低开销、且带本地安全护栏的 Web 控制面与投影适配器**：

1. **提供独立挂载的 `/workbench/*` HTTP API、SSE 增量流与 10 页 React 工作台**：覆盖 Main、TaskMap（`tasks`）、Plan、Decide、Done、Member、Chain、Goals、ArchOverview（`architecture`）与 Settings 共 **10 个路由页**（按路由懒加载，`Main`/`Tasks`/`Architecture` 共享页面 chunk 保活会话状态）。之所以独立挂载 `/workbench/` 前缀（可通过宿主 `webServer.register` 或独立服务启用，**当前尚未声明 `dsh.client` 或接入 DSH Shell Slot**），是因为上游宿主禁止占用 `/orchestrator` 且需保持独立的演进边界。
2. **用“只推变更信号 + 前端按需拉投影”替代高频全量轮询**：SSE 仅广播轻量变更事件（含游标、域类别与定位范围），浏览器收到通知再按需拉取目标投影，目录/体检在工作区 `5s TTL` 内复用内存结果。
3. **提供 `traces/export` 与 Decide 审批入口（消费 `@dsh-workbench/quality-gate` 在线 Eval 基础设施）**：双轨轨迹重建（`trace-exporter.ts`）与 Eval-to-Skill 候选派生/落盘（`skill-candidates.ts`）已统一收口至 `@dsh-workbench/quality-gate`，本包保留薄兼容重导出并通过 HTTP 路由与 Decide 页面承接人审与下载入口。

---

## 2. 内部维护了什么数据结构

`workbench-ui` 不直接建 SQLite 表，维护的是**面向前端契约的投影状态、SSE 环形重放缓冲、短期缓存与运行步骤存储**：

1. **宿主适配器状态与分级缓存**（[adapter.ts](../../packages/workbench-ui/src/adapter.ts)、[run-step-store.ts](../../packages/workbench-ui/src/adapter/run-step-store.ts)）：
   - `WorkbenchHostAdapter`：仅对按 `ws.root` 读取的 **catalog 与 lint** 维护 `5s TTL` + In-Flight 并发去重（`architecture` / `other` 通知时清除对应工作区缓存）；观测文件图另外采用**无 TTL 惰性缓存**并在架构深化/重生成时显式失效；工作线列表、详情与归档每次按需现构；
   - `RunStepStore`：按 **`(workspaceRoot, runId)`** 严格隔离运行步骤，派发后自动合并临时 `session:<id>` 桶，单 run 裁剪保留最近 **500 步**；Cordis 插件默认开启 `.workbench/local/run-steps/*.jsonl` 与卡片状态 `ui-state.json` 持久化（直接构造 Adapter 时 `persistUiState` 默认为 `false`）。
2. **SSE 变更馈送环形缓冲 `WorkbenchChangeFeed`**（[sse.ts](../../packages/workbench-ui/src/sse.ts#L83)）：
   - 分配严格单调的 SSE 事件游标（通过 [formatHostCursor](../../packages/workbench-ui/src/sse.ts#L55) 格式化为 `h0000000001`）；
   - 默认可配置：保留最近 **512 条** 事件供 `Last-Event-ID` 断线补发、活跃流连接上限 **4 路**、单连接写背压上限 **64 KiB**、心跳间隔 **15 秒**。
3. **投影 DTO 与双轨评测包**：
   - `ArchitectureWorkScopeWithOverlayV1`（由 [buildArchitectureWorkScope](../../packages/workbench-ui/src/adapter/project-architecture.ts#L880) 组装）：汇总 `active`/`pending`/`ready` 节点的认领路径与当前活跃运行（仅 `active` 节点生成运行项），并可选叠加 Worktree Overlays 与碰撞摘要；
   - `ArchivedLinePageV1`：工作线归档分页契约，包含 `rows[]`、`nextCursor` 以及显式诚实态标记 `withoutArchivedAt`（`exact | partial | unavailable`）；
   - `EpicEvalBundle` + `EvalSkillCandidate`（权威实现位于 `@dsh-workbench/quality-gate` 的 [trace-exporter.ts](../../packages/quality-gate/src/trace-exporter.ts#L249)，本包 [trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts) 提供向后兼容重导出）：合并控制面与运行时数据生成 `control`/`runtime`/`env_diff` 时间线，收集起止 Tree OID Git `diff --numstat -z`、可选架构对比与三类候选，并提供 `formatEvalBundleJsonl`。

---

## 3. 对外暴露了什么，与其他模块怎么联动

本包位于五包拓扑的上层消费端，通过 `/workbench/` HTML 入口、Core/Settings GET & POST API、`GET /workbench/api/real/core/changes` SSE 流（支持 `registerRoute`/`use` 兼容与延迟宿主服务注入，另附默认监听回环的独立服务及 `webserver/entry-url` 入口登记）对外服务，由插件 [index.ts](../../packages/workbench-ui/src/index.ts) 订阅事件并联动其余 4 个核心包：

```mermaid
flowchart TB
  CA["@dsh-workbench/code-analysis\n观测图谱 + 隔离 probe diffstat"]
  WG["@dsh-workbench/workbench-graph\n正式架构 / 语义链 / lint / verifyNote"]
  RE["@dsh-workbench/roles-epic\nonEpicEvent / 任务图 / 活跃与归档工作线"]
  QG["@dsh-workbench/quality-gate\n门禁流水 / K3 复核 / Eval 导出与 Skill 候选"]

  ADAPT["WorkbenchHostAdapter + project-*\nDTO 投影与 catalog/lint 5s TTL 缓存"]
  SSE["WorkbenchChangeFeed (SSE /core/changes)\n512 重放 + 4 流上限"]
  ROUTES["routes-*.ts + security.ts\n/workbench/api/real/* + 鉴权"]
  WEB["src/web/ (10 页 Vite + React SPA)"]

  CA --> ADAPT
  WG --> ADAPT
  RE --> ADAPT
  QG --> ADAPT
  RE -->|"onEpicEvent + index.ts tools/result"| SSE
  QG -->|"exportEpicEvalBundle / skill-candidates"| ROUTES
  ADAPT --> ROUTES
  ROUTES --> WEB
  SSE --> WEB
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 1. 架构与语义链路由 [routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts#L52)<br>2. 决策答复分派 [routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts#L463) & 核验选项 [project-decisions.ts](../../packages/workbench-ui/src/adapter/project-decisions.ts#L511) | 展示语义链（DTO 保留 `freshness`，依据失效/访问异常仍标待核验而不投影为 fresh）、触发建图/深化；人在 `Decide` 审批 `note_review` 选 `verify_note` 必传正整数 `expectedWriteRev` / `NoteHead.revision` 并调 `verifyNote(..., { actorRole: 'human', updatedBy: 'human', expectedWriteRev })` 清脏（失败/冲突严格拒收且不消卡，另支持 `defer_note`）。 |
| **`@dsh-workbench/roles-epic`** | 订阅 `onEpicEvent`（在 `index.ts` 转 `emitChange`）；消费 [projectWorkLinesList](../../packages/workbench-ui/src/adapter/project-tasks.ts#L541) 与 [buildArchitectureWorkScope](../../packages/workbench-ui/src/adapter/project-architecture.ts#L880) | 驱动 Goals / Tasks 与工作线列表刷新（`future_intent → active + plan_only` 受 `ready`/非草案/`active` 门槛限制），生成工作区/运行范围 DTO；支持 `__epic_gate__` 状态推导。 |
| **`@dsh-workbench/quality-gate`** | 按 Epic/ticket/node 收集去重 `workbench_gate_runs` 与 `unknownCallReview`；通过 `traces/export` 与 Decide 路由调用 `@dsh-workbench/quality-gate` 的 `exportEpicEvalBundle`、`deriveWorkspaceSkillCandidates` 与 `writeWorkspaceSkillOverrideSafe` | 在 Decide 队列展现 K3 `approve/rework/hold`（`held` 仍阻塞放行，`resolved` 自动转入历史）及 `skill_candidate` 审批落盘，并通过 `/workbench/api/real/core/traces/export` 提供脱敏 Eval 导出。 |
| **`@dsh-workbench/code-analysis`** | 投影 [projectFileGraphToObserved](../../packages/workbench-ui/src/adapter/project-architecture.ts#L167)；向 `exportEpicEvalBundle` 透传 `codeAnalysis` 实例 | 渲染真实代码的模块依赖对比，并支撑轨迹导出时零污染提取各节点工作树提交 diffstat。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程（事件推动 → 安全校验 → 按需投影 → 人审写回 → 轨迹导出）

1. **后端与工具变化触发轻量通知**：插件 [index.ts](../../packages/workbench-ui/src/index.ts) 监听 `rolesEpic.onEpicEvent` 与 `tools/result`（写入 `RunStepStore`，按 `read/edit/command/tool` 归类工具结果到达时间），并连同架构/决策写回经 [WorkbenchChangeFeed.publish](../../packages/workbench-ui/src/sse.ts#L114) 推送增量游标通知（严格单调为 SSE 事件 ID）。
2. **浏览器过安全门后拉取视图模型**：前端收到通知后调用 `GET /workbench/api/real/core/bootstrap` 与 Core/Settings POST 接口；[security.ts](../../packages/workbench-ui/src/security.ts) 先检查本地环回与 `PeerScope`、Host 与来源及 Token，再由 `routes-*.ts` + `project-*.ts` 返回 DTO。
3. **人审拍板直接写回后端真源**：操作者在 `Decide` 卡片批准放行、`note_review`、`unknownCallReview` 或 `skill_candidate` 后，写回对应包（或安全落盘 `.workbench/skills/`）并触发 SSE 刷新闭环。
4. **收尾导出 Eval 轨迹包**：Epic 跑完或复盘时，`traces/export` 路由调用 `@dsh-workbench/quality-gate` 的 [exportEpicEvalBundle](../../packages/quality-gate/src/trace-exporter.ts#L249)（强制 `redactSecrets: true`）生成脱敏轨迹（含工具访问轨迹按工作区及 attempt 时间窗过滤、Git Tree OID numstat 与技能候选）。

### 4.1 架构叠加与工作线诚实分页

- **后端叠加与 D10 分层画布布局**：后端 [projectCatalogToAdopted](../../packages/workbench-ui/src/adapter/project-architecture.ts#L114) / [projectFileGraphToObserved](../../packages/workbench-ui/src/adapter/project-architecture.ts#L167) 与 [buildArchitectureWorkScope](../../packages/workbench-ui/src/adapter/project-architecture.ts#L880) 返回正式模块、观测边（D10 保留文件边，仅对两端**唯一归属且跨模块**的边累计模块真实引用数，排除未归属、平局及模块内依赖）与 Worktree `1 Base + N Overlays` / 碰撞 DTO（Goals/TaskMap 冲突卡已消费；**Arch Web 画布上的 Overlay/碰撞可视化仍未完成**）；前端 [arch-layout.ts](../../packages/workbench-ui/src/web/maps/arch-layout.ts) 按画布宽度每行排 1–4 节点（最低 `240px` 宽度键、per-layout `edgeKind` 隔离、最多缓存 40 项）。
- **已归档工作线分页（`lines/archived`）与 DSH 历史会话接通**：`lines/list.counts.archived` 统计本仓 Epic 归档行；[handleExecutionsRoute](../../packages/workbench-ui/src/adapter/routes-executions.ts) 另合并就绪（`ready`）的宿主归档源（按 `sessionId` 去重、同 ID 保留 Epic 行、按活动时间与 ID 排序并分页 `1..200`）。读取时区分两条安全链路：[archived-session-read.ts](../../packages/workbench-ui/src/adapter/archived-session-read.ts) 对 JSONL/meta 使用目录句柄 + 同 `FileHandle.stat()` 有界读（默认 `8 KiB` +1 字节防截断溢出检测）；[archived-sessions.ts](../../packages/workbench-ui/src/adapter/archived-sessions.ts) 对 DSH `0.2.3` `.segments/sessions.sqlite`（`sessions` + `cold_segments`）采用软链预检后以只读打开 SQLite。未提供归档源时显式标为 `withoutArchivedAt: 'unavailable'`。
- **Eval-to-Skill 一键审批落盘**：`project-decisions.ts` 与 `routes-requests-decisions.ts` 消费 `@dsh-workbench/quality-gate` 的 [skill-candidates.ts](../../packages/quality-gate/src/skill-candidates.ts) 呈现 `skill_candidate` Decide 卡片，审批通过时服务端二次核验，采用 `O_DIRECTORY | O_NOFOLLOW` + `/proc/self/fd` 目录句柄锚定写临时文件（新建目录权限设 `0o700`，临时文件设 `0o600`）并原子 `rename` 到 `.workbench/skills/<slug>.md`。

> **这一步沉淀出的不变量**
> - **核心来源状态不得伪造 `exact: 0`**：工作线归档/覆盖度缺失时在对应字段（如 `withoutArchivedAt`、`availability`）如实标为 `unavailable`（无观测图时 `architecture/query` 返回空数组属于另一约定）。
> - **前端悬停只看既有投影与布局缓存**：渲染、悬停与画布重排绝不唤醒大模型或发远程写操作。

### 4.2 SSE 断线续传、本地安全护栏与双轨 Eval 导出

- **SSE 重放与背压保护**：重连携带 `Last-Event-ID` 时，无游标或等于头游标只发 `ready`；在 512 条历史区间内（含淘汰边界）按序补发 `change` 再发 `ready`；命中 `cursor_invalid`、`cursor_unknown` 或 `cursor_too_old` 均发 `reset → ready`。超过 4 路拒绝返回 HTTP `429 capacity`；活跃流待写积压超 `64 KiB` 自动关闭防内存堆积。
- **本地路由安全护栏**：[security.ts](../../packages/workbench-ui/src/security.ts) 定义 `SECURITY_HEADERS`，默认允许回环主机（`127.0.0.1`、`localhost`、`::1`）与已配置的 `PeerScope`，强制拦截 `cross-site`、校 Origin 与按响应注入的 `x-platform-token`；`Core`/`Settings` JSON 请求体默认上限 `1 MiB`（超限回 `413 capacity`）；静态资源走 manifest 白名单 + MIME + `realpath` 校验；默认前缀已接管 `/workbench/favicon.ico`（独立服务另接管 `/favicon.ico`），UI 自有跨源拒绝回 JSON `403`（亦已验证兼容 DSH `0.2.3` 宿主跨站 `403` 纯文本 `'forbidden'`）。
- **双轨 Eval 打包（[exportEpicEvalBundle](../../packages/quality-gate/src/trace-exporter.ts#L249)）**：现已统一收口至 `@dsh-workbench/quality-gate`（本包 `trace-exporter.ts` 保留兼容重导出）；缺 Tree OID、起止 OID 一致或执行失败时 diff 返回 `[]`，有差异时经隔离探针环境变量执行 `git diff --numstat -z`；HTTP 导出路由强制开启脱敏。

> **这一步沉淀出的不变量**
> - **非法 Origin / 非环回来源（非授权 PeerScope）/ 缺 Token 一律 HTTP `403`**：本地工作台能操作文件与决策工单，边界校验绝不松口。
> - **轨迹导出与界面刷新绝不干扰真实 Git 状态**：底层统一复用隔离探针，不触发 `.git/index` 变更。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/workbench-ui/src/index.ts) | Cordis 插件入口（`rolesEpic.onEpicEvent` / `tools/result` 订阅、`webserver/entry-url` 与 `/workbench/` 挂载、卸载释放） |
| [routes.ts](../../packages/workbench-ui/src/routes.ts) | `/workbench/` 入口、`core/bootstrap`、`core/changes` SSE 分发、JSON/静态资源路由与 `favicon` |
| [adapter.ts](../../packages/workbench-ui/src/adapter.ts) | `WorkbenchHostAdapter`、`catalog`/`lint` 5s 缓存、无 TTL 文件图惰性缓存及事件推送桥 |
| [project-architecture.ts](../../packages/workbench-ui/src/adapter/project-architecture.ts) | `projectCatalogToAdopted`、`projectFileGraphToObserved`、`buildArchitectureWorkScope`（Overlay/碰撞）与语义链 DTO |
| [project-tasks.ts](../../packages/workbench-ui/src/adapter/project-tasks.ts) & [archived-sessions.ts](../../packages/workbench-ui/src/adapter/archived-sessions.ts) & [archived-session-read.ts](../../packages/workbench-ui/src/adapter/archived-session-read.ts) & [routes-executions.ts](../../packages/workbench-ui/src/adapter/routes-executions.ts) | Epic 阶段/任务态转换、同 fd `fstat` 安全读（JSONL/meta）与 DSH `0.2.3` `.segments/sessions.sqlite` 只读回退、`lines/archived` 诚实分页 |
| [routes-architecture.ts](../../packages/workbench-ui/src/adapter/routes-architecture.ts) & [routes-requests-decisions.ts](../../packages/workbench-ui/src/adapter/routes-requests-decisions.ts) | 架构查询/深化、`decisions/answer` 批准及调用 `@dsh-workbench/quality-gate` 完成 `skill_candidate` 派生与落盘 |
| [run-step-store.ts](../../packages/workbench-ui/src/adapter/run-step-store.ts) & [arch-layout.ts](../../packages/workbench-ui/src/web/maps/arch-layout.ts) | `(workspaceRoot, runId)` 步骤存储（500 步裁剪）与 D10 布局缓存（240px 键、40 项） |
| [sse.ts](../../packages/workbench-ui/src/sse.ts) & [security.ts](../../packages/workbench-ui/src/security.ts) | `WorkbenchChangeFeed` 游标重放/背压控制与 Loopback/PeerScope/Token 安全护栏 |
| [trace-exporter.ts](../../packages/workbench-ui/src/trace-exporter.ts) & [skill-candidates.ts](../../packages/workbench-ui/src/adapter/skill-candidates.ts) | 向后兼容重导出层（权威实现已收归 `@dsh-workbench/quality-gate`） |

### 当前真实边界与下一步演进

- **已验证基线**：最新 Node 24 Vitest 全仓实测中本包 **61/61** 单测通过（静态渲染 + 投影 + 布局/安全逻辑 + `RunStepStore` 软链与脱敏加固）+ 共享 **3/3** 真实 `dsh@0.2.3-alpha.4` Host CLI E2E 通过（覆盖插件 Bundle、`/workbench/`、SSE `ready`、Token/403 边界），并已完成 `2560×1440` **人工 Chrome 审计矩阵与部分 UI Polish 修复**。
- **当下真实边界**：
  - Worktree Overlay/碰撞的后端 DTO、路由与 Goals/TaskMap 冲突卡已接通，但 **Arch Web 画布上的 Overlay/碰撞可视化仍未完成**，`catalogIncomplete` 等缺口字段亦未全面渲染；
  - 归档 JSONL/meta 为同 fd `fstat` 边界安全读，DSH `0.2.3` `.segments/sessions.sqlite` 为软链预检 + 只读打开（尚未达到同 fd 锚定强度）；
  - 目前以纯后台渲染与协议 E2E 为主，浏览器交互层面（2560×1440 几何、键盘、悬停、SSE 断流）尚缺长期自动化矩阵；且所有页面完全围绕软件交付（Build）构建，尚无 Explore 假设树或跨领域证据对比视图；
  - 当前尚未声明 `dsh.client` 或接入 DSH Shell Slot，仍作为独立 `/workbench/` SPA 运行。
- **尚未开启的工程债与缺口（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第一部分）**：
  - **Phase 5A P1**：`routes-executions.ts` 按工作区数据修订复用归档会话/投影索引，减少 `lines/list` / `lines/read` / `lines/archived` 重复构造；
  - **测试与评测缺口**：补齐 React 前端组件 jsdom / 真实浏览器交互自动化回归；待配置 `DEEPSEEK_API_KEY` 后跑出仓外 `../.eval-bench --runner dsh` 留出集真实模型 A/B 分数与 Eval-to-Skill 收敛收益。
- **思考中的演进草案（未冻结、未立项，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第二部分）**：
  - 任务进行中运行时监控（Runtime Monitors）、通用 `Coordinate / AnchorProvider` 与五态认识论记忆展示、Explore × Build 双模式面板均处于讨论与权衡阶段，优先级与是否新增交互形态尚未冻结。
