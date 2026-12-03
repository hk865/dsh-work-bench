# src/web/components/Button/：按钮

画板在脚本里拼的按钮类名（`'btn btn-sm' + (busy ? ' is-off' : '')`，Main:4015-4027）改成 props（共用组件规格 §15）。

| 文件 | 负责什么 |
| --- | --- |
| `Button.tsx` | `Button`：原生 `<button>` 的属性照传（含 `ref`、`disabled`、`aria-*`），默认 `type="button"`；`size`（md/sm/xs）、`kind`（plain/line/primary/text/icon）、`busy`（`.is-off` + `aria-disabled="true"`，点了不动）、`icon`（标签前的图标，默认跟按钮大小）。`kind="icon"` 的按钮，`title`（没有就是 `aria-label`）是它的提示条（`Tip`，悬停稍等、键盘聚焦马上出现），不再写原生 `title`；`keys` 给快捷键（提示里写出来，加 `aria-keyshortcuts`，有字的按钮给了也出提示），`tipSide` 是提示开在哪边（边条：右边）。决定 121-178 第 5 包。`buttonClass` 是同一条拼类名的规则，给长得像按钮的路由链接用。 |
| `index.ts` | 对外导出。 |

只在示例里有的“还没接通”按钮不画（裁定 9），所以没有 `notConnected`。
