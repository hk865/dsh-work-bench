# src/web/components/SearchField/：查找框

地图和架构图的查找框，没有框、只有一个图标（kit.css §4 `.search`；共用组件规格 §15）。

| 文件 | 负责什么 |
| --- | --- |
| `SearchField.tsx` | `SearchField`：`placeholder` 也是给读屏的名字（`.sr-only`，同画板）；`note` 是旁边的一行小字（放不下时截短，悬停看全文，共用规则 1）；`onKeyDown` 先跑（地图用它做“回车选第一个”）。Esc 照裁定 12：第一次清掉查找词（结果随之收起），框里已经空了再按就离开输入框；页面的 `onKeyDown` 调了 `preventDefault` 就不走这条。 |
| `index.ts` | 对外导出。 |

“清除查找”按钮和结果列表在地图组件里（S2）。

`className` 加在 `.search` 上（架构图页的 `ov-search` 定宽度和小字宽度）。
