import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { ReadColumn, useUiScale } from '../../components/AppShell/index.js';
import { Button } from '../../components/Button/index.js';
import { AgentProse } from '../../components/Conversation/index.js';
import { TextParts } from '../../components/Text/index.js';
import { CenterHead } from '../../components/CenterHead/index.js';
import { Dock } from '../../components/Dock/index.js';
import { keyIs } from '../../components/Help/index.js';
import { Icon } from '../../components/Icon/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import type { DecideRow, DecideSection, NoticeGroup } from '../../view-model/decide.js';
import { squareOf } from './DecideDock.js';

export type QueueViewProps = {
  tab: 'open' | 'done';
  onTab(tab: 'open' | 'done'): void;
  /** 全部目标, or 目标 n · 名字 while filtered. */
  headSub: string;
  /** 只看目标 n：名字 and its clear; null without a filter. */
  filter: { label: string; onClear(): void } | null;
  /** 已处理 n: drawn only when the read has a number. */
  doneCount: number;
  mainTo: string;
  state: { kind: 'loading' } | { kind: 'error'; error: unknown; onRetry(): void } | { kind: 'shown' };
  /** 暂时读不到：… 其余照常显示。 (121-146), or ''. */
  unreadable: string;
  sections: readonly DecideSection[];
  /** The 请知悉 head with 全部标为已读 (`SeenAll`); null draws the plain head (a Goal filter, 已处理). */
  noticeHead: ReactNode;
  currentKey: string | null;
  /** `focus`: opened from the keyboard (Enter), so the card takes the focus (3a-9). */
  onPick(row: DecideRow, focus?: boolean): void;
  talk: Readonly<Record<string, ReadonlyArray<{ who: 'you' | 'sec'; text: string }>>>;
  ordOf(goalId: string | null): string;
  dock: ReactNode;
};

/* decide.css fades the thread's last 1.75rem (28 in the 13px design) */
const FADE = 28;

/** What the dock leaves above it (polish 121-178 rule 3: three rows of the queue stay in sight), measured on the queue
 * as drawn: from the column's top to the third row's foot (the head, the filter row and any section head between
 * count), and the thread's fading foot under it. The questions under the open row are that row's, not rows of the
 * queue, so their room is left out. The 13px design's px; undefined while the queue has no row. */
function useQueueKeep(thread: RefObject<HTMLDivElement | null>): number | undefined {
  const scale = useUiScale();
  const [keep, setKeep] = useState<number>();
  useLayoutEffect(() => {
    const box = thread.current;
    const rows = box?.querySelectorAll('.dq .row') ?? [];
    const third = rows[Math.min(2, rows.length - 1)];
    if (box == null || third === undefined) return;
    const talk = box.querySelector('.dq-talk');
    const before = talk !== null && (talk.compareDocumentPosition(third) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const style = before ? getComputedStyle(talk) : null;
    const aside = style === null ? 0 : talk!.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
    const foot = third.getBoundingClientRect().bottom + box.scrollTop - box.parentElement!.getBoundingClientRect().top - aside;
    setKeep(Math.ceil(foot / scale) + FADE);
  });
  return keep;
}

/** The key of a Task's folded row (3a-7), apart from its notices' own keys. */
const groupKey = (key: string) => 'g:' + key;

/** The queue view (Decide:220-520): the head with its two tabs, the rows grouped 要决定 / 请知悉 (or 已答复、待落实 / 已处理),
 * 请知悉 by Goal and Task (3a-7), the questions under the open row, and the dock where the card takes the composer's place.
 * The list is one Tab stop: ↑/↓ move through its rows without opening them, Enter opens one, Esc in the card comes back
 * to its row (3a-9, WAI-ARIA roving tabindex); the keys are the shortcut table's (`Help/keys.ts`). */
export function QueueView(props: QueueViewProps) {
  const { tab, state } = props;
  const thread = useRef<HTMLDivElement>(null);
  const keep = useQueueKeep(thread);
  const shown = state.kind === 'shown';
  const empty = shown && props.unreadable === '' && props.sections.length === 0;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  /* a folded Task opens when its row is the open card (下一条, the address) */
  const holder = props.sections.flatMap((section) => section.goals ?? []).flatMap((goal) => goal.groups)
    .find((group) => group.rows.length > 1 && group.rows.some((row) => row.key === props.currentKey));
  useEffect(() => { if (holder !== undefined) setOpen((was) => (was.has(holder.key) ? was : new Set([...was, holder.key]))); }, [holder?.key]);
  /* the rows as drawn, in order: the one Tab stop is the last focused, else the open row, else the first */
  const items = props.sections.flatMap((section) => (section.goals === undefined ? section.rows.map((row) => row.key)
    : section.goals.flatMap((goal) => goal.groups).flatMap((group) => (group.rows.length < 2 ? [group.rows[0]!.key]
      : [groupKey(group.key), ...(open.has(group.key) ? group.rows.map((row) => row.key) : [])]))));
  const stop = [active, props.currentKey].find((key) => key !== null && items.includes(key)) ?? items[0];
  const moveInList = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!keyIs('listMove', event.nativeEvent)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-nav]')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))]!.focus();
  };
  /* Esc in the open card goes back to its row */
  useEffect(() => {
    const back = (event: globalThis.KeyboardEvent) => {
      if (!keyIs('listBack', event) || event.defaultPrevented || !(event.target as Element).closest?.('.dock')) return;
      thread.current?.querySelector<HTMLElement>('.dq .row[aria-current="true"]')?.focus();
    };
    document.addEventListener('keydown', back);
    return () => document.removeEventListener('keydown', back);
  }, []);
  const nav = (key: string) => ({ 'data-nav': key, tabIndex: key === stop ? 0 : -1, onFocus: () => setActive(key) });
  const queueRow = (row: DecideRow) => {
    const on = row.key === props.currentKey;
    const talk = on ? props.talk[row.key] ?? [] : [];
    return [
      <button className={'row' + (on ? ' is-on' : '')} type="button" key={row.key} {...nav(row.key)} aria-current={on ? 'true' : undefined}
        onClick={() => props.onPick(row)} onKeyDown={(event) => { if (keyIs('listOpen', event.nativeEvent)) { event.preventDefault(); props.onPick(row, true); } }}>
        <span className="row-lead"><span className={'sq z10 s-' + squareOf(row.state)} aria-hidden="true"></span></span>
        <span className="row-main">
          <span className="row-name">{row.parts === undefined ? row.label : <TextParts parts={row.parts} />}</span>
          {row.sub !== '' ? <span className="row-sub">{row.sub}</span> : null}
        </span>
        <span className="row-meta">
          {row.tag !== null && props.filter === null ? <span className="row-tag" title={row.tag.tip}>{row.tag.text}</span> : null}
          {row.time ?? ''}
        </span>
      </button>,
      talk.length > 0 ? (
        <div className="dq-talk" role="group" aria-label="关于这一条的问答" key={row.key + ':talk'}>
          {talk.map((line, index) => (line.who === 'you'
            ? <div className="msg-user" key={index}><div className="bubble">{line.text}</div><span className="msg-time"></span></div>
            : <AgentProse key={index} text={line.text} from={'秘书（主对话），也记在目标 ' + props.ordOf(row.goalId) + ' 的对话里'} />))}
        </div>
      ) : null,
    ];
  };
  const groupOf = (group: NoticeGroup) => {
    if (group.rows.length < 2) return queueRow(group.rows[0]!);
    const on = open.has(group.key);
    const toggleTask = () => setOpen((was) => { const next = new Set(was); if (on) next.delete(group.key); else next.add(group.key); return next; });
    return [
      <button className="row is-group" type="button" key={groupKey(group.key)} {...nav(groupKey(group.key))} aria-expanded={on} onClick={toggleTask}>
        <span className="row-lead"><Icon name={on ? 'chevDown' : 'chevRight'} size="sm" /></span>
        <span className="row-main"><span className="row-name">{group.label}</span></span>
        <span className="row-meta">{group.rows[group.rows.length - 1]!.time ?? ''}</span>
      </button>,
      on ? <div className="dq-in" key={group.key + ':in'}>{group.rows.map(queueRow)}</div> : null,
    ];
  };
  return (
    <>
      <CenterHead title="需要你决定" gives="subs" subs={[{ text: props.headSub, title: props.headSub }]}
        secondary={<>
          {props.filter ? <Button size="sm" aria-label="清除筛选" title="清除筛选" onClick={props.filter.onClear}>清除筛选</Button> : null}
          <span className="sp"></span>
          <div className="tabs" role="tablist" aria-label="队列">
            <button className={'tab' + (tab === 'open' ? ' is-on' : '')} type="button" role="tab" aria-selected={tab === 'open'} onClick={() => props.onTab('open')}>待处理</button>
            <button className={'tab' + (tab === 'done' ? ' is-on' : '')} type="button" role="tab" aria-selected={tab === 'done'} onClick={() => props.onTab('done')}>
              已处理
              {props.doneCount > 0 ? <span className="t3 num">{props.doneCount}</span> : null}
            </button>
          </div>
        </>}
        more={[...(props.filter ? [{ rows: [{ label: '清除筛选', onSelect: props.filter.onClear }] }] : []),
          { label: '队列', rows: [{ label: '待处理', checked: tab === 'open', onSelect: () => props.onTab('open') },
            { label: '已处理', checked: tab === 'done', onSelect: () => props.onTab('done') }] }]}>
        <Link className="btn btn-sm" to={props.mainTo} title="回到工作台主画面"><Icon name="chevLeft" size="sm" />返回工作台</Link>
        <PanelToggle />
      </CenterHead>
      <div className="thread" ref={thread}>
        <ReadColumn className="narrow">
          <ConnectionNote />
          {props.filter ? (
            <div className="dq-filter">
              <span title={props.filter.label}>{props.filter.label}</span>
              <Button size="xs" kind="icon" icon="close" aria-label="看全部目标" title="看全部目标" onClick={props.filter.onClear} />
            </div>
          ) : null}
          {state.kind === 'loading' ? <PageLoading /> : null}
          {state.kind === 'error' ? <PageReadError error={state.error} onRetry={state.onRetry} /> : null}
          <div className="dq" onKeyDown={moveInList}>
            {props.unreadable !== '' ? <p className="empty">{props.unreadable}</p> : null}
            {props.sections.map((section) => (
              <div className="dq-sec" role="group" aria-label={section.name} key={section.name}>
                {section.level === 'notice' && props.noticeHead !== null ? props.noticeHead : <div className="dq-label"><span>{section.name}</span></div>}
                {section.goals === undefined ? section.rows.map(queueRow) : section.goals.map((goal) => [
                  section.goals!.length > 1 ? <div className="dq-goal" key={'goal:' + goal.key} title={goal.label}>{goal.label}</div> : null,
                  goal.groups.map(groupOf),
                ])}
              </div>
            ))}
            {empty && tab === 'open' ? <p className="empty">现在没有需要你处理的事。处理过的在“已处理”里。</p> : null}
            {empty && tab === 'done' ? <p className="empty">还没有处理过的事。</p> : null}
          </div>
        </ReadColumn>
      </div>
      <Dock limit={shown && props.currentKey !== null} keep={keep}>{shown ? props.dock : null}</Dock>
    </>
  );
}
