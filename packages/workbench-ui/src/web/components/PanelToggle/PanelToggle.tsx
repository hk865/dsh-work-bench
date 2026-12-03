import { usePanel } from '../AppShell/index.js';
import { Button } from '../Button/index.js';

/**
 * The page head's right-panel button; hiding the panel also ends 放大 (`AppShell`'s panel state). The panes' own 隐藏右栏
 * stays too (the way back is this one), with the same icon (polish 121-178: one icon for the right panel).
 */
export function PanelToggle() {
  const { toggle } = usePanel();
  return <Button kind="icon" size="sm" icon="panel" aria-label="显示或隐藏右栏" onClick={toggle} />;
}
