# Crumbs/：层级

地图上方的层级路径（`nav.crumbs`，`Main.dc.html:1731-1738`）：每一层是回到那一层的按钮，当前层 `is-on`；分隔默认 `/`。可选 `className`（架构图页头的 `ov-crumbs`）；每项可带 `aria`（架构图页头每个按钮都带 `aria-label`，中间折起的“…”写成“上面 n 层：…”）。

`index.ts` 是对外导出。
