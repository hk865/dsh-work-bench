--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "roles-epic"
  },
  "basisFiles": [
    "packages/roles-epic/src/dispatcher.ts",
    "packages/roles-epic/src/epic-service.ts",
    "packages/roles-epic/src/worktree-manager.ts"
  ],
  "basisHashes": {
    "packages/roles-epic/src/dispatcher.ts": "1c48596db71cbbbcf727355a24bbfdd198471c5a",
    "packages/roles-epic/src/epic-service.ts": "75b69fb5adc05ed1ab5bd01ebd842a638c06a7f2",
    "packages/roles-epic/src/worktree-manager.ts": "bad1e001a26676c5887ba4f899e13ae02ef7af65"
  },
  "basisSymbolDigests": {
    "packages/roles-epic/src/dispatcher.ts": {
      "*": "surf1:b86a64009c112e63"
    },
    "packages/roles-epic/src/epic-service.ts": {
      "*": "surf1:4c4dbbd9b7ab4a2f"
    },
    "packages/roles-epic/src/worktree-manager.ts": {
      "GitWorktreeDiffResult": "sig1:70534ceb8b1228f8",
      "GitWorktreeLease": "sig1:808832c83adef6a4",
      "GitWorktreeManager": "sig1:dc9a4f521b818aad",
      "GitWorktreeMergeResult": "sig1:04bbf94b16598a42"
    }
  },
  "conclusion": "任务派发必须在首个 await 前同步占位，结算时若内存绑定丢失则回退持久化尝试记录并按未合并分支 Fail-Closed 保护，严禁盲标 done。",
  "extraAnchors": [],
  "kind": "understanding",
  "topic": "EpicDispatcher 并发占位与宿主重启 Worktree 结算心智模型",
  "trustState": "verified",
  "updatedAt": "2026-12-04T20:26:00.955Z",
  "updatedBy": "scribe"
}
---
### 核心不变量
- `EpicDispatcher.dispatchRunnable` 在首个 `await` 前基于 `claimedNodeKeys` 完成并发冲突判定与占位，防止同时到达的唤醒重复起同一节点。
- 派发 `worktree` 节点时 `recordNodeAttemptStart` 持久化 `repoRoot`/`worktreeId`/`worktreePath` 到 `dag_json`；`handleNodeOutcome` 跨重启也能通过 `resolveWorktreeBindingForSettlement` 重建绑定。
- `worktree` 合入冲突立刻 `git merge --abort`、派发 `overlay_collision`（`worktree_merge_conflict`）并升级 `escalated`；目录丢失但 `wb/<id>` 尚未并入 `HEAD` 时，`isBranchMergedOrAbsent` 阻断通过，杜绝丢代码。
### 非显而易见边界与现状局限
- 当前隔离默认值为 `overlap_gate`；切到 `worktree` 时若建树失败直接跳过该节点，绝不悄然回退共享主目录。
- 并发 `worktree` 期间通过可选 `WorktreeOverlayServicePort` 提供事件驱动碰撞雷达（`checkOverlayCollisions` / `OverlayCollisionEvent`）与 `epic_plan(steer_node)` → `interveneSafepoint` 受控下行纠偏；合入主干后自动清理 `wb/` 叠加层并触发 `line_merged` 对账。