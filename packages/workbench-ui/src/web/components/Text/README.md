# src/web/components/Text/：文字件

智能体写的正文、命令和 JSON 怎么画（`docs/refactor/design/frontend-2026-11/polish.md` 的“文字件”，决定 121-178）。解析在 view-model（`view-model/text.ts` 的 `structuredOf` 等），这里只画。样式守冻结设计稿：粗体 500 加 `--text-strong`；代码和 id 不画成带底色的小块，行内代码只换等宽字，代码块是一圈细线（页面底和卡片的 `--surface` 底上都看得见）；不加新字号。

| 文件 | 负责什么 |
| --- | --- |
| `Markdown.tsx` | `Markdown`：`marked.lexer`（gfm，`breaks: true`，一个换行就断行）的 token 转成 React 元素，不用 innerHTML。段落、有序无序列表（含任务框的 `[ ]`/`[x]`）、行内代码、代码块（`Code` 的 `block`）、粗体、斜体、删除线、引用、表格（小一档字、细线、外面一层横向滚动）、分隔线；标题画成同字号加粗的一行（`.md-h`）。安全照旧 `src/ui/markdown.ts`：原始 HTML 当文字；链接只放行 `http://`、`https://`（带控制字符的一律不放），别的只留字；图片只显示替代文字（`.md-image`），不加载。字里的命名实体（`&amp;`、`&lt;`、`&gt;`、`&quot;`、`&apos;`、`&nbsp;`）按字显示（`wordsOf`；数字形式 marked 自己解）；代码块顶条只写语言的第一个词。`className` 定字号：默认 kit 的 `prose`（回答），步骤细节里传空（用 `.step-detail.is-prose` 的字号），方案说明传 `opt-how`。`MARKDOWN_OPTIONS` 给 `InlineText` 共用。 |
| `InlineText.tsx` | `InlineText`：短位置（卡标题、行标题、左栏子行）。同一个词法，只留粗体和行内代码，别的块级记号去掉、只留字，列表各项用“ · ”连，块之间一个空格；外层 `.ellipsis` 一行省略；`wrap` 为真时不省略、照常换行（节点详情的标题写全，决定 121-178 第 3 包）。命名实体同样按字显示（`wordsOf`）；词法按文字记住，同一个名字重画不再分析。 |
| `Code.tsx` | `Code`：命令、检查、路径（默认）一律换行，超过 3 行只画前 3 行，带“展开（共 n 行）”/“收起”和“复制”；一行很长、折行后超过 3 行的也只露 3 行，带“展开”（框量出来比 3 行高时才有，`ResizeObserver` 跟着宽度重量）；`block` 是模型写的围栏代码块，默认横向滚动，顶上一条写语言（有才写）、“复制”和“换行”（`aria-pressed`）。“复制”写剪贴板，成功后写“已复制”，失焦恢复。 |
| `StructuredOutput.tsx` | `StructuredOutput`：JSON 输出（旧时间线 `renderAssistantContent` 的做法）。schemaVersion 2 的 `plan`/`needs_decision`：一行小字“计划候选 · 模型输出”/“待决问题 · 模型输出”、摘要按 Markdown、“候选任务”或“需要你确认”的编号列表（每项按 Markdown 画，问题里常有行内代码）、plan 带 `setup.checks` 时一行“采用后会装上 n 条检查”、折起的“完整结构化输出”。`registered-check-report`：检查、命令（页面给 `command` 时，用 `Code`）、结果（“通过，退出码 0，3 秒”）、输出尾部（最后 5 行，`Code` 的 `block`），折起的“报告原文”。平台见证检查的报告（`witness_report`）：`reportText` 按 Markdown 画，折起的“报告原文”。别的 JSON：一个折起的“结构化输出（n 字）”。折起的原文是缩进 2 的等宽块，框里滚动。 |
| `Fold.tsx` | `Fold`：一段长的先露 `lines` 行（行高 1.125rem），带“展开 / 收起”（`aria-expanded`；决定 121-178 第 3 包节点详情的目标原文、语义 2 行，第 4 包决定卡详情的每一格 4 行，W9）。量的是框和里面内容的高（`SplitHandle/useBoxSize`，`ResizeObserver`），真被截了才有按钮，侧栏或窗格拖窄、字号变了都重量；截掉的部分 `overflow: clip`（规则 2），不滚；焦点进到折着的部分（Tab 到里面的链接、按钮）就展开，键盘不会停在看不见的地方。 |
| `TextParts.tsx` | `TextParts`：平台拼好的句子（`view-model/text.ts` 的 `textPartsOf`）：缩短的 id、路径、时间各包一层 `span`，`title` 是全值；其余是字。主对话请知悉的折叠行、需要你决定的请知悉行和卡标题用它。 |
| `text.css` | 上面几件的样式（`.md*`、`.code-*`、`.so*`、`.fold*`）。`.so-kv` 的字号、行高跟着所在的格子（交付页详情的一格、回答的正文）。 |
| `index.ts` | 对外导出，并引入 `text.css`。 |

用在哪：`Conversation/AgentProse`（主对话、计划、交付、目标页的回答，成员页和线视图的回复、问一问答复）先过 `structuredOf`，正文画 `Markdown`，JSON 画 `StructuredOutput`；交付页的检查报告直接用 `StructuredOutput`；Run 步骤和执行链里思考、消息步骤的细节用 `Markdown`；主对话方案卡和计划页的方案说明用 `Markdown`；左栏目标名用 `InlineText`（任务图大纲的根行、节点详情的标题也用）；决定卡、计划页的“会装上的检查”，主对话检查通知的折叠，设置页的检查行，交付页的每条检查用 `Code`；决定卡和计划页一格事实里的多条（审阅意见、检查缺口、降标）每条按 `Markdown` 画。

测试：`tests/web/components/Text.test.tsx`（旧 `session-rendering` 的四条安全用例搬来：结构、注入的 HTML、链接协议、远程图片；`InlineText`、`Code` 的收起和复制、换行；`StructuredOutput` 三种；命名实体和代码块顶条的语言；`InlineText` 同一段字只分析一次）。
