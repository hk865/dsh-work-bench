import { useTheme } from '../AppShell/index.js';
import { Button } from '../Button/index.js';

/** The theme button (rail foot, page bars): its name says what a click does (切换到浅色 / 切换到深色). The theme is
 * this browser's preference (ruling 15), so it stays the same from page to page. */
export function ThemeToggle() {
  const { label, toggle } = useTheme();
  return <Button kind="icon" size="sm" icon="theme" aria-label={label} title={label} onClick={toggle} />;
}
