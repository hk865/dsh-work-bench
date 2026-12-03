# Strip/：两侧图标边条的共用小件

左边条（`Rail/RailStrip.tsx`）和右边条（`Panes/PaneStrip.tsx`）共用的样子（布局决定 121-176）：一列 kit 的 28px 图标按钮，角上一个数。

| 文件 | 负责什么 |
| --- | --- |
| `StripBadge.tsx` | `StripBadge`：图标角上的数（`.strip-n`），要你处理的用暖色（`is-warm`，kit 的 `--yellow` 配深色字），其余灰色。只画，数由按钮自己的 `aria-label` 说。 |
| `strip.css` | `.strip-sec`（一组图标）、`.strip-btn`（图标按钮，`is-on` 是当前）、`.strip-n`（角标）。从 L2 的 `Rail/rail-strip.css` 挪来，值没变。 |
| `index.ts` | 对外导出（`strip.css` 由 `StripBadge.tsx` 引入）。 |
