# src/web/components/ThemeToggle/：主题按钮

| 文件 | 负责什么 |
| --- | --- |
| `ThemeToggle.tsx` | `ThemeToggle`：左栏底栏的主题按钮，任务图、架构图不在对话旁边（放大或整页，没有左栏）时还在它们的页条上（`PageBar` 画，决定 121-178 第 5 包：不画第二个）；名字和提示条说点了会怎样（切换到浅色 / 切换到深色）。主题存在本机（`AppShell/prefs.ts`，裁定 15），换页不变。 |
| `index.ts` | 对外导出。 |
