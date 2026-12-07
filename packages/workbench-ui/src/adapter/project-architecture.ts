/**
 * `@dsh-workbench/workbench-ui` 架构目录、观察图、工作范围与语义链接/流投影函数。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, UnknownCallReviewRecord } from '@dsh-workbench/quality-gate';
import type {
  EpicDagNode,
  EpicNodeDisposition,
  EpicNodeRun,
  EpicNodeStatus,
  EpicRecord,
  EpicStatus,
  RolesEpicService,
} from '@dsh-workbench/roles-epic';
import {
  formatAnchorString,
  type KnowledgeDriftReport,
  type LoadedArchitectureCatalog,
  type ModuleFileV1,
  type SemanticFlowRecord,
  type SemanticLinkRecord,
} from '@dsh-workbench/workbench-graph';
import type {
  AdoptedArchitecture,
  ModuleDefinition,
} from '../contracts/architecture-catalog.js';
import type {
  CodeGraphEdge,
  CodeGraphNode,
  ObservedCaptureRef,
} from '../contracts/architecture-inspection.js';
import type { ArchitectureObservationStateV1 } from '../contracts/architecture-observation.js';
import type {
  ArchitectureFileHitV1,
  ArchitectureFindResultV1,
  ArchitectureGroupV1,
  ArchitectureModuleHitV1,
  ArchitectureWorkScopeV1,
} from '../contracts/architecture-search.js';
import type { VersionPin } from '../contracts/core/identity.js';
import type {
  DecisionOptionV1,
  DecisionSourceV1,
  DecisionSubjectV1,
  NoticeCategoryV1,
  NoticePositionV1,
} from '../contracts/goal-decisions.js';
import type { CoreScope } from '../contracts/host-http.js';
import type { KnowledgeCommitStatus } from '../contracts/knowledge.js';
import {
  isSemanticRelation,
  type LinkEndRequestV1,
  type LinkEvidenceStoredV1,
  type LinkVerificationV1,
  type NoteAnchorV1,
  type SemanticRelationV1,
} from '../contracts/note.js';
import type {
  AcceptanceObligation,
  Disposition,
  Phase,
  PlanRevisionSnapshot,
  PlanStage,
  PlanTaskAssignment,
  RuntimeTask,
  TaskDispositionChangeV1,
} from '../contracts/plan.js';
import type { PlatformDutyV1 } from '../contracts/platform-duty.js';
import type { QueryJobRef, QueryRoundKind } from '../contracts/query-job.js';
import type { RoleLineDutyV1 } from '../contracts/role-line-duties.js';
import { ROLE_LINE_DEFAULT_LIMITS, ROLE_LINE_DUTIES } from '../contracts/role-line-duties.js';
import type { SemanticEndV1, SemanticFlowStepV1, SemanticFlowV1, SemanticLinkV1 } from '../contracts/semantic-layer.js';
import type { TaskGraph, TaskRow } from '../contracts/task-graph.js';
import type {
  LineControlV1,
  LineNameV1,
  LineOwnStateV1,
  LineRowV1,
  LineStatusV1,
  WorkLineDetailV1,
  WorkLineListV1,
} from '../contracts/work-line.js';
import type { UncommittedFileV1 } from '../contracts/workspace-files.js';

import { pathOwnershipOf } from '../contracts/path-ownership.js';
import {
  buildDefaultRoleLimits,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  gateFeedbackText,
  makeGoalRef,
  mapEpicToDisplayPhase,
  mapNodeStatusToPhase,
  MAX_LIST_FILES,
  MAX_READ_FILE_BYTES,
  nodeSummaryText,
  presetSessionId,
  sha256Hex,
  SKIP_WALK_DIRS,
  type CachedFileGraph,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
} from './shared.js';

/** 从 LoadedArchitectureCatalog 提取正式 ModuleDefinition 列表与前端所需的 AdoptedArchitecture。 */
export function projectCatalogToAdopted(
  projectId: string,
  loaded: LoadedArchitectureCatalog,
): { catalog: { catalog: AdoptedArchitecture } } | null {
  if (loaded.status === 'missing' || !loaded.adopted) {
    return null;
  }
  const mods: ModuleDefinition[] = loaded.adopted.modules.map((m) => ({
    ref: { projectId, moduleId: m.id },
    name: m.name || m.id,
    responsibility: m.responsibility || `${m.id} 模块`,
    paths: [...m.paths],
    interfaces: (m.interfaces ?? []).map((ifc) => ({
      id: ifc.id,
      description: ifc.description || '',
      paths: ifc.paths && ifc.paths.length > 0 ? [...ifc.paths] : m.paths.length > 0 ? [m.paths[0]!] : [],
    })),
  }));

  const dependencies = loaded.adopted.dependencies.map((edge) => ({
    from: { projectId, moduleId: edge.from },
    to: { projectId, moduleId: edge.to },
    reason: edge.reason || '模块依赖',
  }));

  const parentOf = loaded.adopted.containment.map((edge) => ({
    parent: { projectId, moduleId: edge.parent },
    child: { projectId, moduleId: edge.child },
  }));

  return {
    catalog: {
      catalog: {
        modules: mods,
        dependencies,
        requireDag: loaded.adopted.requireDag,
        ...(parentOf.length > 0 ? { containment: { parentOf } } : {}),
      },
    },
  };
}

/**
 * 观测文件路径在正式架构目录里的唯一归属模块：沿用与前端 `pathOwnershipOf` 同构的最长合法路径前缀规则。
 * 并列平局（tie）不臆测单一归属，未归属（none）也不算；两者都返回 null。
 */
function moduleOfObservedPath(loaded: LoadedArchitectureCatalog | null, relPath: string): string | null {
  if (!loaded || loaded.modules.length === 0 || relPath === '') return null;
  const ownership = pathOwnershipOf(relPath, loaded.modules.map((mod) => ({ value: mod.id, paths: mod.paths })));
  return ownership.status === 'owner' ? ownership.owner : null;
}

/** 将 `ProjectFileGraphV1` 转换为前端 ArchOverview 消费的观测状态、CodeGraphNode[] 与 CodeGraphEdge[]。 */
export function projectFileGraphToObserved(
  scope: CoreScope,
  cached: CachedFileGraph | null,
  loadedCatalog: LoadedArchitectureCatalog | null,
): {
  observation: ArchitectureObservationStateV1;
  observed: {
    nodes: CodeGraphNode[];
    edges: CodeGraphEdge[];
    unresolved: string[];
    nextCursor: string | null;
  };
} | null {
  if (!cached) return null;
  const { graph, capturedAt } = cached;
  const captureId = sha256Hex(`${scope.projectId}:${scope.workspaceId}:${capturedAt}`).slice(0, 16);
  const captureRef: ObservedCaptureRef = {
    aggregateType: 'ObservedArchitecture',
    projectId: scope.projectId,
    workspaceId: scope.workspaceId,
    captureId,
  };
  const persistedRef = {
    capture: {
      projectId: scope.projectId,
      workspaceId: scope.workspaceId,
      captureId,
      workspaceRevision: 1,
      sourceDigest: captureId,
      configDigest: captureId,
      indexVersion: 'dsh-workbench-m4',
    },
    material: {
      kind: 'artifact' as const,
      contentType: 'application/json',
      digest: captureId.padEnd(64, '0'),
      sizeBytes: 128,
      source: {
        kind: 'workspace' as const,
        refId: captureId,
        revision: '1',
      },
    },
  };

  const nodes: CodeGraphNode[] = [];
  const edges: CodeGraphEdge[] = [];

  for (const mod of loadedCatalog?.modules ?? []) {
    nodes.push({
      nodeId: `module:${mod.id}`,
      kind: 'module',
      name: mod.name || mod.id,
      path: mod.paths[0] ?? '',
      structuralKey: `module:${mod.id}`,
      contentDigest: sha256Hex(mod.id),
    });
  }

  for (const file of graph.nodes) {
    nodes.push({
      nodeId: `file:${file.path}`,
      kind: 'file',
      name: path.posix.basename(file.path),
      path: file.path,
      structuralKey: `file:${file.path}`,
      contentDigest: file.digest,
    });
  }

  for (const edge of graph.edges) {
    const structuralKey = JSON.stringify([edge.from, edge.to]);
    edges.push({
      edgeId: sha256Hex(structuralKey).slice(0, 16),
      fromNode: `file:${edge.from}`,
      toNode: `file:${edge.to}`,
      kind: 'interface_uses',
      structuralKey,
      count: edge.count,
    });
  }

  /* 观测到的是文件级依赖，而页面 `arch-overview.ts` 的 `endpointOf` 只认 `module:`/`interface:` 端点；
     所以这里按路径归属把两端文件聚合成 `module:<from> -> module:<to>` 的模块边，`count` 累加真实文件引用次数。
     原有 `file:` 边全部保留（文件级调用方零回归）；同一模块内部的边跳过，并列平局不臆测单一归属。
     子模块被包含进父模块时（`crossWorkspace.contains`），聚合到子模块的边在 SYS 层由 `levelEdges` 的
     `rep` 沿 `anc` 上卷到父模块，因此顶层视图仍能看到真实的非 `decl` 引用边与引用次数。 */
  const moduleEdges = new Map<string, CodeGraphEdge>();
  for (const edge of graph.edges) {
    const fromModule = moduleOfObservedPath(loadedCatalog, edge.from);
    const toModule = moduleOfObservedPath(loadedCatalog, edge.to);
    if (fromModule === null || toModule === null || fromModule === toModule) continue;
    const structuralKey = JSON.stringify([`module:${fromModule}`, `module:${toModule}`]);
    const existing = moduleEdges.get(structuralKey);
    if (existing) {
      existing.count += edge.count;
      continue;
    }
    moduleEdges.set(structuralKey, {
      edgeId: sha256Hex(structuralKey).slice(0, 16),
      fromNode: `module:${fromModule}`,
      toNode: `module:${toModule}`,
      kind: 'module_dependency',
      structuralKey,
      count: edge.count,
    });
  }
  edges.push(...moduleEdges.values());

  return {
    observation: {
      current: {
        captureRef,
        persistedRef,
        observedAt: capturedAt,
      },
      previous: null,
      previousPersistedRef: null,
      autoCapture: null,
    },
    observed: {
      nodes,
      edges,
      unresolved: graph.unresolved.map((u) => `${u.from}: ${u.specifier}`),
      nextCursor: null,
    },
  };
}


/** 按路径查找所属形式化模块分组。 */
export function buildModuleGroupForPath(
  projectId: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  relPath: string,
): ArchitectureGroupV1 | null {
  if (!loadedCatalog) return null;
  let best: ModuleFileV1 | null = null;
  let bestLen = -1;
  for (const mod of loadedCatalog.modules) {
    for (const mp of mod.paths) {
      const clean = mp.replace(/\/+$/, '');
      if (relPath === clean || relPath.startsWith(`${clean}/`)) {
        if (clean.length > bestLen) {
          bestLen = clean.length;
          best = mod;
        }
      }
    }
  }
  if (!best) return null;
  return {
    ref: { projectId, moduleId: best.id },
    name: best.name || best.id,
    path: best.paths.length === 1 ? best.paths[0]! : null,
    paths: [...best.paths],
    ancestor: [],
  };
}

/** 投影 `architecture/find` 检索结果。 */
export function buildArchitectureFindResult(
  scope: CoreScope,
  needleRaw: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  cachedGraph: CachedFileGraph | null,
): ArchitectureFindResultV1 {
  const needle = needleRaw.trim().toLowerCase();
  const items: Array<ArchitectureFileHitV1 | ArchitectureModuleHitV1> = [];

  for (const mod of loadedCatalog?.modules ?? []) {
    const matchName = mod.id.toLowerCase().includes(needle) || (mod.name || '').toLowerCase().includes(needle);
    const matchPath = mod.paths.some((p) => p.toLowerCase().includes(needle));
    if (matchName || matchPath) {
      const group: ArchitectureGroupV1 = {
        ref: { projectId: scope.projectId, moduleId: mod.id },
        name: mod.name || mod.id,
        path: mod.paths.length === 1 ? mod.paths[0]! : null,
        paths: [...mod.paths],
        ancestor: [],
      };
      items.push({
        kind: 'module',
        nodeRef: { kind: 'module', ref: group.ref },
        label: mod.name || mod.id,
        path: group.path,
        paths: [...mod.paths],
        module: group,
        matchedOn: matchName ? ['name'] : ['path'],
      });
    }
  }

  let fileCount = 0;
  for (const file of cachedGraph?.graph.nodes ?? []) {
    if (
      file.path.toLowerCase().includes(needle) ||
      path.posix.basename(file.path).toLowerCase().includes(needle)
    ) {
      fileCount += 1;
      items.push({
        kind: 'file',
        nodeRef: { kind: 'file', path: file.path },
        label: path.posix.basename(file.path),
        path: file.path,
        paths: [file.path],
        module: buildModuleGroupForPath(scope.projectId, loadedCatalog, file.path),
        language: file.language,
        nonBlankLines: file.nonBlankLines,
        matchedOn: ['path'],
      });
    }
  }

  const modCount = items.length - fileCount;
  return {
    needle: needleRaw.trim(),
    items: items.slice(0, 40),
    counts: { files: fileCount, modules: modCount, total: items.length },
    nextCursor: null,
    sources: {
      fileGraph: { availability: cachedGraph ? 'available' : 'not_observed', captureRef: null },
      catalog: {
        availability: loadedCatalog?.status === 'ready' ? 'available' : 'not_adopted',
        revision: loadedCatalog?.status === 'ready' ? 1 : null,
      },
    },
    readThrough: null,
  };
}

/** Worktree Overlay 触达符号摘要（跨包鸭子类型端口）。 */
export interface WorktreeOverlaySymbolTouch {
  filePath: string;
  symbolName: string;
  kind?: string;
  isExported: boolean;
  callersCount?: number;
}

/** 单个活跃 Worktree Overlay 摘要（跨包鸭子类型端口）。 */
export interface WorktreeOverlaySummary {
  repoKey: string;
  lineRef: string;
  worktreePath: string;
  epicId?: string;
  nodeId?: string;
  moduleId?: string;
  claimPaths: readonly string[];
  changedPaths: readonly string[];
  touchedSymbols: readonly WorktreeOverlaySymbolTouch[];
  updatedAt: string;
}

/** 跨 Worktree Overlay 碰撞检测条目（跨包鸭子类型端口）。 */
export interface OverlayCollisionItem {
  kind: 'exported_symbol_conflict' | 'boundary_file_conflict' | 'undeclared_cross_module_edge';
  lineRefs: readonly string[];
  nodeIds: readonly string[];
  target: string;
  symbolName?: string;
  reason: string;
}

/** Overlay 碰撞检测聚合报告（跨包鸭子类型端口）。 */
export interface OverlayCollisionReport {
  epicId?: string;
  overlays: readonly WorktreeOverlaySummary[];
  collisions: readonly OverlayCollisionItem[];
  detectedAt: string;
}

/** `roles-epic` 派发器发出的碰撞事件结构（跨包鸭子类型端口）。 */
export interface OverlayCollisionEventLike {
  type?: 'overlay_collision';
  epicId?: string;
  trigger?: 'boundary_changed' | 'contract_changed' | 'worktree_merge_conflict';
  affectedNodeIds?: readonly string[];
  collisions: readonly OverlayCollisionItem[];
  detectedAt?: string;
}

/** `WorkbenchGraphService` 可选 Overlay 读取与碰撞检测鸭子类型端口。 */
export interface WorkbenchGraphOverlayPort {
  listWorktreeOverlays?(
    workspaceRoot: string,
    filter?: { epicId?: string },
  ): Promise<readonly WorktreeOverlaySummary[]> | readonly WorktreeOverlaySummary[];
  detectOverlayCollisions?(
    workspaceRoot: string,
    filter?: { epicId?: string },
  ): Promise<OverlayCollisionReport> | OverlayCollisionReport;
}

/** `RolesEpicService` 可选 Overlay 碰撞查询鸭子类型端口。 */
export interface RolesEpicOverlayPort {
  listOverlayCollisions?(
    epicId?: string,
  ): Promise<readonly (OverlayCollisionEventLike | OverlayCollisionItem)[]> | readonly (OverlayCollisionEventLike | OverlayCollisionItem)[];
  getEpic?(epicId: string): EpicRecord | null | undefined;
}

/** `buildArchitectureWorkScope` 的可选 Overlay 投影参数。 */
export interface ArchitectureWorkScopeOverlayOptions {
  overlays?: readonly WorktreeOverlaySummary[];
  collisions?: readonly OverlayCollisionItem[];
  overlayAvailability?: 'ready' | 'unavailable';
}

/** `architecture/work-scope` 扩展工作范围响应结构（向后兼容 `ArchitectureWorkScopeV1`）。 */
export type ArchitectureWorkScopeWithOverlayV1 = Omit<ArchitectureWorkScopeV1, 'files' | 'modules'> & {
  files: Array<ArchitectureWorkScopeV1['files'][number] & {
    activeOverlays: WorktreeOverlaySummary[];
    hasCollision: boolean;
  }>;
  modules: Array<ArchitectureWorkScopeV1['modules'][number] & {
    activeOverlays: WorktreeOverlaySummary[];
    hasCollision: boolean;
  }>;
  worktreeOverlays: WorktreeOverlaySummary[];
  overlayCollisions: OverlayCollisionItem[];
  overlayAvailability: 'ready' | 'unavailable';
};

/** 归一化路径，移除尾部斜杠以便前缀归属匹配。 */
function normalizeOverlayPath(p: string): string {
  return p.replace(/\/+$/, '');
}

/** 判断指定文件路径是否被某条 Worktree Overlay 触达或声明。 */
function overlayMatchesFile(ov: WorktreeOverlaySummary, filePath: string): boolean {
  if (ov.changedPaths.includes(filePath)) return true;
  if (ov.touchedSymbols.some((sym) => sym.filePath === filePath)) return true;
  return ov.claimPaths.some((cp) => {
    const clean = normalizeOverlayPath(cp);
    return clean === '.' || (clean.length > 0 && (filePath === clean || filePath.startsWith(`${clean}/`)));
  });
}

/** 判断指定模块 ID 是否被某条 Worktree Overlay 归属或触达。 */
function overlayMatchesModule(
  projectId: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  ov: WorktreeOverlaySummary,
  moduleId: string,
): boolean {
  if (ov.moduleId === moduleId) return true;
  const candidatePaths = [
    ...ov.changedPaths,
    ...ov.claimPaths,
    ...ov.touchedSymbols.map((sym) => sym.filePath),
  ];
  return candidatePaths.some(
    (cp) => buildModuleGroupForPath(projectId, loadedCatalog, normalizeOverlayPath(cp))?.ref.moduleId === moduleId,
  );
}

/** 判断碰撞项是否直接命中指定文件。 */
function collisionMatchesFile(
  collision: OverlayCollisionItem,
  filePath: string,
  fileOverlays: readonly WorktreeOverlaySummary[],
): boolean {
  const cleanTarget = normalizeOverlayPath(collision.target);
  if (
    collision.target === filePath ||
    collision.target.startsWith(`${filePath}#`) ||
    collision.target.startsWith(`${filePath}:`) ||
    (cleanTarget.length > 0 && filePath.startsWith(`${cleanTarget}/`))
  ) {
    return true;
  }
  const edgeSegments = collision.target.split(/\s*->\s*/).map((seg) => seg.trim());
  if (edgeSegments.some((seg) => seg === filePath || seg.startsWith(`${filePath}#`) || seg.startsWith(`${filePath}:`))) {
    return true;
  }
  if (collision.symbolName) {
    return fileOverlays.some(
      (ov) =>
        collision.lineRefs.includes(ov.lineRef) &&
        ov.touchedSymbols.some((sym) => sym.filePath === filePath && sym.symbolName === collision.symbolName),
    );
  }
  return false;
}

/** 判断碰撞项是否命中指定模块或其活跃 Overlay。 */
function collisionMatchesModule(
  projectId: string,
  loadedCatalog: LoadedArchitectureCatalog | null,
  collision: OverlayCollisionItem,
  moduleId: string,
  moduleFiles: readonly string[],
  moduleOverlays: readonly WorktreeOverlaySummary[],
): boolean {
  if (collision.target === moduleId) return true;
  const edgeSegments = collision.target.split(/\s*->\s*/).map((seg) => seg.trim());
  if (edgeSegments.includes(moduleId)) return true;
  const targetFile = collision.target.split('#')[0]?.split(':')[0] ?? '';
  if (
    targetFile &&
    buildModuleGroupForPath(projectId, loadedCatalog, normalizeOverlayPath(targetFile))?.ref.moduleId === moduleId
  ) {
    return true;
  }
  if (moduleOverlays.some((ov) => collision.lineRefs.includes(ov.lineRef) || (ov.nodeId && collision.nodeIds.includes(ov.nodeId)))) {
    return true;
  }
  return moduleFiles.some((fp) => collisionMatchesFile(collision, fp, moduleOverlays));
}

/** 构造碰撞条目稳定去重键。 */
export function buildOverlayCollisionDedupeKey(item: OverlayCollisionItem): string {
  const lineRefs = [...item.lineRefs].sort().join(',');
  const nodeIds = [...item.nodeIds].sort().join(',');
  return `${item.kind}::${item.target}::${item.symbolName ?? ''}::${lineRefs}::${nodeIds}`;
}

/**
 * 通过结构化鸭子类型从 `WorkbenchGraphService` 安全读取 Worktree Overlay 与碰撞报告；
 * 当底层能力缺失时诚实返回 `availability: 'unavailable'` 且不伪造任何数据。
 */
export async function readWorktreeOverlaySnapshot(
  workbenchGraph: unknown,
  workspaceRoot: string,
  filter?: { epicId?: string },
): Promise<{
  availability: 'ready' | 'unavailable';
  overlays: WorktreeOverlaySummary[];
  collisions: OverlayCollisionItem[];
  detectedAt: string | null;
}> {
  const port = workbenchGraph as WorkbenchGraphOverlayPort | undefined;
  const hasDetect = typeof port?.detectOverlayCollisions === 'function';
  const hasList = typeof port?.listWorktreeOverlays === 'function';
  if (!hasList && !hasDetect) {
    return {
      availability: 'unavailable',
      overlays: [],
      collisions: [],
      detectedAt: null,
    };
  }
  try {
    // 优先通过单次 detectOverlayCollisions 获取一致的 overlays + collisions 快照，避免重复查询 SQLite。
    if (hasDetect) {
      const rawReport = await Promise.resolve(port!.detectOverlayCollisions!(workspaceRoot, filter));
      if (rawReport && typeof rawReport === 'object') {
        return {
          availability: 'ready',
          overlays: Array.isArray(rawReport.overlays) ? [...rawReport.overlays] : [],
          collisions: Array.isArray(rawReport.collisions) ? [...rawReport.collisions] : [],
          detectedAt: rawReport.detectedAt || new Date().toISOString(),
        };
      }
    }
    if (hasList) {
      const raw = await Promise.resolve(port!.listWorktreeOverlays!(workspaceRoot, filter));
      if (Array.isArray(raw)) {
        return {
          availability: 'ready',
          overlays: [...raw],
          collisions: [],
          detectedAt: null,
        };
      }
    }
    return {
      availability: 'unavailable',
      overlays: [],
      collisions: [],
      detectedAt: null,
    };
  } catch {
    return {
      availability: 'unavailable',
      overlays: [],
      collisions: [],
      detectedAt: null,
    };
  }
}

/** 聚合 `workbenchGraph.detectOverlayCollisions` 实时快照与 `rolesEpic.listOverlayCollisions` 的未解决碰撞列表。 */
export async function collectAggregatedOverlayCollisions(
  workbenchGraph: unknown,
  rolesEpic: unknown,
  workspaceRoot: string,
  opts?: { epicId?: string; epics?: readonly EpicRecord[] },
): Promise<{
  overlayAvailability: 'ready' | 'unavailable';
  overlayCollisions: OverlayCollisionItem[];
  detectedAt: string | null;
  epicIdsByCollisionKey: Map<string, string[]>;
}> {
  const epicId = opts?.epicId || undefined;
  const graphPort = workbenchGraph as WorkbenchGraphOverlayPort | undefined;
  const rolesPort = rolesEpic as RolesEpicOverlayPort | undefined;
  const hasGraphDetect = typeof graphPort?.detectOverlayCollisions === 'function';
  const hasEpicList = typeof rolesPort?.listOverlayCollisions === 'function';

  if (!hasGraphDetect && !hasEpicList) {
    return {
      overlayAvailability: 'unavailable',
      overlayCollisions: [],
      detectedAt: null,
      epicIdsByCollisionKey: new Map(),
    };
  }

  const deduped = new Map<string, OverlayCollisionItem>();
  const epicIdsByCollisionKey = new Map<string, string[]>();
  const recordCollision = (item: OverlayCollisionItem, matchedEpicId?: string) => {
    const key = buildOverlayCollisionDedupeKey(item);
    if (!deduped.has(key)) {
      deduped.set(key, item);
    }
    if (matchedEpicId) {
      const list = epicIdsByCollisionKey.get(key) ?? [];
      if (!list.includes(matchedEpicId)) list.push(matchedEpicId);
      epicIdsByCollisionKey.set(key, list);
    }
  };

  let detectedAt: string | null = null;
  let anySucceeded = false;
  let graphLiveReportSucceeded = false;
  const activeOverlayLineRefs = new Set<string>();
  const epicById = new Map((opts?.epics ?? []).map((e) => [e.id, e]));

  if (hasGraphDetect) {
    try {
      const report = await Promise.resolve(
        graphPort!.detectOverlayCollisions!(workspaceRoot, epicId ? { epicId } : undefined),
      );
      if (report && typeof report === 'object') {
        anySucceeded = true;
        graphLiveReportSucceeded = true;
        if (report.detectedAt) detectedAt = report.detectedAt;
        const overlayEpicByLineRef = new Map<string, string>();
        for (const ov of report.overlays ?? []) {
          activeOverlayLineRefs.add(ov.lineRef);
          if (ov.epicId) overlayEpicByLineRef.set(ov.lineRef, ov.epicId);
        }
        for (const col of report.collisions ?? []) {
          const derivedEpic =
            report.epicId ||
            col.lineRefs.map((lr) => overlayEpicByLineRef.get(lr)).find((id): id is string => Boolean(id));
          recordCollision(col, derivedEpic);
        }
      }
    } catch {
      // 忽略单侧读取异常，保留另一侧聚合结果或降级为 unavailable。
    }
  }

  if (hasEpicList) {
    try {
      const rawEvents = await Promise.resolve(rolesPort!.listOverlayCollisions!(epicId));
      if (Array.isArray(rawEvents)) {
        anySucceeded = true;
        const resolvedRoot = path.resolve(workspaceRoot);
        for (const entry of rawEvents) {
          if (entry && typeof entry === 'object' && 'collisions' in entry && Array.isArray(entry.collisions)) {
            if (epicId && entry.epicId && entry.epicId !== epicId) continue;
            const ep = entry.epicId
              ? epicById.get(entry.epicId) ?? rolesPort?.getEpic?.(entry.epicId) ?? undefined
              : undefined;
            if (!epicId && ep && path.resolve(ep.repoKey) !== resolvedRoot) continue;
            if (ep && (ep.status === 'done' || ep.status === 'cancelled')) continue;

            // 实时图雷达可用时，非 merge 历史事件以实时覆盖层为准，禁止任何历史残留复活；
            // 仅 `worktree_merge_conflict` 独立保留，且无论是否存在其它活跃 overlay 都必须绑定未结算 Affected 节点。
            const trigger = (entry as { trigger?: string }).trigger;
            const isMergeConflict = trigger === 'worktree_merge_conflict';
            if (graphLiveReportSucceeded && !isMergeConflict) {
              continue;
            }
            if (entry.detectedAt && (!detectedAt || entry.detectedAt > detectedAt)) {
              detectedAt = entry.detectedAt;
            }
            const eventAffectedIds = (entry as { affectedNodeIds?: readonly string[] }).affectedNodeIds ?? [];
            for (const col of entry.collisions as readonly OverlayCollisionItem[]) {
              if (isMergeConflict) {
                if (!ep) continue;
                const candidateNodeIds = eventAffectedIds.length > 0 ? eventAffectedIds : col.nodeIds;
                if (candidateNodeIds.length === 0) continue;
                const hasUnsettledAffectedNode = candidateNodeIds.some((nid) => {
                  const node = ep.nodes.find((n) => n.id === nid);
                  return Boolean(node && (node.status === 'blocked' || node.status === 'active'));
                });
                if (!hasUnsettledAffectedNode) continue;
              }
              recordCollision(col, entry.epicId);
            }
          } else if (!graphLiveReportSucceeded && entry && typeof entry === 'object' && 'kind' in entry && 'target' in entry) {
            recordCollision(entry as OverlayCollisionItem, epicId);
          }
        }
      }
    } catch {
      // 忽略单侧读取异常，保持诚实可用状态。
    }
  }

  if (!anySucceeded) {
    return {
      overlayAvailability: 'unavailable',
      overlayCollisions: [],
      detectedAt: null,
      epicIdsByCollisionKey: new Map(),
    };
  }

  return {
    overlayAvailability: 'ready',
    overlayCollisions: [...deduped.values()],
    detectedAt,
    epicIdsByCollisionKey,
  };
}

/** 从碰撞 targets 中提取文件路径列表供决策卡 `objects` 展示。 */
function extractTargetFilePaths(target: string): string[] {
  const segments = target
    .split(/\s*->\s*/)
    .map((seg) => seg.trim().split('#')[0]?.split(':')[0]?.trim() ?? '')
    .filter(Boolean);
  return segments.length > 0 ? [...new Set(segments)] : [target];
}

/** 将活跃的 `OverlayCollisionItem` 列表投影为 `goals/conflicts` 可消费的冲突决策卡列表。 */
export function buildOverlayConflictCards(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  collisions: readonly OverlayCollisionItem[],
  opts?: { detectedAt?: string | null; epicIdsByCollisionKey?: ReadonlyMap<string, readonly string[]> },
): Array<Record<string, unknown>> {
  if (collisions.length === 0) return [];
  const openedAt = opts?.detectedAt ?? new Date().toISOString();
  const epicById = new Map(epics.map((e) => [e.id, e]));

  return collisions.map((collision) => {
    const key = buildOverlayCollisionDedupeKey(collision);
    const matchedEpics: EpicRecord[] = [];
    const seenEpicIds = new Set<string>();
    const addEpic = (epic: EpicRecord | undefined) => {
      if (!epic || seenEpicIds.has(epic.id)) return;
      seenEpicIds.add(epic.id);
      matchedEpics.push(epic);
    };

    for (const eid of opts?.epicIdsByCollisionKey?.get(key) ?? []) {
      addEpic(epicById.get(eid));
    }
    for (const epic of epics) {
      const hitNode = epic.nodes.some(
        (n) =>
          collision.nodeIds.includes(n.id) ||
          (n.lineRef !== undefined && collision.lineRefs.includes(n.lineRef)),
      );
      if (hitNode) addEpic(epic);
    }

    const pins: VersionPin[] = matchedEpics.map((epic) => ({
      ref: makeGoalRef(scope.projectId, epic.id),
      revision: Math.max(1, epic.revision ?? 1),
    }));
    const subject: DecisionSubjectV1 =
      matchedEpics.length > 0
        ? { kind: 'goal', goalRef: makeGoalRef(scope.projectId, matchedEpics[0]!.id) }
        : { kind: 'project', projectRef: { projectId: scope.projectId } };

    const cardKey = `overlay-collision:${key}`;
    const objectPaths = extractTargetFilePaths(collision.target);
    const label = collision.symbolName
      ? `${collision.reason}（符号 ${collision.symbolName}）`
      : collision.reason;

    return {
      cardKey,
      kind: collision.kind,
      source: {
        kind: 'goal_conflict',
        key: cardKey,
        subject,
        pins,
      },
      state: 'waiting_answer',
      subject,
      openedAt,
      target: collision.target,
      symbolName: collision.symbolName ?? null,
      lineRefs: [...collision.lineRefs],
      nodeIds: [...collision.nodeIds],
      reason: collision.reason,
      objects: objectPaths.map((fp) => ({
        kind: 'file',
        workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
        path: fp,
        digest: null,
        label,
      })),
      options: [
        { id: 'steer_node', label: '唤醒 Advisor 定向纠偏受影响节点', effect: 'apply' },
        { id: 'serialize_batches', label: '串行化重叠工作流', effect: 'defer' },
      ],
      answer: null,
    };
  });
}

/** 投影 `architecture/work-scope` 当前活跃运行与声明文件范围（可选叠加 Worktree Overlays 与碰撞信息）。 */
export function buildArchitectureWorkScope(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  loadedCatalog: LoadedArchitectureCatalog | null,
  overlayOpts?: ArchitectureWorkScopeOverlayOptions,
): ArchitectureWorkScopeWithOverlayV1 {
  const overlayAvailability: 'ready' | 'unavailable' =
    overlayOpts?.overlayAvailability === 'unavailable'
      ? 'unavailable'
      : overlayOpts && (overlayOpts.overlayAvailability === 'ready' || overlayOpts.overlays !== undefined || overlayOpts.collisions !== undefined)
        ? 'ready'
        : 'unavailable';
  const worktreeOverlays: WorktreeOverlaySummary[] =
    overlayAvailability === 'ready' ? [...(overlayOpts?.overlays ?? [])] : [];
  const overlayCollisions: OverlayCollisionItem[] =
    overlayAvailability === 'ready' ? [...(overlayOpts?.collisions ?? [])] : [];

  const runs: ArchitectureWorkScopeV1['runs'] = [];
  const fileMap = new Map<string, Set<string>>();
  const moduleClaims = new Map<string, { tasks: Array<{ goalId: string; taskId: string }>; files: string[] }>();

  for (const epic of epics) {
    if (epic.status !== 'active' && epic.status !== 'draft' && epic.status !== 'awaiting_confirm') continue;
    for (const node of epic.nodes) {
      if (node.status !== 'active' && node.status !== 'pending' && node.status !== 'ready') continue;
      const claimPaths = [...new Set((node.claimPaths ?? []).filter(Boolean))];
      if (node.status === 'active') {
        runs.push({
          ref: {
            aggregateType: 'Run',
            projectId: scope.projectId,
            goalId: epic.id,
            runId: node.attempts?.at(-1)?.runId || `run-${epic.id}-${node.id}-${Math.max(1, node.attempts?.length ?? 1)}`,
          },
          task: { projectId: scope.projectId, goalId: epic.id, taskId: node.id },
          planRef: { aggregateType: 'PlanRevision', projectId: scope.projectId, planId: `plan-${epic.id}` },
          status: 'running',
          writeScope: claimPaths,
        });
      }
      for (const fp of claimPaths) {
        const set = fileMap.get(fp) ?? new Set<string>();
        set.add(`${epic.id}/${node.id}`);
        fileMap.set(fp, set);
      }
      if (node.moduleId) {
        const prev = moduleClaims.get(node.moduleId) ?? { tasks: [], files: [] };
        prev.tasks.push({ goalId: epic.id, taskId: node.id });
        for (const fp of claimPaths) {
          if (!prev.files.includes(fp)) prev.files.push(fp);
        }
        moduleClaims.set(node.moduleId, prev);
      }
    }
  }

  // 将活跃 Worktree Overlay 实际触达文件及所属模块合入工作范围，以便局部文件/模块都能携带叠加状态。
  for (const ov of worktreeOverlays) {
    const touchedFiles = [
      ...ov.changedPaths,
      ...ov.touchedSymbols.map((sym) => sym.filePath),
    ].filter(Boolean);
    for (const fp of touchedFiles) {
      const set = fileMap.get(fp) ?? new Set<string>();
      if (ov.epicId && ov.nodeId) {
        set.add(`${ov.epicId}/${ov.nodeId}`);
      }
      fileMap.set(fp, set);
    }
    if (ov.moduleId) {
      const prev = moduleClaims.get(ov.moduleId) ?? { tasks: [], files: [] };
      if (
        ov.epicId &&
        ov.nodeId &&
        !prev.tasks.some((t) => t.goalId === ov.epicId && t.taskId === ov.nodeId)
      ) {
        prev.tasks.push({ goalId: ov.epicId, taskId: ov.nodeId });
      }
      for (const fp of touchedFiles) {
        if (!prev.files.includes(fp)) prev.files.push(fp);
      }
      moduleClaims.set(ov.moduleId, prev);
    }
  }

  const files: ArchitectureWorkScopeWithOverlayV1['files'] = [...fileMap.entries()].map(([p, keys]) => {
    const activeOverlays = worktreeOverlays.filter((ov) => overlayMatchesFile(ov, p));
    const hasCollision = overlayCollisions.some((col) => collisionMatchesFile(col, p, activeOverlays));
    return {
      kind: 'file',
      nodeRef: { kind: 'file', path: p },
      label: path.posix.basename(p),
      path: p,
      module: buildModuleGroupForPath(scope.projectId, loadedCatalog, p),
      tasks: [...keys].map((k) => {
        const [goalId, taskId] = k.split('/');
        return { goalId: goalId!, taskId: taskId! };
      }),
      activeOverlays,
      hasCollision,
    };
  });

  const modules: ArchitectureWorkScopeWithOverlayV1['modules'] = [...moduleClaims.entries()].map(([modId, info]) => {
    const activeOverlays = worktreeOverlays.filter((ov) =>
      overlayMatchesModule(scope.projectId, loadedCatalog, ov, modId),
    );
    const hasCollision = overlayCollisions.some((col) =>
      collisionMatchesModule(scope.projectId, loadedCatalog, col, modId, info.files, activeOverlays),
    );
    return {
      kind: 'module',
      nodeRef: { kind: 'module', ref: { projectId: scope.projectId, moduleId: modId } },
      label: modId,
      module: {
        ref: { projectId: scope.projectId, moduleId: modId },
        name: loadedCatalog?.modules.find((m) => m.id === modId)?.name || modId,
        path: null,
        paths: loadedCatalog?.modules.find((m) => m.id === modId)?.paths ?? [],
        ancestor: [],
      },
      files: info.files,
      tasks: info.tasks,
      claimedWithoutFiles: info.files.length === 0,
      activeOverlays,
      hasCollision,
    };
  });

  return {
    workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
    runs,
    files,
    modules,
    counts: { runs: runs.length, files: files.length, modules: modules.length },
    sources: { catalog: loadedCatalog?.status === 'ready' ? 'available' : 'not_adopted' },
    worktreeOverlays,
    overlayCollisions,
    overlayAvailability,
  };
}

/** 根据文件后缀推断语言标识，供 SymbolRequestV1 / SymbolLocatorV1 使用。 */
function inferLanguageFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  return 'unknown';
}

/** 将 M2 语义端点投影为前端契约 `SemanticEndV1`。 */
function projectSemanticEndToDto(end: SemanticLinkRecord['from']): SemanticEndV1 {
  const retiredReasons: SemanticEndV1['anchorRetiredReasons'] = [];
  if (end.anchorStatus === 'retired') {
    if (end.anchor.kind === 'module') retiredReasons.push('module_removed');
    else if (end.anchor.kind === 'interface') retiredReasons.push('interface_removed');
    else if (end.symbolName) retiredReasons.push('symbol_missing');
    else retiredReasons.push('file_deleted');
  }

  let anchor: NoteAnchorV1;
  let request: LinkEndRequestV1 | null;
  if (end.anchor.kind === 'module') {
    anchor = { kind: 'module', moduleId: end.anchor.moduleId };
    request = { kind: 'module', moduleId: end.anchor.moduleId };
  } else if (end.anchor.kind === 'interface') {
    anchor = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
    request = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
  } else if (end.anchor.kind === 'file') {
    const lang = inferLanguageFromPath(end.anchor.path);
    const symbolLocator = end.symbolName
      ? {
          qualifiedName: end.symbolName,
          language: lang,
          signatureDigest: '',
          fileDigest: '',
          range: end.range ?? { startLine: 1, endLine: 1 },
        }
      : undefined;
    anchor = {
      kind: 'file',
      path: end.anchor.path,
      ...(symbolLocator ? { symbol: symbolLocator } : {}),
    };
    request = {
      kind: 'file',
      path: end.anchor.path,
      ...(end.symbolName ? { symbolRequest: { language: lang, name: end.symbolName } } : {}),
    };
  } else {
    // 语义边端点不可映射为可点击文件或接口：退化为模块级或工程级只读槽位并强制标 retired，未归属时不伪造模块目标（request=null）。
    anchor = end.moduleId ? { kind: 'module', moduleId: end.moduleId } : { kind: 'project' };
    request = end.moduleId ? { kind: 'module', moduleId: end.moduleId } : null;
  }

  return {
    anchor,
    request,
    moduleId: end.moduleId,
    unresolved: end.moduleId ? null : 'not_owned',
    anchorStatus: end.anchor.kind === 'edge' ? 'retired' : end.anchorStatus,
    anchorRetiredReasons: retiredReasons,
  };
}

/** 将 M2 实时语义核对结果投影为前端 `LinkVerificationV1`。 */
export function projectSemanticLinkVerification(
  verification: SemanticLinkRecord['verification'],
): LinkVerificationV1 {
  switch (verification.status) {
    case 'verified':
      return { status: 'verified' };
    case 'broken':
      return { status: 'broken', missing: [0] };
    case 'suspect':
      return { status: 'unchecked', reason: 'refs_pending' };
  }
}

/** 从端点解析结果提取符合契约的证据定位列表。 */
function buildSemanticEvidence(rec: SemanticLinkRecord): Array<Omit<LinkEvidenceStoredV1, 'fileDigest' | 'digestBasis'>> {
  const out: Array<Omit<LinkEvidenceStoredV1, 'fileDigest' | 'digestBasis'>> = [];
  const addEnd = (end: SemanticLinkRecord['from'], role: 'use' | 'entry') => {
    const filePath = end.filePath ?? (end.anchor.kind === 'file' ? end.anchor.path : null);
    if (!filePath) return;
    const lang = inferLanguageFromPath(filePath);
    out.push({
      role,
      at: {
        path: filePath,
        ...(end.symbolName ? { symbolRequest: { language: lang, name: end.symbolName } } : {}),
        ...(end.range ? { range: end.range } : {}),
        ...(end.symbolName && end.range
          ? {
              symbol: {
                qualifiedName: end.symbolName,
                language: lang,
                signatureDigest: '',
                fileDigest: '',
                range: end.range,
              },
            }
          : {}),
      },
    });
  };
  addEnd(rec.from, 'use');
  addEnd(rec.to, 'entry');
  return out;
}

/** 将 M2 `SemanticLinkRecord` 投影为前端 React 消费的 `SemanticLinkV1`。 */
export function projectSemanticLinkToDto(rec: SemanticLinkRecord): SemanticLinkV1 {
  const relation: SemanticRelationV1 = isSemanticRelation(rec.relation) ? rec.relation : 'calls';
  return {
    noteId: rec.noteId,
    version: rec.version,
    state: 'accepted',
    relation,
    from: projectSemanticEndToDto(rec.from),
    to: projectSemanticEndToDto(rec.to),
    via: null,
    key: null,
    evidence: buildSemanticEvidence(rec),
    verification: projectSemanticLinkVerification(rec.verification),
    currentEligible: rec.currentEligible,
    topic: rec.topic,
    conclusion: rec.conclusion,
    source: { kind: 'platform' },
    goalId: null,
    confirmedByUser: false,
    freshness: rec.freshness,
  };
}

/** 将 M2 `SemanticFlowRecord` 投影为前端 React 消费的 `SemanticFlowV1`。 */
export function projectSemanticFlowToDto(rec: SemanticFlowRecord): SemanticFlowV1 {
  const steps: SemanticFlowStepV1[] = rec.steps.map((s) => {
    const item = s.item ? projectSemanticLinkToDto(s.item) : null;
    let problem: SemanticFlowStepV1['problem'] = null;
    if (!item) {
      problem = 'not_current';
    } else if (item.verification.status === 'broken') {
      problem = 'broken';
    } else if (item.freshness === 'stale') {
      problem = 'stale';
    } else if (item.verification.status === 'unchecked' || item.freshness === 'unchecked') {
      problem = 'unchecked';
    } else if (s.problem) {
      problem = 'stale';
    }
    return {
      link: s.linkNoteId,
      item,
      problem,
    };
  });

  return {
    noteId: rec.noteId,
    version: rec.version,
    state: 'accepted',
    topic: rec.topic,
    conclusion: rec.conclusion,
    source: { kind: 'platform' },
    goalId: null,
    steps,
    gapsAfter: rec.gapsAfter,
    currentEligible: rec.currentEligible,
    freshness: rec.freshness,
  };
}

