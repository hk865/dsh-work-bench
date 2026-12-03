# src/web/components/ConfirmCard/：就地确认卡

取消执行、取消目标、重新入队、成员页的归档和换手、架构图提交这类就地确认（kit.css `.decision`、`.dc-*`，`role="alertdialog"`；共用组件规格 §8；121-127）。

| 文件 | 负责什么 |
| --- | --- |
| `ConfirmCard.tsx` | `ConfirmCard`：`.dc-title`、每行 `.dc-line`、中间的 `children`（理由框、勾选、错误行），底下“不取消”（`.first`，打开时拿焦点）和确认按钮（默认 primary，`busy` 时 `.is-off`、点了不动）。卡里按 Esc 等于“不取消”，什么都不发（`escape={false}` 时 Esc 不做事：成员页“归档部分完成”的恢复卡只能点“不归档了”，写入中的卡也不关）。回车是浏览器对焦点按钮的点击。只在打开时画。 |
| `useConfirmFocus.ts` | `useConfirmFocus`：焦点还回去的规则，以 TaskMap 那份为准（裁定 12）。`openerRef` 挂在打开卡的控件上，`opened(event)` 在打开时调；“不取消”和 Esc 把焦点还给打开者，打开者这时不在页面上或正在写入而禁用，就等它重新画出来、能用时再还。确认、或者卡因为别的原因消失，不动焦点。不做焦点陷阱。 |
| `index.ts` | 对外导出。 |

```tsx
const focus = useConfirmFocus();
<Button ref={focus.openerRef} onClick={(e) => { focus.opened(e); setOpen(true); }}>停止</Button>
{open ? <ConfirmCard label="确认取消这次执行" title="取消这次执行？" keep={{ label: '不取消' }} go={{ label: '取消执行' }}
  focus={focus} onKeep={() => setOpen(false)} onGo={stop} /> : null}
```
