# src/web/api/：和 Host 打交道的一层

只有这一层碰 `fetch` 和变化流（前端地基 §2、§3；裁定 6、7、8）。页面和组件经 `hooks.ts` 用它。

| 文件 | 负责什么 |
| --- | --- |
| `client.ts` | `HostClient`（`post`/`write`/`settings`/`bootstrap`，都能带 `AbortSignal`）。三种结果：回答；`RouteError`（Host 拒了，带 `code`、`reason`、HTTP 码和原样的拒绝体）；`HostUnreachableError`（没回答，写的结果不知道）。遇到 403 先从很小的 `/workbench/` 重取一次令牌，令牌变了用新令牌重发一次，没变就当真的拒绝。读检查 `readyValue`（只认 `ready`）、写检查 `committedValue`（只认 `committed`）、`acceptedReply`（认给定的几种）；`RouteClient` 是 view-model 读写口要的三个调用。旧 `src/ui/host-client.ts` 的转出随切换删掉。 |
| `token.ts` | 从文档或页面文字读令牌（空串算没有）；`createTokenSource`：当前令牌、重取（同时多次只发一个请求）、令牌变了通知。 |
| `change-stream.ts` | 一次变化流连接（`fetch` 读 SSE，因为 `EventSource` 带不了令牌头）：解析整帧（`event`、`id`、一行 JSON 的 `data`），重连时带 `last-event-id`；2xx 算连上，429 结束为 `too_many_pages`（不重取令牌），403 重取一次令牌。 |
| `change-hub.ts` | 一个页签唯一的变化流和它让哪些读失效。React 外的单例，`start` 多次调用只开一条。连上（含重连、回到前台）、`reset`、令牌变了全部重读；`change` 按 `invalidation.ts` 的表；断流 2 秒重连不设上限；被 429 拒时每 15 秒全部重读一次直到连上；页签藏到后台就关流、停计时器。失效用串行环、`cancelRefetch: false`：在途的读不掐断，通知来时正在读的那次读完后再读一次，通知不会丢。 |
| `invalidation.ts` | kinds → 路由的表（地基 §3.6）和 `queryAffected`：按项目过滤，再看路由依赖的 kinds；不在表里的算全部提交 kinds；`driver`、`command` 只碰列了它们的路由；`messages/body`、`materials/open` 和标了 `final` 的读（已结束 Run 的步骤）读到以后不再重读；组合读（`page` 键）按它上次读到的项目和路由判，还没读过就算受影响。 |
| `query-keys.ts` | 查询键：`bootstrap`、`settings`、`core`（项目在第 2 位；把 `not_found` 读成 `null` 的读在末尾多一个 `orNull`，和同路由同输入的普通读不共键）、`page`（一页的组合读）。 |
| `query-client.ts` | 查询缓存的默认值：新鲜度只由变化流定（`staleTime: Infinity`，不按窗口聚焦重读），TanStack 自己的重试关掉；读失败（首读和重读一样）2 秒后再读，每个查询最多一个计时器，只在页面还用着它时读。例外：首读被 Host 确定地拒绝（`not_found`、`forbidden`）不自动再读，等页面的“重试”或变化通知（F1b ②）；有数据时的重读失败照旧 2 秒再读。 |
| `runtime.ts` | 一个页签的一套接口层（令牌、客户端、缓存、ChangeHub）；`createBrowserRuntime(document)` 给 `main.tsx` 用，测试用 `createApiRuntime` 自己传 `fetch`。 |
| `hooks.ts` | `ApiProvider`、`useApi`；读：`useBootstrap`、`useCoreQuery`（可标 `final`、给 `refetchInterval` 做活 Run 的 5 秒轮询）、`useCoreQueries`（同一路由一次读几份，条数跟着数据变；每份和同输入的 `useCoreQuery` 是同一份缓存；`orNull` 把 `not_found` 读成 `null`：还没写的正文、还没建的咨询、没有任务图的目标）、`useSettingsQuery`、`usePageQuery`（组合读，自动记下读了哪些项目和路由）；写：`useGraphWrite`、`usePlainWrite`、`useSettingsWrite`（设置写的回答带新快照，`workspaces/*` 是 `{settings, bootstrap}`：直接放进缓存、不另读，地基 §3.6；回答里没有快照时重读设置和 bootstrap），`useCheckedWrite`（成功由发送函数自己判：决定卡的嵌套回执、断线保留请求号、候选过期；给 `run`、`busy`、`failed`、`error`、`reset`，可关成功后的重读、可加重读设置）；`useStreamStatus`、`useRereadError`（给 `ConnectionNote`）。 |
| `error-text.ts` | 给人看的失败文字：从 `boot.ts` 原样搬来的读失败码表 `pageTextOf`、写失败 `writeTextOf` 和按路由、按原句匹配的十几个函数，以及断流和“页面太多”两句。文字一字没改（裁定 8）；旧 `boot.ts` 从这里 import，只有一份。目标栏的几句（boot 写口里原是内联的，旧页冻结、留着自己那份）也在这里；`logReadError` 把页面不整句显示的失败记到控制台。 |

## 导出

- `client.ts`：`createHostClient`、`workbenchIndexReader`（令牌重取读的小页 `/workbench/`）、`HostClient`、`RouteClient`、`RouteReply`、`GraphWriteRequest`、`SettingsRouteSuffix`、`RouteError`、`HostUnreachableError`、`readyValue`、`committedValue`、`acceptedReply`。
- `token.ts`：`readDocumentToken`、`readTokenText`、`createTokenSource`、`TokenSource`。
- `change-stream.ts`：`streamConnector`、`parseFrame`、`ConnectStream`、`StreamFrame`、`StreamEnd`、`StreamHandlers`。
- `change-hub.ts`：`createChangeHub`、`ChangeHub`、`StreamStatus`、`PageVisibility`。
- `invalidation.ts`：`queryAffected`、`COMMIT_KINDS`（九个提交 kinds，“全部”）、`Dirty`、`Touch`。
- `query-keys.ts`：`qk`、`WorkbenchPageName`。`query-client.ts`：`createQueryClient`。`runtime.ts`：`createApiRuntime`、`createBrowserRuntime`、`ApiRuntime`。
- `hooks.ts`：`ApiProvider`、`useApi`、`useBootstrap`、`useCoreQuery`、`useCoreQueries`、`CoreRead`、`useSettingsQuery`、`usePageQuery`、`useGraphWrite`、`usePlainWrite`、`useSettingsWrite`、`useCheckedWrite`、`CheckedWrite`、`WriteResult`、`useStreamStatus`、`useRereadError`。
- `error-text.ts`：`RECONNECT_TEXT`、`TOO_MANY_PAGES_TEXT`、`pageTextOf`、`writeTextOf`、`archiveWriteTextOf`、`nodeWriteTextOf`、`gateWriteTextOf`、`controlWriteTextOf`、`reworkWriteTextOf`、`planWriteTextOf`、`attestWriteTextOf`、`cardWriteTextOf`、`settingsWriteTextOf`、`projectWriteTextOf`、`commandWriteTextOf`、`goalControlTextOf`、`reviewWriteTextOf`、`deliveryWriteTextOf`、`stopWriteTextOf`、`knowledgeWriteTextOf`、`NO_GOAL_STATE_TEXT`、`PREVIOUS_GOAL_TEXT`、`acceptPartialTextOf`、`autonomyTextOf`、`copyConfirmTextOf`、`logReadError`。
