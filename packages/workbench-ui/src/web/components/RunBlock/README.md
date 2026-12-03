# src/web/components/RunBlock/：Run 步骤块

一次 Run 的步骤：线视图记录里的 Run 块，和主对话每轮的 Run 块共用的步骤行（共用组件规格 §6；以 `Main.dc.html:8681` = `Plan.dc.html:4465` 那份 `lvSteps` 为准：读取的路径可点、长命令的“停止”、A8 的“正在跑，已 N 分钟”）。样式在 kit.css（`.run`、`.steps`、`.step*`、`.add/.del`）。

| 文件 | 负责什么 |
| --- | --- |
| `RunBlock.tsx` | 线视图的 Run 块（`div.lv-it`）：头按钮（箭头、头 · 结果词、时间），展开后是步骤、“再看 50 步”、“看原始记录”和计数说明。只有一句话的回答（还没开始、没进入执行、读不到、读失败）整块就是这句话，没有箭头、点了不展开。 |
| `RunSteps.tsx` | 步骤行（`div.step`）：图标、动词、对象（只有“读取”的路径是按钮，点了在辅助区打开）、meta 或 `+a −d`、停止和停止失败的字、细节（完全展开才画；思考和消息的细节按 `Text/` 的 `Markdown` 画，命令的照原文）。 |
| `run-steps.ts` | 纯规则：显示档（`densityFlags`：简洁不画思考，完全展开画细节，详细和完全展开默认展开）、每步的行（`stepRowsOf`，`prose` 标出细节是不是智能体写的字）、步骤对象的类（`stepObjClassOf`：路径和命令加 kit 的 `.mono` 等宽字，路径另加 `is-path`；执行链的步骤、成员页右栏改过的文件也用它，决定 121-178）、后读到的页按位置并进来（`accumulateSteps`）、A8 的正在跑的命令（`withRunningCommands`）。 |
| `useRunSteps.ts` | `useRunSteps`：一个 Run 块自己读步骤（每一页的输入是 `runStepsInput`）：先读第一页；活的 Run 在块开着时每 5 秒重读，最早在跑的一步在第一页之后时从它前一个位置读尾部、跟着往后走；“再看 50 步”接着最后一页往后读；已结束的 Run 读一次就不再重读（裁定 7）。活的时候还读本页唯一一份 `executions/running-commands`。 |
| `index.ts` | 对外导出。 |

主对话每轮的 Run 块外形不同（`div` 里一个 `.run` 按钮，头是一个 `span`），由主对话页自己画，里面的步骤用 `RunSteps` 和 `useRunSteps`。
