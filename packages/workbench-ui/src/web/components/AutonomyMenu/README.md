# src/web/components/AutonomyMenu/：自治档菜单

Main 页头里的自治档位菜单（共用组件规格 §4）。

| 文件 | 负责什么 |
| --- | --- |
| `AutonomyMenu.tsx` | 展示组件：按钮写当前档，前面是仪表图标 `gauge`（悬停说“自治档位：…”，决定 121-178 第 5 包），菜单两行一项（档名和它做什么），下面一句“改了只影响以后的动作…”，失败时一行红字。从按钮左边打开。 |
| `useAutonomyMenu.ts` | 连上数据：`useAutonomyMenu(page, goalId, lock)` 给菜单的 props 和 `pick`。已取消的目标不能改档；页面给的 `lock`（还没采用架构等）让两项都灰并说明原因；选当前档只关菜单；写失败菜单不关、显示失败字；换目标时菜单和失败字都收起。写在 `GoalBar/actions.ts` 的 `useGoalAutonomy`。`pick` 成功或选当前档时给 true；`autonomyMoreGroup` 把两档写成页头“…”菜单的行，失败的字同一句（决定 121-178 规则 4）。页面自己画 `AutonomyMenu`（主对话页头），没有另包一层容器。 |
| `autonomy-menu.css` | Main 的板内规则（`.head` 下的 `.menu.at-left`、`.menu-item.two`、`.mi-t`、`.mi-d`）。 |
| `index.ts` | 对外导出。 |
