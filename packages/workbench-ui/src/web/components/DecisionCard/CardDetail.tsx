import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { cardDetailOf, type DecideFact } from '../../view-model/decide.js';
import { usePanesBeside } from '../AppShell/index.js';
import type { AuxNodePage, AuxState } from '../AuxPanel/index.js';
import { Code, Fold, Markdown, TextParts } from '../Text/index.js';

/** X9: a notice row's 恢复 writes the recovery item back. */
type OnRecover = ((recover: NonNullable<DecideFact['recover']>) => void) | undefined;

export type CardDetailProps = {
  rows: readonly DecideFact[];
  /** The card's Goal's whole text (with its 完成标准); '' when the card has no Goal. */
  goal: string;
  onRecover?: OnRecover;
};

/** One fact's value (the card's 详情 and the plan page's option facts): its words, its items as a list (each drawn as
 * Markdown, polish.md R8), its Markdown body, its command in `Code` (R6), its file names with the whole path in the
 * hover, a recovery item's 恢复. */
export function FactValue({ row, onRecover }: { row: DecideFact; onRecover?: OnRecover }) {
  return (
    <>
      {row.parts !== undefined ? <TextParts parts={row.parts} /> : row.v}
      {row.items !== undefined ? (
        <ul className="fact-items">{row.items.map((item, at) => <li key={at}><Markdown text={item} className="" /></li>)}</ul>
      ) : null}
      {row.md !== undefined ? <Markdown text={row.md} className="" /> : null}
      {row.code !== undefined ? <Code text={row.code} /> : null}
      {(row.files ?? []).map((file) => (
        <span className="d-file" title={file.path} key={file.path}>
          {file.parts.map((part, at) => <span key={at}>{part}</span>)}
        </span>
      ))}
      {row.recover && onRecover ? (
        <button className="link" type="button" onClick={() => onRecover(row.recover!)}>{row.recover.label}</button>
      ) : null}
    </>
  );
}

/**
 * A card's 详情 (polish 121-178 第 4 包, 3a-6): the rows with no section, then 变化、理由、检查、审阅意见、参谋的说明、原文,
 * each under its name; the Goal's whole text closes 原文. A row longer than about four lines is folded until opened
 * (`Fold`, measured). The same in
 * the pane's 详情 tab and, with the panes away, in the card.
 */
export function CardDetail({ rows, goal, onRecover }: CardDetailProps) {
  const { lead, sections } = cardDetailOf(rows, goal);
  return (
    <div className="dc-detail" role="group" aria-label="详情">
      {lead.length > 0 ? <FactList rows={lead} onRecover={onRecover} /> : null}
      {sections.map((section) => (
        <section className="dc-sec" key={section.name} aria-label={section.name}>
          <h3 className="dc-sec-h">{section.name}</h3>
          {/* one row named as its section says the name once: no label, its value across both columns (wave-2 B13) */}
          <FactList rows={section.rows} onRecover={onRecover} bare={section.rows.length === 1 && section.rows[0]!.k === section.name} />
        </section>
      ))}
    </div>
  );
}

function FactList({ rows, onRecover, bare = false }: { rows: readonly DecideFact[]; onRecover: OnRecover; bare?: boolean }) {
  return (
    <dl className={'dc-facts' + (bare ? ' is-bare' : '')}>
      {rows.map((row, index) => (
        <Fragment key={String(index) + row.k}>
          {bare ? null : <dt>{row.k}</dt>}
          {/* a command folds by itself (`Code`, three lines) */}
          <dd>{row.code !== undefined ? <FactValue row={row} onRecover={onRecover} /> : <Fold lines={4}><FactValue row={row} onRecover={onRecover} /></Fold>}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** The 详情 tab's head: the card's square and title, one line, the whole title in the hover. */
export function CardDetailPane({ sq, title, tip, ...detail }: CardDetailProps & { sq: string; title: ReactNode; tip: string }) {
  return (
    <section className="detail is-page" aria-label="决定卡详情">
      <div className="d-head">
        <span className={sq} aria-hidden="true" />
        <span className="d-title ellipsis" title={tip}>{title}</span>
      </div>
      <CardDetail {...detail} />
    </section>
  );
}

/** The pane's 详情 tab: a node page's kind (layout 121-176), named for what it holds. */
export const CARD_DETAIL_TAB: AuxNodePage = { key: 'card', name: '详情', tip: '决定卡的详情' };

/**
 * The 详情 tab follows the open card (polish 121-178 第 4 包; the main conversation's slot and 需要你决定 alike, decision
 * 37): while the panes are beside the page and a card with a 详情 is open (`key`), the tab is there; a card newly opened
 * shows it, unless `quiet` says the card was opened from the map, which stays in front. With the right panel hidden, every
 * pane folded or one column (≤ 960px), there is no tab and the card opens its 详情 in place. Returns whether the 详情 is
 * in the pane, and, once the tab of the card on show was closed (its ×), what opens it again: the card's quiet 详情
 * (wave-2 W5; null while the tab is there).
 */
export function useCardDetailTab(aux: AuxState, key: string | null, quiet?: { current: boolean }): {
  beside: boolean; reopen: (() => void) | null;
} {
  const beside = usePanesBeside();
  const on = beside && key !== null;
  const was = useRef<string | null>(null);
  const { keepPage } = aux;
  useEffect(() => {
    const fresh = key !== was.current;
    was.current = key;
    keepPage(CARD_DETAIL_TAB, on, on && fresh && quiet?.current !== true);
    if (quiet !== undefined) quiet.current = false;
  }, [on, key]); // eslint-disable-line react-hooks/exhaustive-deps -- aux is the page's state, new each render
  /* the tab a card just opened is added by the effect above: until then (`was`) it is not missing */
  const shut = on && key === was.current && !aux.extra.some((page) => page.key === CARD_DETAIL_TAB.key);
  return { beside, reopen: shut ? () => keepPage(CARD_DETAIL_TAB, true, true) : null };
}
