# `@dsh-workbench/code-analysis` 模块设计导读

> **包路径**：[packages/code-analysis/src/](../../packages/code-analysis/src/)
>
> **基线状态**：`main`（`6fbedd1`），本包 35 项单测通过。
>
> **阅读方式**：按“要做成什么 → 内部放了什么数据 → 对外提供了什么能力与联动 → 标准流程、内部机制与由此沉淀的不变量 → 去哪看源码”的顺序展开。

---

## 1. 这个模块要做什么，以及为什么这样设计

多 Agent 在大仓库里协同改代码时，直接用 `grep` + Shell 脚本分析代码会遇到三个硬问题：正则把注释/字符串误认成引用、大仓库每次查符号就全仓扫描太慢、以及用 `git status` 或自己 `git add` 探查脏文件容易把真实 `.git/objects` 和暂存区弄脏。

`@dsh-workbench/code-analysis` 处于整个五包依赖的最底层（不依赖其他 4 个包），专门做**只读静态观察与增量变更感知**：

1. **提供多语言符号与依赖图谱**：符号查询覆盖 TypeScript、Python 与 C/C++。`code_symbols` 将结果渲染为紧凑列表，方便按文件定位定义。依赖图记录跨文件导入边，并区分 TypeScript 的运行时导入与 `import type`。
2. **用单文件快路径与分级缓存压低查询延迟**：带显式 `path` 的 `symbols` 查询直走单文件解析（TS/Python 零全仓扫描；C++ 单文件失败时回退 `CppSourceIndex`），热点解析结果落入内存与 SQLite 分级缓存，并按工具事件驱动异步精确失效。
3. **只读感知 Worktree 变更**：Worker 跑完 Shell 命令后，探针用隔离的临时 Git 对象目录计算变更路径与树快照 OID，路径边界守卫限制对敏感目录的读取，并防止路径经软链越出工作区。生成差异摘要时，`git cat-file --batch` 批量读取 Git 对象，减少逐对象启动进程的开销。只读回退路径按目标判断软链变化，遇到二进制文件只报告变化，不生成文本差异。

---

## 2. 内部维护了什么数据结构

`code-analysis` 本身不持久化业务真源，维护的是**源码观察快照、四类加速缓存、并发失效代次与隔离探针状态**：

1. **观测文件与导入图 `ProjectFileGraphV1`**（由 `captureFileGraph` / `captureIncrementalFileGraph` 生成）：
   - 记录扫描到的每个源码文件节点（路径、语言 `typescript | python | cpp | other`、`byteSize`、`nonBlankLines`、内容摘要与 `indexed` 标志）；
   - 记录文件间的有向导入边（含 `count`，`typeOnly` 仅在全部引用均为纯类型导入时成立）及未解析目标 `unresolved`；
   - 顶层携带 `complete` 布尔标记与 `languages[]` / `inventory` 覆盖计数（注意：`coverage: full | partial | error` 属于 SQLite 索引行 `CodeIndexCoverage`，而 `complete` / `coverageReason` / 可选 `exact` 属于符号查询 `SymbolQueryResult`）。
2. **四类明确分工的内存 / 持久化缓存**：`PersistentCodeSymbolIndex` 按文件维护 TypeScript、Python 与 C/C++ 的符号。Python 提取时跳过 docstring 中的伪定义，并按作用域归属符号；对于 C/C++ 仓库，缺少 `compile_commands.json` 时可在进程内建立持久符号索引，无需启动子进程。提供 `compile_commands.json` 的仓库使用 libclang 建立索引。文件移除后，孤儿记录随索引清理，后续查询不会持续返回已删除的定义。
   - **WorkingSet L1 内存 LRU（`WorkingSetCodeIndex`）**：默认上限 `16 MiB / 10,000` 项，驻留 TS/Python 单文件符号切片，命中时核对实时文件摘要、语言、解析器键与完整覆盖；
   - **SQLite L2 缓存表（`workbench_code_files`）**：通过 `CodeIndexStore` 端口接入共享 SQLite 第 6 张表（由 `workbench-graph` 供给的 `SqlCodeIndexStore`），按 `(repo_key, scope_id, path)` 存 `blob_sha`、`coverage`（`full | partial | error`）与有界的 `facts_json`（默认单记录上限 `256 KiB`）；
   - **工作区文件图 LRU（`FileGraphLruCache`）**：默认缓存最多 `16` 个工作区 / `150,000` 总权重（单图上限 `100,000` 权重），`cache_first` 代次相符直接返回、`hybrid` 复核 Git/目录指纹、`strict` 绕过图缓存；
   - **跨 Worktree 外部事实缓存（`ExternalFileFactCache`）**：默认上限 `8 MiB / 4,000` 项（单文件事实上限 `256 KiB`），按内容哈希与导出提取规格复用单文件导入/导出声明事实，并另配 **C++ 独立索引 `CppSourceIndex`** 服务 `libclang`。
3. **工作区并发准备与缓存失效**：同一工作区的并发调用共享一次进行中的 `ensureWorkspace`（single-flight），避免重复准备工作区。缓存另用失效代次防止晚到的旧结果重新写回（[service.ts](../../packages/code-analysis/src/service.ts)）：
   - `workspaceInvalidationGen`（整工作区级单调整数）；
   - `pathInvalidationGen`（按 `${resolvedRoot}\0${relPath}` 细粒度递增，上限 **4,096 键**，满后清表并把工作区代次 `+1`）；另有整图代次 `fileGraphGen` 与最多 **2,000 条**的 `accessTrace` 环形观测记录。
4. **隔离 Git 探针目录与路径边界守卫**：
   - 临时探针目录位于 `tmpdir()/dsh-wb-probe-<pid>-<hash>/objects`，通过 `GIT_OBJECT_DIRECTORY` + `GIT_ALTERNATE_OBJECT_DIRECTORIES` 只读挂载真实 `.git/objects`；
   - [PathBoundary](../../packages/code-analysis/src/path-boundary.ts#L58) 本身默认拒绝列表为空，由服务与探针各自注入 `WORKSPACE_DENIED_PREFIXES`（[denied-prefixes.ts](../../packages/code-analysis/src/workspace/denied-prefixes.ts#L43)），实际读取时结合 `realpath`、`lstat` 逐段检查、`O_NOFOLLOW` 与字节上限挡住软链逃逸。

---

## 3. 对外暴露了什么，与其他模块怎么联动

### 3.1 面向 Agent 会话暴露的 2 个扁平工具

通过 [createCodeAnalysisTools](../../packages/code-analysis/src/tools.ts#L58) 对已有 Agent 及 `agent/created` 事件注册到会话（其中 `workspaceRoot` 与 Reviewer 过滤策略收进工具闭包，而 `freshnessMode`、`writeThrough`、`shellProbeMode` 等由插件初始化时绑定在 `CodeAnalysisService` 配置中）：

- **`code_symbols`**：查单文件或目录前缀下的符号列表、定义、引用、导入或调用关系（工具 `limit` 默认 **50**、范围 **1–200**，不暴露 `offset`；底层服务 API 默认 `100` 且支持 `offset` 与 `hasMore/nextOffset`，位置统一为 1 起算行号与 UTF-16 列号）；
- **`workspace_diff`**：对比工作区与基准（默认 `HEAD`，可指定 `base_commit` / `prefix`）间的变更路径、重复代码候选（默认开启）及文本摘要（上限 **16 KiB**；**仅未显式传基准时**对前 **100** 条路径补算未提交变更行数）。

### 3.2 面向其他 4 个模块暴露的服务与联动

`code-analysis` 向上暴露 `ctx.codeAnalysis`（[CodeAnalysisService](../../packages/code-analysis/src/service.ts#L146)）以及字节级/Git 探针工具函数：

```mermaid
flowchart BT
  CA["@dsh-workbench/code-analysis\n静态图谱 + 4 类缓存 + 隔离 TreeProbe"]
  WG["@dsh-workbench/workbench-graph\n建图深化 / FormalDiff / 语义链与依据核验"]
  RE["@dsh-workbench/roles-epic\n节点启动/结算 startTreeOid & endTreeOid"]
  QG["@dsh-workbench/quality-gate\n重复候选与 Reviewer 严格新鲜度查询"]
  UI["@dsh-workbench/workbench-ui\n观测图画布 + Eval diffstat 导出"]

  WG -->|"注入 SqlCodeIndexStore 写穿第 6 张表"| CA
  CA -->|"ProjectFileGraphV1 / 增量构图 / 声明指纹 / PathBoundary"| WG
  CA -->|"captureWorktreeTreeOid()"| RE
  CA -->|"analyzeWorkspaceDiff / 当前工作树的差异证据"| QG
  CA -->|"ObservedGraph / getWorkspaceProbeGitEnv"| UI
```

| 联动模块 | 怎么联动（源码入口） | 支撑了什么业务闭环 |
| :--- | :--- | :--- |
| **`@dsh-workbench/workbench-graph`** | 接收其注入的 `SqlCodeIndexStore`；提供 `querySymbols`（内部实现 [executeSymbolQuery](../../packages/code-analysis/src/symbol-query.ts#L264)）、`captureFileGraph` / `captureIncrementalFileGraph`、[listFileExternalSymbols](../../packages/code-analysis/src/service.ts#L924)（底层 [listFileExternalSymbolsForWorkspace](../../packages/code-analysis/src/external-symbols.ts#L1182)）、`computeSymbolSignatureMap`、`PathBoundary` | 共享第 6 张表做 L2 缓存；支撑架构冷启动、2 层深化（注意 `workbench-graph` 加固后 `depth=1` 模块查询 **0 次**调用 `codeAnalysis`，`depth>=2` 才查符号）、`Formal vs Observed` 比对、Worktree 增量构图及 `basisFiles` 声明级指纹校验。 |
| **`@dsh-workbench/roles-epic`** | 调度器调用 [captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) | 节点派发前拍 `startTreeOid`、结算时拍 `endTreeOid`，不污染宿主 `.git/objects` 就能精确记录工作树前后树标识。 |
| **`@dsh-workbench/quality-gate`** | 门禁启用 `runDuplicateCheck` 时查询工作区差异与重复候选。Reviewer 的静态查询固定使用 `freshnessMode: 'strict'` | `duplicateCheckMode` 默认 `'advisory'`，候选进入 `advisoryEvidence` 供 Reviewer 判断是否需要重构。项目显式设为 `'blocking'` 时，该项失败才直接阻断 Pre-PR。 |
| **`@dsh-workbench/workbench-ui`** | UI 投影观测架构图；`trace-exporter.ts` 使用 [getWorkspaceProbeGitEnv](../../packages/code-analysis/src/tree-probe.ts#L57) | 前端架构画布实时显示模块依赖观测；Eval 导出包通过隔离探针安全统计各节点提交 diffstat。 |

---

## 4. 标准主线流程与核心行为（以及由此沉淀的不变量）

### 4.0 一次标准的主线流程与无感“顺手维护缓存”机制

为了既让 Agent 查符号快、又不让开发者手动刷索引，本包在 [index.ts](../../packages/code-analysis/src/index.ts#L175-L250) 里借着宿主的 `tools/pre-execute`（显式透传 `next()`）和 `tools/result` 事件，围绕 Agent 日常工具调用按工具类别分流维护缓存（与 `registerTools` 解耦，仅在解析出可信工作区根时触发）：

```mermaid
flowchart TD
  CALL["Agent 调用宿主工具"] --> KIND{"按工具种类分流"}
  KIND -->|"read / read_file / view_file / cat"| READ["tools/result(成功): recordFileAccess + 后台 warmPathCache 预热符号 L1/L2"]
  KIND -->|"write / edit / multi_edit / patch / apply_patch / delete / move / rename"| WRITE{"工程配置或路径未知?"}
  WRITE -->|"package.json / tsconfig.json / pyproject.toml / compile_commands.json / CMakeLists.txt / 无路径"| WS_INV["invalidateWorkspace 整工作区失效"]
  WRITE -->|"普通源码文件"| PATH_INV["invalidatePath 仅失效改动路径"]
  KIND -->|"bash / pwsh"| PRE["tools/pre-execute: 隔离拍 preShellTrees, 显式 next()"]
  PRE --> POST{"tools/result (shellProbeMode?)"}
  POST -->|"eager"| WS_INV
  POST -->|"incremental: probeDirtyPaths"| TREE{"diff-tree / 无基线 porcelain 范围"}
  TREE -->|"clean (0 改动)"| KEEP["0 失效保留全部缓存"]
  TREE -->|"incremental (1..200 路径)"| PATH_INV
  TREE -->|"full_fallback (>200 路径或失败)"| WS_INV
```

1. **读文件时顺手预热符号缓存**：Agent 只要成功调用 `read` / `read_file` / `view_file` / `cat` 读非知识目录的支持语言文件，后台立即记录 `accessTrace` 并异步跑 `warmPathCache`（[index.ts](../../packages/code-analysis/src/index.ts#L225-L232)），以 `hybrid`、`limit: 200` 预热单文件 `symbols` 至 L1/L2（紧接着查引用/定义仍按各自逻辑按需解析）。
2. **改文件时按“源码 vs 工程配置”分级失效**：成功改普通文件仅触发单路径 `invalidatePath`（同步推进该路径与整张文件图代次，不删除 L2 SQLite 行）；若命中 5 类工程配置 basename（忽略大小写：[L62-L68](../../packages/code-analysis/src/index.ts#L62-L68)）或补丁未能提取路径，则整工作区 `invalidateWorkspace`。
3. **跑 Shell 前后“夹心饼干式”增量探脏**：`bash` / `pwsh`（含失败命令）在 `incremental` 默认模式下，先由 `tools/pre-execute` 用隔离临时对象库拍 `preShellTrees`，命令结束后由 `probeDirtyPaths` 做 tree diff（无基线时退回 `git status --porcelain=v1 -z -uall`），对应输出 `clean`（0 失效）、`incremental`（去重后 `1–200` 路径精确失效）或 `full_fallback`（超 `200` / 当前树不可得 / Git 失败时全库失效）；若配置为 `eager` 模式，Shell 结束直接整工作区失效。
4. **上层服务拿取实时代码事实**：`roles-epic` 调用 `captureWorktreeTreeOid`（可能返回 `null`）；`workbench-graph` 按需在 Worktree Overlay 中调用 `captureIncrementalFileGraph`（仅在 Base 干净、指定 Base 匹配、变更/删除路径 `<= 64` 且变更字节 `<= 2 MiB`、纯 TS/JS 且无未解/配置变更时做增量修补，否则冷扫）。

### 4.1 多语言分析、有界外部摘要与 4 路查询等价性

- **三语言轻后端分路**（引擎选型缘由与参数详见 [ARCHITECTURE.md](../ARCHITECTURE.md) §4.3 与 `.workbench/notes/code-analysis/`）：TypeScript 使用内嵌编译器配合轻量扫描（TS 符号枚举无全仓上限，Python 无指定路径上限 `2,000` 路径 / `50` 匹配文件，C++ 项目级查询上限 `25×200`）；Python 与 C++ 各自使用 `workspace/runtime-paths.ts` **动态探测出的解释器**（Windows 默认 `python`、其余平台 `python3`，带 `-I -S` 最小隔离环境）与 `libclang` 运行查询器（支持路径配置变更后重建工作区入口），随 `service.close()` 等待后台任务收敛退出。
- **跨文件外部引用与声明指纹**：[executeSymbolQuery](../../packages/code-analysis/src/symbol-query.ts#L264) 负责三语言查询分路；需要找外部引用方时，由 [listFileExternalSymbols](../../packages/code-analysis/src/service.ts#L924)（[external-symbols.ts](../../packages/code-analysis/src/external-symbols.ts#L1182)）生成**有界直接依赖方摘要**（至多扫描 **60** 个直接导入方、每符号最多 **12** 处站点，Python/C++ 含轻量文本匹配）；另有 `computeSymbolSignatureMap` / `computeSymbolSignatureMapFromBytes` / `computeSymbolSurfaceDigest` / `diffSymbolSignatureMaps` 提取 TS/JS 与 Python 公开导出签名（注意：TS 无显式返回类型时保留函数体文本，导出提取不完整或 C++ 时返回 `unsupported` 供上层回退整文件 SHA1）。
- **读取前记录代次，落盘前再核对代次**：发起耗时解析前记录 `(workspaceInvalidationGen, pathInvalidationGen)`，异步写回 WorkingSet L1 与 SQLite L2 前复核代次、store 实例与单记录大小上限（通过 `writeRev` CAS 条件写入），过期则放弃回填。

> **这一步沉淀出的不变量**
> - **同输入单文件符号四路等价**：在有效命中窗口下，cache-off / 冷读 / WorkingSet L1 / SQLite L2 四路必须保持输出等价；L1/L2 命中核对实读内容摘要、语言、解析器键与 `coverage: full`。
> - **失效代次单调防复活**：异步慢解析绝不允许覆盖它起跑之后已经发生的新修改。
> - **外部改盘不承诺无延迟定时一致性**：绕过工具钩子的磁盘改动在下次 `hybrid` 文件图查询时经 Git/目录指纹发现；`cache_first` 允许返回既有快照。

### 4.2 非破坏性 Tree Probe 与审阅时的路径边界

- **如何在独立临时空间计算 Tree OID 与脏路径**：[captureWorktreeTreeOid](../../packages/code-analysis/src/tree-probe.ts#L102) 与 [probeDirtyPathsCore](../../packages/code-analysis/src/tree-probe.ts#L170) 在系统临时目录下用独立 `GIT_INDEX_FILE` 和 `GIT_OBJECT_DIRECTORY` 配合只读 `GIT_ALTERNATE_OBJECT_DIRECTORIES` 运行 `git read-tree` / `add` / `write-tree` / `diff-tree`（Git 子命令统一带 **10 秒**超时）。就算节点开在隔离 Worktree 里、还有未暂存新文件，也能安全算出脏路径与 `TreeOid`。
- **路径边界与审阅新鲜度。** `PathBoundary` 按注入的拒绝前缀保护 `.git/`、`.workbench/local`、`.env` 等路径，并防止软链逃逸。Reviewer 的 Pass 1 用 `code_symbols` 和 `workspace_diff` 严格核实当前工作树。静态发现附带路径与覆盖情况，供审阅者判断是否需要用受控 Shell 再跑测试。

> **这一步沉淀出的不变量**
> - **零污染宿主的 `.git/objects` 与暂存区**：所有探测用 `write-tree` 对象全部隔离在系统临时目录，绝不干扰用户或 Worker 的 `git status`。
> - **`tools/pre-execute` 钩子绝不截断下游门禁**：本插件挂载的前置监听在提供 `next` 时显式透传 `next()`，确保下游 `@dsh-workbench/quality-gate` 的 Pre-PR 拦截一定能收到调用。
> - **严格新鲜度与知识访问分别控制。** 工具闭包为 Reviewer 选择 `freshnessMode: 'strict'`。Pass 2 核对正式契约和人类决策时使用 `workbench-graph` 的只读工具，敏感路径仍受 `PathBoundary` 保护。

---

## 5. 去哪里看源码与当前边界

| 文件 | 看它解决什么问题 |
| :--- | :--- |
| [index.ts](../../packages/code-analysis/src/index.ts) | Cordis 插件入口（兼容已有 Agent 与 `agent/created`）、`shellProbeMode`、工具事件失效与读预热 |
| [service.ts](../../packages/code-analysis/src/service.ts) | `CodeAnalysisService` 门面（`querySymbols`、`captureFileGraph`、`captureIncrementalFileGraph`、`listFileExternalSymbols`、`gitBlobId`）、4 类缓存协调与代次控制 |
| [file-graph-cache.ts](../../packages/code-analysis/src/file-graph-cache.ts) | `FileGraphLruCache`、`hybrid/strict/cache_first` 指纹与 TS/JS Worktree 增量修补构图 |
| [tree-probe.ts](../../packages/code-analysis/src/tree-probe.ts) | 非破坏性临时 `GIT_OBJECT_DIRECTORY` 探针、`captureWorktreeTreeOid` 与 `clean/incremental/full_fallback` 判脏 |
| [symbol-query.ts](../../packages/code-analysis/src/symbol-query.ts) & [external-symbols.ts](../../packages/code-analysis/src/external-symbols.ts) | TS/Python/C++ 符号查询分路、有界直接导入方摘要与 TS/Python 声明签名指纹（`ExternalFileFactCache` `8 MiB / 4,000 项`） |
| [python-symbol-signatures.py](../../packages/code-analysis/scripts/python-symbol-signatures.py) | Python AST 签名与导出边界提取（处理重绑定与缺失 `__all__` 末次绑定覆盖） |
| [runtime-paths.ts](../../packages/code-analysis/src/workspace/runtime-paths.ts) | 跨平台自动解析 Python / libclang 可用路径（支持 `DSH_WORKBENCH_PYTHON` / `DSH_WORKBENCH_LIBCLANG` / `LIBCLANG_PATH`） |
| [path-boundary.ts](../../packages/code-analysis/src/path-boundary.ts) | 配合注入拒绝前缀与 `realpath` / `O_NOFOLLOW` 拦截软链穿越与敏感路径读取 |
| [tools.ts](../../packages/code-analysis/src/tools.ts) | 暴露扁平工具 `code_symbols` / `workspace_diff` 并绑定 Reviewer 隔离策略 |

### 当前真实边界与下一步演进

- **已验证基线**：最新 Node 24 Vitest 全仓基线中本包为 **31 项测试声明（含 6 项依赖 `libclang` 与 1 项 Windows 条件测试，全仓 247 单测 + 3 项真实 `dsh@0.2.3-alpha.4` CLI E2E = 250 通过）**。已交付跨平台路径探测、TS/Python 声明指纹、Worktree `merge_base` / `direct` 增量构图（含语言识别与导入路径解析复用）及完整四类缓存。
- **当下分析边界**：
  - 动态调用、反射、运行时注册与跨进程 RPC 仍会落入 `unresolved`，C++ 模板与复杂宏展开解析深度有限，读取结果需结合 `complete`、`coverageReason` 与 `exact`；
  - `captureIncrementalFileGraph` 仅对干净 Base 下小规模 TS/JS 变更增量修补，Python / C++ / 配置文件变更或超限自动退回冷扫；
  - TS 无显式返回类型时会保留函数体参与声明指纹，C++ 暂不支持声明签名摘要（返回 `unsupported`）。
- **尚未开启的工程债（Phase 5A P1，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第一部分）**：
  - `workspace/git-read.ts` 目前已有单次 `git cat-file --batch-check`，尚待在其上建设受控、有界、可取消的持久 `--batch` 内容读取与请求复用；
  - `workbench-graph/src/scribe-invalidation.ts` 中仍残留一份与本包平行的导入候选解析辅助逻辑，待按优先级决定是否收敛复用并补足边缘测试。
- **思考中的演进草案（未冻结、未立项，见 [ROADMAP-NEXT-FEATURES.md](../ROADMAP-NEXT-FEATURES.md) 第二部分）**：
  - 路线图第二部分正探讨将本包定位收口为“代码域坐标与指纹适配器”，为任务进行中运行时监控、`Coordinate / AnchorProvider` 通用坐标与 Explore × Build 双模式提供代码证据底座（具体边界与优先级待拍板）。
