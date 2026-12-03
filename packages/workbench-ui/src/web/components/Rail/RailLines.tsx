import { useHoverCard } from '../HoverCard/index.js';
import { Icon } from '../Icon/index.js';
import type { RailLinesView } from './rail-view.js';
import { RailLineRow } from './RailLineRow.js';

/**
 * 工作线: the counts on the label line, Main's 顺序已变 · 重新排序, the rows, and the archived lines behind one quiet
 * row. On the list rails the archived names open in a box under that row; on Chain's and Member's they follow it as
 * ordinary rows. One card is open at a time; it stays inside the rail (`HoverCard`'s rail place).
 */
export function RailLines({ variant, head, headTip, stale, rows, archived }: RailLinesView) {
  const cards = useHoverCard();
  const row = (line: (typeof rows)[number], as: 'list' | 'twoLine' | 'archivedName') => (
    <RailLineRow key={line.id} row={line} variant={as} hover={cards.bind(line.id, line.defaultUp)}
      open={cards.openId === line.id} up={cards.up} />
  );
  const chev = <Icon name="chevRight" size="xs" className={'chev' + (archived?.open ? ' is-open' : '')} />;
  if (variant === 'twoLine') {
    return (
      <div className="rail-sec" aria-label="工作线" data-sec="lines">
        <div className="rail-label wl-label"><span><Icon name="lines" size="xs" />工作线</span><span className="rl-n">{head}</span></div>
        {rows.map((line) => row(line, 'twoLine'))}
        {archived !== null ? (
          <>
            <button className="row wl-line wl-arch" type="button" onClick={archived.onToggle} aria-expanded={archived.open}>
              <span className="row-lead">{chev}</span>
              <span className="row-main"><span className="row-name">{archived.label}</span><span className="row-sub">{archived.sub}</span></span>
            </button>
            {archived.open ? archived.rows.map((line) => row(line, 'twoLine')) : null}
          </>
        ) : null}
      </div>
    );
  }
  return (
    <div className="rail-sec" data-sec="lines">
      <div className="rail-label wl-label">
        <span><Icon name="lines" size="xs" />工作线</span>
        <span className="rail-head" title={headTip}>{head}</span>
        {stale !== null ? <button className="btn-text wl-stale" type="button" onClick={stale.onResort} title={stale.tip}>顺序已变 · 重新排序</button> : null}
      </div>
      {rows.map((line) => row(line, 'list'))}
      {archived !== null ? (
        <>
          <button className="row rail-arch" type="button" onClick={archived.onToggle} aria-expanded={archived.open} title={archived.tip}>
            <span className="row-lead">{chev}</span>
            <span className="row-name">{archived.label}</span>
          </button>
          {archived.open ? (
            <div className="row-more rail-archived" aria-label="已归档的工作线">
              {archived.rows.map((line) => row(line, 'archivedName'))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
