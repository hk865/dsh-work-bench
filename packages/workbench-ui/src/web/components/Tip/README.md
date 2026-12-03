# src/web/components/Tip/：提示条

纯图标的控件的说明（决定 121-178 第 5 包“提示条”，审查 MISSED 原生 title）：不再只靠浏览器的原生 `title`（要等约一秒，键盘聚焦和触屏都不出现），用一个共用的小提示。

| 文件 | 负责什么 |
| --- | --- |
| `Tip.tsx` | `Tip`：包住一个控件（元素，或把 `TipAnchorProps` 照传给元素的组件，如左栏的 `RailRowControl`）。鼠标停 400ms 出现，键盘聚焦马上出现（点下去带来的聚焦不算），离开、失焦、按下、Esc 收起。`keys` 给了就在字后面写快捷键（`Help/keys.ts` 的写法，Mac 上 ⌘），控件加 `aria-keyshortcuts`；提示的字和控件的名字不一样时，开着的提示是控件的 `aria-describedby`。位置交给 Floating UI（`@floating-ui/react-dom`，规则 5）：`side` 是 `below`（控件下面，放不下翻到上面、左右）或 `beside`（右边，放不下翻到左边、下、上），推回窗口里，`fixed`，不压控件，不接指针；间距和贴边留白是悬停卡的同一份（`HoverCard/float.ts`）。`TipSide`、`TipAnchorProps`。 |
| `tip.css` | `.tip`：弹层的底和细边，一行小字，最宽 20rem；`.tip-keys` 快捷键用等宽字、浅一档。 |
| `index.ts` | 对外导出。 |

谁用：`Button` 的 `kind="icon"` 一处接上（`title`，没有就 `aria-label`，变成提示，不再写原生 `title`；`keys`、`tipSide` 照传），不是 `Button` 的纯图标控件自己包一层（左右边条、窗格页签和它的 ×、大窗格的关闭、跳到最新、发送、隐藏左栏后的小把手、轨道和查找框的几颗）。有字的按钮照旧用原生 `title`。开着的提示是控件的下一个兄弟元素（`span.tip`），所以被 `Tip` 包着的控件不要用 `+` 选择器定位它后面的兄弟，用 `~`（节点详情头上两颗按钮的间距就是这样）。
