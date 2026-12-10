/** `@dsh-workbench/workbench-graph` 架构与模块文件读写及 Formal-vs-Observed 差异比对。 */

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
   * Read and validate the formal catalog from `.workbench/architecture.json` and `.workbench/modules/*.json`.
   */
export async function runLoadArchitecture(
  host: GraphServiceHost,workspaceRoot: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const scanResult = await host.scanKnowledgeFiles(realRoot, { includeNotes: false }, signal);
    const scanned = scanResult.files;
    const archScanned = scanned.find(f => f.relPath === ARCHITECTURE_FILE_PATH);
    const modScanned = scanned.filter(f => f.kind === 'module');

    if (!archScanned && modScanned.length === 0 && scanResult.issues.length === 0) {
      return {
        status: 'missing',
        architecture: null,
        modules: [],
        adopted: null,
        conflicts: [],
        issues: [],
      };
    }

    const issues: { path: string; reason: string }[] = [...scanResult.issues];
    let architecture: ArchitectureFileV1 = { modules: [], crossWorkspace: { dependsOn: [], contains: [] } };
    if (archScanned) {
      const decodedArch = decodeArchitectureFile(archScanned.bytes);
      if (typeof decodedArch === 'string') {
        issues.push({ path: archScanned.relPath, reason: decodedArch });
      } else {
        architecture = decodedArch;
      }
    } else {
      issues.push({ path: ARCHITECTURE_FILE_PATH, reason: 'missing .workbench/architecture.json' });
    }

    const moduleEntries: { path: string; module: ModuleFileV1 }[] = [];
    for (const file of modScanned) {
      const decodedMod = decodeModuleFile(file.relPath, file.bytes);
      if (typeof decodedMod === 'string') {
        issues.push({ path: file.relPath, reason: decodedMod });
      } else {
        const expectedId = moduleIdFromFilePath(file.relPath);
        if (expectedId && expectedId !== decodedMod.id) {
          issues.push({
            path: file.relPath,
            reason: `module id "${decodedMod.id}" does not match filename "${expectedId}.json"`,
          });
        }
        moduleEntries.push({ path: file.relPath, module: decodedMod });
      }
    }

    const built = buildAdoptedArchitecture(architecture, moduleEntries);
    const hasFatalConflict = built.conflicts.some(
      c => c.kind === 'duplicate_module_id' || c.kind === 'dangling_reference' || c.kind === 'cycle',
    );
    const status: LoadedArchitectureCatalog['status'] =
      issues.length > 0 || hasFatalConflict ? 'invalid' : 'ready';

    return {
      status,
      architecture,
      modules: built.catalog.modules,
      adopted: built.catalog,
      conflicts: built.conflicts,
      issues,
    };
  }

  /**
   * Persist `.workbench/architecture.json` atomically and record clean platform state in SQLite.
   */
export async function runWriteArchitecture(
  host: GraphServiceHost,
    workspaceRoot: string,
    arch: ArchitectureFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    const bytes = encodeArchitectureFile(arch);
    const realRoot = await realpath(resolve(workspaceRoot));
    const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: true });
    if (knowledgeBaseRoot === null) throw new Error('Cannot write architecture while knowledgeMode is off');
    await writeFileAtomicUnderRoot(knowledgeBaseRoot, ARCHITECTURE_FILE_PATH, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    host.upsertCleanKnowledgeRow(realRoot, lineRef, ARCHITECTURE_FILE_PATH, 'architecture', blobSha, {
      moduleCount: arch.modules.length,
      architecture: arch,
    }, null);
    host.knowledgeAnchorsByScope.set(
      `${repoKeyFor(realRoot)}\0${lineRef}`,
      await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
    );
    return { path: ARCHITECTURE_FILE_PATH, blobSha };
  }

  /**
   * Persist `.workbench/modules/<id>.json` atomically and record clean platform state in SQLite.
   */
export async function runWriteModule(
  host: GraphServiceHost,
    workspaceRoot: string,
    mod: ModuleFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    if (!validateSafeRelativeSegment(mod.id)) {
      throw new Error(`unsafe module id: ${mod.id}`);
    }
    const relPath = `${MODULES_DIRECTORY}/${mod.id}.json`;
    const bytes = encodeModuleFile(mod);
    const realRoot = await realpath(resolve(workspaceRoot));
    const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: true });
    if (knowledgeBaseRoot === null) throw new Error('Cannot write a module while knowledgeMode is off');
    await writeFileAtomicUnderRoot(knowledgeBaseRoot, relPath, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    host.upsertCleanKnowledgeRow(realRoot, lineRef, relPath, 'module', blobSha, {
      moduleId: mod.id,
      name: mod.name,
      module: mod,
    }, mod.id);
    host.knowledgeAnchorsByScope.set(
      `${repoKeyFor(realRoot)}\0${lineRef}`,
      await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
    );
    return { path: relPath, blobSha };
  }


  /**
   * Compare `.workbench/` formal catalog against M1 observed multi-language dependency graph.
   */
export async function runCompareArchitecture(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: { prefix?: string; persistSnapshot?: boolean; maxBytes?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
    signal?: AbortSignal,
  ): Promise<CompareArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? host.defaultFreshnessMode;

    let catalog: LoadedArchitectureCatalog;
    let beforeKnowledgeAnchor: WorkspaceAnchor;
    if (mode === 'strict') {
      // strict 模式先采知识锚再实盘加载目录，避免给旧读取盖上新提交锚点。
      beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
        probeFn: host.probeFn,
        signal,
      });
      catalog = await host.loadArchitecture(realRoot, signal);
    } else if (mode === 'hybrid') {
      await host.scheduler.ensureFresh(realRoot, repoKey, lineRef, 'hybrid', host.runReconcileBound, signal);
      const cached = host.loadCatalogFromSqlCache(repoKey, lineRef);
      if (cached) {
        catalog = cached;
        beforeKnowledgeAnchor =
          host.knowledgeAnchorsByScope.get(`${repoKey}\0${lineRef}`) ?? unknownAnchor('knowledge');
      } else {
        beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
          probeFn: host.probeFn,
          signal,
        });
        catalog = await host.loadArchitecture(realRoot, signal);
      }
    } else {
      const cached = host.loadCatalogFromSqlCache(repoKey, lineRef);
      if (cached) {
        catalog = cached;
        beforeKnowledgeAnchor =
          host.knowledgeAnchorsByScope.get(`${repoKey}\0${lineRef}`) ?? unknownAnchor('knowledge');
      } else {
        beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
          probeFn: host.probeFn,
          signal,
        });
        catalog = await host.loadArchitecture(realRoot, signal);
      }
    }

    if (catalog.status === 'missing' || !catalog.adopted) {
      return {
        status: 'missing',
        catalogConflicts: catalog.conflicts,
        findings: [],
        summary: summarizeFormalDiff([]),
        languages: [],
        issues: catalog.issues,
        reason: 'no .workbench/architecture.json found in workspace',
      };
    }

    // 在源码观测前先采工作区锚点，分析完成后再复核同一扫描窗口。
    const beforeWorkspaceAnchor = await captureWorkspaceAnchor(realRoot, 'workspace', {
      probeFn: host.probeFn,
      signal,
    });
    const shouldPersistFileGraph = opts.persistSnapshot !== false && !opts.prefix && mode === 'strict';
    const beforeFileGraphWindow = shouldPersistFileGraph
      ? await captureWorkspaceSnapshotWindow(host, realRoot, { repoKey, allocateTicket: true, signal })
      : undefined;
    const graphRes = await host.getCodeAnalysis().captureFileGraph(
      realRoot,
      {
        ...(opts.prefix ? { prefix: opts.prefix } : {}),
        freshnessMode: mode,
      },
      signal,
    );
    if (graphRes.status !== 'ready') {
      return {
        status: 'rejected',
        catalogConflicts: catalog.conflicts,
        findings: [],
        summary: summarizeFormalDiff([]),
        languages: [],
        issues: catalog.issues,
        reason: graphRes.reason,
      };
    }

    const findings = compareFormalObservedGraphs(catalog.adopted, graphRes.value);
    if (shouldPersistFileGraph && beforeFileGraphWindow?.valid) {
      const afterFileGraphWindow = await captureWorkspaceSnapshotWindow(host, realRoot, { signal });
      await persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
        beforeWindow: beforeFileGraphWindow,
        afterWindow: afterFileGraphWindow,
        captureMode: 'fresh',
        signal,
      });
    }
    const summary = summarizeFormalDiff(findings, opts.maxBytes ?? MAX_OUTPUT_BYTES);
    const [afterWorkspaceAnchor, afterKnowledgeAnchor] = await Promise.all([
      captureWorkspaceAnchor(realRoot, 'workspace', { probeFn: host.probeFn, signal }),
      captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn, signal }),
    ]);
    const anchors: SnapshotAnchors = {
      workspace: reconcileCaptureWindowAnchor(beforeWorkspaceAnchor, afterWorkspaceAnchor),
      knowledge: reconcileCaptureWindowAnchor(beforeKnowledgeAnchor, afterKnowledgeAnchor),
    };
    const commitOid = anchors.workspace.headOid ?? (await readGitHeadOid(realRoot));
    let snapshotId: string | undefined;

    if (opts.persistSnapshot !== false) {
      snapshotId = `arch_${randomUUID()}`;
      const now = new Date().toISOString();
      host.store.atomic(() => {
        host.store.db
          .prepare(
            `INSERT INTO workbench_arch_snapshots (id, repo_key, commit_oid, kind, summary_json, payload_json, created_at)
             VALUES (?, ?, ?, 'formal_diff', ?, ?, ?)`,
          )
          .run(
            snapshotId!,
            repoKey,
            commitOid,
            JSON.stringify({
              total: summary.total,
              byKind: summary.byKind,
              conflictCount: catalog.conflicts.length,
              anchors,
            }),
            JSON.stringify({
              findings,
              catalogConflicts: catalog.conflicts,
              anchors,
            }),
            now,
          );
        // 仅保留每仓最近 5 条 formal_diff 快照，避免 workbench_arch_snapshots 无限膨胀。
        host.store.db
          .prepare(
            `DELETE FROM workbench_arch_snapshots
             WHERE repo_key = ? AND kind = 'formal_diff'
               AND id NOT IN (
                 SELECT id FROM workbench_arch_snapshots
                 WHERE repo_key = ? AND kind = 'formal_diff'
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 5
               )`,
          )
          .run(repoKey, repoKey);
      });
    }

    return {
      status: catalog.status === 'invalid' ? 'invalid' : 'ready',
      ...(snapshotId ? { snapshotId } : {}),
      commitOid,
      anchors,
      catalogConflicts: catalog.conflicts,
      findings,
      summary,
      languages: graphRes.value.languages,
      issues: catalog.issues,
    };
  }

