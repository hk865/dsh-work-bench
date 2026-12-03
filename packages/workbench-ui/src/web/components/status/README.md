# src/web/components/status/：页面状态的共用小件

每页都有的几种状态（裁定 5、10；地基 §9 第 7 步）。样子用 kit.css 现成的类，不加新样式。

| 文件 | 负责什么 |
| --- | --- |
| `PageStates.tsx` | `NotConnected`（没有令牌：整个应用只显示这一页，不读任何路由，没有示例数据）、`PageLoading`（加载中，不再画成“空”；一页可以带自己画板原来的字，设置页是“正在读设置…”）、`PageReadError`（首读失败：码表的字加“重试”，样子同旧画板 `p.empty` + `.btn-text`）。 |
| `ConnectionNote.tsx` | 中栏顶部的横条。挑字照旧画板：重读失败的码表字 > 页面太多 > 连接断开；`connectionNoteText` 是挑字的纯函数。数据来自 `useStreamStatus` 和 `useRereadError`。 |
| `HostGate.tsx` | 所有页面路由外面的一层：没令牌显示 `NotConnected`；先读 bootstrap（加载中、失败带重试），第一次读到就用它的 `changesHead` 开变化流。 |

文字：`RECONNECT_TEXT`、`TOO_MANY_PAGES_TEXT` 和读失败码表在 `api/error-text.ts`（从 `boot.ts` 原样搬来，裁定 8）。
