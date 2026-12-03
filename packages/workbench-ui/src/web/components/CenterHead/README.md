# src/web/components/CenterHead/：中栏页头

| 文件 | 负责什么 |
| --- | --- |
| `CenterHead.tsx` | `CenterHead`：中栏的 `header.head`，标题（目标名给 `titleNode`，用 `InlineText` 画出行内代码和粗体，`title` 照旧是悬停的字串）、几段浅色副标题（可带 title），后面放这一页自己的控件。共用组件规格 §3。放不下时只让一处缩（决定 121-178 规则 1）：`gives` 默认 `title`（目标名带省略号、全名在悬停，浅字不缩），`subs`（需要你决定页、执行链：标题是页名或线名，浅字先缩、后面的先让，浅字缩没了标题最后缩，不钉死）；控件一律不缩。`secondary` 是次要控件（自治档、`<span className="sp" />`、页签、显示档位、清除筛选），`more` 是同样的选择写成“…”菜单的行（共用的 `MoreMenu`，`MoreGroup`：组名、行、失败的字；行的 `onSelect` 返回写的结果时，成功才关菜单）；`children` 是始终在外面的（返回工作台、右栏按钮）。 |
| `center-head.css` | 谁先缩；标题先缩的页头在中栏 33.75rem、28.75rem 以下依次不画浅字（原来只有计划页有，决定 121-178 C6）；中栏 32rem 以下（`.main` 的容器查询，规则 4）藏起 `secondary`、露出“…”。 |
| `index.ts` | 对外导出。 |
