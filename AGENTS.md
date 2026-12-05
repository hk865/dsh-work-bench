# AGENTS.md — `dsh-workbench` 工程铁律

所有在 `/home/hyh001/projects/agent-platform/dsh-workbench` 中开发的工程师与 AI Agent 必须严格遵守以下全部规则，违者禁止合入。

> **L0–L3 仓库导航地图**：
> - **L1 工程文档**：[docs/README.md](./docs/README.md)（Diátaxis 导航） · [产品原则](./docs/PRODUCT.md) · [系统架构](./docs/ARCHITECTURE.md) · [端到端导读](./docs/CODE-WALKTHROUGH.md) · [模块手册](./docs/modules/) · [排障手册](./docs/RUNBOOK.md) · [演进路线](./docs/ROADMAP-NEXT-FEATURES.md)
> - **L2 语义层**：[.workbench/](./.workbench/architecture.json)（正式模块图与微型 ADR/Pitfall/Tradeoff/Flow 注记）
> - **L3 规程与门禁**：`packages/roles-epic/src/role-skills.ts`、[.workbench/skills/doc-and-semantics-style.md](./.workbench/skills/doc-and-semantics-style.md)、`packages/quality-gate`、`graph_lint`

---

## 0. 目录边界与上游只读原则
- **开发主仓**：`/home/hyh001/projects/agent-platform/dsh-workbench`。
- **只读参考仓**：同级 `/home/hyh001/projects/agent-platform/refs/{deepseek-harness,dsh-superagent-prototype,coding-platform}` 严禁直接修改或提交补丁；一切扩展必须通过 Cordis 插件与标准配置叠加完成。
- **环境与凭据隔离**：运行本地 Demo、集成测试或脚本时，必须在父进程环境变量中导出独立 `DSH_HOME`（如 `/home/hyh001/projects/agent-platform/.demo-run/dsh-home`）；严禁修改或读取用户 `~/.dsh/`（包括 `.credentials.yaml`），且**不得**在 `.env` 文件中写入 `DSH_*` 变量（DSH `BOOTSTRAP_PREFIXES` 禁止 `.env` 覆盖 `DSH_*`）。

---

## 1. 铁律 1 — 绝不搬运旧仓负资产
从 `refs/coding-platform` 仅抽取纯静态分析器、Git 捕获与重复检测算法、`.workbench/` 明文编解码与架构对比纯算法、K3 副作用纯核、以及 `kit.css` / `DESIGN.md` 视觉 Token。**严禁搬入以下历史包袱**：
- `RecordStore` 4 表 KV 文档库及 `InMemoryRecordBackend`
- 110 个 `json_extract` 二级索引
- `readStableWindow`
- `create-platform.ts`、`workflow.ts` 等巨石编排器
- 持久化角色席位 / 容量 / 参谋排队状态机
- 188 个细碎 `POST` 路由
- `.dc.html` + `new Function` 前端运行时载体
- `vendor/coding-agent` 的 SourceMap 补丁工作流

---

## 2. 铁律 2 — 极简存储原则（共享单 SQLite + WAL + FTS5）
- **单库复用**：通过 `dsh-superagent` 的 `ctx.orchestrator.store.db`（Node 内置 `node:sqlite` `DatabaseSync`）与 `store.atomic()` 共享 `<stateDir>/orchestrator.sqlite`，使用 `WAL` 模式 + `FTS5 trigram` 虚表（跨进程依赖上游 `proper-lockfile`）。
- **表结构克制**：采用「核心关系列 + JSON 扩展列」设计，新增总表严格维持 **6 张表（`schema v3`）**：`workbench_knowledge_files`、`workbench_notes_fts`、`workbench_arch_snapshots`、`workbench_epics`、`workbench_gate_runs`、`workbench_code_files`。
- **零侵入既有 Schema**：严禁 `ALTER` 或改写 `dsh-superagent` 原有的 9 张表（`AddColumns` 会比对 `sqlite_master` `sql`），严禁覆盖 `kv['schema']`（Workbench 元信息使用 `kv['workbench-schema']`）。
- **单测存储一致**：所有单元与集成测试一律使用真实 `node:sqlite` `:memory:` 数据库，严禁维护第二套手写内存存储后端。

---

## 3. 铁律 3 — 模型工具与上下文红线
- **单轮工具上限**：任意模型轮次暴露的工具总数严控 **≤ 15 个**。
  - 独立角色 Preset（秘书 / 参谋 / 书记 / 审阅者）按白名单挂载 **6–10 个**工具（含渐进披露 `skill` 及角色专属 `graph_lint`/`graph_maintain`/`epic_plan`）；
  - Worker 会话上新增的 Workbench 工具总数不超过 **5 个**（`code_symbols`、`workspace_diff`、`graph_look`、`graph_find`、`note_record`），配合可信闭包与精简输出控制单轮负载。
- **参数严格扁平**：工具 Schema 遵守 `@deepseek-ai/dsh-tools` 契约，所有入参字段保持扁平原始类型或简单枚举，严禁深层嵌套 `oneOf`/`union`。
- **上下文闭包注入**：`repo`、`ticketId`、`branch`、`workspaceRoot`、`sessionId` 等已知运行时上下文由插件闭包自动注入，严禁要求模型在工具参数中重复传入。
- **输出有界**：所有代码符号查询、Diff、重复代码报告与门禁 `stderr` 透传必须执行确定性字节/条数上限截断与游标分页，严禁把未裁剪的大文件或长日志灌入上下文。

---

## 4. 铁律 4 — Prompt Prefix Cache 与角色/会话边界
- **严格保护 KV Prefix Cache**：严禁在会话中途改写或重排静态 `ctx.systemPrompt.section()` 前缀；会变化的动态状态（如 `.workbench/` 标脏摘要、当前 Epic 节点状态）只能通过 `ctx.systemPrompt.context()` 以尾部 `user/message` 快照按需注入（`domain_knowledge` / `project_memory` 外部 `KnowledgeMemorySource` 必须严格校验 `containsKnowledgeAssumptions === false` 与 `allowedRoles.includes('reviewer')` 双显式白名单后方可暴露给审阅者；Epic 收口反思笔记写入 `.workbench/notes/reflections/`，复用 `kind: 'reflection'`，绝不新增第 7 张表）。
- **尊重 Router `complete: true` 约束**：`dsh-superagent` 主路由 Session (`masterId`) 在 `dsh-superagent-policy` 上设置了 `complete: true`，会丢弃外部追加的 `systemPrompt.section`。秘书 / 参谋 / 书记 / 审阅者必须作为独立 `dsh-workbench-*` Agent Preset（`order: 92–95`）注册，不强改 `masterId` 提示词。
- **「问一问」只读派生**：基于 DSH append-only 会话事件日志通过 `ctx.sessions.fork` + 只读 `tools.restrict` 派生临时只读会话，严禁修改工作树文件或污染原会话前缀缓存。
- **「直接干预」安全点优先**：优先通过 DSH 原生安全点（`agent.cancel` / `sessionController.prompt(..., 'steer')`）在 `preStep` / 流中断 / `ToolBatch` 边界停靠，中断或崩溃恢复后强制执行 K3 副作用核对。

---

## 5. 铁律 5 — Cordis 非侵入装配与真实钩子纪律
- **禁止猜测上游 API**：一切接入点以 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 中经过源码实查的接口为准。
- **装配方式**：通过根 `package.json#dsh.bundle.patch` 指向 `./cordis.patch.yml` 注册插件（注意 DSH 启动时会清空 profile `cordis.yml` 为 `[]`，且 patch 中的 `config` 为整对象覆盖）。
- **绕过 `tools.restrict()` 屏蔽**：`dsh-superagent` 在 `ctx.on('agent/created')` 中对 Router、Worker 及其子代理调用了 `agent.ctx.tools.restrict({ allow })`，全局 `ctx.tools.register` 会被掩蔽；面向执行会话的 Workbench 工具**必须**在 `ctx.on('agent/created', ({ agent }) => agent.ctx.tools.register(...))` 中注册至 `own.candidates`。
- **PR 前门禁拦截**：上游不存在 `before_pr` 钩子；必须在 `quality-gate` 中通过 `ctx.on('tools/pre-execute', ...)` 与 `ctx.tools.guard(...)` 拦截 Worker 的 `bash`/`pwsh`（`gh pr create` / `git push`）及 `orchestrator_report`（`pr_number` / `ready`）。失败时在重试上限内透传原始失败命令与截断后 verbatim `stderr` 返工，超限后升级人工/审阅者。
- **Web 路由与 UI 扩展**：`dsh-superagent` 的 `/orchestrator` 禁止前缀复用且前端 Tab 封闭；Workbench 后端统一挂载独立 `/workbench` 前缀（强制 loopback + `sameOrigin` + 鉴权，SSE 返回 `text/event-stream` 以自动绕过 gzip），前端以独立 `dsh.client` bundle 注册 DSH Web Shell Slot（`'sidebar.panellist'` + `'main'` 及右侧栏 Tab）。

---

## 6. 铁律 6 — 路径安全与多语言分析纪律
- **边界与脱敏**：一切工作区文件读取必须经由统一路径边界适配器校验（`realpath` + `lstat` + `O_NOFOLLOW`），强制拦截 `.git`、`.env*`、SSH/GPG 私钥及 `.workbench/local` 等敏感前缀；独立审阅者按规则隔离 `.workbench/` 知识文件，避免评审偏差。
- **C++ / Python 沙箱调用**：C++ 分析通过 `scripts/cpp-source-query.py` 使用 `ctypes.CDLL` 加载显式 `libraryPath`（默认 `/usr/lib/llvm-18/lib/libclang.so.1`），并以 `python3 -I -S` + 最小环境变量隔离启动；Python 分析优先使用 Python 3.12 标准库，Jedi `analyzers.zip` 缺失时平滑降级，不得阻断主流程。

---

## 7. 铁律 7 — 视觉规范与里程碑验收底线
- **视觉与前端契约**：`workbench-ui` 严格采用 TypeScript + React + Vite 构建，像素级复刻 `kit.css` / `DESIGN.md` 黑灰极简色板 Token、双图方格树（每梳 `≤ 12` 格、纯色块映射状态）与纯 CSS 280ms 延迟 `.hcard` 悬停卡，后端收敛为 ~20 个聚合 API + 增量 SSE。
- **代码质量**：严格 TS (`strict: true`, `noUncheckedIndexedAccess: true`)，禁止 `any` 逃逸与空 `catch`；不重复造轮子，抽离共享纯函数。
- **里程碑验收门禁**：每个里程碑（M1–M4）及后续 Track 合入 `main` 必须同时满足：
  1. `pnpm -r build && pnpm -r typecheck && pnpm -r --workspace-concurrency=1 test` 全绿（含 `:memory:` SQLite 确定性测试）且 `pnpm test:e2e`（真实 DSH Host CLI + `cordis.patch.yml`）全通过；
  2. 需要真模型验证的任务跑通真实模型闭环（`.eval-bench --runner dsh` 需在环境提供 `DEEPSEEK_API_KEY`）并留下可复验输出；
  3. 确认 `../refs/*` 保持 `dirty=0`，无残留后台监听进程。
