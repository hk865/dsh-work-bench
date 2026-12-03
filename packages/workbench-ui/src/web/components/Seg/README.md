# src/web/components/Seg/：安静开关

树 / 大纲 / 轨道、分组、时间范围这类一排文字开关（kit.css §4 `.seg/.seg-btn`；共用组件规格 §15）。

| 文件 | 负责什么 |
| --- | --- |
| `Seg.tsx` | `Seg`：`role="group"` 加 `aria-label`；选中的那个 `.is-on`、`aria-pressed`；`options` 每项可带 `title`；可选 `className` 加在 `.seg` 上（架构图的 `ov-view`）。 |
| `index.ts` | 对外导出。 |

只在示例里灰着的选项（“还没接通”的轨道）不画（裁定 9），所以没有 `off`。
