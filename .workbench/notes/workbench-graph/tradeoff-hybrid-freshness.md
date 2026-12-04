--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "workbench-graph"
  },
  "basisFiles": [
    "packages/workbench-graph/src/index.ts",
    "packages/workbench-graph/src/reconcile-scheduler.ts"
  ],
  "basisHashes": {
    "packages/workbench-graph/src/index.ts": "aea6e17179070b03af0b67c6db85d49aae6c1d07",
    "packages/workbench-graph/src/reconcile-scheduler.ts": "8d748235992533918377c186d7379bb1784286dc"
  },
  "basisSymbolDigests": {
    "packages/workbench-graph/src/index.ts": {
      "*": "surf1:ab4140d71162c40d"
    },
    "packages/workbench-graph/src/reconcile-scheduler.ts": {
      "KnowledgeProbeFn": "sig1:73bf46b70edb3044",
      "ReconcileRunner": "sig1:05552b2e1c74b2d1",
      "ReconcileScheduler": "sig1:7f624439cbec7574"
    }
  },
  "conclusion": "默认选用 hybrid 模式是为了让高频只读检索以接近 0 额外 I/O 的延迟命中，同时主动放弃对仓外绕过插件钩子修改的瞬时强一致性。",
  "extraAnchors": [],
  "kind": "tradeoff",
  "topic": "默认采用 hybrid 知识新鲜度策略的设计目标与主动放弃的保障",
  "trustState": "verified",
  "updatedAt": "2026-12-04T18:59:36.439Z",
  "updatedBy": "scribe"
}
---
- **追求的设计目标**：保证日常交互查询、展开与检索在干净工作区下做到 0 额外磁盘与 Git 子进程开销，避免每次读图都阻塞重扫大仓库。
- **主动放弃的保障**：不再保证当外部编辑器或绕过事件钩子的脚本刚改动 `.workbench/` 后，下一次普通读请求瞬时可见最新落盘结果。
- **露怯与失效场景**：用户在宿主外部直接编辑 `.workbench/`、而下一次读图未经过写后对账或定时探测窗口时，普通只读视角可能读到短时旧索引。
- **不可妥协的兜底红线**：独立盲审 `Reviewer` 与门禁关键校验路径强制使用 `strict` 模式实盘校验；本策略通过 `VERIFY_REASON_PRIORITY` 与工具结果事件自动补齐闭环。