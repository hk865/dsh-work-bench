import { useMemo, useState, type ReactNode } from 'react';
import type { ArchitectureWorkScopeV1 } from '@dsh-workbench/workbench-contracts/architecture-search';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { pageTextOf } from '../../api/error-text.js';
import { useCoreQueries, useCoreQuery } from '../../api/hooks.js';
import { usePanel } from '../../components/AppShell/index.js';
import { AuxPanelContainer, type AuxState, type AuxTabContent, type AuxTabKey } from '../../components/AuxPanel/index.js';
import { Crumbs } from '../../components/Crumbs/index.js';
import { CARD_DETAIL_TAB } from '../../components/DecisionCard/index.js';
import { HoverCard, type HoverCardProps } from '../../components/HoverCard/index.js';
import { DetailUnder } from '../../components/MapFrame/index.js';
import { thumbLegendOf } from '../../components/MapLegend/index.js';
import { conflictRows, MapSearch, MapSearchResults } from '../../components/MapSearch/index.js';
import {
  archCardOf, detailIdOf, mapCardOf, MapThumb, pickNode, pinOpens, relLineOf, taskCardOf, usePanZoom, useTaskModules, withoutPin, withPin,
  type MapLook, type MapPick, type MapPin,
} from '../../components/MapThumb/index.js';
import { MapToolbar } from '../../components/MapToolbar/index.js';
import { MapNodeDetail, type MapNodeDetailProps } from '../../components/NodeDetail/index.js';
import { ScopeSwitch, workNoteOf } from '../../components/ScopeSwitch/index.js';
import { hrefOf } from '../../hrefs.js';
import { flatOutline } from '../../maps/flat-outline.js';
import { flatTree } from '../../maps/flat-tree.js';
import { focusOutline, focusTree } from '../../maps/focus-tree.js';
import type { MapRow } from '../../maps/rows.js';
import { sqClassOf } from '../../maps/state.js';
import { thumbBar, thumbLayout, thumbOffset, thumbViewport, type ThumbLayout, type ThumbPan } from '../../maps/thumb.js';
import { crumbsOf, finishTree, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import { catalogArchTree, goalTaskTree } from '../../view-model/aux-panel.js';
import type { TaskGraph } from '@dsh-workbench/workbench-contracts/task-graph';
import type { NavData } from '../../view-model/nav.js';
import { archMapOf, taskMapOf } from './panel-map.js';
import type { MapUi } from './useDecideUi.js';

const VIEWS = [{ value: 'tree' as const, label: '树' }, { value: 'outline' as const, label: '大纲' }];
type Kind = MapPin['kind'];

export type DecidePanelProps = {
  aux: AuxState;
  scope: CoreScope | null;
  nav: NavData | null;
  /** The Task graphs the queue read already has, by Goal. */
  graphs: Readonly<Record<string, unknown>>;
  map: MapUi;
  setMap(patch: Partial<MapUi> | ((was: MapUi) => Partial<MapUi>)): void;
  /** The open queue's card on a task of the map's Goal (Decide `itemOfTask`): a click on the task opens it, and the
   * detail offers 打开决定卡. Null when there is none, on 已处理, or with a line open. */
  cardFor(goalId: string | null, taskId: string): (() => void) | null;
  /** The open card's 详情, its tab's page (polish 121-178 第 4 包); null with no card or nothing to show. */
  detail: ReactNode;
};

/**
 * The right panel (Decide:861-1249): the shared tab strip and tool tabs, with this page's 任务图 and 架构图. The map
 * follows the open card (its Goal and Task, or the files a conflict lit); a hidden panel reads nothing (D16). A node
 * page (新标签打开) shows that node's detail; the 详情 tab, the open card's 详情.
 */
export function DecidePanel(props: DecidePanelProps) {
  const panel = usePanel();
  const { aux, scope } = props;
  /* each pane's map, or a node page (layout 121-176: both maps can be open side by side) */
  const content = !panel.shown || scope === null ? undefined : (key: AuxTabKey): AuxTabContent => {
    if (key === 'task' || key === 'arch') return { map: key === 'task' ? <TaskTab {...props} scope={scope} /> : <ArchTab {...props} scope={scope} /> };
    if (key === CARD_DETAIL_TAB.key) return { detail: props.detail };
    const node = /^n:(task|arch):(.+)$/.exec(key);
    return node === null ? {} : { detail: <NodePage {...props} scope={scope} kind={node[1] as Kind} id={node[2]!} /> };
  };
  return <AuxPanelContainer aux={aux} scope={panel.shown ? scope : null} panel={panel} quotes={null} content={content} />;
}

/** The selected Goal's graph: the navigation's or the queue's when they have it, else its own read. */
function useGraph(props: DecidePanelProps & { scope: CoreScope }, goalId: string | null): { graph: TaskGraph | null; error: unknown; ready: boolean } {
  const known = goalId === null ? true : goalId === props.nav?.selectedGoalId || Object.hasOwn(props.graphs, goalId);
  const read = useCoreQueries<TaskGraph | null>('tasks/query', known ? [] : [{ scope: props.scope,
    input: { goalRef: { aggregateType: 'Goal', projectId: props.scope.projectId, goalId } } }], { orNull: true })[0];
  if (goalId === null) return { graph: null, error: null, ready: true };
  if (goalId === props.nav?.selectedGoalId) return { graph: props.nav.tasks, error: null, ready: true };
  if (Object.hasOwn(props.graphs, goalId)) return { graph: (props.graphs[goalId] ?? null) as TaskGraph | null, error: null, ready: true };
  return { graph: read?.data ?? null, error: read?.error ?? null, ready: read?.data !== undefined };
}

/** The map's Goal (the open card's, else the navigation's) and its task tree. */
function useTaskTree(props: DecidePanelProps & { scope: CoreScope }) {
  const goalId = props.map.goal ?? props.nav?.selectedGoalId ?? null;
  const goal = props.nav?.goals.find((row) => row.goalId === goalId) ?? null;
  const graph = useGraph(props, goalId);
  const tree = useMemo(() => {
    const raw = goal === null || graph.graph === null ? null : goalTaskTree({ id: goal.goalId, name: goal.title, ordinal: goal.ordinal }, graph.graph);
    return raw === null ? null : finishTree(raw, 'task') as MapTree;
  }, [goal, graph.graph]);
  const look: MapLook = { st: goal?.st ?? 'pending', word: goal?.word ?? '状态未读' };
  return { goalId, goal, graph, tree, look };
}

type Shown<S extends MapSource> = { tree: MapTree<S>; rows: MapRow<S>[]; outline: boolean; focus: boolean; pans: boolean; layout: ReturnType<typeof thumbLayout<S>> | null };
type Overlay = (layout: ThumbLayout<MapSource>, at: { x: number; y: number }) => { card: HoverCardProps | null; rel: { d: string; head: string } | null };

function MapBody<S extends MapSource>({ shown, on, sel, open, note, crumbs, overlay }: {
  shown: Shown<S> | null; sel: string | null; open: Readonly<Record<string, boolean>>; note: string | null; crumbs: ReactNode;
  overlay: Overlay;
  on: { pick(row: MapRow, square?: Parameters<ReturnType<typeof pickNode>>[1]): void; back(): void; pin(id: string, opens: string[]): void;
    tab(id: string, name: string): void; hover(id: string | null): void };
}) {
  const [pan, setPan] = useState<ThumbPan | null>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const layout = shown?.layout ?? null;
  const vp = thumbViewport(box === null ? null : { ...box, det: false }, { hasDetail: false });
  const at = layout === null ? { x: 0, y: 0, canPan: false, cls: 'tp-view' } : thumbOffset(layout, pan, sel, vp);
  const panZoom = usePanZoom({ pans: layout?.pans ?? false, canPan: at.canPan, at, size: { width: layout?.width ?? 0, height: layout?.height ?? 0 },
    onPan: (x, y) => setPan({ x, y, at: sel }), onMeasure: setBox });
  const bar = layout === null || shown === null ? null : { ...thumbBar(layout, at, sel, open, shown.tree), onBack: () => { setPan(null); on.back(); } };
  const rows = shown?.rows ?? [];
  const shownOver = layout === null ? null : overlay(layout as unknown as ThumbLayout<MapSource>, at);
  return (
    <div className="pbody">
      {crumbs}
      <MapThumb rows={rows} treeClass={'tree ' + (shown?.outline ? 'g-outline outline' : 'g-tree') + (shown?.focus ? ' focus' : '')}
        view={at} pan={layout?.pans ? panZoom : undefined} bar={bar} rel={shownOver?.rel ?? null}
        card={shownOver?.card ? <HoverCard {...shownOver.card} /> : null}
        on={{ pick: on.pick, pin: (id) => on.pin(id, pinOpens(rows, id)), tab: on.tab, hover: on.hover }} />
      {note !== null ? <p className="pnote">{note}</p> : null}
    </div>
  );
}

/** The level a map was entered at (进入这一层) as crumbs back up; none at the whole tree. */
function LevelCrumbs({ tree, root, onGo }: { tree: MapTree; root: MapNode; onGo(id: string | null): void }) {
  if (root === tree.root) return null;
  const items = crumbsOf(tree, root.id);
  return <Crumbs items={items.map((c, i) => ({ label: c.name, current: i === items.length - 1, onGo: () => onGo(c === tree.root ? null : c.id) }))} />;
}

function qrowsOf<S extends MapSource>(tree: MapTree<S>, hits: readonly string[], sq: (n: MapNode<S>) => string, go: (id: string) => void) {
  return hits.slice(0, 6).map((id) => {
    const n = tree.byId.get(id)!;
    return { key: id, name: n.name, sq: 'sq z8 ' + sq(n), path: crumbsOf(tree, n.parent ?? id).filter((c) => c.parent !== null).map((c) => c.name).join(' / '),
      onGo: () => go(id) };
  });
}

/** The map's own moves for the detail and the rows: a selection, a pin, a level, a node page (Decide `go`, `pinIt`). */
function mapMoves(props: DecidePanelProps, kind: Kind) {
  const { setMap, aux } = props;
  const selKey = kind === 'task' ? 'sel' : 'asel';
  const openKey = kind === 'task' ? 'open' : 'aopen';
  const select = (id: string | null) => setMap({ [selKey]: id, hover: null, relHover: null });
  return {
    select,
    write: (pick: MapPick) => setMap({ ...(pick.open ? { [openKey]: pick.open } : {}), ...(pick.sel !== undefined ? { [selKey]: pick.sel } : {}), hover: null, relHover: null }),
    pin: (id: string, opens: readonly string[]) => setMap((was) => ({ pins: withPin(was.pins, kind, id), [selKey]: id, hover: null,
      [openKey]: { ...was[openKey], ...Object.fromEntries(opens.map((k) => [k, true])) } })),
    tab: (id: string, name: string) => { setMap({ hover: null }); aux.openNodePage({ key: 'n:' + kind + ':' + id, name }); },
    hover: (id: string | null) => setMap({ hover: id }),
    enter: (id: string | null) => setMap(kind === 'task' ? { drill: id, hover: null } : { aroot: id, asel: null, hover: null }),
    detail: (close: () => void): MapNodeDetailProps['on'] => ({
      select: (k, id) => {
        if (k !== kind) aux.pick(k);
        setMap({ [k === 'task' ? 'sel' : 'asel']: id, hover: null, relHover: null });
      },
      relOver: (id) => setMap({ relHover: id }),
      openFile: aux.openFile, openDir: aux.revealDir, openDiff: aux.openDiff,
      enter: (_k, id) => setMap(kind === 'task' ? { drill: id, hover: null } : { aroot: id, asel: null, hover: null }),
      tab: (k, id, name) => aux.openNodePage({ key: 'n:' + k + ':' + id, name }),
      pin: (k, id) => setMap((was) => ({ pins: withPin(was.pins, k, id), [selKey]: id, hover: null })),
      unpin: (k, id) => setMap((was) => ({ pins: withoutPin(was.pins, k, id) })),
      close,
    }),
  };
}

/** 打开决定卡 first when the task has a card in the queue (Decide `detVals`, data mode). */
const leadOf = (props: DecidePanelProps, kind: Kind, id: string): MapNodeDetailProps['lead'] => () => {
  const open = kind === 'task' ? props.cardFor(props.map.goal ?? props.nav?.selectedGoalId ?? null, id) : null;
  return open === null ? [] : [{ label: '打开决定卡', onGo: open }];
};

function TaskTab(props: DecidePanelProps & { scope: CoreScope }) {
  const { map, setMap, nav } = props;
  const { goalId, goal, graph, tree, look } = useTaskTree(props);
  const moduleOf = useTaskModules('Decide', props.scope, goalId, tree !== null);
  const shown = useMemo(() => {
    if (tree === null) return null;
    const built = taskMapOf(tree, map, look.st);
    const layout = thumbLayout({ map: 'task', view: map.view, rows: built.options, userOpen: map.open });
    return { built, shown: { tree, rows: layout.flat.rows, outline: map.view === 'outline', focus: layout.flat.focus, pans: layout.pans, layout } };
  }, [tree, map, look.st]);
  const hits = shown?.built.hits ?? [];
  const moves = mapMoves(props, 'task');
  const root = shown?.built.options.root ?? null;
  const sel = shown?.built.options.sel ?? null;
  const note = graph.error !== null ? pageTextOf(graph.error)
    : shown !== null && root === tree?.root && tree.root.kids.length === 0 && shown.built.q === '' ? '这个目标还没有采用的计划'
      : shown?.built.q ? (hits.length > 0 ? String(hits.length) + ' 个' : root !== tree?.root ? '本层没有匹配' : '没有匹配') : null;
  const detId = tree === null ? null : detailIdOf(sel, map.pins, 'task', (id) => tree.byId.has(id));
  /* a click that selects a task with a card in the queue opens that card too (Decide `withItem`) */
  const cardOf = (id: string) => props.cardFor(goalId, id);
  const pickAndOpen = (pick: MapPick) => { moves.write(pick); if (pick.sel) cardOf(pick.sel)?.(); };
  return (
    <>
      <MapToolbar view={map.view} views={VIEWS} onView={(view) => setMap({ view })}
        search={<MapSearch placeholder="查找任务" value={map.q} note={note} onChange={(q) => setMap({ q })}
          onEnter={() => { if (hits[0] !== undefined) moves.select(hits[0]); }} clearable={map.q.trim() !== ''} onClear={() => setMap({ q: '' })} />}
        legend={{ on: map.legend, onToggle: () => setMap((was) => ({ legend: !was.legend })), body: thumbLegendOf('task') }}
        fullPageTo={hrefOf('tasks', { goal: goalId })} />
      {shown !== null && tree !== null && shown.built.q !== '' ? (
        <MapSearchResults rows={qrowsOf(tree, hits, (n) => (n.kids.length > 0 ? 's-' + n.worstAll : sqClassOf(n.st)), moves.select)}
          more={hits.length > 6 ? '其余 ' + String(hits.length - 6) + ' 个在图里保持高亮' : ''} />
      ) : null}
      <MapBody shown={shown?.shown ?? null} sel={sel} open={map.open} note={null}
        crumbs={tree !== null && root !== null ? <LevelCrumbs tree={tree} root={root} onGo={moves.enter} /> : null}
        overlay={(layout, at) => (tree === null ? { card: null, rel: null } : {
          card: mapCardOf({ layout, at, tree, hover: map.hover, sel, body: (n) => taskCardOf(tree, n, look, moduleOf), opensCard: (id) => cardOf(id) !== null }),
          rel: relLineOf(layout, tree, sel, map.relHover, map.view === 'outline') })}
        on={{ pick: pickNode(sel, map.open, pickAndOpen, (key) => setMap((was) => ({ fold: { ...was.fold, [key]: true } }))),
          back: () => setMap({ open: {} }), pin: moves.pin, tab: moves.tab, hover: moves.hover }} />
      {detId !== null && tree !== null && root !== null && goal !== null ? (
        <DetailUnder page="decide">{(fold) => (
          <MapNodeDetail page="Decide" scope={props.scope} kind="task" id={detId} tasks={tree} goal={{ id: goal.goalId, look, graph: graph.graph, objective: goal.objective }}
            map={{ root: root.id, pins: map.pins, selected: detId === sel }} lead={leadOf(props, 'task', detId)} fold={fold}
            on={moves.detail(() => setMap((was) => ({ sel: null, relHover: null, pins: withoutPin(was.pins, 'task', detId) })))} />
        )}</DetailUnder>
      ) : null}
    </>
  );
}

type ArchRead = { catalog: unknown } | null;

/** The architecture tree of the panel: 当前工作 reads the work scope; null until the reads answer. */
function useArchTree(props: DecidePanelProps & { scope: CoreScope }, graph: TaskGraph | null, workOnly: boolean, on = true) {
  const { scope } = props;
  const arch = useCoreQueries<ArchRead>('architecture/read', on ? [{ scope, input: { selection: { kind: 'current' } } }] : [], { orNull: true })[0]
    ?? { data: undefined, error: null };
  const work = useCoreQuery<ArchitectureWorkScopeV1>(scope, 'architecture/work-scope', {}, { enabled: on && workOnly });
  const workSet = useMemo(() => (workOnly && work.data !== undefined ? new Set(work.data.files.map((file) => file.path)) : null), [workOnly, work.data]);
  const tree = useMemo(() => {
    if (arch.data === undefined || (workOnly && work.data === undefined)) return null;
    const raw = catalogArchTree(arch.data, props.nav?.projectName ?? '', graph, workSet);
    return raw === null ? null : finishTree(raw, 'file') as MapTree;
  }, [arch.data, work.data, workOnly, workSet, graph, props.nav?.projectName]);
  return { arch, work, workSet, tree };
}

function ArchTab(props: DecidePanelProps & { scope: CoreScope }) {
  const { map, setMap, nav } = props;
  const { graph, tree: tasks } = useTaskTree(props);
  const lit = map.conf !== null && map.conf.files.length > 0;
  const workOnly = map.scope !== 'all' && !lit;
  const { arch, work, workSet, tree } = useArchTree(props, graph.graph, workOnly);
  const panelWidth = 480;
  const shown = useMemo(() => {
    if (tree === null) return null;
    const built = archMapOf(tree, map, workSet, panelWidth);
    const outline = map.aview === 'outline';
    const flat = built.focus ? (outline ? focusOutline(built.options) : focusTree(built.options))
      : outline ? flatOutline(built.options) : flatTree(built.options);
    const layout = thumbLayout({ map: 'arch', view: outline ? 'outline' : 'tree', rows: built.options, flat, userOpen: map.aopen });
    return { built, shown: { tree, rows: layout.flat.rows, outline, focus: flat.focus, pans: false, layout } };
  }, [tree, map, workSet]);
  const hits = shown?.built.hits ?? [];
  const moves = mapMoves(props, 'arch');
  const failed = arch.error ?? work.error;
  const built = shown?.built ?? null;
  const root = built?.options.root ?? null;
  const sel = built?.options.sel ?? null;
  const conf = lit && tree !== null ? conflictRows(map.conf!.files, (path) => tree.byId.has(path)) : null;
  const note = failed !== null && arch.data === undefined ? pageTextOf(failed)
    : conf !== null ? conf.note
      : arch.data === null ? '还没有采纳的架构'
        : built?.q ? (hits.length > 0 ? String(hits.length) + ' 个' : root !== tree?.root ? '本层没有匹配' : '没有匹配') : null;
  const empty = built !== null && built.focus && built.nWork === 0 && sel === null && hits.length === 0;
  const detId = tree === null ? null : detailIdOf(sel, map.pins, 'arch', (id) => tree.byId.has(id));
  return (
    <>
      <MapToolbar view={map.aview} views={VIEWS} onView={(aview) => setMap({ aview })}
        search={<MapSearch placeholder="查找模块或文件" value={map.aq} note={note} onChange={(aq) => setMap({ aq, conf: null })}
          onEnter={() => { if (hits[0] !== undefined) moves.select(hits[0]); }} clearable={map.aq.trim() !== '' || lit} onClear={() => setMap({ aq: '', conf: null })} />}
        legend={{ on: map.legend, onToggle: () => setMap((was) => ({ legend: !was.legend })), body: thumbLegendOf('arch', built?.focus === true) }} />
      {shown !== null && tree !== null && (built?.q !== '' || lit) ? (
        <MapSearchResults rows={[...qrowsOf(tree, hits, (n) => (n.kids.length > 0 ? 's-' + n.worstAll : sqClassOf(n.st)), moves.select),
          ...conf?.off ?? []]}
          more={hits.length > 6 ? '其余 ' + String(hits.length - 6) + ' 个在图里保持高亮' : ''} />
      ) : null}
      <ScopeSwitch value={map.scope} onChange={(value) => setMap({ scope: value, ...(value === 'work' ? { conf: null } : {}) })}
        note={built !== null && tree !== null && built.focus && !lit && work.data !== undefined && work.data.counts.files > 0 ? workNoteOf(work.data, (path) => tree.byId.has(path)) : null}
        archTo={hrefOf('architecture', { goal: nav?.selectedGoalId ?? null })} />
      <MapBody shown={shown?.shown ?? null} sel={sel} open={map.aopen} note={empty ? '现在没有执行中、需要你决定或失败的任务在改文件。切到“全部”看整棵树。' : null}
        crumbs={tree !== null && root !== null ? <LevelCrumbs tree={tree} root={root} onGo={moves.enter} /> : null}
        overlay={(layout, at) => (tree === null ? { card: null, rel: null }
          : { card: mapCardOf({ layout, at, tree, hover: map.hover, sel, body: (n) => archCardOf(tree, tasks, n) }), rel: null })}
        on={{ pick: pickNode(sel, map.aopen, moves.write, (key) => setMap((was) => ({ fold: { ...was.fold, [key]: true } }))),
          back: () => setMap({ aopen: {} }), pin: moves.pin, tab: moves.tab, hover: moves.hover }} />
      {detId !== null && tree !== null && root !== null ? (
        <DetailUnder page="decide">{(fold) => (
          <MapNodeDetail page="Decide" scope={props.scope} kind="arch" id={detId} tasks={tasks} arch={tree} goal={null}
            map={{ root: root.id, pins: map.pins, selected: detId === sel }} lead={leadOf(props, 'arch', detId)} fold={fold}
            on={moves.detail(() => setMap((was) => ({ asel: null, relHover: null, pins: withoutPin(was.pins, 'arch', detId) })))} />
        )}</DetailUnder>
      ) : null}
    </>
  );
}

/** A node page (新标签打开): the node's detail from its tree, without the map's actions or pins. */
function NodePage(props: DecidePanelProps & { scope: CoreScope; kind: Kind; id: string }) {
  const { goal, graph, tree: tasks, look } = useTaskTree(props);
  const { tree: arch } = useArchTree(props, graph.graph, false, props.kind === 'arch');
  const moves = mapMoves(props, props.kind);
  return (
    <MapNodeDetail page="Decide" scope={props.scope} kind={props.kind} id={props.id} tasks={tasks} arch={arch} map={null}
      goal={goal === null ? null : { id: goal.goalId, look, graph: graph.graph }} lead={leadOf(props, props.kind, props.id)} on={moves.detail(() => undefined)} />
  );
}
