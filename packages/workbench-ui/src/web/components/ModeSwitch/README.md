# src/web/components/ModeSwitch/：盒形切换

kit.css 的盒形切换（`.mode/.mode-btn`，§19.6；共用组件规格 §10）：两三个选一个，单选按钮。线视图输入框的“问一问（只读）/ 直接干预”和设置页的“自动 / 出卡问我”“有效期”都用它。

| 文件 | 负责什么 |
| --- | --- |
| `ModeSwitch.tsx` | `ModeSwitch`：`role="radiogroup"` 加 `aria-label`，选中的那个 `.is-on`、`aria-checked`。带图标的选项是 `.lv-mb`（线视图的样子）；给了 `off` 的选项写 `aria-disabled`，`off` 为真时变淡（`.is-off`）、点了不换；`hover` 接 `useHoverCard().bind`，悬停卡由外面画。`inline` 时外框是 `span`（设置页把它放在一行字里），否则是 `div`。 |
| `index.ts` | 对外导出。 |
