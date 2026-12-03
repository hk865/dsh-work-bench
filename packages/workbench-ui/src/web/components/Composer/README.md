# src/web/components/Composer/：输入框

各页的消息框（共用组件规格 §10；kit.css `.composer*`、§15.5 `.composer-quote`）。主输入框、问秘书的框、计划页“在对话里修改”、目标页的框和线视图的框都是这一个，页面不画的部分不传。

| 文件 | 负责什么 |
| --- | --- |
| `Composer.tsx` | `Composer`：从上到下是线视图的发送方式（`modeRow`，放进 `.lv-mode-row`）、发给谁（`to`）、关于哪张卡（`reference`）、引用到草稿的文件（`quotes`）、隐藏的标签和文本框、底行（`notes` 里每句一个 `.to`，空串也画，线视图要；`alert` 是目标页的发送失败，`.tx-failed` + `role=alert`，画在 notes 之后；最后是圆的发送按钮）。草稿由页面持有（跨“打开线 / 回主对话”要保留），这里只收 `draft`、`onDraft`。发送按钮 `off` 时变淡、`aria-disabled`，点了不发。框里 Ctrl+Enter（Mac 上 ⌘+Enter）和点发送一样（`off` 时也不发），单按 Enter 照旧换行；输入法组字时不算（`Help/keys.ts` 的 `keyIs('send')`：`isComposing` 或键码 229），决定 121-178 重开裁定 16；发送按钮的提示条写“发送 Ctrl+Enter”（`Tip`）。 |
| `ComposerParts.tsx` | `ComposerRef`（卡或任务的方块、一行字、×）、`ComposerTo`（对话图标、一行字、×）、`ComposerQuote`（文件图标、路径、行、草稿快照、×“移除这条引用”、原文片段）。× 的名字由页面给（“不问了，回到决定卡”“移除引用”“不改了，作为普通消息发”“收起输入框”）。 |
| `submit.ts` | `useSubmitRequest`：直接问秘书的框的发送（主对话 W1/W2、目标页 GW3，boot `askSecretary`）：一次 `requests/submit`（接着改方案的请求不带目标），再读一次 `requests/read` 取最新的回答；只认 `queued`，读不到回答不算失败；失败的字照 `api/error-text.ts` 的 `writeTextOf`。 |
| `index.ts` | 对外导出。 |

线视图的输入框不带引用（SPEC-18），有自己的框（`LineView/LineComposer.tsx`），发送键同样用 `keyIs('send')`。
