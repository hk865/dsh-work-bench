# src/web/components/DensityMenu/：显示档位

| 文件 | 负责什么 |
| --- | --- |
| `DensityMenu.tsx` | `DensityMenu`：简洁 / 标准 / 详细 / 完全展开（用 `Menu`）。选一项就关，Esc 也关。给了 `hints`（Chain）每项多一句说明，没选的项也留着勾的位置。共用组件规格 §3。按钮写当前档，前面是眼睛图标 `eye`（只显示取值的菜单图文并排，悬停说“显示档位：…”，决定 121-178 第 5 包）。`densityMoreGroup(value, onChange)` 是同样四档写成页头“…”菜单的行（决定 121-178 规则 4）。 |
| `density-menu.css` | 说明和留位的勾（Chain 的板内规则）。 |
| `index.ts` | 对外导出。 |
