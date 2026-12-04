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
import type {
  KnowledgeDriftReport,
  LoadedArchitectureCatalog,
  ModuleFileV1,
  SemanticFlowRecord,
  SemanticLinkRecord,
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

/** 投影 `architecture/work-scope` 当前活跃运行与声明文件范围。 */
export function buildArchitectureWorkScope(
  scope: CoreScope,
  epics: readonly EpicRecord[],
  loadedCatalog: LoadedArchitectureCatalog | null,
): ArchitectureWorkScopeV1 {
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

  const files: ArchitectureWorkScopeV1['files'] = [...fileMap.entries()].map(([p, keys]) => ({
    kind: 'file',
    nodeRef: { kind: 'file', path: p },
    label: path.posix.basename(p),
    path: p,
    module: buildModuleGroupForPath(scope.projectId, loadedCatalog, p),
    tasks: [...keys].map((k) => {
      const [goalId, taskId] = k.split('/');
      return { goalId: goalId!, taskId: taskId! };
    }),
  }));

  const modules: ArchitectureWorkScopeV1['modules'] = [...moduleClaims.entries()].map(([modId, info]) => ({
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
  }));

  return {
    workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
    runs,
    files,
    modules,
    counts: { runs: runs.length, files: files.length, modules: modules.length },
    sources: { catalog: loadedCatalog?.status === 'ready' ? 'available' : 'not_adopted' },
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
  let request: LinkEndRequestV1;
  if (end.anchor.kind === 'module') {
    anchor = { kind: 'module', moduleId: end.anchor.moduleId };
    request = { kind: 'module', moduleId: end.anchor.moduleId };
  } else if (end.anchor.kind === 'interface') {
    anchor = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
    request = { kind: 'interface', moduleId: end.anchor.moduleId, interfaceId: end.anchor.interfaceId };
  } else {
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
  }

  return {
    anchor,
    request,
    moduleId: end.moduleId,
    unresolved: end.moduleId ? null : 'not_owned',
    anchorStatus: end.anchorStatus,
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

