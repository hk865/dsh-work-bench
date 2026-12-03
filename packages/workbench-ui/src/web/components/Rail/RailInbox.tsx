import { Icon } from '../Icon/index.js';
import type { RailInboxView } from './rail-view.js';
import { RailRowControl } from './RailTarget.js';

/**
 * 需要你处理: 需要你决定 and 请知悉 with their counts, or Main's one quiet line when nothing waits. Each row starts with the
 * icon the strip shows for it (polish 121-178: one icon per thing), 需要你决定's warm while something waits for you.
 */
export function RailInbox({ rows, emptyNote }: RailInboxView) {
  return (
    <div className="rail-sec" role="group" aria-label="需要你处理" data-sec="inbox">
      {rows.map((row) => (
        <RailRowControl key={row.kind} target={row.target} className={'row' + (row.current ? ' is-on' : '')} title={row.title}
          current={row.current ? 'page' : undefined}>
          <span className="row-lead">
            <Icon name={row.kind} size="sm" className={row.kind === 'decide' && row.n > 0 ? 'tx-decide' : undefined} />
          </span>
          <span className="row-name">{row.name}</span>
          <span className="row-meta">{row.count}</span>
        </RailRowControl>
      ))}
      {emptyNote !== null ? <span className="rail-note">{emptyNote}</span> : null}
    </div>
  );
}
