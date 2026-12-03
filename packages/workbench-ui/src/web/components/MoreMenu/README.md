# src/web/components/MoreMenu/：窄处的“…”菜单

一条横栏窄的时候，把次要控件收成“…”菜单的行（决定 121-178 规则 4）。中栏页头（`CenterHead` 的 `more`）、架构图页条（三个开关）、右栏地图工具条（语义联系、图例、在大窗格里打开）用的是同一个。

| 文件 | 负责什么 |
| --- | --- |
| `MoreMenu.tsx` | `MoreMenu`：按 `groups` 画（`MoreGroup`：组名一行浅字、行、失败的字；`MoreRow`：字、`checked`、`toggle`、`disabled`、`title`、`onSelect`）。行照 `MenuItem` 画：有 `checked` 是单选行，再有 `toggle` 是各管各的开关（`menuitemcheckbox`），否则是普通行。选一行就关菜单；`onSelect` 返回写的结果（Promise）时，成功才关，失败留着菜单和组里的失败字。`className` 是外面那层 span 的类（`head-more`、`pt-more`）：什么时候露出“…”、什么时候露出原控件，由那条横栏自己的 CSS 按容器宽度定。`label` 是菜单的名字，`trigger` 是“…”按钮的读屏名，也是它提示条（`Tip`）的字，默认都是“更多”（地图工具条是“地图工具”“更多工具”）；“…”按钮是纯图标按钮（`kind="icon"`）。 |
| `index.ts` | 对外导出。 |
