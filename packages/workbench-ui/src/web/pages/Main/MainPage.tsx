/**
 * 主对话 (`/workbench/main?goal=&lineProject=&lineSession=`, spec Main.md; rulings 4, 10, 16). The rail picks the Goal
 * and opens lines; the centre is the Goal's conversation and its dock, or the open line's view; the right panel is
 * the maps, files, commands and Diff. What is on screen is in the address (ruling 4, replaced, not pushed): the Goal
 * and the open line. A line the rail no longer lists falls back to the conversation. Two one-time entries: `?review=1`
 * opens the Goal's node review card once and leaves the address; `#flow=<noteId>` opens the architecture map with its
 * semantic layer on that flow, on each arrival (also while Main stays mounted beside the big pane; the big pane's own
 * architecture opens it there). A jump to a map the big pane shows selects in the big pane (`Jump`). The page state of
 * the Goal on screen is `useGoalLocal` (local.ts); the draft, its quotes and the node review receipts outlive a Goal
 * switch and live here.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useCoreQuery } from '../../api/hooks.js';
import { AppShell, useDensity, usePanel, type BigPaneSlot, type PanelState } from '../../components/AppShell/index.js';
import {
  AuxPanelContainer, useAuxState, type AuxQuotes, type AuxState, type AuxTabContent, type AuxTabKey,
} from '../../components/AuxPanel/index.js';
import { CARD_DETAIL_TAB, CardDetailPane, useCardDetailTab } from '../../components/DecisionCard/index.js';
import type { Density } from '../../components/DensityMenu/index.js';
import { LineViewContainer } from '../../components/LineView/index.js';
import { useMapNodes } from '../../components/MapThumb/index.js';
import { MapNodeDetail } from '../../components/NodeDetail/index.js';
import { RailContainer, useNav } from '../../components/Rail/index.js';
import { useArchivedLines } from '../../components/Rail/queries.js';
import { TextParts } from '../../components/Text/index.js';
import { decideHrefOf, settingsHrefOf } from '../../hrefs.js';
import { finishTree, type MapSource } from '../../maps/tree.js';
import { cardCountOf, rowDetailOf } from '../../view-model/decide.js';
import { catalogArchTree } from '../../view-model/goals.js';
import { adaptNav, type LineKey, type NavData, type NavLine } from '../../view-model/nav.js';
import { useGoalLocal, type GoalLocal, type GoalLocalPatch } from './local.js';
import { cardRowsOf, cardSquareOf, slotRowOf, type CardSlotPage } from './MainCardSlot.js';
import { MainDock, type MainDraft, type MainQuote } from './MainDock.js';
import { MainHead } from './MainHead.js';
import { ArchMapTab, TaskMapTab, useTaskTree, type MapAsk, type MapWire } from './MainMap.js';
import { MainThread } from './MainThread.js';
import { SnapshotReader, useMainRead, type MainRead } from './queries.js';

const PANEL_LABEL = '辅助区：任务图、架构图、文件、命令与 Diff';
const NO_ASK: MapAsk = { task: null, conf: null, sem: false, flow: null };

const lineKeyOf = (params: URLSearchParams): LineKey | null => {
  const projectId = params.get('lineProject') ?? '';
  const sessionId = params.get('lineSession') ?? '';
  return projectId === '' || sessionId === '' ? null : { projectId, sessionId };
};
const sameKey = (line: NavLine, key: LineKey) => line.key.projectId === key.projectId && line.key.sessionId === key.sessionId;

/** A jump to a map (P3b ①, polish 121-178 第 3 包): while the big pane shows that map the jump selects there through its
 * address (`there`; null when the big pane reads the arrival itself, as `#flow=`) and the panes stay as they are; else
 * the panel shows that map's tab and `here` selects in it. */
type Jump = (map: 'task' | 'arch', panel: PanelState, there: Record<string, string | null> | null, here: () => void) => void;

/** The draft of the main conversation and its quotes (§5: kept across a Goal switch and an open line). */
function useMainDraft(): MainDraft & { add(quote: Omit<MainQuote, 'id'>): void } {
  const [text, setText] = useState('');
  const [quotes, setQuotes] = useState<MainQuote[]>([]);
  const [held, setHeld] = useState<readonly string[]>([]);
  const next = useRef(0);
  /* after the card that hid it has gone and the composer is back (Main `_focusInput`) */
  const focus = useCallback(() => { setTimeout(() => document.getElementById('composer-input')?.focus(), 0); }, []);
  return useMemo(() => ({
    text, setText, quotes, held, setHeld, focus,
    clearIf: (sent: string) => setText((was) => (was === sent ? '' : was)),
    removeQuote: (id: string) => setQuotes((was) => was.filter((quote) => quote.id !== id)),
    dropQuotes: (ids: readonly string[]) => setQuotes((was) => was.filter((quote) => !ids.includes(quote.id))),
    add: (quote: Omit<MainQuote, 'id'>) => { next.current += 1; setQuotes((was) => [...was, { ...quote, id: 'q' + String(next.current) }]); },
  }), [text, quotes, held, focus]);
}

/** Main; `big` is the task map's or the architecture's page beside the conversation (`pages/workbench.tsx`). */
export function MainPage({ big }: { big?: BigPaneSlot | undefined } = {}) {
  const [params, setParams] = useSearchParams();
  const { pathname, search, hash, key: arrival } = useLocation();
  const goalParam = params.get('goal') || null;
  const lineKey = lineKeyOf(params);
  const [density, setDensity] = useDensity();
  const [snapshot, setSnapshot] = useState<{ value: unknown; failed: boolean } | null>(null);
  const [nodeGoal, setNodeGoal] = useState<string | null>(null);
  const [reports, setReports] = useState<Readonly<Record<string, readonly { text: string; at: number }[]>>>({});
  const [ask, setAskState] = useState<MapAsk>(NO_ASK);
  const setAsk = useCallback((change: Partial<MapAsk>) => setAskState((was) => ({ ...was, ...change })), []);
  /* `#flow=` (B9-M3): each arrival on it (the navigation's key) turns the semantic layer on with that flow; the panel
     shows its architecture tab (MainPanel) */
  const flow = new URLSearchParams(hash.replace(/^#/, '')).get('flow') || null;
  const flowArrival = flow === null ? null : arrival;
  useEffect(() => { if (flow !== null) setAsk({ sem: true, flow }); }, [flowArrival, flow, setAsk]);
  const chosen = useNav('main', goalParam).data?.selectedGoalId ?? null;
  const shownGoal = goalParam ?? chosen;
  const [local, patch] = useGoalLocal(shownGoal);
  const read = useMainRead({ goalParam, wantedPages: local.pages, foldOpen: local.foldOpen, lineKey, snapshot, nodeGoal,
    settingsHref: settingsHrefOf(pathname, search) });
  const aux = useAuxState();
  const draft = useMainDraft();
  const navigate = useNavigate();

  const goTo = useCallback((change: Record<string, string | null>) => setParams((was) => {
    const next = new URLSearchParams(was);
    for (const [name, value] of Object.entries(change)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    return next;
  }, { replace: true }), [setParams]);
  const closeLine = useCallback(() => goTo({ lineProject: null, lineSession: null }), [goTo]);
  const openLine = useCallback((line: NavLine) => goTo(line.synth ? { lineProject: null, lineSession: null }
    : { lineProject: line.key.projectId, lineSession: line.key.sessionId }), [goTo]);
  /* §2.9: a Goal pick keeps the draft, leaves the line and shows that Goal; the big pane opens fresh on it, so the
     last Goal's task, node, level and link leave the address (the view stays) */
  const pickGoal = useCallback((goalId: string) => goTo({ goal: goalId, lineProject: null, lineSession: null,
    task: null, node: null, level: null, sem: null }), [goTo]);
  const bigMap = big?.map ?? null;
  const { pick } = aux;
  const jump = useCallback<Jump>((map, panel, there, here) => {
    if (bigMap === map) {
      if (there !== null) goTo(there);
      return;
    }
    panel.show();
    pick(map);
    here();
  }, [bigMap, goTo, pick]);
  /* `?review=1` (Decide's node review row, Main:2111-2134): the first read leaves the address without it; the first
     queue that answers opens this Goal's node review card, once. A Goal without one opens nothing. */
  const review = useRef(params.get('review') === '1');
  const hasData = read.data !== null;
  const decisions = read.data?.decisions ?? null;
  useEffect(() => {
    if (review.current && hasData && params.get('review') !== null) goTo({ review: null });
  }, [hasData, params, goTo]);
  useEffect(() => {
    if (!review.current || decisions === null) return;
    review.current = false;
    const row = cardRowsOf(decisions).find((entry) => entry.card?.source.kind === 'node_review' && entry.goalId === decisions.nav.selectedGoalId);
    if (row !== undefined) patch({ card: row.key, facts: false });
  }, [decisions, patch]);

  /* The inbox rows open the first card of their kind here; with no card to place (M7: only unreadable sources), the
     需要你决定 row goes to the page that says which source could not be read. */
  const rows = cardRowsOf(decisions);
  const openKind = (level: 'decide' | 'notice') => () => {
    const row = rows.find((entry) => entry.level === level);
    if (row === undefined) {
      if (level === 'decide' && read.nav?.inbox.hasDecide === true) void navigate(decideHrefOf(read.nav.selectedGoalId, true));
      return;
    }
    closeLine();
    patch({ card: row.key, facts: false });
  };
  /* The strip's 对话 count while the conversation is folded away (layout 121-176): its new rows and the cards waiting
     for you here, the Goal bar's 需要你决定 (this Goal's 要决定 cards, MainDock A06); none before the first read. */
  const shownGoalId = read.nav?.selectedGoalId ?? null;
  const tally = read.data === null ? undefined : { messages: read.data.conversation.length,
    waiting: cardCountOf(rows.filter((entry) => entry.level === 'decide' && entry.goalId === shownGoalId)) };
  /* polish 121-178 第 4 包 (decision 37: Decide's card, another way in): the slot's card's 详情 is the pane's 详情 tab while
     the panes are beside the page; else the card opens it in place */
  const slotRow = lineKey !== null ? null : slotRowOf(rows, local);
  const slotDetail = slotRow === null || decisions === null ? null : rowDetailOf(slotRow, decisions);
  const { reopen } = useCardDetailTab(aux, slotDetail === null ? null : slotRow!.key);

  const report = useMemo(() => ({
    add: (goalId: string, text: string) => setReports((was) => ({ ...was, [goalId]: [...(was[goalId] ?? []), { text, at: Date.now() }] })),
    drop: (goalId: string, text: string) => setReports((was) => {
      const list = [...(was[goalId] ?? [])];
      const at = list.findLastIndex((entry) => entry.text === text);
      if (at >= 0) list.splice(at, 1);
      return { ...was, [goalId]: list };
    }),
  }), []);

  return (
    <>
      <AppShell page="main" panelLabel={PANEL_LABEL} centreTally={tally} panes={{ recent: aux.panes.recent }} big={big}
        panel={<MainPanel aux={aux} nav={read.nav} bigMap={bigMap} jump={jump} ask={ask} setAsk={setAsk} draft={draft} lineOpen={lineKey !== null} flowArrival={flowArrival}
          detail={slotRow === null || slotDetail === null ? null : (
            <CardDetailPane key={slotRow.key} sq={cardSquareOf(slotRow)} tip={slotRow.view?.title ?? slotRow.label}
              title={slotRow.view === null && slotRow.parts !== undefined ? <TextParts parts={slotRow.parts} /> : slotRow.view?.title ?? slotRow.label}
              rows={slotDetail.rows} goal={slotDetail.goal} />
          )}
          askAbout={(label, square) => {
            closeLine();
            patch({ ask: { cardKey: null, label, square }, card: null, facts: false, editingRound: null });
            draft.focus();
          }} />}
        rail={<RailContainer page="main" goalId={goalParam} keepOrder pickGoal={pickGoal} pickLine={openLine}
          openInbox={{ decide: openKind('decide'), notice: openKind('notice') }}
          currentLineId={lineKey === null ? null : lineKey.projectId + '/' + lineKey.sessionId} />}
        centre={<MainCentre read={read} local={local} patch={patch} goalParam={goalParam} lineKey={lineKey}
          density={density} onDensity={(level) => { setDensity(level); patch({ runOpen: {} }); }}
          openLine={openLine} closeLine={closeLine} aux={aux} draft={draft} reports={reports[shownGoal ?? ''] ?? []}
          report={report} setAsk={setAsk} jump={jump} setNodeGoal={setNodeGoal} reopenDetail={reopen} />} />
      {read.wantsSnapshot ? <SnapshotReader onRead={setSnapshot} /> : null}
    </>
  );
}

/** The right panel (Main:1376-2029): only the open tab reads, and nothing while the panel is hidden. The maps share
 * their hovers, pins and levels; a node page (新标签打开) shows that node's detail. */
function MainPanel({ aux, nav, bigMap, jump, ask, setAsk, draft, lineOpen, askAbout, flowArrival, detail }: {
  aux: AuxState; nav: NavData | null; bigMap: 'task' | 'arch' | null; jump: Jump; ask: MapAsk; setAsk(change: Partial<MapAsk>): void;
  draft: ReturnType<typeof useMainDraft>; lineOpen: boolean; askAbout(label: string, square: string): void; flowArrival: string | null;
  /** The slot's card's 详情, its tab's page (polish 121-178 第 4 包). */
  detail: ReactNode;
}) {
  const panel = usePanel();
  const nodes = useMapNodes();
  const flowSeen = useRef<string | null>(null);
  /* `#flow=` (B9-M3): the architecture tab with the semantic layer, once per arrival; the big pane's architecture
     opens the flow itself */
  useEffect(() => {
    if (flowArrival === null || flowArrival === flowSeen.current) return;
    flowSeen.current = flowArrival;
    jump('arch', panel, null, () => undefined);
  }, [flowArrival, jump, panel]);
  const quotes: AuxQuotes = {
    total: draft.quotes.length, ofFile: (path) => draft.quotes.filter((quote) => quote.path === path).length, add: draft.add,
  };
  if (!panel.shown) return null;
  const scope = nav?.scope ?? null;
  if (nav === null || scope === null) return <AuxPanelContainer aux={aux} scope={scope} panel={panel} quotes={quotes} />;
  /* decision 33: 在对话里问 puts the node in the composer as a reference; with a line open it goes back to the main
     conversation first, so it says 在主对话里问 */
  const wire: MapWire = {
    nodes, scope,
    lead: (det) => [{ label: lineOpen ? '在主对话里问' : '在对话里问', onGo: () => askAbout(det.name + '，' + det.word + det.why, 'sq z8 ' + (det.sq.split(' ').pop() ?? '')) }],
    open: {
      file: aux.openFile, dir: aux.revealDir, diff: aux.openDiff, tab: (kind, id, name) => aux.openNodePage({ key: 'n:' + kind + ':' + id, name }),
      task: (id) => jump('task', panel, { task: id }, () => setAsk({ task: id })),
    },
  };
  /* each pane's map or node page (layout 121-176: both maps can be open side by side) */
  const content = (key: AuxTabKey): AuxTabContent => {
    if (key === 'task') return { map: <TaskMapTab nav={nav} ask={ask} onSelect={(task) => setAsk({ task })} wire={wire} big={bigMap === 'task'} /> };
    if (key === 'arch') return { map: <ArchMapTab nav={nav} scope={scope} ask={ask} setAsk={setAsk} wire={wire} big={bigMap === 'arch'} /> };
    if (key === CARD_DETAIL_TAB.key) return { detail };
    const node = /^n:(task|arch):(.+)$/.exec(key);
    return node === null ? {} : {
      detail: <MainNodePage nav={nav} wire={wire} kind={node[1] as 'task' | 'arch'} id={node[2]!}
        onArch={(id) => jump('arch', panel, { node: id, level: null }, () => nodes.setAsel(id))} />,
    };
  };
  /* the map the big pane shows is not shown again in a pane by default (polish 121-178 package 3) */
  return <AuxPanelContainer aux={aux} scope={scope} panel={panel} quotes={quotes} content={content} yieldTo={bigMap} />;
}

/** A node page (新标签打开): the node's detail from its tree, without the map's actions or pins (READS-4: its own
 * map's reads). A node it names opens on its map. */
function MainNodePage({ nav, wire, kind, id, onArch }: { nav: NavData; wire: MapWire; kind: 'task' | 'arch'; id: string; onArch(id: string): void }) {
  const tasks = useTaskTree(nav);
  const read = useCoreQuery<unknown>(kind === 'arch' ? wire.scope : null, 'architecture/read', { selection: { kind: 'current' } });
  const arch = useMemo(() => {
    const raw = read.data === undefined ? null : catalogArchTree(read.data, nav.projectName, nav.tasks as Parameters<typeof catalogArchTree>[2], null);
    return raw === null ? null : finishTree<MapSource>(raw, 'file');
  }, [read.data, nav.projectName, nav.tasks]);
  const goal = nav.selectedGoalId;
  const look = { st: nav.selectedDisplay?.st ?? 'pending', word: nav.selectedDisplay?.word ?? '状态未读' };
  const none = () => undefined;
  return (
    <MapNodeDetail page="Main" scope={wire.scope} kind={kind} id={id} tasks={tasks} arch={arch} map={null} lead={wire.lead}
      goal={goal === null ? null : { id: goal, look, graph: nav.tasks, objective: nav.goals.find((g) => g.goalId === goal)?.objective }}
      on={{ select: (k, to) => (k === 'task' ? wire.open.task(to) : onArch(to)), relOver: none, openFile: wire.open.file, openDir: wire.open.dir,
        openDiff: wire.open.diff, enter: none, tab: none, pin: none, unpin: none, close: none }} />
  );
}

type CentreProps = {
  read: MainRead;
  local: GoalLocal;
  patch(change: GoalLocalPatch): void;
  goalParam: string | null;
  lineKey: LineKey | null;
  density: Density;
  onDensity(level: Density): void;
  openLine(line: NavLine): void;
  closeLine(): void;
  aux: AuxState;
  draft: ReturnType<typeof useMainDraft>;
  reports: readonly { text: string; at: number }[];
  report: CardSlotPage['report'];
  setAsk(change: Partial<MapAsk>): void;
  jump: Jump;
  setNodeGoal(goalId: string | null): void;
  reopenDetail: (() => void) | null;
};

/** The centre: the open line's view when the rail lists that line (open or archived), else the conversation. */
function MainCentre(props: CentreProps) {
  const panel = usePanel();
  const openPath = (path: string) => { panel.show(); props.aux.openFile(path); };
  const nav = props.read.nav;
  const conversation = <MainConversation {...props} />;
  if (props.lineKey === null || nav === null || nav.scope === null) return conversation;
  if (nav.lines.some((line) => sameKey(line, props.lineKey!))) {
    return <MainLine nav={nav} lineKey={props.lineKey} density={props.density} closeLine={props.closeLine} openPath={openPath} />;
  }
  return <ArchivedLine goalParam={props.goalParam} nav={nav} lineKey={props.lineKey} fallback={conversation}
    density={props.density} closeLine={props.closeLine} openPath={openPath} />;
}

type LineProps = { nav: NavData; lineKey: LineKey; density: Density; closeLine(): void; openPath(path: string): void };

function MainLine({ nav, lineKey, density, closeLine, openPath }: LineProps) {
  const panel = usePanel();
  return <LineViewContainer scope={nav.scope!} nav={nav} lineKey={lineKey} density={density}
    back={{ kind: 'button', onBack: closeLine }} onTogglePanel={panel.toggle} onOpenPath={openPath} />;
}

/** A line not among the open ones: the archived list (the rail's own cached read, N24) says whether it is still
 * there; until it answers, or when it is gone, the conversation shows (ruling 4). */
function ArchivedLine({ fallback, goalParam, ...props }: LineProps & { goalParam: string | null; fallback: ReactNode }) {
  const navRead = useNav('main', goalParam).data;
  const archived = useArchivedLines('main', props.nav.scope!).data?.rows;
  const nav = useMemo(() => navRead && archived !== undefined
    ? adaptNav({ ...navRead.reads, archived: { rows: archived } }, navRead.selectedGoalId, navRead.scope) : null, [navRead, archived]);
  return nav !== null && nav.archived.some((line) => sameKey(line, props.lineKey)) ? <MainLine {...props} nav={nav} /> : fallback;
}

function MainConversation({ read, local, patch, goalParam, density, onDensity, openLine, aux, draft, reports, report, setAsk, jump, setNodeGoal, reopenDetail }: CentreProps) {
  const panel = usePanel();
  /* the card slot's effects keep these callbacks: the panel, the right panel's state and the big pane are read when
     they run */
  const live = useRef({ panel, aux, jump });
  live.current = { panel, aux, jump };
  const page = useMemo<CardSlotPage>(() => ({
    prefill: (text) => {
      patch({ card: null, facts: false, ask: null, editingRound: null });
      draft.setText((was) => (was.trim() === '' ? text : was));
      draft.focus();
    },
    report,
    openDiff: (path) => { live.current.panel.show(); live.current.aux.openDiff(path); },
    diffOnly: (paths) => { live.current.aux.diffOnly(paths); if (paths !== null) live.current.panel.show(); },
    locateTask: (taskId) => live.current.jump('task', live.current.panel, { task: taskId }, () => setAsk({ task: taskId, conf: null })),
    locateFiles: (paths) => live.current.jump('arch', live.current.panel, { node: paths[0] ?? null, level: null }, () => setAsk({ conf: paths })),
    onNodeGoal: setNodeGoal,
  }), [patch, draft.setText, draft.focus, report, setAsk, setNodeGoal]);
  const openPath = (path: string) => { panel.show(); aux.openFile(path); };
  const nav = read.nav;
  const goal = nav?.goals.find((entry) => entry.goalId === nav.selectedGoalId);
  const title = goal?.title ?? (nav !== null && nav.goals.length === 0 ? '还没有目标' : '');
  return (
    <>
      <MainHead title={title} goalParam={goalParam} lock={read.lock} density={density} onDensity={onDensity} />
      <MainThread read={read} local={local} patch={patch} density={density} openLine={openLine} onOpenPath={openPath} reports={reports}
        onExample={(put) => { draft.setText(put); draft.focus(); }} />
      <MainDock read={read} local={local} patch={patch} goalParam={goalParam} draft={draft} page={page} reopenDetail={reopenDetail} />
    </>
  );
}
