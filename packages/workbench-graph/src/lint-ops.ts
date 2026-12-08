/** `@dsh-workbench/workbench-graph` 确定性文档体检与陈旧摘要输出。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  PathBoundary,
  diffSymbolSignatureMaps,
  gitBlobId,
  type FileSymbolSignatureMapResult,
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
  type SupersedesIssue,
  type UnbaselinedBasisIssue,
} from './doc-linter.js';
import {
  captureWorkspaceSnapshotWindow,
  computeCompleteSourcePaths,
  persistObservedFileGraphSnapshot,
} from './knowledge-store-ops.js';
import { analyzeSupersedesIssues } from './topology-views.js';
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
  repoKeyFor, resolveContainment, resolveFormalEdgeForAnchor, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * 确定性知识库体检（Doc Linter）：输出 P0 硬损坏 / P1 依据漂移 / P2 上下文卫生与切分信号。
   */
export async function runLintKnowledge(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: KnowledgeLintOptions = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeDriftReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const maxNoteBodyBytes = opts.maxNoteBodyBytes ?? 4096;
    const maxModuleNotes = opts.maxModuleNotes ?? 12;
    const maxModuleTotalBytes = opts.maxModuleTotalBytes ?? 16384;

    const reconcileReport = await host.reconcile(realRoot, { lineRef, trigger: 'manual' }, signal);
    const catalog = await host.loadArchitecture(realRoot, signal);
    const anchor = await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn, signal });
    const notes = host.listIndexedNotes(repoKey, lineRef);

    // 显式收集所有解码失败的架构/模块/笔记行，防止静默跳过导致坏库误报 clean。
    const decodeErrors: DecodeErrorIssue[] = [];
    const seenDecodePaths = new Set<string>();
    const rawMetaRows = host.store.db
      .prepare('SELECT path, meta_json FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? ORDER BY path ASC')
      .all(repoKey, lineRef) as Array<{ path: string; meta_json: string }>;
    for (const r of rawMetaRows) {
      const m = parseMetaJson(r.meta_json);
      if (hasDecodeError(m)) {
        seenDecodePaths.add(r.path);
        decodeErrors.push({ path: r.path, reason: String(m['decodeError']) });
      }
    }
    for (const issue of [...reconcileReport.issues, ...catalog.issues]) {
      if (!seenDecodePaths.has(issue.path) && issue.path.endsWith('.md')) {
        seenDecodePaths.add(issue.path);
        decodeErrors.push({ path: issue.path, reason: issue.reason });
      }
    }

    const moduleMap = new Map(catalog.modules.map(m => [m.id, m]));
    const fileExistsCache = new Map<string, { ok: boolean; reason?: string }>();
    const checkWorkspaceRegularFile = async (relPath: string): Promise<{ ok: boolean; reason?: string }> => {
      const cached = fileExistsCache.get(relPath);
      if (cached !== undefined) return cached;
      let res: { ok: boolean; reason?: string };
      try {
        const lowerSegments = relPath.toLowerCase().split('/');
        const hasDenied = KNOWLEDGE_DENIED_PREFIXES.some(prefix => {
          const lp = prefix.toLowerCase();
          return relPath.toLowerCase() === lp || relPath.toLowerCase().startsWith(`${lp}/`);
        }) || lowerSegments.some(s => s === '.env' || s.startsWith('.env.'));
        if (hasDenied) {
          res = { ok: false, reason: `denied_target_path:${relPath}` };
        } else {
          const { target } = await resolveContainment(realRoot, relPath);
          const st = await lstat(target);
          if (st.isSymbolicLink()) {
            res = { ok: false, reason: `symlink_target_not_allowed:${relPath}` };
          } else if (!st.isFile()) {
            res = { ok: false, reason: `not_regular_file:${relPath}` };
          } else {
            res = { ok: true };
          }
        }
      } catch {
        res = { ok: false, reason: `missing_target_file:${relPath}` };
      }
      fileExistsCache.set(relPath, res);
      return res;
    };

    const brokenAnchors: BrokenAnchorIssue[] = [];
    const deferredImportChecks: Array<{
      note: IndexedNoteSummary;
      rawStr: string;
      fromPath: string;
      toPath: string;
    }> = [];

    const validateOneAnchor = async (
      note: IndexedNoteSummary,
      rawAnchor: NoteAnchorV1 | null,
      rawStr: string,
      isPrimary = false,
    ): Promise<void> => {
      if (!rawAnchor) {
        brokenAnchors.push({ noteId: note.noteId, path: note.path, anchor: rawStr, reason: 'unparseable_anchor' });
        return;
      }
      if (rawAnchor.kind === 'module') {
        if (!moduleMap.has(rawAnchor.moduleId)) {
          brokenAnchors.push({
            noteId: note.noteId,
            path: note.path,
            anchor: rawStr,
            reason: `unknown_module:${rawAnchor.moduleId}`,
          });
        }
      } else if (rawAnchor.kind === 'interface') {
        const mod = moduleMap.get(rawAnchor.moduleId);
        if (!mod || !mod.interfaces.some(i => i.id === rawAnchor.interfaceId)) {
          brokenAnchors.push({
            noteId: note.noteId,
            path: note.path,
            anchor: rawStr,
            reason: !mod
              ? `unknown_module:${rawAnchor.moduleId}`
              : `unknown_interface:${rawAnchor.moduleId}/${rawAnchor.interfaceId}`,
          });
        }
      } else if (rawAnchor.kind === 'file') {
        const check = await checkWorkspaceRegularFile(rawAnchor.path);
        if (!check.ok) {
          brokenAnchors.push({
            noteId: note.noteId,
            path: note.path,
            anchor: rawStr,
            reason: check.reason ?? `missing_target_file:${rawAnchor.path}`,
          });
        }
      } else if (rawAnchor.kind === 'edge') {
        await validateOneAnchor(note, rawAnchor.from, formatAnchorString(rawAnchor.from), false);
        await validateOneAnchor(note, rawAnchor.to, formatAnchorString(rawAnchor.to), false);
        if (rawAnchor.source === 'formal') {
          const formalRes = resolveFormalEdgeForAnchor(rawAnchor, catalog);
          if (formalRes.status !== 'matched') {
            // unknown_module/unknown_interface 已由上文对起止端点的 validateOneAnchor 校验上报，这里仅补充归属与边匹配问题。
            if (
              formalRes.status === 'dangling'
              || formalRes.status === 'ambiguous'
              || formalRes.reason.startsWith('unowned_file:')
              || formalRes.reason.startsWith('ambiguous_owner:')
            ) {
              brokenAnchors.push({
                noteId: note.noteId,
                path: note.path,
                anchor: rawStr,
                reason: formalRes.reason,
              });
            }
          }
        } else if (rawAnchor.source === 'import') {
          deferredImportChecks.push({
            note,
            rawStr,
            fromPath: rawAnchor.from.path,
            toPath: rawAnchor.to.path,
          });
        } else if (rawAnchor.source === 'dynamic') {
          if (isPrimary && note.basisFiles.length === 0) {
            brokenAnchors.push({
              noteId: note.noteId,
              path: note.path,
              anchor: rawStr,
              reason: 'dynamic_edge_missing_basis',
            });
          }
        }
      }
    };

    const allBasisPaths = new Set<string>();
    for (const note of notes) {
      await validateOneAnchor(note, note.anchor, note.anchorStr, true);
      for (const extraStr of note.extraAnchors) {
        await validateOneAnchor(note, parseAnchorString(extraStr), extraStr, false);
      }
      if (note.steps) {
        for (const step of note.steps) {
          await validateOneAnchor(note, step.via, formatAnchorString(step.via), false);
        }
      }
      for (const bp of note.basisFiles) {
        allBasisPaths.add(bp);
      }
    }

    const liveBasis = await computeBasisHashes(realRoot, [...allBasisPaths]);
    const missingSet = new Set(liveBasis.missing);
    const errorMap = new Map(liveBasis.errors.map(e => [e.path, e.reason]));
    const codeAnalysis = host.getCodeAnalysis();
    const liveSigCache = new Map<string, FileSymbolSignatureMapResult>();
    const getLiveSymbolMap = async (relPath: string): Promise<FileSymbolSignatureMapResult | null> => {
      if (typeof codeAnalysis.computeSymbolSignatureMap !== 'function') return null;
      if (liveSigCache.has(relPath)) return liveSigCache.get(relPath)!;
      try {
        const res = await codeAnalysis.computeSymbolSignatureMap(realRoot, relPath, signal);
        liveSigCache.set(relPath, res);
        return res;
      } catch {
        return null;
      }
    };
    const missingBasisFiles: MissingBasisIssue[] = [];
    const basisAccessErrors: BasisAccessErrorIssue[] = [];
    const changedBasisNotes: ChangedBasisIssue[] = [];
    const implOnlyBasisNotes: ChangedBasisIssue[] = [];
    const unbaselinedBasisNotes: UnbaselinedBasisIssue[] = [];
    const staleBasisNoteIds = new Set<string>();

    for (const note of notes) {
      let hasMissing = false;
      let hasAccessError = false;
      const noteUnbaselined: string[] = [];
      const noteChanged: string[] = [];
      const noteImplOnly: string[] = [];

      for (const bp of note.basisFiles) {
        if (missingSet.has(bp)) {
          hasMissing = true;
          staleBasisNoteIds.add(note.noteId);
          missingBasisFiles.push({ noteId: note.noteId, path: note.path, missingPath: bp });
          continue;
        }
        const errReason = errorMap.get(bp);
        if (errReason) {
          hasAccessError = true;
          staleBasisNoteIds.add(note.noteId);
          basisAccessErrors.push({
            noteId: note.noteId,
            path: note.path,
            basisPath: bp,
            reason: errReason,
          });
          continue;
        }
        const expected = note.basisHashes[bp];
        const actual = liveBasis.hashes[bp];
        if (typeof expected !== 'string') {
          staleBasisNoteIds.add(note.noteId);
          noteUnbaselined.push(bp);
        } else if (actual !== undefined && actual !== expected) {
          const baselineSyms = note.basisSymbolDigests?.[bp];
          if (note.basisPolicy === 'export-contract' && baselineSyms && Object.keys(baselineSyms).length > 0) {
            const liveSymRes = await getLiveSymbolMap(bp);
            if (liveSymRes?.status === 'ready') {
              const diff = diffSymbolSignatureMaps(baselineSyms, liveSymRes.byName);
              if (!diff.changed) {
                noteImplOnly.push(bp);
                continue;
              }
            }
          }
          staleBasisNoteIds.add(note.noteId);
          noteChanged.push(bp);
        }
      }

      if (noteUnbaselined.length > 0) {
        unbaselinedBasisNotes.push({ noteId: note.noteId, path: note.path, basisPaths: noteUnbaselined });
      }
      if (!hasMissing && !hasAccessError && noteImplOnly.length > 0 && noteChanged.length === 0) {
        implOnlyBasisNotes.push({
          noteId: note.noteId,
          path: note.path,
          kind: note.kind,
          changedPaths: noteImplOnly,
        });
      }
      if (!hasMissing && !hasAccessError && (noteChanged.length > 0 || note.verifyReasons.includes('basis_changed'))) {
        changedBasisNotes.push({
          noteId: note.noteId,
          path: note.path,
          kind: note.kind,
          changedPaths: noteChanged,
        });
      }
    }

    // 扫描未归属源码文件与各模块源码数；取消异常继续上抛，不可用则显式标记 codeCoverageStatus='unavailable'。
    const unownedSourceFiles: string[] = [];
    const unownedDirSet = new Set<string>();
    const moduleSourceCounts = new Map<string, number>();
    let codeCoverageStatus: 'ready' | 'unavailable' = 'unavailable';
    let importEdgeCoverageStatus: 'ready' | 'skipped' = 'ready';
    if (catalog.modules.length > 0 || deferredImportChecks.length > 0) {
      try {
        const beforeWindow = await captureWorkspaceSnapshotWindow(host, realRoot, {
          repoKey,
          allocateTicket: true,
          signal,
        });
        const graphRes = await host.getCodeAnalysis().captureFileGraph(realRoot, { freshnessMode: 'strict' }, signal);
        if (graphRes.status === 'ready') {
          codeCoverageStatus = 'ready';
          let snapshotPersisted = false;
          if (beforeWindow.valid) {
            const afterWindow = await captureWorkspaceSnapshotWindow(host, realRoot, { signal });
            const persisted = await persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
              beforeWindow,
              afterWindow,
              captureMode: 'fresh',
              signal,
            });
            snapshotPersisted = persisted.status === 'ready';
          }
          if (snapshotPersisted) {
            const completeFromSet = new Set(computeCompleteSourcePaths(graphRes.value));
            const edgeSet = new Set(graphRes.value.edges.map(e => `${e.from}\0${e.to}`));
            let skippedAnyImportCheck = false;
            for (const imp of deferredImportChecks) {
              if (!completeFromSet.has(imp.fromPath)) {
                skippedAnyImportCheck = true;
                continue;
              }
              if (!edgeSet.has(`${imp.fromPath}\0${imp.toPath}`)) {
                brokenAnchors.push({
                  noteId: imp.note.noteId,
                  path: imp.note.path,
                  anchor: imp.rawStr,
                  reason: 'dangling_import_edge',
                });
              }
            }
            if (skippedAnyImportCheck) {
              importEdgeCoverageStatus = 'skipped';
            }
          } else if (deferredImportChecks.length > 0) {
            importEdgeCoverageStatus = 'skipped';
          }
          for (const node of graphRes.value.nodes) {
            if (node.language === 'other' || !isSafeCatalogPath(node.path)) continue;
            const ownership = pathOwnershipOf(
              node.path,
              catalog.modules.map(m => ({ value: m, paths: m.paths })),
            );
            if (ownership.status === 'owner') {
              moduleSourceCounts.set(ownership.owner.id, (moduleSourceCounts.get(ownership.owner.id) ?? 0) + 1);
            } else if (ownership.status === 'none') {
              unownedSourceFiles.push(node.path);
              if (posix.dirname(node.path) !== '.') {
                unownedDirSet.add(moduleGroupingForPath(node.path).pathPrefix);
              }
            }
          }
        } else if (deferredImportChecks.length > 0) {
          importEdgeCoverageStatus = 'skipped';
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        codeCoverageStatus = 'unavailable';
        if (deferredImportChecks.length > 0) {
          importEdgeCoverageStatus = 'skipped';
        }
      }
    } else {
      codeCoverageStatus = 'ready';
    }

    const supersedesIssues: SupersedesIssue[] = analyzeSupersedesIssues(notes);

    // P2：超长笔记、模块级碎片堆积与 observed 草稿统计。
    const oversizedNotes: OversizedNoteIssue[] = [];
    let unverifiedObservedCount = 0;
    const notesByModule = new Map<string, IndexedNoteSummary[]>();
    for (const note of notes) {
      if (note.bodyBytes > maxNoteBodyBytes) {
        oversizedNotes.push({
          noteId: note.noteId,
          path: note.path,
          bytes: note.bodyBytes,
          limitBytes: maxNoteBodyBytes,
        });
      }
      if (note.trustState === 'observed') {
        unverifiedObservedCount += 1;
      }

      const linkedModules = new Set<string>();
      if (note.anchor?.kind === 'module' || note.anchor?.kind === 'interface') {
        linkedModules.add(note.anchor.moduleId);
      }
      for (const extraStr of note.extraAnchors) {
        const parsed = parseAnchorString(extraStr);
        if (parsed && (parsed.kind === 'module' || parsed.kind === 'interface')) {
          linkedModules.add(parsed.moduleId);
        }
      }
      for (const modId of linkedModules) {
        const list = notesByModule.get(modId) ?? [];
        list.push(note);
        notesByModule.set(modId, list);
      }
    }

    const fragmentedModules: FragmentedModuleIssue[] = [];
    for (const [moduleId, modNotes] of notesByModule.entries()) {
      const totalBytes = modNotes.reduce((sum, n) => sum + n.bodyBytes, 0);
      if (modNotes.length > maxModuleNotes || totalBytes > maxModuleTotalBytes) {
        const modFileCount = moduleSourceCounts.get(moduleId) ?? 0;
        const modPaths = moduleMap.get(moduleId)?.paths ?? [];
        const classification = classifyFragmentedModule(
          modNotes.map(n => n.basisFiles),
          modPaths,
          modFileCount,
        );
        fragmentedModules.push({
          moduleId,
          noteCount: modNotes.length,
          totalBytes,
          distinctSubdirs: classification.distinctSubdirs,
          moduleSourceFileCount: modFileCount,
          suggestion: classification.suggestion,
        });
      }
    }

    const flowAndLinkNotes = notes.filter(n => n.kind === 'flow' || n.kind === 'link');
    const flowAndLinkIds = new Set(flowAndLinkNotes.map(n => n.noteId));
    const flowCoverage: FlowCoverageSummary = {
      totalFlowAndLinkNotes: flowAndLinkNotes.length,
      verifiedFlowAndLinkNotes: flowAndLinkNotes.filter(
        n => n.trustState === 'verified' && n.verifyState !== 'needs_verification' && !staleBasisNoteIds.has(n.noteId),
      ).length,
      staleFlowAndLinkNotes: flowAndLinkNotes.filter(
        n => n.verifyState === 'needs_verification' || staleBasisNoteIds.has(n.noteId),
      ).length,
      danglingFlowHops: brokenAnchors.filter(b => flowAndLinkIds.has(b.noteId)).length,
    };

    const catalogConflicts =
      catalog.conflicts.length + (catalog.status === 'invalid' && catalog.conflicts.length === 0 ? 1 : 0);

    return evaluateKnowledgeDrift({
      anchor,
      totalNotes: notes.length,
      codeCoverageStatus,
      ...(deferredImportChecks.length > 0 ? { importEdgeCoverageStatus } : {}),
      catalogConflicts,
      decodeErrors,
      brokenAnchors,
      missingBasisFiles,
      changedBasisNotes,
      implOnlyBasisNotes,
      unbaselinedBasisNotes,
      basisAccessErrors,
      unownedSourceFiles: unownedSourceFiles.sort(),
      unownedSourceDirs: [...unownedDirSet].sort(),
      oversizedNotes,
      fragmentedModules,
      unverifiedObservedCount,
      flowCoverage,
      supersedesIssues,
      options: opts,
    });
  }


function formatStaleSummaryFromRows(rows: ReadonlyArray<{ path: string; verifyReason: VerifyReason }>): string | null {
  if (rows.length === 0) return null;
  const listed = rows
    .slice(0, 8)
    .map(r => `- ${r.path} (${r.verifyReason ?? 'external_edit'})`)
    .join('\n');
  const suffix = rows.length > 8 ? `\n- ...and ${rows.length - 8} more` : '';
  return `[.workbench/ verification needed]\n${listed}${suffix}`;
}

export function runGetStaleSummarySync(
  host: GraphServiceHost,
  workspaceRoot: string,
  lineRef?: string,
): string | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(workspaceRoot));
  } catch {
    return null;
  }
  const rows = host.listStaleRows(repoKeyFor(realRoot), lineRef ?? host.defaultLineRef);
  return formatStaleSummaryFromRows(rows);
}

export async function runGetStaleSummary(
  host: GraphServiceHost,workspaceRoot: string, lineRef?: string): Promise<string | null> {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(workspaceRoot));
    } catch {
      return null;
    }
    const rows = host.listStaleRows(repoKeyFor(realRoot), lineRef ?? host.defaultLineRef);
    return formatStaleSummaryFromRows(rows);
  }

