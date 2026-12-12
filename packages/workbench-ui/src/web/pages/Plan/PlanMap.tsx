/**
 * The right panel's two maps on the Plan page (Plan:1188-1382, data mode Plan:5331-5632 and `auxRenderVals`
 * :6452-6532): 任务图 is the selected Goal's adopted plan as goal → stage → its tasks on the combs (never deeper),
 * a thumbnail that pans when it does not fit; 架构图 is the adopted architecture in 当前工作 (the paths to the files in
 * work) or 全部. The layout is `maps/`, the rows `MapThumb`, the detail `NodeDetail`; the tool row, the scope row and
 * the legend keep Plan's own words. The sample's goal-1 overlap (`g1Touch`) and “这一版的改动” are not drawn.
 */
import { useMemo, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { pageTextOf } from '../../api/error-text.js';
import { useCoreQueries, useCoreQuery, usePageQuery } from '../../api/hooks.js';
import type { AuxState } from '../../components/AuxPanel/index.js';
import { Button } from '../../components/Button/index.js';
import { FullPageLink, TASK_MAP_BIG_TITLE } from '../../components/FullPageLink/FullPageLink.js';
import { HoverCard } from '../../components/HoverCard/index.js';
import { MapLegend, SHADES_ROW, squares, type LegendBody } from '../../components/MapLegend/index.js';
import { MapThumb, usePanZoom } from '../../components/MapThumb/index.js';
import { crumbRow, NodeDetail, readNodeDetail, type NodeDetailProps, type NodeDetailRelation } from '../../components/NodeDetail/index.js';
import { hrefOf } from '../../hrefs.js';
import { flatTree } from '../../maps/flat-tree.js';
import { focusTree } from '../../maps/focus-tree.js';
import { relPath } from '../../maps/positions.js';
import { archRestLine, panelTextWidth } from '../../maps/rest-line.js';
import { focusSets, rowMarks, type BranchRow, type MapRow, type MapRowOptions } from '../../maps/rows.js';
import { archSquare, doneShare } from '../../maps/squares.js';
import { sqClassOf, STATE_RANK } from '../../maps/state.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import { thumbBar, thumbCardAt, thumbLayout, thumbOffset, thumbViewport, type ThumbBox, type ThumbPan } from '../../maps/thumb.js';
import { crumbNameOf, crumbsOf, finishTree, type MapNode, type MapTree } from '../../maps/tree.js';
import { auxTaskDetailOf } from '../../view-model/aux-panel.js';
import { catalogArchTree, goalTaskTree, type GoalsArchNode, type GoalsTaskNode } from '../../view-model/goals.js';
import type { NavData } from '../../view-model/nav.js';
import type { TaskMapGraphRead } from '../../view-model/task-map.js';
import { goalRefOf } from './queries.js';

/** The plan board's state words (Plan:1609) and the count words (`countWords`). */
const W: Record<string, string> = {
  decide: '需要你决定', failed: '失败', blocked: '受阻', running: '执行中', verifying: '验证中', waiting: '已暂停，可继续', claimable: '可领取',
  satisfied: '已满足', pending: '待执行', future: '未来意图', deferred: '已延后', cancelled: '已取消', none: '本方案不改动', empty: '本方案不改动',
};
const CW: Record<string, string> = { ...W, waiting: '已暂停', none: '不改动' };

/** What the page keeps about the maps: selections, hovers, the architecture's opened groups and range, the pan. */
export type MapPick = {
  sel: string | null; hl: string | null; hover: string | null; relHover: string | null;
  asel: string | null; aopen: Readonly<Record<string, boolean>>; ascope: 'work' | 'all';
  /** The conflict card's overlap files, lit on 全部 (B4). */
  conf: readonly string[] | null;
  legend: boolean; pan: ThumbPan | null; box: ThumbBox | null;
};
export const MAP_START: MapPick = { sel: null, hl: null, hover: null, relHover: null, asel: null, aopen: {}, ascope: 'work', conf: null,
  legend: false, pan: null, box: null };

type TaskSrc = GoalsTaskNode & { why?: string };
type ArchSrc = GoalsArchNode;

function countLine(n: MapNode, map: 'task' | 'arch'): string {
  const parts = STATE_RANK.filter((k) => (n.cnt[k] ?? 0) > 0 && k !== 'none' && k !== 'empty' && (map === 'arch' || k !== 'satisfied'))
    .map((k) => (CW[k] ?? k) + ' ' + fmt(n.cnt[k] ?? 0));
  if (map === 'arch') {
    return n.touched > 0 ? '要改 ' + fmt(n.touched) + ' / ' + fmt(n.leaves) + ' 个文件' + (parts.length ? ' · ' + parts.join(' · ') : '')
      : fmt(n.leaves) + ' 个文件，本方案不改动';
  }
  if (n.sat === n.leaves) return '全部已满足';
  return (n.sat > 0 ? String(n.sat) + '/' + String(n.leaves) + ' 已满足' + (parts.length ? ' · ' : '') : '') + parts.join(' · ');
}
function cardCount(n: MapNode, map: 'task' | 'arch'): string {
  const parts = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'].filter((k) => (n.cnt[k] ?? 0) > 0).map((k) => CW[k] + ' ' + fmt(n.cnt[k] ?? 0));
  if (parts.length === 0) return countLine(n, map);
  return [map === 'arch' ? '要改 ' + fmt(n.touched) + ' / ' + fmt(n.leaves) + ' 个文件' : String(n.sat) + '/' + String(n.leaves) + ' 已满足', ...parts].join(' · ');
}
const groupSq = (n: MapNode) => (n.worstAct !== null ? 's-' + n.worstAct : doneShare(n));
const leaf = (n: MapNode) => n.kids.length === 0;
/** 当前工作 with no file being worked on (Plan:5547); also the old board's words when no architecture is adopted, since its
 * scope note took the place first (lead 12-01: the old page's look wins over the spec's 还没有采纳的架构 there). */
const WORK_EMPTY = '现在没有执行中、需要你决定或失败的任务在改文件。切到“全部”看整棵树。';

/** The Goal the maps belong to: its square and word come from the read's display (`goalSt`, `goalWord`). */
type GoalLook = { st: string; word: string };

function taskTip(n: MapNode<TaskSrc>, goal: GoalLook): string {
  if (!leaf(n)) return n.name + '，' + (n.kind === 'goal' ? goal.word + ' · ' : '') + countLine(n, 'task');
  return n.name + '，' + (W[n.st] ?? n.st) + (n.why ? '：' + n.why : '');
}

/** Plan's own tree (Plan:5440-5468): the root, a stage-less task as one named row, each stage with its tasks on a comb. */
function planRows(tree: MapTree<TaskSrc>, o: MapRowOptions<TaskSrc>, goal: GoalLook): { rows: MapRow<TaskSrc>[]; height: number; focus: boolean } {
  const F = focusSets(o);
  const M = rowMarks(o, F);
  const root = tree.root;
  const anyLit = (list: readonly MapNode<TaskSrc>[]) => list.some(M.lit);
  const base = { gut: [] as string[], comb: [], mini: false, lb: 'tr-lb', b: '', open: false, canOpen: false, ex: null, title: null };
  const rows: BranchRow<TaskSrc>[] = [{
    ...base, kind: 'branch', id: root.id, node: root, depth: 0, top: 0, h: 34, mid: 17, type: 'root', open: true, elb: 'e none',
    cls: 'tr br root' + M.dim(root) + M.on(root) + M.mark(root), sqb: 'nc' + (root.kids.length ? ' stem' : '') + (anyLit(root.kids) ? ' lit' : '') + M.mark(root),
    sq: 'sq s-' + goal.st, name: root.name, a: String(root.sat) + '/' + String(root.leaves) + ' 已满足', tip: taskTip(root, goal),
  }];
  let y = 34;
  root.kids.forEach((g, i) => {
    const pos = { last: i === root.kids.length - 1, laterLit: anyLit(root.kids.slice(i + 1)) };
    const common = { ...base, kind: 'branch' as const, id: g.id, node: g, depth: 1, top: y, elb: M.elb(M.lit(g), pos), name: g.name, tip: taskTip(g, goal) };
    if (g.kind === 'task') {
      rows.push({ ...common, type: 'plain', h: 30, mid: 15, cls: 'tr br plain' + M.dim(g) + M.on(g) + M.mark(g), sqb: 'nc' + M.mark(g),
        sq: 'sq ' + sqClassOf(g.st), a: W[g.st] ?? '' });
      y += 30;
      return;
    }
    rows.push({ ...common, type: 'comb', h: 36, mid: 11, cls: 'tr br comb' + M.dim(g) + M.on(g) + M.mark(g),
      sqb: 'nc branch' + (anyLit(g.kids) ? ' blit' : '') + M.mark(g), sq: 'sq ' + doneShare(g),
      comb: g.kids.map((k, j) => ({ id: k.id, node: k, idx: j, isGroup: false, sq: 'sq ' + sqClassOf(k.st), tip: taskTip(k, goal),
        cls: 'cc' + (j === g.kids.length - 1 ? ' last' : '') + M.on(k) + (anyLit(g.kids.slice(j + 1)) ? ' thru' : '') + M.mark(k) + M.dim(k) })),
      a: String(g.sat) + '/' + String(g.leaves) + ' 已满足' });
    y += 36;
  });
  return { rows, height: y, focus: F.focus };
}

type DetailOpen = { file(path: string): void; tab(kind: 'task' | 'arch', id: string, name: string): void };

/** A node's detail from the tree alone (`taskDetOf`, Plan:5376-5399), shown until (and unless) the task's read answers. */
function treeTaskDetail(tree: MapTree<TaskSrc>, n: MapNode<TaskSrc>, goal: GoalLook, go: (id: string) => void,
  relOver: (id: string | null) => void, open: DetailOpen): NodeDetailProps {
  const item = (id: string, line: boolean) => {
    const k = tree.byId.get(id)!;
    return { name: k.name, sq: 'sq z8 ' + (leaf(k) ? sqClassOf(k.st) : groupSq(k)), onGo: () => go(id),
      ...(line ? { onOver: () => relOver(id), onOut: () => relOver(null) } : {}) };
  };
  const grp = (k: string, items: NodeDetailRelation['items'], text: string): NodeDetailRelation => ({ k, items, files: [], lines: [], text: text === '' ? null : text });
  let rel: NodeDetailRelation[];
  if (n.kind === 'task') {
    const deps = (n.source.deps ?? []).filter((d) => tree.byId.has(d));
    const next = [...tree.byId.values()].filter((t) => (t.source.deps ?? []).includes(n.id)).map((t) => t.id);
    rel = [grp('依赖', deps.map((d) => item(d, true)), deps.length ? '' : '无'), grp('后续', next.map((d) => item(d, true)), next.length ? '' : '无')];
    const files = n.source.files ?? [];
    if (files.length > 0) rel.push({ k: '文件', items: [], lines: [], text: null, files: files.map((path) => fileOf(path, open)) });
  } else rel = [grp(n.kind === 'goal' ? '阶段' : '任务', n.kids.map((k) => item(k.id, false)), '')];
  const isRoot = n.kind === 'goal';
  return {
    sq: 'sq ' + (leaf(n) ? sqClassOf(n.st) : isRoot ? 's-' + goal.st : groupSq(n)), name: n.name,
    tx: leaf(n) ? 'tx-' + n.st : isRoot ? 'tx-' + goal.st : 'tx-plain',
    word: leaf(n) ? W[n.st] ?? '' : isRoot ? goal.word : countLine(n, 'task'),
    why: leaf(n) ? (n.why ? '：' + n.why : '') : isRoot ? ' · ' + countLine(n, 'task') : '',
    crumbs: crumbRow(tree, n.id, go),
    agent: '—', sem: '', rel, pins: [], pinned: false,
    acts: [{ label: '新标签打开', onGo: () => open.tab('task', n.id, n.name) }],
  };
}

const fileOf = (path: string, open: DetailOpen) => ({
  parts: path.split('/').map((x, i, a) => (i < a.length - 1 ? x + '/' : x)), tip: '打开文件：' + path, onOpen: () => open.file(path),
});

/** The read detail (`auxTaskDetailOf`) in `NodeDetail`'s shape, its relations wired the way the tree's are. */
function readTaskDetailProps(view: Record<string, unknown>, base: NodeDetailProps, go: (id: string) => void,
  relOver: (id: string | null) => void, open: DetailOpen): NodeDetailProps {
  type Rel = { k: string; items?: { name: string; sq: string; id: string }[]; files?: { full: string }[]; lines?: string[]; hasText?: boolean; text?: string };
  const rel = (view.rel as Rel[]).map((g) => ({
    k: g.k, lines: g.lines ?? [], text: g.hasText ? g.text ?? '' : null,
    items: (g.items ?? []).map((it) => ({ name: it.name, sq: it.sq.replace(/\bs-pending\b/, 's-notyet'), onGo: () => go(it.id),
      onOver: () => relOver(it.id), onOut: () => relOver(null) })),
    files: (g.files ?? []).map((f) => fileOf(f.full, open)),
  }));
  return { ...base, word: String(view.word), why: String(view.why), rel };
}

type PaneProps = {
  m: MapPick;
  patch(p: Partial<MapPick>): void;
  scope: CoreScope;
  nav: NavData;
  goal: GoalLook;
  open: DetailOpen;
  readText: string;
};

/** 任务图: the kept tree in its viewport, the hover card, the dependency line while a relation is hovered, the detail. */
export function TaskMapPane({ m, patch, scope, nav, goal, open, readText }: PaneProps) {
  const shown = nav.goals.find((g) => g.goalId === nav.selectedGoalId) ?? null;
  const raw = useMemo(() => (shown === null ? null : goalTaskTree({ id: shown.goalId, name: shown.title, ordinal: shown.ordinal }, nav.tasks as never)), [shown, nav.tasks]);
  const tree = useMemo(() => (raw === null ? null : finishTree<TaskSrc>(raw, 'task')), [raw]);
  const onMap = (id: string | null): id is string => id !== null && tree !== null && tree.byId.has(id);
  const sel = onMap(m.sel) ? m.sel : null;
  const selN = sel === null || tree === null ? null : tree.byId.get(sel)!;
  const wantDetail = selN !== null && selN.kind === 'task' && nav.tasks !== null;
  const detailQ = usePageQuery('Plan', { part: 'detail', project: scope.projectId, goal: shown?.goalId ?? null, task: wantDetail ? sel : null },
    (client, signal) => (!wantDetail || shown === null ? Promise.resolve(null)
      : readNodeDetail(client, scope, goalRefOf(scope, shown.goalId), nav.tasks as unknown as TaskMapGraphRead, sel!, { state: selN!.st, why: '', reviewPending: false }, signal)
        .then((read) => read?.detail ?? null)));
  const cur = onMap(m.hl) ? m.hl : sel;
  const relSet = new Set(selN !== null && selN.kind === 'task' && m.hl === null
    ? [...(selN.source.deps ?? []).filter((d) => tree!.byId.has(d)), ...[...tree!.byId.values()].filter((t) => (t.source.deps ?? []).includes(selN.id)).map((t) => t.id)]
    : []);
  const o: MapRowOptions<TaskSrc> | null = tree === null ? null : {
    tree, root: tree.root, sel: cur, hits: [], rel: relSet, isOpen: () => true, fold: {}, unit: '项',
    sqOf: (n) => 'sq ' + doneShare(n), tip: (n) => taskTip(n, goal), label: () => ({ a: '', b: '' }),
  };
  const built = o === null || tree === null ? null : planRows(tree, o, goal);
  const layout = o === null || built === null ? null
    : thumbLayout({ map: 'task', view: 'kept', rows: o, flat: { rows: built.rows, focus: built.focus, height: built.height }, userOpen: {}, viewH: 750 });
  const vp = thumbViewport(m.box, { viewH: 750, hasDetail: selN !== null, detailH: 330 });
  const at = layout === null ? { x: 0, y: 0, canPan: false, cls: 'tp-view' } : thumbOffset(layout, m.pan, cur, vp);
  const pan = usePanZoom({ pans: layout?.pans ?? false, canPan: at.canPan, at, size: { width: layout?.width ?? 0, height: layout?.height ?? 0 },
    onPan: (x, y) => patch({ pan: { x, y, at: cur } }), onMeasure: (box) => patch({ box: { ...box, det: selN !== null } }) });
  if (tree === null || layout === null) return <MapBody note={readText !== '' ? readText : nav.goals.length === 0 ? '还没有目标' : ''} />;
  const hoverN = m.hover !== null ? tree.byId.get(m.hover) ?? null : null;
  let card = null;
  const place = hoverN === null ? null : thumbCardAt(layout, hoverN.id, at);
  if (hoverN !== null && place !== null) {
    const isTask = hoverN.kind === 'task';
    const note = isTask && detailQ.data != null && sel === hoverN.id && detailQ.data.cardStatus ? ' · ' + detailQ.data.cardStatus : '';
    const st = isTask ? hoverN.st : hoverN.kind === 'goal' ? goal.st : '';
    card = (
      <HoverCard name={hoverN.name} placement={{ kind: 'map', box: place.box, side: 'below', within: '.pane' }}
        lead={'sq z10 ' + (isTask ? sqClassOf(st) : hoverN.kind === 'goal' ? 's-' + st : groupSq(hoverN))}
        state={isTask ? { word: W[st] ?? '', tx: 'tx-' + st, tail: (hoverN.why ? '：' + hoverN.why : '') + note }
          : hoverN.kind === 'goal' ? { word: goal.word, tx: 'tx-' + st, tail: ' · ' + cardCount(hoverN, 'task') }
            : { word: cardCount(hoverN, 'task'), tx: 'tx-plain', tail: '' }}
        rows={[...(hoverN.parent !== null ? [{ k: '归属', v: crumbNameOf(tree.byId.get(hoverN.parent)!) }] : []), { k: '负责', v: '—' }]}
        hint={place.hint ?? (hoverN.id === sel ? '再点一次取消选中' : '点一下看详情')} />
    );
  }
  const rp = selN !== null && m.relHover !== null && relSet.has(m.relHover) ? (() => {
    const a = layout.pos.get(m.relHover!); const b = layout.pos.get(selN.id);
    if (a === undefined || b === undefined) return null;
    return (selN.source.deps ?? []).includes(m.relHover!) ? relPath(a, b, false) : relPath(b, a, false);
  })() : null;
  const pick = (id: string) => patch({ sel: m.sel === id ? null : id, hover: null, hl: null, relHover: null });
  const bar = thumbBar(layout, at, cur, {}, tree);
  return (
    <MapBody note={tree.root.kids.length === 0 ? '这个目标还没有采用的计划' : ''}>
      <MapThumb rows={layout.flat.rows} treeClass={'tree g-tree' + (built!.focus ? ' focus' : '')} view={at} pan={layout.pans ? pan : undefined}
        bar={{ ...bar, onBack: () => patch({ pan: null }) }} rel={rp} card={card}
        on={{ pick: (row, square) => pick(square?.id ?? row.id), pin: () => {}, tab: (id, name) => open.tab('task', id, name),
          hover: (id) => patch({ hover: id }) }} />
    </MapBody>
  );
}

/** The detail under 任务图 (or on a task's node page): the tree's, replaced by the task's read once it answers. */
export function TaskDetail({ id, patch, scope, nav, goal, open, page }: PaneProps & { id: string; page: boolean }) {
  const shown = nav.goals.find((g) => g.goalId === nav.selectedGoalId) ?? null;
  const raw = useMemo(() => (shown === null ? null : goalTaskTree({ id: shown.goalId, name: shown.title, ordinal: shown.ordinal }, nav.tasks as never)), [shown, nav.tasks]);
  const tree = useMemo(() => (raw === null ? null : finishTree<TaskSrc>(raw, 'task')), [raw]);
  const n = tree?.byId.get(id) ?? null;
  const wantDetail = n !== null && n.kind === 'task' && nav.tasks !== null;
  const detailQ = usePageQuery('Plan', { part: 'detail', project: scope.projectId, goal: shown?.goalId ?? null, task: wantDetail ? id : null },
    (client, signal) => (!wantDetail || shown === null ? Promise.resolve(null)
      : readNodeDetail(client, scope, goalRefOf(scope, shown.goalId), nav.tasks as unknown as TaskMapGraphRead, id, { state: n!.st, why: '', reviewPending: false }, signal)
        .then((read) => read?.detail ?? null)));
  if (tree === null || n === null || raw === null) return null;
  const go = (to: string) => patch({ sel: to, hover: null, hl: null, relHover: null });
  const relOver = (to: string | null) => patch({ relHover: to });
  let props = treeTaskDetail(tree, n, goal, go, relOver, open);
  if (detailQ.data != null) {
    props = readTaskDetailProps(auxTaskDetailOf(detailQ.data, raw, (tid) => crumbsOf(tree, tid).map((c) => ({ id: c.id, name: c.name }))),
      props, go, relOver, open);
  }
  return <NodeDetail {...props} page={page} onClose={page ? undefined : () => patch({ sel: null, relHover: null })} acts={page ? [] : props.acts} />;
}

/** 架构图: 当前工作 or 全部 of the adopted architecture, the conflict's overlap lit (B4), the hover card and the detail. */
export function ArchMapPane({ m, patch, scope, nav, open, readText, taskTree }: PaneProps & { taskTree: MapTree<TaskSrc> | null }) {
  const work = m.ascope !== 'all';
  const [archQ] = useCoreQueries<unknown>('architecture/read', [{ scope, input: { selection: { kind: 'current' } } }], { orNull: true });
  const workQ = useCoreQuery<{ files: { path: string }[] }>(work ? scope : null, 'architecture/work-scope', {});
  const workSet = useMemo(() => (workQ.data === undefined ? null : new Set(workQ.data.files.map((f) => f.path))), [workQ.data]);
  const raw = useMemo(() => (archQ?.data === undefined || (work && workSet === null) ? undefined
    : catalogArchTree(archQ.data, nav.projectName, nav.tasks as never, work ? workSet : null)), [archQ?.data, work, workSet, nav.projectName, nav.tasks]);
  const tree = useMemo(() => (raw == null ? null : finishTree<ArchSrc>(raw, 'file')), [raw]);
  const failed = archQ?.error ?? workQ.error ?? null;
  if (tree === null) {
    const note = failed !== null ? pageTextOf(failed) : raw === null ? (work ? WORK_EMPTY : '还没有采纳的架构') : readText;
    return <MapBody note={note} scopeRow={<ScopeRow m={m} patch={patch} note="" goalId={nav.selectedGoalId} />} />;
  }
  const byId = tree.byId;
  const files = [...byId.values()].filter((n) => n.kind === 'file').map((n) => n.id);
  const sel = m.asel !== null && byId.has(m.asel) ? m.asel : null;
  const hits = m.conf !== null ? m.conf.filter((f) => byId.has(f))
    : m.hl !== null && taskTree?.byId.get(m.hl) ? (taskTree.byId.get(m.hl)!.source.files ?? []).filter((f) => byId.has(f)) : [];
  const forced = new Set<string>();
  const upOpen = (id: string) => { for (let p = byId.get(id)?.parent ?? null; p !== null; p = byId.get(p)?.parent ?? null) forced.add(p); };
  if (sel !== null) upOpen(sel);
  hits.forEach(upOpen);
  const o: MapRowOptions<ArchSrc> = {
    tree, root: tree.root, sel, hits, rel: new Set(), fold: {}, unit: '个文件',
    isOpen: (n) => n === tree.root || forced.has(n.id) || m.aopen[n.id] === true,
    sqOf: (n, mode) => 'sq ' + (mode === 'root' ? (n.touched > 0 ? 's-pending' : 's-none') : archSquare(n, mode)),
    tip: (n) => n.name + '，' + (leaf(n) ? W[n.st] ?? '' : countLine(n, 'arch')),
    label: (n) => (leaf(n) ? { a: '', b: '' } : { a: fmt(n.leaves) + ' 个文件', b: '' }),
  };
  let flat;
  if (work) {
    const onPath = new Set([tree.root.id]);
    [...files, ...(sel === null ? [] : [sel]), ...hits].forEach((t) => {
      for (let n = byId.get(t); n !== undefined && !onPath.has(n.id); n = n.parent === null ? undefined : byId.get(n.parent)) onPath.add(n.id);
    });
    flat = focusTree({ ...o, onPath, restLine: (rest, hasPath, n, depth) => archRestLine(rest, hasPath,
      448 - depth * 22 - 22 - rest.length * 12 - 12 - panelTextWidth(n.name) - 14) });
  } else flat = flatTree(o);
  const layout = thumbLayout({ map: 'arch', view: 'tree', rows: o, flat, userOpen: {} });
  const at = thumbOffset(layout, null, sel, { w: 448, h: 760 });
  const areaOf = (id: string) => crumbsOf(tree, id).find((c) => c.kind === 'module')?.id ?? '';
  const note = m.conf !== null ? '两个目标都要改的 ' + String(hits.length) + ' 个文件'
    : work && files.length > 0 ? '正在处理 ' + String(files.length) + ' 个文件，在 ' + String(new Set(files.map(areaOf).filter((a) => a !== '')).size) + ' 个模块' : '';
  const hoverN = m.hover !== null ? byId.get(m.hover) ?? null : null;
  let card = null;
  const place = hoverN === null ? null : thumbCardAt(layout, hoverN.id, at);
  if (hoverN !== null && place !== null) {
    const known = (hoverN.source.tasks ?? []).filter((t) => taskTree?.byId.has(t));
    const up = crumbsOf(tree, hoverN.id).slice(1, -1).map((c) => c.name);
    card = (
      <HoverCard name={hoverN.name} placement={{ kind: 'map', box: place.box, side: 'below', within: '.pane' }}
        lead={'sq z10 ' + (leaf(hoverN) ? sqClassOf(hoverN.st) : 's-' + hoverN.worstAll)}
        state={leaf(hoverN) ? { word: W[hoverN.st] ?? '', tx: 'tx-' + hoverN.st, tail: '' } : { word: cardCount(hoverN, 'arch'), tx: 'tx-plain', tail: '' }}
        rows={[...(up.length ? [{ k: '归属', v: up.join(' / ') }] : []), { k: '负责', v: '—' },
          ...(hoverN.source.sem ? [{ k: '语义', v: hoverN.source.sem, clamp2: true }] : [])]}
        items={leaf(hoverN) && known.length > 0 ? { k: '任务', more: known.length > 3 ? '另有 ' + String(known.length - 3) + ' 个任务' : null,
          list: known.slice(0, 3).map((t) => ({ name: taskTree!.byId.get(t)!.name, sq: 'sq z8 ' + sqClassOf(taskTree!.byId.get(t)!.st) })) } : undefined}
        hint={hoverN.id === sel ? '再点一次取消选中' : leaf(hoverN) ? '点一下看详情' : '点一下展开'} />
    );
  }
  const pick = (row: MapRow<ArchSrc>, square?: { id: string; isGroup: boolean }) => {
    if (square !== undefined) {
      patch(square.isGroup && !(row.kind === 'branch' && row.mini) ? { asel: square.id, aopen: { ...m.aopen, [row.id]: true }, hover: null }
        : { asel: m.asel === square.id ? null : square.id, hover: null });
      return;
    }
    if (!row.canOpen) patch({ asel: m.asel === row.id ? null : row.id, hover: null });
    else if (!row.open) patch({ asel: row.id, aopen: { ...m.aopen, [row.id]: true }, hover: null });
    else if (m.asel === row.id) patch({ aopen: { ...m.aopen, [row.id]: false }, hover: null });
    else patch({ asel: row.id, hover: null });
  };
  return (
    <MapBody scopeRow={<ScopeRow m={m} patch={patch} note={note} goalId={nav.selectedGoalId} />}
      note={work && files.length === 0 && sel === null && hits.length === 0 ? WORK_EMPTY : ''}>
      <MapThumb rows={layout.flat.rows} treeClass={'tree g-tree' + (flat.focus ? ' focus' : '')} view={at} card={card}
        on={{ pick: (row, square) => pick(row as MapRow<ArchSrc>, square), pin: () => {}, tab: (id, name) => open.tab('arch', id, name),
          hover: (id) => patch({ hover: id }) }} />
    </MapBody>
  );
}

/** An architecture node's detail (`archDetail`, Plan:2525-2549 without the sample's owners, semantics and imports). */
export function ArchDetail({ id, tree, taskTree, patch, open, page }: { id: string; tree: MapTree<ArchSrc>; taskTree: MapTree<TaskSrc> | null;
  patch(p: Partial<MapPick>): void; open: DetailOpen; page: boolean }) {
  const n = tree.byId.get(id);
  if (n === undefined) return null;
  const ids = new Set<string>();
  const walk = (x: MapNode<ArchSrc>) => { (x.source.tasks ?? []).forEach((t) => ids.add(t)); x.kids.forEach(walk); };
  walk(n);
  const known = [...ids].filter((t) => taskTree?.byId.has(t));
  const rel: NodeDetailRelation[] = [{ k: '任务', files: [], lines: [],
    items: known.slice(0, 8).map((t) => ({ name: taskTree!.byId.get(t)!.name, sq: 'sq z8 ' + sqClassOf(taskTree!.byId.get(t)!.st),
      onGo: () => patch({ sel: t, hover: null, hl: null, relHover: null }) })),
    text: known.length === 0 ? '这个方案没有任务改动这里' : known.length > 8 ? '另有 ' + String(known.length - 8) + ' 个任务' : null }];
  const path = n.source.path ?? '';
  if (path !== '') rel.push({ k: '路径', items: [], lines: [], text: null, files: [fileOf(path, open)] });
  const group = !leaf(n);
  return (
    <NodeDetail sq={'sq ' + (group ? 's-' + n.worstAll : sqClassOf(n.st))} name={n.name} tx={group ? 'tx-plain' : 'tx-' + n.st}
      word={group ? countLine(n, 'arch') : W[n.st] ?? ''} why={!group && known.length > 0 ? '：' + String(known.length) + ' 个任务改动它' : ''}
      crumbs={crumbRow(tree, id, (to) => patch({ asel: to, hover: null }))}
      agent="—" sem={n.source.sem || '—'} rel={rel} pins={[]} pinned={false} page={page}
      onClose={page ? undefined : () => patch({ asel: null })}
      acts={page ? [] : [...(n.kind === 'file' ? [{ label: '打开文件', onGo: () => open.file(n.id) }] : []),
        { label: '新标签打开', onGo: () => open.tab('arch', id, n.name) }]} />
  );
}

/** The scope row on 架构图, the map and its own note (Plan:1189-1322; the legend hangs under the tool row). */
function MapBody({ note, scopeRow, children }: { note: string; scopeRow?: ReactNode; children?: ReactNode }) {
  return (
    <>
      {scopeRow}
      <div className="pbody">
        {children}
        {note !== '' ? <p className="pnote">{note}</p> : null}
      </div>
    </>
  );
}

function ScopeRow({ m, patch, note, goalId }: { m: MapPick; patch(p: Partial<MapPick>): void; note: string; goalId: string | null }) {
  return (
    <div className="pscope">
      <span className="note" title={note}>{note}</span>
      {m.conf !== null ? (
        <Button kind="icon" size="xs" icon="close" onClick={() => patch({ conf: null, hover: null })} aria-label="不再点亮重叠的文件" />
      ) : null}
      <FullPageLink to={hrefOf('architecture', { goal: goalId })} title="分层的模块图：模块之间的依赖和数据流，可以逐层进入">完整架构图</FullPageLink>
    </div>
  );
}

/** The map tool row (Plan:1189-1210): 当前工作 / 全部 on 架构图, the adopted version, 图例 and 整页查看 on 任务图. */
export function PlanMapTools({ arch, m, patch, meta, goalId }: { arch: boolean; m: MapPick; patch(p: Partial<MapPick>): void; meta: string; goalId: string | null }) {
  const work = m.ascope !== 'all';
  return (
    <div className="ptools">
      {arch ? (
        <div className="seg" role="group" aria-label="显示范围">
          <button className={'seg-btn' + (work ? ' is-on' : '')} type="button" aria-pressed={work} onClick={() => patch({ ascope: 'work', hover: null })}
            title="只画正在处理的文件的路径；每一层其余的节点折叠成分支上的小格子和一行说明">当前工作</button>
          <button className={'seg-btn' + (work ? '' : ' is-on')} type="button" aria-pressed={!work} onClick={() => patch({ ascope: 'all', hover: null })}
            title="整棵树：每个模块一条分支">全部</button>
        </div>
      ) : null}
      <span className="sp"></span>
      <span className="pmeta">{meta}</span>
      <button className={'seg-btn' + (m.legend ? ' is-on' : '')} type="button" onClick={() => patch({ legend: !m.legend })} aria-pressed={m.legend}>图例</button>
      {arch ? null : <FullPageLink to={hrefOf('tasks', { goal: goalId })} title={TASK_MAP_BIG_TITLE}>在大窗格里打开</FullPageLink>}
      {m.legend ? <MapLegend body={planLegendOf(arch)} within=".pane, [data-page]" onClose={() => patch({ legend: false })} /> : null}
    </div>
  );
}

/** Plan's legend (its own words): a plan's tasks before adoption are 未来意图; each map's samples and lines. */
function planLegendOf(arch: boolean): LegendBody {
  const states: Array<readonly [string, string]> = [['s-decide', '需要你决定'], ['s-running', '执行中'], ['s-waiting', '已暂停'], ['s-claimable', '可领取'],
    ['s-notyet', '待执行'], ['s-future', '未来意图'], ['s-cancelled', '已取消'], ...(arch ? [['s-none', '本目标未改动'] as const] : [])];
  const before = '方案采用前，它的任务都是未来意图：不领取、不执行。';
  return arch ? {
    states,
    rows: [{ sample: squares(['s-future', 's-none'], 'z8'), text: '当前工作：这一层其余的节点' }, { sample: squares(['s-pending', 's-none']), text: '一组：有没有改动' }],
    read: [before, '当前工作：分支上的小格子是这一层其余的节点，悬停看名字，点一下画出它的路径。',
      '一组的格子：展开时有改动是灰色，没有改动是空格；收起时显示其中最紧急的状态。'],
  } : {
    states, rows: [SHADES_ROW], read: [before, '一组的格子：按已满足的比例由深到浅，一项都没满足是半填的灰格；根格子是目标自己的状态。'],
  };
}

/** The architecture tree the detail and node pages look names up in; `null` until read. */
export function useArchTree(scope: CoreScope, nav: NavData, on: boolean): MapTree<ArchSrc> | null {
  const [archQ] = useCoreQueries<unknown>('architecture/read', on ? [{ scope, input: { selection: { kind: 'current' } } }] : [], { orNull: true });
  return useMemo(() => {
    const raw = archQ?.data == null ? null : catalogArchTree(archQ.data, nav.projectName, nav.tasks as never, null);
    return raw === null ? null : finishTree<ArchSrc>(raw, 'file');
  }, [archQ?.data, nav.projectName, nav.tasks]);
}

/** The task tree the detail and the architecture card look names up in. */
export function useTaskTree(nav: NavData): MapTree<TaskSrc> | null {
  const shown = nav.goals.find((g) => g.goalId === nav.selectedGoalId) ?? null;
  return useMemo(() => {
    const raw = shown === null ? null : goalTaskTree({ id: shown.goalId, name: shown.title, ordinal: shown.ordinal }, nav.tasks as never);
    return raw === null ? null : finishTree<TaskSrc>(raw, 'task');
  }, [shown, nav.tasks]);
}

