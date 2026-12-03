# src/web/components/Icon/：图标

画板里约 560 份内联 SVG 收成一张按名字取的表（共用组件规格 §15）。样子照 kit.css 的 `.ico`：16 单位 viewBox、描边用 currentColor、`aria-hidden`；按钮自己带名字。

| 文件 | 负责什么 |
| --- | --- |
| `icons.tsx` | `ICONS`：54 个形状，33 个的路径从画板原样抄来（画板的 ↗ `external` 和第二个右栏图标 `panelHide` 删了：站内打开不用 ↗，两个右栏开关用同一个图标，决定 121-178 第 5 包），左边条的 7 个（`decide`、`notice`、`goal`、`lines`、`person`、`rail`、`railHide`，决定 121-176）和窗格区的 11 个（右边条上页签的 `taskMap`、`archMap`、`folder`、`diff`、`node`，六种布局 `layoutOne`、`layoutCols2`、`layoutRows2`、`layoutL1R2`、`layoutCols3`、`layoutT2B1`）照同样的画法画（16 单位、1.4 描边、圆头），还有照 Lucide（ISC 许可）缩到 16 单位的 3 个：`help`（? 表）、`eye`（显示档位）、`gauge`（自治档位）；`IconName` 是它的键。画板上同一形状的别名（Chain 步骤图标的 `branch`、`chat`、`more`、`plan`、`send`）只记一次，对应 `ask`、`talk`、`chevDown`、`checklist`、`intervene`。 |
| `Icon.tsx` | `Icon`：`name`、`size`（md 16px、sm 14px、xs 12px）、`className`（`chev`、`is-open`、`ck` 这类附加类）。 |
| `index.ts` | 对外导出。 |

加图标：把画板里的路径原样加进 `ICONS`，画板没有的照 Lucide 抄路径、缩到 16 单位（不装 lucide-react），名字说它的意思，不说它的样子出现在哪。一个东西全站一个图标；× 只表示关闭或移除，↗ 只表示在新窗口打开（决定 121-178 第 5 包）。
