--- knowledge-note@1
{
  "anchor": {
    "kind": "file",
    "path": "packages/code-analysis/src/index.ts"
  },
  "basisFiles": [
    "packages/code-analysis/src/index.ts",
    "packages/code-analysis/src/tree-probe.ts"
  ],
  "basisHashes": {
    "packages/code-analysis/src/index.ts": "0fc78ab338f782aaa9fbbfd25eff13fe34d8dc1f",
    "packages/code-analysis/src/tree-probe.ts": "d8dd36a0296f9295283941620d8127e222ad6a99"
  },
  "conclusion": "通过读预热、写分级失效与 Shell 夹心树探针，在不要求 Agent 显式刷缓存的前提下维持四路查询等价。",
  "extraAnchors": [],
  "kind": "understanding",
  "topic": "借宿主 tools/pre-execute 与 tools/result 钩子无感维护语言缓存",
  "trustState": "verified",
  "updatedAt": "2026-12-04T15:40:08.473Z",
  "updatedBy": "scribe"
}
---
## 核心不变量
- 读文件 tools/result 顺手异步 warmPathCache 预热；
- 写工具修改普通源码仅做单路径 invalidatePath，修改 package.json / tsconfig.json / pyproject.toml / compile_commands.json / CMakeLists.txt 自动升级 invalidateWorkspace；
- bash / pwsh 执行前先在 tools/pre-execute 隔离拍 preShellTrees，执行后在 tools/result 算隔离 git diff-tree 精准失效。

## 非显而易见边界
- Shell 单次改动超过 BASH_PROBE_MAX_INCREMENTAL_PATHS (200) 或探针超时失败时自动退回 full_fallback 全工作区失效；
- tools/pre-execute 作为 Cordis waterfall 监听者，所有分支必须显式透传 next()，绝不能截断下游 quality-gate。

## 现状与换手态
当前失效粒度为路径/文件级；Track 2 (feat/ca-graph-epic-scribe-invalidation) 将在此之上补充声明签名哈希以区分纯注释改动。