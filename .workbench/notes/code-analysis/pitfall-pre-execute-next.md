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
    "packages/code-analysis/src/index.ts": "27f6ceb833bf7c9cbb7a5ab2792f10abf9e676b5",
    "packages/quality-gate/src/index.ts": "994eefc3b5d55744cd42f5590cbd3b2de8e3cf40"
  },
  "basisSymbolDigests": {
    "packages/code-analysis/src/index.ts": {
      "*": "surf1:989bfb3b29f6e1a5"
    },
    "packages/quality-gate/src/index.ts": {
      "*:./gate-service.js": "sig1:098dc93f73cdc1bb",
      "*:./k3-effects.js": "sig1:63cb7f51f33acdd4",
      "*:./status-reducer.js": "sig1:7992333d150b643e",
      "*:./unknown-call-review.js": "sig1:70560d77f5108dea",
      "Config": "sig1:deb4ef137ccba1a7",
      "QualityGateConfig": "sig1:f944b14187c2e326",
      "apply": "sig1:3df39ddd2d17f609",
      "name": "sig1:e8e992bf5cc6e654"
    }
  },
  "conclusion": "在 tools/pre-execute waterfall 中任意缓存预热分支漏调 next() 会静默吞掉返回值 undefined，并阻断下游 quality-gate PR 拦截。",
  "extraAnchors": [],
  "kind": "pitfall",
  "topic": "Cordis tools/pre-execute 监听必须全分支显式调用 next()",
  "trustState": "verified",
  "updatedAt": "2026-12-04T20:21:22.550Z",
  "updatedBy": "scribe"
}
---
- **常见错改法**：新增只读预热监听 `ctx.on("tools/pre-execute", async (exec, next) => ...)` 时提前 `return`，以为 `void` 返回等价于放行。
- **真实故障现象**：Cordis `waterfall` 会按首个返回非透传控制流中断链条，导致 `quality-gate` 注册的 `gh pr create` / `git push` 门禁监听器根本不会被触发。
- **正确写法**：监听回调除显式需要阻断的场景外，所有返回路径（包含参数缺失或错误兜底 `catch`）一律 `return continueNext()`。