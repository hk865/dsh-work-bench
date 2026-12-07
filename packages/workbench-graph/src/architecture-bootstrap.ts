/** `@dsh-workbench/workbench-graph` 架构图冷启动生成与多层级细化探索。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  PathBoundary,
  gitBlobId,
  type FreshnessMode,
  type ProjectFileGraphV1,
  type SymbolQueryResult,
} from '@dsh-workbench/code-analysis';
import {
  captureWorkspaceAnchor,
  parseStoredAnchor,
  reconcileCaptureWindowAnchor,
  unknownAnchor,
  type SnapshotAnchors,
  type WorkspaceAnchor,
} from './anchor.js';
import {
  createWorkbenchContextProvider,
  type ContextProjectionBackend,
  type KnowledgeMemorySource,
  type NoteDigestProjectionRow,
  type RoleContextBinding,
  type RoleContextProvider,
  type StaleKnowledgeProjectionRow,
} from './context-projection.js';
import { probeGitStatusV2 } from './git-probe.js';
import {
  ReconcileScheduler,
  type KnowledgeProbeFn,
} from './reconcile-scheduler.js';
import {
  ARCHITECTURE_FILE_PATH,
  KNOWLEDGE_DIRECTORY,
  MODULES_DIRECTORY,
  NOTES_DIRECTORY,
  buildAdoptedArchitecture,
  decodeArchitectureFile,
  decodeModuleFile,
  decodeNoteFile,
  detectModuleCycles,
  encodeArchitectureFile,
  encodeModuleFile,
  encodeNoteFile,
  formatAnchorString,
  isSafeCatalogPath,
  isSafeNoteIdSegment,
  moduleIdFromFilePath,
  noteRefFromFilePath,
  parseAnchorString,
  withinLocalKnowledgeDirectory,
  type AdoptedArchitectureV1,
  type ArchitectureFileV1,
  type KnowledgeConflictV1,
  type ModuleFileV1,
  type ModuleInterfaceV1,
  type NoteAnchorV1,
  type NoteFileV1,
  type NoteKindV1,
  type NoteTrustState,
} from './codec.js';
import {
  classifyFragmentedModule,
  evaluateKnowledgeDrift,
  type BasisAccessErrorIssue,
  type BrokenAnchorIssue,
  type ChangedBasisIssue,
  type DecodeErrorIssue,
  type FlowCoverageSummary,
  type FragmentedModuleIssue,
  type KnowledgeDriftReport,
  type KnowledgeLintOptions,
  type MissingBasisIssue,
  type OversizedNoteIssue,
  type UnbaselinedBasisIssue,
} from './doc-linter.js';
import {
  compareFormalObservedGraphs,
  pathOwnershipOf,
  summarizeFormalDiff,
  type FormalDiffSummary,
  type FormalObservedFindingV1,
} from './formal-diff.js';
import type { WorkbenchSqlStore } from './schema.js';

import * as helpers from './note-helpers.js';
import {
  captureWorkspaceSnapshotWindow,
  persistObservedFileGraphSnapshot,
} from './knowledge-store-ops.js';
import {
  BASIS_PENDING_REASONS, CURRENT_CODEC_REV, KNOWLEDGE_DENIED_PREFIXES, MAX_KNOWLEDGE_FILE_BYTES, MAX_OUTPUT_BYTES, VERIFY_REASON_PRIORITY,
  type ArchiveNoteResult, type BootstrapArchitectureOptions, type BootstrapArchitectureResult, type CompareArchitectureResult,
  type DeepenArchitectureOptions, type DeepenArchitectureResult, type ExistingKnowledgeRow, type GraphFindHit, type GraphFindResult,
  type GraphLookResult, type GraphServiceHost, type IndexedNoteSummary, type KnowledgeFileRow, type KnowledgeScanCoverage,
  type KnowledgeScanResult, type LoadedArchitectureCatalog, type PendingVerifyReason, type ReconcileReport, type ReconcileTrigger,
  type RecordNoteInput, type RecordNoteResult, type ScannedKnowledgeFile, type SemanticFlowRecord, type SemanticFlowStepRecord,
  type SemanticLinkCheckResult, type SemanticLinkEndpointInfo, type SemanticLinkRecord, type SemanticVerificationState,
  type VerifyNoteResult, type VerifyReason, type VerifyState,
} from './service-types.js';

const execFileAsync = promisify(execFile);
const {
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * Cold-start bootstrap: infer `.workbench/architecture.json` and `.workbench/modules/<id>.json`
   * from M1 `captureFileGraph`, grouped by module path and capped at `maxModules` (default 20).
   */
export async function runBootstrapArchitecture(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: BootstrapArchitectureOptions = {},
    signal?: AbortSignal,
  ): Promise<BootstrapArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const beforeWindow = await captureWorkspaceSnapshotWindow(host, realRoot, {
      repoKey,
      allocateTicket: true,
      signal,
    });
    const graphRes = await host.getCodeAnalysis().captureFileGraph(realRoot, { freshnessMode: 'strict' }, signal);
    if (graphRes.status !== 'ready') {
      throw new Error(`captureFileGraph failed: ${graphRes.reason}`);
    }
    if (beforeWindow.valid) {
      const afterWindow = await captureWorkspaceSnapshotWindow(host, realRoot, { signal });
      await persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
        beforeWindow,
        afterWindow,
        captureMode: 'fresh',
        signal,
      });
    }

    const sourceNodes = graphRes.value.nodes.filter(
      node => node.language !== 'other' && isSafeCatalogPath(node.path),
    );

    type ModuleBucket = { id: string; paths: Set<string>; files: Set<string> };
    const buckets = new Map<string, ModuleBucket>();
    for (const node of sourceNodes) {
      const { id, pathPrefix } = moduleGroupingForPath(node.path);
      if (!isSafeCatalogPath(pathPrefix)) continue;
      let bucket = buckets.get(id);
      if (!bucket) {
        bucket = { id, paths: new Set(), files: new Set() };
        buckets.set(id, bucket);
      }
      bucket.paths.add(pathPrefix);
      bucket.files.add(node.path);
    }

    const maxModules = Math.max(1, opts.maxModules ?? 20);
    const sorted = [...buckets.values()].sort((a, b) => {
      if (b.files.size !== a.files.size) return b.files.size - a.files.size;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let finalBuckets: ModuleBucket[];
    if (sorted.length > maxModules) {
      const keepCount = maxModules === 1 ? 0 : maxModules - 1;
      const kept = sorted.slice(0, keepCount);
      const overflow = sorted.slice(keepCount);
      const existingMisc = kept.find(b => b.id === 'misc');
      const miscBucket: ModuleBucket = existingMisc ?? { id: 'misc', paths: new Set(), files: new Set() };
      for (const extra of overflow) {
        for (const p of extra.paths) miscBucket.paths.add(p);
        for (const f of extra.files) miscBucket.files.add(f);
      }
      finalBuckets = existingMisc ? kept : [...kept, miscBucket];
    } else {
      finalBuckets = sorted;
    }

    finalBuckets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const computeDependsByModule = (activeBuckets: readonly ModuleBucket[]): Map<string, Set<string>> => {
      const fileToModule = new Map<string, string>();
      const deps = new Map<string, Set<string>>();
      for (const bucket of activeBuckets) {
        deps.set(bucket.id, new Set());
        for (const f of bucket.files) {
          fileToModule.set(f, bucket.id);
        }
      }
      for (const edge of graphRes.value.edges) {
        const fromMod = fileToModule.get(edge.from);
        const toMod = fileToModule.get(edge.to);
        if (fromMod && toMod && fromMod !== toMod) {
          deps.get(fromMod)?.add(toMod);
        }
      }
      return deps;
    };

    const isSrcOnlyBucket = (bucket: ModuleBucket): boolean =>
      bucket.paths.size > 0 && [...bucket.paths].every(p => p === 'src' || p.startsWith('src/'));

    // 分层单包仓库按 src/<subDir> 切分后易形成模块级双向依赖环（如 hono / stripe-node）；
    // 将成环的纯 src/* 子分桶合并回父模块 src，确保冷启动生成合法 DAG。
    let dependsByModule = computeDependsByModule(finalBuckets);
    while (finalBuckets.length > 1) {
      const bucketById = new Map(finalBuckets.map(b => [b.id, b] as const));
      const depEdges: { from: string; to: string }[] = [];
      for (const [from, tos] of dependsByModule.entries()) {
        for (const to of tos) depEdges.push({ from, to });
      }
      const cycles = detectModuleCycles(
        finalBuckets.map(b => b.id),
        depEdges,
      );
      const srcCycleMembers = new Set<string>();
      for (const component of cycles) {
        if (component.length < 2) continue;
        if (component.every(id => {
          const b = bucketById.get(id);
          return b ? isSrcOnlyBucket(b) : false;
        })) {
          for (const id of component) srcCycleMembers.add(id);
        }
      }
      if (srcCycleMembers.size === 0) break;

      const target = bucketById.get('src') ?? {
        id: 'src',
        paths: new Set<string>(),
        files: new Set<string>(),
      };
      for (const id of srcCycleMembers) {
        if (id === 'src') continue;
        const member = bucketById.get(id);
        if (!member) continue;
        for (const p of member.paths) target.paths.add(p);
        for (const f of member.files) target.files.add(f);
      }
      if (target.paths.has('src')) {
        for (const p of [...target.paths]) {
          if (p !== 'src') target.paths.delete(p);
        }
      }
      const nextBuckets = finalBuckets.filter(b => b.id === 'src' || !srcCycleMembers.has(b.id));
      if (!bucketById.has('src')) {
        nextBuckets.push(target);
      }
      nextBuckets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      finalBuckets = nextBuckets;
      dependsByModule = computeDependsByModule(finalBuckets);
    }

    const writeOpts = opts.lineRef !== undefined ? { lineRef: opts.lineRef } : {};
    const filesWritten: string[] = [];

    const archRes = await host.writeArchitecture(
      realRoot,
      {
        modules: finalBuckets.map(b => b.id),
        crossWorkspace: { dependsOn: [], contains: [] },
      },
      writeOpts,
    );
    filesWritten.push(archRes.path);

    let dependencies = 0;
    for (const bucket of finalBuckets) {
      const sortedPaths = [...bucket.paths].sort();
      const sortedDeps = [...(dependsByModule.get(bucket.id) ?? [])].sort();
      dependencies += sortedDeps.length;
      const modRes = await host.writeModule(
        realRoot,
        {
          id: bucket.id,
          name: bucket.id,
          responsibility: `Bootstrapped module covering ${sortedPaths.join(', ')} (${bucket.files.size} source files)`,
          paths: sortedPaths,
          interfaces: [],
          dependsOn: sortedDeps.map(to => ({ to, reason: 'observed import dependency' })),
        },
        writeOpts,
      );
      filesWritten.push(modRes.path);
    }

    return {
      modules: finalBuckets.length,
      dependencies,
      filesWritten,
    };
  }

  /**
   * 对现有扁平模块执行确定性架构分层探索与细化：
   * - 为拥有多子目录的模块自动拆出第 2 层子模块（`${parentId}--${child}`），填充父模块 `contains` 与 `crossWorkspace.contains`；
   * - 按入口/边界文件规律提取模块 `interfaces[]`，并在无环前提下计算子模块间依赖；
   * - 不覆盖已手工编辑的现有子模块（除非显式传入 `force: true`）。
   */
export async function runDeepenArchitecture(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: DeepenArchitectureOptions = {},
  ): Promise<DeepenArchitectureResult> {
    let loaded = await host.loadArchitecture(workspaceRoot);
    if (loaded.status === 'missing' || !loaded.architecture) {
      await runBootstrapArchitecture(host, workspaceRoot, { lineRef: opts.lineRef });
      loaded = await host.loadArchitecture(workspaceRoot);
    }
    if (!loaded.architecture) {
      throw new Error('architecture catalog unavailable for deepenArchitecture');
    }

    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const beforeWindow = await captureWorkspaceSnapshotWindow(host, realRoot, {
      repoKey,
      allocateTicket: true,
    });
    const analysis = host.getCodeAnalysis();
    const graphRes = await analysis.captureFileGraph(realRoot, { freshnessMode: 'strict' });
    if (graphRes.status !== 'ready') {
      throw new Error(`captureFileGraph failed: ${graphRes.reason}`);
    }
    if (beforeWindow.valid) {
      const afterWindow = await captureWorkspaceSnapshotWindow(host, realRoot);
      await persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
        beforeWindow,
        afterWindow,
        captureMode: 'fresh',
      });
    }

    const sourceFiles = graphRes.value.nodes
      .filter(n => n.language !== 'other' && isSafeCatalogPath(n.path))
      .map(n => n.path)
      .sort(compareAscii);

    const minFiles = Math.max(2, opts.minFilesPerChild ?? 2);
    const maxDepth = Math.max(1, Math.min(2, opts.maxDepth ?? 2));
    const lineRef = opts.lineRef ?? host.defaultLineRef;

    const moduleById = new Map<string, ModuleFileV1>(loaded.modules.map(m => [m.id, { ...m }]));
    const archModules = [...loaded.architecture.modules];
    const containsEdges = [...loaded.architecture.crossWorkspace.contains];
    const containsSet = new Set(containsEdges.map(e => `${e.parent}\0${e.child}`));

    const existingContainsChildren = new Set(containsEdges.map(e => e.child));
    const targetParents = opts.moduleId
      ? loaded.modules.filter(m => m.id === opts.moduleId)
      : loaded.modules.filter(m => !existingContainsChildren.has(m.id));

    const entryFilePattern = /(?:^|\/)(index|main|routes|router|service|tools|adapter|client|schema|presets|dispatcher|codec)\.[^/]+$/i;
    const detectInterfacesForPaths = (paths: readonly string[]): ModuleInterfaceV1[] => {
      const matchedFiles = sourceFiles.filter(f =>
        paths.some(p => f === p || f.startsWith(`${p}/`)),
      );
      const entryFiles = matchedFiles.filter(f => entryFilePattern.test(f));
      if (entryFiles.length === 0) return [];
      const ifaceMap = new Map<string, { desc: string; paths: string[] }>();
      for (const f of entryFiles.slice(0, 6)) {
        const base = f.split('/').pop()!.replace(/\.[^.]+$/, '').toLowerCase();
        const id = base.replace(/[^a-z0-9_-]/g, '-');
        const prev = ifaceMap.get(id);
        if (prev) {
          prev.paths.push(f);
        } else {
          ifaceMap.set(id, {
            desc: `模块边界入口（${f}）`,
            paths: [f],
          });
        }
      }
      return [...ifaceMap.entries()].map(([id, info]) => ({
        id,
        description: info.desc,
        paths: info.paths,
      }));
    };

    const filesWritten: string[] = [];
    const createdChildModules: string[] = [];
    let deepenedModules = 0;
    let updatedInterfaces = 0;

    // 1. 先为自身缺乏接口的已有目标模块补齐入口接口分组。
    for (const parent of targetParents) {
      if (parent.interfaces.length === 0) {
        const detected = detectInterfacesForPaths(parent.paths);
        if (detected.length > 0) {
          const updatedParent: ModuleFileV1 = { ...parent, interfaces: detected };
          moduleById.set(parent.id, updatedParent);
          const res = await host.writeModule(workspaceRoot, updatedParent, { lineRef });
          filesWritten.push(res.path);
          updatedInterfaces += detected.length;
        }
      }
    }

    if (maxDepth >= 2) {
      // 2. 为拥有多个核心子目录的父模块拆分出第 2 层子模块（限制每父最多 12 个子模块）。
      const childPathOwners: Array<{ id: string; paths: string[]; files: Set<string>; parentId: string }> = [];

      for (const parent of targetParents) {
        const latestParent = moduleById.get(parent.id) ?? parent;
        const ownedFiles = sourceFiles.filter(f =>
          latestParent.paths.some(p => f === p || f.startsWith(`${p}/`)),
        );
        if (ownedFiles.length < minFiles) continue;

        const childBuckets = new Map<string, { seg: string; pathPrefix: string; files: Set<string> }>();
        for (const f of ownedFiles) {
          for (const basePath of latestParent.paths) {
            const normBase = basePath.replace(/\/+$/, '');
            if (!f.startsWith(`${normBase}/`)) continue;
            let rel = f.slice(normBase.length + 1);
            let prefixBase = normBase;
            // 若父模块根目录先经过单一 `src/` 层，再往下一级子目录拆分更有结构意义。
            if (rel.startsWith('src/')) {
              rel = rel.slice('src/'.length);
              prefixBase = `${normBase}/src`;
            }
            const firstSlash = rel.indexOf('/');
            if (firstSlash <= 0) continue;
            const seg = rel.slice(0, firstSlash);
            const pathPrefix = `${prefixBase}/${seg}`;
            if (!isSafeCatalogPath(pathPrefix)) continue;
            let b = childBuckets.get(pathPrefix);
            if (!b) {
              b = { seg, pathPrefix, files: new Set() };
              childBuckets.set(pathPrefix, b);
            }
            b.files.add(f);
            break;
          }
        }

        const qualifiedChildren = [...childBuckets.values()]
          .filter(b => b.files.size >= minFiles)
          .sort((a, b) => b.files.size - a.files.size || compareAscii(a.pathPrefix, b.pathPrefix))
          .slice(0, 12);

        if (qualifiedChildren.length < 2) continue;

        const parentContains = new Set<string>(latestParent.contains ?? []);
        let createdForThisParent = 0;

        for (const child of qualifiedChildren) {
          const safeSeg = child.seg.replace(/[^a-zA-Z0-9_-]/g, '-');
          const childId = `${latestParent.id}--${safeSeg}`;
          if (!validateSafeRelativeSegment(childId)) continue;
          if (moduleById.has(childId) && !opts.force) {
            if (!parentContains.has(childId)) parentContains.add(childId);
            continue;
          }

          const ifaces = detectInterfacesForPaths([child.pathPrefix]);
          const childMod: ModuleFileV1 = {
            id: childId,
            name: `${latestParent.name} / ${child.seg}`,
            responsibility: `${latestParent.name} 下属「${child.seg}」子模块（覆盖 ${child.pathPrefix}，共 ${child.files.size} 个源码文件）`,
            paths: [child.pathPrefix],
            interfaces: ifaces,
            dependsOn: [],
          };
          moduleById.set(childId, childMod);
          parentContains.add(childId);
          if (!archModules.includes(childId)) archModules.push(childId);
          if (!containsSet.has(`${latestParent.id}\0${childId}`)) {
            containsSet.add(`${latestParent.id}\0${childId}`);
            containsEdges.push({ parent: latestParent.id, child: childId });
          }
          childPathOwners.push({ id: childId, paths: [child.pathPrefix], files: child.files, parentId: latestParent.id });
          createdChildModules.push(childId);
          createdForThisParent += 1;
          updatedInterfaces += ifaces.length;
        }

        if (createdForThisParent > 0 || parentContains.size !== (latestParent.contains?.length ?? 0)) {
          deepenedModules += 1;
          const updatedParent: ModuleFileV1 = {
            ...latestParent,
            contains: [...parentContains].sort(compareAscii),
          };
          moduleById.set(latestParent.id, updatedParent);
          const pRes = await host.writeModule(workspaceRoot, updatedParent, { lineRef });
          filesWritten.push(pRes.path);
        }
      }

      // 3. 为新增子模块补齐无环文件级引用依赖并落盘。
      if (childPathOwners.length > 0) {
        const fileToChild = new Map<string, string>();
        for (const owner of childPathOwners) {
          for (const f of owner.files) fileToChild.set(f, owner.id);
        }
        const rawDeps = new Map<string, Set<string>>();
        for (const edge of graphRes.value.edges) {
          const fromMod = fileToChild.get(edge.from);
          const toMod = fileToChild.get(edge.to);
          if (!fromMod || !toMod || fromMod === toMod) continue;
          let set = rawDeps.get(fromMod);
          if (!set) {
            set = new Set();
            rawDeps.set(fromMod, set);
          }
          set.add(toMod);
        }

        const existingEdgeList = loaded.adopted?.dependencies.map(d => ({ from: d.from, to: d.to })) ?? [];
        const allIds = [...moduleById.keys()];
        for (const owner of childPathOwners) {
          const mod = moduleById.get(owner.id)!;
          const nextDeps: Array<{ to: string; reason: string }> = [];
          for (const targetId of [...(rawDeps.get(owner.id) ?? [])].sort(compareAscii)) {
            const candidateEdges = [...existingEdgeList, { from: owner.id, to: targetId }];
            if (detectModuleCycles(allIds, candidateEdges).length === 0) {
              existingEdgeList.push({ from: owner.id, to: targetId });
              nextDeps.push({ to: targetId, reason: `子模块静态引用 (${owner.id} -> ${targetId})` });
            }
          }
          const finalMod: ModuleFileV1 = { ...mod, dependsOn: nextDeps };
          moduleById.set(owner.id, finalMod);
          const cRes = await host.writeModule(workspaceRoot, finalMod, { lineRef });
          filesWritten.push(cRes.path);
        }
      }
    }

    if (createdChildModules.length > 0) {
      const nextArch: ArchitectureFileV1 = {
        ...loaded.architecture,
        modules: archModules.sort(compareAscii),
        crossWorkspace: {
          dependsOn: loaded.architecture.crossWorkspace.dependsOn,
          contains: containsEdges.sort((a, b) => compareAscii(a.parent, b.parent) || compareAscii(a.child, b.child)),
        },
      };
      const aRes = await host.writeArchitecture(workspaceRoot, nextArch, { lineRef });
      filesWritten.push(aRes.path);
    }

    await host.reconcile(workspaceRoot, { lineRef });
    return {
      deepenedModules,
      createdChildModules,
      updatedInterfaces,
      filesWritten,
    };
  }

