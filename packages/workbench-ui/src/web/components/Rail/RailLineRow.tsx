import { HoverCard, type HoverBind } from '../HoverCard/index.js';
import type { RailLineRow as RailLineRowView } from './rail-view.js';
import { RailRowControl } from './RailTarget.js';

/**
 * One work line in the rail and its hover card (decision 33: no title on the row, the card is its tooltip;
 * shared components §2.2: the card is `railCardOf`'s 负责 · 正在做/原因 · 最近一步 · 叫醒 on every page).
 * `list` puts the word after the name (`.wl-nm`, kit §18.5(c)); `twoLine` under it (`row-sub`); an archived name in
 * the list rail's 已归档 box is the name alone (`.rail-arch-ln`).
 */
export function RailLineRow({ row, variant, hover, open, up }: {
  row: RailLineRowView;
  variant: 'list' | 'twoLine' | 'archivedName';
  hover: HoverBind;
  open: boolean;
  up: boolean;
}) {
  const on = row.current ? ' is-current' : '';
  const dot = <span className="row-lead"><span className={row.dot} aria-hidden="true"></span></span>;
  const control = variant === 'archivedName'
    ? <RailRowControl target={row.target} className={'rail-arch-ln lv-line' + on} current={row.current ? 'true' : undefined} hover={hover}>{row.name}</RailRowControl>
    : variant === 'list'
      ? (
        <RailRowControl target={row.target} className={'row wl-row lv-line' + on} current={row.current ? 'true' : undefined} hover={hover}>
          {dot}
          <span className="wl-nm"><span className="row-name">{row.name}</span><span className="row-meta">{row.word}</span></span>
        </RailRowControl>
      )
      : (
        <RailRowControl target={row.target} className={'row wl-line lv-line' + (row.archived ? ' is-arch' : '') + on}
          current={row.current ? 'page' : undefined} hover={hover}>
          {dot}
          <span className="row-main"><span className="row-name">{row.name}</span><span className="row-sub">{row.word}</span></span>
        </RailRowControl>
      );
  return (
    <div className="lv-rw">
      {control}
      {open ? (
        <HoverCard name={row.name} lead={row.dot} state={{ word: row.card.word, tx: row.card.tx, tail: '' }} rows={row.card.rows}
          hint={row.card.hint} dlClass="lv-dl" placement={{ kind: 'rail', up }} />
      ) : null}
    </div>
  );
}
