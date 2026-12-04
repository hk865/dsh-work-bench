--- knowledge-note@1
{
  "anchor": {
    "kind": "file",
    "path": "packages/roles-epic/src/dispatcher.ts"
  },
  "basisFiles": [
    "packages/roles-epic/src/dispatcher.ts",
    "packages/workbench-ui/src/adapter.ts",
    "packages/workbench-ui/src/sse.ts"
  ],
  "basisHashes": {
    "packages/roles-epic/src/dispatcher.ts": "1974f09723dfedd0eecce95f71ffa77f7e5277ea",
    "packages/workbench-ui/src/adapter.ts": "5df872c79668271b87d539086c6f0592f2c147b5",
    "packages/workbench-ui/src/sse.ts": "1ccb265bc07e93ac84b095b6bbbc695f839ae561"
  },
  "conclusion": "任务派发、节点结算与跨 Worktree 碰撞事件经内存事件监听器桥接到 WorkbenchChangeFeed 单调游标 SSE 流，静态 import 图外形成实时控制-UI 联动。",
  "extraAnchors": [
    {
      "kind": "file",
      "path": "packages/workbench-ui/src/sse.ts"
    }
  ],
  "kind": "link",
  "topic": "EpicDispatcher 生命周期事件向 WorkbenchChangeFeed SSE 广播链",
  "trustState": "verified",
  "updatedAt": "2026-12-04T17:10:27.881Z",
  "updatedBy": "scribe"
}
---
- relation: emits_to
- from_symbol: EpicDispatcher
- to_symbol: WorkbenchChangeFeed

`EpicDispatcher` 每次调用 `emitEvent`（`node_dispatched` / `node_settled` / `node_escalated` / `overlay_collision` / `epic_completed`）均在异常隔离块中投递给订阅方，`workbench-ui` 借此触发 `WorkbenchChangeFeed.publish` 递增 `h0000000001` 游标广播，任何订阅异常不得逆向阻塞任务调度。