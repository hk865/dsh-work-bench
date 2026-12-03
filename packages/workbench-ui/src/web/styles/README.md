# src/web/styles/：共用样式

| 文件 | 负责什么 |
| --- | --- |
| `kit.css` | 冻结原型的样式表（原 `src/ui/boards/kit.css`，裁定 14：照用、类名不改；12-01 起尺寸是 rem，见下）。由 `main.tsx` 引入，经 Vite 打进 `assets/`（切换后不再单独发 `/workbench/kit.css`）。 |
| `shared.css` | 几块画板在自己 `<style>` 里各抄一份、值也一样的规则，收成一份（共用组件规格 §A，逐条比过值）：卡里的文本框 `.dc-field/.dc-input`、勾选列表 `.dc-checks/.dc-check`、右栏任务图缩略的 `.tp-bar/.tp-back/.tp-view*`；左栏工作线的两行行（`.row.wl-line` 等，只有成员页、执行链页两块板有，所以包在 `:where([data-page="member"], [data-page="chain"])` 里，别的页的左栏不变）。画板的 `.rail-archived` 两条 kit.css 已有同值，不收、页面也不要再抄。只有一页有的规则（如 Decide、Done 的 `.pbody > .tp-view.is-pan`）留在那页的 CSS 里。还有文字容器的长串换行（polish.md R5）：`.prose`、卡标题和卡行、各种 `dd`、`.lv-rt`、折叠行的字用 `overflow-wrap: break-word`，你的气泡和系统行的字是按内容定宽的 flex 项，用 `anywhere`；决定卡事实和计划方案里的文件（`.d-file`）放开最后一段（文件名，任务书是一长串）用 `anywhere`，kit 的全局规则不改；按容器加，不全局设。一格事实里的多条（`.fact-items`，polish.md R8）一条一行。要在 `kit.css` 之后引入。 |

**单位（决定 121-176）。** `src/web` 下所有 CSS 的尺寸是 rem，1rem = 16px（默认字号 13 时；旧 px ÷ 16，都是精确的二进制小数，16px 根字号下和旧 px 逐像素一样）。根字号由 `kit.css` 的 `:root:has(.kit)` 给 16px，设置页的字号写 `16 × 字号 / 13` px（`AppShell/prefs.ts` 的 `useRootFontSize`），整页跟着等比例缩。保持 px 的：1–2px 的边框、分隔线、描边、焦点框和旁边 1–2px 的小偏移、圆角（缩小时不出半像素），媒体查询的断点（按窗口宽度）。容器查询的阈值是 rem（按内容的地方，跟字号走）。新写的样式照这个做：量出来的 px ÷ 16 写成 rem。没有用 13px = 1rem：px ÷ 13 写不成精确小数，构建的压缩只留 6 位有效数字，`calc(100% - x)` 又要反向取整，试过会差 1/64px。

只属于一个共用组件的规则放在那个组件的文件夹里（裁定 14），例如气泡里的引用 `.bq*`（原来只有 Main 有）在 `components/Conversation/conversation.css`，Decide 卡的 `.dc-acts/.dc-step/.dc-row2` 在 `components/DecisionCard/decision-card.css`。
