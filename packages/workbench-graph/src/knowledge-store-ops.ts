/** `@dsh-workbench/workbench-graph` SQLite 知识库行与 FTS5 同步、磁盘扫描及定位辅助操作。 */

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


export async function resolveUniqueNoteLocation(
  host: GraphServiceHost,
    realRoot: string,
    repoKey: string,
    lineRef: string,
    noteId: string,
  ): Promise<
    | { status: 'not_found' }
    | { status: 'duplicate'; paths: string[] }
    | {
        status: 'found';
        path: string;
        bucket: string;
        row: ExistingKnowledgeRow | undefined;
        diskExists: boolean;
      }
  > {
    const rows = host.store.db
      .prepare(
        `SELECT doc_id, path, kind, blob_sha, verify_state, verify_reason, meta_json, entity_id, codec_rev, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id = ?
         ORDER BY path ASC`,
      )
      .all(repoKey, lineRef, noteId) as ExistingKnowledgeRow[];

    const diskPaths: string[] = [];
    const notesRoot = join(realRoot, NOTES_DIRECTORY);
    try {
      const rootStat = await lstat(notesRoot);
      if (rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
        const buckets = await readdir(notesRoot, { withFileTypes: true });
        for (const entry of buckets) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
          const candidateRel = `${NOTES_DIRECTORY}/${entry.name}/${noteId}.md`;
          try {
            const st = await lstat(join(notesRoot, entry.name, `${noteId}.md`));
            if (st.isFile() && !st.isSymbolicLink()) {
              diskPaths.push(candidateRel);
            }
          } catch {
            // 忽略不存在的候选路径。
          }
        }
      }
    } catch {
      // notes 目录尚未创建。
    }

    const allPaths = [...new Set([...rows.map(r => r.path), ...diskPaths])].sort();
    if (allPaths.length === 0) {
      return { status: 'not_found' };
    }
    if (allPaths.length > 1) {
      return { status: 'duplicate', paths: allPaths };
    }

    const uniquePath = allPaths[0]!;
    const parsed = noteRefFromFilePath(uniquePath);
    if (!parsed) {
      return { status: 'duplicate', paths: allPaths };
    }
    return {
      status: 'found',
      path: uniquePath,
      bucket: parsed.bucket,
      row: rows[0],
      diskExists: diskPaths.includes(uniquePath),
    };
  }


export function upsertKnowledgeAndSyncFts(
  host: GraphServiceHost,
    repoKey: string,
    lineRef: string,
    relPath: string,
    kind: 'architecture' | 'module' | 'note',
    blobSha: string,
    verifyState: VerifyState,
    verifyReason: VerifyReason,
    meta: Record<string, unknown>,
    entityId: string | null,
    decodedNote: NoteFileV1 | null,
    now: string,
  ): number {
    const row = host.store.db
      .prepare(
        `INSERT INTO workbench_knowledge_files
          (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
           kind = excluded.kind,
           blob_sha = excluded.blob_sha,
           verify_state = excluded.verify_state,
           verify_reason = excluded.verify_reason,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at,
           entity_id = excluded.entity_id,
           codec_rev = excluded.codec_rev,
           write_rev = workbench_knowledge_files.write_rev + 1
         RETURNING doc_id`,
      )
      .get(
        repoKey,
        lineRef,
        relPath,
        kind,
        blobSha,
        verifyState,
        verifyReason,
        JSON.stringify(meta),
        now,
        entityId,
        CURRENT_CODEC_REV,
      ) as { doc_id: number | bigint };

    const docId = Number(row.doc_id);
    host.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(docId);
    if (kind === 'note' && decodedNote) {
      host.store.db
        .prepare(
          'INSERT INTO workbench_notes_fts (rowid, repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          docId,
          repoKey,
          decodedNote.id,
          formatAnchorString(decodedNote.anchor),
          decodedNote.topic,
          decodedNote.conclusion,
          decodedNote.body,
        );
    }
    return docId;
  }


export async function scanKnowledgeFiles(
  _host: GraphServiceHost,
    realRoot: string,
    opts: { includeNotes?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeScanResult> {
    const includeNotes = opts.includeNotes ?? true;
    const files: ScannedKnowledgeFile[] = [];
    const readErrors = new Set<string>();
    const issues: { path: string; reason: string }[] = [];
    const coverage: KnowledgeScanCoverage = {
      root: false,
      modules: false,
      notes: !includeNotes,
      completeNoteBuckets: new Set<string>(),
      incompleteNoteBuckets: new Set<string>(),
    };

    const knowledgeDir = join(realRoot, KNOWLEDGE_DIRECTORY);
    let rootStat;
    try {
      rootStat = await lstat(knowledgeDir);
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        coverage.root = true;
        coverage.modules = true;
        coverage.notes = true;
        return { files, readErrors, issues, coverage };
      }
      issues.push({
        path: KNOWLEDGE_DIRECTORY,
        reason: error instanceof Error ? error.message : 'failed to inspect .workbench directory',
      });
      return { files, readErrors, issues, coverage };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      issues.push({ path: KNOWLEDGE_DIRECTORY, reason: '.workbench must be a non-symlink directory' });
      return { files, readErrors, issues, coverage };
    }
    coverage.root = true;

    const boundary = await PathBoundary.create(realRoot, {
      deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
      maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
    });

    const readSafe = async (relPath: string, kind: 'architecture' | 'module' | 'note'): Promise<void> => {
      signal?.throwIfAborted();
      if (withinLocalKnowledgeDirectory(relPath)) return;
      try {
        const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const blobSha = gitBlobId(bytes, 'sha1');
        files.push({ relPath, kind, bytes, blobSha });
      } catch (error) {
        const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
        if (code === 'not_found') return;
        readErrors.add(relPath);
        issues.push({
          path: relPath,
          reason: error instanceof Error ? error.message : 'failed to read knowledge file',
        });
      }
    };

    await readSafe(ARCHITECTURE_FILE_PATH, 'architecture');

    const modulesDir = join(realRoot, MODULES_DIRECTORY);
    try {
      const modStat = await lstat(modulesDir);
      if (modStat.isSymbolicLink() || !modStat.isDirectory()) {
        issues.push({ path: MODULES_DIRECTORY, reason: '.workbench/modules must be a non-symlink directory' });
      } else {
        const entries = (await readdir(modulesDir)).sort();
        for (const name of entries) {
          if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
          await readSafe(`${MODULES_DIRECTORY}/${name}`, 'module');
        }
        coverage.modules = true;
      }
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        coverage.modules = true;
      } else {
        issues.push({
          path: MODULES_DIRECTORY,
          reason: error instanceof Error ? error.message : 'failed to enumerate .workbench/modules',
        });
      }
    }

    if (includeNotes) {
      const notesDir = join(realRoot, NOTES_DIRECTORY);
      try {
        const notesStat = await lstat(notesDir);
        if (notesStat.isSymbolicLink() || !notesStat.isDirectory()) {
          issues.push({ path: NOTES_DIRECTORY, reason: '.workbench/notes must be a non-symlink directory' });
        } else {
          const buckets = (await readdir(notesDir)).sort();
          for (const bucket of buckets) {
            if (!validateSafeRelativeSegment(bucket) || bucket === 'local') continue;
            const bucketRel = `${NOTES_DIRECTORY}/${bucket}`;
            const bucketPath = join(notesDir, bucket);
            try {
              const bStat = await lstat(bucketPath);
              if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
                coverage.incompleteNoteBuckets.add(bucket);
                issues.push({ path: bucketRel, reason: `${bucketRel} must be a non-symlink directory` });
                continue;
              }
              const noteFiles = (await readdir(bucketPath)).sort();
              for (const file of noteFiles) {
                if (!file.endsWith('.md') || file.startsWith('.tmp-')) continue;
                await readSafe(`${bucketRel}/${file}`, 'note');
              }
              coverage.completeNoteBuckets.add(bucket);
            } catch (error) {
              coverage.incompleteNoteBuckets.add(bucket);
              issues.push({
                path: bucketRel,
                reason: error instanceof Error ? error.message : `failed to enumerate ${bucketRel}`,
              });
            }
          }
          coverage.notes = true;
        }
      } catch (error) {
        const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
        if (code === 'ENOENT') {
          coverage.notes = true;
        } else {
          issues.push({
            path: NOTES_DIRECTORY,
            reason: error instanceof Error ? error.message : 'failed to enumerate .workbench/notes',
          });
        }
      }
    }

    return { files, readErrors, issues, coverage };
  }


export function loadCatalogFromSqlCache(
  host: GraphServiceHost,repoKey: string, lineRef: string): LoadedArchitectureCatalog | null {
    const rows = host.store.db
      .prepare(
        `SELECT path, kind, meta_json, codec_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind IN ('architecture', 'module')
         ORDER BY path ASC`,
      )
      .all(repoKey, lineRef) as Array<{
        path: string;
        kind: string;
        meta_json: string;
        codec_rev: number;
      }>;

    if (rows.length === 0) return null;

    const issues: { path: string; reason: string }[] = [];
    let architecture: ArchitectureFileV1 = { modules: [], crossWorkspace: { dependsOn: [], contains: [] } };
    let sawArchitecture = false;
    const moduleEntries: { path: string; module: ModuleFileV1 }[] = [];

    for (const row of rows) {
      if (Number(row.codec_rev) !== CURRENT_CODEC_REV) return null;
      const meta = parseMetaJson(row.meta_json);
      if (hasDecodeError(meta)) {
        issues.push({ path: row.path, reason: String(meta['decodeError']) });
        continue;
      }
      if (row.kind === 'architecture') {
        const cachedArch = meta['architecture'];
        if (!cachedArch || typeof cachedArch !== 'object' || Array.isArray(cachedArch)) return null;
        architecture = cachedArch as ArchitectureFileV1;
        sawArchitecture = true;
      } else if (row.kind === 'module') {
        const cachedMod = meta['module'];
        if (!cachedMod || typeof cachedMod !== 'object' || Array.isArray(cachedMod)) return null;
        const mod = cachedMod as ModuleFileV1;
        const expectedId = moduleIdFromFilePath(row.path);
        if (expectedId && expectedId !== mod.id) {
          issues.push({
            path: row.path,
            reason: `module id "${mod.id}" does not match filename "${expectedId}.json"`,
          });
        }
        moduleEntries.push({ path: row.path, module: mod });
      }
    }

    if (!sawArchitecture) {
      issues.push({ path: ARCHITECTURE_FILE_PATH, reason: 'missing .workbench/architecture.json' });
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


export function upsertCleanKnowledgeRow(
  host: GraphServiceHost,
    realRoot: string,
    lineRef: string,
    relPath: string,
    kind: 'architecture' | 'module' | 'note',
    blobSha: string,
    meta: Record<string, unknown>,
    entityId: string | null,
    decodedNote: NoteFileV1 | null = null,
  ): void {
    const repoKey = repoKeyFor(realRoot);
    const now = new Date().toISOString();
    host.store.atomic(() => {
      host.upsertKnowledgeAndSyncFts(
        repoKey,
        lineRef,
        relPath,
        kind,
        blobSha,
        null,
        null,
        meta,
        entityId,
        decodedNote,
        now,
      );
    });
  }


export function listIndexedNotes(
  host: GraphServiceHost,repoKey: string, lineRef: string): IndexedNoteSummary[] {
    // 仅从元信息与 FTS 摘要字段投影轻量结构，禁止全表加载 f.body 正文。
    const rows = host.store.db
      .prepare(
        `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json, kf.entity_id,
                COALESCE(f.anchor, '') AS fts_anchor,
                COALESCE(f.topic, '') AS fts_topic,
                COALESCE(f.conclusion, '') AS fts_conclusion
         FROM workbench_knowledge_files kf
         LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
         WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
         ORDER BY kf.path ASC`,
      )
      .all(repoKey, lineRef) as Array<{
        doc_id: number | bigint;
        path: string;
        blob_sha: string;
        verify_state: VerifyState;
        verify_reason: VerifyReason;
        meta_json: string;
        entity_id: string | null;
        fts_anchor: string;
        fts_topic: string;
        fts_conclusion: string;
      }>;

    const out: IndexedNoteSummary[] = [];
    for (const r of rows) {
      const meta = parseMetaJson(r.meta_json);
      if (hasDecodeError(meta)) continue;
      const noteId = r.entity_id ?? noteRefFromFilePath(r.path)?.noteId ?? r.path;
      const rawKind = meta['noteKind'];
      const kind: NoteKindV1 = typeof rawKind === 'string' ? (rawKind as NoteKindV1) : 'understanding';
      const anchorStr = r.fts_anchor || (typeof meta['anchor'] === 'string' ? meta['anchor'] : '');
      const anchor = parseAnchorString(anchorStr);
      const extraAnchors = Array.isArray(meta['extraAnchors'])
        ? meta['extraAnchors'].filter((x): x is string => typeof x === 'string')
        : [];
      const topic = r.fts_topic || (typeof meta['topic'] === 'string' ? meta['topic'] : noteId);
      const conclusion = r.fts_conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
      const basisFiles = Array.isArray(meta['basisFiles'])
        ? meta['basisFiles'].filter((x): x is string => typeof x === 'string' && isSafeCatalogPath(x))
        : [];
      const rawHashes = meta['basisHashes'];
      const basisHashes =
        rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
          ? (rawHashes as Record<string, string>)
          : {};
      const rawSymDigests = meta['basisSymbolDigests'];
      const basisSymbolDigests =
        rawSymDigests && typeof rawSymDigests === 'object' && !Array.isArray(rawSymDigests)
          ? (rawSymDigests as Record<string, Record<string, string>>)
          : undefined;
      const implOnlyChangedPaths = Array.isArray(meta['implOnlyChangedPaths'])
        ? meta['implOnlyChangedPaths'].filter((x): x is string => typeof x === 'string')
        : undefined;
      const hasBasisBaseline = basisFiles.every(bp => typeof basisHashes[bp] === 'string');
      const rawTrust = meta['trustState'];
      const trustState: NoteTrustState | undefined =
        rawTrust === 'observed' || rawTrust === 'verified' ? rawTrust : undefined;
      const updatedBy = typeof meta['updatedBy'] === 'string' ? meta['updatedBy'] : undefined;
      const updatedAt = typeof meta['updatedAt'] === 'string' ? meta['updatedAt'] : undefined;
      const supersedes = typeof meta['supersedes'] === 'string' ? meta['supersedes'] : undefined;
      const bodyBytes =
        typeof meta['bodyBytes'] === 'number' && Number.isFinite(meta['bodyBytes'])
          ? meta['bodyBytes']
          : 0;
      const verifyReasons = [...extractVerifyReasons(meta, r.verify_state, r.verify_reason)];

      out.push({
        docId: Number(r.doc_id),
        path: r.path,
        blobSha: r.blob_sha,
        noteId,
        kind,
        anchorStr,
        anchor,
        extraAnchors,
        topic,
        conclusion,
        basisFiles,
        basisHashes,
        ...(basisSymbolDigests && Object.keys(basisSymbolDigests).length > 0 ? { basisSymbolDigests } : {}),
        ...(implOnlyChangedPaths && implOnlyChangedPaths.length > 0 ? { implOnlyChangedPaths } : {}),
        hasBasisBaseline,
        ...(trustState !== undefined ? { trustState } : {}),
        ...(updatedBy !== undefined ? { updatedBy } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(supersedes !== undefined ? { supersedes } : {}),
        bodyBytes,
        verifyState: r.verify_state,
        verifyReason: r.verify_reason,
        verifyReasons,
      });
    }
    return out;
  }


export function listStaleRows(
  host: GraphServiceHost,
    repoKey: string,
    lineRef: string,
  ): Array<{ path: string; kind: string; verifyReason: VerifyReason }> {
    const rows = host.store.db
      .prepare(
        `SELECT path, kind, verify_reason
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND verify_state = 'needs_verification'
         ORDER BY path ASC`,
      )
      .all(repoKey, lineRef) as Array<{ path: string; kind: string; verify_reason: VerifyReason }>;
    return rows.map(r => ({ path: r.path, kind: r.kind, verifyReason: r.verify_reason }));
  }

  /**
   * Compact dynamic summary of stale `.workbench/` files for `systemPrompt.context()`. Returns null when clean.
   */
