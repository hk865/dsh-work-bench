# src/web/components/Tabs/：文字页签

对话 / 轨迹这类安静的文字页签（kit.css §4 `.tabs/.tab`；共用组件规格 §15）。辅助区那排能关、能滚的页签是 AuxPanel 自己的。

| 文件 | 负责什么 |
| --- | --- |
| `Tabs.tsx` | `Tabs`：`role="tablist"` 加 `aria-label`；显示中的那个 `.is-on`、`aria-selected`。 |
| `index.ts` | 对外导出。 |
