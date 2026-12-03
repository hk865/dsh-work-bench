# AuxPanel/：窗格区的内容和状态（原右栏）

右栏（`AppShell` 的 `<aside class="panel">`）是窗格区（决定 121-176）：0–3 个窗格，每个窗格有自己的页签条（任务图、架构图、文件、命令、Diff、文件页、节点页）和当前页签，收起的窗格在右边条上。窗格的网格、分隔、右边条和布局按钮在 `Panes/`；这里是每个窗格里的东西和整个窗格区的状态。规格：共用组件 §11。DOM、类名、文字照 `Main.dc.html:1376-2029`；文件页以 Plan = Done 那份为准，命令行合并 Main 的运行提示和 Goals 的忙态、失败字。一个窗格时和原来的右栏一样，只多一个布局按钮。

| 文件 | 做什么 |
| --- | --- |
| `AuxPanel.tsx` | 展示层外壳（一个窗格的内容）：页签条 + 当前页签的内容 + 节点详情。 |
| `AuxTabStrip.tsx` | 一个窗格的页签条：页签是图标加名字（`tabIconOf`，和收起时右边条上的图标同一个；节点页和决定卡的“详情”页签都是 `node`），窗格窄于 28rem（比一个 480 的窗格窄：1240 以下窗口的 420，两三个并排）时没打开的页签只留图标，平常五个页签放得下（名字给读屏和提示条，决定 121-178 第 5 包；页签按钮的 `aria-label` 就是名字，提示条的字和它一样时不再挂成说明，读屏不念两遍）；任务图、架构图不能关；工具页签、文件页、节点页带 ×；+ 菜单（S0 的 `Menu`，Esc 关）在这个窗格里开工具页签（已在别的窗格的挪过来），几个窗格时还有“把「X」移到窗格 n”（这时 + 叫“新建或移动页签”）；几个窗格时页签能拖到别的窗格（拖的数据用自己的类型，松在输入框上不会写进草稿），每个窗格有“关闭窗格 n”。区域右上角那个窗格还有布局按钮、放大/还原、隐藏右栏；放大时“草稿里 n 条引用”。页签不压缩名字；放不下的（滚出去、在边上被切的，或一部分压在当前页签下面的：当前页签贴在边上盖住邻居；滚动、变宽变窄、页签变了都重量）列在“…n”（`还有 n 个页签`），点一个就打开它，这些页签带 `data-hidden`（决定 121-178），条上不画（`visibility: hidden`，占的地方不变，量的结果不跳），Tab 也走不到。当前页签不进“…n”、一直画着：比条宽时自己收窄到条宽，名字省略，× 留着（复审 R-1）。 |
| `FilesTab.tsx` | 文件：目录树（每个目录先显示 100 个，“再显示 100 个”），改动的文件带 git 的增删数。 |
| `FilePage.tsx` | 文件页：查看/编辑、点行号选行（Shift 选一段）、引用到草稿、保存、磁盘改过时的冲突条（重新载入、比较、仍然保存、先不保存）。选中和编辑开关是组件自己的状态；编辑框的 id 每页一个（`useId`），两个窗格同时编辑时说明各指各的框。 |
| `CommandsTab.tsx` | 命令页外壳 `CommandsTab` 和一行 `CommandRow`（命令一行省略，悬停看全文）。 |
| `DiffTab.tsx` | Diff：改动的文件、头一行、逐行区或原因。 |
| `views.ts` | 节点页那一类页签（`AuxNodePage`：键、名，`tip` 给不是节点的页，如决定卡的“详情”）；纯规则（`auxTabsOf`、`newTabItemsOf`、`cmdNumberOf`、`isCommandTab`、`fileRowsOf`、`diffRowsOf`、`commandRowViewOf`、`commandNoteOf`）：页签名（同名文件用最短的不同上级目录区分）、+ 菜单、文件树的行、Diff 的行、命令行的显示、命令页的说明行。 |
| `useAuxState.ts` | 窗格区的状态，由页面持有：开着哪些页签、每个页签在哪个窗格（打开或挪过的记下，其余按 `homeSlotOf` 默认）、每个窗格的当前页签、新页签放进的窗格（最后点过的）、展开的目录、Diff 选中的文件、比较、文件草稿和保存状态、Diff 只看哪些文件（`diffOnly`：Main 的节点审核卡只看这一步的文件，过滤在同一次 `files/uncommitted` 的结果上，`null` 撤掉）、每个命令页启动的命令句柄和最后读到的状态（收起的命令窗格数在跑的）。布局和收起了哪些是本浏览器的偏好（`AppShell` 的 `usePaneLayout`、`usePaneFolds`，每页一样）；页签在哪个窗格是本页的。打开文件、Diff、目录、节点页放进当前窗格；`keepPage(页, 在不在, 切不切到前面)` 是页面跟着自己的东西加减的页签（决定卡的“详情”，决定 121-178 第 4 包）：去掉时它的窗格回到第一个页签，再加回来不抢前面，要切到前面才切；`pick` 和打开已开的页签显示在它所在的窗格；它的窗格收着就放出来。`current` 是当前窗格的页签；`panes.recent`（按最近用过排的窗格，当前窗格 `panes.focus` 在最前；点进、聚焦、打开、放出来都算用过，关窗格时跟着改号）交给外框（`AppShell` 的 `panes={{ recent }}`），窗口放不下所选布局时外框少画最久没用过的那格，不少画当前窗格（屏上有哪些窗格读 `usePaneArea`，Plan 按它决定读不读架构树）。节点详情里的文件链接用它的 `openFile`、`revealDir`、`openDiff`。 |
| `queries.ts` | 读（`useWorkspaceChanges`、`changesNoteOf`、`checkedNoteOf`、`useFilePageRead`、`useDiffView`、`useInstalledChecks`、`useCommandRun`）：`files/list` + `files/uncommitted`（前 100 个）、`files/read`（文件页和 Diff 两侧）、`verification/installed-checks`、`commands/read`。一个接口一个 `useCoreQuery`；新旧由变化流的失效表管。`useWorkspaceChanges(scope, { peek: true })` 只取已经读到的（右边条上 Diff 的数，不另读）。 |
| `actions.ts` | 写（`useSaveFile`、`useCommandWrites`）：`files/save`（`source_stale` 留码画冲突条，并先重读项目）、`commands/start`、`commands/stop`。失败的字取 `api/error-text.ts`。 |
| `AuxPanelContainer.tsx` | 连上数据的容器：屏上的窗格（外框按窗口给的，`usePaneArea`；在外框外不限宽）按布局排进 `Panes/` 的网格，每个窗格只读它当前页签要的；收起的和放不下的窗格放右边条，图标和名字是它画着的那个页签的（大窗格开着同一张图、窗格里让开时是让开后的那个），角标是待看数（Diff：改动的文件数，用已读到的；命令：在跑的命令数，用最后读到的状态），悬停分两种：收起的写“已收起，点一下恢复”，放不下没画的写“窗口放不下，点一下换进来”；拖窗格之间的分隔收起一格时，放不下没画的格子一起收（lead 12-02 裁定）；拖页签、移到、关窗格、拖分隔都改 `useAuxState` 和偏好。收起、放出来、关窗格以后，做这件事的控件跟着没了（焦点掉到 body，或停在没东西可调的中栏分隔上）时，焦点交给新状态里对应的：收起的窗格在右边条上的图标、放出来的窗格的当前页签、关窗格后剩下第一个窗格的当前页签（lead 12-02 裁定）。`content(页签, { share })` 由页面给：任务图、架构图页签的地图和下面的节点详情，或节点页的详情，或决定卡“详情”页签的页（`CardDetailPane`）；`share` 是这个窗格占区域宽度的比例。`yieldTo` 是大窗格里正开着的那张图（`task` 或 `arch`）：窗格区的当前页签正是它时先显示下一个页签，人在页签条上点回它才照常显示（决定 121-178 第 3 包，大窗格开着时窗格区默认不重复同一张图）。 |
| `index.ts` | 对外导出。 |

## 怎么用

```tsx
const aux = useAuxState();            // Goals 传 'arch'
const panel = usePanel();
<AppShell panes={{ recent: aux.panes.recent }} … panel={<AuxPanelContainer aux={aux} scope={scope} panel={panel} quotes={quotes}
  content={(key) => (key === 'task' ? { map: <任务图 />, detail: <NodeDetail … /> } : …)} />} />
```

`quotes` 是页面输入框里的引用：总数（放大时显示）、某个文件的条数（文件页的提示）和加一条；没有输入框可引用的页（Decide）传 `null`，文件页就不画“引用到草稿”（lead 12-01）。两张地图可以同时在两个窗格里开着，`content` 对每个页签各给一份。

## 不在这里

- 任务图、架构图页签里的地图和语义联系列表由页面组好传进来（地图的小件在 `MapToolbar/`、`MapSearch/`、`MapThumb/`、`MapLegend/`、`Crumbs/`、`ScopeSwitch/`）。
- 窗格的网格、分隔、右边条、布局按钮在 `Panes/`；布局的纯规则和偏好在 `AppShell/`（`panes.ts`、`prefs.ts`）。
- 右栏的轨道（Main 的“轨道”视图）在数据模式下是“还没接通”，按裁定 9 不画。
- Done 文件树的“新增”标记只在示例数据里有，不搬。
