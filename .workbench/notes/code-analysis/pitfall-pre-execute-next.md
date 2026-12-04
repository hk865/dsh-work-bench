--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "code-analysis"
  },
  "basisFiles": [
    "packages/code-analysis/src/index.ts",
    "packages/quality-gate/src/index.ts"
  ],
  "basisHashes": {
    "packages/code-analysis/src/index.ts": "0ad4326ce4a94bf84fafcc144ac20a4b3d8e621d",
    "packages/quality-gate/src/index.ts": "fc35445c0dfbd6a9b5006b44dd9d885d10184aef"
  },
  "conclusion": "在 tools/pre-execute waterfall 中任意缓存预热分支漏调 next() 会静默吞掉返回值 undefined，并阻断下游 quality-gate PR 拦截。",
  "extraAnchors": [],
  "kind": "pitfall",
  "topic": "Cordis tools/pre-execute 监听必须全分支显式调用 next()",
  "trustState": "verified",
  "updatedAt": "2026-12-04T17:50:58.934Z",
  "updatedBy": "scribe"
}
---
- **常见错改法**：新增只读预热监听 `ctx.on("tools/pre-execute", async (exec, next) => ...)` 时提前 `return`，以为 `void` 返回等价于放行。
- **真实故障现象**：Cordis `waterfall` 会按首个返回非透传控制流中断链条，导致 `quality-gate` 注册的 `gh pr create` / `git push` 门禁监听器根本不会被触发。
- **正确写法**：监听回调除显式需要阻断的场景外，所有返回路径（包含参数缺失或错误兜底 `catch`）一律 `return continueNext()`。