/**
 * The 需要你决定 page (`/workbench/decide?goal=&all=&tab=&card=`, Decide spec; lead rulings 1-23). The address says what
 * is shown (ruling 4: the Goal filter, the tab, the open card, the open line), written with replace; everything else
 * (a card's inputs, steps, the composer, the map's view) is this page's own state. `goal` also names the workspace, so
 * showing every Goal keeps it and writes `all=1` (`decideAddressOf`).
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { AppShell, usePanel } from '../../components/AppShell/index.js';
import { useAuxState, type AuxState } from '../../components/AuxPanel/index.js';
import { CARD_DETAIL_TAB, CardDetailPane, useCardDetailTab } from '../../components/DecisionCard/index.js';
import { LineViewContainer } from '../../components/LineView/index.js';
import { RailContainer, useNav } from '../../components/Rail/index.js';
import { TextParts } from '../../components/Text/index.js';
import { decideAddressOf, hrefOf } from '../../hrefs.js';
import { rowDetailOf, rowOfKey, type DecideRow } from '../../view-model/decide.js';
import { adaptNav, type LineKey, type NavData, type NavLine } from '../../view-model/nav.js';
import { goalLabelOf, goalNameOf } from '../../view-model/text.js';
import './decide.css';
import { DecideDock, focusOpenCard, squareOf } from './DecideDock.js';
import { DecidePanel } from './DecidePanel.js';
import { useDecideRead, type DecideTab } from './queries.js';
import { QueueView, type QueueViewProps } from './QueueView.js';
import { SeenAll } from './SeenAll.js';
import { useDecideUi, type MapUi } from './useDecideUi.js';

const sameKey = (a: LineKey, b: LineKey) => a.projectId === b.projectId && a.sessionId === b.sessionId;

/** What leaving a card resets (the boards' `{ step: null, form: {}, ask: null, facts: false }`). */
const LEAVE = { step: null, ask: null, draft: '', facts: false } as const;

export function DecidePage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { goal, filter } = decideAddressOf(params);
  const tab: DecideTab = params.get('tab') === 'done' ? 'done' : 'open';
  const cardParam = params.get('card');
  const lineProject = params.get('lineProject') ?? '';
  const lineSession = params.get('lineSession') ?? '';
  const lineKey = useMemo(() => (lineProject !== '' && lineSession !== '' ? { projectId: lineProject, sessionId: lineSession } : null),
    [lineProject, lineSession]);
  const setQuery = (patch: Readonly<Record<string, string | null>>) => setParams((was) => {
    const next = new URLSearchParams(was);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key); else next.set(key, value);
    }
    return next;
  }, { replace: true });

  const navQuery = useNav('decide', goal);
  const navRead = navQuery.data ?? null;
  const nav = useMemo(() => (navRead === null ? null : adaptNav(navRead.reads, navRead.selectedGoalId, navRead.scope)), [navRead]);
  const scope = navRead?.scope ?? null;
  const store = useDecideUi();
  const { ui, set } = store;
  const read = useDecideRead(nav, scope, tab, filter, ui.answers);
  const data = read.data;
  const aux = useAuxState('task');

  const list = useMemo(() => data?.sections.flatMap((section) => section.rows) ?? [], [data]);
  const cur = rowOfKey(list, cardParam) ?? (ui.cardClosed ? null : list[0] ?? null);
  const curKey = useRef<string | null>(null);
  curKey.current = cur?.key ?? null;
  const line = lineKey === null || nav === null ? null
    : [...nav.lines, ...nav.archived].find((row) => sameKey(row.key, lineKey)) ?? null;

  const goalOf = (goalId: string | null) => nav?.goals.find((row) => row.goalId === goalId) ?? null;
  const ordOf = (goalId: string | null) => { const ord = goalOf(goalId)?.ordinal; return ord === null || ord === undefined ? '' : String(ord); };
  const nameOf = (goalId: string | null) => goalNameOf(goalOf(goalId)?.objective ?? '');
  const goalLabelFor = (goalId: string | null, sep?: string) => { const goal = goalOf(goalId); return goal === null ? '' : goalLabelOf(goal, sep); };
  const setMap = (patch: Partial<MapUi> | ((was: MapUi) => Partial<MapUi>)) =>
    set((u) => ({ map: { ...u.map, ...(typeof patch === 'function' ? patch(u.map) : patch) } }));
  const dropConflict = () => setMap({ conf: null });

  /* polish 121-178 第 4 包: the open card's 详情 is the pane's 详情 tab while the panes are beside the page; a card
     opened from the map leaves the map in front (`quiet`) */
  const cardDetailFor = (row: DecideRow | null) => (row === null || data === null ? null : rowDetailOf(row, data));
  const shownDetail = line === null ? cardDetailFor(cur) : null;
  const quiet = useRef(false);
  const { beside, reopen } = useCardDetailTab(aux, shownDetail === null ? null : cur!.key, quiet);

  /** The maps follow the opened card: its Task on 任务图, or the files a conflict card names on 架构图; with the panes
   * beside the page that map's tab comes up, then the card's 详情 over it. */
  const mapCardFor = (row: DecideRow) => {
    const view = row.view;
    const files = (view?.facts.find((fact) => fact.k === '重叠文件')?.files ?? []).map((file) => file.path);
    /* a card's map starts at its whole tree; another Goal's map keeps none of this one's pins (Decide `mapFor`) */
    const fresh = (goalId: string | null) => (was: MapUi): Partial<MapUi> => ({ drill: null, aroot: null, hover: null, relHover: null,
      ...(was.goal !== goalId ? { pins: [] } : {}) });
    if (view?.taskRef) {
      const ref = view.taskRef;
      setMap((was) => ({ ...fresh(ref.goalId)(was), goal: ref.goalId, sel: ref.taskId, conf: null }));
      if (beside) aux.pick('task');
    } else if (view !== null && files.length > 0) {
      const goalId = row.goalId ?? (view.goalId || null);
      setMap((was) => ({ ...fresh(goalId)(was), goal: goalId, sel: null, conf: { for: row.key, files }, scope: 'work' }));
      if (beside) aux.pick('arch');
    } else dropConflict();
    if (beside && cardDetailFor(row) !== null) aux.keepPage(CARD_DETAIL_TAB, true, true);
  };
  /* 3a-9: a card opened from the keyboard or by 下一条, or the next one after a write, takes the focus when it shows;
     leaving the card for another tab, filter or Goal, a card the map opens, or an answer handed to 已处理 drops that
     (wave-2 B10; a closed card leaves an empty dock, which spends it on nothing) */
  const focusCard = useRef(false);
  const openRow = (row: DecideRow, focus = false) => {
    /* 121-45: a node review card is the main conversation's card. */
    if (row.reviewHref !== undefined) { navigate(hrefOf('main', { goal: row.goalId, review: '1' })); return; }
    if (focus && row.key === cur?.key) focusOpenCard(); else focusCard.current = focus;
    setQuery({ card: row.key });
    set({ cardClosed: false, ...LEAVE });
    mapCardFor(row);
  };
  const leaveCard = (patch: Readonly<Record<string, string | null>>) => {
    focusCard.current = false;
    setQuery({ card: null, ...patch });
    set((u) => ({ cardClosed: false, ...LEAVE, map: { ...u.map, conf: null } }));
  };
  const showOpenTab = () => { leaveCard({ tab: null }); set({ ruleAsk: null, retry: null }); };
  const closeLine = () => setQuery({ lineProject: null, lineSession: null });
  const inbox = (level: 'decide' | 'notice') => () => {
    const first = level === 'notice' && tab === 'open' && filter === null ? list.find((row) => row.level === 'notice') ?? null : null;
    leaveCard({ tab: null, all: '1', lineProject: null, lineSession: null, card: first?.key ?? null });
  };

  /* An approved release card: once the fresh 已处理 read has it, offer 以后这类都这样吗 (A3), or go back to 待处理. */
  useEffect(() => {
    if (ui.ruleAsk === null || tab !== 'done' || data === null || data.tab !== 'done' || !read.settled) return;
    const row = data.history.find((entry) => entry.key === ui.ruleAsk);
    const rule = row?.view?.saveRule ?? null;
    if (row !== undefined && rule !== null && !rule.stored) {
      set({ ruleAsk: null, facts: false, step: { key: 'saveRule', for: row.key, recover: null,
        form: { ruleScope: rule.goalId === null ? 'project' : 'goal', fromAnswer: true } } });
      setQuery({ card: row.key });
    } else if (ui.retry === null) showOpenTab();
    else set({ ruleAsk: null });
  });

  const queueState: QueueViewProps['state'] = navQuery.error !== null && navRead === null
    ? { kind: 'error', error: navQuery.error, onRetry: () => { void navQuery.refetch(); } }
    : navQuery.isPending || read.loading ? { kind: 'loading' }
      : read.error !== null ? { kind: 'error', error: read.error, onRetry: read.retry } : { kind: 'shown' };
  const unreadable = data !== null && data.unreadable.length > 0 ? '暂时读不到：' + data.unreadable.join('、') + '。其余照常显示。' : '';
  const closeCard = () => { setQuery({ card: null }); set((u) => ({ cardClosed: true, ...LEAVE, map: { ...u.map, conf: null } })); };
  /* A Goal-filtered page's token cannot mark notices (the Host takes it only from the main read), so 全部标为已读 is not
     drawn there (ruling 9). */
  const noticeHead = tab === 'open' && filter === null && data !== null && scope !== null
    ? <SeenAll data={data} scope={scope} onDone={() => { if (cur?.level === 'notice') closeCard(); }} /> : null;
  const queue = (
    <QueueView tab={tab} onTab={(next) => { if (next === 'open') showOpenTab(); else leaveCard({ tab: 'done' }); }}
      headSub={filter !== null ? goalLabelFor(filter) : '全部目标'}
      filter={filter === null ? null : { label: '只看' + goalLabelFor(filter, '：'), onClear: () => leaveCard({ all: '1' }) }}
      doneCount={data?.doneTotal ?? 0} mainTo={hrefOf('main', { goal: nav?.selectedGoalId ?? null })} state={queueState}
      unreadable={unreadable} sections={data?.sections ?? []} noticeHead={noticeHead} currentKey={cur?.key ?? null} onPick={openRow}
      talk={ui.talk} ordOf={ordOf}
      dock={data === null || scope === null ? null : (
        <DecideDock key={cur?.key ?? ''} data={data} scope={scope} list={list} cur={cur} tab={tab} store={store}
          ordOf={ordOf} nameOf={nameOf} openRow={openRow} showOpenTab={showOpenTab} mainHref={hrefOf('main', { goal: nav?.selectedGoalId ?? null })}
          closeCard={closeCard}
          toDone={(cardKey) => { focusCard.current = false; setQuery({ tab: 'done', card: cardKey }); }} isCurrent={(key) => curKey.current === key}
          showMap={(panelTab, patch) => { setMap(patch); aux.pick(panelTab); }} lineOpen={line !== null}
          detail={{ inPane: beside, goal: shownDetail?.goal ?? '', reopen }} focus={focusCard} />
      )} />
  );
  const openRecover = (item: { itemNo: number; path: string; source: string }) =>
    set({ step: { key: 'recover', for: cur!.key, form: {}, recover: { itemNo: item.itemNo, path: item.path, source: item.source } }, facts: false });

  return (
    <AppShell page="decide" panelLabel="辅助区" panes={{ recent: aux.panes.recent }}
      rail={<RailContainer page="decide" goalId={filter} navGoalId={goal} linkGoalId={nav?.selectedGoalId ?? goal} currentLineId={line?.id ?? null}
        inboxCurrent={tab === 'open' && filter === null && line === null}
        pickGoal={(id) => (id === filter ? leaveCard({ all: '1' }) : leaveCard({ goal: id, all: null, tab: null }))}
        pickLine={(row: NavLine) => { setQuery({ lineProject: row.key.projectId, lineSession: row.key.sessionId }); set({ ...LEAVE }); }}
        openInbox={{ decide: inbox('decide'), notice: inbox('notice') }} />}
      centre={line !== null && nav !== null && scope !== null
        ? <DecideLine nav={nav} scope={scope} lineKey={line.key} aux={aux} onBack={closeLine} />
        : queue}
      panel={<DecidePanel aux={aux} scope={scope} nav={nav} graphs={data?.plans ?? {}} map={ui.map} setMap={setMap}
        detail={shownDetail === null || cur === null ? null : (
          <CardDetailPane key={cur.key} sq={'sq z8 s-' + squareOf(cur.state)} tip={cur.view?.title ?? cur.label}
            title={cur.view === null && cur.parts !== undefined ? <TextParts parts={cur.parts} /> : cur.view?.title ?? cur.label}
            rows={shownDetail.rows} goal={shownDetail.goal} onRecover={openRecover} />
        )}
        cardFor={(goalId, taskId) => {
          /* Decide `itemOfTask`/`withItem`: the open queue's card on this task of the map's Goal; opening it leaves the map
             as it is (a node review card is Main's, so it is not offered here) */
          const row = tab !== 'open' || line !== null ? undefined
            : list.find((entry) => entry.reviewHref === undefined && entry.view?.taskRef?.taskId === taskId && entry.view.taskRef.goalId === goalId);
          return row === undefined ? null : () => {
            quiet.current = row.key !== cur?.key;
            focusCard.current = false;
            setQuery({ card: row.key });
            set((u) => ({ cardClosed: false, ...LEAVE, map: { ...u.map, conf: null } }));
          };
        }} />} />
  );
}

/** Ruling 13: the one line view, with this page's way back; a read step's path opens in the right panel. */
function DecideLine({ nav, scope, lineKey, aux, onBack }: { nav: NavData; scope: CoreScope;
  lineKey: LineKey; aux: AuxState; onBack(): void }): ReactNode {
  const panel = usePanel();
  return (
    <LineViewContainer scope={scope} nav={nav} lineKey={lineKey} density="标准" back={{ kind: 'button', onBack }}
      backLabel="回到需要你决定" backTip="回到“需要你决定”的队列" onTogglePanel={panel.toggle}
      onOpenPath={(path) => { panel.show(); aux.openFile(path); }} />
  );
}
