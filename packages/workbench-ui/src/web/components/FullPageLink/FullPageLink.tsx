import { Link, type LinkProps } from 'react-router';
import { Icon } from '../Icon/index.js';

export type FullPageLinkProps = Omit<LinkProps, 'className' | 'title'> & {
  /** What the page shows; the boards always say it (这条工作线的整页：…). */
  title: string;
};

/** What the task map's 在大窗格里打开 (was 整页查看) opens: layout 121-176 made its whole page a big pane. */
export const TASK_MAP_BIG_TITLE = '在对话旁边的大窗格里打开任务图：依赖图（DAG）、大纲和轨道；窗口不够宽时是整页';

/**
 * The quiet “整页查看” link to a bigger view of the same thing (`a.btn-text.plink`): its own page, or the big pane; `to`
 * comes from `hrefOf`. It opens in this window, so its icon is 放大 (`maximize`), never ↗ (polish 121-178: ↗ is a new
 * window only).
 */
export function FullPageLink({ title, children, ...rest }: FullPageLinkProps) {
  return (
    <Link {...rest} className="btn-text plink" title={title}>
      {children ?? '整页查看'}
      <Icon name="maximize" size="xs" />
    </Link>
  );
}
