import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { LvRecord, MainRunStepStop } from '../../view-model/main.js';
import type { MemberLine } from '../../view-model/member.js';
import type { NavLine } from '../../view-model/nav.js';
import { Button } from '../Button/index.js';
import { ConfirmCard, useConfirmFocus } from '../ConfirmCard/index.js';
import { HoverCard, useHoverCard } from '../HoverCard/index.js';
import type { Density } from '../RunBlock/index.js';
import { LineComposer, type SendMode } from './LineComposer.js';
import { LineControls } from './LineControls.js';
import { LineFacts, type LineFactsProps, type LineTaskLink } from './LineFacts.js';
import { LineHead, type LineBack } from './LineHead.js';
import { LineRecord } from './LineRecord.js';
import { confirmLineOf, footOf, lineViewOf, tipCardOf, type TipKind } from './line-view.js';

export type LineViewHandlers = {
  pause(): void;
  resume(): void;
  /** The cancel card's 取消执行. */
  cancel(): void;
  requeue(): void;
  /** K3 L7: 我来处理 and its 继续. */
  hold(): void;
  releaseHold(): void;
  /** 问一问（只读） or 直接干预; resolves once the Host took it, rejects after a failure (its words go in `error`). */
  send(mode: SendMode, text: string): Promise<void>;
  /** A1: a read step's path → the auxiliary panel's file page. */
  openPath(path: string): void;
};

export type LineViewProps = {
  /** The rail's row of the open line. */
  row: NavLine;
  /** Ruling 16: the row is in the rail's archived bucket. */
  archivedBucket?: boolean | undefined;
  /** The line's read; `null` before it lands, for a branched line and after a failed read (SPEC-6). */
  line: MemberLine | null;
  branched?: boolean | undefined;
  record: LvRecord | null;
  /** 整页查看 (the line's Member page, or its Chain page for a task line). */
  pageTo: { member: string; chain: string };
  back: LineBack;
  backLabel?: string | undefined;
  backTip?: string | undefined;
  /** The 任务 fact; Main and Plan draw it as plain text (their maps do not hold every task). */
  task?: LineTaskLink | undefined;
  density: Density;
  /** One of the six control writes is in flight. */
  busy?: boolean | undefined;
  /** The send of this way is in flight. */
  sending?: SendMode | null | undefined;
  /** SPEC-9: the last write's failure, said in the composer's foot until the next write. */
  error?: string | undefined;
  /** What the foot says after a 直接干预 was taken (a finished Goal's follow-up note), or ''. */
  receipt?: string | undefined;
  onTogglePanel?: (() => void) | undefined;
  /** Member's own buttons after the controls, its notes under the record, its confirm card in the dock (it takes the
   * composer's place while given; the cancel card goes first). */
  extraActions?: ReactNode;
  notes?: readonly string[] | undefined;
  dockSlot?: ReactNode;
  /** Member: the head's own tabs and menu (对话 / 轨迹, 显示档位), before 整页查看. */
  headExtra?: ReactNode;
  /** Member: what the centre shows instead of the record (轨迹, an earlier record viewed in the middle). */
  body?: ReactNode;
  /** Member: drawn first in the record (the continuation brief). */
  recordTop?: ReactNode;
  /** Member: the hover cards of the 状态 fact (what a waiting line waits for) and of the 任务 fact (the claimed plan). */
  factCards?: { state?: FactCard | null | undefined; task?: FactCard | null | undefined } | undefined;
  /** Member: facts after 状态 (职责, 负责范围), as its old head drew them. */
  leadFacts?: LineFactsProps['leadFacts'];
  on: LineViewHandlers;
};

export type FactCard = { name: string; lead?: string | undefined; word: string; rows: ReadonlyArray<{ k: string; v: string }> };

/** A window 760px tall or less (the audit's short windows: 1024×600, 1280×720, 1366×768). */
const SHORT = '(max-height: 760px)';
const subscribeShort = (change: () => void) => {
  const list = window.matchMedia(SHORT);
  list.addEventListener('change', change);
  return () => list.removeEventListener('change', change);
};
const useShortWindow = () => useSyncExternalStore(subscribeShort, () => window.matchMedia(SHORT).matches);

/**
 * The one line view (shared components §5, ruling 13: Main = Plan's copy, used by Main, Plan, Decide and Member): the
 * head, the facts and controls, the record, and the composer — or, in its place, the cancel card.
 */
export function LineView(props: LineViewProps) {
  const { row, line, record, density, on, busy = false, error = '', receipt = '' } = props;
  const view = useMemo(() => lineViewOf({ row, archivedBucket: props.archivedBucket === true, line,
    branched: props.branched === true, record }), [row, props.archivedBucket, line, props.branched, record]);
  const hover = useHoverCard();
  const tip = hover.openId as TipKind | null;
  /* a short window folds the facts to one line until the person opens them (polish 121-178, occ-09) */
  const short = useShortWindow();
  const [fold, setFold] = useState<boolean | null>(null);
  const folded = fold ?? short;
  const focus = useConfirmFocus();
  const [confirming, setConfirming] = useState(false);
  const [mode, setMode] = useState<SendMode>('ask');
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [taken, setTaken] = useState(false);
  const shownMode: SendMode = view.ended ? 'ask' : mode;
  const ask = shownMode === 'ask';
  /* SPEC-5 (A36): the card opens on the read's own cancel control, also for a line paused at its safe point. */
  const confirmShown = confirming && line !== null && line.canCancel;
  /* a fact's card opens under it, the controls' under their right end, the composer's ways above the mode row */
  const card = (kinds: readonly TipKind[], side: 'below' | 'below-end' | 'above') => {
    if (tip === null || !kinds.includes(tip)) return null;
    const c = tipCardOf(tip, view, ask);
    return <HoverCard name={c.name} state={{ word: c.word, tx: 'tx-plain', tail: '' }} rows={c.rows} hint={c.hint} placement={{ kind: 'anchor', side }} />;
  };
  const openConfirm = (opener: HTMLElement) => {
    focus.opened({ currentTarget: opener });
    setConfirming(true);
  };
  const onStop = (stop: MainRunStepStop, _failKey: string, opener: HTMLElement) => {
    /* A8: a Work command's 停止 is this line's own cancel card, so 取消执行 stays the one controls/submit path. */
    if (stop.kind === 'run') openConfirm(opener);
  };
  const send = (way: SendMode, text: string) => {
    setTaken(false);
    return on.send(way, text).then(() => setTaken(way === 'act'));
  };
  const lineId = row.key.projectId + '/' + row.key.sessionId;
  const factCard = (id: 'state' | 'task') => {
    const c = props.factCards?.[id];
    if (hover.openId !== id || !c) return null;
    return <HoverCard name={c.name} lead={c.lead} state={{ word: c.word, tx: 'tx-plain', tail: '' }} rows={c.rows} placement={{ kind: 'anchor', side: 'below' }} />;
  };
  return (
    <>
      <LineHead name={view.name} sub={view.sub} back={props.back} backLabel={props.backLabel ?? '回到主对话'}
        backTip={props.backTip ?? '回到 秘书（主对话）'} pageTo={props.pageTo[view.page]} page={view.page} onTogglePanel={props.onTogglePanel}
        extra={props.headExtra} />
      <section className={'lv-mh' + (folded ? ' is-folded' : '')} aria-label="工作线信息与控制">
        <LineFacts view={view} task={props.task ?? { kind: 'plain', tip: '' }} arriveCard={card(['arrive'], 'below')} bindArrive={hover.bind('arrive')}
          stateCard={props.factCards?.state ? { card: factCard('state'), bind: hover.bind('state') } : null}
          taskCard={props.factCards?.task ? { card: factCard('task'), bind: hover.bind('task') } : null} leadFacts={props.leadFacts} />
        <LineControls controls={view.controls} busy={busy} bind={hover.bind} card={card(['pause', 'resume', 'cancel', 'requeue'], 'below-end')}
          cancelRef={focus.openerRef} extra={props.extraActions}
          on={{ pause: on.pause, resume: on.resume, requeue: on.requeue, hold: on.hold, releaseHold: on.releaseHold,
            askCancel: (event) => openConfirm(event.currentTarget) }} />
        <Button kind="icon" size="xs" className="lv-fold" icon={folded ? 'chevDown' : 'chevUp'} aria-expanded={!folded}
          aria-label={folded ? '展开工作线信息' : '收起工作线信息'} title={folded ? '展开工作线信息' : '收成一行：状态 · 任务 · 尝试'}
          onClick={() => setFold(!folded)} />
      </section>
      {props.body ?? (
        <LineRecord banner={view.banner} top={props.recordTop} items={view.items} notes={props.notes} density={density}
          isOpen={(key, byDefault) => opened[key] ?? byDefault} toggle={(key, open) => setOpened((was) => ({ ...was, [key]: !open }))}
          onOpenPath={on.openPath} onStop={onStop} />
      )}
      <div className="dock">
        <div className="dock-col">
          {confirmShown && line !== null ? (
            <ConfirmCard label="确认取消这次执行" title="取消这次执行？" lines={[confirmLineOf(line)]} keep={{ label: '不取消' }}
              go={{ label: '取消执行' }} focus={focus} onKeep={() => setConfirming(false)}
              onGo={() => { setConfirming(false); on.cancel(); }} />
          ) : props.dockSlot}
          {confirmShown || props.dockSlot ? null : (
            <LineComposer lineId={lineId} name={view.name} mode={shownMode} onMode={setMode} actOff={view.actOff} ended={view.ended}
              canSend={line !== null} sending={props.sending === shownMode} bind={hover.bind} card={card(['ask', 'act'], 'above')}
              foot={error || (taken && !ask && receipt) || footOf(view, ask)} onSend={send} />
          )}
        </div>
      </div>
    </>
  );
}
