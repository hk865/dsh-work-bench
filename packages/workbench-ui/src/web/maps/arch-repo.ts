/**
 * The full architecture page's repository model and the references of one level (ArchOverview.dc.html
 * `repoFromData` :915, `levelEdges` :1172, `countCycles`/`fileCycles`/`cycleText` :1249-1296). Pure: the input is
 * the view-model's `ArchRepoModel` (`view-model/arch-overview.ts`), the output the tree, the reference index and, per
 * level and grouping, the edges between that level's children, the references that leave it and the observed cycles.
 * Only the data side of the board is here; its prototype sample and the fields only the sample had (`area`, `prop`,
 * `folder`, `late`, `testRefs`) are not (ruling 5).
 */
import type { ArchRepoEdge, ArchRepoModel, ArchRepoNode } from '../view-model/arch-overview.js';
import { stateRank, worstState } from './state.js';

export const WG = 'src/core/work-graph';

/** One node of the tree (a module, group, band, folder, loose bundle or file) with its counts under it. */
export type ArchNode = {
  id: string; name: string; kind: ArchRepoNode['kind']; path: string; sem: string;
  /** The planned task state of the node (the worst under it for a group). */
  st: string; tasks: string[]; kids: ArchNode[]; parent: string | null; depth: number;
  leaves: number; sat: number; touched: number; possible: boolean;
  /** Code files under the node (`src/**.ts…`). */
  code: number; cnt: Record<string, number>; worstAll: string;
};

/** A file reference: [the other end, type-only, count]. */
export type FileRef = [string, boolean, number | undefined];

export type ArchRepo = {
  root: ArchNode; byId: Record<string, ArchNode>; all: ArchNode[];
  fedges: Array<[string, string, boolean, number | undefined]>;
  imports: Record<string, FileRef[]>; importers: Record<string, FileRef[]>;
  anc(id: string): string[];
  work: string[]; workCounts: { files: number; modules: number } | null; onWork: Set<string>;
  wgDirs: ArchNode[]; dirById: Record<string, ArchNode>; fileDir: Record<string, string>;
  code: string[]; edgeKind: Record<string, ArchRepoEdge['kind']>; declared: Array<{ from: string; to: string }>;
};

export const isCode = (p: string): boolean => /^src\/.*\.(ts|tsx|mts|js|mjs)$/.test(p);

export function repoFromData(model: ArchRepoModel): ArchRepo {
  const byId: Record<string, ArchNode> = {}; const all: ArchNode[] = [];
  model.nodes.forEach((n) => {
    const node: ArchNode = { id: n.id, name: n.name, kind: n.kind, path: n.path, sem: n.responsibility,
      st: n.state || 'none', tasks: (n.taskIds || []).slice(), kids: [], parent: n.parentId || null, depth: 0,
      leaves: 0, sat: 0, touched: n.touched ?? 0, possible: n.possible === true, code: 0, cnt: {}, worstAll: 'none' };
    byId[n.id] = node; all.push(node);
  });
  const top = byId['SYS']!;
  all.forEach((n) => {
    if (n.id === top.id) return;
    /* A loose observed file has no declared owner; it is drawn only by the folder view, never in the declared tree. */
    if (n.kind === 'loose') return;
    const p = n.parent ? byId[n.parent] : undefined;
    if (p) { p.kids.push(n); n.parent = p.id; } else { n.parent = top.id; top.kids.push(n); }
  });
  const idx = (n: ArchNode, p: ArchNode | null, d: number) => { n.parent = p ? p.id : null; n.depth = d; n.kids.forEach((k) => idx(k, n, d + 1)); };
  idx(top, null, 0);
  const agg = (n: ArchNode) => {
    if (!n.kids.length) {
      const f = n.kind === 'file';
      n.leaves = f ? 1 : 0; n.sat = f && n.st === 'satisfied' ? 1 : 0; n.code = f && isCode(n.id) ? 1 : 0;
      n.cnt = {}; if (f) n.cnt[n.st] = 1;
      n.worstAll = n.st;
      return;
    }
    n.kids.forEach(agg);
    let leaves = 0; let sat = 0; let code = 0; let wa = 'none'; const cnt: Record<string, number> = {};
    n.kids.forEach((k) => {
      leaves += k.leaves; sat += k.sat; code += k.code;
      Object.keys(k.cnt).forEach((x) => { cnt[x] = (cnt[x] || 0) + k.cnt[x]!; });
      if (stateRank(k.worstAll) < stateRank(wa)) wa = k.worstAll;
    });
    /* The adapter's node state already includes a module's own task scope; keep it when the node has no files but a
       task claims the module. */
    const st = worstState(wa, n.st || 'none');
    Object.assign(n, { leaves, sat, code, cnt, worstAll: st, st });
  };
  agg(top);
  const ancMemo: Record<string, string[]> = {};
  const anc = (id: string): string[] => {
    const hit = ancMemo[id];
    if (hit) return hit;
    const out: string[] = []; let n = byId[id];
    while (n) { out.unshift(n.id); n = n.parent ? byId[n.parent] : undefined; }
    return (ancMemo[id] = out);
  };
  const dirById: Record<string, ArchNode> = {}; const wgDirs: ArchNode[] = [];
  model.dirNodes.forEach((d) => {
    const n: ArchNode = { id: d.id, name: d.name, kind: 'folder', path: d.path, sem: d.responsibility, parent: d.parentId || null,
      depth: 2, kids: [], st: d.state || 'none', tasks: (d.taskIds || []).slice(), leaves: d.counts ? d.counts.files : 0, sat: 0,
      touched: d.touched ?? 0, possible: d.possible === true, code: 0, cnt: {}, worstAll: d.state || 'none' };
    dirById[n.id] = n;
    if (n.parent === WG) wgDirs.push(n);
  });
  /* folder children point at the same file nodes */
  model.dirNodes.forEach((d) => {
    const dir = dirById[d.id]!;
    Object.keys(model.fileDir).forEach((fid) => {
      if (model.fileDir[fid] !== d.id) return;
      const file = byId[fid];
      if (file) dir.kids.push(file);
    });
    dir.code = dir.kids.filter((k) => k.code).length;
  });
  const fedges: ArchRepo['fedges'] = []; const imports: Record<string, FileRef[]> = {}; const importers: Record<string, FileRef[]> = {};
  const edgeKind: ArchRepo['edgeKind'] = {};
  model.edges.forEach((e) => {
    const t = e.kind === 'type_references';
    fedges.push([e.from, e.to, t, e.count]);
    (imports[e.from] = imports[e.from] || []).push([e.to, t, e.count]);
    (importers[e.to] = importers[e.to] || []).push([e.from, t, e.count]);
    edgeKind[e.from + '|' + e.to] = e.kind;
  });
  const work = model.workPaths.slice();
  const onWork = new Set<string>();
  work.forEach((f) => { anc(f).forEach((a) => onWork.add(a)); const dir = model.fileDir[f]; if (dir) onWork.add(dir); });
  model.workModules.forEach((id) => { if (byId[id]) onWork.add(id); });
  const code = all.filter((n) => n.kind === 'file' && isCode(n.id)).map((n) => n.id).sort();
  return { root: top, byId, all, fedges, imports, importers, anc, work, workCounts: model.workCounts, onWork, wgDirs,
    dirById, fileDir: model.fileDir, code, edgeKind, declared: model.declared };
}

/** How a level edge sits in the layout (set by the graph layout): along the layering, against it, or not drawn. */
export type EdgeKind = 'none' | 'fwd' | 'back';

/** An edge between two children of one level (`id` = `E|level|from|to`), or a semantic line routed like one. */
export type LevelEdge = {
  id: string; lid?: string; view?: 'sem' | 'dir'; from: string; to: string; n: number; nt?: number;
  tf?: Record<string, number>; sf?: Record<string, number>; rawKind?: ArchRepoEdge['kind'] | undefined;
  noCount?: boolean; decl?: boolean; inCycle?: boolean; kind?: EdgeKind;
  /* a semantic line (the page's own layer) */
  semText?: string; semCls?: string; semLane?: number; semGap?: boolean; semPairKey?: string; semLinkId?: string; semDot?: string;
};

/** A reference that leaves the level, named at the first level up where its two ends part. */
export type BoundaryRef = { lid: string; mine: string; other: string; n: number };
export type Scc = { id: number; size: number; members: string[] };

export type LevelEdges = {
  list: LevelEdge[]; map: Record<string, LevelEdge>; byId: Record<string, LevelEdge>; scc: Record<string, Scc>;
  cycles: number; bout: BoundaryRef[]; bin: BoundaryRef[];
};

/** The references between the children of `lid` (view `sem`: its semantic children; `dir`: WorkGraph's folders). */
export function levelEdges(R: ArchRepo, lid: string, view: 'sem' | 'dir'): LevelEdges {
  const L = R.byId[lid]!; const d = L.depth; const dir = view === 'dir';
  const rep = dir ? (f: string) => R.fileDir[f] || null : (f: string) => { const a = R.anc(f); return a[d] === lid && a.length > d + 1 ? a[d + 1]! : null; };
  /* A module-level edge endpoint has no child of this level to sit in; it is "inside" only when it is this level or
     one of its ancestors. */
  const moduleInside = (id: string) => { const n = R.byId[id]; return !!n && (n.kind === 'module' || n.kind === 'group') && R.anc(id).indexOf(lid) >= 0; };
  const map: Record<string, LevelEdge> = {}; const list: LevelEdge[] = [];
  const bout: Record<string, BoundaryRef> = {}; const bin: Record<string, BoundaryRef> = {};
  const leave = (outward: boolean, from: string, to: string, weight: number) => {
    const ai = R.anc(outward ? from : to); const ao = R.anc(outward ? to : from);
    let k = d - 1;
    while (k >= 0 && !(ao[k] === ai[k] && ao.length > k + 1 && ao[k + 1] !== ai[k + 1])) k -= 1;
    if (k < 0) return;
    const bag = outward ? bout : bin; const kk = ai[k]! + '|' + ao[k + 1]!;
    const it = bag[kk] || (bag[kk] = { lid: ai[k]!, mine: ai[k + 1]!, other: ao[k + 1]!, n: 0 });
    it.n += weight;
  };
  R.fedges.forEach((x) => {
    const ra = rep(x[0]); const rb = rep(x[1]);
    /* The fourth slot is `ArchRepoEdge.count`; an edge whose count is missing (an old scene) is unknown, not 1: it
       adds nothing and its line carries no count; `lpLayers`'s `e.n || 1` still gives it the layout weight 1. */
    const weight = x[3] === undefined ? 0 : x[3];
    if (ra && rb) {
      if (ra === rb) return;
      const k = ra + '|' + rb;
      let e = map[k];
      if (!e) {
        e = map[k] = { id: 'E|' + lid + '|' + ra + '|' + rb, lid, view, from: ra, to: rb, n: 0, nt: 0, tf: {}, sf: {}, rawKind: R.edgeKind[x[0] + '|' + x[1]] };
        list.push(e);
      }
      if (x[3] === undefined) e.noCount = true;
      e.n += weight; if (x[2]) e.nt! += 1;
      e.tf![x[1]] = (e.tf![x[1]] || 0) + 1; e.sf![x[0]] = (e.sf![x[0]] || 0) + 1;
    } else if (!dir && lid !== 'SYS' && (ra || rb)) {
      leave(!!ra, x[0], x[1], weight);
    } else if (!dir && lid !== 'SYS' && !ra && !rb) {
      /* a module-level edge (the only kind `architecture/query` publishes): it leaves this level when exactly one
         module end is this level or above */
      const out = moduleInside(x[0]); const inn = moduleInside(x[1]);
      if (out === inn) return;
      leave(out, x[0], x[1], weight);
    }
  });
  /* declared in the catalog but not referenced (drawn dotted). 语义视图把两端先上卷/投影到当前层的直系子级：
     父模块包含子模块时，子模块的声明依赖在父层与 SYS 层都落到父级代表节点上，不会因为端点不是本层直系子级
     而丢失（只在能映射到本层时追加；自环与已有真实观测边的端点对跳过）。 */
  if (!dir) {
    R.declared.forEach((dc) => {
      const ra = rep(dc.from); const rb = rep(dc.to);
      if (!ra || !rb || ra === rb) return;
      const k = ra + '|' + rb;
      if (map[k]) return;
      const e: LevelEdge = { id: 'E|' + lid + '|' + ra + '|' + rb, lid, view, from: ra, to: rb, n: 0, nt: 0, tf: {}, sf: {}, decl: true };
      map[k] = e; list.push(e);
    });
  }
  /* strongly connected groups among the children (observed cycles) */
  const ids = (dir ? R.wgDirs : L.kids).map((k) => k.id); const out: Record<string, string[]> = {}; ids.forEach((id) => { out[id] = []; });
  list.forEach((e) => { const o = out[e.from]; if (!e.decl && o && o.indexOf(e.to) < 0) o.push(e.to); });
  const scc = tarjan(ids, out);
  list.forEach((e) => { const a = scc[e.from]; e.inCycle = !e.decl && !!a && a === scc[e.to] && a.size > 1; });
  const byId: Record<string, LevelEdge> = {}; list.forEach((e) => { byId[e.id] = e; });
  return { list, map, byId, scc, cycles: dir ? countCycles(ids, out, 5000) : 0,
    bout: Object.values(bout).sort((a, b) => b.n - a.n), bin: Object.values(bin).sort((a, b) => b.n - a.n) };
}

function tarjan(ids: string[], out: Record<string, string[]>): Record<string, Scc> {
  const scc: Record<string, Scc> = {}; let ix = 0; const st: string[] = []; const on: Record<string, boolean> = {};
  const num: Record<string, number> = {}; const low: Record<string, number> = {}; let c = 0;
  const visit = (v: string) => {
    num[v] = low[v] = ix; ix += 1; st.push(v); on[v] = true;
    (out[v] ?? []).forEach((w) => {
      if (num[w] === undefined) { visit(w); low[v] = Math.min(low[v]!, low[w]!); } else if (on[w]) low[v] = Math.min(low[v]!, num[w]);
    });
    if (low[v] === num[v]) {
      const grp: string[] = []; let w: string;
      do { w = st.pop()!; on[w] = false; grp.push(w); } while (w !== v);
      grp.forEach((x) => { scc[x] = { id: c, size: grp.length, members: grp }; }); c += 1;
    }
  };
  ids.forEach((v) => { if (num[v] === undefined) visit(v); });
  return scc;
}

/** Elementary cycles of a small directed graph (each counted once, rooted at its first node in `ids`), up to `cap`. */
export function countCycles(ids: string[], out: Record<string, string[]>, cap: number): number {
  let count = 0;
  ids.forEach((s, si) => {
    const allowed: Record<string, boolean> = {}; ids.slice(si).forEach((x) => { allowed[x] = true; });
    const onStack: Record<string, boolean> = { [s]: true };
    const dfs = (v: string) => {
      (out[v] || []).forEach((w) => {
        if (count >= cap || !allowed[w]) return;
        if (w === s) { count += 1; return; }
        if (!onStack[w]) { onStack[w] = true; dfs(w); onStack[w] = false; }
      });
    };
    dfs(s);
  });
  return count;
}

/** File-level cycles among a set of src files: strongly connected groups over all references and over value ones. */
export function fileCycles(R: ArchRepo, ids: string[]): { value: number; typeOnly: number } {
  const inSet: Record<string, boolean> = {}; ids.forEach((f) => { inSet[f] = true; });
  const sccs = (valueOnly: boolean): string[][] => {
    const out: Record<string, string[]> = {};
    ids.forEach((f) => { out[f] = (R.imports[f] || []).filter((x) => inSet[x[0]] && x[0] !== f && !(valueOnly && x[1])).map((x) => x[0]); });
    const groups = new Map<number, string[]>();
    Object.values(tarjan(ids, out)).forEach((g) => { if (g.size > 1) groups.set(g.id, g.members); });
    return [...groups.values()];
  };
  const all = sccs(false); const val = sccs(true);
  const inVal: Record<string, boolean> = {}; val.forEach((g) => g.forEach((f) => { inVal[f] = true; }));
  return { value: val.length, typeOnly: all.filter((g) => !g.some((f) => inVal[f])).length };
}

/** The caption's cycle sentence for a set of files ('' with fewer than two code files). */
export function cycleText(R: ArchRepo, ids: string[]): string {
  const code = ids.filter(isCode);
  if (code.length < 2) return '';
  const c = fileCycles(R, code);
  if (!c.value && !c.typeOnly) return '文件之间没有环';
  if (!c.value) return '文件之间没有值依赖的环；只用类型的引用有 ' + c.typeOnly + ' 处成环';
  return '文件之间有 ' + c.value + ' 处值依赖的环' + (c.typeOnly ? '；只用类型的引用另有 ' + c.typeOnly + ' 处成环' : '');
}

export function filesUnder(n: ArchNode): string[] {
  const out: string[] = []; const w = (x: ArchNode) => { if (x.kind === 'file') out.push(x.id); else x.kids.forEach(w); }; w(n); return out;
}
