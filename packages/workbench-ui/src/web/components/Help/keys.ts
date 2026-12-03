/**
 * The workbench's shortcuts, written down once (polish 121-178 “快捷键”, review WI-10): the handlers ask `keyIs` whether a
 * key press is one, the hint on a button (`Tip`) and the ? table read the same rows. `Mod` is Ctrl, or ⌘ on a Mac.
 */
export type KeyId = 'help' | 'rail' | 'send' | 'esc' | 'split' | 'splitH' | 'find' | 'listMove' | 'listOpen' | 'listBack';

type KeyRow = {
  id: KeyId;
  /** As a person reads them (`Mod` becomes Ctrl or ⌘, `keysText`). */
  keys: string;
  /** `aria-keyshortcuts` for the control that does the same; '' for keys that act on the focused thing itself. */
  aria: string;
  does: string;
  where: string;
};

export const KEY_ROWS: readonly KeyRow[] = [
  { id: 'help', keys: '?', aria: '?', does: '打开或关上这张快捷键表', where: '焦点不在输入框里时' },
  { id: 'rail', keys: 'Mod+\\', aria: 'Control+\\ Meta+\\', does: '左栏在展开、图标边条、隐藏之间切换', where: '有左栏的页' },
  { id: 'send', keys: 'Mod+Enter', aria: 'Control+Enter Meta+Enter', does: '发送；单按 Enter 换行，中文输入法组字时不算', where: '发消息的输入框' },
  { id: 'esc', keys: 'Esc', aria: '', does: '关上菜单、确认卡和这张表；查找框里先清掉查找的词；设置页回到点进来之前的页面', where: '打开的菜单、卡、查找框，设置页' },
  { id: 'split', keys: '← →', aria: '', does: '调宽度，按住 Shift 一次调得多；Home 回到默认；正文的边和外框的分隔条按 End 到最宽', where: '选中的竖分隔条和正文两侧的边' },
  /* a turned divider (SplitHandle `axis="y"`, the panes' lines across) takes ↑ ↓ instead; End is the SplitHandle's, the
     lines between panes (PaneHandle) have none (review R-3) */
  { id: 'splitH', keys: '↑ ↓', aria: '', does: '调高度，按住 Shift 一次调得多；Home 回到默认；外框的横分隔条按 End 到最高', where: '选中的横分隔条' },
  { id: 'find', keys: 'Enter', aria: '', does: '打开第一个结果', where: '地图的查找框' },
  /* the decide queue's list, one Tab stop (polish 121-178 第 4 包, 3a-9) */
  { id: 'listMove', keys: '↑ ↓', aria: '', does: '在行间移动，不打开', where: '需要你决定页的列表' },
  { id: 'listOpen', keys: 'Enter', aria: '', does: '打开这一行的卡，焦点交给卡', where: '需要你决定页的列表' },
  { id: 'listBack', keys: 'Esc', aria: '', does: '回到列表里这张卡的那一行', where: '需要你决定页的列表打开的卡' },
];

const onMac = (): boolean => /Mac|iPhone|iPad/.test(navigator.platform);

/** The keys of a shortcut as this computer writes them (Ctrl+\, or ⌘\ on a Mac). */
export function keysText(id: KeyId): string {
  const keys = KEY_ROWS.find((row) => row.id === id)!.keys;
  return keys.replace('Mod+', onMac() ? '⌘' : 'Ctrl+');
}

export function ariaKeysOf(id: KeyId): string {
  return KEY_ROWS.find((row) => row.id === id)!.aria;
}

/** A box the person types into: a ? there is a character, not the shortcut. */
const typing = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/** Whether a key press is the shortcut (the keys a handler of its own listens for). */
export function keyIs(id: 'help' | 'rail' | 'send' | 'esc' | 'listMove' | 'listOpen' | 'listBack', event: KeyboardEvent): boolean {
  if (id === 'listMove') return event.key === 'ArrowDown' || event.key === 'ArrowUp';
  if (id === 'listOpen') return event.key === 'Enter';
  /* an input method's keys (`isComposing`, or the 229 a browser gives them) are its own: Enter puts its words in, Esc
     drops its candidates */
  const composing = event.isComposing || event.keyCode === 229;
  if (id === 'listBack' || id === 'esc') return event.key === 'Escape' && !composing;
  const mod = event.ctrlKey || event.metaKey;
  if (id === 'rail') return mod && !event.altKey && !event.shiftKey && (event.code === 'Backslash' || event.key === '\\');
  if (id === 'send') return event.key === 'Enter' && mod && !composing;
  return event.key === '?' && !mod && !event.altKey && !typing(event.target);
}
