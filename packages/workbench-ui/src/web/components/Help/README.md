# src/web/components/Help/：快捷键和教用法

快捷键只登记一处，按 ? 打开快捷键表；页面上教用法的常驻说明改成一行可关的提示（决定 121-178 第 5 包“图标和引导”，审查 WI-9、WI-10）。

| 文件 | 负责什么 |
| --- | --- |
| `keys.ts` | `KEY_ROWS`：全站的快捷键一张表（?、Ctrl/⌘+\ 轮换左栏、Ctrl/⌘+Enter 发送、Esc、竖分隔条的 ← →、横分隔条的 ↑ ↓（这两行的 End 只说正文的边和外框的分隔条，窗格之间的线没有 End，复审 R-3）、查找框的 Enter，需要你决定页列表的 ↑ ↓、Enter、Esc（第 4 包）），每行是键、`aria-keyshortcuts`、做什么、在哪。`keysText(id)` 按这台电脑写（Mac 上 ⌘），`ariaKeysOf(id)`；`keyIs(id, 原生按键事件)` 是自己听键的地方（外框的 Ctrl+\、输入框的 Ctrl+Enter（组字时不算：`isComposing` 或键码 229）、?（输入框、文本框、下拉框、可编辑区里打的 ? 不算）、需要你决定页的列表（↑ ↓ 移动、Enter 打开、卡里 Esc 回来，组字时不算）、地图图例的 Esc（`esc`，组字时不算））问的同一条规则。提示条（`Tip`）和快捷键表都读这张表。 |
| `HelpLayer.tsx` | `HelpLayer`：在路由表旁边挂一次（`routes.tsx`），按 ? 开关快捷键表，用这一页的主题；`openHelp()` 和 `HelpButton`（左栏底栏、图标边条上的 ?，`strip` 时是边条的大小、提示开在右边）打开同一张。表不是模态的，只占自己的框：列出全部快捷键，和点“知道了”收起的说明（每条“再显示”）；Esc、? 或“关上”关掉，焦点回到打开前的地方。表开着时 Esc 在 window 的捕获阶段先到这里，只关表（焦点在不在表里都行），页面自己的 Esc（设置页回到来的那页）等下一下。 |
| `hints.ts` | `HINTS`：教用法的说明一张表（id → 在哪、字）：计划、执行链、成员的轨迹，成员的工作记录，目标顺序。`HintId`。 |
| `Hint.tsx` | `Hint`：一行说明加“知道了”；点了这个浏览器就不再显示（`AppShell/prefs.ts` 的 `useHintsSeen`，`workbench.hintsSeen`），从 ? 表里找回。点了以后焦点不掉到页面开头：交给它在中栏或右栏里后面的第一个控件（Tab 本来会到的那个，没画出来的跳过），后面没有就交给那一块开着的视图页签（轨迹、工作记录）。`className` 是所在位置原来的样子（`pnote`，目标页标签行的 `gx-hint`）。 |
| `help.css` | 快捷键表的框和两段、说明行（字可缩、“知道了”不折行）。 |
| `index.ts` | 对外导出页面用的：`HelpButton`、`HelpLayer`、`Hint`、`keysText`、`keyIs`（需要你决定页的列表）。`Tip`、`Button`、外框和输入框直接从 `keys.ts` 引（从这里引会和 `HelpLayer` → `Button` → `Tip` 成环）。 |

不做挡住页面的引导浮层（polish.md）。主对话空的时候的说明和示例在 `pages/Main/MainThread.tsx`。
