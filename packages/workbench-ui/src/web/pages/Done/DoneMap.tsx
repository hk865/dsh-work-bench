/**
 * The right panel's two maps on the Done page (Done:1131-1300 and 1414-1479, data mode `auxRenderVals` Done:3176-3429):
 * 任务图 is the Goal's adopted plan as a tree or an outline (进入这一层, the search, pins, the hover card, the dependency
 * line); 架构图 is the adopted architecture, whose 当前工作 is the files this Goal changed (`archChanged`; only a local
 * switch, the whole tree is read once, C3). The layout is `maps/`, the rows `MapThumb`, the detail `NodeDetail`; the
 * Done legend and words stay this page's. The 轨道 view is never offered (`tpHasLanes:false`).
 */
import { useMemo, useState, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { pageTextOf } from '../../api/error-text.js';
import { useCoreQueries, usePageQuery } from '../../api/hooks.js';
import { Crumbs } from '../../components/Crumbs/index.js';
import { HoverCard } from '../../components/HoverCard/index.js';
import { ARCH_STATES, SHADES_READ, SHADES_ROW, squares, type LegendBody } from '../../components/MapLegend/index.js';
import { MapSearch, MapSearchResults } from '../../components/MapSearch/index.js';
import { MapThumb, usePanZoom } from '../../components/MapThumb/index.js';
import { MapToolbar } from '../../components/MapToolbar/index.js';
import { crumbRow, NodeDetail, readNodeDetail, type NodeDetailProps, type NodeDetailRelation } from '../../components/NodeDetail/index.js';
import { ScopeSwitch } from '../../components/ScopeSwitch/index.js';
import type { SegOption } from '../../components/Seg/index.js';
import { hrefOf } from '../../hrefs.js';
import { focusOutline, focusTree } from '../../maps/focus-tree.js';
import { flatOutline } from '../../maps/flat-outline.js';
import { flatTree } from '../../maps/flat-tree.js';
import { relPath } from '../../maps/positions.js';
import { archRestLine } from '../../maps/rest-line.js';
import type { MapRow, MapRowOptions, SquareMode } from '../../maps/rows.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { sqClassOf, STATE_RANK } from '../../maps/state.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import { thumbBar, thumbCardAt, thumbLayout, thumbOffset, thumbViewport, type ThumbBox, type ThumbPan } from '../../maps/thumb.js';
import { crumbNameOf, crumbsOf, findUnder, finishTree, isUnder, type MapNode, type MapSource, type MapTree } from '../../maps/tree.js';
import { auxTaskDetailOf } from '../../view-model/aux-panel.js';
import { catalogArchTree, goalTaskTree, type GoalsArchNode, type GoalsTaskNode } from '../../view-model/goals.js';
import type { NavData } from '../../view-model/nav.js';
import type { TaskMapGraphRead } from '../../view-model/task-map.js';

/** Done's state words (Done `words()`), and the count words of a group's line. */
const W: Readonly<Record<string, string>> = {
  decide: '需要你决定', failed: '失败', blocked: '受阻', running: '执行中', verifying: '验证中', waiting: '已暂停，可继续', claimable: '可领取',
  satisfied: '已满足', pending: '待执行', future: '未来意图', deferred: '已延后', cancelled: '已取消', none: '本目标未改动',
  /* maps/tree.ts calls a group with no leaf `empty`; the board's tree called it `none` (an empty Goal's tip) */
  empty: '本目标未改动',
};
const CW: Readonly<Record<string, string>> = { ...W, waiting: '已暂停', none: '未改动' };
const leaf = (n: MapNode) => n.kids.length === 0;
type View = 'tree' | 'outline';
const VIEWS: ReadonlyArray<SegOption<View>> = [{ value: 'tree', label: '树' }, { value: 'outline', label: '大纲' }];
type Pin = { kind: 'task' | 'arch'; id: string };

/** What the page keeps about the maps (Done:1496): views, searches, opened groups, the levels entered, selections, pins. */
export type MapUi = {
  view: View; aview: View; q: string; aq: string; open: Record<string, boolean>; aopen: Record<string, boolean>; fold: Record<string, boolean>;
  sel: string | null; asel: string | null; drill: string | null; aroot: string | null; hover: string | null; relHover: string | null;
  legend: boolean; ascope: 'work' | 'all'; pins: Pin[];
};
export const MAP_START: MapUi = {
  view: 'tree', aview: 'tree', q: '', aq: '', open: {}, aopen: {}, fold: {}, sel: null, asel: null, drill: null, aroot: null,
  hover: null, relHover: null, legend: false, ascope: 'work', pins: [],
};

function countLine(n: MapNode, map: 'task' | 'arch'): string {
  const parts = STATE_RANK.filter((k) => (n.cnt[k] ?? 0) > 0 && k !== 'none' && k !== 'empty' && (map === 'arch' || k !== 'satisfied'))
    .map((k) => (CW[k] ?? k) + ' ' + fmt(n.cnt[k] ?? 0));
  if (map === 'arch') {
    return n.touched > 0 ? '改动 ' + fmt(n.touched) + ' / ' + fmt(n.leaves) + ' 个文件' + (parts.length ? ' · ' + parts.join(' · ') : '')
      : fmt(n.leaves) + ' 个文件，本目标未改动';
  }
  /* the task map counts only required tasks: 未来意图 and 已延后 have no acceptance (Done:2268-2275) */
  if (n.sat === n.leaves) return '全部已满足';
  return (n.sat > 0 ? String(n.sat) + '/' + String(n.leaves - n.idle) + ' 已满足' + (parts.length ? ' · ' : '') : '') + parts.join(' · ');
}
/** The hover card's last line (Done `cardHint` :2331-2336): what a click does here, then the board's fixed tail. */
function cardHint(rows: readonly MapRow[], id: string, sel: string | null): string {
  const row = rows.find((r) => r.id === id);
  const host = row === undefined ? rows.find((r) => r.kind === 'branch' && r.comb.some((k) => k.id === id)) : undefined;
  const what = host?.kind === 'branch' && host.mini ? '点一下画出它的路径'
    : row?.canOpen ? (!row.open ? '点一下展开' : id === sel ? '再点一次收起' : '点一下看详情')
      : id === sel ? '再点一次取消选中' : '点一下看详情';
  return what + ' · 双击固定 · 右键新标签打开';
}
/** A card's 归属 (Done `shortPath`): the levels between the root and the node, or the parent when there are none. */
function shortPath(tree: MapTree, n: MapNode): string {
  const up = crumbsOf(tree, n.id).slice(1, -1).map((c) => c.name);
  const parent = tree.byId.get(n.parent ?? '');
  return up.length > 0 ? up.join(' / ') : parent !== undefined ? crumbNameOf(parent) : '';
}
const tipOf = (map: 'task' | 'arch') => (n: MapNode) => n.name + '，' + (leaf(n) ? (W[n.st] ?? n.st) + (n.why ? '：' + n.why : '') : countLine(n, map));

/** The ancestors of the selection and of up to 12 hits open (Done `taskView`/`archView` `upOpen`). */
function forcedOpen(tree: MapTree, root: MapNode, ids: readonly (string | null)[]): Set<string> {
  const forced = new Set<string>();
  for (const id of ids) {
    if (id === null) continue;
    for (let n = tree.byId.get(tree.byId.get(id)?.parent ?? ''); n !== undefined; n = tree.byId.get(n.parent ?? '')) {
      forced.add(n.id);
      if (n === root) break;
    }
  }
  return forced;
}

function searchRows(tree: MapTree, hits: readonly string[], sq: (n: MapNode) => string, go: (id: string) => void) {
  return hits.slice(0, 6).map((id) => {
    const n = tree.byId.get(id)!;
    const path = crumbsOf(tree, n.parent ?? n.id).filter((c) => c.parent !== null).map((c) => c.name).join(' / ');
    return { key: id, sq: 'sq z8 ' + (leaf(n) ? sqClassOf(n.st) : sq(n)), name: n.name, path, onGo: () => go(id) };
  });
}

export type DoneMapProps = {
  m: MapUi;
  patch(next: Partial<MapUi> | ((was: MapUi) => Partial<MapUi>)): void;
  nav: NavData;
  scope: CoreScope;
  /** C3: the main workspace's paths this Goal changed. */
  archChanged: readonly string[];
  /** A path from a detail opens its file page; a Task (an architecture node) is selected on 任务图 (架构图); 右键新标签打开
   * opens a node page. */
  open: { file(path: string): void; task(taskId: string): void; arch(id: string): void; tab(kind: 'task' | 'arch', id: string, name: string): void };
};

/** Double-click pins a node (at most three; Done:3212-3218): it is selected and, a group, opened. */
function pinPatch(m: MapUi, kind: 'task' | 'arch', id: string, openIds: readonly string[]): Partial<MapUi> {
  const pins = [...m.pins.filter((p) => !(p.kind === kind && p.id === id)), { kind, id }].slice(-3);
  const key = kind === 'task' ? 'open' : 'aopen';
  return { pins, hover: null, [key]: { ...m[key], ...Object.fromEntries(openIds.map((x) => [x, true])) }, ...(kind === 'task' ? { sel: id } : { asel: id }) };
}

/** The tool row, the search's hits and (架构图) the range above the map body (Done:1131-1185). */
function Tools({ m, patch, arch, work = false, note, hits, tree, sq, go, goalId, scopeRow }: {
  m: MapUi; patch: DoneMapProps['patch']; arch: boolean; work?: boolean; note: string; hits: readonly string[]; tree: MapTree | null;
  sq(n: MapNode): string; go(id: string): void; goalId: string | null; scopeRow?: ReactNode;
}) {
  const q = arch ? m.aq : m.q;
  const setQ = (value: string) => patch(arch ? { aq: value } : { q: value });
  return (
    <>
      <MapToolbar<View> view={arch ? m.aview : m.view} views={VIEWS}
        onView={(view) => patch(arch ? { aview: view, hover: null, relHover: null } : { view, hover: null, relHover: null })}
        legend={{ on: m.legend, onToggle: () => patch((was) => ({ legend: !was.legend })), body: doneLegendOf(work) }}
        fullPageTo={arch ? null : hrefOf('tasks', { goal: goalId })}
        search={<MapSearch placeholder={arch ? '查找模块或文件' : '查找任务'} value={q} note={note === '' ? null : note} onChange={setQ}
          clearable={q.trim() !== ''} onClear={() => setQ('')} onEnter={() => { if (hits[0] !== undefined) go(hits[0]); }} />} />
      {tree !== null && q.trim() !== '' ? (
        <MapSearchResults rows={searchRows(tree, hits, sq, go)}
          more={hits.length > 6 ? '其余 ' + fmt(hits.length - 6) + ' 个在图里保持高亮' : ''} />
      ) : null}
      {scopeRow}
    </>
  );
}

/** Done's legend (its own words): the squares, a group's shades and, on 当前工作, the compact squares of its files. */
function doneLegendOf(work: boolean): LegendBody {
  return {
    states: ARCH_STATES.map(([cls, word]) => [cls, cls === 's-deferred' ? '已延后、目标已取消' : word] as const),
    rows: [SHADES_ROW, ...(work ? [{ sample: squares(['s-satisfied', 's-pending', 's-none'], 'z8'), text: '当前工作：改过的文件' }] : [])],
    read: [SHADES_READ + '还没开始的任务是空心的。', '根上的格子是目标自己的状态，和左栏、目标条上的一样：已完成、运行中、已暂停、已取消、规划中或等待中。',
      ...(work ? ['当前工作（交付）：每个改过的子模块一行，分支上的小格子是它的文件，绿色是改过的；悬停看名字，点一下画出它的路径。'] : []),
      '运行中的目标里单独取消或被替代的任务不画，只在详情里计数。'],
  };
}

/** The detail's own acts and pins (Done:3338-3357): 进入这一层 on a group below the drawn root, 固定 / 取消固定, the others pinned. */
function detailFrame(m: MapUi, patch: DoneMapProps['patch'], kind: 'task' | 'arch', n: MapNode, tree: MapTree, root: MapNode,
  sq: (x: MapNode) => string, go: (id: string) => void): Pick<NodeDetailProps, 'acts' | 'pins' | 'pinned' | 'onClose'> {
  const pinned = m.pins.some((p) => p.kind === kind && p.id === n.id);
  const unpin = (was: MapUi) => was.pins.filter((p) => !(p.kind === kind && p.id === n.id));
  const acts = [
    ...(!leaf(n) && n.id !== root.id ? [{ label: '进入这一层',
      onGo: () => patch(kind === 'task' ? { drill: n.id, hover: null } : { aroot: n.id, asel: null, hover: null }) }] : []),
    { label: pinned ? '取消固定' : '固定', onGo: () => patch((was) => (pinned ? { pins: unpin(was) } : pinPatch(was, kind, n.id, []))) },
  ];
  const pins = m.pins.filter((p) => p.kind === kind && p.id !== n.id && tree.byId.has(p.id)).map((p) => {
    const x = tree.byId.get(p.id)!;
    return { name: x.name, sq: 'sq z8 ' + (leaf(x) ? sqClassOf(x.st) : sq(x)), onGo: () => go(p.id) };
  });
  return { acts, pins, pinned,
    onClose: () => patch((was) => ({ [kind === 'task' ? 'sel' : 'asel']: null, relHover: null, pins: unpin(was) })) };
}

const fileOf = (path: string, open: DoneMapProps['open']) => ({
  parts: path.split('/').map((x, i, a) => (i < a.length - 1 ? x + '/' : x)), tip: '打开文件：' + path, onOpen: () => open.file(path),
});

/** The shown Goal's task tree (goal → stages → tasks), shared by both maps. */
function useTaskTree(nav: NavData) {
  const goal = nav.goals.find((g) => g.goalId === nav.selectedGoalId) ?? null;
  const raw = useMemo(() => (goal === null ? null : goalTaskTree({ id: goal.goalId, name: goal.title, ordinal: goal.ordinal }, nav.tasks as never)), [goal, nav.tasks]);
  const tree = useMemo(() => (raw === null ? null : finishTree<GoalsTaskNode & MapSource>(raw, 'task')), [raw]);
  return { goal, raw, tree };
}

/** 任务图 (Done `taskView` + `tpThumb`): the drawn root is the level entered; the hover card, the line to a hovered relation. */
export function DoneTaskMap({ m, patch, nav, scope, open }: DoneMapProps) {
  const { raw, tree } = useTaskTree(nav);
  const [pan, setPan] = useState<ThumbPan | null>(null);
  const [box, setBox] = useState<ThumbBox | null>(null);
  const goalSt = nav.selectedDisplay?.st ?? 'pending';
  const byId = tree?.byId;
  const root = tree === null ? null : (m.drill !== null && byId!.has(m.drill) ? byId!.get(m.drill)! : tree.root);
  const sel = tree !== null && root !== null && m.sel !== null && byId!.has(m.sel) && isUnder(tree, m.sel, root.id) ? m.sel : null;
  const pinned = tree === null ? undefined : m.pins.filter((p) => p.kind === 'task' && byId!.has(p.id)).slice(-1)[0]?.id;
  const detId = sel ?? pinned ?? null;
  const detN = detId === null ? null : byId!.get(detId)!;
  const q = m.q.trim();
  const hits = tree === null || root === null || q === '' ? [] : findUnder(root, (n) => n.name.includes(q));
  const go = (id: string) => patch({ sel: id, hover: null, relHover: null, drill: null });
  const sqOf = (n: MapNode, mode: SquareMode) => taskSquare(n, mode, goalSt);
  const outline = m.view === 'outline';
  const selN = sel === null ? null : byId!.get(sel)!;
  const deps = (n: MapNode) => ((n.source as GoalsTaskNode & { deps?: string[] }).deps ?? []).filter((d) => byId!.has(d));
  const nextOf = (id: string) => tree === null ? [] : [...tree.byId.values()].filter((t) => deps(t).includes(id)).map((t) => t.id);
  const rel = new Set(selN !== null && selN.kind === 'task' ? [...deps(selN), ...nextOf(selN.id)] : []);
  const forced = tree === null || root === null ? new Set<string>() : forcedOpen(tree, root, [sel, ...(hits.length <= 12 ? hits : [])]);
  const o: MapRowOptions | null = tree === null || root === null ? null : {
    tree, root, sel, hits, rel, fold: m.fold, unit: '项', sqOf, tip: tipOf('task'),
    isOpen: (n) => n === root || forced.has(n.id) || (m.open[n.id] ?? (outline ? n.hasAct : false)),
    label: (n) => (n.kind === 'goal' ? { a: String(n.sat) + '/' + String(n.leaves - n.idle) + ' 已满足', b: n.idle ? '另 ' + String(n.idle) + ' 项以后再做' : '' }
      : leaf(n) ? { a: '', b: '' } : n.idle === n.leaves ? { a: String(n.leaves) + ' 项，不在验收内', b: '' } : { a: String(n.sat) + '/' + String(n.leaves - n.idle), b: '' }),
  };
  const hasDetail = detN !== null;
  const vp = thumbViewport(box, { viewH: 750, hasDetail, detailH: 330 });
  const layout = o === null ? null : thumbLayout({ map: 'task', view: outline ? 'outline' : 'tree', rows: o, userOpen: m.open, viewW: vp.w, viewH: 750 });
  const at = layout === null ? { x: 0, y: 0, canPan: false, cls: 'tp-view' } : thumbOffset(layout, pan, sel, vp);
  const handlers = usePanZoom({ pans: layout?.pans ?? false, canPan: at.canPan, at, size: { width: layout?.width ?? 0, height: layout?.height ?? 0 },
    onPan: (x, y) => setPan({ x, y, at: sel }), onMeasure: (b) => setBox({ ...b, det: hasDetail }) });
  const noPlan = tree !== null && tree.root.kids.length === 0;
  const note = q !== '' ? (hits.length ? String(hits.length) + ' 个' : m.drill !== null ? '本层没有匹配' : '没有匹配') : noPlan ? '这个目标还没有采用的计划' : '';
  const tools = <Tools m={m} patch={patch} arch={false} note={note} hits={hits} tree={tree} sq={(n) => sqOf(n, 'collapsed')} go={go} goalId={nav.selectedGoalId} />;
  if (tree === null || layout === null || root === null) {
    return <>{tools}<div className="pbody"></div></>;
  }
  const hoverN = m.hover !== null ? byId!.get(m.hover) ?? null : null;
  let card = null;
  const place = hoverN === null ? null : thumbCardAt(layout, hoverN.id, at);
  if (hoverN !== null && place !== null) {
    const isTask = hoverN.kind === 'task';
    card = (
      <HoverCard name={hoverN.name} placement={{ kind: 'map', box: place.box, side: 'below', within: '.pane' }}
        lead={'sq z10 ' + (isTask ? sqClassOf(hoverN.st) : hoverN.kind === 'goal' ? 's-' + goalSt : sqOf(hoverN, 'collapsed'))}
        state={isTask ? { word: W[hoverN.st] ?? '', tx: 'tx-' + hoverN.st, tail: hoverN.why ? '：' + hoverN.why : '' }
          : { word: hoverN.kind === 'goal' ? nav.selectedDisplay?.word ?? '' : countLine(hoverN, 'task'), tx: hoverN.kind === 'goal' ? 'tx-' + goalSt : 'tx-plain',
            tail: hoverN.kind === 'goal' ? ' · ' + countLine(hoverN, 'task') : '' }}
        rows={hoverN.parent !== null ? [{ k: '归属', v: shortPath(tree, hoverN) }] : []}
        hint={place.hint ?? cardHint(layout.flat.rows, hoverN.id, sel)} />
    );
  }
  let line = null;
  if (selN !== null && m.relHover !== null && rel.has(m.relHover)) {
    const a = layout.pos.get(m.relHover); const b = layout.pos.get(selN.id);
    if (a !== undefined && b !== undefined) line = deps(selN).includes(m.relHover) ? relPath(a, b, outline) : relPath(b, a, outline);
  }
  const pick = (id: string) => {
    const n = byId!.get(id)!;
    const userOpen = m.open[id] ?? (outline ? n.hasAct : false);
    const isOpen = n === root || forced.has(id) || userOpen;
    if (leaf(n) || n === root) patch({ sel: m.sel === id ? null : id, hover: null, relHover: null });
    else if (!isOpen) patch({ sel: id, open: { ...m.open, [id]: true }, hover: null, relHover: null });
    else if (m.sel === id) patch({ open: { ...m.open, [id]: false }, hover: null });
    else patch({ sel: id, hover: null, relHover: null });
  };
  const bar = thumbBar(layout, at, sel, m.open, tree);
  return (
    <>
      {tools}
      <div className="pbody">
        {m.drill !== null && root !== tree.root ? (
          <Crumbs items={crumbsOf(tree, root.id).map((c, i, all) => ({ label: c.name, current: i === all.length - 1,
            onGo: () => patch({ drill: c.kind === 'goal' ? null : c.id, hover: null }) }))} />
        ) : null}
        <MapThumb rows={layout.flat.rows} treeClass={'tree ' + (outline ? 'g-outline outline' : 'g-tree') + (layout.flat.focus ? ' focus' : '')}
          view={at} pan={layout.pans ? handlers : undefined} bar={{ ...bar, onBack: () => { setPan(null); patch({ open: {}, fold: {} }); } }}
          rel={line} card={card}
          on={{ pick: (row, square) => (row.kind === 'fold' ? patch({ fold: { ...m.fold, [row.id]: true } }) : pick(square?.id ?? row.id)),
            pin: (id) => patch((was) => pinPatch(was, 'task', id, leaf(byId!.get(id)!) ? [] : [id])),
            tab: (id, name) => { patch({ hover: null }); open.tab('task', id, name); }, hover: (id) => patch({ hover: id }) }} />
      </div>
      {detN !== null && raw !== null ? <TaskDetail n={detN} tree={tree} raw={raw} root={root} page={false} m={m} patch={patch} nav={nav} scope={scope} open={open} /> : null}
    </>
  );
}

type TaskDetailProps = Pick<DoneMapProps, 'm' | 'patch' | 'nav' | 'scope' | 'open'> & {
  n: MapNode; tree: MapTree; raw: NonNullable<ReturnType<typeof useTaskTree>['raw']>; root: MapNode;
  /** A node page (its own tab): no pins, no 进入这一层 / 固定 / 关闭; a click on a related node shows it on 任务图. */
  page: boolean;
};

/** A node's detail on 任务图 (Done:3338-3357): the tree's words, a task's `graph/detail` read laid over them (the shared read). */
function TaskDetail({ n, tree, raw, root, page, m, patch, nav, scope, open }: TaskDetailProps) {
  const goalSt = nav.selectedDisplay?.st ?? 'pending';
  const goalId = nav.selectedGoalId;
  const want = n.kind === 'task' && nav.tasks !== null && goalId !== null;
  const detailQ = usePageQuery('Done', { part: 'detail', project: scope.projectId, goal: goalId, task: want ? n.id : null },
    async (client, signal) => (!want || goalId === null ? null : (await readNodeDetail(client, scope, { aggregateType: 'Goal', projectId: scope.projectId, goalId },
      nav.tasks as unknown as TaskMapGraphRead, n.id, { state: n.st, why: '', reviewPending: false }, signal))?.detail ?? null));
  const go = page ? open.task : (id: string) => patch({ sel: id, hover: null, relHover: null, drill: null });
  const sqOf = (x: MapNode) => taskSquare(x, 'collapsed', goalSt);
  const deps = (x: MapNode) => ((x.source as GoalsTaskNode & { deps?: string[] }).deps ?? []).filter((d) => tree.byId.has(d));
  const nextOf = (id: string) => [...tree.byId.values()].filter((t) => deps(t).includes(id)).map((t) => t.id);
  const relOver = (id: string | null) => patch({ relHover: id });
  const frame = page ? { acts: [], pins: [], pinned: false } : detailFrame(m, patch, 'task', n, tree, root, sqOf, go);
  let props: NodeDetailProps = {
    ...frame, page, sq: 'sq ' + (leaf(n) ? sqClassOf(n.st) : n.kind === 'goal' ? 's-' + goalSt : sqOf(n)), name: n.name,
    tx: leaf(n) ? 'tx-' + n.st : n.kind === 'goal' ? 'tx-' + goalSt : 'tx-plain',
    word: leaf(n) ? W[n.st] ?? '' : n.kind === 'goal' ? nav.selectedDisplay?.word ?? '' : countLine(n, 'task'),
    why: leaf(n) ? (n.why ? '：' + n.why : '') : n.kind === 'goal' ? ' · ' + countLine(n, 'task') : '',
    crumbs: crumbRow(tree, n.id, go),
    sem: '—', rel: taskRelations(tree, n, deps, nextOf, go, relOver),
  };
  if (detailQ.data != null) {
    const view = auxTaskDetailOf(detailQ.data, raw, (id) => crumbsOf(tree, id).map((c) => ({ id: c.id, name: c.name })));
    props = { ...props, word: String(view.word), why: String(view.why), rel: readRelations(view.rel, go, relOver, open) };
  }
  return <NodeDetail {...props} />;
}

/** A node page (右键新标签打开, as on Plan and Main): the node's detail from its tree, without the map's actions or pins. */
export function DoneNodePage({ kind, id, ...p }: DoneMapProps & { kind: 'task' | 'arch'; id: string }) {
  const { raw, tree } = useTaskTree(p.nav);
  const arch = useArchTree(p.scope, p.nav, kind === 'arch').tree;
  if (kind === 'task') {
    const n = tree?.byId.get(id);
    return n === undefined || raw === null ? null : <TaskDetail {...p} n={n} tree={tree!} raw={raw} root={tree!.root} page />;
  }
  const n = arch?.byId.get(id);
  return n === undefined ? null : <ArchDetail n={n} tree={arch!} taskTree={tree} m={p.m} patch={p.patch} root={arch!.root} go={p.open.arch} open={p.open} page />;
}

function taskRelations(tree: MapTree, n: MapNode, deps: (n: MapNode) => string[], nextOf: (id: string) => string[], go: (id: string) => void,
  relOver: (id: string | null) => void): NodeDetailRelation[] {
  const item = (id: string, line: boolean) => {
    const k = tree.byId.get(id)!;
    return { name: k.name, sq: 'sq z8 ' + sqClassOf(k.st), onGo: () => go(id), ...(line ? { onOver: () => relOver(id), onOut: () => relOver(null) } : {}) };
  };
  const grp = (k: string, ids: string[], line: boolean): NodeDetailRelation => ({ k, items: ids.map((id) => item(id, line)), files: [], lines: [], text: ids.length ? null : '无' });
  if (n.kind !== 'task') return [grp(n.kind === 'goal' ? '阶段' : '任务', n.kids.map((k) => k.id), false)];
  return [grp('依赖', deps(n), true), grp('后续', nextOf(n.id), true)];
}

/** The read detail's relations (`auxTaskDetailOf`), wired like the tree's. */
function readRelations(rel: unknown, go: (id: string) => void, relOver: (id: string | null) => void, open: DoneMapProps['open']): NodeDetailRelation[] {
  type Rel = { k: string; items?: { name: string; sq: string; id: string }[]; files?: { full: string }[]; lines?: string[]; hasText?: boolean; text?: string };
  return (rel as Rel[]).map((g) => ({
    k: g.k, lines: g.lines ?? [], text: g.hasText ? g.text ?? '' : null,
    items: (g.items ?? []).map((it) => ({ name: it.name, sq: it.sq.replace(/\bs-pending\b/, 's-notyet'), onGo: () => go(it.id),
      onOver: () => relOver(it.id), onOut: () => relOver(null) })),
    files: (g.files ?? []).map((f) => fileOf(f.full, open)),
  }));
}

/** 当前工作's title while it is on (Done:3316: data mode's `delivOpen()` is always true, so 当前工作 is the delivery). */
const DELIVERY_WORK_TIP = '交付还没接受：画出本目标改过的子模块，它们的文件在分支上的小格子里，绿色是改过的';

/** 架构图 (Done `archView`): 当前工作 draws each submodule this Goal changed, its files on the row's compact comb. */
/** The adopted architecture as a tree (read once; `on` false: not read). */
function useArchTree(scope: CoreScope, nav: NavData, on = true) {
  const [archQ] = useCoreQueries<unknown>('architecture/read', on ? [{ scope, input: { selection: { kind: 'current' } } }] : [], { orNull: true });
  const raw = useMemo(() => (archQ?.data == null ? null : catalogArchTree(archQ.data, nav.projectName, nav.tasks as never, null)),
    [archQ?.data, nav.projectName, nav.tasks]);
  const tree = useMemo(() => (raw === null ? null : finishTree<GoalsArchNode & MapSource>(raw, 'file')), [raw]);
  return { archQ, tree };
}

export function DoneArchMap({ m, patch, nav, scope, archChanged, open }: DoneMapProps) {
  const { archQ, tree } = useArchTree(scope, nav);
  const taskTree = useTaskTree(nav).tree;
  const byId = tree?.byId;
  const root = tree === null ? null : m.aroot !== null && byId!.has(m.aroot) ? byId!.get(m.aroot)! : tree.root;
  const sel = tree !== null && root !== null && m.asel !== null && byId!.has(m.asel) && isUnder(tree, m.asel, root.id) ? m.asel : null;
  const q = m.aq.trim().toLowerCase();
  const hits = root === null || q === '' ? [] : findUnder(root, (n) => n.name.toLowerCase().includes(q));
  const go = (id: string) => patch({ asel: id, aroot: null, hover: null });
  const work = m.ascope !== 'all';
  const outline = m.aview === 'outline';
  const workFiles = tree === null || root === null || !work ? [] : archChanged.filter((f) => byId!.has(f) && isUnder(tree, f, root.id));
  const failed = archQ?.error ?? null;
  const nFiles = hits.filter((h) => leaf(byId!.get(h)!)).length;
  let note = q !== '' ? (hits.length ? fmt(hits.length) + ' 个' + (nFiles === hits.length ? '文件' : '') : m.aroot !== null ? '本层没有匹配' : '没有匹配') : '';
  if (failed !== null) note = pageTextOf(failed);
  else if (archQ?.data === null && note === '') note = '还没有采纳的架构';
  const mods = new Set(workFiles.map((f) => crumbsOf(tree!, f)[1]?.id ?? ''));
  const scopeRow = (
    <ScopeSwitch value={work ? 'work' : 'all'} onChange={(value) => patch({ ascope: value, hover: null })} archTo={hrefOf('architecture', { goal: nav.selectedGoalId })}
      workTitle={work ? DELIVERY_WORK_TIP : undefined}
      note={work && workFiles.length > 0 ? '本目标改了 ' + String(workFiles.length) + ' 个源码文件，在 ' + String(mods.size) + ' 个模块' : null} />
  );
  const tools = <Tools m={m} patch={patch} arch work={work} note={note} hits={hits} tree={tree} sq={(n) => archSquare(n, 'collapsed')} go={go}
    goalId={nav.selectedGoalId} scopeRow={scopeRow} />;
  if (tree === null || root === null) return <>{tools}<div className="pbody"></div></>;
  const forced = forcedOpen(tree, root, [sel, ...(hits.length <= 12 ? hits : [])]);
  const o: MapRowOptions = {
    tree, root, sel, hits, rel: new Set(), fold: m.fold, unit: '个文件', sqOf: (n, mode) => archSquare(n, mode), tip: tipOf('arch'),
    isOpen: (n) => n === root || forced.has(n.id) || m.aopen[n.id] === true,
    label: (n) => (leaf(n) ? { a: '', b: '' } : { a: fmt(n.leaves) + ' 个文件', b: '' }),
  };
  let flat;
  if (work) {
    /* the changed submodules (not each file), the selection and up to 12 hits are the paths drawn (Done:2584-2593) */
    const targets = [...new Set(workFiles.map((f) => byId!.get(f)!.parent ?? f)), ...(sel === null ? [] : [sel]), ...(hits.length <= 12 ? hits : [])];
    const onPath = new Set([root.id]);
    for (const t of targets) for (let n = byId!.get(t); n !== undefined && !onPath.has(n.id); n = byId!.get(n.parent ?? '')) onPath.add(n.id);
    const restLine = (rest: readonly MapNode[], hasPath: boolean) => (!hasPath && rest.every((k) => k.kind === 'file')
      ? '改动 ' + String(rest.reduce((a, k) => a + k.touched, 0)) + ' / ' + String(rest.length) + ' 个文件' : archRestLine(rest, hasPath));
    flat = (outline ? focusOutline : focusTree)({ ...o, onPath, restLine });
  } else flat = outline ? flatOutline(o) : flatTree(o);
  const layout = thumbLayout({ map: 'arch', view: outline ? 'outline' : 'tree', rows: o, flat, userOpen: m.aopen });
  const at = thumbOffset(layout, null, sel, { w: 448, h: 760 });
  const hoverN = m.hover !== null ? byId!.get(m.hover) ?? null : null;
  let card = null;
  const place = hoverN === null ? null : thumbCardAt(layout, hoverN.id, at);
  if (hoverN !== null && place !== null) {
    card = (
      <HoverCard name={hoverN.name} placement={{ kind: 'map', box: place.box, side: 'below', within: '.pane' }}
        lead={'sq z10 ' + (leaf(hoverN) ? sqClassOf(hoverN.st) : 's-' + hoverN.worstAll)}
        state={leaf(hoverN) ? { word: W[hoverN.st] ?? '', tx: 'tx-' + hoverN.st, tail: '' } : { word: countLine(hoverN, 'arch'), tx: 'tx-plain', tail: '' }}
        rows={[...(hoverN.parent !== null ? [{ k: '归属', v: shortPath(tree, hoverN) }] : []),
          ...(hoverN.source.sem ? [{ k: '语义', v: hoverN.source.sem, clamp2: true }] : [])]}
        hint={cardHint(flat.rows, hoverN.id, sel)} />
    );
  }
  const pick = (row: { id: string; canOpen: boolean; open: boolean }) => {
    if (!row.canOpen) patch({ asel: m.asel === row.id ? null : row.id, hover: null });
    else if (!row.open) patch({ asel: row.id, aopen: { ...m.aopen, [row.id]: true }, hover: null });
    else if (m.asel === row.id) patch({ aopen: { ...m.aopen, [row.id]: false }, hover: null });
    else patch({ asel: row.id, hover: null });
  };
  const pinned = m.pins.filter((p) => p.kind === 'arch' && byId!.has(p.id)).slice(-1)[0]?.id;
  const detId = sel ?? pinned ?? null;
  const detN = detId === null ? null : byId!.get(detId)!;
  return (
    <>
      {tools}
      <div className="pbody">
        {m.aroot !== null && root !== tree.root ? (
          <Crumbs items={crumbsOf(tree, root.id).map((c, i, all) => ({ label: c.name, current: i === all.length - 1,
            onGo: () => patch({ aroot: c.parent === null ? null : c.id, hover: null }) }))} />
        ) : null}
        <MapThumb rows={layout.flat.rows} treeClass={'tree ' + (outline ? 'g-outline outline' : 'g-tree') + (flat.focus ? ' focus' : '')} view={at} card={card}
          on={{
            pick: (row, square) => {
              if (row.kind === 'fold') { patch({ fold: { ...m.fold, [row.id]: true } }); return; }
              if (square === undefined) { pick(row as unknown as { id: string; canOpen: boolean; open: boolean }); return; }
              patch(square.isGroup ? { asel: square.id, aopen: { ...m.aopen, [row.id]: true }, hover: null } : { asel: m.asel === square.id ? null : square.id, hover: null });
            },
            pin: (id) => patch((was) => pinPatch(was, 'arch', id, [])), hover: (id) => patch({ hover: id }),
            tab: (id, name) => { patch({ hover: null }); open.tab('arch', id, name); },
          }} />
        {work && workFiles.length === 0 && sel === null && hits.length === 0 ? (
          <p className="pnote">现在没有执行中、需要你决定或失败的任务在改文件。<button className="link" type="button" onClick={() => patch({ ascope: 'all', hover: null })}>切到全部看整棵树</button></p>
        ) : null}
      </div>
      {detN !== null ? <ArchDetail n={detN} tree={tree} taskTree={taskTree} m={m} patch={patch} root={root} go={go} open={open} page={false} /> : null}
    </>
  );
}

/**
 * An architecture node's detail (Done `archDetail` :2645-2672 in data mode): the Tasks that changed it (eight by name),
 * its imports (no read gives them: `—`), its path. No owner is read, so the agent is `—`.
 */
function ArchDetail({ n, tree, taskTree, m, patch, root, go, open, page }: { n: MapNode<GoalsArchNode & MapSource>; tree: MapTree; taskTree: MapTree | null;
  m: MapUi; patch: DoneMapProps['patch']; root: MapNode; go(id: string): void; open: DoneMapProps['open']; page: boolean }) {
  const frame = page ? { acts: [], pins: [], pinned: false } : detailFrame(m, patch, 'arch', n, tree, root, (x) => archSquare(x, 'collapsed'), go);
  const ids = new Set<string>();
  const walk = (x: MapNode<GoalsArchNode & MapSource>) => { (x.source.tasks ?? []).forEach((t) => ids.add(t)); x.kids.forEach(walk); };
  walk(n);
  const known = [...ids].filter((t) => taskTree?.byId.has(t));
  const rel: NodeDetailRelation[] = [
    { k: '任务', files: [], lines: [],
      items: known.slice(0, 8).map((t) => ({ name: taskTree!.byId.get(t)!.name, sq: 'sq z8 ' + sqClassOf(taskTree!.byId.get(t)!.st), onGo: () => open.task(t) })),
      text: known.length === 0 ? (ids.size > 0 ? '—' : '本目标没有任务改动这里') : known.length > 8 ? '另有 ' + String(known.length - 8) + ' 个任务' : null },
    ...(n.kind !== 'system' ? [{ k: '依赖', items: [], files: [], lines: [], text: '—' }] : []),
  ];
  const path = n.source.path ?? '';
  if (path !== '') rel.push({ k: '路径', items: [], lines: [], text: null, files: [fileOf(path, open)] });
  const group = !leaf(n);
  const changers = n.source.tasks?.length ?? 0;
  return (
    <NodeDetail {...frame} sq={'sq ' + (group ? 's-' + n.worstAll : sqClassOf(n.st))} name={n.name} tx={group ? 'tx-plain' : 'tx-' + n.st}
      word={group ? countLine(n, 'arch') : W[n.st] ?? ''} why={!group && changers > 0 ? '：' + String(changers) + ' 个任务改动它' : ''}
      crumbs={crumbRow(tree, n.id, go)}
      sem={n.source.sem || '—'} rel={rel} page={page}
      acts={[...(n.kind === 'file' ? [{ label: '打开文件', onGo: () => open.file(n.id) }] : []), ...(frame.acts ?? [])]} />
  );
}
