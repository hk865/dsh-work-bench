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
    "packages/roles-epic/src/epic-service.ts": "75b69fb5adc05ed1ab5bd01ebd842a638c06a7f2",
    "packages/workbench-graph/src/schema.ts": "2001bde77ba422afe69e5b57d3f142943243e505"
  },
  "basisSymbolDigests": {
    "packages/roles-epic/src/epic-service.ts": {
      "*": "surf1:db593dd7f30953ca"
    },
    "packages/workbench-graph/src/schema.ts": {
      "StandaloneSqlStore": "sig1:acbbb349faa03f95",
      "WORKBENCH_SCHEMA_VERSION": "sig1:d1b781e9f7c39102",
      "WorkbenchSqlStore": "sig1:e40c9ab2c6dbb8d1",
      "createStandaloneSqlStore": "sig1:f96840bd074f5524",
      "ensureWorkbenchSchema": "sig1:bab1ebbcaadf35e1",
      "resolveSharedSqlStore": "sig1:230dc558a1504c0b",
      "wrapDatabaseSync": "sig1:6d5d3aa68db33df6"
    }
  },
  "conclusion": "Workbench 所有持久化复用宿主 orchestrator.store 且严格维持 6 张表，元版本记入 kv[\"workbench-schema\"]，严禁改写上游 9 张表或 kv[\"schema\"]。",
  "extraAnchors": [],
  "kind": "decision",
  "topic": "SQLite 共享存储严格锁定 6 张表而不改上游结构",
  "trustState": "verified",
  "updatedAt": "2026-12-04T19:51:57.770Z",
  "updatedBy": "scribe"
}
---
- **背景**：`dsh-superagent-prototype` 在启动时校验 `sqlite_master` `sql` 文本并与 `kv["schema"]` 对账，任意修改上游表定义都会直接触发宿主启动拒绝。
- **决策**：在宿主同库新建 `workbench_*` 6 张表（`workbench_knowledge_files`、`workbench_notes_fts`、`workbench_arch_snapshots`、`workbench_epics`、`workbench_gate_runs`、`workbench_code_files`），后续演化优先通过 JSON 封装演进（如 `StoredDagEnvelopeV2`、`contracts_json`）或复用已有维度列（如 `workbench_knowledge_files` 按 `line_ref` 与 `kind = "overlay" | "shared_contract"` 承载 Worktree 叠加层与共享契约）。
- **放弃的备选与后果**：放弃单独拆第二个 `.sqlite` 文件，因无法与宿主共享嵌套 `SAVEPOINT` 原子事务；代价是未来扩展必须在既有 6 表语义内编码并做好前向兼容解码。