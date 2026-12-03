import { useState } from 'react';
import { PANE_LAYOUTS, type PaneLayout } from '../AppShell/index.js';
import { Icon } from '../Icon/index.js';
import { Menu, MenuItem } from '../Menu/index.js';

/**
 * The pane area's layout button (layout 121-176): its icon is the chosen layout; it opens the six (一个、两个并排、两个叠放、
 * 左一右二、三个并排、上二下一), the chosen one ticked. Choosing one shows all its panes.
 */
export function LayoutMenu({ value, onPick }: { value: PaneLayout; onPick(layout: PaneLayout): void }) {
  const [open, setOpen] = useState(false);
  const now = PANE_LAYOUTS.find((each) => each.id === value) ?? PANE_LAYOUTS[0]!;
  return (
    <Menu label="窗格布局" open={open} onOpenChange={setOpen}
      trigger={{ kind: 'icon', size: 'sm', icon: now.icon, 'aria-label': '窗格布局：' + now.name, title: '窗格布局：' + now.name + '。点开换一种' }}>
      {PANE_LAYOUTS.map((each) => (
        <MenuItem key={each.id} checked={each.id === value} onSelect={() => { setOpen(false); onPick(each.id); }}>
          <Icon name={each.icon} size="sm" />{each.name}
        </MenuItem>
      ))}
    </Menu>
  );
}
