import { buttonClass } from '../Button/index.js';
import { Icon, type IconName } from '../Icon/index.js';
import { StripBadge } from '../Strip/index.js';
import { Tip } from '../Tip/index.js';

export type PaneStripItem = {
  slot: number;
  /** 窗格 n：its open tab's name. */
  name: string;
  icon: IconName;
  /** What waits to be seen in its open tab (Diff's changed files, 命令's running commands); null for none. */
  count: { text: string; warm: boolean } | null;
  /** The hover: its tabs, and that a click brings it back (folded) or swaps it in (without room, lead 12-02). */
  tip: string;
  restore(): void;
};

/**
 * The right strip (layout 121-176): each folded pane as its open tab's icon with its count, like the left strip; a click
 * brings the pane back where it was.
 */
export function PaneStrip({ items }: { items: readonly PaneStripItem[] }) {
  return (
    <nav className="pane-strip" aria-label="收起的窗格">
      <div className="strip-sec">
        {items.map((item) => (
          <Tip key={item.slot} text={item.tip} side="beside">
            <button className={buttonClass({ kind: 'icon', className: 'strip-btn' })} type="button"
              aria-label={item.name + (item.count === null ? '' : ' ' + item.count.text)} onClick={item.restore}>
              <Icon name={item.icon} />
              {item.count !== null ? <StripBadge text={item.count.text} warm={item.count.warm} /> : null}
            </button>
          </Tip>
        ))}
      </div>
    </nav>
  );
}
