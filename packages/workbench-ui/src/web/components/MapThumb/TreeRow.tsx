import type { MouseEvent } from 'react';
import type { CombSquare, MapRow } from '../../maps/rows.js';
import { Icon } from '../Icon/index.js';
import { InlineText } from '../Text/index.js';
import { plainOf } from '../../view-model/text.js';

/** What a row asks the page for: a click (a row, or one square of its comb), 双击固定, 右键新标签打开, hover. */
export type TreeRowHandlers = {
  pick(row: MapRow, square?: CombSquare): void;
  pin(id: string): void;
  tab(id: string, name: string): void;
  hover(id: string | null): void;
};

/** One row of the map (kit.css §13 `.tr`, Main.dc.html:1751-1791): a group with its comb, or a named row. */
export function TreeRow({ row: r, sem, on }: { row: MapRow; sem?: string | undefined; on: TreeRowHandlers }) {
  const node = (id: string, name: string, pick: () => void) => r.kind === 'fold' ? { onClick: pick } : {
    onClick: pick,
    onDoubleClick: () => on.pin(id),
    onContextMenu: (event: MouseEvent) => { event.preventDefault(); on.tab(id, name); },
    onMouseEnter: () => on.hover(id), onMouseLeave: () => on.hover(null),
    onFocus: () => on.hover(id), onBlur: () => on.hover(null),
  };
  const self = node(r.id, r.name, () => on.pick(r));
  const chev = r.canOpen ? <Icon name="chevRight" size="xs" className="tr-chev" /> : null;
  const semSpan = sem ? <span className="tr-n">{sem}</span> : null;
  /* the root is the Goal (or the project): its name keeps its inline code and bold (polish.md InlineText), its aria words
     drop them */
  const name = r.type === 'root' ? <InlineText text={r.name} className="tr-name" /> : <span className="tr-name">{r.name}</span>;
  return (
    <div className={r.cls}>
      {r.gut.map((g, i) => <span key={i} className={g} />)}
      <span className={r.elb}><i /></span>
      {r.kind === 'branch' ? (
        <>
          <button className={r.sqb} type="button" {...self} aria-label={r.type === 'root' ? plainOf(r.tip) : r.tip}><span className={r.sq} /></button>
          {r.comb.length > 0 ? (
            <span className={r.mini ? 'comb mini' : 'comb'}>
              {r.comb.map((k) => (
                <button key={k.id} className={k.cls} type="button" {...node(k.id, k.node.name, () => on.pick(r, k))} aria-label={k.tip}>
                  <i /><span className={k.sq} />
                </button>
              ))}
            </span>
          ) : null}
          <button className={r.lb} type="button" {...self} aria-expanded={r.ex ?? undefined}>
            {name}
            {semSpan}
            <span className="tr-n">{r.a}</span>
            {r.b !== '' ? <span className="tr-n">{r.b}</span> : null}
            {chev}
          </button>
        </>
      ) : (
        <>
          <button className={r.nb} type="button" {...self} aria-expanded={r.ex ?? undefined} title={r.title ?? undefined}>
            <span className={r.nc}><span className={r.sq} /></span>
            {name}
            {semSpan}
            {r.why !== '' ? <span className="tr-why">{r.why}</span> : null}
            {chev}
          </button>
          <span className="tr-sum">
            {r.strip.length > 0 ? <span className="strip">{r.strip.map((s, i) => <span key={i} className={s} />)}</span> : null}
            <span>{r.b}</span>
            <span className="tr-a">{r.a}</span>
          </span>
        </>
      )}
    </div>
  );
}
