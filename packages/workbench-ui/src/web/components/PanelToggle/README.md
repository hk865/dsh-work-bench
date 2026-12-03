# src/web/components/PanelToggle/：右栏按钮

| 文件 | 负责什么 |
| --- | --- |
| `PanelToggle.tsx` | `PanelToggle`：页头的“显示或隐藏右栏”按钮，用 `AppShell` 的 `usePanel()`，所以只能放在 `AppShell` 里面；隐藏右栏同时结束“放大”。窗格区自己的“隐藏右栏”也留着（右栏隐藏后回来的路是这一个），两颗用同一个图标 `panel`（决定 121-178 第 5 包）。 |
| `index.ts` | 对外导出。 |
