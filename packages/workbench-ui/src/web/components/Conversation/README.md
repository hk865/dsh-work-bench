# src/web/components/Conversation/：对话小件

主对话、计划、需要你决定、交付、成员、执行链、目标页的对话里那些小块（共用组件规格 §9），和对话的滚动规则（裁定 16）。只画给它的数据，不读 Host。

| 文件 | 负责什么 |
| --- | --- |
| `SysLine.tsx` | `SysLine`：安静的系统行（kit.css `.sys-line`）。前面可以是图标（打勾、重新入队、暂停…）或标记行的方块；字是字符串时包一层 `<span>`，是元素（标记行的“需要你决定”链接）时原样画；`after` 放读失败的“重试”；给了 `time` 才有右端的 `.t`；`lv-note` 是线视图的横幅；`onClick` 让整行可点（“还有更早的对话，点这里展开”）。 |
| `UserBubble.tsx` | `UserBubble`：你的话（`.msg-user > .bubble`），引用画在字前面，时间悬停才显；M1 的“交给 秘书 n”：给了 `onGo` 是按钮（打开那条秘书线），没给是一行字。 |
| `QuoteRef.tsx` | `QuoteRef`：气泡里的一条文件引用（`span.bq`）：路径、行（`quoteLinesText`：整个文件 / 第 n 行 / 第 a–b 行）、草稿快照；带原文的引用点了在下面展开原文（展开是它自己的状态），没原文的是一行字。 |
| `AgentProse.tsx` | `AgentProse`：智能体的回答（`.msg-agent`），可带是谁说的。先过 `view-model/text.ts` 的 `structuredOf`：正文画 `Text/` 的 `Markdown`，计划回答、检查报告和别的 JSON 画 `StructuredOutput`（polish.md R1、R2）。可带时间（`time`，跟在“是谁说的”后面，悬停才显）。主对话、计划、交付、目标页的回答，线视图的回复和智能体发给这条线的消息，成员页的回复、问一问答复和旧记录里智能体的消息，需要你决定页问秘书的回答都用它。 |
| `Separators.tsx` | `AttemptSep`（两次尝试之间的分隔线）、`DayLine`（线视图里的日期行）。 |
| `FoldRow.tsx` | `FoldRow`：卡、请知悉、读不到的来源折成的一行（Main 的 `isFold`）：行首是它的图标（卡是 `decide`，请知悉是 `notice`，和左栏、边条同一个）；等你决定的那一行（`opens` 是 card）多一个“要你决定”，图标和这几个字用暖色（`.is-waits`、`.fold-mark`，决定 121-178 第 5 包，WI-4），请知悉、已答、已关闭照旧安静；字（请知悉的平台句子用 `TextParts`，缩短的 id、路径、时间悬停看全值）和“展开 / 收起 / 打开”；事实的命令用 `Code`；展开出小卡（详情和这一行的动作，写的时候动作都不能点，失败的字跟在后面）。卡已经不在卡位里时“打开”灰着、写原因、点了不动。开合由页面管（打开卡、按需读答复都在页面里）。 |
| `useStickToBottom.ts` | `useStickToBottom(content, start)`：裁定 16 的滚动。开页滚到底；人在底部（差 24px 以内）时新消息跟着滚；往上翻了就不动；`start` 变了（换目标、换线）当作新开一页，再滚到底。返回的 ref 放在滚动的那一栏上。 |
| `conversation.css` | 气泡引用的 `.bq*`（原来只在 Main 的板内样式，S0 收在 `styles/shared.css`，这次挪进组件，几页一样），和折叠行的两条（Main:134-135）。 |
| `index.ts` | 对外导出，并引入 `conversation.css`。 |

线视图的行（运行块、标记、干预回执）在线视图组件里，用这里的 `SysLine`、`UserBubble`、`AttemptSep`、`DayLine`。
