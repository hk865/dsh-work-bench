# src/web/components/StateSquare/：状态方块、点和状态字

状态只用颜色和填充表示，不用符号（kit.css §3；决定 27：没开始的任务一律空心）。三个很小的组件放在一起。

| 文件 | 负责什么 |
| --- | --- |
| `StateSquare.tsx` | `StateSquare`：`.sq` + 大小（12px 不加类，16/14/10/8 是 `.z16` … `.z8`）+ `s-<state>`；`StateKey` 是 kit 里有的 17 种状态。 |
| `StateDot.tsx` | `StateDot`：成员和工作线前面的 6px 点（`.dot s-<state>`）。 |
| `StateWord.tsx` | `StateWord`：悬停卡、详情、队列里的状态字（`.tx-<state>`）；`StateWordKey` 去掉了只给组方块用的几种，加上 `plain`。 |
| `index.ts` | 对外导出。 |

view-model 已经给出整串类名（如 `sq z10 s-running`）的地方，页面直接用那串类名；这几个组件给自己拼状态的地方用。
