import { Fragment } from 'react';
import type { CardBox } from '../../maps/positions.js';
import { FloatingCard, type CardSide } from './FloatingCard.js';

export type HoverCardRow = {
  k: string;
  v: string;
  /** A sentence that may run to two lines and is cut there (`.hc-sem`, the map cards' 语义). */
  clamp2?: boolean | undefined;
};

/** A key whose value is a short list of squares and names (a map card's 任务), with “还有 n 个” after it. */
export type HoverCardItems = { k: string; list: ReadonlyArray<{ sq: string; name: string }>; more: string | null };

/**
 * Where the card opens (`FloatingCard`): under a rail row, as wide as it (`.lv-card`; over it when the rail asks for
 * that, or when there is no room under it), inside the rail; at a node of a map (its box in the map, 13px design px),
 * under it or beside it, inside the map's pane or canvas; or under (over, under at the end) a line view's fact,
 * controls or mode row, whose own box is the anchor.
 */
export type HoverCardPlacement =
  | { kind: 'rail'; up: boolean }
  | { kind: 'map'; box: CardBox; side: 'below' | 'beside'; within: string }
  | { kind: 'anchor'; side: Exclude<CardSide, 'beside'> };

export type HoverCardProps = {
  name: string;
  /** The class of the square or dot before the name (`sq z10 s-running`, `dot s-idle`), as the view-model gives it. */
  lead?: string | undefined;
  /** The state word in its colour class (`tx-running`) and what follows it (a reason, “，正在…”). */
  state?: { word: string; tx: string; tail: string } | undefined;
  rows: ReadonlyArray<HoverCardRow>;
  items?: HoverCardItems | undefined;
  hint?: string | undefined;
  placement: HoverCardPlacement;
  /** `lv-dl`: the rail card's key column fits its words; `k3`: a 40px key column for three-character keys. */
  dlClass?: 'lv-dl' | 'k3' | undefined;
};

/**
 * The hover information card (kit.css §11 `.hcard`): only what the page has already read, nothing is fetched for it.
 * It appears after a short CSS delay, never takes the pointer, and is a `tooltip`.
 */
export function HoverCard({ name, lead, state, rows, items, hint, placement, dlClass }: HoverCardProps) {
  const rail = placement.kind === 'rail';
  return (
    <FloatingCard at={placement.kind === 'map' ? placement.box : null} side={rail ? (placement.up ? 'above' : 'below') : placement.side}
      within={rail ? '.rail' : placement.kind === 'map' ? placement.within : undefined} fit={rail} className={'hcard' + (rail ? ' lv-card' : '')}>
      <div className="hc-head">
        {lead ? <span className={lead} aria-hidden="true"></span> : null}
        <span className="hc-name">{name}</span>
      </div>
      {state ? <p className="hc-state"><span className={state.tx}>{state.word}</span>{state.tail}</p> : null}
      {rows.length > 0 || items ? (
        <dl className={'hc-dl' + (dlClass ? ' ' + dlClass : '')}>
          {rows.map((row, index) => (
            <Fragment key={String(index) + row.k}>
              <dt>{row.k}</dt>
              <dd className={row.clamp2 ? 'hc-sem' : undefined}>{row.v}</dd>
            </Fragment>
          ))}
          {items ? (
            <>
              <dt>{items.k}</dt>
              <dd>
                <span className="hc-items">
                  {items.list.map((item, index) => (
                    <span className="hc-item" key={String(index) + item.name}><span className={item.sq} aria-hidden="true"></span>{item.name}</span>
                  ))}
                  {items.more ? <span className="hc-more">{items.more}</span> : null}
                </span>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {hint ? <p className="hc-hint">{hint}</p> : null}
    </FloatingCard>
  );
}
