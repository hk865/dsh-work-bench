/**
 * `@dsh-workbench/workbench-ui` Worktree Overlay 与跨 Worktree 碰撞投影单元测试。
 *
 * 覆盖：
 * 1. `buildArchitectureWorkScope` 活跃 Overlay / 碰撞元数据投影与 `unavailable` 降级；
 * 2. `architecture/work-scope` 与 `architecture/overlays` 路由读写及缺失能力诚实降级；
 * 3. `goals/overlap-gates` 与 `goals/conflicts` 聚合 `workbenchGraph` / `rolesEpic` 碰撞并兼容前端 `adaptGoals`。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EpicRecord } from '@dsh-workbench/roles-epic';
import type { LoadedArchitectureCatalog } from '@dsh-workbench/workbench-graph';
import { CORE_API_PREFIX, PLATFORM_TOKEN_HEADER } from '@dsh-workbench/workbench-contracts/host-http';
import {
  buildArchitectureWorkScope,
  type OverlayCollisionItem,
  type OverlayCollisionReport,
  type WorktreeOverlaySummary,
} from '@dsh-workbench/workbench-server/adapter/project-architecture';
import { startStandaloneWorkbenchServer, type StandaloneWorkbenchServer } from '../src/index.js';
import { adaptGoals } from '../src/web/view-model/goals.js';

/** 创建包含 `.workbench/architecture.json` 的临时工作区目录。 */
async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-ui-overlay-test-'));
  await mkdir(path.join(dir, '.workbench'), { recursive: true });
  await mkdir(path.join(dir, 'src/core'), { recursive: true });
  await mkdir(path.join(dir, 'src/api'), { recursive: true });
  await writeFile(
    path.join(dir, '.workbench/architecture.json'),
    JSON.stringify({
      version: 1,
      modules: [
        { id: 'core', name: '核心模块', responsibility: '核心引擎', paths: ['src/core'] },
        { id: 'api', name: '接口模块', responsibility: '对外接口', paths: ['src/api'] },
      ],
      dependencies: [{ from: 'api', to: 'core', reason: '接口调用核心引擎' }],
      containment: [],
      requireDag: true,
    }),
    'utf8',
  );
  return dir;
}

/** 构造测试用最小 Epic 记录。 */
function makeSampleEpic(repoDir: string, overrides?: Partial<EpicRecord>): EpicRecord {
  return {
    id: 'epic-overlay-1',
    repoKey: repoDir,
    title: '并发工作树叠加层测试目标',
    objective: '验证多 Worktree 并发改动在 UI 适配器中的投影与碰撞提示',
    status: 'active',
    mode: 'execute',
    revision: 2,
    contracts: [],
    nodes: [
      {
        id: 'node-core',
        title: '重构核心评分函数',
        assigneeRole: 'worker',
        status: 'active',
        dependsOn: [],
        moduleId: 'core',
        lineRef: 'wb/epic-ov-node-core',
        claimPaths: ['src/core/engine.ts'],
        attempts: [
          {
            runId: 'run-core-1',
            attempt: 1,
            startedAt: '2026-12-05T00:00:00.000Z',
            status: 'running',
          },
        ],
      },
      {
        id: 'node-api',
        title: '更新 API 适配器',
        assigneeRole: 'worker',
        status: 'active',
        dependsOn: [],
        moduleId: 'api',
        lineRef: 'wb/epic-ov-node-api',
        claimPaths: ['src/api/handler.ts'],
        attempts: [
          {
            runId: 'run-api-1',
            attempt: 1,
            startedAt: '2026-12-05T00:01:00.000Z',
            status: 'running',
          },
        ],
      },
    ],
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:02:00.000Z',
    ...overrides,
  };
}

/** 构造测试用目录结构。 */
function makeSampleCatalog(): LoadedArchitectureCatalog {
  return {
    status: 'ready',
    adopted: {
      version: 1,
      modules: [
        { id: 'core', name: '核心模块', responsibility: '核心引擎', paths: ['src/core'] },
        { id: 'api', name: '接口模块', responsibility: '对外接口', paths: ['src/api'] },
      ],
      dependencies: [{ from: 'api', to: 'core', reason: '接口调用核心引擎' }],
      containment: [],
      requireDag: true,
    },
    modules: [
      { id: 'core', name: '核心模块', responsibility: '核心引擎', paths: ['src/core'] },
      { id: 'api', name: '接口模块', responsibility: '对外接口', paths: ['src/api'] },
    ],
  } as unknown as LoadedArchitectureCatalog;
}

describe('Worktree Overlay 与碰撞投影适配器', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('buildArchitectureWorkScope 支持活跃 Overlay/碰撞元数据投影，并在缺失时诚实回退 unavailable', () => {
    const scope = { projectId: 'proj-ov', workspaceId: 'main' };
    const repoDir = path.join(tmpdir(), 'repo-ov-unit');
    const epic = makeSampleEpic(repoDir);
    const catalog = makeSampleCatalog();

    // 1. 未传 overlayOpts 时保持原有字段完整，且 overlayAvailability 诚实为 unavailable
    const unavailableScope = buildArchitectureWorkScope(scope, [epic], catalog);
    expect(unavailableScope.overlayAvailability).toBe('unavailable');
    expect(unavailableScope.worktreeOverlays).toEqual([]);
    expect(unavailableScope.overlayCollisions).toEqual([]);
    expect(unavailableScope.runs).toHaveLength(2);
    expect(unavailableScope.counts).toEqual({ runs: 2, files: 2, modules: 2 });
    expect(unavailableScope.sources).toEqual({ catalog: 'available' });
    expect(unavailableScope.files.every((f) => f.activeOverlays.length === 0 && !f.hasCollision)).toBe(true);
    expect(unavailableScope.modules.every((m) => m.activeOverlays.length === 0 && !m.hasCollision)).toBe(true);

    // 2. 传入活跃 Overlay 与导出符号碰撞时，正确挂载全局字段及文件/模块级元数据
    const overlays: WorktreeOverlaySummary[] = [
      {
        repoKey: repoDir,
        lineRef: 'wb/epic-ov-node-core',
        worktreePath: path.join(tmpdir(), 'wt-core'),
        epicId: epic.id,
        nodeId: 'node-core',
        moduleId: 'core',
        claimPaths: ['src/core/engine.ts'],
        changedPaths: ['src/core/engine.ts'],
        touchedSymbols: [
          { filePath: 'src/core/engine.ts', symbolName: 'computeScore', kind: 'function', isExported: true, callersCount: 3 },
        ],
        updatedAt: '2026-12-05T00:05:00.000Z',
      },
      {
        repoKey: repoDir,
        lineRef: 'wb/epic-ov-node-api',
        worktreePath: path.join(tmpdir(), 'wt-api'),
        epicId: epic.id,
        nodeId: 'node-api',
        moduleId: 'api',
        claimPaths: ['src/api/handler.ts'],
        changedPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
        touchedSymbols: [
          { filePath: 'src/core/engine.ts', symbolName: 'computeScore', kind: 'function', isExported: true, callersCount: 3 },
        ],
        updatedAt: '2026-12-05T00:05:30.000Z',
      },
    ];
    const collisions: OverlayCollisionItem[] = [
      {
        kind: 'exported_symbol_conflict',
        lineRefs: ['wb/epic-ov-node-core', 'wb/epic-ov-node-api'],
        nodeIds: ['node-core', 'node-api'],
        target: 'src/core/engine.ts',
        symbolName: 'computeScore',
        reason: '两个并发 Worktree 同时修改已导出符号 computeScore',
      },
    ];

    const readyScope = buildArchitectureWorkScope(scope, [epic], catalog, {
      overlays,
      collisions,
      overlayAvailability: 'ready',
    });

    expect(readyScope.overlayAvailability).toBe('ready');
    expect(readyScope.worktreeOverlays).toHaveLength(2);
    expect(readyScope.overlayCollisions).toHaveLength(1);
    expect(readyScope.counts).toEqual({ runs: 2, files: 2, modules: 2 });

    const coreFile = readyScope.files.find((f) => f.path === 'src/core/engine.ts');
    const apiFile = readyScope.files.find((f) => f.path === 'src/api/handler.ts');
    expect(coreFile?.activeOverlays).toHaveLength(2);
    expect(coreFile?.hasCollision).toBe(true);
    expect(apiFile?.activeOverlays).toHaveLength(1);
    expect(apiFile?.hasCollision).toBe(false);

    const coreMod = readyScope.modules.find((m) => m.label === 'core');
    const apiMod = readyScope.modules.find((m) => m.label === 'api');
    expect(coreMod?.activeOverlays).toHaveLength(2);
    expect(coreMod?.hasCollision).toBe(true);
    expect(apiMod?.activeOverlays).toHaveLength(1);
    expect(apiMod?.hasCollision).toBe(true);
  });

  it('HTTP 路由在具备 duck-typed Overlay 能力时返回活跃投影与冲突卡，并在缺失时诚实降级为 unavailable', async () => {
    const repoDir = await createTempWorkspace();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const epic = makeSampleEpic(repoDir);
    const overlays: WorktreeOverlaySummary[] = [
      {
        repoKey: repoDir,
        lineRef: 'wb/epic-ov-node-core',
        worktreePath: path.join(repoDir, '.worktrees/node-core'),
        epicId: epic.id,
        nodeId: 'node-core',
        moduleId: 'core',
        claimPaths: ['src/core/engine.ts'],
        changedPaths: ['src/core/engine.ts'],
        touchedSymbols: [
          { filePath: 'src/core/engine.ts', symbolName: 'computeScore', isExported: true, callersCount: 2 },
        ],
        updatedAt: '2026-12-05T00:10:00.000Z',
      },
      {
        repoKey: repoDir,
        lineRef: 'wb/epic-ov-node-api',
        worktreePath: path.join(repoDir, '.worktrees/node-api'),
        epicId: epic.id,
        nodeId: 'node-api',
        moduleId: 'api',
        claimPaths: ['src/api/handler.ts'],
        changedPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
        touchedSymbols: [
          { filePath: 'src/core/engine.ts', symbolName: 'computeScore', isExported: true, callersCount: 2 },
        ],
        updatedAt: '2026-12-05T00:11:00.000Z',
      },
    ];
    const graphCollision: OverlayCollisionItem = {
      kind: 'exported_symbol_conflict',
      lineRefs: ['wb/epic-ov-node-core', 'wb/epic-ov-node-api'],
      nodeIds: ['node-core', 'node-api'],
      target: 'src/core/engine.ts',
      symbolName: 'computeScore',
      reason: '并发修改导出符号 computeScore',
    };
    const boundaryCollision: OverlayCollisionItem = {
      kind: 'boundary_file_conflict',
      lineRefs: ['wb/epic-ov-node-core', 'wb/epic-ov-node-api'],
      nodeIds: ['node-core', 'node-api'],
      target: 'src/api/handler.ts',
      reason: '跨越模块边界修改接口文件 src/api/handler.ts',
    };
    const detectedAt = '2026-12-05T00:12:00.000Z';

    const mockWorkbenchGraph = {
      listWorktreeOverlays: (_root: string, filter?: { epicId?: string }) =>
        filter?.epicId ? overlays.filter((o) => o.epicId === filter.epicId) : overlays,
      detectOverlayCollisions: (_root: string, filter?: { epicId?: string }): OverlayCollisionReport => ({
        ...(filter?.epicId ? { epicId: filter.epicId } : {}),
        overlays: filter?.epicId ? overlays.filter((o) => o.epicId === filter.epicId) : overlays,
        collisions: [graphCollision],
        detectedAt,
      }),
    };

    const mockRolesEpic = {
      listEpics: () => [epic],
      getEpic: (id: string) => (id === epic.id ? epic : null),
      listOverlapGates: () => [
        {
          gateId: 'gate-1',
          epicId: epic.id,
          candidateNodeId: 'node-api',
          conflictingNodeIds: ['node-core'],
          status: 'open',
          createdAt: '2026-12-05T00:09:00.000Z',
        },
      ],
      listOverlayCollisions: (epicId?: string) => [
        {
          type: 'overlay_collision' as const,
          epicId: epic.id,
          trigger: 'worktree_merge_conflict' as const,
          affectedNodeIds: ['node-core', 'node-api'],
          // 故意包含与 graphCollision 重复的一项以验证去重，以及一条新增的 boundaryCollision
          collisions: epicId && epicId !== epic.id ? [] : [graphCollision, boundaryCollision],
          detectedAt: '2026-12-05T00:12:30.000Z',
        },
      ],
    };

    const srv: StandaloneWorkbenchServer = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-ov', workspaceId: 'main', root: repoDir }],
      workbenchGraph: mockWorkbenchGraph as never,
      rolesEpic: mockRolesEpic as never,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-ov', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    // 1. architecture/work-scope 透传活跃 overlays 与碰撞元数据，且保持旧字段不破坏
    const workScopeRes = await callPost<{
      workspace: { projectId: string; workspaceId: string };
      runs: unknown[];
      files: Array<{ path: string; activeOverlays: WorktreeOverlaySummary[]; hasCollision: boolean }>;
      modules: Array<{ label: string; activeOverlays: WorktreeOverlaySummary[]; hasCollision: boolean }>;
      counts: { runs: number; files: number; modules: number };
      sources: { catalog: string };
      worktreeOverlays: WorktreeOverlaySummary[];
      overlayCollisions: OverlayCollisionItem[];
      overlayAvailability: string;
    }>('architecture/work-scope', {});
    expect(workScopeRes.status).toBe('ready');
    expect(workScopeRes.value?.overlayAvailability).toBe('ready');
    expect(workScopeRes.value?.worktreeOverlays).toHaveLength(2);
    expect(workScopeRes.value?.overlayCollisions).toHaveLength(1);
    expect(workScopeRes.value?.counts).toEqual({ runs: 2, files: 2, modules: 2 });
    expect(workScopeRes.value?.files.find((f) => f.path === 'src/core/engine.ts')?.hasCollision).toBe(true);

    // 2. 新增只读路由 architecture/overlays 返回完整报告并支持按 epicId 过滤
    const overlaysRes = await callPost<{
      availability: string;
      overlays: WorktreeOverlaySummary[];
      collisions: OverlayCollisionItem[];
      detectedAt: string | null;
    }>('architecture/overlays', { epicId: epic.id });
    expect(overlaysRes.status).toBe('ready');
    expect(overlaysRes.value?.availability).toBe('ready');
    expect(overlaysRes.value?.overlays).toHaveLength(2);
    expect(overlaysRes.value?.collisions).toHaveLength(1);
    expect(overlaysRes.value?.detectedAt).toBe(detectedAt);

    // 3. goals/overlap-gates 保留原有 gates 同时聚合去重后的 overlayCollisions
    const gatesRes = await callPost<{
      gates: Array<{ gateId: string; status: string }>;
      overlayCollisions: OverlayCollisionItem[];
      overlayAvailability: string;
    }>('goals/overlap-gates', { goalId: epic.id });
    expect(gatesRes.status).toBe('ready');
    expect(gatesRes.value?.gates).toHaveLength(1);
    expect(gatesRes.value?.gates[0]?.gateId).toBe('gate-1');
    expect(gatesRes.value?.overlayAvailability).toBe('ready');
    expect(gatesRes.value?.overlayCollisions).toHaveLength(2);
    expect(gatesRes.value?.overlayCollisions.map((c) => c.kind)).toEqual([
      'exported_symbol_conflict',
      'boundary_file_conflict',
    ]);

    // 4. goals/conflicts 生成真实冲突卡，且可被前端 adaptGoals 正常解析
    const conflictsRes = await callPost<{
      cards: Array<{
        cardKey: string;
        kind: string;
        state: string;
        target: string;
        symbolName: string | null;
        source: { kind: string; pins: Array<{ ref: { aggregateType: string; goalId: string } }> };
        objects: Array<{ kind: string; path: string }>;
      }>;
      footprintCompleteness: Array<{ goalRef: { goalId: string }; complete: boolean }>;
      overlayCollisions: OverlayCollisionItem[];
      overlayAvailability: string;
    }>('goals/conflicts', {});
    expect(conflictsRes.status).toBe('ready');
    expect(conflictsRes.value?.overlayAvailability).toBe('ready');
    expect(conflictsRes.value?.cards).toHaveLength(2);
    expect(conflictsRes.value?.cards[0]?.source.kind).toBe('goal_conflict');
    expect(conflictsRes.value?.cards[0]?.source.pins[0]?.ref.goalId).toBe(epic.id);
    expect(conflictsRes.value?.cards[0]?.objects[0]?.path).toBe('src/core/engine.ts');
    expect(conflictsRes.value?.footprintCompleteness).toHaveLength(1);

    const goalsListRes = await callPost<{ goals: unknown[] }>('goals/list', {});
    const adapted = adaptGoals(
      {
        goals: goalsListRes.value,
        conflicts: conflictsRes.value,
        projectId: 'proj-ov',
        scope,
      },
      epic.id,
    );
    expect(adapted.conflict?.open).toBe(true);
    expect(adapted.conflict?.files.map((f) => f.path)).toEqual(['src/core/engine.ts']);
  });

  it('当后端服务缺少 Overlay 能力或不存在冲突时，各路由诚实返回 unavailable 与空 cards', async () => {
    const repoDir = await createTempWorkspace();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const epic = makeSampleEpic(repoDir);
    // 刻意不注入 listWorktreeOverlays / detectOverlayCollisions / listOverlayCollisions
    const bareRolesEpic = {
      listEpics: () => [epic],
      getEpic: (id: string) => (id === epic.id ? epic : null),
      listOverlapGates: () => [],
    };
    const bareWorkbenchGraph = {
      loadCatalog: async () => makeSampleCatalog(),
    };

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-bare', workspaceId: 'main', root: repoDir }],
      workbenchGraph: bareWorkbenchGraph as never,
      rolesEpic: bareRolesEpic as never,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-bare', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    const workScopeRes = await callPost<{
      overlayAvailability: string;
      worktreeOverlays: unknown[];
      overlayCollisions: unknown[];
    }>('architecture/work-scope', {});
    expect(workScopeRes.value?.overlayAvailability).toBe('unavailable');
    expect(workScopeRes.value?.worktreeOverlays).toEqual([]);
    expect(workScopeRes.value?.overlayCollisions).toEqual([]);

    const overlaysRes = await callPost<{
      availability: string;
      overlays: unknown[];
      collisions: unknown[];
      detectedAt: string | null;
    }>('architecture/overlays', {});
    expect(overlaysRes.value).toEqual({
      availability: 'unavailable',
      overlays: [],
      collisions: [],
      detectedAt: null,
    });

    const gatesRes = await callPost<{
      gates: unknown[];
      overlayCollisions: unknown[];
      overlayAvailability: string;
    }>('goals/overlap-gates', {});
    expect(gatesRes.value).toEqual({
      gates: [],
      overlayCollisions: [],
      overlayAvailability: 'unavailable',
    });

    const conflictsRes = await callPost<{
      cards: unknown[];
      overlayCollisions: unknown[];
      overlayAvailability: string;
    }>('goals/conflicts', {});
    expect(conflictsRes.value?.cards).toEqual([]);
    expect(conflictsRes.value?.overlayCollisions).toEqual([]);
    expect(conflictsRes.value?.overlayAvailability).toBe('unavailable');
  });

  it('当能力可用但无活跃碰撞时，goals/conflicts 保持 cards 为空数组并正确投影未声明跨模块边', async () => {
    const repoDir = await createTempWorkspace();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const epic = makeSampleEpic(repoDir);
    const catalog = makeSampleCatalog();
    const scope = { projectId: 'proj-empty-col', workspaceId: 'main' };

    // 验证 undeclared_cross_module_edge 在 buildArchitectureWorkScope 中正确标记两个相关文件
    const crossEdgeScope = buildArchitectureWorkScope(scope, [epic], catalog, {
      overlays: [
        {
          repoKey: repoDir,
          lineRef: 'wb/epic-ov-node-api',
          worktreePath: path.join(tmpdir(), 'wt-api'),
          epicId: epic.id,
          nodeId: 'node-api',
          moduleId: 'api',
          claimPaths: ['src/api/handler.ts'],
          changedPaths: ['src/api/handler.ts'],
          touchedSymbols: [],
          updatedAt: '2026-12-05T00:15:00.000Z',
        },
      ],
      collisions: [
        {
          kind: 'undeclared_cross_module_edge',
          lineRefs: ['wb/epic-ov-node-api'],
          nodeIds: ['node-api'],
          target: 'src/api/handler.ts -> src/core/engine.ts',
          reason: '存在未在 architecture.json 中声明的跨模块依赖边',
        },
      ],
      overlayAvailability: 'ready',
    });
    expect(crossEdgeScope.files.find((f) => f.path === 'src/api/handler.ts')?.hasCollision).toBe(true);
    expect(crossEdgeScope.files.find((f) => f.path === 'src/core/engine.ts')?.hasCollision).toBe(true);

    // 验证服务能力存在但检测结果为空时，goals/conflicts 保持 cards: [] 且 overlayAvailability 为 ready
    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-empty-col', workspaceId: 'main', root: repoDir }],
      workbenchGraph: {
        listWorktreeOverlays: () => [],
        detectOverlayCollisions: () => ({
          overlays: [],
          collisions: [],
          detectedAt: '2026-12-05T00:16:00.000Z',
        }),
      } as never,
      rolesEpic: {
        listEpics: () => [epic],
        getEpic: (id: string) => (id === epic.id ? epic : null),
        listOverlapGates: () => [],
        listOverlayCollisions: () => [],
      } as never,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    const conflictsRes = await callPost<{
      cards: unknown[];
      overlayCollisions: unknown[];
      overlayAvailability: string;
    }>('goals/conflicts', {});
    expect(conflictsRes.value?.cards).toEqual([]);
    expect(conflictsRes.value?.overlayCollisions).toEqual([]);
    expect(conflictsRes.value?.overlayAvailability).toBe('ready');
  });

  it('overlayMatchesFile 支持 "." 根路径匹配，detect 只调用一次，且历史已清理碰撞不再复活为待决卡', async () => {
    const repoDir = await createTempWorkspace();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const epic = makeSampleEpic(repoDir);
    const scope = { projectId: 'proj-hist', workspaceId: 'main' };
    const catalog = makeSampleCatalog();

    // 1) claimPaths=['.'] 时每个项目文件都匹配到活跃 overlay
    const dotScope = buildArchitectureWorkScope(scope, [epic], catalog, {
      overlays: [
        {
          repoKey: repoDir,
          lineRef: 'wb/dot-ov',
          worktreePath: path.join(tmpdir(), 'wt-dot'),
          epicId: epic.id,
          nodeId: 'node-core',
          moduleId: 'core',
          claimPaths: ['.'],
          changedPaths: [],
          touchedSymbols: [],
          updatedAt: '2026-12-05T00:20:00.000Z',
        },
      ],
      collisions: [],
      overlayAvailability: 'ready',
    });
    expect(dotScope.files.find((f) => f.path === 'src/core/engine.ts')?.activeOverlays).toHaveLength(1);

    // 2) 当 workbenchGraph 返回仍有另一条活跃 overlay 且 collisions=[] 时，
    // rolesEpic 的旧 boundary_changed（即便关联同一 lineRef）与已结算节点的旧 worktree_merge_conflict 均不得复活，且不重复调用 listWorktreeOverlays。
    const mixedEpic: EpicRecord = {
      ...epic,
      nodes: [
        { ...epic.nodes[0]!, status: 'active' },
        { ...epic.nodes[1]!, status: 'done' },
      ],
    };
    const listSpy = vi.fn(() => []);
    const detectSpy = vi.fn(() => ({
      overlays: [
        {
          repoKey: repoDir,
          lineRef: 'wb/active-still',
          worktreePath: path.join(tmpdir(), 'wt-active-still'),
          epicId: mixedEpic.id,
          nodeId: 'node-core',
          moduleId: 'core',
          claimPaths: ['src/core/engine.ts'],
          changedPaths: [],
          touchedSymbols: [],
          updatedAt: '2026-12-05T00:21:00.000Z',
        },
      ],
      collisions: [],
      detectedAt: '2026-12-05T00:21:00.000Z',
    }));
    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-hist', workspaceId: 'main', root: repoDir }],
      workbenchGraph: {
        listWorktreeOverlays: listSpy,
        detectOverlayCollisions: detectSpy,
      } as never,
      rolesEpic: {
        listEpics: () => [mixedEpic],
        getEpic: (id: string) => (id === mixedEpic.id ? mixedEpic : null),
        listOverlapGates: () => [],
        listOverlayCollisions: () => [
          {
            type: 'overlay_collision' as const,
            epicId: mixedEpic.id,
            trigger: 'boundary_changed' as const,
            affectedNodeIds: ['node-core', 'node-api'],
            collisions: [
              {
                kind: 'exported_symbol_conflict' as const,
                lineRefs: ['wb/active-still', 'wb/old-2'],
                nodeIds: ['node-core', 'node-api'],
                target: 'src/core/engine.ts',
                symbolName: 'computeScore',
                reason: '实时雷达已清空的非 merge 旧碰撞',
              },
            ],
            detectedAt: '2026-12-05T00:10:00.000Z',
          },
          {
            type: 'overlay_collision' as const,
            epicId: mixedEpic.id,
            trigger: 'worktree_merge_conflict' as const,
            affectedNodeIds: ['node-api'],
            collisions: [
              {
                kind: 'worktree_merge_conflict' as const,
                lineRefs: ['wb/done-line'],
                nodeIds: ['node-api'],
                target: 'src/api/routes.ts',
                reason: '已结算节点的历史合入冲突',
              },
            ],
            detectedAt: '2026-12-05T00:11:00.000Z',
          },
          {
            type: 'overlay_collision' as const,
            epicId: 'epic-unknown',
            trigger: 'worktree_merge_conflict' as const,
            affectedNodeIds: ['node-api'],
            collisions: [
              {
                kind: 'worktree_merge_conflict' as const,
                lineRefs: ['wb/unknown-epic'],
                nodeIds: ['node-api'],
                target: 'src/api/unknown.ts',
                reason: '缺失所属 Epic 身份的孤儿合并冲突不得入卡',
              },
            ],
            detectedAt: '2026-12-05T00:11:10.000Z',
          },
          {
            type: 'overlay_collision' as const,
            epicId: mixedEpic.id,
            trigger: 'worktree_merge_conflict' as const,
            affectedNodeIds: [],
            collisions: [
              {
                kind: 'worktree_merge_conflict' as const,
                lineRefs: ['wb/empty-nodes'],
                nodeIds: [],
                target: 'src/api/empty.ts',
                reason: '未绑定任何节点 ID 的合并冲突不得跳过节点状态校验',
              },
            ],
            detectedAt: '2026-12-05T00:11:20.000Z',
          },
          {
            kind: 'boundary_file_conflict' as const,
            lineRefs: ['wb/legacy-flat'],
            nodeIds: ['node-core'],
            target: 'src/legacy/flat.ts',
            reason: '实时雷达成功时旧扁平历史项不得复活',
          },
        ],
      } as never,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    await callPost('architecture/overlays', {});
    expect(detectSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();

    const conflictsRes = await callPost<{
      cards: unknown[];
      overlayCollisions: unknown[];
    }>('goals/conflicts', {});
    expect(conflictsRes.value?.cards).toEqual([]);
    expect(conflictsRes.value?.overlayCollisions).toEqual([]);
  });
});
