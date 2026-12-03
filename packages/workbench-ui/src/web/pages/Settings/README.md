# src/web/pages/Settings/：设置页

`/workbench/settings?from=&goal=[&lineProject=&lineSession=][#g-ws|#g-auto|#g-lim|#g-know]`。一整页盖住左栏（121-109），五组：工作区与权限、自动化与规则、运行上限、架构图和注记、显示（字号，决定 121-176；正文宽度，决定 121-178）。取代旧画板 `Settings.dc.html`（并存期旧页照旧能开，裁定 21）。样子、文字、类名照旧画板（`Settings.dc.html:104-530`），没有示例数据（裁定 5）。

| 文件 | 负责什么 |
| --- | --- |
| `SettingsPage.tsx` | 读地址（`goal` 定项目；`from` 定“返回工作台”和 Esc 回哪页，旧板名也认，裁定 3，`hrefs.ts` 的 `settingsBackHrefOf`），画页头（共用 `PageBar` 的 `st` 样子和 `ThemeToggle`）、左边五行分组导航（点了改 `#`，正文滚动时跟着亮）、正文。正文顶上是共用的 `ConnectionNote`（断流、页面太多、重读失败，裁定 10）；读完之前写“正在读设置…”，首读失败写失败的字加“重试”。首读完以后按地址的锚点（主对话“调高上限”带 `#g-lim`）滚到那一组、点亮导航，只做一次。整页 Esc 回去；输入框里的 Esc 只让输入框失焦（备注 9）。 |
| `queries.ts` | `useSettingsData(goal)`：目标所在的工作区（左栏的 `scopeOfGoal`）、`settings/snapshot`、规则（`autonomy-rules`，规则里有目标时每个工作区一次 `goals/list`，每条生效规则的 `messages/read` 和 `decisions/card`）、工作线上限（`projects/role-limits` 和 `role-lines/allocation`）、git 判断（每个工作区一次 `knowledge/status`）。按接口分查询、互不依赖的并行（裁定 7）；规则、上限、git 判断各自失败、各自“重试”；名字、答卡来源、“现在”列读失败只少那一点。git 判断是一个组合读：`unsupported` 是“不在 git 仓库里”的回答不是失败，拆成单独的读会每 2 秒重读。所有读都回答过一次才画整页，和旧页一次读完一样不画半页。 |
| `actions.ts` | 写：`useSettingWrite(路由)` 是设置路由的写状态机（每行或整块一份：在途、已保存、尚未生效、失败；“已保存 HH:MM · …”由 `savedNow` 写）。成功时 api 的 `useSettingsWrite` 把回答里的快照直接放进缓存，不另读；Host 回“已保存、还没确认”（view-model 的 `isSettingsNotEffective`，裁定 8）时重读快照、记下这次的输入给“重试”；别的失败用 `settingsWriteTextOf` 的中文，认不得的写“没有保存成功，可以重试”并记日志。`useProjectWrite` 是三个项目写（改有效期、撤销规则、工作线上限）：提交后重读这一块；撞版本或已不在时先重读再说（`projectWriteTextOf`）。 |
| `parts.tsx` | 页内小件：一组（`.sx`）、块头、说明列表、输入框（`.in`、`.is-bad`，Esc 只失焦）、折叠钮、已保存行、“已保存，尚未生效 · 重试”、按钮旁的“· 默认”。 |
| `WorkspaceSection.tsx` | 工作区与权限：每个工作区“允许改文件 / 允许跑命令”（固定工作区灰掉、`title` 写原因；关改文件连跑命令一起关），检查行（名字是检查 id，命令用 `Code` 画在下面，polish.md R6）的行内“撤回”确认，“已撤回 n 条”折叠（撤回尚未生效时强制打开，重试在里面）。 |
| `AutomationSection.tsx` | 自动化与规则：两个结构开关（另一项带当前值）、启动时自动续做三档加自动返工上限（0 到上限，本地先拦），再接 `RulesBlock`。 |
| `RulesBlock.tsx` | 规则：改有效期（不过期 / 到某天的当天 23:59）、撤销的行内确认、“已撤销 n 条”折叠。一个编辑槽全页共用（检查撤回、改有效期、撤销），开一个关别的；写在途时整块的确认和取消都灰；失败把槽和发出时的日期还给发起的那一行，成功只关发起行。写成功后焦点到本行“改有效期”或“已撤销”折叠（`useFocusAfter`，工作线上限也用它把焦点还给“改”）。 |
| `LimitsSection.tsx` | 运行上限：工作线上限（查看 / 编辑，只发改过的格，“填回默认值”，“没有改动”），每次执行的 token 上限（“= n 亿”提示），命令的内存和进程数（本机能力行、只拦非整数、“填回默认值”），命令审查线（空 = 回默认）。四块的“保存”在没改动时都灰（审查线是新加的，规格疑问 4）。 |
| `KnowledgeSection.tsx` | 架构图和注记：每个工作区“只留在本机”勾选；不在 git 仓库里的不画勾选，读不到判断的写一句并给块底“重试”；写的那一格在途灰。 |
| `DisplaySection.tsx` | 显示：字号 13（默认）/ 12 / 11 / 10，四个单选（`ModeSwitch`，13 带“· 默认”）；正文宽度（决定 121-178 第 5 包）：“设为 46rem，一行最多约 48 个字”（写的是设的值，中栏窄时画得更窄；没拖过时带“· 默认”）和“恢复默认”（已是默认时变淡、点了不动），宽度本身在中栏页拖正文的边调。都是这个浏览器自己的偏好（`AppShell/prefs.ts` 的 `useFontSize`、`useSize('read')`），不发 Host、没有“保存”，改了马上生效；不等首读，读失败时也能改。 |
| `settings.css` | 旧画板 `<style>`（`Settings.dc.html:15-101`）原样搬来，选择器前缀包成 `:where([data-page="settings"])`（裁定 14；直接加前缀会抬高优先级，输入框的焦点框被压掉）。 |

字号测试在 `tests/web/pages/settings-display.test.tsx`。测试在 `tests/web/pages/settings.test.tsx`（场景假 Host，`tests/web/scenes/Settings.scene.mjs`），真 Host + 真浏览器冒烟在 `tests/e2e/settings.e2e.test.ts`。
