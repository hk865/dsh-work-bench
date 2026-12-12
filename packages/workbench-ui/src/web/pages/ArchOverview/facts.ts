/**
 * The page's words, owners, hover cards and details (ArchOverview.dc.html :559-2124, data side only): the actual
 * change wording (R32), the count lines, 负责 from the work lines, 语义 from the anchor note, and the node, folder
 * and edge details. Pure over one read (`ArchMap` + `ArchOverviewData`); a detail's buttons call the page's `Nav`.
 */
import type { ArchDeepenRow, ArchOverviewData } from '../../view-model/arch-overview.js';
import { edgeKindOf, type ArchMap, type GraphLayout } from '../../maps/arch-layout.js';
import { WG, type ArchNode, type EdgeKind, type LevelEdge } from '../../maps/arch-repo.js';
import { STATE_RANK, sqClassOf, stateRank } from '../../maps/state.js';
import { fmtCount as fmt } from '../../view-model/text.js';
import type { HoverCardProps } from '../../components/HoverCard/index.js';

/** One read: the layout model and the adapted data. */
export type Ctx = { map: ArchMap; data: ArchOverviewData };

/** What a click changes on the page (`set` merges into the page state; `show` opens a node where it lives). */
export type Nav = {
  set(patch: Partial<ArchUi>): void;
  show(id: string): () => void;
  deepen(row: ArchDeepenRow): void;
};

/** The page state a click can change (the board's `state`). */
export type ArchUi = {
  aroot: string; asel: string | null; hover: string | null; hoverE: string | null; q: string; workOnly: boolean;
  legend: boolean; view: 'sem' | 'dir';
  exploreBusy: Record<string, boolean>; exploreFailed: Record<string, string>;
  deepenBusy: Record<string, boolean>; deepenFailed: Record<string, string>;
  commitOpen: string | null; commitDraft: string | null; commitBusy: boolean; commitError: string;
  semOn: boolean; semPick: string | null | undefined; semPair: string | null; semFlow: string | null; semHover: string | null;
  semBusy: string | null; semError: string; semErrorFor: string | null; semRemoved: boolean; semStale: boolean;
};

const words = (c: Ctx): Record<string, string> => c.data.words;
const countWords = (c: Ctx): Record<string, string> => ({ ...c.data.words, waiting: '已暂停', none: '未改动' });

export const sqAt = sqClassOf;
/** A group's square: the planned task state, never a fill for actual changes. */
export const archSq = (n: ArchNode): string => 's-' + (n.worstAll || n.st || 'none');

/** The one actual-change wording for a card, detail, row or count line (R32): a planned task state wins unless
 * `showStatus` is off; a complete read with nothing writes 改动 0; with no change read, or an incomplete one that
 * cannot call a node unchanged, it says nothing (polish 121-178 package 3: no 还没接通 on the map). */
export function changeText(c: Ctx, n: ArchNode, showStatus = true): string {
  const C = c.data.changes;
  if (C === null) return '';
  if (showStatus && n.st !== 'none') return words(c)[n.st] ?? '';
  if (n.touched > 0) return (C.complete ? '改动 ' : '改动至少 ') + fmt(n.touched);
  if (n.possible) return '可能改过';
  return C.complete ? '改动 0' : '';
}
/** The words that are there, joined (a part with nothing to say leaves no separator). */
const joined = (parts: readonly string[], by = ' · ') => parts.filter((p) => p !== '').join(by);

export function countLine(c: Ctx, n: ArchNode): string {
  const W = countWords(c);
  const parts = STATE_RANK.filter((k) => n.cnt[k] && k !== 'none').map((k) => W[k] + ' ' + fmt(n.cnt[k]!));
  return joined([nodeCount(c, n), ...parts]);
}

export function cardCount(c: Ctx, n: ArchNode): string {
  const W = countWords(c);
  const parts = ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting'].filter((k) => n.cnt[k]).map((k) => W[k] + ' ' + fmt(n.cnt[k]!));
  return [joined([changeText(c, n, false), fmt(n.leaves) + ' 个文件'], ' / ')].concat(parts).join(' · ');
}

export const nodeCount = (c: Ctx, n: ArchNode): string => joined([fmt(n.leaves) + ' 个文件', changeText(c, n, false)]);

export function crumbsOf(c: Ctx, id: string): ArchNode[] {
  return c.map.repo.anc(id).map((a) => c.map.node(a)).filter((n): n is ArchNode => n !== null);
}

export function shortPath(c: Ctx, id: string): string {
  const cr = crumbsOf(c, id); const up = cr.slice(1, -1).map((x) => x.name);
  return up.length ? up.join(' / ') : cr.length > 1 ? cr[0]!.name : '';
}

export function tip(c: Ctx, n: ArchNode): string {
  return joined([n.name, n.kids.length ? countLine(c, n) : n.st === 'none' ? changeText(c, n, false) : words(c)[n.st] ?? ''], '，');
}

/** 负责 (decisions 25 and 30) from the work lines: the root is 架构参谋's line; a file the line of its most urgent
 * planned task; a module its module-scoped line (lines/list groups.module), else 未分配. */
export function ownerOf(c: Ctx, id: string): string {
  const rail = c.data.rail;
  if (id === 'SYS') {
    const line = rail.rows.concat(rail.archived).find((r) => r.role === 'adviser' || r.id === 'adviser');
    return '架构参谋 · ' + (line ? line.word : '待命');
  }
  const n = c.map.node(id); const tm = c.data.taskModel;
  if (n && n.kind === 'file' && n.tasks.length) {
    const known = n.tasks.filter((t) => tm.byId[t]).sort((p, q) => stateRank(tm.byId[p]!.st) - stateRank(tm.byId[q]!.st));
    if (known.length) {
      const t = tm.byId[known[0]!]!; const o = rail.owners[t.id] || '未分配';
      return known.length > 1 && o.indexOf('未分配') === 0 ? t.name + '：' + o : o;
    }
  }
  if (n) {
    const groupOwner = rail.groups[n.id] || '还没有工作线做过这里的任务';
    return groupOwner !== '还没有工作线做过这里的任务' ? groupOwner : '未分配';
  }
  return '还没有工作线负责这里的文件';
}

/** The first anchor note of a file or module, as one line (the detail's 语义 until the 注记 column lands). */
export function noteTextOf(c: Ctx, id: string): string {
  const n = c.map.node(id); if (!n) return '';
  const key = n.kind === 'file' ? 'file:' + n.path : 'module:' + String(n.id).split('#')[0];
  const item = c.data.notes[key]?.items[0]; if (!item) return '';
  const S = item.sections || {};
  const states: Record<string, string> = { verified: '已验证', needs_verification: '待验证', unchecked: '未核验', broken: '已失效', unverifiable: '无法验证', stale: '待复核' };
  const status = String(S['status'] ?? '');
  return [(item.label ?? '').replace(/ · (verified|needs_verification|unchecked|broken|unverifiable|stale)$/, ''), states[status] ?? status, S['conclusion'], S['decided'], S['open'], S['next'], S['risks']].filter(Boolean).join('；');
}

/** A file has no semantics until its anchor note is read. */
export function semOf(c: Ctx, n: ArchNode): string {
  return noteTextOf(c, n.id) || (n.kind === 'file' ? '' : n.sem || '');
}

const EDGE_KIND: Record<string, string> = { module_dependency: '模块依赖', interface_uses: '接口引用', type_references: '类型引用', calls: '调用' };
export function edgeName(c: Ctx, e: LevelEdge): string {
  const base = c.map.node(e.from)!.name + ' → ' + c.map.node(e.to)!.name;
  const k = e.rawKind ? EDGE_KIND[e.rawKind] : undefined;
  return k ? base + '（' + k + '）' : base;
}
/** An observed edge has no declaration standing; an unobserved catalog dependency says exactly that. */
export const edgeStatus = (e: LevelEdge): string => (e.decl ? '架构目录声明了这条依赖，当前观测没有引用' : '');
export const edgeWord = (e: LevelEdge): string => (e.decl ? '没有引用' : e.noCount ? '' : fmt(e.n) + ' 处引用');

/** A hover card without its place. */
export type Card = Omit<HoverCardProps, 'placement'>;

export function nodeCard(c: Ctx, id: string, hint: string, extra: Array<{ k: string; v: string }> = []): Card {
  const tm = c.data.taskModel; const n = c.map.node(id)!;
  const path = n.kind === 'folder' ? 'WorkGraph（按文件夹观测）' : shortPath(c, id); const sem = semOf(c, n);
  const rows = [...(path ? [{ k: '归属', v: path }] : []), { k: '负责', v: ownerOf(c, id) }, ...(sem ? [{ k: '语义', v: sem, clamp2: true }] : []), ...extra];
  if (n.kids.length) return { name: n.name, lead: 'sq z10 ' + archSq(n), state: { word: cardCount(c, n), tx: 'tx-plain', tail: '' }, rows, hint };
  const known = n.tasks.filter((t) => tm.byId[t]);
  const change = changeText(c, n, false);
  return { name: n.name, lead: 'sq z10 ' + sqAt(n.st), state: { word: changeText(c, n), tx: 'tx-' + n.st, tail: n.st !== 'none' && change !== '' ? ' · ' + change : '' },
    rows, hint, items: known.length ? { k: '任务', list: known.slice(0, 3).map((t) => ({ name: tm.byId[t]!.name, sq: 'sq z8 ' + sqAt(tm.byId[t]!.st) })),
      more: known.length > 3 ? '另有 ' + (known.length - 3) + ' 个任务' : null } : undefined };
}

export function edgeCard(c: Ctx, e: LevelEdge): Card {
  const status = edgeStatus(e); const lvl = c.map.node(e.lid!)!;
  return { name: edgeName(c, e), state: { word: edgeWord(e), tx: 'tx-plain', tail: status ? ' · ' + status : '' },
    rows: [{ k: '归属', v: lvl.name + (e.view === 'dir' ? '（按文件夹观测）' : '') }, { k: '负责', v: '引用方 ' + c.map.node(e.from)!.name + '：' + ownerOf(c, e.from) },
      { k: '语义', v: '', clamp2: true }], hint: '点一下看这条引用用到了哪些文件' };
}

/** A node's references at its own level, in words: how many it depends on and how many depend on it.
 *  `graphLay` 已经由渲染按当前画布宽度算好时直接复用，避免再发一次无宽度 `layout`（无宽度缓存会多算一份、
 *  也不该反过来影响有宽度布局正在用的分类）。 */
export function nodeRefs(c: Ctx, id: string, lid: string, view: 'sem' | 'dir', graphLay?: GraphLayout) {
  const lay = graphLay ?? c.map.layout(lid, view); const E = c.map.edges(lid, view);
  const outs = E.list.filter((e) => e.from === id && !e.decl); const ins = E.list.filter((e) => e.to === id && !e.decl);
  return { outs, ins, io: '依赖 ' + outs.length + ' · 被依赖 ' + ins.length, dense: lay.mode === 'graph' && lay.dense };
}

/* ------------------------------------------------------------------ details */

export type DetailItem = { name: string; sq: string | null; num: string | null; go(): void };
export type DetailGroup = { k: string; items: DetailItem[]; spans: Array<{ sq: string; name: string }>; files: Array<{ full: string; parts: string[] }>; text: string | null };
export type DetailView = {
  isEdge: boolean; sq: string | null; name: string; tx: string; word: string; why: string;
  crumbs: Array<{ name: string; current: boolean; go(): void }>; agent: string; sem: string; rel: DetailGroup[];
  acts: Array<{ label: string; off: boolean; go(): void }>; deepenState: string | null; deepenFailed: string | null;
  filePath?: string | null | undefined;
  close(): void;
};

const grp = (k: string, o: Partial<DetailGroup> = {}): DetailGroup => ({ k, items: [], spans: [], files: [], text: null, ...o });
const pathParts = (p: string) => { const a = p.split('/'); return { full: p, parts: a.map((x, ii) => (ii < a.length - 1 ? x + '/' : x)) }; };
const close = (nav: Nav) => () => nav.set({ asel: null, hover: null, hoverE: null });

function taskRel(c: Ctx, n: ArchNode): DetailGroup {
  const tm = c.data.taskModel; const taskIds: string[] = [];
  const w = (x: ArchNode) => { x.tasks.forEach((t) => { if (taskIds.indexOf(t) < 0) taskIds.push(t); }); x.kids.forEach(w); };
  w(n);
  const known = taskIds.filter((t) => tm.byId[t]);
  /* Planned files are not an actual-change aggregate; do not word them as 改动. */
  return grp('任务', { spans: known.slice(0, 8).map((t) => ({ name: tm.byId[t]!.name, sq: 'sq z8 ' + sqAt(tm.byId[t]!.st) })),
    text: !known.length ? ('暂无关联任务') : known.length > 8 ? '另有 ' + (known.length - 8) + ' 个任务' : null });
}

export function nodeDetail(c: Ctx, nav: Nav, id: string, lid: string, deepen: { busy: Record<string, boolean>; failed: Record<string, string> }, canvasWidth?: number): DetailView | null {
  const R = c.map.repo; const n = R.byId[id];
  if (!n) return null;
  const crumbs = crumbsOf(c, id).map((x, ii, a) => ({ name: x.name, current: ii === a.length - 1, go: nav.show(x.id) }));
  const isGroup = n.kids.length > 0;
  const rel: DetailGroup[] = [];
  if (n.kind !== 'file' && n.parent) {
    const par = R.byId[n.parent]!; const parLay = c.map.layout(par.id, 'sem', canvasWidth);
    const kindOf = (e: LevelEdge): EdgeKind => (parLay.mode === 'graph' ? edgeKindOf(parLay, e) : e.kind ?? 'none');
    const PE = c.map.edges(par.id, 'sem');
    const outs = PE.list.filter((e) => e.from === id).sort((a, b) => b.n - a.n);
    const ins = PE.list.filter((e) => e.to === id).sort((a, b) => b.n - a.n);
    const it = (e: LevelEdge, other: string): DetailItem => ({ name: c.map.node(other)!.name, num: e.decl ? '已声明' : e.noCount ? '引用次数未知' : fmt(e.n) + ' 条引用', sq: null,
      go: () => nav.set({ aroot: n.parent!, view: 'sem', asel: e.id, hover: null, hoverE: null }) });
    if (n.kind !== 'band' || outs.length || ins.length) {
      const fo = outs; const ko = outs.filter((e) => kindOf(e) === 'back');
      const fi = ins; const ki = ins.filter((e) => kindOf(e) === 'back');
      rel.push(grp('依赖', { items: fo.map((e) => it(e, e.to)), text: fo.length ? null : '不引用同一层的其它节点' }));
      rel.push(grp('被依赖', { items: fi.map((e) => it(e, e.from)), text: fi.length ? null : '同一层没有节点引用它' }));
      if (ko.length || ki.length) {
        const sc = PE.scc[id];
        const arrow = (e: LevelEdge, other: string, mark: string) => ({ ...it(e, other), name: mark + ' ' + c.map.node(other)!.name });
        rel.push(grp('逆向', { items: ko.map((e) => arrow(e, e.to, '→')).concat(ki.map((e) => arrow(e, e.from, '←'))),
          text: '逆着分层方向，构成观测到的循环' + (sc && sc.size > 1 ? '（与 ' + sc.members.filter((m) => m !== id).map((m) => c.map.node(m)!.name).join('、') + ' 一起）' : '') + '。' }));
      }
    }
    if (par.id === WG) {
      /* the board's 目录 row: the data has no file folder, so every child counts as 根目录 */
      rel.push(grp('目录', { text: '文件现在在 ' + (n.kids.length ? '根目录 ' + n.kids.length : '') }));
    }
  }
  if (n.kind === 'file' && /^src\//.test(id)) {
    /* No public file-to-file read: one quiet sentence that the references between files are not listed here (polish
       121-178 package 3, not 还没接通) */
    rel.push(grp('引用', { text: '这里不列文件之间的引用' }));
  }
  rel.push(taskRel(c, n));
  const path = n.kind === 'loose' ? (n.path ? n.path + '/' : '') + '*（不含子目录）' : n.kind === 'group' ? '' : n.path;
  if (path) rel.push(grp('路径', { files: [pathParts(path)] }));
  const acts: DetailView['acts'] = [];
  if (isGroup && id !== lid) acts.push({ label: '进入这一层', off: false, go: () => nav.set({ aroot: id, view: 'sem', hover: null, hoverE: null }) });
  /* A depth row names a catalog module whose workspace finished its initialization. While an unfinished deepen covers
     it there is no button, only the ruled state line; a failed write writes its text there until the next click. */
  const row = c.data.deepen.find((entry) => entry.moduleId === id) ?? null;
  const busy = !!deepen.busy[id]; const error = deepen.failed[id] || '';
  if (row && !row.deepening) acts.push({ label: '再深一层', off: busy, go: () => nav.deepen(row) });
  return { isEdge: false, sq: 'sq ' + (isGroup ? archSq(n) : sqAt(n.st)), name: n.name,
    tx: isGroup ? 'tx-plain' : 'tx-' + n.st, word: isGroup ? countLine(c, n) : n.st === 'none' ? changeText(c, n, false) : words(c)[n.st] ?? '',
    why: !isGroup && n.tasks.length ? '：' + joined([n.tasks.length + ' 个任务计划改它', changeText(c, n, false)]) : '',
    crumbs, agent: ownerOf(c, id), sem: semOf(c, n), rel, acts,
    deepenState: row && row.deepening ? '正在再深一层。' : null, deepenFailed: error !== '' ? error : null,
    filePath: n.kind === 'file' ? n.path : null,
    close: close(nav) };
}

/** A folder of the comparison overlay (WorkGraph · 按文件夹观测). */
export function folderDetail(c: Ctx, nav: Nav, fid: string, canvasWidth?: number): DetailView | null {
  const R = c.map.repo; const n = R.dirById[fid];
  if (!n) return null;
  c.map.layout(WG, 'dir', canvasWidth);
  const E = c.map.edges(WG, 'dir');
  const crumbs = [R.byId['SYS']!, R.byId[WG]!].map((x) => ({ name: x.name, current: false, go: () => nav.set({ aroot: x.id === 'SYS' ? 'SYS' : WG, asel: null, hover: null }) }))
    .concat([{ name: n.name + '（目录）', current: true, go: () => undefined }]);
  const outs = E.list.filter((e) => e.from === fid).sort((a, b) => b.n - a.n); const ins = E.list.filter((e) => e.to === fid).sort((a, b) => b.n - a.n);
  const it = (e: LevelEdge, other: string): DetailItem => ({ name: c.map.node(other)!.name, num: e.decl ? '已声明' : e.noCount ? '引用次数未知' : fmt(e.n) + ' 条引用', sq: null, go: () => nav.set({ asel: e.id, hover: null, hoverE: null }) });
  const rel: DetailGroup[] = [];
  rel.push(grp('依赖', { items: outs.map((e) => it(e, e.to)), text: outs.length ? null : '不引用别的目录' }));
  rel.push(grp('被依赖', { items: ins.map((e) => it(e, e.from)), text: ins.length ? null : '没有目录引用它' }));
  const sc = E.scc[fid];
  if (sc && sc.size > 1) {
    rel.push(grp('循环', { text: '按文件夹观测：与 ' + sc.members.filter((m) => m !== fid).map((m) => c.map.node(m)!.name).join('、') + ' 互相引用（' + sc.size + ' 个目录，' + E.cycles + ' 个基本循环）。按语义分组时不出现。' }));
  }
  const by: Record<string, number> = {}; n.kids.forEach((f) => { const g = R.byId[f.parent!]!; by[g.name] = (by[g.name] || 0) + 1; });
  rel.push(grp('声明', { text: '这个目录的文件在架构目录里分属 ' + Object.keys(by).sort((p, q) => by[q]! - by[p]!).map((k) => k + ' ' + by[k]).join('，') }));
  rel.push(taskRel(c, n));
  rel.push(grp('路径', { files: [pathParts(n.path + (n.id.indexOf(':files') >= 0 ? '/*（不含子目录）' : '/'))] }));
  return { isEdge: false, sq: 'sq ' + archSq(n), name: n.name + '（目录）', tx: 'tx-plain', word: countLine(c, n), why: '',
    crumbs, agent: ownerOf(c, WG), sem: n.sem || '', rel,
    acts: [{ label: '回到语义分组', off: false, go: () => nav.set({ view: 'sem', asel: null, hover: null, hoverE: null }) }],
    deepenState: null, deepenFailed: null, close: close(nav) };
}

export function edgeDetail(c: Ctx, nav: Nav, eid: string, canvasWidth?: number): DetailView | null {
  const R = c.map.repo; const parts = eid.split('|'); const lid = parts[1]!;
  if (!R.byId[lid]) return null;
  const view = String(parts[2]).indexOf('F:') === 0 ? 'dir' : 'sem';
  const lay = c.map.layout(lid, view, canvasWidth);
  const PE = c.map.edges(lid, view); const e = PE.byId[eid];
  if (!e) return null;
  const A = c.map.node(e.from)!; const B = c.map.node(e.to)!;
  const crumbs = crumbsOf(c, lid).map((x, ii, a) => ({ name: x.name, current: ii === a.length - 1,
    go: () => nav.set({ aroot: x.kids.length ? x.id : 'SYS', hover: null, hoverE: null }) }));
  const rel: DetailGroup[] = [];
  const status = edgeStatus(e);
  if (status) rel.push(grp('声明', { text: status }));
  if (lay.mode === 'graph' && edgeKindOf(lay, e) === 'back' && e.inCycle) rel.push(grp('循环', { text: PE.scc[e.from]!.members.map((m) => c.map.node(m)!.name).join('、') + ' 互相引用（观测）' }));
  if (!e.decl) {
    if (!e.noCount) rel.push(grp('引用处数', { text: fmt(e.n) + ' 处引用' }));
    /* no public read of which files make the references: one quiet sentence, as a file's 引用 (W4, not 还没接通) */
    rel.push(grp('来源文件', { text: '这里不列引用出自哪些文件' }));
  }
  const acts: DetailView['acts'] = [];
  if (A.kind !== 'folder' && A.kids.length) acts.push({ label: '进入 ' + A.name, off: false, go: () => nav.set({ aroot: A.id, view: 'sem', asel: A.id, hover: null, hoverE: null }) });
  if (B.kind !== 'folder' && B.kids.length) acts.push({ label: '进入 ' + B.name, off: false, go: () => nav.set({ aroot: B.id, view: 'sem', asel: B.id, hover: null, hoverE: null }) });
  return { isEdge: true, sq: null, name: edgeName(c, e), tx: 'tx-plain', word: edgeWord(e), why: '',
    crumbs, agent: '引用方 ' + A.name + '：' + ownerOf(c, e.from), sem: '', rel, acts, deepenState: null, deepenFailed: null, close: close(nav) };
}
