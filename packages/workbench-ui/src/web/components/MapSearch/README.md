# MapSearch/：地图的查找

- `MapSearch`：查找框（S0 的 `SearchField`）加“清除查找”。Enter 去第一个结果；Esc 第一次清掉词（结果随之收起），第二次离开输入框（裁定 12，由 `SearchField` 做）。
- `className` 传给查找框（架构图页的 `ov-search`）。
- `MapSearchResults`：工具条下面的结果（最多 6 行，页面截好）和“其余 n 个在图里保持高亮”。行没有 `onGo` 时只是字（`.qrow.is-plain`：冲突卡里两个目标都要改、但不在架构图里的文件，决定 121-178 第 3 包）。
- `conflictRows(files, onMap)`：冲突卡的文件在架构图上怎么说，主对话和需要你决定页的右栏共用：查找框旁写“两个目标都要改 n 个文件”（n 取卡上的），图上少了的再写“图上找到 m 个”；少了的文件给成只是字的行“不在架构图里”。

`index.ts` 是对外导出。
