import { Fragment, useState } from 'react';
import { Menu, MenuItem } from '../Menu/index.js';

/** One row of a … menu: a choice or an action of a secondary control. `onSelect` may return the write it starts: the
 * menu closes when that resolves true and stays open (with its group's `error`) when it does not. */
export type MoreRow = {
  label: string; checked?: boolean | undefined; disabled?: boolean | undefined; title?: string | undefined;
  /** `checked` is a switch of its own (`MenuItem`'s `toggle`), not one choice among the group's. */
  toggle?: boolean | undefined;
  onSelect(): void | Promise<boolean>;
};
/** One secondary control as … rows, under its name (a quiet line; none for a lone action). */
export type MoreGroup = { label?: string | undefined; rows: readonly MoreRow[]; error?: string | null | undefined };

type MoreMenuProps = {
  groups: readonly MoreGroup[];
  /** The bar's own class: its CSS shows the menu in place of the controls when the bar is narrow. */
  className: string;
  /** The menu's name and the … button's (默认“更多”). */
  label?: string | undefined;
  trigger?: string | undefined;
};

/**
 * The … menu of a bar's secondary controls (polish 121-178 rule 4): the centre's head, the architecture's bar and the
 * map's tool row. A narrow bar shows it in their place (a container query in the bar's CSS); each row does what its
 * control does.
 */
export function MoreMenu({ groups, className, label = '更多', trigger = '更多' }: MoreMenuProps) {
  const [open, setOpen] = useState(false);
  const selectRow = (row: MoreRow) => {
    const done = row.onSelect();
    if (done instanceof Promise) void done.then((closed) => { if (closed) setOpen(false); });
    else setOpen(false);
  };
  return (
    <span className={className}>
      <Menu label={label} open={open} onOpenChange={setOpen} trigger={{ kind: 'icon', size: 'sm', title: trigger, 'aria-label': trigger, children: '…' }}>
        {groups.map((group, index) => (
          <Fragment key={index}>
            {group.label === undefined ? null : <span className="menu-note">{group.label}</span>}
            {group.rows.map((row) => (
              <MenuItem key={row.label} checked={row.checked} toggle={row.toggle} disabled={row.disabled} title={row.title} onSelect={() => selectRow(row)}>{row.label}</MenuItem>
            ))}
            {group.error ? <span className="menu-note" role="alert"><span className="tx-failed">{group.error}</span></span> : null}
          </Fragment>
        ))}
      </Menu>
    </span>
  );
}
