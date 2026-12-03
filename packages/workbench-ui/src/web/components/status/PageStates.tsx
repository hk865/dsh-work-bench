/**
 * The whole-page states every page shares (lead rulings 5 and 10, foundation §9 step 7): no token, loading,
 * and a first read that failed. The look is kit.css's `.empty` line with a `.btn-text` "重试", as the boards
 * drew their read failure (Chain.dc.html:213); the failure text comes from the moved code table.
 */
import { pageTextOf } from '../../api/error-text.js';

/** Opened without a Host token (a built file opened directly, or a page the Host did not serve): no route is
 * read and no example data is shown (ruling 5). */
export function NotConnected() {
  return (
    <main data-page="NotConnected">
      <p className="empty">没有连上 Host。请用启动工作台时命令行打印的地址打开这一页。</p>
    </main>
  );
}

/** A read with nothing to show yet; never drawn as "empty" (ruling 10). A page may keep its board's own words
 * (Settings: 正在读设置…). */
export function PageLoading({ text = '正在读取…' }: { text?: string }) {
  return <p className="empty" role="status">{text}</p>;
}

/** The page's first read failed: the code table's text and a "重试" button. */
export function PageReadError({ error, onRetry }: { error: unknown; onRetry(): void }) {
  return (
    <p className="empty" role="alert">
      {pageTextOf(error)} <button className="btn-text" type="button" onClick={onRetry}>重试</button>
    </p>
  );
}
