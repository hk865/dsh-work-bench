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
    "packages/code-analysis/src/index.ts": "0ad4326ce4a94bf84fafcc144ac20a4b3d8e621d",
    "packages/code-analysis/src/tree-probe.ts": "d8dd36a0296f9295283941620d8127e222ad6a99"
  },
  "conclusion": "通过读预热、写分级失效、Shell 夹心树探针与文件图/内容哈希跨 Worktree 缓存，在不要求 Agent 显式刷缓存的前提下维持低延迟与一致性。",
  "extraAnchors": [],
  "kind": "understanding",
  "topic": "借宿主 tools/pre-execute 与 tools/result 钩子无感维护语言缓存",
  "trustState": "verified",
  "updatedAt": "2026-12-04T17:50:58.943Z",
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
文件图（hybrid git status + lstat / cache_first）与 Worktree 增量修补已在 Track 1 收口补齐；Track 2 将在此基础上补充声明签名指纹与 1-hop 失效记账。