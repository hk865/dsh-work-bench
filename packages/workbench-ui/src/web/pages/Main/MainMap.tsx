import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { ArchitectureWorkScopeV1 } from '@dsh-workbench/workbench-contracts/architecture-search';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { RouteError } from '../../api/client.js';
import { pageTextOf } from '../../api/error-text.js';
import { useCoreQuery, usePageQuery } from '../../api/hooks.js';
import { Button } from '../../components/Button/index.js';
import { Crumbs } from '../../components/Crumbs/index.js';
import { HoverCard, type HoverCardProps } from '../../components/HoverCard/index.js';
import { Icon } from '../../components/Icon/index.js';
import { DetailUnder } from '../../components/MapFrame/index.js';
import { thumbLegendOf } from '../../components/MapLegend/index.js';
import { conflictRows, MapSearch, MapSearchResults } from '../../components/MapSearch/index.js';
import {
  archCardOf, countLine, detailIdOf, mapCardOf, MapThumb, pickNode, pinOpens, relatedOf, relLineOf, STATE_WORDS, taskCardOf, usePanZoom,
  useTaskModules, type MapLook, type MapNodes, type MapPick, type TreeRowHandlers,
} from '../../components/MapThumb/index.js';
import { MapToolbar } from '../../components/MapToolbar/index.js';
import { MapNodeDetail, type MapNodeDetailProps } from '../../components/NodeDetail/index.js';
import { ScopeSwitch, workNoteOf } from '../../components/ScopeSwitch/index.js';
import { Tip } from '../../components/Tip/index.js';
import type { SegOption } from '../../components/Seg/index.js';
import { hrefOf, lineQueryOf } from '../../hrefs.js';
import { flatOutline } from '../../maps/flat-outline.js';
import { flatTree } from '../../maps/flat-tree.js';
import { focusOutline, focusTree } from '../../maps/focus-tree.js';
import { posMap } from '../../maps/positions.js';
import { archRestLine } from '../../maps/rest-line.js';
import type { FlatMap, MapRowOptions, SquareMode } from '../../maps/rows.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { thumbBar, thumbLayout, thumbOffset, type ThumbLayout, type ThumbPan } from '../../maps/thumb.js';
import { crumbsOf, findUnder, finishTree, isUnder, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import {
  adaptArchSemantics, type ArchFlowRow, type ArchLinkRow, type ArchSemanticData, type ArchSemanticEnd,
} from '../../view-model/arch-overview.js';
import { catalogArchTree, goalTaskTree } from '../../view-model/goals.js';
import type { NavData } from '../../view-model/nav.js';
import { flowMarks, readSemanticPages } from './semantic.js';

/** What the page asks of the maps: the selected task (a card's 在任务图里看), the conflict files a card lights, and
 * the semantic layer with its flow (`#flow=`). */
export type MapAsk = { task: string | null; conf: string[] | null; sem: boolean; flow: string | null };

type Kind = 'task' | 'arch';
/** What the right panel gives both maps: the hovers, pins and levels (`useMapNodes`), the detail's first actions, and
 * where a node opens elsewhere (a file page, 文件 at a folder, the Diff, its own tab, a task on 任务图). */
export type MapWire = {
  nodes: MapNodes;
  scope: CoreScope;
  lead: MapNodeDetailProps['lead'];
  open: { file(path: string): void; dir(path: string): void; diff(path: string): void; tab(kind: Kind, id: string, name: string): void; task(id: string): void };
};

/** The ancestors of the selection and of up to 12 hits open (Main `taskView`/`archView` `upOpen`). */
function forcedOpen(tree: MapTree, root: MapNode, sel: string | null, hits: readonly string[]): Set<string> {
  const forced = new Set<string>();
  const up = (id: string) => {
    let n = tree.byId.get(tree.byId.get(id)?.parent ?? '') ?? null;
    while (n !== null) { forced.add(n.id); if (n === root) break; n = tree.byId.get(n.parent ?? '') ?? null; }
  };
  if (sel !== null) up(sel);
  if (hits.length > 0 && hits.length <= 12) hits.forEach(up);
  return forced;
}

type ThumbOn = Omit<TreeRowHandlers, 'pin'> & { pin(id: string, opens: string[]): void };
type Overlay = (layout: ThumbLayout<MapSource>, at: { x: number; y: number }) => { card: HoverCardProps | null; rel: { d: string; head: string } | null };
type ThumbProps = { tree: MapTree; map: Kind; view: 'tree' | 'outline'; rows: MapRowOptions; flat?: FlatMap | undefined;
  open: Record<string, boolean>; sel: string | null; focus?: boolean | undefined; on: ThumbOn; onBack(): void;
  semOf?: ((id: string) => string) | undefined; arcs?: ReadonlyArray<{ d: string; head: string; cls: string }> | undefined; overlay: Overlay };

/** The panning thumbnail (Main `tpThumb`): layout, the person's pan, the line above it and 回到起点, the hover card
 * and the dependency line. */
function Thumb({ tree, map, view, rows, flat, open, sel, focus, on, onBack, semOf, arcs, overlay }: ThumbProps) {
  const [pan, setPan] = useState<ThumbPan | null>(null);
  const [box, setBox] = useState({ w: 448, h: 520 });
  const layout = thumbLayout({ map, view, rows, ...(flat ? { flat } : {}), userOpen: open, viewW: box.w, viewH: box.h });
  const at = thumbOffset(layout, pan, sel, box);
  const handlers = usePanZoom({ pans: layout.pans, canPan: at.canPan, at, size: layout, onPan: (x, y) => setPan({ x, y, at: sel }), onMeasure: setBox });
  const bar = thumbBar(layout, at, sel, open, tree);
  const shown = overlay(layout, at);
  return (
    <MapThumb rows={layout.flat.rows} treeClass={'tree ' + (view === 'outline' ? 'g-outline outline' : 'g-tree') + (layout.flat.focus || focus ? ' focus' : '')}
      view={at} pan={handlers} bar={{ ...bar, onBack: () => { setPan(null); onBack(); } }} semOf={semOf} arcs={arcs} rel={shown.rel}
      card={shown.card !== null ? <HoverCard {...shown.card} /> : null}
      on={{ ...on, pin: (id) => on.pin(id, pinOpens(layout.flat.rows, id)) }} />
  );
}

/** The level a map was entered at (进入这一层) as crumbs back up; none at the whole tree. */
function LevelCrumbs({ tree, root, onGo }: { tree: MapTree; root: MapNode; onGo(id: string | null): void }) {
  if (root === tree.root) return null;
  const items = crumbsOf(tree, root.id);
  return <Crumbs items={items.map((c, i) => ({ label: c.name, current: i === items.length - 1, onGo: () => onGo(c === tree.root ? null : c.id) }))} />;
}

/** The detail's moves that stay on this map; a move to the other map goes through the panel. */
function detailOn(wire: MapWire, kind: Kind, select: (id: string | null) => void, enter: (id: string) => void): MapNodeDetailProps['on'] {
  const { nodes, open } = wire;
  return {
    select: (k, id) => (k === kind ? select(id) : open.task(id)), relOver: nodes.setRelHover,
    openFile: open.file, openDir: open.dir, openDiff: open.diff, tab: open.tab,
    enter: (_k, id) => { nodes.setHover(null); enter(id); },
    pin: (k, id) => { nodes.pin(k, id); select(id); }, unpin: nodes.unpin,
    close: () => undefined,
  };
}

/** The big pane's address from the conversation: this Goal, and the line open in it (lead ruling 12-01). */
function useBigTo(route: 'tasks' | 'architecture', goalId: string | null | undefined): string {
  const [params] = useSearchParams();
  return hrefOf(route, { goal: goalId, ...lineQueryOf(params) });
}

/** The 任务图 tab (Main:1420-1852, `taskView`): the Goal's adopted plan as a tree or an outline, the search and 整页查看,
 * the hover card, 固定, 新标签打开, 进入这一层, a relation's line and the node detail. */
export function TaskMapTab({ nav, ask, onSelect, wire, big = false }: {
  nav: NavData; ask: MapAsk; onSelect(taskId: string | null): void; wire: MapWire;
  /** The big pane beside the conversation shows this map: no 在大窗格里打开 (polish 121-178 package 3). */
  big?: boolean;
}) {
  const goal = nav.goals.find((entry) => entry.goalId === nav.selectedGoalId) ?? null;
  const [view, setView] = useState<'tree' | 'outline'>('tree');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [fold, setFold] = useState<Record<string, boolean>>({});
  const [legend, setLegend] = useState(false);
  const tree = useTaskTree(nav);
  const moduleOf = useTaskModules('Main', wire.scope, goal?.goalId ?? null, tree !== null);
  const bigTo = useBigTo('tasks', nav.selectedGoalId);
  if (tree === null) {
    /* §7: with no Goal at all the search says 还没有目标, as the head does; the empty map says how it comes, with no
       legend or big pane for it */
    return (
      <>
        <MapToolbar<View> view={view} views={VIEWS} onView={setView}
          search={<MapSearch placeholder="查找任务" value={q} note={nav.goals.length === 0 ? '还没有目标' : null} onChange={setQ}
            clearable={false} onClear={() => setQ('')} onEnter={() => undefined} />} />
        <div className="pbody">{TASK_EMPTY.map((line) => <p key={line} className="pnote">{line}</p>)}</div>
      </>
    );
  }
  const { nodes } = wire;
  const look: MapLook = { st: nav.selectedDisplay?.st ?? 'pending', word: nav.selectedDisplay?.word ?? '状态未读' };
  /* 进入这一层 holds while the selection is under it (a card may select a task elsewhere) */
  const drilled = nodes.drill.task === null ? null : tree.byId.get(nodes.drill.task) ?? null;
  const root = drilled !== null && (ask.task === null || isUnder(tree, ask.task, drilled.id)) ? drilled : tree.root;
  const sel = ask.task !== null && tree.byId.has(ask.task) && isUnder(tree, ask.task, root.id) ? ask.task : null;
  const query = q.trim();
  const hits = query === '' ? [] : findUnder(root, (n) => n.name.includes(query));
  const forced = forcedOpen(tree, root, sel, hits);
  const rows: MapRowOptions = {
    tree, root, sel, hits, rel: relatedOf(tree, sel), fold, unit: '项',
    isOpen: (n: MapNode) => n === root || forced.has(n.id) || (open[n.id] ?? (view === 'outline' ? n.hasAct : false)),
    sqOf: (n: MapNode, mode: SquareMode) => taskSquare(n, mode, look.st),
    tip: (n: MapNode) => n.name + '，' + (n.kids.length ? countLine(n, 'task') : (STATE_WORDS[n.st] ?? n.st) + (n.why ? '：' + n.why : '')),
    label: (n: MapNode) => (n.kind === 'goal' ? { a: String(n.sat) + '/' + String(n.leaves) + ' 已满足', b: '' }
      : n.kids.length ? { a: String(n.sat) + '/' + String(n.leaves), b: '' } : { a: '', b: '' }),
  };
  const select = (id: string | null) => {
    if (id !== null && nodes.drill.task !== null && !isUnder(tree, id, nodes.drill.task)) nodes.enter('task', null);
    nodes.setHover(null); nodes.setRelHover(null);
    onSelect(id);
  };
  const write = (pick: MapPick) => { if (pick.open) setOpen(pick.open); if (pick.sel !== undefined) select(pick.sel); };
  /* SPEC-12a: a Goal without an adopted plan says so beside the search */
  const note = root.kids.length === 0 && root === tree.root ? '这个目标还没有采用的计划'
    : query === '' ? null : hits.length === 0 ? (root === tree.root ? '没有匹配' : '本层没有匹配') : String(hits.length) + ' 个';
  const detId = detailIdOf(sel, nodes.pins, 'task', (id) => tree.byId.has(id));
  const on = detailOn(wire, 'task', select, (id) => nodes.enter('task', id));
  return (
    <>
      <MapToolbar<View> view={view} views={VIEWS} onView={setView} legend={{ on: legend, onToggle: () => setLegend(!legend), body: thumbLegendOf('task') }}
        fullPageTo={big ? null : bigTo}
        search={<MapSearch placeholder="查找任务" value={q} note={note} onChange={setQ} clearable={query !== ''} onClear={() => setQ('')}
          onEnter={() => { if (hits[0] !== undefined) select(hits[0]); }} />} />
      <MapSearchResults more={hits.length > 6 ? '其余 ' + String(hits.length - 6) + ' 个在图里保持高亮' : ''}
        rows={hits.slice(0, 6).map((id) => searchRow(tree, root, id, (n) => taskSquare(n, 'collapsed', look.st), () => select(id)))} />
      <div className="pbody">
        <LevelCrumbs tree={tree} root={root} onGo={(id) => { nodes.setHover(null); nodes.enter('task', id); }} />
        <Thumb tree={tree} map="task" view={view} rows={rows} open={open} sel={sel} onBack={() => { setOpen({}); setFold({}); }}
          overlay={(layout, at) => ({ card: mapCardOf({ layout, at, tree, hover: nodes.hover, sel, body: (n) => taskCardOf(tree, n, look, moduleOf) }),
            rel: relLineOf(layout, tree, sel, nodes.relHover, view === 'outline') })}
          on={{
            pick: pickNode(sel, open, write, (key) => setFold((was) => ({ ...was, [key]: true }))),
            pin: (id, opens) => { nodes.pin('task', id); setOpen((was) => ({ ...was, ...Object.fromEntries(opens.map((k) => [k, true])) })); select(id); },
            tab: (id, name) => { nodes.setHover(null); wire.open.tab('task', id, name); }, hover: nodes.setHover,
          }} />
      </div>
      {detId !== null && goal !== null ? (
        <DetailUnder page="main">{(fold) => (
          <MapNodeDetail page="Main" scope={wire.scope} kind="task" id={detId} tasks={tree} goal={{ id: goal.goalId, look, graph: nav.tasks, objective: goal.objective }}
            map={{ root: root.id, pins: nodes.pins, selected: detId === sel }} lead={wire.lead} fold={fold}
            on={{ ...on, close: () => { nodes.unpin('task', detId); select(null); } }} />
        )}</DetailUnder>
      ) : null}
    </>
  );
}

type View = 'tree' | 'outline';
const VIEWS: ReadonlyArray<SegOption<View>> = [{ value: 'tree', label: '树' }, { value: 'outline', label: '大纲' }];

/* An empty map says how it comes (polish 121-178 “教用法放在空状态里”), in the product's own words: the empty
   conversation's, PRODUCT.md decision 61-1 (the first plan brings the initial architecture) and settings' 架构图和注记. */
const TASK_EMPTY = ['说出你要做的事，秘书会起草目标和 2–3 个方案，在对话里改好再采用。', '采用后自动执行，方案里的任务画在这里。'];
const ARCH_EMPTY = ['秘书起草第一个方案时会一起给出初始架构，你在卡上确认采用后，架构图画在这里。',
  '平台把架构图和注记写在工作区的 .workbench/ 文件夹里，默认和代码一起进 git；设置的“架构图和注记”里可以改成只留在本机。'];

function searchRow(tree: MapTree, root: MapNode, id: string, sq: (n: MapNode) => string, onGo: () => void) {
  const node = tree.byId.get(id)!;
  const up: string[] = [];
  for (let n = tree.byId.get(node.parent ?? ''); n !== undefined && n !== root; n = tree.byId.get(n.parent ?? '')) up.unshift(n.name);
  return { key: id, sq: 'sq z8 ' + (node.kids.length ? sq(node) : 's-' + node.st), name: node.name, path: up.join(' / '), onGo };
}

/** The Goal's task tree, for the names of an architecture node's tasks. */
export function useTaskTree(nav: NavData): MapTree | null {
  const goal = nav.goals.find((entry) => entry.goalId === nav.selectedGoalId) ?? null;
  return useMemo(() => {
    const raw = goal === null ? null : goalTaskTree({ id: goal.goalId, name: goal.title, ordinal: goal.ordinal }, nav.tasks as Parameters<typeof goalTaskTree>[1]);
    return raw === null ? null : finishTree<MapSource>(raw, 'task');
  }, [goal, nav.tasks]);
}

/** The 架构图 tab (Main `archView`, R20): the adopted architecture's modules and files, 当前工作 / 全部, the search,
 * a conflict card's overlapping files lit, the semantic layer (B9-M1..M4, `#flow=`: the chosen flow's rows lit and
 * marked, its arcs, the rest dimmed), the hover card, 固定, 新标签打开, 进入这一层 and the node detail. */
export function ArchMapTab({ nav, scope, ask, setAsk, wire, big = false }: {
  nav: NavData; scope: CoreScope; ask: MapAsk; setAsk(change: Partial<MapAsk>): void; wire: MapWire;
  /** The big pane beside the conversation shows the whole architecture: no 完整架构图 link here. */
  big?: boolean;
}) {
  const [view, setView] = useState<'tree' | 'outline'>('tree');
  const [work, setWork] = useState(true);
  /* a flow opened (a #flow= link, the semantic list) switches to 全部, so every step draws its line (polish 121-178
     package 3, M6); the person can switch back */
  useEffect(() => { if (ask.flow !== null) setWork(false); }, [ask.flow]);
  const [q, setQ] = useState('');
  const { nodes } = wire;
  const picked = nodes.asel;
  const setSel = nodes.setAsel;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [fold, setFold] = useState<Record<string, boolean>>({});
  const [legend, setLegend] = useState(false);
  const read = useCoreQuery<unknown>(scope, 'architecture/read', { selection: { kind: 'current' } });
  const missing = read.error instanceof RouteError && read.error.code === 'not_found';
  const workOnly = work && ask.conf === null;
  const scopeRead = useCoreQuery<ArchitectureWorkScopeV1>(scope, 'architecture/work-scope', {}, { enabled: workOnly });
  const workSet = useMemo(() => (scopeRead.data ? new Set(scopeRead.data.files.map((file) => file.path)) : null), [scopeRead.data]);
  const tree = useMemo(() => {
    const raw = read.data === undefined ? null : catalogArchTree(read.data, nav.projectName, nav.tasks as Parameters<typeof catalogArchTree>[2], workOnly ? workSet : null);
    return raw === null ? null : finishTree<MapSource>(raw, 'file');
  }, [read.data, nav.projectName, nav.tasks, workOnly, workSet]);
  const tasks = useTaskTree(nav);
  const sem = useSemantic(scope, ask, read.data);
  const flow = chosenFlow(sem.data, ask.flow);
  const toolbar = (search: ReactNode) => (
    <MapToolbar<View> view={view} views={VIEWS} onView={setView} search={search}
      legend={tree === null ? undefined : { on: legend, onToggle: () => setLegend(!legend), body: thumbLegendOf('arch', workOnly) }}
      semantic={{ on: ask.sem, onToggle: () => setAsk(ask.sem ? { sem: false, flow: null } : { sem: true }) }} />
  );
  const archTo = useBigTo('architecture', nav.selectedGoalId);
  const semantic = (notes: readonly string[]) => (ask.sem ? <SemanticPanel data={sem.data} flow={flow} work={workOnly ? workSet : null} retry={sem.retry}
    archTo={archTo} notes={notes} onFlow={(noteId) => setAsk({ flow: noteId })} /> : null);
  if (tree === null) {
    const text = missing ? '还没有采纳的架构' : read.error !== null ? pageTextOf(read.error) : null;
    return (
      <>
        {toolbar(<MapSearch placeholder="查找模块或文件" value={q} note={text} onChange={setQ} clearable={false} onClear={() => setQ('')} onEnter={() => undefined} />)}
        <div className="pbody">{semantic([])}{missing ? ARCH_EMPTY.map((line) => <p key={line} className="pnote">{line}</p>) : null}</div>
      </>
    );
  }
  const root = (nodes.drill.arch === null ? undefined : tree.byId.get(nodes.drill.arch)) ?? tree.root;
  const under = (id: string) => tree.byId.has(id) && isUnder(tree, id, root.id);
  const query = q.trim().toLowerCase();
  const hits = ask.conf !== null ? ask.conf.filter(under) : query === '' ? [] : findUnder(root, (n) => n.name.toLowerCase().includes(query));
  const sel = picked !== null && under(picked) ? picked : null;
  const forced = forcedOpen(tree, root, sel, hits);
  const outline = view === 'outline';
  const rows = {
    tree, root, sel, hits, rel: new Set<string>(), fold, unit: '个文件',
    isOpen: (n: MapNode) => n === root || forced.has(n.id) || (open[n.id] ?? false),
    sqOf: (n: MapNode, mode: SquareMode) => archSquare(n, mode),
    tip: (n: MapNode) => n.name + '，' + (n.kids.length ? countLine(n, 'arch') : n.st === 'none' ? '本目标未改动' : STATE_WORDS[n.st] ?? n.st),
    label: (n: MapNode) => (n.kids.length ? { a: String(n.leaves) + ' 个文件', b: '' } : { a: '', b: '' }),
  };
  /* 当前工作: only the paths to the working files under this level (and the selection, and up to 12 hits) are rows */
  const files = workOnly && workSet !== null ? [...workSet].filter(under) : [];
  const targets = [...files, ...(sel !== null ? [sel] : []), ...(hits.length <= 12 ? hits : [])];
  const onPath = new Set([root.id]);
  for (const id of targets) for (let n = tree.byId.get(id); n !== undefined && !onPath.has(n.id); n = tree.byId.get(n.parent ?? '')) onPath.add(n.id);
  const flat = workOnly ? (outline ? focusOutline : focusTree)({ ...rows, onPath, restLine: (rest, hasPath) => archRestLine(rest, hasPath) })
    : (outline ? flatOutline : flatTree)(rows);
  /* B9-M3: the chosen flow's rows carry their 第 n 步, the others dim, a step between two rows is an arc */
  const marked = ask.sem && flow !== null ? flowMarks(flat.rows, flow, posMap(flat, outline), outline) : null;
  const choose = (id: string | null) => { nodes.setHover(null); setSel(id); };
  const enter = (id: string | null) => { nodes.setHover(null); setSel(null); nodes.enter('arch', id); };
  const write = (pick: MapPick) => { if (pick.open) setOpen(pick.open); if (pick.sel !== undefined) choose(pick.sel); };
  const conf = ask.conf === null ? null : conflictRows(ask.conf, (path) => tree.byId.has(path));
  const note = conf !== null ? conf.note : query === '' ? null : hits.length === 0 ? (root === tree.root ? '没有匹配' : '本层没有匹配') : String(hits.length) + ' 个';
  const detId = detailIdOf(sel, nodes.pins, 'arch', (id) => tree.byId.has(id));
  const on = detailOn(wire, 'arch', choose, (id) => enter(id));
  return (
    <>
      {toolbar(<MapSearch placeholder="查找模块或文件" value={q} note={note} onChange={setQ} clearable={query !== '' || ask.conf !== null}
        onClear={() => { setQ(''); setAsk({ conf: null }); }} onEnter={() => { if (hits[0] !== undefined) choose(hits[0]); }} />)}
      <MapSearchResults more={hits.length > 6 ? '其余 ' + String(hits.length - 6) + ' 个在图里保持高亮' : ''}
        rows={[...hits.slice(0, 6).map((id) => searchRow(tree, root, id, (n) => archSquare(n, 'collapsed'), () => choose(id))), ...conf?.off ?? []]} />
      <ScopeSwitch value={work ? 'work' : 'all'} onChange={(value) => { setWork(value === 'work'); setAsk({ conf: null }); }} archTo={big ? null : archTo}
        note={workOnly && scopeRead.data !== undefined ? workNoteOf(scopeRead.data, (path) => tree.byId.has(path)) : null} />
      <div className="pbody">
        {semantic(marked?.notes ?? [])}
        <LevelCrumbs tree={tree} root={root} onGo={enter} />
        <Thumb tree={tree} map="arch" view={view} rows={rows} flat={marked !== null ? { ...flat, rows: marked.rows } : flat} open={open} sel={sel}
          focus={marked !== null} semOf={marked !== null ? (id) => marked.marks.get(id) ?? '' : undefined} arcs={marked?.arcs}
          onBack={() => { setOpen({}); setFold({}); }}
          overlay={(layout, at) => ({ card: mapCardOf({ layout, at, tree, hover: nodes.hover, sel, body: (n) => archCardOf(tree, tasks, n) }), rel: null })}
          on={{
            pick: pickNode(sel, open, write, (key) => setFold((was) => ({ ...was, [key]: true }))),
            pin: (id, opens) => { nodes.pin('arch', id); setOpen((was) => ({ ...was, ...Object.fromEntries(opens.map((k) => [k, true])) })); choose(id); },
            tab: (id, name) => { nodes.setHover(null); wire.open.tab('arch', id, name); }, hover: nodes.setHover,
          }} />
        {workOnly && workSet !== null && files.length === 0 && sel === null && hits.length === 0 ? (
          <p className="pnote">现在没有执行中、需要你决定或失败的任务在改文件。切到“全部”看整棵树。</p>
        ) : null}
      </div>
      {detId !== null ? (
        <DetailUnder page="main">{(fold) => (
          <MapNodeDetail page="Main" scope={scope} kind="arch" id={detId} tasks={tasks} arch={tree} goal={null}
            map={{ root: root.id, pins: nodes.pins, selected: detId === sel }} lead={wire.lead} fold={fold}
            on={{ ...on, close: () => { nodes.unpin('arch', detId); choose(null); } }} />
        )}</DetailUnder>
      ) : null}
    </>
  );
}

/** The semantic layer's read (Main `semView`, B9-M1/M2): read only while 语义联系 is on. */
function useSemantic(scope: CoreScope, ask: MapAsk, architecture: unknown): { data: ArchSemanticData | null; retry(): void } {
  const read = usePageQuery('Main', { part: 'semantic', project: scope.projectId, workspace: scope.workspaceId, on: ask.sem ? '1' : null },
    (client, signal) => (ask.sem ? readSemanticPages(client, scope, signal) : Promise.resolve(null)));
  const names = useMemo(() => {
    const modules = (architecture as { catalog?: { catalog?: { modules?: Array<{ ref: { moduleId: string }; name: string }> } } } | undefined)
      ?.catalog?.catalog?.modules ?? [];
    return new Map(modules.map((module) => [module.ref.moduleId, module.name]));
  }, [architecture]);
  const data = useMemo(() => (read.data ? adaptArchSemantics(read.data, { flowPick: ask.flow }, names, null) : null), [read.data, ask.flow, names]);
  return { data, retry: () => { void read.refetch(); } };
}

const norm = (id: string) => id.replace(/^f-/, '');
const endName = (end: ArchSemanticEnd | null) => (end === null ? '' : end.moduleName || end.moduleId || end.path.split('/').pop() || '?');
const dot = (row: ArchLinkRow) => 'sem-dot ' + (row.result === 'verified' ? 'ok' : row.result === 'broken' ? 'broken' : row.result === 'unverifiable' ? 'grey' : 'none');
const rank = (row: ArchLinkRow) => (row.result === 'broken' ? 0 : row.standing === 'ineligible' ? 1 : 2);

/** The chosen flow (an id from the page or `#flow=`). */
function chosenFlow(data: ArchSemanticData | null, flow: string | null): ArchFlowRow | null {
  return flow === null || data === null ? null : data.flows.find((row) => norm(row.noteId) === norm(flow)) ?? null;
}

/** The block above the tree (Main:1679-1730): the counts on the files in view, the flows, the three most urgent
 * links, and the chosen flow's steps that are not drawn. */
function SemanticPanel({ data, flow, work, archTo, notes, retry, onFlow }: {
  data: ArchSemanticData | null; flow: ArchFlowRow | null; work: ReadonlySet<string> | null; archTo: string; notes: readonly string[];
  retry(): void; onFlow(noteId: string | null): void;
}) {
  const more = (text: string) => <div className="qmore">{text}</div>;
  const again = <button className="btn-text" type="button" onClick={retry}>再读一次</button>;
  const scoped = (end: ArchSemanticEnd | null) => work === null || (end !== null && end.path !== '' && work.has(end.path));
  const links = (data?.links ?? []).filter((row) => scoped(row.from) || scoped(row.to));
  const flows = (data?.flows ?? []).filter((row) => work === null || row.steps.some((step) => scoped(step.from) || scoped(step.to)));
  const top = [...links].sort((a, b) => (rank(a) - rank(b)) || (a.topic < b.topic ? -1 : 1)).slice(0, 3);
  const semTo = (noteId?: string) => archTo + (noteId ? (archTo.includes('?') ? '&sem=' : '?sem=') + noteId : '');
  return (
    <div className="qlist ov-sem-panel" aria-label="语义联系">
      {data === null ? more('正在读联系和流程…') : null}
      {data?.status === 'empty' ? more('这个项目还没有写下的联系和流程') : null}
      {data?.status === 'error' ? <>{more('没读出来：' + (data.errorText || '连不上平台（网络断了，或平台没在运行）'))}{again}</> : null}
      {data?.status === 'cap' ? more(data.capText) : null}
      {data !== null && data.status !== 'error' && (data.linkError || data.flowError) ? <>{more('没读出来：' + (data.linkError || data.flowError))}{again}</> : null}
      {data?.status === 'ready' ? (
        <>
          {more((work !== null ? '正在处理的文件上：' : '整个项目：') + String(links.length) + ' 条联系、' + String(flows.length) + ' 条流程')}
          {flow !== null ? (
            <div className="qmore">{flow.topic}
              <Button kind="icon" size="xs" icon="close" onClick={() => onFlow(null)} aria-label="取消选中流程" />
            </div>
          ) : null}
          {flows.map((row) => (
            <div className="qrow" key={row.noteId} role="button" tabIndex={0} aria-pressed={flow?.noteId === row.noteId}
              onClick={() => onFlow(row.noteId)}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onFlow(row.noteId); } }}>
              <button className="qname" type="button" title={row.topic}>{row.topic}</button>
              <span className="qpath">{[String(row.steps.length) + ' 步', ...(row.gapTexts.length ? [String(row.gapTexts.length) + ' 处接不上'] : []),
                ...(row.notCurrent.length ? [String(row.notCurrent.length) + ' 步不在了'] : []), row.standing === 'eligible' ? '都对得上' : '暂不作数'].join(' · ')}</span>
              <Tip text="在完整架构图看这条流程">
                <Link className="btn-text plink" to={semTo()} onClick={(event) => event.stopPropagation()} aria-label="在完整架构图看这条流程">
                  <Icon name="maximize" size="xs" />
                </Link>
              </Tip>
            </div>
          ))}
          {top.map((row) => (
            <Link className="qrow" key={row.noteId} to={semTo(row.noteId)} title={row.conclusion || row.topic || row.relationWord}>
              <span className={dot(row)} aria-hidden="true"></span>
              <span className="qname">{row.relationWord + ' · ' + endName(row.from) + ' → ' + endName(row.to)}</span>
              <span className="qpath">{row.resultWord + (row.standingWhy ? ' · ' + row.standingWhy : '') + ' · ' + row.standingWord}</span>
              <Icon name="maximize" size="xs" />
            </Link>
          ))}
          {more('另 ' + String(links.length - top.length) + ' 条和每条的证据在完整架构图')}
          {notes.map((text) => <div className="qmore" key={text}>{text}</div>)}
        </>
      ) : null}
    </div>
  );
}
