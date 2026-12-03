# src/web/components/Menu/：按钮下的小菜单

显示档位、自治档位、新建页签这类菜单（kit.css §4 `.menu-wrap/.menu/.menu-item/.menu-note`；共用组件规格 §15）。

| 文件 | 负责什么 |
| --- | --- |
| `Menu.tsx` | `Menu`：开合由页面管（`open`、`onOpenChange`）；`trigger` 是打开它的按钮的样子和字（交给 `Button`，自动带 `aria-haspopup`、`aria-expanded`）；`align: 'left'` 加 `.at-left`（规则在页面 CSS 里）。菜单里按 Esc 关上、焦点回到按钮（画板自治档的规则，Main:4070）。点菜单外面不关（画板没有，见规格疑问 Q7）。 |
| `MenuItem.tsx` | `MenuItem`：一行。给了 `checked` 就是单选行（`menuitemradio`、`aria-checked`、`.is-on`），再给 `toggle` 是各管各的开关（图例、语义联系：`menuitemcheckbox`），否则是 `menuitem`；`disabled` 是 `aria-disabled`，点了不动；行里画什么（勾、两行说明）由页面给。 |
| `index.ts` | 对外导出。 |
