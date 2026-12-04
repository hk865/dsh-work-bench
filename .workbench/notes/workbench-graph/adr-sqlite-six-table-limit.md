--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "workbench-graph"
  },
  "basisFiles": [
    "packages/roles-epic/src/epic-service.ts",
    "packages/workbench-graph/src/schema.ts"
  ],
  "basisHashes": {
    "packages/roles-epic/src/epic-service.ts": "2240e22fd010e928a8b6b83d3906d8a7a1d53f06",
    "packages/workbench-graph/src/schema.ts": "2001bde77ba422afe69e5b57d3f142943243e505"
  },
  "conclusion": "Workbench 所有持久化复用宿主 orchestrator.store 且严格维持 6 张表，元版本记入 kv[\"workbench-schema\"]，严禁改写上游 9 张表或 kv[\"schema\"]。",
  "extraAnchors": [],
  "kind": "decision",
  "topic": "SQLite 共享存储严格锁定 6 张表而不改上游结构",
  "trustState": "verified",
  "updatedAt": "2026-12-04T13:18:34.757Z",
  "updatedBy": "scribe"
}
---
- **背景**：`dsh-superagent-prototype` 在启动时校验 `sqlite_master` `sql` 文本并与 `kv["schema"]` 对账，任意修改上游表定义都会直接触发宿主启动拒绝。
- **决策**：在宿主同库新建 `workbench_*` 6 张表（`workbench_knowledge_files`、`workbench_notes_fts`、`workbench_arch_snapshots`、`workbench_epics`、`workbench_gate_runs`、`workbench_code_files`），后续演化优先通过 JSON 封装演进（如 `StoredDagEnvelopeV2`）或复用已有维度列（如 `line_ref`）。
- **放弃的备选与后果**：放弃单独拆第二个 `.sqlite` 文件，因无法与宿主共享嵌套 `SAVEPOINT` 原子事务；代价是未来扩展必须在既有 6 表语义内编码并做好前向兼容解码。