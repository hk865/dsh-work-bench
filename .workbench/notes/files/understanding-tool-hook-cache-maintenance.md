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
    "packages/code-analysis/src/index.ts": "27f6ceb833bf7c9cbb7a5ab2792f10abf9e676b5",
    "packages/code-analysis/src/tree-probe.ts": "d8dd36a0296f9295283941620d8127e222ad6a99"
  },
  "basisSymbolDigests": {
    "packages/code-analysis/src/index.ts": {
      "*": "surf1:989bfb3b29f6e1a5"
    },
    "packages/code-analysis/src/tree-probe.ts": {
      "captureWorktreeTreeOid": "sig1:4f33c1bd690c7f7f",
      "cleanupWorkspaceProbeEnv": "sig1:b359090fe02674a7",
      "getWorkspaceProbeGitEnv": "sig1:4ee2acdb0e59aaf1",
      "probeDirtyPathsCore": "sig1:e692970d880d8edf"
    }
  },
  "conclusion": "通过读预热、写分级失效、Shell 夹心树探针与文件图/内容哈希跨 Worktree 缓存，在不要求 Agent 显式刷缓存的前提下维持低延迟与一致性。",
  "extraAnchors": [],
  "kind": "understanding",
  "topic": "借宿主 tools/pre-execute 与 tools/result 钩子无感维护语言缓存",
  "trustState": "verified",
  "updatedAt": "2026-12-04T20:21:22.561Z",
  "updatedBy": "scribe"
}
---
## 核心不变量
- 读文件 tools/result 顺手异步 warmPathCache 预热；
- 写工具修改普通源码仅做单路径 invalidatePath，修改 package.json / tsconfig.json / pyproject.toml / compile_commands.json / CMakeLists.txt 自动升级 invalidateWorkspace，并同步推进 fileGraphGen 使 FileGraphLruCache 失效；
- bash / pwsh 执行前先在 tools/pre-execute 隔离拍 preShellTrees，执行后在 tools/result 算隔离 git diff-tree 精准失效；
- ExternalFileFactCache 按 parserRev + ext + rawSha256 键缓存导出与导入绑定，跨主仓与并发 Worktree 复用。

## 非显而易见边界
- Shell 单次改动超过 BASH_PROBE_MAX_INCREMENTAL_PATHS (200) 或探针超时失败时自动退回 full_fallback 全工作区失效；
- tools/pre-execute 作为 Cordis waterfall 监听者，所有分支必须显式透传 next()，绝不能截断下游 quality-gate。

## 现状与换手态
文件图（hybrid git status + lstat / cache_first）与 Worktree 增量修补已在 Track 1 收口；Track 2 已在同构 `ExternalFileFactCache`（`v2`）上补齐声明签名指纹（`computeSymbolSignatureMap`）与 0/1-hop 失效记账。