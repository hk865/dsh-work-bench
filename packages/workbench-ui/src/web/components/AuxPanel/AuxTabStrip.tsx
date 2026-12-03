import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Button } from '../Button/index.js';
import { Icon, type IconName } from '../Icon/index.js';
import { Menu, MenuItem } from '../Menu/index.js';
import { Tip } from '../Tip/index.js';
import { isCommandTab, type AuxTabKey, type AuxTabView } from './views.js';

export type AuxTabStripProps = {
  tabs: readonly AuxTabView[];
  newItems: ReadonlyArray<{ key: string; label: string; open: boolean }>;
  /** Several panes: + also moves this pane's open tab to another pane (移到窗格 n). */
  moves?: ReadonlyArray<{ label: string; go(): void }> | undefined;
  /** The area's own buttons (the layout button, 放大, 隐藏) sit on the strip at the area's top right; null on the others. */
  area: { layout: ReactNode } | null;
  maxed: boolean;
  /** Quotes waiting in the draft while 放大 hides the composer (`.pt-q`); a click restores the panel. */
  quotesWhileMax: number;
  /** Several panes: tabs drag to another pane, and the pane can be closed. */
  drag?: { start(key: AuxTabKey): void; end(): void } | undefined;
  closePane?: { label: string; title: string; go(): void } | undefined;
  on: {
    pick(key: AuxTabKey): void; close(key: AuxTabKey): void; open(key: string): void;
    toggleMax(): void; hide(): void; restoreFromMax(): void;
  };
};

/** A tab's icon, the same on its tab and, folded, on the right strip (polish 121-178: one icon per thing). A page of
 * one thing's detail takes the node's: a node page (`n:…`) and a decision card's 详情 (`card`, 第 4 包). */
export function tabIconOf(key: AuxTabKey): IconName {
  if (key === 'task' || key === 'arch') return key === 'task' ? 'taskMap' : 'archMap';
  if (key === 'files' || key === 'diff') return key === 'files' ? 'folder' : 'diff';
  return isCommandTab(key) ? 'cmd' : key.startsWith('f:') ? 'file' : 'node';
}

/** The tabs the strip does not show whole (scrolled out, cut at its edge, or partly under the open tab, which sticks to
 * the edge over its neighbour), measured when the strip scrolls, resizes or its tabs change. Never the open tab: it is
 * what the pane shows, and wider than the strip it narrows to it (kit.css), its × in reach (review R-1). */
function useHiddenTabs(list: RefObject<HTMLDivElement | null>, tabs: readonly AuxTabView[]): readonly string[] {
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const shape = tabs.map((t) => t.key + (t.on ? '*' : '') + t.name).join('\n');
  useLayoutEffect(() => {
    const el = list.current;
    if (el === null) return undefined;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const open = el.querySelector('.tab.is-on')?.getBoundingClientRect() ?? null;
      const out = [...el.querySelectorAll<HTMLElement>('[data-tab]:not(.is-on)')].filter((tab) => {
        const r = tab.getBoundingClientRect();
        const under = open !== null && r.right > open.left + 1 && r.left < open.right - 1;
        return under || r.left < box.left - 1 || r.right > box.right + 1;
      }).map((tab) => tab.dataset['tab'] ?? '');
      setHidden((was) => (was.join('\n') === out.join('\n') ? was : out));
    };
    measure();
    el.addEventListener('scroll', measure);
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    return () => { el.removeEventListener('scroll', measure); sizes.disconnect(); };
  }, [list, shape]);
  return hidden;
}

/**
 * A pane's tab strip (Main.dc.html:1379-1418; panes: layout 121-176): 任务图 / 架构图 stay; tool tabs, file pages and
 * node pages close with ×; + opens a tool tab (or another 命令 page) here, and with several panes moves the open tab;
 * on the area's top-right pane the layout button, 放大 (hides the centre) and the last button, 隐藏 (the whole area).
 * A tab is its icon and its name (a narrow pane keeps only the icons of the tabs not open, kit.css; the hint names them);
 * the tabs that do not fit are listed under …n (polish 121-178 rule 4).
 */
export function AuxTabStrip({ tabs, newItems, moves, area, maxed, quotesWhileMax, drag, closePane, on }: AuxTabStripProps) {
  const [newOpen, setNewOpen] = useState(false);
  const [restOpen, setRestOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const hidden = useHiddenTabs(list, tabs);
  const maxLabel = maxed ? '还原右栏' : '放大右栏';
  const newLabel = moves !== undefined && moves.length > 0 ? '新建或移动页签' : '新建页签';
  const restLabel = '还有 ' + String(hidden.length) + ' 个页签';
  return (
    <div className="ptabs aux">
      <div className="pt-list" role="tablist" aria-label="辅助页" ref={list}>
        {tabs.map((t) => (
          <span key={t.key} className={t.cls} data-tab={t.key} data-hidden={hidden.includes(t.key) ? 'true' : undefined} {...(drag === undefined ? {} : {
            draggable: true,
            /* a type of its own: dropped on a text box by mistake it writes nothing into the draft */
            onDragStart: (event) => { event.dataTransfer?.setData('application/x-workbench-tab', t.key); drag.start(t.key); },
            onDragEnd: drag.end,
          } satisfies ComponentProps<'span'>)}>
            <Tip text={t.tip === '' ? t.name : t.tip}>
              <button className="nm" type="button" role="tab" aria-label={t.name} aria-selected={t.on} onClick={() => on.pick(t.key)}>
                <Icon name={tabIconOf(t.key)} size="xs" /><span className="tab-name">{t.name}</span>
              </button>
            </Tip>
            {t.dirty ? <span className="dirty" title="有未保存的修改"><span className="sr-only">有未保存的修改</span></span> : null}
            {t.canClose ? (
              <Tip text="关闭">
                <button className="x" type="button" onClick={() => on.close(t.key)} aria-label={t.closeLabel}>
                  <Icon name="close" size="xs" />
                </button>
              </Tip>
            ) : null}
          </span>
        ))}
      </div>
      <div className="pt-acts">
        {hidden.length > 0 ? (
          <Menu label={restLabel} open={restOpen} onOpenChange={setRestOpen}
            trigger={{ size: 'sm', 'aria-label': restLabel, title: restLabel + '放不下，点开选', children: '…' + String(hidden.length) }}>
            {tabs.filter((t) => hidden.includes(t.key)).map((t) => (
              <MenuItem key={t.key} title={t.tip} onSelect={() => { setRestOpen(false); on.pick(t.key); }}>{t.name}</MenuItem>
            ))}
          </Menu>
        ) : null}
        {area !== null && maxed && quotesWhileMax > 0 ? (
          <button className="btn-text pt-q" type="button" onClick={on.restoreFromMax} title="还原右栏，回到输入框；引用还没有发送">
            草稿里 {quotesWhileMax} 条引用
          </button>
        ) : null}
        <Menu label={newLabel} open={newOpen} onOpenChange={setNewOpen}
          trigger={{ kind: 'icon', size: 'sm', icon: 'plus', 'aria-label': newLabel, title: newLabel }}>
          {newItems.map((m) => (
            <MenuItem key={m.key} className={m.open ? 'is-on' : undefined} onSelect={() => { setNewOpen(false); on.open(m.key); }}>
              {m.label}{m.open ? <span className="ck">已打开</span> : null}
            </MenuItem>
          ))}
          {(moves ?? []).map((m) => (
            <MenuItem key={m.label} onSelect={() => { setNewOpen(false); m.go(); }}>{m.label}</MenuItem>
          ))}
        </Menu>
        {closePane !== undefined ? (
          <Button kind="icon" size="sm" icon="close" aria-label={closePane.label} title={closePane.title} onClick={closePane.go} />
        ) : null}
        {area !== null ? (
          <>
            {area.layout}
            <Button kind="icon" size="sm" icon={maxed ? 'restore' : 'maximize'} aria-pressed={maxed} aria-label={maxLabel} title={maxLabel}
              onClick={on.toggleMax} />
            <Button kind="icon" size="sm" icon="panel" aria-label="隐藏右栏" onClick={() => { setNewOpen(false); on.hide(); }} />
          </>
        ) : null}
      </div>
    </div>
  );
}
