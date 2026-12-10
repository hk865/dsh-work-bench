# `dsh-workbench` 架构设计与上游契约对齐

> **基线状态**：基于 `main`（`6fbedd1`）。宿主 `orchestrator.sqlite` 的 `schema v3` 严格保留 **6** 张逻辑表（5 张普通业务表 + 1 张 FTS5 虚表，不计 FTS5 内部影子表）。派生索引单独存放在 `.workbench/local/index.sqlite`，可删除并从真源重建，无需扩充宿主表结构。
>
> **知识存储**：`knowledgeMode: auto | repo | shadow | off` 控制知识真源的位置或关闭知识存储。`repo` 将明文放在仓内 `.workbench/`，`shadow` 使用仓外 `$DSH_HOME/workbench-shadows/<repoHash>/.workbench`，知识文件和派生索引都不进入 Git 工作树。`graph_maintain` 的 `storage_status` 查询存储状态。`promote_to_repo` 和 `move_to_shadow` 分别对应 `migrateKnowledge` / `migrateKnowledgeStorage` 的 `shadow_to_repo` 和 `repo_to_shadow` 方向。
>
> **定位**：本文是整个项目的**唯一架构与技术细节白皮书**——统一沉淀 DSH/Superagent 宿主接入契约、SQLite 6 表 DDL 唯一真源，以及底层**核心工程巧思与技术选型**（双图跨包联动状态机见 [ARCH-AND-TASK-GRAPH-DESIGN.md](ARCH-AND-TASK-GRAPH-DESIGN.md)，单包心智逻辑导读见 `docs/modules/*.md`，后续特性演进见 [ROADMAP-NEXT-FEATURES.md](ROADMAP-NEXT-FEATURES.md)）。引用自 `../refs/{deepseek-harness,dsh-superagent-prototype,coding-platform}` 的宿主接口均经过源码实查。

---

## 1. DSH 运行时与 Cordis 插件契约（`refs/deepseek-harness`）

### 1.1 Cordis 框架与配置 Schema 包
- **核心框架**：`@deepseek-ai/cordis`（`dsh-superagent` 参考基线为 `4.0.5-alpha.1`；`refs/deepseek-harness/vendor/cordis` 为 `4.2.0-alpha.2`；当前 `dsh-workbench` devDependency 为 `4.2.0-alpha.3`，peerDependency 放宽支持 `^4.0.5-alpha.1 || ^4.1.0 || ^4.2.0-alpha.3`），导出 `Context`、`Service`、`Plugin.Base`、`Inject`、`ctx.plugin`、`ctx.inject`、`ctx.effect`、`ctx.on` / `ctx.once`（`emit`、`waterfall`、`bail`、`parallel`、`serial`）、`ctx.isolate`、`ctx.intercept`。
- **插件配置 Schema**：`@deepseek-ai/schemastery`（devDependency 为 `3.20.0-alpha.3`，peerDependency 放宽支持 `^3.18.5-alpha.1 || ^3.19.0 || ^3.20.0-alpha.3`，含 `.volatile()` 补丁 P8），通过 `import s from '@deepseek-ai/schemastery'`（或默认导出 `Schema`）声明 `export const Config = s.object(...)`。
- **Context 类型扩展**：每个宿主或客户端插件通过 `declare module '@deepseek-ai/cordis' { interface Context { ... } interface Events { ... } }` 扩展类型。宿主图与客户端图运行在彼此隔离的 Cordis 实例中，通过 Typert（`@deepseek-ai/dsh-api-gateway`）桥接。

### 1.2 Bundle 发现机制：`cordis.patch.yml` 与 `cordis.yml`
- **关键运行时不变量**：`apps/cli/src/profile-boot.ts` 每次启动都会将 `$DSH_HOME/profiles/<name>/cordis.yml` 覆写为 `[]`（参见 `apps/cli/reference/README.md:13`）。DSH **不会**把 profile 目录下的 `cordis.yml` 当作手写主配置。
- **Bundle 清单（`package.json#dsh`）**（`packages/util/package-manifest/src/types.ts:32-41`）：
  ```json
  "dsh": {
    "manifestVersion": 1,
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "inject": ["..."] }
  }
  ```
- **Patch 叠加顺序**：
  1. 空根配置 `[]`
  2. 按 `dsh.profile.bundles` 顺序加载各个 Bundle 的 `dsh.bundle.patch`
  3. `$DSH_HOME/profiles/<name>/cordis.patch.yml`
  4. `$DSH_HOME/cordis.patch.yml`
  5. `--patch <path>` 命令行覆盖文件
- **Patch 合并语义**：`- insert: [{ id, name, config?, disabled?, inject?, isolate?, intercept? }]` 用于追加插件节点；`{ id, config }` 用于覆写既有条目，注意它会**整块替换 `config` 对象**而不是深合并（`vendor/include/src/patch.ts:165-178`）。`insert` 中的 `./` 相对路径会锚定到所在 patch 文件目录（`anchorInsertedPluginNames`，`packages/boot/app-boot/src/index.ts:566-576`）。
- **主目录隔离（`$DSH_HOME`）**：`resolveDshHome()`（`packages/util/home-paths/src/index.ts:101-137`）优先读取 `process.env.DSH_HOME`，否则回退到 `~/.dsh`。**`.env` 文件严禁设置 `DSH_*` 变量（`BOOTSTRAP_PREFIXES`，`app-boot/src/index.ts:163`）**，因此必须在父进程环境变量中导出 `DSH_HOME`。

### 1.3 模型工具系统（`@deepseek-ai/dsh-tools`，`ctx.tools`）
- 通过 `ctx.tools.register(definition)` 注册工具（`packages/core/tools/src/index.ts:34-38,166-196`）。
- 参数 Schema 既可使用 DSH `defineTool` DSL（`ParameterSchemaSpec` / `ValueSchemaSpec`，`packages/core/tools/src/schema.ts`），也可使用标准 JSON Schema（例如 `dsh-superagent/src/app/sessions.ts:208` 的 `z.toJSONSchema(schema)`）。
- 工具执行生命周期事件（`packages/core/tools/src/events.ts:18-49`）：
  - `'tools/pre-execute'`（waterfall，返回 `PreToolDecision`：`'allow' | 'deny' | 'cancel' | 'ask'`）
  - `'tools/execute'`（waterfall）
  - `'tools/post-execute'`（waterfall -> `'accept' | 'block'`）
  - `'tools/result'`（emit）
- 作用域隔离控制（`packages/core/tools/src/index.ts:261-359,533-550`）：
  - `agent.ctx.tools.restrict({ allow?, deny? })` 会过滤**继承/全局注册**的工具，但**保留 `own.candidates`**（即直接注册在当前 `agent.ctx.tools` 上的自有工具）。
  - `ctx.tools.guard(fn)` 提供单调拒绝检查，在 `tools/pre-execute` 之后执行。
  - `ToolBatch` 默认 `maxParallelToolCalls = 10`（`packages/core/tools/src/batch.ts:24`）。

### 1.4 系统提示词、角色预设与 KV 前缀缓存（`ctx.systemPrompt`、`ctx.agentPresets`）
- `ctx.systemPrompt`（`packages/core/system-prompt/src/index.ts:547-640`）：
  - `.section({ name, order, interpolate, text, complete? })`：用于静态或半静态系统指令。若设置 `complete: true`，会丢弃其他外部注入的 section（`L808-811`）。
  - `.context({ name, order, text })`：用于动态运行时事实，由 `RuntimeContextProjection`（`packages/core/agent-loop/src/runtime-context.ts:76-92`）**仅在内容发生变化时**投影为尾部 `user/message` 快照，从而保护模型 KV Prefix Cache 不被击穿。
  - `.variable(name, provider)` 与 `'system-prompt/assemble'` waterfall。
- **前缀缓存纪律**：常规系统提示词增量通过 `assembleSystemAdmission()`（`system-prompt/src/admission.ts:87-194`）以 `system/message`（`surfaceOp: 'append'`）追加；仅在压缩或切换 `complete` 模式时才全量重建（`surfaceOp: 'replace'`）。工具列表在会话轮次间保持稳定（中途变更会追加引用 `headerSeq` 的 `developer/message`）。
- **Agent Presets**：`ctx.agentPresets.register(...)`（`packages/preset/agent-preset-registry/src/index.ts:107-127`）或 `@deepseek-ai/dsh-agent-preset` YAML 条目可为每个角色预设挂载隔离的插件集合，避免服务污染根作用域。

### 1.5 文件系统、子进程与沙箱（`ctx.fs`、`ctx.subprocess`、`ctx.sandbox`）
- `ctx.fs`（`@deepseek-ai/dsh-fs`，`SandboxedFileSystem` 位于 `packages/fs/fs-sandbox/src/index.ts`）：封装 `resolve`、`processPath`、`stat`、`lstat`、`readText`、`readBytes`、`listDir`、`writeText`、`editText`、`patchText`、`deleteFile`、`moveFile` 以及 `fs/*-intent` waterfall 钩子。
- `ctx.sandbox`（`LocalSandboxProvider`，`packages/sandbox/sandbox-local/src/index.ts:178-185,553-564`）：
  - `PLATFORM_CHAINS.linux = ['bwrap', 'landlock']`。
  - **宿主机实测结果**：在启用了 AppArmor 非特权 userns 限制的 Ubuntu 24.04 上，`bwrap` 会退出 `1`（`bwrap: setting up uid map: Permission denied`）。DSH 会自动回退到 `landlock`：随 `@deepseek-ai/dsh@0.2.1-rc.3` 附带的 `@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run` 已在本机实测通过（`landlock-run --probe` -> `landlock: fully enforced`，`exit=0`）。
  - **Fail-Closed 规则**：若从 `refs/deepseek-harness` 源码构建运行且 `--host-addon-only` 跳过了 `landlock-run`、宿主机又无 `musl-gcc`，DSH 会直接抛出 `SandboxUnavailableError`（`SANDBOX_UNAVAILABLE`），**绝不会**静默退回无沙箱执行，除非显式设置 `DSH_PERMISSION_MODE=danger-full-access` 或配置 `sandbox.runnerCommand`（`dsh-superagent` 托管会话本身以 `danger-full-access` 运行）。

### 1.6 只追加事件日志、会话派生与安全点（`ctx.sessions`、`ctx.sessionQuery`、`ctx.sessionController`）
- `SESSION_FORMAT_VERSION = 4`（`packages/core/session/src/types.ts:90`），JSONL 模式默认持久化在 `$DSH_HOME/sessions/<projectKey>/<encodedSessionId>/session.v4.jsonl[.zstd]`；DSH `0.2.3` 起同时引入冷热分段 SQLite 会话存储（`$DSH_HOME/sessions/.segments/sessions.sqlite`，含 `sessions` 与 `cold_segments` 表），`workbench-ui` 已通过 [archived-sessions.ts](../packages/workbench-ui/src/adapter/archived-sessions.ts) 与 [archived-session-read.ts](../packages/workbench-ui/src/adapter/archived-session-read.ts) 提供拒绝软链（`.segments` / DB / `-wal` / `-shm`）的只读回退解析。
- `ctx.sessionQuery`（`@deepseek-ai/dsh-session-query`）：非激活式只读查询接口（`observeSession`、`readSession`、`listSessions`、`searchSessions`）。
- `ctx.sessions.fork`（`core/session/src/fork.ts:21-30`，`index.ts:1149-1201`）：复制闭区间事件前缀 `events[0..boundary]`，追加 `session/end-seed { inherited: true }`，并用 `openTurnClosers(..., { kind: 'forked' })` 收口未闭合尾部。
- `agent.cancel(cause, { keepInbox? })`（`agent-loop/src/agent.ts:188-198,285-591`）：在 `preStep`、流中断 `interruptedBlocks()`（`assistant/message { interrupted: true }`）、`ToolBatch` 中途（`TOOL_ABORTED_BEFORE_DISPATCH`）及崩溃恢复 `interruptedTurnClosers()` 上提供干净的停靠安全点。

### 1.7 WebServer、SSE 与前端 Slot（`ctx.webServer`、`ctx.slots`、`ctx.sidebarRightTabs`）
- `ctx.webServer`（`@deepseek-ai/dsh-host-webserver/src/index.ts`）：注册 `kind: 'exact' | 'prefix'` HTTP 路由（重复注册同路径 prefix 会抛错，`L522-524`）；`handler(req, res, peer)` 对 SSE 响应直接接管生命周期（返回 `Content-Type: text/event-stream` 时会在 `L322` 自动跳过 gzip 压缩）。
- `dsh.client` 前端 Bundle（`tsdown` CJS，经 `@deepseek-ai/dsh-client-modules` 由 `window.__ModuleLoader__.load` 加载）向 `ctx.slots` 注册组件（`'sidebar.panellist'` + `'main'`、`'sidebar.panellist.trailing'`、`'shell.overlay'`，或通过 `ctx.sidebarRightTabs` 注册 `'sidebar.right.pane.tab'`）。

### 1.8 运行时基线与 `0.2.1-rc.3` vs `0.2.3-alpha.4` 版本差异对照
| 对比维度 | `dsh-superagent` 参考基线（`0.2.1-rc.3`） | `dsh-workbench` 当前基线（`0.2.3-alpha.4`） | 对 `dsh-workbench` 的影响 |
|---|---|---|---|
| Node `engines` | `^22.19.0 \|\| >=24.0.0` | `^22.19.0 \|\| >=24.0.0`（支持内置 `node:sqlite`；建议 Node 24） | `dsh-workbench` 已升级至 `engines.dsh: "^0.2.3-alpha.1"` 并用 `@deepseek-ai/dsh@0.2.3-alpha.4` 跑通全量 E2E |
| `@deepseek-ai/cordis` | `4.0.5-alpha.1` | `4.2.0-alpha.3` | 5 包 `peerDependencies` 放宽为 `^4.0.5-alpha.1 \|\| ^4.1.0 \|\| ^4.2.0-alpha.3`（`schemastery` 同理放宽至 `^3.20.0-alpha.3`），同时兼容新旧宿主 |
| `WebRoute.auth` 与跨站拒绝 | 隐式按 cookie / sameOrigin 校验 | 默认 `'required'`；跨站请求在进入插件路由前直接返回 HTTP `403` 纯文本 `'forbidden'` | Workbench `/workbench` 路由保持 cookie/launch-token 鉴权与 loopback `sameOrigin`，E2E 兼容纯文本 `403 'forbidden'` 与 JSON 拒绝体 |
| 历史归档会话存储 | `sessions/<project>/<id>/session.v4.jsonl` | 增加 `.segments/sessions.sqlite`（`sessions` + `cold_segments`） | `archived-sessions.ts` 兼容 JSONL 与 SQLite 只读分段读取（同 fd `fstat` 边界读 + 软链拒绝） |
| `dsh` 可执行文件 | `@deepseek-ai/dsh@0.2.1-rc.3` | `@deepseek-ai/dsh@0.2.3-alpha.4` | 本地与 CI E2E 使用 `@deepseek-ai/dsh@0.2.3-alpha.4` 验证完整宿主契约 |

---

## 2. `dsh-superagent-prototype` 架构与 5 个非侵入扩展点

### 2.1 核心主流程（`docs/000`–`008` 与 `src/`）
- **接入与 Observe 模式**：`SourceKind` 插件（`github`、`feishu`）把 `Trigger` 推入 `Intake.receive()`（`src/core/intake.ts`）。已订阅线程唤醒既有 Ticket；未归属线程汇总成 `Evals` -> 经过确定性 `policy.gate()`（`src/policy.ts`，含 `src/admission.ts` 3 格矩阵）-> 由 `MasterAssessor`（`ROUTER_PRESET` 的 `masterId` 会话）裁决。在默认 `eval.mode = 'observe'` 下，推断为受理的条目会被降级为 `ignore` 并记录 `audit.would_accept = true`，不实际派发 Ticket（`src/policy.ts:55-58`）。
- **执行与 Worktree 隔离**：通过的请求生成 `Ticket`（`src/core/tickets.ts`，`src/core/stage.ts` 7 阶段状态优先级）。`DshExecutor`（`src/executor/dsh.ts`）在隔离 worktree `<kebab-name>-<ticketId.slice(0,12)>` 中运行 `settings.executor.prepare`，安装 shims（`worker-bin`、`worker-gitconfig`，`src/infra/environment.ts`），并用 `WORKER_PRESET` 拉起 `worker-<ticketId>`（前台 shell/job 默认 5 秒转后台，`maxWorkers` + 1 个 `'person'` 槽位）。
- **副作用与 Outbox**：使用持久化 SQLite `effect` 队列（`assessment`、`launch`、`delivery`、`relay`、`notice`、`reply`）以及幂等有序 `outbox` 投递（`src/app/effects.ts`、`src/app/outbox.ts`）。

### 2.2 既有 `node:sqlite` 存储（`<stateDir>/orchestrator.sqlite`）
- **驱动与并发锁**：采用 Node 内置 `node:sqlite`（`DatabaseSync`，`src/app/store.ts:2`），启用 `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`，跨进程通过 `proper-lockfile`（`lockSync(stateDir)`）加目录锁，进程内嵌套事务通过 `SAVEPOINT`（`store.atomic()`）实现。
- **既有 9 张表**（`src/app/store.ts:30-44,64,71-87`）：`kv`（内含 `'schema' = 11`）、`trigger`、`disposition`、`thread`、`ticket`、`decision`、`outbox`、`trigger_thread`、`effect`（包含生成列与部分索引；启动时会在 `L107-111` 通过比对 `sqlite_master` 的 `sql` 文本校验结构）。

### 2.3 五个非侵入扩展接入点（严禁修改参考仓源码）

```mermaid
flowchart LR
  subgraph DSH["上游宿主与可选编排器 (refs 只读)"]
    RUNTIME["DSH Runtime\ntools / systemPrompt / sessions / skills / presets / webServer"]
    SUPER["dsh-superagent (可选)\norchestrator.store.db + worker-<ticketId>"]
  end

  subgraph WB["dsh-workbench 五大非侵入接入点"]
    P1["1. 共享 SQLite\ngetSqlStore() 复用 store.db + atomic()"]
    P2["2. PR 出口拦截\ntools/pre-execute 替代 before_pr"]
    P3["3. 绕过 tools.restrict()\nagent/created 直接挂 own.candidates"]
    P4["4. 避开 Router complete:true\n独立 Presets 92-95 + systemPrompt.context()"]
    P5["5. 独立 Web 前缀与 Slot\n/workbench (loopback+token) + client Slot"]
  end

  SUPER -.-> P1
  RUNTIME --> P2
  RUNTIME --> P3
  RUNTIME --> P4
  RUNTIME --> P5
```

1. **共享 SQLite（`store.db` + `store.atomic()`）**：
   - `Runtime` 通过 `super(ctx, 'orchestrator')` 暴露自身（`src/app/runtime.ts:88`）。虽然 TS 类型声明将 `ctx.orchestrator` 收窄为 `SourceHost`，但运行时对象实际上就是 `Runtime`，内部持有 `readonly store: { db: DatabaseSync; atomic: <T>(op: () => T) => T }`。
   - `workbench-graph` 注入 `['orchestrator']`，通过类型化适配器接口读取 `(ctx.orchestrator as OrchestratorRuntimeInternal).store`（单测下可直接传入 `:memory:` `DatabaseSync`），初始化 `workbench_*` 扩展表，并将版本号保存在 `kv['workbench-schema']`（当前版本 `3`，绝不改动上游 9 张表及 `kv['schema']`）。
2. **PR 前门禁拦截（替代并不存在的 `before_pr`）**：
   - **源码实查结论**：上下游仓库均**不存在** `before_pr` / `beforePr` 钩子。Worker 是通过 `bash`/`pwsh` 执行 `gh pr create`（`worker-bin/gh`）并在 `orchestrator_report` 中回报 PR 编号（`src/app/tools/executor.ts:82-102`），而 `Engine` `DomainEvents` 是 `Runtime` 私有成员。
   - **实现方案**：`quality-gate` 挂载 `ctx.on('tools/pre-execute', ...)`（waterfall）与 `ctx.tools.guard(...)`：当 `exec.agent?.id.startsWith('worker-')` 且（工具为 `bash`/`pwsh` 匹配 `gh pr create` / `git push`，或工具为 `orchestrator_report` 且 `pr_number != null || state === 'ready'`）时，执行配置的命令与不变量检查，核对 K3 副作用，并按项目配置采集架构差异和重复候选。两项静态检查默认提供审阅证据，显式设为 `blocking` 的检查失败才直接阻断。必检项失败或审阅要求返工时，在重试次数上限内返回 `{ kind: 'deny', reason }` 并透传原始命令与截断后 `stderr`，超限则升级为 `escalated`（转交人工/审阅者）。
3. **绕过 `tools.restrict()` 掩蔽**：
   - `Sessions.decorate`（`src/app/sessions.ts:263,293`）在 `ctx.on('agent/created')` 中对 `masterId`、`worker-<ticketId>` 及 Worker 子代理调用了 `agent.ctx.tools.restrict({ allow: ... })`，导致全局 `ctx.tools.register(...)` 工具不可见。
   - **实现方案**：面向会话的工具在 `ctx.on('agent/created', ({ agent }) => ...)` 中直接调用 `agent.ctx.tools.register(...)` 注册到当前 Agent 的 `own.candidates`，天然豁免 `restrict()` 白名单过滤。
4. **尊重 Router `complete: true` 约束**：
   - `masterId` 在 `dsh-superagent-policy` 上设置了 `complete: true`（`src/app/sessions.ts:249`），会丢弃外部给 Router 注册的 `systemPrompt.section`。
   - **实现方案**：只对非 Router 的工作会话注入 `systemPrompt.section` / `context`；秘书、参谋、书记、审阅者作为独立 `dsh-workbench-*` Agent Preset（`order: 92–95`）注册。
5. **独立 `/workbench` 路由与客户端 UI Slot**：
   - `dsh-superagent` 的 `src/client/app.tsx` 页签写死且 `ctx.webServer.register` 禁止 `/orchestrator` 重复前缀。
   - **实现方案**：`workbench-ui` 挂载独立的 `/workbench` 路由前缀（强制 loopback `127.0.0.1` + `sameOrigin` + 鉴权，SSE 返回 `text/event-stream`），并通过 `dsh.client` 接入 DSH Web Shell Slot。

---

## 3. 共享 SQLite 扩展 Schema（`schema v3`，严格 6 张逻辑表：5 张普通表 + 1 张 FTS5 虚表，不含 FTS5 内部影子表，≤ 6 红线）

与 [packages/workbench-graph/src/schema.ts](../packages/workbench-graph/src/schema.ts) 保持 100% 一致。所有表全部遵循**「核心关系列 + JSON 扩展列」**原则，运行在 `<stateDir>/orchestrator.sqlite`（单测为 `:memory:`），开启 `WAL` 与 `FTS5 trigram`：

```mermaid
erDiagram
  workbench_knowledge_files ||--o| workbench_notes_fts : "doc_id == rowid (notes)"
  workbench_knowledge_files }o--o{ workbench_code_files : "repo_key + basisFiles"
  workbench_arch_snapshots ||--o{ workbench_epics : "baseArchSnapshotId / archSnapshotId"
  workbench_epics ||--o{ workbench_gate_runs : "node.ticketId -> ticket_id"
```

```sql
-- 1. 受跟踪的 .workbench/ 明文知识文件元数据与 gitBlobId 标脏状态（doc_id 与 FTS rowid 严格绑定）
CREATE TABLE IF NOT EXISTS workbench_knowledge_files (
  doc_id        INTEGER PRIMARY KEY,
  repo_key      TEXT NOT NULL,
  line_ref      TEXT NOT NULL,
  path          TEXT NOT NULL,
  kind          TEXT NOT NULL,                  -- 'architecture' | 'module' | 'note'
  blob_sha      TEXT NOT NULL,                  -- gitBlobId(body, sha1|sha256)
  verify_state  TEXT,                           -- NULL | 'needs_verification'
  verify_reason TEXT,                           -- NULL | 'external_edit' | 'merged' | 'joined_existing_checkout'
  meta_json     TEXT NOT NULL DEFAULT '{}',
  updated_at    TEXT NOT NULL,
  entity_id     TEXT,                           -- 冗余实体 ID 加速精确匹配
  codec_rev     INTEGER NOT NULL DEFAULT 0,
  write_rev     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (repo_key, line_ref, path)
);
CREATE INDEX IF NOT EXISTS workbench_kf_blob
  ON workbench_knowledge_files (repo_key, line_ref, blob_sha);
CREATE INDEX IF NOT EXISTS workbench_kf_entity
  ON workbench_knowledge_files (repo_key, line_ref, kind, entity_id, path)
  WHERE entity_id IS NOT NULL;

-- 2. 支持中英文子串检索的 FTS5 trigram 全文虚表（rowid 对齐 workbench_knowledge_files.doc_id）
CREATE VIRTUAL TABLE IF NOT EXISTS workbench_notes_fts USING fts5(
  repo_key UNINDEXED,
  note_id UNINDEXED,
  anchor,
  topic,
  conclusion,
  body,
  tokenize = 'trigram'
);

-- 3. 源码观测图谱、正式架构对比 diff 与重复代码快照
CREATE TABLE IF NOT EXISTS workbench_arch_snapshots (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  kind TEXT NOT NULL,                           -- 'observed' | 'formal_diff' | 'duplicates' | 'file_graph' | 'file_graph_seq'
  summary_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_arch_repo_time
  ON workbench_arch_snapshots (repo_key, created_at DESC);

-- 4. Epic DAG 任务拆解与模块接口契约（plan_only / execute）
CREATE TABLE IF NOT EXISTS workbench_epics (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  root_ticket_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,                         -- 'draft' | 'awaiting_confirm' | 'active' | 'done' | 'cancelled'
  mode TEXT NOT NULL,                           -- 'plan_only' | 'execute'
  dag_json TEXT NOT NULL,
  contracts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_epics_repo
  ON workbench_epics (repo_key, status, updated_at DESC);

-- 5. PR 前确定性门禁、独立 Reviewer 与 K3 副作用评估流水
CREATE TABLE IF NOT EXISTS workbench_gate_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  pr_number INTEGER,
  attempt INTEGER NOT NULL,
  verdict TEXT NOT NULL,                        -- 'pass' | 'retry' | 'escalated'
  k3_effects TEXT NOT NULL,                     -- 'none' | 'changed' | 'unknown'
  reviewer_session_id TEXT,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_gate_ticket
  ON workbench_gate_runs (ticket_id, attempt DESC);

-- 6. M1 单文件结构化符号缓存表（v3 新增，受控写穿、按 blob_sha 校验、有界记录大小）
CREATE TABLE IF NOT EXISTS workbench_code_files (
  file_id         INTEGER PRIMARY KEY,
  repo_key        TEXT NOT NULL,
  scope_id        TEXT NOT NULL,
  path            TEXT NOT NULL,
  language        TEXT NOT NULL CHECK (language IN ('typescript', 'python', 'cpp')),
  blob_algo       TEXT NOT NULL,
  blob_sha        TEXT NOT NULL,
  parser_key      TEXT NOT NULL,
  coverage        TEXT NOT NULL CHECK (coverage IN ('full', 'partial', 'error')),
  exact           INTEGER CHECK (exact IN (0, 1)),
  byte_size       INTEGER NOT NULL CHECK (byte_size >= 0),
  non_blank_lines INTEGER CHECK (non_blank_lines IS NULL OR non_blank_lines >= 0),
  facts_json      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  write_rev       INTEGER NOT NULL DEFAULT 1,
  UNIQUE (repo_key, scope_id, path)
);
```

- **原子版本迁移**：`ensureWorkbenchSchema` 支持 `v1 -> v2 -> v3` 幂等迁移，严格拒绝 `schema > 3` 的降级覆盖；`v1 -> v2` 重建 `workbench_knowledge_files` 并重新校准 `workbench_notes_fts.rowid = workbench_knowledge_files.doc_id`，彻底消除孤立幽灵文本与错位行。

---

## 4. 五插件架构、工具预算与控制平面设计

### 4.1 插件依赖与运行时交互拓扑

```mermaid
flowchart TB
  DSH["DSH Runtime\n(tools / systemPrompt / sessions / skills / presets / webServer)"]
  SUP["可选外部桥接: dsh-superagent\n(同驻共享 orchestrator.store.db; 无则自动回退本地 SQLite)"]
  EVAL["仓外评测: ../.eval-bench\n(--patch dsh-workbench/cordis.patch.yml)"]

  CA["@dsh-workbench/code-analysis (M1)\nTS/Py/C++ 静态图 + L1 LRU + 隔离 TreeProbe"]
  WG["@dsh-workbench/workbench-graph (M2)\n.workbench/ 真源 + 6 表库 + RoleContextProvider"]
  RE["@dsh-workbench/roles-epic (M3a)\n5 角色 + Epic DAG + Dispatcher + Worktree"]
  QG["@dsh-workbench/quality-gate (M3b)\nPre-PR 门禁 + K3 + 双轴归约 + Reviewer 守卫"]
  UI["@dsh-workbench/workbench-ui (M4)\nAdapter 投影 + /workbench HTTP/SSE + Eval 导出"]

  CA -->|"ProjectFileGraphV1 / PathBoundary / gitBlobId"| WG
  WG -->|"SqlCodeIndexStore (第6张表 L2 写穿)"| CA
  WG -->|"getSqlStore() + 12 KiB ContextProvider + 图工具"| RE
  CA -->|"captureWorktreeTreeOid()"| RE
  WG -->|"共享门禁流水与正式架构差异"| QG
  CA -->|"当前工作树的差异与重复候选"| QG
  QG -->|"GateRun verdict -> handleNodeOutcome()"| RE
  WG -->|"语义链 / verifyNote / traceDiff"| UI
  RE -->|"onEpicEvent -> SSE / WorkScope"| UI
  QG -->|"gateRuns / unknownReviews"| UI
  CA -->|"ObservedGraph / probe diffstat"| UI

  DSH -.->|"Cordis Context & Lifecycle"| CA
  DSH -.->|"tools / systemPrompt / sessions / webServer"| RE
  SUP -.->|"ticketId / orchestrator.store"| WG
  EVAL -.->|"A/B 实验组加载 Bundle"| UI
```

### 4.2 工具预算与契约纪律（每轮暴露 `≤ 15` 个工具）
- **Worker 侧仅增量挂载 5 个扁平工具**（所有内部参数如 `workspaceRoot`、`freshnessMode`、`writeThrough` 均由可信闭包或插件配置注入，绝不暴露给模型参数 Schema）：
  1. `code_symbols`（M1）：查询单文件/前缀的符号、定义、引用、导入或调用关系；支持 `limit` 分页截断。
  2. `workspace_diff`（M1）：对比 Git 变更行数及重复代码候选。
  3. `graph_look`（M2）：支持 `view = 'doc' | 'tree' | 'trace'`、`direction = 'downstream' | 'upstream'` 与 `cursor` 分页，查看架构总览、3 层模块文档、`file_graph` 零冷扫描邻域拓扑树或 `flow.steps` 独立轨迹。
  4. `graph_find`（M2）：基于 `meta_json.anchors[]`、模块元数据与 FTS5 trigram（短词触发词表混合降级）按相关性 + 有效状态排位检索，支持 `format = 'md' | 'json'` 与安全 `supersedes` 同域折叠。
  5. `note_record`（M2）：把节点/边锚定（含 `EdgeAnchorV1`、`docOrder`、`basisPolicy`、`steps`）笔记原子写回 `.workbench/notes/` 并带 CAS 更新索引；Worker 强制禁止写入 `verified` 或声明 `supersedes`，可信闭包 `actorRole` 锁定 `updatedBy`。
- **独立角色 Preset 工具限制**：4 个独立预设（`order: 92–95`）每轮只开放 **6–10 个**必要工具（含渐进式披露 `skill` 工具），远低于 `15` 个红线。

### 4.3 核心工程巧思、底层技术选型与控制平面
1. **M1 轻量静态引擎选型与“顺手维护缓存”机制（`code-analysis`）**：
   - **为什么不用重型 IDE LSP 常驻集群**：多 Worktree 并行跑短寿命 Worker 时，为每个工作树起 `tsserver` / `pyright` / `clangd` 进程集群会导致内存暴涨、冷启动慢且易残余孤儿进程。因此按三门语言分别采用可控轻引擎：**TypeScript** 内嵌 `typescript` 编译器 + `typescript-light-scan.ts`（单文件直走快路径）；**Python** 使用 `python3 -I -S` 隔离站点包运行标准库 `ast`（`scripts/python-source-query.py`，零外部依赖）；**C++** 同样以 `python3 -I -S` 跑 `scripts/cpp-source-query.py` 动态加载 libclang 共享库并存进专用 `CppSourceIndex`，可随 `service.close()` 同步干净卸载。
   - **借 `tools/pre-execute` & `tools/result` 顺手维护语言缓存**（`code-analysis/src/index.ts#L172-L245`）：
     - **读即预热**：成功调用 `read` / `read_file` / `view_file` / `cat` 后记录访问并在后台异步 `warmPathCache`，紧接着的 `code_symbols` 直接命中；
     - **写分级失效**：写普通源码只做单路径 `invalidatePath`；改到 `package.json`、`tsconfig.json`、`pyproject.toml`、`compile_commands.json`、`CMakeLists.txt` 自动升级为全工作区 `invalidateWorkspace`；
     - **Shell 夹心增量探脏**：`bash`/`pwsh` 执行前先在 `tools/pre-execute` 隔离拍 `preShellTrees`，执行后在 `tools/result` 跑 `probeDirtyPaths`（隔离 `GIT_INDEX_FILE` + `GIT_OBJECT_DIRECTORY` + 只读 `GIT_ALTERNATE_OBJECT_DIRECTORIES`）算 `git diff-tree`，超 `BASH_PROBE_MAX_INCREMENTAL_PATHS = 200` 路径或异常则退回 `full_fallback`，**零污染真实 `.git/objects`**。
   - **L1 有界 LRU + L2 SQLite 四路等价 & 防复活**：`WorkingSetCodeIndex` 与 `workbench_code_files` 每次命中必经 `PathBoundary` 实核 `blob_sha` 与元信息，做到 `cache-off` / `cold` / `LRU` / `SQLite` 四路等价；内部推进 `workspaceInvalidationGen` 与上限 `4096` 的 `pathInvalidationGen`，拒绝滞后异步解析写脏新缓存；Reviewer 的静态查询由工具闭包固定使用 `freshnessMode: 'strict'`，以当前工作树为审阅依据。

2. **M2 Git 明文真源、受控探针、混合检索与体检阈值（`workbench-graph`）**：
   - **为什么 `.workbench/` 放 Git、SQLite 只做可重建索引**：规范 ASCII JSON 与“一笔记一文件”支持多人/多机分布式协作与未来 Git 原生三方合并（二进制 SQLite 不可合并）；支撑现行分支与 Worktree 并发版本管理（`line_ref`）；让知识改动与代码改动在 Commit / PR / Eval 轨迹中并排呈现归因。
   - **Git 状态探测与非 Git 指纹**（`git-probe.ts`）：通过 `git --no-optional-locks status --porcelain=v2 -z --branch --no-ahead-behind --untracked-files=all`（强制 `LC_ALL=C`/`GIT_OPTIONAL_LOCKS=0`）解析变更与重命名，并经 `probeGitIgnoredPaths`（`git check-ignore -z --stdin`）识别被 `.gitignore` 规则遮蔽的已注册 `basisFiles`；非 Git 仓库同步计算 `.workbench/` 元信息指纹与 `basisFingerprint`。
   - **单飞合并调度器**（`ReconcileScheduler`，`reconcile-scheduler.ts`）：按 `(repoKey, lineRef)` 维护 `requestedGen` / `appliedGen`、`baselineEpoch`、`observedRepairKeys`、唯一 `inFlight` 与串行 `probeInFlight`/`probePending`。`ensureFresh('hybrid')` 在无 pending 且无在途任务时 **0 磁盘 / 0 Git I/O**（为高频只读延迟主动放弃对绕过钩子改盘的瞬时强一致）；触发 `tools/result`（写入 `.workbench/` 或已注册 `basisFiles` / 目录前缀 / 工作区别名，Reviewer 入口最先跳过零读库并透传 `lineRef`）或 Worker `agent/status === 'idle'` 时探测合并，运行期间有新写入自动闭环补跑（连错上限 3 次），`close()` 同时等待 `inFlight` 与 `probeInFlight` 落定；`strict` 等在途结束后实盘重扫。`runLook(note)` 共用 `evaluateNoteBasisFreshness`（`computeBasisHashes(..., { onFileBytes })` 流式提取 `computeSymbolSignatureMapFromBytes`，且仅 `basisPolicy === 'export-contract'` 允许签名一致豁免纯实现改动），存在偏差时仅同步 `markDirtyForObservation` 做去重只读信号修复，且 `module:`/`doc`/`tree`/`trace`（`depth=1`）均保持 **0 次** `codeAnalysis` 调用（`Tree`/`Trace` 仅复用 `workbench_arch_snapshots` 的 `kind='file_graph'` 快照）。
   - **中英文混合召回与中文适配体检阈值**：`runFind` 对 `>= 3` 字符走 FTS5 `trigram` + 加权 `bm25(0, 0, anchor:4, topic:6, conclusion:2, body:1)`，对 `< 3` 字符短词走精确子串过滤，统一按 `matchTier > fieldTier > intraScore` 排序；P2 默认阈值已调优为**单条正文 `4096 B`（硬读取上限 `4 MiB`）、单模块 `12` 条 / `16384 B`、未复核 `observed` 草稿 `16` 条**（适配阶段收口 Scribe 批整理），且 `classifyFragmentedModule` 仅数归属于本模块的子目录（排除外部文档引用）防误拆。
   - **Reviewer 的知识读取与停机顺序**（`workbench-graph/src/index.ts`）。Reviewer 从空切片启动，独立检查代码后可主动用 `graph_look`、`graph_find` 核对契约与人类决策。图谱写入由其他授权角色承担。停机时先摘除监听与定时器，等待 `scheduler.close()` 收敛后再关库。

3. **M3a `12 KiB` 注水式上下文、并发占位与 Worktree 重启恢复（`roles-epic`）**：
   - **`12 KiB` 注水式动态上下文分配**（`roles-epic/src/index.ts` `MAX_ROLE_CONTEXT_TOTAL_BYTES = 12288`）：两轮探测——返回 `unavailable` / `restricted` / empty 的切片退让出零预算；总和超 `12 KiB` 时保全短切片，剩余配额均分重投影，并按 Unicode 码点安全裁剪 UTF-8。
   - **首个 `await` 前占位 & 重启 Fail-Closed**：`dispatchRunnable` 在首个异步 I/O 前同步锁入 `claimedNodeKeys`；显式 `worktree` 建树失败绝不回退共享目录；`recordNodeAttemptStart` 将 `repoRoot`、`worktreeId`、`worktreePath` 持久化进 `attempts[]`；结算经 `resolveWorktreeBindingForSettlement` 三层恢复，遇冲突立即 `git merge --abort` 升级 `escalated`，目录失踪但 `isBranchMergedOrAbsent` 检出未合入提交则 Fail-Closed 标 `blocked`。

4. **三层门禁如何决定能否提交 PR**
   - **物理与执行不变量。** `PathBoundary` 限定访问范围，Worktree 锁保护并发操作，结算时核实分支已合入。评测前还原指定的不可变文件，使评测使用既定基准。门禁保留 `commands[]` 的真实退出码与 stderr，执行自定义 `invariantCheckers`，并要求本轮 `k3Effects === 'none'`。Agent 的结论无法豁免这些条件。
   - **项目规范与契约。** 仓库配置选择检查项，`.workbench/` 声明模块与接口契约，`.workbench/skills/` 记录项目规程。启用 `runFormalDiff` 或 `runDuplicateCheck` 后，两项检查均使用 `strict` 新鲜度。架构对比关闭快照写入，重复检测开启 `includeDuplicates`。`formalDiffMode` 和 `duplicateCheckMode` 各自默认 `'advisory'`，发现进入 `advisoryEvidence`，摘要标记为 `[ADVISORY]`。只有项目将对应模式显式设为 `'blocking'`，该项失败才直接阻断 Pre-PR。检查中止仍返回 `{ kind: 'cancel' }`。
   - **Agent 语义裁决。** Reviewer 根据代码、验证结果与项目契约判断新增依赖是否越界、重复块是否需要重构。合入冲突时先保留工作树与分支，再由 Advisor 对照双方契约确定消解方案。返工触顶时由 Advisor 根据历次失败重拟计划，审阅中发现的陈旧知识交 Scribe 重验。

5. **M4 + Tracks 1–4 增量投影、记忆闭环与诚实 UI（`workbench-graph` / `roles-epic` / `quality-gate` / `workbench-ui`）**：
   - **双轨增量导出与 Eval-to-Skill 闭环**（现统一收口于 `quality-gate/src/trace-exporter.ts` `exportEpicEvalBundle` 与 `quality-gate/src/skill-candidates.ts`，`workbench-ui` 保留兼容重导出）：汇集“项目侧”（`startTreeOid..endTreeOid` 经隔离 `getWorkspaceProbeGitEnv` 统计 diffstat + `compareArchitecture` 当前正式架构与观测架构差异）与“Agent 侧”（`RunStepStore` + `unknownReviews` + DSH `session.v4.jsonl`），抽取 `rework_pattern` / `unknown_side_effect` / `concurrency_overlap` 为 `skill_candidate` Decide 卡；审批通过后通过 `O_DIRECTORY | O_NOFOLLOW` + Linux `/proc/self/fd` 锚定写入 `.workbench/skills/<slug>.md`（`0o700` 目录 / `0o600` 原子替换），并在下一会话由 `registerWorkbenchSkillProvider` 自动发现（对 Reviewer 严格隔离）。
   - **FTS5 + RRF(`k=60`) 混合记忆与阶段反思**（`memory-source.ts`、`reflection-ops.ts`）：内置 `createFtsKnowledgeMemorySource` 与 `createHybridRrfMemorySource`，在 `RoleContextProvider` 执行严格双显式 Reviewer 隔离与分页上限/中断 Fail-Closed（返回 `unavailable`）；`EpicDispatcher` 在 `epic_completed` 自动写入 `.workbench/notes/reflections/`（复用 `kind: 'reflection'`，不增加第 7 张表）。
   - **符号指纹 Scribe 批失效与 Worktree Overlay**（`code-analysis/external-symbols.ts`、`scribe-invalidation.ts`、`workbench-ui/adapter/project-architecture.ts`）：通过 TS/JS/Python 声明级签名摘要与 1-hop suspect ledger 精准标脏并聚合 `<=16KiB` 批处理交由 Scribe 收口裁定；UI 支持多 Worktree `1 Base + N Overlays` 架构/任务图投影与碰撞雷达展示。
   - **工作线归档与 SSE 背压**：`WorkbenchChangeFeed`（512 条游标重放、最多 4 路流、`429` 限流、64 KiB 背压）；`lines/archived` 经 `createDshArchivedSessionsSource`、`archived-session-read.ts`（同 fd `fstat` 边界安全读取，防替换与超限）同时支持 JSONL 头行与 DSH `0.2.3` `.segments/sessions.sqlite`（`sessions` + `cold_segments`）只读回退，按覆盖度诚实返回 `exact` / `partial` / `unavailable`。
   - **Phase 5A P0 SQL 下推分页与首次调度事务锚定**（`projection-sql.ts`、`sqlite-hash.ts`、`note-helpers.ts`、`epic-service.ts`、`dispatcher.ts`）：`RoleContextProvider` 内置切片通过 SQLite 确定性 UDF（`wb_scope_hash`、`wb_unicode_lower`、`wb_has_decode_error`、`wb_note_digest_match` 等）与单次流式 `stmt.iterate()`（含 `16 KiB` / 预算边界与 `UTF-8` `compareUtf8` 排序）在 `inSqliteReadSnapshot` 内完成增量范围版本校验与分页；`EpicDispatcher` 首次调度通过 `EpicDagService.setBaseCommitOidIfUnset` 在事务内原子写入唯一权威 `baseCommitOid`，并经 `getWorktreeLaunchFailureDiagnostic` 统一归因 Worktree 启动与清理诊断。

### 4.4 M3–M4 角色边界、上下文接力与 IDE 双面板定位
- **角色的四维职责拆分（对抗 Context 暴增与 Lost-in-the-middle）**：
  - 拆角色不是拟人化排班机，而是为了做**控制每个角色收到的信息量，给 Reviewer 留出独立检查代码的第一阶段**。每个角色必须同时明确：**① 可见信息面（Context Slice）**、**② 通信层级（`Secretary / Advisor / Scribe` 负责向人聚合发“请你决定”，`Worker / Reviewer` 只出折叠的“请知悉”免打扰）**、**③ 行为契约（Scoped `SKILL.md` 承担约 90% 行为规范）**与 **④ 工具集与模型适配（6–10 个最小工具）**。
  - **独立运行与解耦原则**：`roles-epic` **绝不维护任何知识库/记忆存储**，也不强制依赖 `dsh-superagent`；仅通过极薄的会话绑定只读投影端口 `RoleContextProvider`（宿主绑定 `{ role, repoKey, workspaceRoot, ticketId, sessionId }`，读取传入 `{ slice, maxBytes, cursor? }`，严格按 UTF-8 字节预算裁剪并带 `sourceVersion` / `availability` / `truncated`）消费上下文，Reviewer 保持 `defaultContextSlices: []`，以免历史摘要影响第一阶段判断。`hideKnowledgeDir: false` 允许第二阶段主动查证正式知识。Secretary 的 9 个工具中含 `note_record`，可把与用户对齐的需求、取舍和约束记为 `observed`，源码与正式架构图保持只读。
- **三层上下文接力（复用感知 vs. 长上下文衰减）**：
  - **同 Session 内热复用**：依赖 DSH 原生 `compaction-tool-result-pruner` + `compaction-basic` 修剪早期大工具输出，并把动态焦点的 `systemPrompt.context(...)` 投射在对话尾部，保护 KV Prefix Cache；
  - **跨 Session 换手接力**：不携带原始长对话日志，换手前先沉淀高密度「当前理解（current understanding）」与图锚定注记，新 Session 按预算只读召回，必要细节再通过 `ctx.sessionQuery` 按需回溯；
  - **“问一问”只读派生（`askReadOnly`）**：基于 `ctx.sessions.fork` 派生只读副本并绑定 `tools.restrict`，**必须核实 `restricted === true` 后才允许返回就绪**，绝不静默放行未受限会话。
- **“直接干预”安全点与真实回执（`interveneSafepoint`）**：
  - 通过 `agent.cancel` / `sessionController.prompt(..., 'steer')` 停靠安全点，中断后由 K3（`k3-effects.ts`）核算副作用窗口；回执严格区分“已派发 / 已达安全点 / 完成 K3”，并**同步通知该 Agent 的上级、在任务图显式留痕**。
- **Workbench（IDE 导向）与 Superagent（Server 导向）的分工**：
  - **`Superagent`（`/orchestrator`）**：专注外部 GitHub/飞书接入、策略准入、异步 Trigger/Eval/Outbox 与后台工单；
  - **`Workbench`（`/workbench`）**：专注本地开发者主交互面（指令与裁决汇流）、可控多窗格与双图大窗格（对齐 `refs/coding-platform` `b297b2d0` 四区弹性布局）、角色协作与 PR 前门禁；二者需要联调外部工单时仅通过可选 `ticketId` 互链，不互相替代，也不在前端自造第二套工单队列或冲突状态词。

接口级 Vitest 联调验证宿主响应。要验收用户能否在真实 `/workbench` 页面上完成操作，主控 Agent 可通过 DSH `dsh-browser-use` 使用 Playwright MCP、Chrome DevTools MCP 或 Stagehand，也可使用 `computer-use` 或 Antigravity 的 `browser` subagent。纯看屏验收仅根据截图定位可见控件，通过点击、输入、滚动与切页遍历全部页面，并以操作前后的画面核对结果。操作期间不读取 DOM、执行页面脚本或直调后端。各页入口与断言见 [UI E2E 测试矩阵](UI-E2E-TEST-MATRIX.md)。

### 4.5 双轴纯函数状态归约、Git 分支锚点与三层 Eval 契约

```mermaid
flowchart LR
  GIT["Git 分支与工作树\n(main Base / wb/<id> Worktree)"] -->|"采集 Anchor (branch, headOid, dirty)"| FRESH{"Anchor 比对\ncurrent / stale / unknown"}
  G1["命令、不变量与项目显式阻断项"] --> RED["reduceVerification\n(conclusion x freshness x coverage)"]
  PROJECT["项目契约与 advisoryEvidence"] --> G2["Reviewer 先验证代码，再核对契约"]
  G2 --> RED
  K3["K3 运行窗追踪\n(unknownCallReview)"] --> GATE{"canRelease\n全部过关?"}
  FRESH --> GATE
  RED --> GATE
  G3["3. Human Gate\n(超3轮 escalate / 高风险审批, 绑定 Anchor)"] --> GATE
  GATE -->|"通过"| ALLOW["放行 Merge / PR"]
  GATE -->|"阻断"| DENY["deny / escalated (保留现场)"]
```

- **双轴纯函数归约（零新 SQLite 表，对齐 `dsh-superagent` `stage.ts` 与 CI/CD Check Runs）**：
  - 数据库只存客观运行事实，UI、`graph_look` / `graph_find`、`roles-epic` 与 `quality-gate` 共用同一组纯函数，彻底拆开**任务执行进度（`lifecycle`）**与**验证证据健康（`verification`）**：
    - **`lifecycle(facts)`**：Ticket 复用 `ticketStage(ticket)`；Epic 节点严格区分**`runnable`（上游依赖已满足、等待启动）**与 **`ready`（Worker 已提交交付请求）**，消除 `ready` 二义性。重跑门禁或架构扫描绝不改写任务执行阶段；
    - **`verification(latestRun, currentAnchor, policy)`**：独立输出 `{ conclusion: 'passed' | 'failed' | 'undetermined', freshness: 'current' | 'stale' | 'unknown', coverage: 'full' | 'partial' | 'not_applicable' }`，从而明确表达“已交付 · 验证失败”或“执行中 · 证据已过期”；**新一次运行未出结论前，严禁回退复用历史绿灯**。
  - **先全量归约摘要，再折叠或分页**：在每梳 12 格折叠或 Agent 列表截断之前，先对完整子树/全量命中集计算 `summary`（失败数、待人工数、过期/未知数及首个最高严重度节点 ID），确保异常永远不会被折叠遮蔽。
- **架构图跟着 Git 分支走：极简 `Anchor` 与 Dismiss Stale**：
  - `.workbench/` 跟随当前分支工作树演化；除继续保留基于 `gitBlobId` 的知识文件对账（决定 121-72/75）外，架构快照（`workbench_arch_snapshots`）与门禁流水（`workbench_gate_runs.evidence_json`）补充绑定版本锚点 `Anchor = { branch, headOid, worktreeDirty, dirtyFingerprint? }`：
    - 分支切换、`headOid` 变化、或干净/脏状态翻转 → **`stale`**；
    - `branch` 与 `headOid` 相同且范围均干净 → **`current`**；
    - 均脏且具备同范围小体积指纹（如 `.workbench/`）→ 相等为 `current`，不等为 `stale`；缺乏内容指纹的脏代码树标 **`unknown`**（防止同一文件连改两次产生假绿灯，且脏树绿灯绝不直接冒充该 `headOid` 的发布绿灯）。
- **三层 Eval 薄契约（`GraderOutcome` / `CheckRun` / `canRelease`）**：
  - 将 `workbench_gate_runs.evidence_json` 抽象为统一读取视图 `CheckRun = { anchor, verdict, k3Effects, outcomes: readonly GraderOutcome[] }`（其中 `GraderOutcome = { key, status: 'disabled' | 'not_applicable' | 'passed' | 'failed', evidenceRef? }`），清晰划分为三层：
    1. **确定性检查。** 构建、测试及项目注册的 `InvariantChecker` 提供可复验的结果。例如算子项目可校验数值精度 `atol/rtol` 或性能基线，参数变更时升级检查键版本。架构对比与重复检测按各自配置作为建议证据或阻断项参与判定。
    2. **独立 Reviewer。** Pass 1 用 `read`、`glob`、`grep` 定位源码，用 `code_symbols`、`workspace_diff` 严格核实变更，结合 `advisoryEvidence` 形成初判。`bash` 经 `isSafeReviewerVerificationCommand` 放行只读探查、测试、构建与类型检查，拒绝写文件、修改 Git、外网和访问 `.workbench/local`、`.git/`、`.env`。Pass 2 用 `graph_look`、`graph_find` 核对正式契约和人类决策，发现陈旧条目时交 Scribe 修订。连同 `skill` 共 9 个工具，排除源码写工具、`note_record` 与 `graph_maintain`。审阅结论可通过 `reviewer_session_id` 追溯。
    3. **Human Gate（人工裁决）**：处理高影响决策，或初验失败后**最多 3 轮返工仍未通过进入 `escalated`**（触发两级 Rescue：一级由强只读模型给最小改法与伪代码、Worker 新 Session 落地；二级授权精准收尾且严禁自审）。人工批准同样绑定 `anchor`，代码改动即行失效。
  - **唯一放行谓词 `canRelease`**：要求 `verdict === 'pass'`、所有适用确定性必检项均为 `passed + current + full`、本轮 `k3_effects === 'none'` 且无未结副作用复核单，且触发的人工门禁在当前锚点下已获明确批准。

---

## 5. M1 从 `refs/coding-platform` 抽取清单与边界

### 5.1 已抽取的纯内核模块（零 `RecordStore` 耦合）
1. **Python 与 C++ 解析脚本**（位于 `packages/code-analysis/scripts/`）：
   - `cpp-source-query.py`：直接 `ctypes.CDLL` 加载显式 `libraryPath`（由 `cppLibraryPath` / `DSH_WORKBENCH_LIBCLANG` / `LIBCLANG_PATH` 或平台自动探测解析，不依赖外部 `clang.cindex`），通过隔离参数 `python3 -I -S` 运行，支持单文件、导入图与按目录前缀索引查询。
   - `python-source-query.py`：仅依赖 Python 3.12 标准库（`ast`、`tomllib`、`configparser`），在无可选第三方依赖时优雅降级返回明确状态。
2. **TypeScript 核心分析器与 Git/重复检测模块**：包含 TS 轻量扫描与深度符号查询、单文件快路径、多语言架构观察图构建、Git 未提交变更统计、重复代码候选检测，以及 `contracts/` 下的纯类型与校验辅助函数。
3. **剔除与替代**：完全剥离 `vendor/coding-agent` 与 `RecordStore` 耦合，用轻量的 `PathBoundary`（`realpath` + `lstat` + `O_NOFOLLOW` + `WORKSPACE_DENIED_PREFIXES` 敏感前缀屏蔽）统一把关路径越界。

---

## 6. M1–M4 五包职责边界

| 阶段 / 包 | 最终职责定位 | 严格排除项（零串层） |
|---|---|---|
| **M1** `code-analysis` | 代码静态事实（TS/Py/C++）、Git Diff、重复候选、L1/L2 缓存与失效代次 | 不感知 `.workbench/`、角色体系或门禁规则 |
| **M2** `workbench-graph` | **知识、记忆与分支锚点基础设施**：`.workbench/` 文件为准与对账、`Anchor` 采集与比较、受过滤的 `RoleContextProvider` 只读投影、可插拔 `Memory / Knowledge` 挂载端口 | 不承担角色交互决策、工作线生命周期或门禁仲裁 |
| **M3a** `roles-epic` | **纯角色切面 + 上下文复用 + 轻量任务图**：4 角色与 Worker Scoped `SKILL.md`、动态尾部 `context`、工作线换手“当前理解”、诚实 `askReadOnly` / `interveneSafepoint`、不绑死 Superagent | **不维护任何知识库/记忆存储**，不写持久化成员席位/排班状态机 |
| **M3b** `quality-gate` | **三层 Eval 门禁 + 在线 Eval 基础设施与双轴归约核**：共享 `lifecycle × verification` 与 `canRelease`、确定性/可插拔领域检查器、K3 采集、独立 Reviewer 会话触发、最多 3 轮返工与两级 Rescue、以及双轨 Eval 轨迹导出（`trace-exporter.ts`）与 Eval-to-Skill 候选安全落盘（`skill-candidates.ts`） | 不改写 Epic 任务状态，不允许模型自评豁免确定性失败 |
| **M4** `workbench-ui` | **IDE 四区弹性工作台**：承接 `refs/coding-platform`（`b297b2d0` 及后续优化）前端布局、`/workbench` 聚合 API/SSE、消费统一归约词典 | 不复制 `Superagent` `/orchestrator` 运维列表，前端不自造状态语义 |

> **当前进展与后续演进**：Tracks 1–4、UI Polish / D10 布局、Phase 5A P0-1~P0-4 与 DSH `0.2.3-alpha.4` 升级已全部合入 `main`（含 `tests/e2e` 真实 `dsh@0.2.3-alpha.4` CLI 验证）；完整基线记录与后续规划维护于 [ROADMAP-NEXT-FEATURES.md](ROADMAP-NEXT-FEATURES.md) 顶部；模块级入门逻辑导读见 [docs/modules/](README.md)。
