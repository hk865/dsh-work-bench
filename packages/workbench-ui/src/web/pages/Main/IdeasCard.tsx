import { Button } from '../../components/Button/index.js';
import { Markdown } from '../../components/Text/index.js';
import type { MainLogRow } from '../../view-model/main.js';

export type IdeasCardProps = {
  /** The newest answered row that carries ideas (a revision continues its original request). */
  row: MainLogRow;
  /** The chosen idea's letter; one that is not on the card is the first. */
  pick: string | null;
  /** 在对话里修改 is live: the round is still the request's last answered one and no send is in flight. */
  canRevise: boolean;
  onPick(key: string): void;
  onRevise(): void;
  onAdopt(index: number): void;
};

/**
 * The ideas card (方案, Main:685-733 in data mode): one radio row per idea (A, B, …), the chosen one opened to its
 * detail; 在对话里修改 and 采用方案 X. Only the request's last answered round can be adopted or revised (`selectable`,
 * the same rule as plan.ts). T-A20: no made-up version, adoption state or estimate. The board's grey “还没接通” status
 * is not drawn (ruling 9).
 */
export function IdeasCard({ row, pick, canRevise, onPick, onRevise, onAdopt }: IdeasCardProps) {
  const keys = row.ideas.map((_, index) => String.fromCharCode(65 + index));
  const chosen = pick !== null && keys.includes(pick) ? pick : keys[0]!;
  return (
    <section className="plan" aria-label="方案">
      <div className="plan-head"><span className="ttl">方案</span></div>
      <div className="opts" role="radiogroup" aria-label="选一个方案">
        {row.ideas.map((idea, index) => {
          const on = keys[index] === chosen;
          return (
            <div className={'opt' + (on ? ' is-on' : '')} key={keys[index]}>
              <button className="opt-top" type="button" role="radio" aria-checked={on} onClick={() => onPick(keys[index]!)}>
                <span className="radio" aria-hidden="true"></span>
                <span className="opt-key">{keys[index]}</span>
                <span className="opt-title">{idea.title}</span>
                <span className="opt-est"></span>
              </button>
              {on ? <div className="opt-body"><Markdown text={idea.detail} className="opt-how" /></div> : null}
            </div>
          );
        })}
      </div>
      <div className="plan-foot">
        <span className="note">采用后自动执行；改目标、验收或范围时会再问你。</span>
        <Button busy={!canRevise} icon="talk" title={row.selectable ? '' : '只能修改最新答复里的方案'} onClick={onRevise}>在对话里修改</Button>
        <Button kind="primary" busy={!row.selectable} title="" onClick={() => onAdopt(keys.indexOf(chosen))}>{'采用方案 ' + chosen}</Button>
      </div>
    </section>
  );
}
