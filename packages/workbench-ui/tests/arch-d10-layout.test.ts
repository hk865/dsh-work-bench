/**
 * D10 修复回归测试：观测文件边按模块聚合、纯声明态纵向分层兜底、画布宽度自适应每行上限。
 *
 * 1. `projectFileGraphToObserved` 把 `file:` 依赖按最长合法路径前缀归属聚合成 `module:` 边后，
 *    经 `adaptArchOverview` → `ArchMap.layout('SYS', 'sem', 759)` 不再出现“未用”，产出真实非 `decl` 边
 *    与累加引用数，并让依赖方在上、被依赖方在下。
 * 2. 只有正式声明边（`decl: true`）、没有文件观测边时，`graphLayout` 回退用声明边喂 `lpLayers`，
 *    仍分出多层，不再把全部模块挤在第 0 行。
 * 3. `maxNodesPerRow` 与带 `canvasWidth` 的布局：480/759/1200 三档下每行节点数不超过上限，
 *    且 759px 时节点不越过画布右边界（首屏无横向溢出）。
 */
import { nodeDetail } from '../src/web/pages/ArchOverview/facts.js';
import { buildView } from '../src/web/pages/ArchOverview/view.js';
import { projectEpicToTaskGraph } from '@dsh-workbench/workbench-server/adapter/project-tasks';
import { describe, expect, it } from 'vitest';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { LoadedArchitectureCatalog, ModuleFileV1 } from '@dsh-workbench/workbench-graph';
import { projectCatalogToAdopted, projectFileGraphToObserved } from '@dsh-workbench/workbench-server/adapter/project-architecture';
import type { CachedFileGraph } from '@dsh-workbench/workbench-server/adapter/shared';
import { ArchMap, edgeKindOf, maxNodesPerRow, widthKeyOf, type FilesLayout, type GraphLayout } from '../src/web/maps/arch-layout.js';
import { adaptArchOverview, type ArchOverviewSource, type ArchRepoModel, type ArchRepoNode } from '../src/web/view-model/arch-overview.js';

const SCOPE = { projectId: 'proj-d10', workspaceId: 'ws-d10' };

/** 一个正式模块，路径用于最长前缀归属。 */
function moduleFileOf(id: string, name: string, paths: string[]): ModuleFileV1 {
  return { id, name, responsibility: `${name} 模块`, paths, interfaces: [], dependsOn: [] };
}

/** 构造 `LoadedArchitectureCatalog`：`modules` 与 `adopted.modules` 同源，声明依赖/包含关系可注入。 */
function loadedCatalogOf(
  modules: ModuleFileV1[],
  opts: { dependsOn?: Array<{ from: string; to: string }>; contains?: Array<{ parent: string; child: string }> } = {},
): LoadedArchitectureCatalog {
  const dependsOn = opts.dependsOn ?? [];
  const contains = opts.contains ?? [];
  return {
    status: 'ready',
    architecture: {
      modules: modules.map((mod) => mod.id),
      crossWorkspace: { dependsOn: dependsOn.map((edge) => ({ ...edge, reason: '声明依赖' })), contains: contains.map((edge) => ({ ...edge })) },
    },
    modules,
    adopted: {
      modules,
      dependencies: dependsOn.map((edge) => ({ ...edge, reason: '声明依赖' })),
      containment: contains.map((edge) => ({ ...edge })),
      requireDag: true,
    },
    conflicts: [],
    issues: [],
  };
}

/** 构造一次文件级观测快照。 */
function cachedGraphOf(nodes: string[], edges: Array<{ from: string; to: string; count: number }>): CachedFileGraph {
  const graph: ProjectFileGraphV1 = {
    nodes: nodes.map((path) => ({ path, digest: `digest-${path}`, byteSize: 16, language: 'typescript', nonBlankLines: 10, indexed: true })),
    edges: edges.map((edge) => ({ ...edge, typeOnly: false })),
    unresolved: [],
    languages: [],
    complete: true,
    inventory: { source: 'git', reason: null },
  };
  return { graph, capturedAt: '2026-12-05T00:00:00.000Z' };
}

/** 构造页面的仓库模型：SYS + 一组节点（`parentId` 省略时挂在 SYS 下），可注入观测边与声明边。 */
function repoModelOf(
  entries: Array<{ id: string; kind: ArchRepoNode['kind']; parentId?: string }>,
  declared: Array<{ from: string; to: string }> = [],
  edges: ArchRepoModel['edges'] = [],
): ArchRepoModel {
  const node = (id: string, kind: ArchRepoNode['kind'], parentId: string | null): ArchRepoNode => ({
    id, name: id, kind, parentId, path: '', responsibility: '', taskIds: [], state: 'none',
    counts: { files: 0, tasks: 0 }, touched: 0, possible: false,
  });
  return {
    rootId: 'SYS',
    nodes: [node('SYS', 'system', null), ...entries.map((entry) => node(entry.id, entry.kind, entry.parentId ?? 'SYS'))],
    edges,
    workPaths: [],
    workCounts: null,
    workModules: [],
    fileDir: {},
    dirNodes: [],
    declared,
  };
}

/** 一条模块级观测依赖（引用数可指定）。 */
function moduleEdgeOf(from: string, to: string, count = 1): ArchRepoModel['edges'][number] {
  return { from, to, kind: 'module_dependency', count };
}

/** `adaptArchOverview` 需要的最小输入：只读架构目录与观测图，其余读一律缺席。 */
function overviewSourceOf(loaded: LoadedArchitectureCatalog, observed: NonNullable<ReturnType<typeof projectFileGraphToObserved>>, files: string[]): ArchOverviewSource {
  const adopted = projectCatalogToAdopted(SCOPE.projectId, loaded);
  if (adopted === null) throw new Error('测试目录无法投影为 AdoptedArchitecture');
  return {
    scope: SCOPE,
    goal: null,
    catalog: adopted,
    observation: observed.observation,
    observed: observed.observed,
    changes: null,
    files: { paths: files, partial: false },
    search: null,
    work: null,
    tasks: null,
    lines: null,
    notes: {},
    operations: {},
    knowledge: {},
  };
}

describe('D10 观测文件边聚合与布局兜底', () => {
  it('观测文件边按模块聚合成真实非 decl 边，且在 SYS 层按依赖方向纵向分层', () => {
    const modules = [
      moduleFileOf('ui-shell', 'UI 壳层', ['src/ui']),
      moduleFileOf('api-surface', '接口层', ['src/api']),
      moduleFileOf('core-engine', '核心引擎', ['src/core']),
    ];
    const loaded = loadedCatalogOf(modules, {
      dependsOn: [{ from: 'ui-shell', to: 'core-engine' }, { from: 'api-surface', to: 'core-engine' }],
    });
    const cached = cachedGraphOf(
      ['src/ui/shell.ts', 'src/ui/panel.ts', 'src/api/rest.ts', 'src/core/engine.ts'],
      [
        { from: 'src/ui/shell.ts', to: 'src/core/engine.ts', count: 2 },
        { from: 'src/ui/panel.ts', to: 'src/core/engine.ts', count: 1 },
        { from: 'src/api/rest.ts', to: 'src/core/engine.ts', count: 3 },
        { from: 'src/ui/shell.ts', to: 'src/ui/panel.ts', count: 1 },
      ],
    );
    const projected = projectFileGraphToObserved(SCOPE, cached, loaded);
    expect(projected).not.toBeNull();
    const observed = projected!.observed;

    /* 文件级边全部保留，文件级调用方无回归。 */
    expect(observed.edges.some((edge) => edge.fromNode === 'file:src/ui/shell.ts' && edge.toNode === 'file:src/core/engine.ts')).toBe(true);
    /* 模块边累加真实文件引用次数，同模块内部边跳过。 */
    const moduleEdge = observed.edges.find((edge) => edge.fromNode === 'module:ui-shell' && edge.toNode === 'module:core-engine');
    expect(moduleEdge?.kind).toBe('module_dependency');
    expect(moduleEdge?.count).toBe(3);
    expect(observed.edges.some((edge) => edge.fromNode === 'module:ui-shell' && edge.toNode === 'module:ui-shell')).toBe(false);

    const data = adaptArchOverview(overviewSourceOf(loaded, projected!, ['src/ui/shell.ts', 'src/ui/panel.ts', 'src/api/rest.ts', 'src/core/engine.ts']),
      { level: 'SYS', view: 'sem', selected: null, hover: null, q: '', workOnly: false, legend: false, theme: 'dark' });
    const map = new ArchMap(data.repo);
    const lay = map.layout('SYS', 'sem', 759) as GraphLayout;
    expect(lay.mode).toBe('graph');
    const edges = map.edges('SYS', 'sem').list;

    /* 声明边已被真实观测覆盖：不再有任何一条“未用”声明边。 */
    expect(edges.every((edge) => !edge.decl)).toBe(true);
    expect(lay.paths.every((path) => path.text !== '未用')).toBe(true);
    const uiEdge = edges.find((edge) => edge.from === 'ui-shell' && edge.to === 'core-engine');
    expect(uiEdge?.n).toBe(3);
    const apiEdge = edges.find((edge) => edge.from === 'api-surface' && edge.to === 'core-engine');
    expect(apiEdge?.n).toBe(3);

    /* 依赖方在上、被依赖方在下：同一列内 y 严格递增。 */
    expect(lay.pos['ui-shell']!.y).toBeLessThan(lay.pos['core-engine']!.y);
    expect(lay.pos['api-surface']!.y).toBeLessThan(lay.pos['core-engine']!.y);
  });

  it('子模块被父模块包含时，SYS 层仍上卷出顶层模块间的真实引用边', () => {
    const modules = [
      moduleFileOf('api-surface', '接口层', ['src/api']),
      moduleFileOf('api-surface--routes', '接口层 / 路由', ['src/api/routes']),
      moduleFileOf('core-engine', '核心引擎', ['src/core']),
    ];
    const loaded = loadedCatalogOf(modules, { contains: [{ parent: 'api-surface', child: 'api-surface--routes' }] });
    const cached = cachedGraphOf(
      ['src/api/routes/handler.ts', 'src/core/engine.ts'],
      [{ from: 'src/api/routes/handler.ts', to: 'src/core/engine.ts', count: 2 }],
    );
    const projected = projectFileGraphToObserved(SCOPE, cached, loaded);
    expect(projected).not.toBeNull();
    /* 最长前缀归属到子模块：模块边端点是子模块，而不是父模块。 */
    expect(projected!.observed.edges.some((edge) => edge.fromNode === 'module:api-surface--routes' && edge.toNode === 'module:core-engine')).toBe(true);
    expect(projected!.observed.edges.some((edge) => edge.fromNode === 'module:api-surface')).toBe(false);

    const data = adaptArchOverview(overviewSourceOf(loaded, projected!, ['src/api/routes/handler.ts', 'src/core/engine.ts']),
      { level: 'SYS', view: 'sem', selected: null, hover: null, q: '', workOnly: false, legend: false, theme: 'dark' });
    expect(data.repo.nodes.find((node) => node.id === 'api-surface--routes')?.parentId).toBe('api-surface');
    const map = new ArchMap(data.repo);
    const lay = map.layout('SYS', 'sem', 759) as GraphLayout;
    const edges = map.edges('SYS', 'sem').list;
    const rolled = edges.find((edge) => edge.from === 'api-surface' && edge.to === 'core-engine');
    expect(rolled?.decl).not.toBe(true);
    expect(rolled?.n).toBe(2);
    expect(lay.pos['api-surface']!.y).toBeLessThan(lay.pos['core-engine']!.y);
  });

  it('并列平局的路径归属不臆测模块边', () => {
    const modules = [
      moduleFileOf('dup-a', '重复归属 A', ['src/shared']),
      moduleFileOf('dup-b', '重复归属 B', ['src/shared']),
      moduleFileOf('core-engine', '核心引擎', ['src/core']),
    ];
    const loaded = loadedCatalogOf(modules);
    const cached = cachedGraphOf(
      ['src/shared/x.ts', 'src/core/engine.ts'],
      [{ from: 'src/shared/x.ts', to: 'src/core/engine.ts', count: 2 }],
    );
    const observed = projectFileGraphToObserved(SCOPE, cached, loaded)!.observed;
    expect(observed.edges.some((edge) => edge.fromNode === 'file:src/shared/x.ts')).toBe(true);
    expect(observed.edges.some((edge) => edge.fromNode.indexOf('module:dup-') === 0)).toBe(false);
    expect(observed.edges.some((edge) => edge.fromNode === 'module:core-engine')).toBe(false);
  });

  it('纯声明态无观测边时仍按声明依赖纵向分层', () => {
    const map = new ArchMap(repoModelOf(
      [{ id: 'ui-shell', kind: 'module' }, { id: 'core-engine', kind: 'module' }, { id: 'api-surface', kind: 'module' }],
      [{ from: 'ui-shell', to: 'core-engine' }, { from: 'api-surface', to: 'core-engine' }],
    ));
    const edges = map.edges('SYS', 'sem').list;
    expect(edges.length).toBe(2);
    expect(edges.every((edge) => edge.decl === true)).toBe(true);

    /* 无参调用仍走默认 1040px 舞台：旧调用完全兼容。 */
    const lay = map.layout('SYS', 'sem') as GraphLayout;
    expect(lay.spec.length).toBeGreaterThanOrEqual(2);
    expect(lay.pos['ui-shell']!.y).toBeLessThan(lay.pos['core-engine']!.y);
    expect(lay.pos['api-surface']!.y).toBeLessThan(lay.pos['core-engine']!.y);
    expect(lay.pos['ui-shell']!.y).toBe(lay.pos['api-surface']!.y);
  });

  it('每行节点上限随画布宽度自适应，759px 时首屏不越过右边界', () => {
    const modules = ['mod-a', 'mod-b', 'mod-c', 'mod-d'];
    const bands = ['band:0', 'band:1', 'band:2', 'band:3'];
    const map = new ArchMap(repoModelOf([
      ...modules.map((id) => ({ id, kind: 'module' as const })),
      ...bands.map((id) => ({ id, kind: 'band' as const })),
    ]));
    for (const canvasWidth of [480, 759, 1200]) {
      const lay = map.layout('SYS', 'sem', canvasWidth) as GraphLayout;
      const hasBox = lay.spec.some((row) => row.box !== null);
      lay.spec.forEach((row) => {
        const limit = maxNodesPerRow(canvasWidth, row.band === true, row.band === true || hasBox);
        expect(row.ids.length).toBeLessThanOrEqual(limit);
      });
      Object.values(lay.pos).forEach((pos) => {
        expect(pos.x).toBeGreaterThanOrEqual(0);
        expect(pos.x + pos.w).toBeLessThanOrEqual(canvasWidth);
      });
      expect(lay.w).toBe(canvasWidth);
    }
    /* 未给/无效宽度时保持兼容默认 4 个。 */
    expect(maxNodesPerRow(undefined, false, false)).toBe(4);
    expect(maxNodesPerRow(Number.NaN, true, true)).toBe(4);
    expect(maxNodesPerRow(0, false, false)).toBe(4);
    expect(maxNodesPerRow(480, false, false)).toBe(1);
    expect(maxNodesPerRow(759, false, true)).toBe(2);
    expect(maxNodesPerRow(1200, false, true)).toBe(4);
  });
});

describe('D10 返工：审查意见 P1/P2 收敛', () => {
  it('P1-1: 宽度变化后 GraphLayout.key 与按需线缓存不复用旧宽度坐标', () => {
    const map = new ArchMap(repoModelOf(
      [{ id: 'a', kind: 'module' }, { id: 'b', kind: 'module' }, { id: 'c', kind: 'module' }, { id: 'd', kind: 'module' }],
      [],
      [moduleEdgeOf('a', 'c', 2), moduleEdgeOf('b', 'c', 1), moduleEdgeOf('a', 'd', 1), moduleEdgeOf('b', 'd', 3)],
    ));
    const edges = map.edges('SYS', 'sem').list;
    const narrow = map.layout('SYS', 'sem', 480) as GraphLayout;
    const wide = map.layout('SYS', 'sem', 1200) as GraphLayout;
    /* 480px 每行只放得下 1 个节点（同层换行重排），1200px 同层并排：布局必须不同。 */
    expect(narrow.key).toBe('SYS|sem|480');
    expect(wide.key).toBe('SYS|sem|1200');
    expect(narrow.spec.length).toBeGreaterThan(wide.spec.length);
    /* 规范宽度键：小数宽度按整像素向下取整后命中同一份布局。 */
    expect(map.layout('SYS', 'sem', 480.9)).toBe(narrow);

    const exNarrow = map.extra(narrow, edges);
    const exWide = map.extra(wide, edges);
    expect(exNarrow.paths.length).toBe(edges.length);
    expect(exWide.paths.length).toBe(edges.length);
    const pick = (routes: typeof exNarrow) => routes.paths.find((path) => path.e.from === 'a' && path.e.to === 'd')!;
    const pn = pick(exNarrow); const pw = pick(exWide);
    /* 同一模型、同一对端点：两种宽度下的走线坐标（或形状）必须不同，不能命中旧宽度缓存。 */
    expect([pn.box.x, pn.box.y, pn.box.w, pn.box.h]).not.toEqual([pw.box.x, pw.box.y, pw.box.w, pw.box.h]);
    expect(map.extra(wide, edges)).toBe(exWide);
  });

  it('P1-2: 稠密有环观测图只对向下子集做传递约简，绝不会画成 0 条边', () => {
    const ids = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'];
    const observed: ArchRepoModel['edges'] = [];
    for (const from of ids) for (const to of ids) if (from !== to) observed.push(moduleEdgeOf(from, to, 1));
    const map = new ArchMap(repoModelOf(ids.map((id) => ({ id, kind: 'module' as const })), [], observed));
    const lay = map.layout('SYS', 'sem', 1200) as GraphLayout;
    expect(lay.dense).toBe(true);
    expect(lay.fwdCount).toBe(30);
    /* 6 个模块两两双向引用：向下子集约简后仍要保留逆着分层的循环代表边，绝不是 0 条。 */
    expect(lay.paths.length).toBeGreaterThan(0);
    expect(lay.paths.some((path) => path.e.from === 'm5' && path.e.to === 'm0')).toBe(true);
    expect(lay.skeletonCount).toBe(lay.paths.length);
  });

  it('P2-3: 窄画布左移的回跳边路不再把套框/走线推到画布外', () => {
    /* 21 条互不成束的向下观测边；320px 时每行只放得下 1 个节点，边路只能排在节点两侧。 */
    const sources = Array.from({ length: 21 }, (_v, i) => 's' + i);
    const targets = Array.from({ length: 11 }, (_v, i) => 't' + i);
    const observed = sources.map((id, i) => moduleEdgeOf(id, targets[Math.floor(i / 2)]!, 1));
    for (const withLabel of [false, true]) {
      const entries: Array<{ id: string; kind: ArchRepoNode['kind']; parentId?: string }> =
        [...sources, ...targets].map((id) => ({ id, kind: 'module' }));
      /* 套框（band 行）带 64px 标题列时 LBL=64，左边界风险更大。 */
      if (withLabel) entries.push({ id: 'band-0', kind: 'band' }, { id: 'band-1', kind: 'band' });
      const map = new ArchMap(repoModelOf(entries, [], observed));
      const lay = map.layout('SYS', 'sem', 320) as GraphLayout;
      expect(lay.dense).toBe(true);
      expect(lay.skeletonCount).toBe(observed.length);
      /* 套框左边界不越过 MARG=24；没有套框时这一项为空，仍检查下面的走线坐标。 */
      lay.boxes.forEach((box) => expect(box.x).toBeGreaterThanOrEqual(24));
      const xs = lay.paths.flatMap((path) => path.pts.map((pt) => pt[0]));
      expect(xs.length).toBeGreaterThan(0);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
      Object.values(lay.pos).forEach((pos) => expect(pos.x).toBeGreaterThanOrEqual(0));
    }
  });

  it('P2-5: 声明边在父子包含下上卷到 SYS 层，并在父层投影子模块声明边', () => {
    /* A 包含 A1，仅声明 A1 → B：SYS 层要出现 A → B（decl），且 A、B 分在上下两行。 */
    const map = new ArchMap(repoModelOf(
      [{ id: 'A', kind: 'module' }, { id: 'B', kind: 'module' }, { id: 'A1', kind: 'module', parentId: 'A' }],
      [{ from: 'A1', to: 'B' }],
    ));
    const sysEdges = map.edges('SYS', 'sem').list;
    const rolled = sysEdges.find((edge) => edge.from === 'A' && edge.to === 'B');
    expect(rolled?.decl).toBe(true);
    expect(sysEdges.some((edge) => edge.from === 'A1')).toBe(false);
    const sys = map.layout('SYS', 'sem') as GraphLayout;
    expect(sys.pos['A']!.y).toBeLessThan(sys.pos['B']!.y);

    /* 父模块 P 内两个子模块 C1 → C2 的纯声明依赖：下钻 P 时呈现纵向两层。 */
    const inner = new ArchMap(repoModelOf(
      [{ id: 'P', kind: 'module' },
        { id: 'C1', kind: 'module', parentId: 'P' }, { id: 'src/c1/a.ts', kind: 'file', parentId: 'C1' },
        { id: 'C2', kind: 'module', parentId: 'P' }, { id: 'src/c2/b.ts', kind: 'file', parentId: 'C2' }],
      [{ from: 'C1', to: 'C2' }],
    ));
    const innerEdges = inner.edges('P', 'sem').list;
    expect(innerEdges.length).toBe(1);
    expect(innerEdges[0]!.decl).toBe(true);
    expect(innerEdges[0]!.from).toBe('C1');
    expect(innerEdges[0]!.to).toBe('C2');
    const lay = inner.layout('P', 'sem') as GraphLayout;
    expect(lay.spec.length).toBe(2);
    expect(lay.pos['C1']!.y).toBeLessThan(lay.pos['C2']!.y);
  });

  it('P2-6: 无参调用保持 4 列默认分行，文件列表布局按宽度无关键缓存', () => {
    const map = new ArchMap(repoModelOf(['m0', 'm1', 'm2', 'm3'].map((id) => ({ id, kind: 'module' as const }))));
    /* 无参调用沿用旧契约：4 个无边同层模块排在同一行，而不是按设计稿 1040px 折成 3 + 1。 */
    const compat = map.layout('SYS', 'sem') as GraphLayout;
    expect(compat.spec.length).toBe(1);
    expect(compat.spec[0]!.ids.length).toBe(4);
    /* 显式 759px 才按可用宽度自适应折行。 */
    const narrow = map.layout('SYS', 'sem', 759) as GraphLayout;
    expect(narrow.spec.length).toBe(2);
    expect(narrow.spec.every((row) => row.ids.length <= maxNodesPerRow(759, false, false))).toBe(true);

    /* 文件列表布局与宽度无关：不同宽度命中同一份缓存（宽度无关键），不随宽度重复缓存。 */
    const files = new ArchMap(repoModelOf([
      { id: 'mod', kind: 'module' },
      { id: 'src/mod/a.ts', kind: 'file', parentId: 'mod' },
      { id: 'src/mod/b.ts', kind: 'file', parentId: 'mod' },
    ]));
    const a = files.layout('mod', 'sem', 480) as FilesLayout;
    expect(a.mode).toBe('files');
    expect(files.layout('mod', 'sem', 1200)).toBe(a);
    expect(files.layout('mod', 'sem')).toBe(a);
  });
});

describe('D10 R2：4 项 P2 细节收敛', () => {
  it('R2-P2-1: 无代码/无文件的子层仅靠纯声明边也参与纵向分层，不落入同排网格', () => {
    const map = new ArchMap(repoModelOf(
      [
        { id: 'P', kind: 'module' },
        { id: 'C1', kind: 'module', parentId: 'P' },
        { id: 'C2', kind: 'module', parentId: 'P' },
      ],
      [{ from: 'C1', to: 'C2' }],
    ));
    const edges = map.edges('P', 'sem').list;
    /* 只有一条正式声明边，两个子模块都没有代码文件（code === 0）。 */
    expect(edges.length).toBe(1);
    expect(edges[0]!.decl).toBe(true);
    expect(map.node('C1')!.code).toBe(0);
    expect(map.node('C2')!.code).toBe(0);

    const lay = map.layout('P', 'sem', 759) as GraphLayout;
    /* 旧实现 main 为空，两个节点落在同一排 grid 行。 */
    expect(lay.spec.every((row) => row.grid !== true)).toBe(true);
    expect(lay.spec.length).toBe(2);
    expect(lay.rowOf['C2']).toBeGreaterThan(lay.rowOf['C1']!);
    expect(lay.pos['C2']!.y).toBeGreaterThan(lay.pos['C1']!.y);
  });

  it('R2-P2-2: 宽度键统一 240px 下限，300px 画布上的单节点舞台不再被无端撑宽', () => {
    expect(widthKeyOf(280)).toBe('280');
    expect(widthKeyOf(239)).toBe('240');
    expect(widthKeyOf(300.9)).toBe('300');
    expect(widthKeyOf(undefined)).toBe('default');
    expect(widthKeyOf(Number.NaN)).toBe('default');

    const map = new ArchMap(repoModelOf([{ id: 'solo', kind: 'module' }]));
    const lay = map.layout('SYS', 'sem', 300) as GraphLayout;
    /* 单个 208px、无边、无套框的节点：旧实现会把舞台撑到 320px（或 312px），超出实测画布宽度。 */
    expect(lay.w).toBeLessThanOrEqual(300);
    expect(lay.w).toBe(300);
    expect(lay.pos['solo']!.x).toBeGreaterThanOrEqual(0);
    expect(lay.pos['solo']!.x + lay.pos['solo']!.w).toBeLessThanOrEqual(lay.w);
  });

  it('R2-P2-3: layoutAt 缓存严格不超过 40 项（第 41 次插入前先淘汰最早键）', () => {
    const map = new ArchMap(repoModelOf([{ id: 'm0', kind: 'module' }]));
    const widths = Array.from({ length: 45 }, (_v, i) => 300 + i * 16);
    widths.forEach((width) => map.layout('SYS', 'sem', width));
    const cache = (map as unknown as { layoutAt: Map<string, unknown> }).layoutAt;
    expect(cache.size).toBeLessThanOrEqual(40);
    expect(cache.size).toBe(40);
    /* 最早的 5 个宽度键被淘汰，最近 40 个仍在。 */
    expect(cache.has('SYS|sem|' + widthKeyOf(widths[0]))).toBe(false);
    expect(cache.has('SYS|sem|' + widthKeyOf(widths[44]))).toBe(true);
  });

  it('R2-P2-4: 每个 GraphLayout 持有独立 edgeKind，无参布局不污染窄宽度缓存的边分类', () => {
    /* P 下同时有子模块与直接挂的文件：窄宽度（480）每行 1 个节点，C1 与 f1 分居两行（声明边向下即 fwd）；
       无参 1040px 每行 4 个，两者同排且端点含文件即 back。旧实现会经共享 e.kind 把窄布局污染成 back。 */
    const map = new ArchMap(repoModelOf(
      [
        { id: 'P', kind: 'module' },
        { id: 'C1', kind: 'module', parentId: 'P' },
        { id: 'C3', kind: 'module', parentId: 'P' },
        { id: 'src/p/f1.ts', kind: 'file', parentId: 'P' },
        { id: 'src/p/c1/a.ts', kind: 'file', parentId: 'C1' },
        { id: 'src/p/c3/x.ts', kind: 'file', parentId: 'C3' },
      ],
      [{ from: 'C1', to: 'src/p/f1.ts' }],
      [
        { from: 'src/p/c1/a.ts', to: 'src/p/c3/x.ts', kind: 'module_dependency', count: 2 },
        { from: 'src/p/f1.ts', to: 'src/p/c3/x.ts', kind: 'module_dependency', count: 1 },
      ],
    ));
    const E = map.edges('P', 'sem');
    const decl = E.byId['E|P|C1|src/p/f1.ts']!;
    expect(decl.decl).toBe(true);

    const narrow = map.layout('P', 'sem', 480) as GraphLayout;
    expect(narrow.edgeKind[decl.id]).toBe('fwd');
    expect(edgeKindOf(narrow, decl)).toBe('fwd');
    expect(narrow.paths.some((path) => path.id === decl.id)).toBe(true);

    /* 无参调用（缓存未命中）按 1040px 重排：同一对端点同排、含文件端即 back。 */
    const compat = map.layout('P', 'sem') as GraphLayout;
    expect(compat.key).toBe('P|sem|default');
    expect(compat.edgeKind[decl.id]).toBe('back');

    /* 回到 480：缓存命中，读到的仍是窄布局自己的分类，没有被无参布局覆写。 */
    const again = map.layout('P', 'sem', 480) as GraphLayout;
    expect(again).toBe(narrow);
    expect(again.edgeKind[decl.id]).toBe('fwd');
    expect(edgeKindOf(again, decl)).toBe('fwd');
    /* 共享的 LevelEdges.kind 不再被任何布局写回。 */
    expect(decl.kind).toBeUndefined();
  });

  it('R2-P2-4b: 纯声明互指只画虚线，不进入观测 scc / inCycle', () => {
    const map = new ArchMap(repoModelOf(
      [{ id: 'A', kind: 'module' }, { id: 'B', kind: 'module' }],
      [{ from: 'A', to: 'B' }, { from: 'B', to: 'A' }],
    ));
    const E = map.edges('SYS', 'sem');
    expect(E.list.length).toBe(2);
    expect(E.list.every((edge) => edge.decl === true)).toBe(true);
    expect(E.list.every((edge) => !edge.inCycle)).toBe(true);
    /* 观测 scc 只由非声明边构成：A、B 各自成组，不构成观测循环。 */
    expect(E.scc['A']!.size).toBe(1);
    expect(E.scc['B']!.size).toBe(1);
    expect(E.scc['A']!.id).not.toBe(E.scc['B']!.id);
  });
});

it('C++ 模块详情展示双向依赖、关联任务和中文核验状态，下钻可追溯到文件', () => {
  const loaded = loadedCatalogOf([moduleFileOf('src', 'src', ['src']), moduleFileOf('include', 'include', ['include'])]);
  const paths = ['src/main.cpp', 'include/api.h'];
  const projected = projectFileGraphToObserved(SCOPE, cachedGraphOf(paths, [{ from: paths[0]!, to: paths[1]!, count: 1 }]), loaded)!;
  const source = overviewSourceOf(loaded, projected, paths);
  source.notes['module:src'] = { items: [{ label: '入口 · verified', sections: { status: 'verified' } }] };
  source.goal = { id: 'g', ordinal: 1, objective: '探索' };
  source.tasks = projectEpicToTaskGraph(SCOPE, {
    id: 'g', title: '探索', repoKey: SCOPE.projectId, rootTicketId: null, status: 'done', mode: 'execute', contracts: [],
    nodes: [{ id: 'n', title: '整理入口', status: 'done', dependsOn: [], ticketId: null, claimPaths: ['src/main.cpp'] }],
    createdAt: '2026-12-12T07:09:00Z', updatedAt: '2026-12-12T07:13:00Z',
  }, []);
  const data = adaptArchOverview(source, { level: 'SYS', view: 'sem', selected: null, hover: null, q: '', workOnly: false, legend: false, theme: 'dark' });
  const ctx = { data, map: new ArchMap(data.repo) };
  const noop = () => undefined;
  const nav = { set: noop, show: () => noop, deepen: noop };
  const detail = (id: string) => nodeDetail(ctx, nav, id, 'SYS', { busy: {}, failed: {} })!;
  expect(detail('src').sem).toBe('入口；已验证');
  expect(detail('src').rel.find((r) => r.k === '依赖')?.items).toMatchObject([{ name: 'include', num: '1 条引用' }]);
  expect(detail('include').rel.find((r) => r.k === '被依赖')?.items).toMatchObject([{ name: 'src' }]);
  expect(detail('src').rel.find((r) => r.k === '任务')?.spans).toMatchObject([{ name: '整理入口' }]);
  expect(detail('include').rel.find((r) => r.k === '任务')?.text).toBe('暂无关联任务');
  const view = buildView(ctx, {
    aroot: 'src', asel: null, hover: null, hoverE: null, q: '', workOnly: false, legend: false, view: 'sem',
    exploreBusy: {}, exploreFailed: {}, deepenBusy: {}, deepenFailed: {}, commitOpen: null, commitDraft: null, commitBusy: false, commitError: '',
    semOn: false, semPick: undefined, semPair: null, semFlow: null, semHover: null, semBusy: null, semError: '', semErrorFor: null, semRemoved: false, semStale: false,
  }, { nav, sem: { set: noop, check: noop, reload: noop, mainHref: '/' } });
  expect(view.bound.outs).toMatchObject([{ name: 'src/main.cpp 引用 include', n: '1 条引用' }]);
});
