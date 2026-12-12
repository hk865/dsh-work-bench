import type { GoalAutonomyV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import { Icon } from '../Icon/index.js';
import { Menu, MenuItem } from '../Menu/index.js';
import './autonomy-menu.css';

export type AutonomyChoice = { value: GoalAutonomyV1; label: string; desc: string; on: boolean; off: boolean; tip: string };

export type AutonomyMenuProps = {
  /** The Goal's current level (方案确认后自动 / 每一步都等你确认). */
  label: string;
  /** What the current level does: the button's title. */
  desc: string;
  items: readonly AutonomyChoice[];
  /** 改了只影响以后的动作… */
  note: string;
  error: string | null;
  open: boolean;
  onOpenChange(open: boolean): void;
  onPick(value: GoalAutonomyV1): void;
};

/** 自治档位 in Main's head: two two-line rows (the level and what it does), the effect note and a failure line. */
export function AutonomyMenu({ label, desc, items, note, error, open, onOpenChange, onPick }: AutonomyMenuProps) {
  return (
    <Menu label="自治档位" open={open} onOpenChange={onOpenChange} align="left"
      trigger={{ size: 'sm', icon: 'gauge', title: '自治档位：' + desc, children: <>{label}<Icon name="chevDown" size="xs" /></> }}>
      {items.map((item) => (
        <MenuItem key={item.value} className="two" checked={item.on} disabled={item.off} title={item.tip} onSelect={() => onPick(item.value)}>
          <span className="mi-t">{item.label}{item.on ? <Icon name="check" size="xs" /> : null}</span>
          <span className="mi-d">{item.desc}</span>
        </MenuItem>
      ))}
      <span className="menu-note">{note}</span>
      {error !== null ? <span className="menu-note" role="alert"><span className="tx-failed">{error}</span></span> : null}
    </Menu>
  );
}
