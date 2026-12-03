import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Icon } from '../Icon/index.js';
import type { RailGoalRow, RailGoalsView } from './rail-view.js';
import { InlineText } from '../Text/index.js';
import { RailRowControl } from './RailTarget.js';

function GoalRowContent({ row }: { row: RailGoalRow }): ReactNode {
  return (
    <>
      <span className="row-ord">{row.ord}</span>
      <span className="row-main">
        {/* a Goal title may carry inline code or bold (polish.md InlineText: a short place keeps only those) */}
        <InlineText text={row.name} className="row-name" />
        {row.subs.map((sub, index) => <span className="row-sub" key={index}>{sub}</span>)}
      </span>
      {/* what waits for you is warm (polish 121-178 第 5 包, review WI-4) */}
      {row.count !== null ? <span className={'row-meta' + (row.waits ? ' is-warm' : '')} title={'需要你决定：' + row.count}>{row.count}</span> : null}
      <span className={row.square} aria-hidden="true"></span>
    </>
  );
}

/** 目标: one row per Goal in the list's order. A row is a button (the page switches the Goal), a link (Chain: that
 * Goal's main conversation) or static (Member); Main adds 调整顺序 to the Goals page. */
export function RailGoals({ rows, reorderTo }: RailGoalsView) {
  return (
    <div className="rail-sec" data-sec="goals">
      <div className="rail-label">
        <span><Icon name="goal" size="xs" />目标</span>
        {reorderTo !== null ? <Link className="btn-text plink" to={reorderTo} title="目标顺序与冲突：调整先后、看重叠的文件">调整顺序</Link> : null}
      </div>
      {rows.map((row) => {
        const target = row.target;
        if (target.kind === 'button') {
          return (
            <RailRowControl key={row.goalId} target={target} className={'row' + (row.current ? ' is-on' : '')} title={row.title}
              current={row.current ? 'true' : undefined}>
              <GoalRowContent row={row} />
            </RailRowControl>
          );
        }
        const cls = row.current ? 'row is-on' : 'row is-static';
        return target.kind === 'link'
          ? <RailRowControl key={row.goalId} target={target} className={cls} title={row.title}><GoalRowContent row={row} /></RailRowControl>
          /* A titled static row is Plan's own Goal (lit, `aria-current`) or a future Goal; Member's rows carry no title. */
          : <div key={row.goalId} className={cls} title={row.title ?? undefined} aria-current={row.current && row.title !== null ? 'true' : undefined}>
            <GoalRowContent row={row} />
          </div>;
      })}
    </div>
  );
}
