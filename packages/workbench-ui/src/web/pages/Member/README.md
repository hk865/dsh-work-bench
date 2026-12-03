# src/web/pages/Member/：成员页

一条工作线的整页（`/workbench/member?goal=&lineProject=&lineSession=`；Member 规格，lead 裁定 1–23）。中间是共用的线视图（裁定 13：自己的线和别的线是同一个 `LineView`），加上这一页才有的页签、卡和按钮；右栏是这条线的工作记录和工作区改动。地址里的线就是这一页的线（裁定 4，replace）：点左栏别的线就换地址；地址没给线、或者那条线已不在，显示第一条开着的线（旧页的读取器 `readMember` 就这样选）；地址里是已归档的线，就去读已归档的列表（和左栏共用一份缓存）。

| 文件 | 负责什么 |
| --- | --- |
| `MemberPage.tsx` | 读地址，导航读（`useNav`），定这一页的线，外框（`AppShell`，和别的有左栏的页一样可拖、可收起，决定 121-176）、左栏（行名执行者前缀 + 模块、线卡多一行“建它的”、点行换地址）、中间、右栏；每条线自己的界面状态（右栏选中的行、在中间查看的旧记录、轨迹选中的行），换线就回到起点。 |
| `MemberCentre.tsx` | 中间：用 `useLineRead`、`useLineActions` 和 `LineView` 组装（和 `LineViewContainer` 做的一样，只是这一页自己的写和线视图的控制共用一个脚注和“写入中”），往线视图的槽里放：状态后面的“职责”“负责范围”两项事实（旧页头的字，`leadFacts`），页头的对话 / 轨迹和显示档位，接续说明，等回复的状态卡和任务卡（领取时用的计划），认定结果 / 重新启用 / 归档 / 换手，它们的回执和说明行，轨迹或在中间查看的旧记录。 |
| `MemberPanel.tsx` | 右栏（`aside.panel` 工作记录与改动）：工作记录页签（一行可关的说明 `member-record`、启动核对一节、按任务分组的记录、组头悬停卡和链到主对话、选中一行看详情：咨询的侧线程，或记录的路径/归属、负责的 Agent、连过的主机，加“看改动”“在中间查看”）；改动页签（未提交的文件、合计、说明）。右栏收起时什么都不读。 |
| `MemberDock.tsx` | 底部的卡：核对未知结果（必填理由）、归档这条工作线？（每项“放下”、等回复的“取消等待”、说明）、归档部分完成的恢复卡（Esc 不关，只能“不归档了”）、换手。 |
| `PastRecord.tsx` | 接续说明块；在中间查看的旧记录（右栏一组的行，顶上“回到这条工作线”，不另读）。消息按发件人画（`MessageVoice`）：你的是气泡和投递轨迹（头写“直接干预”），智能体的是 `AgentProse`，平台的是一条系统行（悬停原文），这两种后面也接投递轨迹（头写“投递”，已排队 → 已送达 → 已生效 / 被拒绝）。 |
| `TracePane.tsx` | 轨迹：一行可关的说明（`Hint` 的 `member-trace`）、原始记录表，点编号在下方看原文。 |
| `queries.ts` | 这一页自己的读：`useCreators`（`role-lines/read`，建它的）、`useStartup`（`host/reconcile-report`，启动核对）、`useMemberExtras`（当前 Run 的 `executions/read` 和 `executions/brief` 接续说明，`sessions/facts` 在等谁，认定结果的 `queries/read` 未知原因）、开着时才读的 `useTrace`（`sessions/history`）、`useChanges`（`files/list` + `files/uncommitted`）、`useRunHosts`（`network/read`）。线本身的读是线视图的（同样的键，同一份缓存）。不读 `graph/hover`（裁定 7）。 |
| `actions.ts` | `useMemberWrites`，这一页自己的写：认定结果（控制自己的路由）、重新启用（先读 Session 再写）、归档（先读 Session 和等待，开卡；确认写 `sessions/archive-line`；部分完成时恢复卡的“再试一次” `archive-continue`、“不归档了” `archive-release`）、换手（`secretaries/handoff`）。一次只写一个，失败的字照 boot 原句。 |
| `lifecycle.ts` | 纯规则：归档时放下哪些负责（`archiveResponsibilities`）、归档卡的选项和说明（`archivePromptOf`）、已归档的线能不能重新启用的说明（`reactivationExplanation`）。 |
| `records.ts` | 右栏的行：组里补上接续说明（`groupsOf`）、每行的名字/副字/时间（`panelRowsOf`；消息行的名字是第一行、悬停原文，副字是“直接干预”或“来自 X 的消息”）、方块的类名（`sqAt`）。 |
| `member.css` | 旧画板 `<style>` 里这一页独有的规则，前缀 `:where([data-page="member"])`；左栏工作线的两行行和执行链页同值，在 `styles/shared.css`，这里只留窄屏收紧的一条。 |

不搬的（裁定 5、7、9）：示例数据、“填入示例”、“据此直接干预”的示例句、`graph/hover`、记录详情里写“还没接通”的语义和关系、归档卡的“交给… / 转给…”、“已请求暂停，等安全点”点了不做事的按钮动作（只留悬停卡，线视图的）。
