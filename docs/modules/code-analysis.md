# `@dsh-workbench/code-analysis` 模块设计导读

> **包路径**：[packages/code-analysis/src/](../../packages/code-analysis/src/)
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么能力与联动 → 标准流程、内部机制与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

多 Agent 在大仓库里协同改代码时，直接用 `grep` + Shell 脚本分析代码会遇到三个硬问题：正则把注释/字符串误认成引用、大仓库每次查符号就全仓扫描太慢、以及用 `git status` 或自己 `git add` 探查脏文件容易把真实 `.git/objects` 和暂存区弄脏。

`@dsh-workbench/code-analysis` 处于整个五包依赖的最底层（不依赖其他 4 个包），专门做**只读静态观察与增量变更感知**：

1. **提供准确的多语言符号与依赖图谱**：统一解析 TypeScript、Python 与 C++ 的导出符号、定义、引用、跨文件导入边（区分运行时导入与 `import type`）与调用关系，避免上层靠猜。
2. **用单文件快路径和两级缓存压低查询延迟**：查单个文件或几个热点文件时绝不扫全仓；查过的结构化符号落入内存 LRU + SQLite L2 缓存，并在文件修改后毫秒级精准失效。
3. **非破坏性地感知 Worktree 变更与隔离边界**：Worker 跑完任意 Shell 命令后，靠隔离的临时 Git 对象目录算变更路径和树快照 OID，既抓得准未暂存修改，又绝不污染主仓库对象库；同时用路径边界守卫挡住敏感目录与盲审禁区。

---

## 2. 内部维护了什么数据结构

`code-analysis` 本身不持久化业务真源，维护的是**源码观察快照、两级加速缓存、并发失效代次与隔离探针状态**：

1. **观测文件与导入图 `ProjectFileGraphV1`**（由 `captureFileGraph` 生成）：
   - 记录扫描到的每个源码文件节点（路径、语言 `typescript | python | cpp`、内容摘要）；
   - 记录文件间的有向导入边，显式区分 `typeOnly`（纯类型导入）与运行时导入；
   - 带覆盖度标记 `coverage`（`full | partial | error`）与 `exact`，让上层在静态解析不完整时知道不能乱下结论。
2. **两级混合缓存 + C++ 独立索引**：
   - **L1 内存缓存（`WorkingSetCodeIndex` LRU）**：按工作区驻留热点文件符号与外部被引用符号摘要；
   - **L2 SQLite 缓存表（`workbench_code_files`）**：通过 `CodeIndexStore` 端口接入共享 SQLite第 6 张表（由 `workbench-graph` 供给的 `SqlCodeIndexStore`），按 `(repo_key, scope_id, path)` 存 `blob_sha`、`coverage` 和有界的 `facts_json`；
   - **C++ 独立索引 `CppSourceIndex`**：为 `libclang` 单独维护隔离索引，不混入 TS/Python 的通用行缓存。
3. **防“晚到旧结果复活”的并发失效代次**（[service.ts](../../packages/code-analysis/src/service.ts#L124-L125)）：
   - `workspaceInvalidationGen`（整工作区级单调整数）；
   - `pathInvalidationGen`（按 `${resolvedRoot}\0${relPath}` 细粒度递增，有界上限防内存泄漏，满后清表并把工作区代次 `+1`）。
4. **隔离 Git 探针目录与路径边界守卫**：
   - 临时探针目录位于 `tmpdir()/dsh-wb-probe-<pid>-<hash>/objects`，通过 `GIT_OBJECT_DIRECTORY` + `GIT_ALTERNATE_OBJECT_DIRECTORIES` 只读挂载真实 `.git/objects`；
   - [PathBoundary](../../packages/code-analysis/src/path-boundary.ts#L58) 通过 `realpath` 与拒绝前缀列表拦截符号链接穿越和禁止目录。

---

## 3. 对外暴露了什么，与其他模块怎么联动

### 3.1 面向 Agent 会话暴露的 2 个扁平工具

通过 [createCodeAnalysisTools](../../packages/code-analysis/src/tools.ts#L58) 在 `agent/created` 时直接注册到会话，把 `workspaceRoot`、`freshnessMode`、`writeThrough` 和盲审过滤参数全部收进可信闭包：

- **`code_symbols`**：查单文件或目录前缀下的符号列表、定义、引用、导入或调用关系（支持 `limit` 分页）；
- **`workspace_diff`**：对比当前工作区与基准之间的 Git 修改行数与潜在重复代码候选。

### 3.2 面向其他 4 个模块暴露的服务与联动

`code-analysis` 向上暴露 `ctx.codeAnalysis`（[CodeAnalysisService](../../packages/code-analysis/src/service.ts#L118)）以及树探针函数：

```mermaid
flowchart BT
  CA["@dsh-workbench/code-analysis\n静态图谱 + L1/L2 缓存 + 隔离 TreeProbe"]
  WG["@dsh-workbench/workbench-graph\n建图深化 / FormalDiff / 语义链核验"]
  RE["@dsh-workbench/roles-epic\n节点启动/结算 startTreeOid & endTreeOid"]
  QG["@dsh-workbench/quality-gate\n重复检查 + Reviewer 路径净化"]
  UI["@dsh-workbench/workbench-ui\n观测图画布 + Eval diffstat 导出"]

  WG -->|"注入 SqlCodeIndexStore 写穿第 6 张表"| CA
  CA -->|"ProjectFileGraphV1 / PathBoundary / gitBlobId"| WG
  CA -->|"captureWorktreeTreeOid"| RE
  CA -->|"analyzeWorkspaceDiff / 盲审 strict+排除.workbench"| QG
  CA -->|"ObservedGraph / getWorkspaceProbeGitEnv"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 接收其注入的 `SqlCodeIndexStore`；提供 `captureFileGraph`、[executeSymbolQuery](../../packages/code-analysis/src/symbol-query.ts#L264)、[listFileExternalSymbolsForWorkspace](../../packages/code-analysis/src/external-symbols.ts#L20)、`PathBoundary` | 共享第 6 张表做 L2 缓存；向上支撑架构冷启动、2 层接口深化、`Formal vs Observed` 依赖比对以及 `link`/`flow` 真实行号核验。 |
| **`@dsh-workbench/roles-epic`** | 调度器调用 [captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) | 节点派发前拍 `startTreeOid`、结算时拍 `endTreeOid`，不污染宿主 `.git/objects` 就能精确记录工作树前后变化。 |
| **`@dsh-workbench/quality-gate`** | 门禁调用工作区 diff 与重复检查；Reviewer 闭包注入 `strict + excludeKnowledgeDir` | 给 Pre-PR 门禁提供重复代码信号，并从最底层确保 Reviewer 查询绝对看不到 `.workbench/`。 |
| **`@dsh-workbench/workbench-ui`** | UI 投影观测架构图；`trace-exporter.ts` 使用 [getWorkspaceProbeGitEnv](../../packages/code-analysis/src/tree-probe.ts#L57) | 前端架构画布实时显示真实模块依赖；Eval 导出包通过隔离探针安全统计各节点提交 diffstat。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程与无感“顺手维护缓存”机制

为了既让 Agent 查符号快、又不让开发者手动刷索引，本包在 [index.ts](../../packages/code-analysis/src/index.ts#L172-L245) 里借着宿主的 `tools/pre-execute` 和 `tools/result` 事件，围绕 Agent 日常工具调用做了三处“顺手维护”小巧思：

```mermaid
flowchart TD
  CALL["Agent 调用宿主工具"] --> KIND{"按工具种类分流"}
  KIND -->|"read / read_file / view_file / cat"| READ["tools/result: recordFileAccess + 后台 warmPathCache 预热 L1/L2"]
  KIND -->|"write / edit / patch / move"| WRITE{"是工程配置吗?"}
  WRITE -->|"package.json / tsconfig.json / pyproject.toml / compile_commands.json"| WS_INV["invalidateWorkspace 整工作区失效"]
  WRITE -->|"普通源码文件"| PATH_INV["invalidatePath 仅失效改动路径"]
  KIND -->|"bash / pwsh"| PRE["tools/pre-execute: 隔离拍执行前 Tree OID"]
  PRE --> POST["tools/result: probeDirtyPaths 算 git diff-tree"]
  POST -->|"<= 200 路径"| PATH_INV
  POST -->|"> 200 路径或失败"| WS_INV
```

1. **读文件时顺手预热语言缓存**：Agent 只要成功调用 `read` / `read_file` / `view_file` / `cat`，后台立即记录一次访问轨迹并异步跑 `warmPathCache`（[index.ts](../../packages/code-analysis/src/index.ts#L220-L227)），等紧接着问“这个文件里有哪些符号或引用”时直接命中 L1/L2。
2. **改文件时按“源码 vs 工程配置”分级失效**：改普通文件只做单路径 `invalidatePath`；一旦改到 `package.json`、`tsconfig.json`、`pyproject.toml`、`compile_commands.json`、`CMakeLists.txt`（[L57-L69](../../packages/code-analysis/src/index.ts#L57-L69)），说明依赖解析基准变了，自动升级为 `invalidateWorkspace`。
3. **跑 Shell 前后“夹心饼干式”增量探脏**：`bash` / `pwsh` 执行前先在 `tools/pre-execute` 用隔离临时对象库拍一张 `preShellTrees`，命令跑完后在 `tools/result` 跑 `probeDirtyPaths` 做树对比，精确刷掉被脚本改过的文件缓存（超过 200 路径自动兜底全库失效），**完全不影响原工作区 Git 暂存区**。
4. **上层服务拿取实时代码事实**：`roles-epic` 在派发与结算间调用 `captureWorktreeTreeOid` 记录精确树快照；`workbench-graph` 拿 `ProjectFileGraphV1` 跑 `Formal vs Observed` 比对；`quality-gate` 在 PR 拦截时跑 `strict` 检查并过滤 Reviewer 的 `.workbench/` 视线。

### 4.1 多语言分析与 4 路等价缓存

- **三语言轻后端分路**（引擎选型缘由与参数详见 [ARCHITECTURE.md](../ARCHITECTURE.md) §4.3 与 `.workbench/notes/code-analysis/`）：TypeScript 使用内嵌编译器配合轻量扫描（查单文件直走快路径）；Python 与 C++ 各自通过隔离站点包的 `python3 -I -S` 运行内建 `ast` / `libclang` 查询器，不拉重型 IDE LSP 常驻集群，可随 `service.close()` 干净退出。
- **跨文件影响查询**：[executeSymbolQuery](../../packages/code-analysis/src/symbol-query.ts#L264) 负责三语言查询分路；需要找外部引用方时，再由 [listFileExternalSymbolsForWorkspace](../../packages/code-analysis/src/external-symbols.ts#L20) 聚合“哪些导出符号被哪些外部文件引用了”。
- **读取前记录代次，落盘前再核对代次**：发起一次耗时解析前，代码记住当前的 `(workspaceInvalidationGen, pathInvalidationGen)`；等异步解析完准备写入 L1 LRU 和 SQLite L2 时，如果发现期间有写钩子把代次推进了，就直接放弃回填缓存，只把当次结果返回给调用方。

> **这一步沉淀出的不变量**
> - **无缓存 / 冷读 / L1 LRU / L2 SQLite 四路输出必须严格等价**：缓存每次命中都必须核对实时文件 `blob_sha` 与元信息，绝不能靠“旧哈希刚好还在内存”而省掉真实存在性校验。
> - **失效代次单调防复活**：异步慢解析绝不允许覆盖它起跑之后已经发生的新修改。

### 4.2 非破坏性 Tree Probe 与盲审路径边界

- **如何在独立临时空间计算 Tree OID 与脏路径**：[captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) 与 [probeDirtyPathsCore](../../packages/code-analysis/src/tree-probe.ts#L170) 在系统临时目录下用独立 `GIT_INDEX_FILE` 和 `GIT_OBJECT_DIRECTORY` 配合只读 `GIT_ALTERNATE_OBJECT_DIRECTORIES` 运行 `git read-tree` / `add` / `write-tree` / `diff-tree`。就算节点开在隔离 Worktree 里、还有一堆没 `git add` 的新文件，也能精确算出变更路径并拿到前后 `TreeOid`。
- **路径与超大变更兜底**：所有文件读取统一经过 `PathBoundary` 过滤 `.git`、`.workbench/local`、`.env` 并挡住软链逃逸；当 Shell 改动过大或探针异常时自动降级全工作区失效（具体阈值见 [ARCHITECTURE.md](../ARCHITECTURE.md) §4.3）。

> **这一步沉淀出的不变量**
> - **零污染宿主的 `.git/objects` 与暂存区**：所有探测用 `write-tree` 对象全部隔离在系统临时目录，绝不干扰用户或 Worker 的 `git status`。
> - **`tools/pre-execute` 钩子绝不截断下游门禁**：本插件挂载的预热钩子在任何分支都要显式透传 `next()`，确保下游 `@dsh-workbench/quality-gate` 的 Pre-PR 拦截一定能收到调用。
> - **盲审 Reviewer 强制锁定 `strict + excludeKnowledgeDir`**：在 [tools.ts](../../packages/code-analysis/src/tools.ts) 闭包层面检测 Reviewer 身份后，彻底跳过共享 L1/L2 缓存并排除 `.workbench/` 目录，防止通过缓存或文件列表侧漏任何架构假设。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/code-analysis/src/index.ts) | Cordis 插件入口、配置 Schema、事件监听（`tools/result` 失效与 `tools/pre-execute` 预热） |
| [service.ts](../../packages/code-analysis/src/service.ts) | `CodeAnalysisService` 门面、L1/L2 缓存协调与失效代次控制 |
| [tree-probe.ts](../../packages/code-analysis/src/tree-probe.ts) | 非破坏性临时 `GIT_OBJECT_DIRECTORY` 探针、`captureWorktreeTreeOid` 与脏路径识别 |
| [symbol-query.ts](../../packages/code-analysis/src/symbol-query.ts) & [external-symbols.ts](../../packages/code-analysis/src/external-symbols.ts) | TS/Python/C++ 符号查询分路、跨模块外部引用聚合与 TS/Python 声明签名摘要（含 `ParsedFileFacts` 有界缓存与 `diffSymbolSignatureMaps`） |
| [python-symbol-signatures.py](../../packages/code-analysis/scripts/python-symbol-signatures.py) | Python AST 签名与导出边界提取（处理重绑定与缺失 `__all__` 末次绑定覆盖） |
| [runtime-paths.ts](../../packages/code-analysis/src/workspace/runtime-paths.ts) | 跨平台自动解析 Python / libclang 可用路径（支持 `DSH_WORKBENCH_PYTHON` / `DSH_WORKBENCH_LIBCLANG` / `LIBCLANG_PATH`） |
| [path-boundary.ts](../../packages/code-analysis/src/path-boundary.ts) | `realpath` 与拒绝前缀校验，防软链穿越与敏感路径读取 |
| [tools.ts](../../packages/code-analysis/src/tools.ts) | 暴露扁平工具 `code_symbols` / `workspace_diff` 并绑定 Reviewer 隔离策略 |

### 当前真实边界与下一步演进

- **已落地边界**（单元测试 **31/31** 通过）：
  - `listFileExternalSymbolsForWorkspace` 与 `captureFileGraph` 已支撑跨 Worktree 的导出符号碰撞雷达；
  - `external-symbols.ts`（TS/JS 词法去注释归一化 + `python-symbol-signatures.py` AST 签名摘要、`ParsedFileFacts` 缓存上限 `8 MiB / 4,000 项`）配合 `diffSymbolSignatureMaps` 已支持“仅改函数体/注释不触发误失效”；
  - `runtime-paths.ts` 已去除本机路径硬编码，支持跨平台自动探测与环境变量覆盖。
- **下一步优化方向**（见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md)）：
  - 在 `workspace/git-read.ts` 下沉受控 `git cat-file --batch` 批读接口供上游消除高频 `git show` 进程启动；
  - 将语言识别与导入路径候选解析从 `workbench-graph` 收拢回 `code-analysis` 并对 `file-graph-cache` 复用，同时补齐多语言边缘单测覆盖。
