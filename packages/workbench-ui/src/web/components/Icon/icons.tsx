/**
 * The icon table: every inline icon the boards draw, one entry per shape (16-unit viewBox, stroke = currentColor,
 * kit.css `.ico`). The paths are copied from the boards as they are (the left strip's seven and the panes' eleven, which the
 * boards do not have, are drawn the same way); the names follow what the icon means where the boards use it. A shape the boards
 * draw under a second name (Chain's step icons `branch`, `chat`, `more`, `plan`,
 * `send`) is listed once, as `ask`, `talk`, `chevDown`, `checklist` and `intervene`.
 */
import type { ReactElement } from 'react';

export const ICONS = {
  chevRight: <path d="m6 4 4 4-4 4"></path>,
  chevDown: <path d="m4 6 4 4 4-4"></path>,
  chevLeft: <path d="m10 4-4 4 4 4"></path>,
  chevUp: <path d="m4 10 4-4 4 4"></path>,
  file: <><path d="M4 1.75h5.25l3 3v9.5H4Z"></path><path d="M9 1.75V5h3.25"></path></>,
  close: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7"></path>,
  checklist: <><path d="M6.75 4.25h6.5M6.75 8h6.5M6.75 11.75h6.5"></path><path d="m2.5 4.25.9.9 1.6-1.65M2.5 8l.9.9L5 7.25M2.75 11.75h1.5"></path></>,
  ask: <><circle cx="4.5" cy="3.75" r="1.5"></circle><circle cx="4.5" cy="12.25" r="1.5"></circle><circle cx="11.5" cy="4.75" r="1.5"></circle><path d="M4.5 5.25v5.5M11.5 6.25c0 3-7 2-7 4.5"></path></>,
  check: <path d="m3.25 8.5 3 3 6.5-7"></path>,
  requeue: <><path d="M12.75 3.25v3h-3"></path><path d="M12.5 6.25A5 5 0 1 0 13 9.25"></path></>,
  play: <path d="M5.25 3.5v9l7-4.5Z"></path>,
  talk: <path d="M2.75 3.25h10.5v7.25H8l-3 2.5v-2.5H2.75Z"></path>,
  pause: <path d="M5.75 3.75v8.5M10.25 3.75v8.5"></path>,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.25"></rect>,
  think: <><path d="M5.6 10.4A4 4 0 1 1 10.4 10.4c-.5.4-.65.9-.65 1.35v.5h-3.5v-.5c0-.45-.15-.95-.65-1.35Z"></path><path d="M6.6 14.25h2.8"></path></>,
  edit: <><path d="M10.75 2.75 13.25 5.25 6 12.5H3.5V10Z"></path><path d="M9.25 4.25l2.5 2.5"></path></>,
  intervene: <><path d="M2.75 3v4.5a2 2 0 0 0 2 2h8.5"></path><path d="m10.25 6.5 3 3-3 3"></path></>,
  history: <><path d="M2.75 8a5.25 5.25 0 1 0 1.6-3.8"></path><path d="M2.5 2.75v2.5H5"></path><path d="M8 5.25V8l2 1.25"></path></>,
  wait: <><path d="M8 2.75a5.25 5.25 0 1 1 0 10.5a5.25 5.25 0 0 1 0-10.5Z"></path><path d="M8 5.25V8l2 1.25"></path></>,
  send: <path d="M8 12.75V3.5M4.25 7.25 8 3.5l3.75 3.75"></path>,
  panel: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M10 2.75v10.5"></path></>,
  cmd: <><path d="M3 4.5 6.25 8 3 11.5"></path><path d="M8.25 11.75h4.75"></path></>,
  theme: <><circle cx="8" cy="8" r="5.25"></circle><path className="fill" d="M8 2.75a5.25 5.25 0 0 1 0 10.5Z"></path></>,
  settings: <><path d="M2.75 4.5h6.25M12 4.5h1.25M2.75 11.5h1.25M7 11.5h6.25"></path><circle cx="10.5" cy="4.5" r="1.5"></circle><circle cx="5.5" cy="11.5" r="1.5"></circle></>,
  search: <><circle cx="7" cy="7" r="4.25"></circle><path d="m10.25 10.25 3.25 3.25"></path></>,
  plus: <path d="M8 3.25v9.5M3.25 8h9.5"></path>,
  maximize: <path d="M9.75 2.75h3.5v3.5M13.25 2.75 9.25 6.75M6.25 13.25h-3.5v-3.5M2.75 13.25l4-4"></path>,
  restore: <path d="M6.75 2.75v4h-4M2.75 2.75l4 4M9.25 13.25v-4h4M13.25 13.25l-4-4"></path>,
  pin: <><path d="M6 2.25h4l-.6 4.25 2.35 2.25H4.25L6.6 6.5Z"></path><path d="M8 8.75v5"></path></>,
  arrowRight: <><path d="M2.75 8h10"></path><path d="m10 5 3 3-3 3"></path></>,
  arrowDown: <><path d="M8 3.25v9.5"></path><path d="m4.25 9 3.75 3.75L11.75 9"></path></>,
  down: <path d="M8 3.25v9.25M4.25 8.75 8 12.5l3.75-3.75"></path>,
  swap: <><path d="M5 12.5V3.5M2.75 5.75 5 3.5l2.25 2.25"></path><path d="M11 3.5v9M8.75 10.25 11 12.5l2.25-2.25"></path></>,
  /* The left strip's icons (layout 121-176), drawn in the same line and weight as the boards' ones above. */
  decide: <><path d="M8 2.25 13.75 8 8 13.75 2.25 8Z"></path><path d="M8 5.75v2.5M8 10.25v.01"></path></>,
  notice: <><path d="M4.25 11V7.25a3.75 3.75 0 0 1 7.5 0V11l1.25 1.25H3Z"></path><path d="M6.75 14h2.5"></path></>,
  goal: <><circle cx="8" cy="8" r="5.25"></circle><circle cx="8" cy="8" r="2"></circle></>,
  lines: <path d="M2.75 4.25h.01M2.75 8h.01M2.75 11.75h.01M6 4.25h7.25M6 8h7.25M6 11.75h7.25"></path>,
  person: <><circle cx="8" cy="5.25" r="2.5"></circle><path d="M3 13.25c.5-2.5 2.5-4 5-4s4.5 1.5 5 4"></path></>,
  rail: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M6 2.75v10.5"></path></>,
  railHide: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M6 2.75v10.5"></path><path d="m10.75 6-2 2 2 2"></path></>,
  /* The panes' tabs on the right strip and the six pane layouts (layout 121-176), drawn the same way. */
  taskMap: <><rect x="2.25" y="2.25" width="4" height="4" rx=".75"></rect><rect x="9.75" y="2.25" width="4" height="4" rx=".75"></rect><rect x="6" y="9.75" width="4" height="4" rx=".75"></rect><path d="M6.25 4.25h3.5M5 6.25l2 3.5M11 6.25l-2 3.5"></path></>,
  archMap: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><rect x="4" y="5.5" width="3.5" height="5" rx=".75"></rect><rect x="9" y="5.5" width="3" height="5" rx=".75"></rect></>,
  folder: <path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z"></path>,
  diff: <path d="M8 2.75v5.5M5.25 5.5h5.5M5.25 12.25h5.5"></path>,
  node: <><rect x="2.75" y="2.75" width="5" height="5" rx="1"></rect><path d="M10 4h3.25M10 6.5h3.25M2.75 10.25h10.5M2.75 12.75h7"></path></>,
  layoutOne: <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect>,
  layoutCols2: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M8 2.75v10.5"></path></>,
  layoutRows2: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M1.75 8h12.5"></path></>,
  layoutL1R2: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M8 2.75v10.5M8 8h6.25"></path></>,
  layoutCols3: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M5.92 2.75v10.5M10.08 2.75v10.5"></path></>,
  layoutT2B1: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"></rect><path d="M1.75 8h12.5M8 2.75V8"></path></>,
  /* Polish 121-178 第 5 包: shapes after Lucide (ISC License, Copyright (c) Lucide Contributors), scaled to the 16 units:
     help (circle-help: the ? table), eye (显示档位: how much the conversation shows), gauge (自治档位). */
  help: <><circle cx="8" cy="8" r="5.25"></circle><path d="M6.47 6.43a1.58 1.58 0 0 1 3.06.53c0 1.05-1.58 1.58-1.58 1.58M8 10.63h.01"></path></>,
  eye: <><path d="M1.75 8s2.25-4.25 6.25-4.25S14.25 8 14.25 8s-2.25 4.25-6.25 4.25S1.75 8 1.75 8Z"></path><circle cx="8" cy="8" r="1.75"></circle></>,
  gauge: <><path d="m8 9.25 2.75-2.75"></path><path d="M2.75 12.25a6 6 0 1 1 10.5 0"></path></>,
} satisfies Record<string, ReactElement>;

export type IconName = keyof typeof ICONS;
