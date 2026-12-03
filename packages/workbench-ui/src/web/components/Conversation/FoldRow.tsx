import { Fragment } from 'react';
import type { MainFoldAct, MainFoldRow } from '../../view-model/main.js';
import { Button } from '../Button/index.js';
import { Icon } from '../Icon/index.js';
import { Code, TextParts } from '../Text/index.js';

export type FoldRowProps = {
  row: MainFoldRow;
  /** Whether its own facts are open; a row that opens the centre card ignores it. */
  open: boolean;
  /** 展开 / 收起 a fold's facts, or 打开 the card it stands for; the page does which (`row.opens`). */
  onToggle(): void;
  onAct(act: MainFoldAct): void;
  /** One of its acts is being written: every act is off. */
  busy?: boolean | undefined;
  /** That write's failure, at the end of the acts. */
  failed?: string | undefined;
};

/**
 * One card, notice or unreadable source folded into a line of the conversation (Main:532-545, M2/M4/M6): its words
 * and a quiet toggle; open, its small card with the facts and the row's acts. A row that would open a card no
 * longer in the card slot keeps its toggle, off, with the reason.
 */
export function FoldRow({ row, open, onToggle, onAct, busy = false, failed = '' }: FoldRowProps) {
  const shown = row.opens !== 'card' && open;
  const toggleOff = row.opens === 'card' && !row.openable;
  const acts = row.acts ?? [];
  /* the one row that waits for you stands out (polish 121-178 第 5 包, review WI-4): the warm 需要你决定 icon and words;
     notices, closed and answered cards stay quiet, each with its own icon (the rail's and the strip's) */
  const waits = row.opens === 'card';
  return (
    <>
      <div className={'plan-line' + (waits ? ' is-waits' : '')}>
        <Icon name={row.kind === 'notice' ? 'notice' : 'decide'} size="sm" />
        {waits ? <span className="fold-mark">要你决定</span> : null}
        <span>{row.parts === undefined ? row.text : <TextParts parts={row.parts} />}</span>
        {row.openable || row.opens === 'card' ? (
          <Button kind="text" busy={toggleOff} aria-expanded={shown} onClick={onToggle}
            title={toggleOff ? '这张卡现在不在卡位里，去“需要你决定”页看' : ''}>
            {row.opens === 'card' ? '打开' : shown ? '收起' : '展开'}
          </Button>
        ) : null}
      </div>
      {shown ? (
        <section className="plan" aria-label={row.title}>
          <div className="plan-head"><span className="ttl">{row.title}</span><span className="st">{row.from}</span></div>
          <dl className="dc-facts">
            {row.facts.map((fact, index) => (
              <Fragment key={String(index) + fact.k}><dt>{fact.k}</dt><dd>{fact.v}{fact.code !== undefined ? <Code text={fact.code} /> : null}</dd></Fragment>
            ))}
          </dl>
          {acts.length > 0 ? (
            <div className="plan-foot">
              {acts.map((act) => (
                <Button key={act.kind + act.label} size="sm" kind="line" busy={busy} title={act.tip}
                  aria-disabled={act.off === 'true'} onClick={() => onAct(act)}>{act.label}</Button>
              ))}
              {failed !== '' ? <span className="tx-failed">{failed}</span> : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
