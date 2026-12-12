--- knowledge-note@1
{
  "anchor": {
    "kind": "file",
    "path": "packages/roles-epic/src/dispatcher.ts"
  },
  "basisFiles": [
    "packages/roles-epic/src/dispatcher.ts",
    "packages/workbench-server/src/adapter.ts",
    "packages/workbench-server/src/sse.ts"
  ],
  "basisHashes": {
    "packages/roles-epic/src/dispatcher.ts": "1c48596db71cbbbcf727355a24bbfdd198471c5a",
    "packages/workbench-server/src/adapter.ts": "5df872c79668271b87d539086c6f0592f2c147b5",
    "packages/workbench-server/src/sse.ts": "1ccb265bc07e93ac84b095b6bbbc695f839ae561"
  },
  "basisSymbolDigests": {
    "packages/roles-epic/src/dispatcher.ts": {
      "*": "surf1:b86a64009c112e63"
    },
    "packages/workbench-server/src/adapter.ts": {
      "AdapterResponse": "sig1:7d59dd3ec86a01aa",
      "WorkbenchHostAdapter": "sig1:40661d542e440d41",
      "WorkbenchHostAdapterOptions": "sig1:3616e2aef3d9b833",
      "WorkspaceOption": "sig1:04e75de02eefbd96"
    },
    "packages/workbench-server/src/sse.ts": {
      "SseFrame": "sig1:0dec51a7584e670a",
      "WorkbenchChangeFeed": "sig1:09863cbd4252b957",
      "WorkbenchChangeFeedOptions": "sig1:4e910e5b20e56ecb",
      "formatHostCursor": "sig1:41463ab1c8659785",
      "parseHostCursor": "sig1:5a8ad861bbf5ab79",
      "serializeSseFrame": "sig1:7907373c702aea57"
    }
  },
  "conclusion": "任务派发、节点结算与跨 Worktree 碰撞事件经内存事件监听器桥接到 WorkbenchChangeFeed 单调游标 SSE 流，静态 import 图外形成实时控制-UI 联动。",
  "extraAnchors": [
    {
      "kind": "file",
      "path": "packages/workbench-server/src/sse.ts"
    }
  ],
  "kind": "link",
  "topic": "EpicDispatcher 生命周期事件向 WorkbenchChangeFeed SSE 广播链",
  "trustState": "verified",
  "updatedAt": "2026-12-04T20:32:27.617Z",
  "updatedBy": "scribe"
}
---
- relation: emits_to
- from_symbol: EpicDispatcher
- to_symbol: WorkbenchChangeFeed

`EpicDispatcher` 每次调用 `emitEvent`（`node_dispatched` / `node_settled` / `node_escalated` / `overlay_collision` / `scribe_batch_ready` / `epic_completed`）均在异常隔离块中投递给订阅方，`workbench-server` 借此触发 `WorkbenchChangeFeed.publish` 递增 `h0000000001` 游标广播，任何订阅异常不得逆向阻塞任务调度。