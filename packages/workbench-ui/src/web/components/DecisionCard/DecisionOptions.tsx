export type DecisionOption = {
  id: string;
  title: string;
  /** What choosing it does; shown under the chosen one ('' when the option's name says it all). */
  how: string;
  /** Decide marks the recommended option (推荐). */
  recommended?: boolean | undefined;
};

export type DecisionOptionsProps = {
  items: ReadonlyArray<DecisionOption>;
  picked: string | null;
  onPick(id: string): void;
  /** A conflict card's options say how to handle the conflict; the group is named for what it chooses (wave-2 W10). */
  conflict?: boolean | undefined;
};

/** The card's choices (kit.css `.opts.no-key`, Main:944-957, Decide:330-344): radio rows, the chosen one opens its how. */
export function DecisionOptions({ items, picked, onPick, conflict = false }: DecisionOptionsProps) {
  return (
    <div className="opts no-key" role="radiogroup" aria-label={conflict ? '怎么处理冲突' : '选一个处理办法'}>
      {items.map((item) => (
        <div className={'opt' + (item.id === picked ? ' is-on' : '')} key={item.id}>
          <button className="opt-top" type="button" role="radio" aria-checked={item.id === picked} onClick={() => onPick(item.id)}>
            <span className="radio" aria-hidden="true"></span>
            <span className="opt-title">{item.title}</span>
            {item.recommended ? <span className="opt-rec">推荐</span> : null}
          </button>
          {item.id === picked && item.how !== '' ? <div className="opt-body"><p className="opt-how">{item.how}</p></div> : null}
        </div>
      ))}
    </div>
  );
}
