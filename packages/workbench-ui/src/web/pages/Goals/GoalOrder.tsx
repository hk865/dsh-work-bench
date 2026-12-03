import { Fragment, useRef } from 'react';
import { Button } from '../../components/Button/index.js';
import { Hint } from '../../components/Help/index.js';
import { InlineText } from '../../components/Text/index.js';
import type { GoalsGoal } from '../../view-model/goals.js';

export type GoalOrderProps = {
  goals: readonly GoalsGoal[];
  /** The one open row (GB:1792: one at a time). */
  open: string | null;
  onToggle(goalId: string): void;
  onMove(goalId: string, direction: 'up' | 'down'): void;
};

/** The open row's facts (GB:1789-1791): progress, work line, changes, autonomy, then each reason and what it waits for. */
function factsOf(g: GoalsGoal): Array<{ k: string; v: string }> {
  return [{ k: '进度', v: g.kv.progress }, { k: '工作线', v: g.kv.line }, { k: '改动', v: g.kv.changed }, { k: '自治', v: g.kv.autonomy },
    ...g.whys.map((v) => ({ k: '原因', v })), ...(g.waitWhys.length > 0 ? [{ k: '在等', v: g.waitWhys.join('、') }] : [])];
}

/**
 * The rows' DOM order: the order the Goals were first read in, a Goal read later goes last. It does not follow
 * 上移 / 下移, so the moved row's element never moves and keeps the focus on its arrow (spec §6).
 */
function useStableOrder(goals: readonly GoalsGoal[]): GoalsGoal[] {
  const seen = useRef<string[]>([]);
  const byId = new Map(goals.map((g) => [g.id, g]));
  const kept = seen.current.filter((id) => byId.has(id));
  seen.current = [...kept, ...goals.map((g) => g.id).filter((id) => !kept.includes(id))];
  return seen.current.map((id) => byId.get(id)!);
}

/**
 * 顺序 (GB:105-139): every Goal in order. The rows keep a stable DOM order and CSS `order` puts them in the current
 * order, so after 上移 / 下移 the focused arrow still belongs to the Goal that moved (spec §6). An arrow at either end
 * is drawn off and sends nothing.
 */
export function GoalOrder({ goals, open, onToggle, onMove }: GoalOrderProps) {
  const dom = useStableOrder(goals);
  return (
    <section className="gx-sec" aria-label="目标顺序">
      <div className="rail-label gx-label"><span>顺序</span><Hint id="goal-order" className="gx-hint" /></div>
      <div className="gx-list" role="list" aria-label="目标，按顺序排列">
        {dom.map((g) => {
          const isOpen = open === g.id;
          const cur = g.current ? 'true' : undefined;
          return (
            <div key={g.id} role="listitem" style={{ order: g.pos }} aria-posinset={g.pos} aria-setsize={goals.length} aria-current={cur}>
              <div className={'row gx-goal' + (isOpen ? ' is-on' : '')}>
                <button className="gx-name" type="button" onClick={() => onToggle(g.id)} aria-expanded={isOpen} aria-current={cur}
                  title={g.tip + '。点一下' + (isOpen ? '收起' : '展开')}>
                  <span className="row-ord">{g.ordinal === null ? '' : String(g.ordinal)}</span>
                  <InlineText text={g.name} className="row-name" />
                  <span className="gx-line" title={g.line}>{g.line}</span>
                </button>
                <span className="order-acts">
                  <Button kind="icon" size="sm" icon="send" busy={g.upOff} onClick={() => onMove(g.id, 'up')} aria-label={g.upLabel} />
                  <Button kind="icon" size="sm" icon="down" busy={g.downOff} onClick={() => onMove(g.id, 'down')} aria-label={g.downLabel} />
                </span>
                {g.hasN ? <span className="row-meta" title="需要你决定">{g.n}</span> : null}
                <span className={g.sq} aria-hidden="true"></span>
              </div>
              {isOpen ? (
                <div className="row-more">
                  <dl className="kv">{factsOf(g).map((kv, i) => <Fragment key={i}><dt>{kv.k}</dt><dd>{kv.v}</dd></Fragment>)}</dl>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
