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
  decodeNoteAnchor,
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
  withinKnowledgeDirectory,
  withinLocalKnowledgeDirectory,
  type AdoptedArchitectureV1,
  type ArchitectureFileV1,
  type KnowledgeConflictV1,
  type ModuleFileV1,
  type ModuleInterfaceV1,
  type NoteAnchorV1,
  type NoteBasisPolicy,
  type NoteFileV1,
  type NoteFlowStepV1,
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
  type KnowledgeScanResult, type LoadedArchitectureCatalog, type ObservedFileGraphSnapshot, type PendingVerifyReason, type ReconcileReport,
  type ReconcileTrigger, type RecordNoteInput, type RecordNoteResult, type ScannedKnowledgeFile, type SemanticFlowRecord,
  type SemanticFlowStepRecord, type SemanticLinkCheckResult, type SemanticLinkEndpointInfo, type SemanticLinkRecord,
  type SemanticVerificationState, type VerifyNoteResult, type VerifyReason, type VerifyState,
} from './service-types.js';
import type { GitKnowledgeProbeResult } from './git-probe.js';

const execFileAsync = promisify(execFile);
const {
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, normalizeForFtsTrigram, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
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
    const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false });
    if (knowledgeBaseRoot === null) return { status: 'not_found' };
    const rows = host.store.db
      .prepare(
        `SELECT doc_id, path, kind, blob_sha, verify_state, verify_reason, meta_json, entity_id, codec_rev, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id = ?
         ORDER BY path ASC`,
      )
      .all(repoKey, lineRef, noteId) as ExistingKnowledgeRow[];

    const diskPaths: string[] = [];
    const notesRoot = join(knowledgeBaseRoot, NOTES_DIRECTORY);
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
          normalizeForFtsTrigram(formatAnchorString(decodedNote.anchor)),
          normalizeForFtsTrigram(decodedNote.topic),
          normalizeForFtsTrigram(decodedNote.conclusion),
          normalizeForFtsTrigram(decodedNote.body),
        );
    }
    return docId;
  }


export async function scanKnowledgeFiles(
  host: GraphServiceHost,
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

    const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false });
    if (knowledgeBaseRoot === null) {
      coverage.root = true;
      coverage.modules = true;
      coverage.notes = true;
      return { files, readErrors, issues, coverage };
    }
    const knowledgeDir = join(knowledgeBaseRoot, KNOWLEDGE_DIRECTORY);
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

    const boundary = await PathBoundary.create(knowledgeBaseRoot, {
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

    const modulesDir = join(knowledgeBaseRoot, MODULES_DIRECTORY);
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
      const notesDir = join(knowledgeBaseRoot, NOTES_DIRECTORY);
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


const INDEXED_NOTE_SELECT_COLS = `
  kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json, kf.entity_id,
  COALESCE(f.anchor, '') AS fts_anchor,
  COALESCE(f.topic, '') AS fts_topic,
  COALESCE(f.conclusion, '') AS fts_conclusion
`;

type IndexedNoteDbRow = {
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
};

function mapKnowledgeRowToIndexedNoteSummary(r: IndexedNoteDbRow): IndexedNoteSummary | null {
  const meta = parseMetaJson(r.meta_json);
  if (hasDecodeError(meta)) return null;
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
  const verifiedBy = typeof meta['verifiedBy'] === 'string' ? meta['verifiedBy'] : undefined;
  const verifiedContentMatch =
    typeof meta['verifiedBlobSha'] === 'string' && meta['verifiedBlobSha'] === r.blob_sha;
  const updatedAt = typeof meta['updatedAt'] === 'string' ? meta['updatedAt'] : undefined;
  const supersedes = typeof meta['supersedes'] === 'string' ? meta['supersedes'] : undefined;
  const rawDocOrder = meta['docOrder'];
  const docOrder =
    typeof rawDocOrder === 'number' && Number.isSafeInteger(rawDocOrder) && rawDocOrder >= 0
      ? rawDocOrder
      : undefined;
  const rawBasisPolicy = meta['basisPolicy'];
  const basisPolicy: NoteBasisPolicy | undefined =
    rawBasisPolicy === 'content' || rawBasisPolicy === 'export-contract'
      ? rawBasisPolicy
      : undefined;
  let steps: NoteFlowStepV1[] | undefined;
  if (Array.isArray(meta['steps']) && meta['steps'].length > 0) {
    const decodedSteps: NoteFlowStepV1[] = [];
    let validSteps = true;
    for (const rawStep of meta['steps']) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
        validSteps = false;
        break;
      }
      const rec = rawStep as Record<string, unknown>;
      const via = decodeNoteAnchor(rec['via']);
      if (!via || via.kind !== 'edge') {
        validSteps = false;
        break;
      }
      const label = typeof rec['label'] === 'string' && rec['label'].trim().length > 0 ? rec['label'] : undefined;
      decodedSteps.push({ via, ...(label !== undefined ? { label } : {}) });
    }
    if (validSteps && decodedSteps.length > 0) {
      steps = decodedSteps;
    }
  }
  const bodyBytes =
    typeof meta['bodyBytes'] === 'number' && Number.isFinite(meta['bodyBytes'])
      ? meta['bodyBytes']
      : 0;
  const verifyReasons = [...extractVerifyReasons(meta, r.verify_state, r.verify_reason)];

  return {
    docId: Number(r.doc_id),
    path: r.path,
    blobSha: r.blob_sha,
    verifiedContentMatch,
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
    ...(verifiedBy !== undefined ? { verifiedBy } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(docOrder !== undefined ? { docOrder } : {}),
    ...(basisPolicy !== undefined ? { basisPolicy } : {}),
    ...(steps !== undefined ? { steps } : {}),
    bodyBytes,
    verifyState: r.verify_state,
    verifyReason: r.verify_reason,
    verifyReasons,
  };
}

export function listIndexedNotes(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
): IndexedNoteSummary[] {
  // 仅从元信息与 FTS 摘要字段投影轻量结构，禁止全表加载 f.body 正文。
  const rows = host.store.db
    .prepare(
      `SELECT ${INDEXED_NOTE_SELECT_COLS}
       FROM workbench_knowledge_files kf
       LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
       WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef) as IndexedNoteDbRow[];

  const out: IndexedNoteSummary[] = [];
  for (const r of rows) {
    const mapped = mapKnowledgeRowToIndexedNoteSummary(r);
    if (mapped) out.push(mapped);
  }
  return out;
}

/** SQL 下推查询引用指定文件（`basisFiles` / `anchor` / `extraAnchors`）的笔记，使用 json_each 兼容重复 JSON 键并避免全表物化。 */
export function listNotesLinkedToFile(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  filePath: string,
): IndexedNoteSummary[] {
  const fileAnchor = `file:${filePath}`;
  const rows = host.store.db
    .prepare(
      `WITH params AS (
         SELECT ? AS rk, ? AS lr, ? AS file_anchor, ? AS file_path
       )
       SELECT ${INDEXED_NOTE_SELECT_COLS}
       FROM workbench_knowledge_files kf
       CROSS JOIN params p
       LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
       WHERE kf.repo_key = p.rk
         AND kf.line_ref = p.lr
         AND kf.kind = 'note'
         AND (
           (f.anchor IS NOT NULL AND f.anchor != '' AND f.anchor = p.file_anchor)
           OR (
             json_valid(kf.meta_json) = 1
             AND json_type(kf.meta_json) = 'object'
             AND (
               (
                 (f.anchor IS NULL OR f.anchor = '')
                 AND EXISTS (
                   SELECT 1 FROM json_each(kf.meta_json) top
                   WHERE top.key = 'anchor' AND top.type = 'text' AND top.value = p.file_anchor
                 )
               )
               OR EXISTS (
                 SELECT 1 FROM json_each(kf.meta_json) top
                 WHERE top.key = 'extraAnchors' AND top.type = 'array'
                   AND EXISTS (
                     SELECT 1 FROM json_each(top.value) je
                     WHERE je.type = 'text' AND je.value = p.file_anchor
                   )
               )
               OR EXISTS (
                 SELECT 1 FROM json_each(kf.meta_json) top
                 WHERE top.key = 'basisFiles' AND top.type = 'array'
                   AND EXISTS (
                     SELECT 1 FROM json_each(top.value) je
                     WHERE je.type = 'text' AND je.value = p.file_path
                   )
               )
             )
           )
         )
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef, fileAnchor, filePath) as IndexedNoteDbRow[];

  const out: IndexedNoteSummary[] = [];
  for (const r of rows) {
    const mapped = mapKnowledgeRowToIndexedNoteSummary(r);
    if (!mapped) continue;
    if (
      mapped.basisFiles.includes(filePath)
      || mapped.anchorStr === fileAnchor
      || mapped.extraAnchors.includes(fileAnchor)
    ) {
      out.push(mapped);
    }
  }
  return out;
}

/** SQL 下推查询锚定或交叉引用指定模块（`module:<id>` / `interface:<id>/*`）的笔记；使用 json_each + substr 防重复键与 LIKE 通配误匹配。 */
export function listNotesLinkedToModule(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  moduleId: string,
): IndexedNoteSummary[] {
  const modAnchor = `module:${moduleId}`;
  const ifacePrefix = `interface:${moduleId}/`;
  const rows = host.store.db
    .prepare(
      `WITH params AS (
         SELECT ? AS rk, ? AS lr, ? AS mod_anchor, ? AS iface_prefix, length(?) AS iface_len
       )
       SELECT ${INDEXED_NOTE_SELECT_COLS}
       FROM workbench_knowledge_files kf
       CROSS JOIN params p
       LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
       WHERE kf.repo_key = p.rk
         AND kf.line_ref = p.lr
         AND kf.kind = 'note'
         AND (
           (
             f.anchor IS NOT NULL
             AND f.anchor != ''
             AND (
               f.anchor = p.mod_anchor
               OR (length(f.anchor) >= p.iface_len AND substr(f.anchor, 1, p.iface_len) = p.iface_prefix)
             )
           )
           OR (
             json_valid(kf.meta_json) = 1
             AND json_type(kf.meta_json) = 'object'
             AND (
               (
                 (f.anchor IS NULL OR f.anchor = '')
                 AND EXISTS (
                   SELECT 1 FROM json_each(kf.meta_json) top
                   WHERE top.key = 'anchor'
                     AND top.type = 'text'
                     AND (
                       top.value = p.mod_anchor
                       OR (length(top.value) >= p.iface_len AND substr(top.value, 1, p.iface_len) = p.iface_prefix)
                     )
                 )
               )
               OR EXISTS (
                 SELECT 1 FROM json_each(kf.meta_json) top
                 WHERE top.key = 'extraAnchors'
                   AND top.type = 'array'
                   AND EXISTS (
                     SELECT 1 FROM json_each(top.value) je
                     WHERE je.type = 'text'
                       AND (
                         je.value = p.mod_anchor
                         OR (length(je.value) >= p.iface_len AND substr(je.value, 1, p.iface_len) = p.iface_prefix)
                       )
                   )
               )
             )
           )
         )
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef, modAnchor, ifacePrefix, ifacePrefix) as IndexedNoteDbRow[];

  const out: IndexedNoteSummary[] = [];
  for (const r of rows) {
    const mapped = mapKnowledgeRowToIndexedNoteSummary(r);
    if (!mapped) continue;
    if (
      anchorMatchesModuleId(mapped.anchorStr, moduleId)
      || mapped.extraAnchors.some(extra => anchorMatchesModuleId(extra, moduleId))
    ) {
      out.push(mapped);
    }
  }
  return out;
}

/**
 * 基于 `meta_json.anchors[]` 精确反查命中任一指定规范锚点字符串（节点或边）的去重笔记列表；
 * 对尚未写入 `anchors[]` 的历史行自动降级回退到 `anchor` / `extraAnchors`。
 */
export function listNotesByAnchors(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  anchorStrs: readonly string[],
): IndexedNoteSummary[] {
  const uniqueAnchors = [...new Set(anchorStrs.filter(a => typeof a === 'string' && a.length > 0))].sort(compareAscii);
  if (uniqueAnchors.length === 0) return [];

  // 统一打包为单个 JSON 数组参数并由 json_each(?) 展开，避免海量锚点触及 SQLite 绑定变量个数上限。
  const anchorsJson = JSON.stringify(uniqueAnchors);
  const rows = host.store.db
    .prepare(
      `SELECT ${INDEXED_NOTE_SELECT_COLS}
       FROM workbench_knowledge_files kf
       LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
       WHERE kf.repo_key = ?
         AND kf.line_ref = ?
         AND kf.kind = 'note'
         AND json_valid(kf.meta_json) = 1
         AND json_type(kf.meta_json) = 'object'
         AND (
           (
             json_type(kf.meta_json, '$.anchors') = 'array'
             AND EXISTS (
               SELECT 1 FROM json_each(kf.meta_json, '$.anchors') a
               WHERE a.type = 'text' AND a.value IN (SELECT value FROM json_each(?))
             )
           )
           OR (
             json_type(kf.meta_json, '$.anchors') IS NULL
             AND (
               (f.anchor IS NOT NULL AND f.anchor != '' AND f.anchor IN (SELECT value FROM json_each(?)))
               OR EXISTS (
                 SELECT 1 FROM json_each(kf.meta_json, '$.anchor') top_a
                 WHERE top_a.type = 'text' AND top_a.value IN (SELECT value FROM json_each(?))
               )
               OR EXISTS (
                 SELECT 1 FROM json_each(kf.meta_json, '$.extraAnchors') je
                 WHERE je.type = 'text' AND je.value IN (SELECT value FROM json_each(?))
               )
             )
           )
         )
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef, anchorsJson, anchorsJson, anchorsJson, anchorsJson) as IndexedNoteDbRow[];

  const wanted = new Set(uniqueAnchors);
  const seenNoteIds = new Set<string>();
  const out: IndexedNoteSummary[] = [];
  for (const r of rows) {
    const mapped = mapKnowledgeRowToIndexedNoteSummary(r);
    if (!mapped || seenNoteIds.has(mapped.noteId)) continue;
    if (wanted.has(mapped.anchorStr) || mapped.extraAnchors.some(e => wanted.has(e))) {
      seenNoteIds.add(mapped.noteId);
      out.push(mapped);
    }
  }
  return out;
}

/** 查询所有以 `edge:*` 为主锚点或附加锚点的笔记，供模块 Doc/Tree/Trace 视图做轻量边拓扑关联。 */
export function listEdgeAnchoredNotes(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
): IndexedNoteSummary[] {
  const rows = host.store.db
    .prepare(
      `SELECT ${INDEXED_NOTE_SELECT_COLS}
       FROM workbench_knowledge_files kf
       LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
       WHERE kf.repo_key = ?
         AND kf.line_ref = ?
         AND kf.kind = 'note'
         AND json_valid(kf.meta_json) = 1
         AND json_type(kf.meta_json) = 'object'
         AND (
           (
             json_type(kf.meta_json, '$.anchors') = 'array'
             AND EXISTS (
               SELECT 1 FROM json_each(kf.meta_json, '$.anchors') a
               WHERE a.type = 'text' AND substr(a.value, 1, 5) = 'edge:'
             )
           )
           OR (f.anchor IS NOT NULL AND substr(f.anchor, 1, 5) = 'edge:')
         )
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef) as IndexedNoteDbRow[];

  const out: IndexedNoteSummary[] = [];
  for (const r of rows) {
    const mapped = mapKnowledgeRowToIndexedNoteSummary(r);
    if (mapped) out.push(mapped);
  }
  return out;
}

const MAX_DIRTY_DIGEST_PATHS = 128;
const MAX_DIRTY_DIGEST_BYTES = 4 * 1024 * 1024;

/** 轻量 supersedes 关系投影，供 `graph_find` 与 `note:` 详情按全量替代链解析折叠而无需反序列化正文/hashes。 */
export interface NoteSupersedesProjection {
  noteId: string;
  anchorStr: string;
  extraAnchors: string[];
  topic: string;
  supersedes?: string;
  trustState?: NoteTrustState;
  verifiedBy?: string;
  verifiedContentMatch: boolean;
  verifyState: VerifyState;
  verifyReason: VerifyReason;
  verifyReasons: PendingVerifyReason[];
}

/** 采集 `file_graph` 捕获前/后的工作区窗口锚点、脏摘要与源码清单/stat 摘要，用于检测 TOCTOU（含临时文件与 A->B->A 往返篡改）。 */
export interface WorkspaceSnapshotWindow {
  readonly valid: boolean;
  readonly workspaceAnchor: WorkspaceAnchor;
  readonly dirtyDigest: string;
  readonly capturedAtMs: number;
  readonly captureSeq?: number;
  readonly sourceStatDigest?: string;
  readonly knownSourcePaths?: ReadonlySet<string>;
}

/** 查询当前工作线全部笔记的轻量 supersedes 元数据投影，避免读取大体积 `basisHashes`/`steps`。 */
export function listSupersedesProjection(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
): NoteSupersedesProjection[] {
  const rows = host.store.db
    .prepare(
      `SELECT
         kf.blob_sha,
         json_extract(kf.meta_json, '$.noteId') AS note_id,
         json_extract(kf.meta_json, '$.anchor') AS anchor_str,
         json_extract(kf.meta_json, '$.extraAnchors') AS extra_anchors_json,
         json_extract(kf.meta_json, '$.topic') AS topic,
         json_extract(kf.meta_json, '$.supersedes') AS supersedes,
         json_extract(kf.meta_json, '$.trustState') AS trust_state,
         json_extract(kf.meta_json, '$.verifiedBy') AS verified_by,
         json_extract(kf.meta_json, '$.verifiedBlobSha') AS verified_blob_sha,
         kf.verify_state,
         kf.verify_reason,
         json_extract(kf.meta_json, '$.verifyReasons') AS verify_reasons_json
       FROM workbench_knowledge_files kf
       WHERE kf.repo_key = ?
         AND kf.line_ref = ?
         AND kf.kind = 'note'
         AND json_valid(kf.meta_json) = 1
         AND json_type(kf.meta_json) = 'object'
       ORDER BY kf.path ASC`,
    )
    .all(repoKey, lineRef) as Array<{
      blob_sha: string;
      note_id: string | null;
      anchor_str: string | null;
      extra_anchors_json: string | null;
      topic: string | null;
      supersedes: string | null;
      trust_state: string | null;
      verified_by: string | null;
      verified_blob_sha: string | null;
      verify_state: string | null;
      verify_reason: string | null;
      verify_reasons_json: string | null;
    }>;

  const out: NoteSupersedesProjection[] = [];
  for (const r of rows) {
    if (typeof r.note_id !== 'string' || !isSafeNoteIdSegment(r.note_id)) continue;
    const verifyState: VerifyState = r.verify_state === 'needs_verification' ? 'needs_verification' : null;
    const verifyReason: VerifyReason =
      typeof r.verify_reason === 'string' && (VERIFY_REASON_PRIORITY as readonly string[]).includes(r.verify_reason)
        ? (r.verify_reason as PendingVerifyReason)
        : null;
    let rawVerifyReasons: unknown;
    if (typeof r.verify_reasons_json === 'string') {
      try {
        rawVerifyReasons = JSON.parse(r.verify_reasons_json);
      } catch {
        rawVerifyReasons = undefined;
      }
    }
    const extraAnchors: string[] = [];
    if (typeof r.extra_anchors_json === 'string') {
      try {
        const parsed = JSON.parse(r.extra_anchors_json);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string') extraAnchors.push(item);
          }
        }
      } catch {
        // 忽略非法 extraAnchors。
      }
    }
    const verifyReasons = [
      ...extractVerifyReasons(
        rawVerifyReasons !== undefined ? { verifyReasons: rawVerifyReasons } : {},
        verifyState,
        verifyReason,
      ),
    ];
    out.push({
      noteId: r.note_id,
      anchorStr: typeof r.anchor_str === 'string' ? r.anchor_str : '',
      extraAnchors,
      topic: typeof r.topic === 'string' ? r.topic : '',
      ...(typeof r.supersedes === 'string' && r.supersedes.length > 0 ? { supersedes: r.supersedes } : {}),
      ...(r.trust_state === 'observed' || r.trust_state === 'verified' ? { trustState: r.trust_state } : {}),
      ...(typeof r.verified_by === 'string' ? { verifiedBy: r.verified_by } : {}),
      verifiedContentMatch: typeof r.verified_blob_sha === 'string' && r.verified_blob_sha === r.blob_sha,
      verifyState,
      verifyReason,
      verifyReasons,
    });
  }
  return out;
}

/** 按 `supersedes = targetNoteId` 定向查询直接后继笔记列表（用于 `note:` 详情反链而无需全表扫描）。 */
export function listSupersedesSuccessorsByTarget(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  targetNoteId: string,
): Array<{ noteId: string; path: string }> {
  const rows = host.store.db
    .prepare(
      `SELECT
         json_extract(meta_json, '$.noteId') AS note_id,
         path
       FROM workbench_knowledge_files
       WHERE repo_key = ?
         AND line_ref = ?
         AND kind = 'note'
         AND json_valid(meta_json) = 1
         AND json_type(meta_json) = 'object'
         AND json_extract(meta_json, '$.supersedes') = ?
       ORDER BY path ASC`,
    )
    .all(repoKey, lineRef, targetNoteId) as Array<{ note_id: string | null; path: string }>;

  const out: Array<{ noteId: string; path: string }> = [];
  for (const r of rows) {
    if (typeof r.note_id === 'string' && isSafeNoteIdSegment(r.note_id)) {
      out.push({ noteId: r.note_id, path: r.path });
    }
  }
  return out;
}

/** 查询所有以 `file:<path>` 为主锚点的笔记文件路径列表（用于模块下级文件笔记计数）。 */
/** 查询当前工作线全部 `file:` 锚点笔记的 `(noteId, filePath)`，供模块化简时排除已折叠旧版。 */
export function listFileAnchoredNotes(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
): Array<{ noteId: string; filePath: string }> {
  const rows = host.store.db
    .prepare(
      `SELECT
         json_extract(meta_json, '$.noteId') AS note_id,
         substr(json_extract(meta_json, '$.anchor'), 6) AS file_path
       FROM workbench_knowledge_files
       WHERE repo_key = ?
         AND line_ref = ?
         AND kind = 'note'
         AND json_valid(meta_json) = 1
         AND json_type(meta_json) = 'object'
         AND json_type(meta_json, '$.noteId') = 'text'
         AND json_type(meta_json, '$.anchor') = 'text'
         AND substr(json_extract(meta_json, '$.anchor'), 1, 5) = 'file:'
       ORDER BY path ASC`,
    )
    .all(repoKey, lineRef) as Array<{ note_id: string | null; file_path: string | null }>;

  const out: Array<{ noteId: string; filePath: string }> = [];
  for (const r of rows) {
    if (typeof r.note_id === 'string' && r.note_id.length > 0 && typeof r.file_path === 'string' && r.file_path.length > 0) {
      out.push({ noteId: r.note_id, filePath: r.file_path });
    }
  }
  return out;
}

export function listFileAnchoredPaths(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
): string[] {
  return listFileAnchoredNotes(host, repoKey, lineRef).map(item => item.filePath);
}

/** 计算 `ProjectFileGraphV1` 中被完整解析且无 unresolved 导入的源码路径集合。 */
export function computeCompleteSourcePaths(graph: ProjectFileGraphV1): string[] {
  const supportedLangs = new Set(
    graph.languages.filter(l => l.edges === 'supported').map(l => l.language),
  );
  const unresolvedFrom = new Set(graph.unresolved.map(u => u.from));
  for (const rawEdge of graph.edges) {
    if ((rawEdge as { resolved?: boolean }).resolved === false) {
      unresolvedFrom.add(rawEdge.from);
    }
  }
  const out: string[] = [];
  for (const node of graph.nodes) {
    if (node.indexed === true && supportedLangs.has(node.language) && !unresolvedFrom.has(node.path)) {
      out.push(node.path);
    }
  }
  return [...new Set(out)].sort(compareAscii);
}

function filterCodeDirtyPaths(dirtyPaths: readonly string[]): string[] {
  return [...new Set(dirtyPaths)]
    .map(p => p.replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(p => p.length > 0 && !withinKnowledgeDirectory(p))
    .sort(compareAscii);
}

async function computeWorkspaceDirtyDigest(
  realRoot: string,
  probe: GitKnowledgeProbeResult,
  signal?: AbortSignal,
): Promise<string> {
  if (probe.kind !== 'git' || probe.truncated) return 'unknown';
  const sortedPaths = filterCodeDirtyPaths(probe.dirtyPaths);
  if (sortedPaths.length === 0) return 'clean';
  if (sortedPaths.length > MAX_DIRTY_DIGEST_PATHS) return 'unknown';
  let boundary: PathBoundary | null = null;
  try {
    boundary = await PathBoundary.create(realRoot, {
      deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
      maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
    });
  } catch {
    return 'unknown';
  }
  const hasher = createHash('sha256');
  let totalHashedBytes = 0;
  for (const relPath of sortedPaths) {
    signal?.throwIfAborted();
    hasher.update(relPath, 'utf8');
    hasher.update('\0');
    try {
      const remainingBudget = MAX_DIRTY_DIGEST_BYTES - totalHashedBytes;
      if (remainingBudget <= 0) {
        return 'unknown';
      }
      const buf = await boundary.readRaw(relPath, Math.min(MAX_KNOWLEDGE_FILE_BYTES, remainingBudget));
      if (buf.byteLength > remainingBudget) {
        return 'unknown';
      }
      totalHashedBytes += buf.byteLength;
      if (totalHashedBytes > MAX_DIRTY_DIGEST_BYTES) {
        return 'unknown';
      }
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      hasher.update(gitBlobId(bytes, 'sha1'), 'utf8');
    } catch (error) {
      const errKind = classifyFsReadError(error);
      // 仅真正的已删除/缺失文件可确定性哈希为 missing；超限、拒绝访问或 IO 异常一律快速降级为 unknown。
      if (errKind !== 'missing') {
        return 'unknown';
      }
      hasher.update(`missing:${relPath}`, 'utf8');
    }
    hasher.update('\n');
  }
  return hasher.digest('hex').slice(0, 24);
}

export function acquireFileGraphCaptureTicket(host: GraphServiceHost, repoKey: string, nowIso: string): number {
  const seqId = `fg_seq_${repoKey}`;
  return host.store.atomic(() => {
    const seqRow = host.store.db
      .prepare(
        `SELECT summary_json
         FROM workbench_arch_snapshots
         WHERE id = ? AND repo_key = ? AND kind = 'file_graph_seq'`,
      )
      .get(seqId, repoKey) as { summary_json: string } | undefined;
    let current = 0;
    if (seqRow) {
      const parsed = Number(seqRow.summary_json);
      if (Number.isSafeInteger(parsed) && parsed > current) current = parsed;
    }
    const fgRow = host.store.db
      .prepare(
        `SELECT summary_json
         FROM workbench_arch_snapshots
         WHERE id = ? AND repo_key = ? AND kind = 'file_graph'`,
      )
      .get(`fg_${repoKey}`, repoKey) as { summary_json: string } | undefined;
    if (fgRow) {
      try {
        const fgSummary = JSON.parse(fgRow.summary_json) as Record<string, unknown> | null;
        const prevSeq = fgSummary && typeof fgSummary['captureSeq'] === 'number' ? fgSummary['captureSeq'] : 0;
        if (Number.isSafeInteger(prevSeq) && prevSeq > current) current = prevSeq;
      } catch {
        // 忽略损坏快照 summary。
      }
    }
    const nextSeq = current + 1;
    host.store.db
      .prepare(
        `INSERT OR REPLACE INTO workbench_arch_snapshots
          (id, repo_key, commit_oid, kind, summary_json, payload_json, created_at)
         VALUES (?, ?, 'seq', 'file_graph_seq', ?, '{}', ?)`,
      )
      .run(seqId, repoKey, String(nextSeq), nowIso);
    return nextSeq;
  });
}

const MAX_SOURCE_STAT_PATHS = 2048;

function isExcludedSourceManifestPath(rel: string): boolean {
  return (
    withinKnowledgeDirectory(rel)
    || rel === '.git'
    || rel.startsWith('.git/')
    || rel === 'node_modules'
    || rel.startsWith('node_modules/')
    || rel.includes('/node_modules/')
  );
}

/** 计算 Git 工作区（已跟踪 + 未忽略未跟踪）源码集合的 stat 摘要与已知路径集合，用于捕获窗口检测 `A -> B -> A` 与临时增删文件。 */
export async function computeWorkspaceSourceManifest(
  realRoot: string,
  signal?: AbortSignal,
): Promise<{ valid: boolean; sourceStatDigest: string; knownSourcePaths: ReadonlySet<string> }> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: realRoot, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer', signal },
    );
    const rels = [...new Set(
      stdout
        .toString('utf8')
        .split('\0')
        .map(p => p.replace(/\\/g, '/').replace(/\/+$/, ''))
        .filter(p => p.length > 0 && !isExcludedSourceManifestPath(p)),
    )].sort(compareAscii);
    if (rels.length > MAX_SOURCE_STAT_PATHS) {
      return { valid: false, sourceStatDigest: 'unknown', knownSourcePaths: new Set() };
    }
    const hasher = createHash('sha256');
    const knownPaths: string[] = [];
    for (const rel of rels) {
      signal?.throwIfAborted();
      hasher.update(rel, 'utf8');
      hasher.update('\0');
      try {
        const st = await lstat(join(realRoot, rel), { bigint: true });
        if (st.isSymbolicLink()) {
          hasher.update('symlink');
        } else if (st.isFile()) {
          hasher.update(`${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`);
          knownPaths.push(rel);
        } else {
          hasher.update('nonfile');
        }
      } catch (err) {
        if (classifyFsReadError(err) !== 'missing') {
          return { valid: false, sourceStatDigest: 'unknown', knownSourcePaths: new Set() };
        }
        hasher.update('missing');
      }
      hasher.update('\n');
    }
    return {
      valid: true,
      sourceStatDigest: hasher.digest('hex').slice(0, 24),
      knownSourcePaths: new Set(knownPaths),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return { valid: false, sourceStatDigest: 'unknown', knownSourcePaths: new Set() };
  }
}

function computeFileGraphPayloadDigest(
  complete: boolean,
  nodes: readonly string[],
  edges: ReadonlyArray<{ from: string; to: string; typeOnly: boolean }>,
  completeFromPaths: readonly string[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        complete,
        [...nodes],
        edges.map(e => [e.from, e.to, e.typeOnly]),
        [...completeFromPaths],
      ]),
      'utf8',
    )
    .digest('hex');
}

/** 采集一次可校验的工作区 Git + 脏源码摘要窗口；可按需在合法窗口上分配单调递增 `captureSeq` 凭据。 */
export async function captureWorkspaceSnapshotWindow(
  host: GraphServiceHost,
  realRoot: string,
  optsOrSignal?:
    | AbortSignal
    | {
        repoKey?: string;
        allocateTicket?: boolean;
        signal?: AbortSignal;
      },
): Promise<WorkspaceSnapshotWindow> {
  const isSignal =
    optsOrSignal !== undefined
    && typeof (optsOrSignal as AbortSignal).aborted === 'boolean';
  const signal = isSignal
    ? (optsOrSignal as AbortSignal)
    : (optsOrSignal as { signal?: AbortSignal } | undefined)?.signal;
  const repoKey = isSignal
    ? undefined
    : (optsOrSignal as { repoKey?: string } | undefined)?.repoKey;
  const allocateTicket =
    !isSignal && Boolean((optsOrSignal as { allocateTicket?: boolean } | undefined)?.allocateTicket);

  const capturedAtMs = Date.now();
  const now = new Date(capturedAtMs).toISOString();
  const probe = await host.probeFn(realRoot, signal);
  if (probe.kind !== 'git' || probe.truncated || !probe.oid || probe.oid === 'unknown') {
    return {
      valid: false,
      workspaceAnchor: unknownAnchor('workspace', now),
      dirtyDigest: 'unknown',
      capturedAtMs,
    };
  }
  const codeDirtyPaths = filterCodeDirtyPaths(probe.dirtyPaths);
  const dirtyDigest = await computeWorkspaceDirtyDigest(realRoot, probe, signal);
  if (dirtyDigest === 'unknown') {
    return {
      valid: false,
      workspaceAnchor: unknownAnchor('workspace', now),
      dirtyDigest: 'unknown',
      capturedAtMs,
    };
  }
  const manifest = await computeWorkspaceSourceManifest(realRoot, signal);
  if (!manifest.valid) {
    return {
      valid: false,
      workspaceAnchor: unknownAnchor('workspace', now),
      dirtyDigest: 'unknown',
      capturedAtMs,
      sourceStatDigest: 'unknown',
    };
  }
  const captureSeq =
    allocateTicket && repoKey
      ? acquireFileGraphCaptureTicket(host, repoKey, now)
      : undefined;
  return {
    valid: true,
    workspaceAnchor: {
      kind: 'git',
      scope: 'workspace',
      branch: probe.head,
      headOid: probe.oid,
      worktreeDirty: codeDirtyPaths.length > 0,
      capturedAt: now,
    },
    dirtyDigest,
    capturedAtMs,
    sourceStatDigest: manifest.sourceStatDigest,
    knownSourcePaths: manifest.knownSourcePaths,
    ...(captureSeq !== undefined ? { captureSeq } : {}),
  };
}

/** 将严格全量 `captureFileGraph` 就绪结果折叠聚合后写入 `workbench_arch_snapshots`（`kind = 'file_graph'`），供 Tree/Trace 零扫描复用。 */
export async function persistObservedFileGraphSnapshot(
  host: GraphServiceHost,
  realRoot: string,
  repoKey: string,
  graph: ProjectFileGraphV1,
  opts: {
    beforeWindow: WorkspaceSnapshotWindow;
    afterWindow: WorkspaceSnapshotWindow;
    captureMode: 'fresh';
    signal?: AbortSignal;
  },
): Promise<ObservedFileGraphSnapshot> {
  const { beforeWindow, afterWindow, captureMode } = opts;
  const beforeKnown = beforeWindow.knownSourcePaths;
  const afterKnown = afterWindow.knownSourcePaths;
  const allNodesKnown =
    beforeKnown instanceof Set
    && afterKnown instanceof Set
    && graph.nodes.every(n => beforeKnown.has(n.path) && afterKnown.has(n.path));
  if (
    captureMode !== 'fresh'
    || !beforeWindow.valid
    || !afterWindow.valid
    || typeof beforeWindow.captureSeq !== 'number'
    || !Number.isSafeInteger(beforeWindow.captureSeq)
    || beforeWindow.captureSeq < 1
    || typeof beforeWindow.sourceStatDigest !== 'string'
    || typeof afterWindow.sourceStatDigest !== 'string'
    || beforeWindow.sourceStatDigest.length === 0
    || beforeWindow.sourceStatDigest === 'unknown'
    || afterWindow.sourceStatDigest === 'unknown'
    || beforeWindow.sourceStatDigest !== afterWindow.sourceStatDigest
    || !allNodesKnown
    || beforeWindow.dirtyDigest !== afterWindow.dirtyDigest
    || beforeWindow.workspaceAnchor.headOid !== afterWindow.workspaceAnchor.headOid
    || beforeWindow.workspaceAnchor.branch !== afterWindow.workspaceAnchor.branch
    || beforeWindow.workspaceAnchor.worktreeDirty !== afterWindow.workspaceAnchor.worktreeDirty
  ) {
    // 捕获窗口期间工作区发生变化、存在临时文件增删、缺少启动凭据或任一端不可验证：拒绝写入脏快照。
    return { status: 'stale' };
  }

  const workspaceAnchor = afterWindow.workspaceAnchor;
  const dirtyDigest = afterWindow.dirtyDigest;
  const captureStartedAtMs = beforeWindow.capturedAtMs;
  const captureSeq = beforeWindow.captureSeq;
  const now = workspaceAnchor.capturedAt;

  const edgeMap = new Map<string, { from: string; to: string; typeOnly: boolean }>();
  let unresolvedCount = graph.unresolved.length;
  for (const rawEdge of graph.edges) {
    if ((rawEdge as { resolved?: boolean }).resolved === false) {
      unresolvedCount += 1;
      continue;
    }
    const key = `${rawEdge.from}\0${rawEdge.to}`;
    const isTypeOnly = rawEdge.typeOnly === true;
    const prev = edgeMap.get(key);
    if (!prev) {
      edgeMap.set(key, { from: rawEdge.from, to: rawEdge.to, typeOnly: isTypeOnly });
    } else {
      // 同对 (from, to) 的多条导入全部为 typeOnly 时才聚合为 typeOnly: true。
      prev.typeOnly = prev.typeOnly && isTypeOnly;
    }
  }

  const nodes = [...new Set(graph.nodes.map(n => n.path))].sort(compareAscii);
  const nodesDigest = createHash('sha256')
    .update(
      [...graph.nodes]
        .sort((a, b) => compareAscii(a.path, b.path))
        .map(n => `${n.path}\0${n.digest}`)
        .join('\n'),
      'utf8',
    )
    .digest('hex');
  const edges = [...edgeMap.values()].sort((a, b) => compareAscii(a.from, b.from) || compareAscii(a.to, b.to));
  const completeFromPaths = computeCompleteSourcePaths(graph);
  const payloadDigest = computeFileGraphPayloadDigest(graph.complete, nodes, edges, completeFromPaths);
  const snapshotId = `fg_${repoKey}`;
  const commitOid = workspaceAnchor.headOid ?? 'working-tree';

  const summaryJson = JSON.stringify({
    formatVersion: 2,
    complete: graph.complete,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    unresolvedCount,
    languages: graph.languages,
    workspaceAnchor,
    dirtyDigest,
    nodesDigest,
    payloadDigest,
    captureStartedAtMs,
    captureSeq,
  });
  const payloadJson = JSON.stringify({
    complete: graph.complete,
    nodes,
    edges,
    completeFromPaths,
  });

  let rejectedByNewerWriter = false;
  host.store.atomic(() => {
    const existing = host.store.db
      .prepare(
        `SELECT summary_json
         FROM workbench_arch_snapshots
         WHERE id = ? AND repo_key = ? AND kind = 'file_graph'`,
      )
      .get(snapshotId, repoKey) as { summary_json: string } | undefined;
    if (existing) {
      try {
        const prevSummary = JSON.parse(existing.summary_json) as unknown;
        if (prevSummary && typeof prevSummary === 'object' && !Array.isArray(prevSummary)) {
          const prevRec = prevSummary as Record<string, unknown>;
          const prevSeq = typeof prevRec['captureSeq'] === 'number' ? prevRec['captureSeq'] : undefined;
          const prevStartedAt = typeof prevRec['captureStartedAtMs'] === 'number' ? prevRec['captureStartedAtMs'] : undefined;
          if (
            (prevSeq !== undefined && prevSeq > captureSeq)
            || (prevSeq === undefined && prevStartedAt !== undefined && prevStartedAt > captureStartedAtMs)
          ) {
            // 同毫秒并发或慢速旧请求一律让位给持有更大单调序号的新快照。
            rejectedByNewerWriter = true;
            return;
          }
        }
      } catch {
        // 既有 summary_json 损坏时允许合法新快照覆盖。
      }
    }

    host.store.db
      .prepare(
        `INSERT OR REPLACE INTO workbench_arch_snapshots
          (id, repo_key, commit_oid, kind, summary_json, payload_json, created_at)
         VALUES (?, ?, ?, 'file_graph', ?, ?, ?)`,
      )
      .run(snapshotId, repoKey, commitOid, summaryJson, payloadJson, now);
  });

  if (rejectedByNewerWriter) {
    return { status: 'stale' };
  }

  return {
    status: 'ready',
    complete: graph.complete,
    nodes,
    edges,
    completeFromPaths,
    unresolvedCount,
  };
}

/**
 * 仅从 SQLite 读取持久化的 `kind = 'file_graph'` 快照并校验工作区锚点新鲜度：
 * - 不存在快照时立即返回 `{ status: 'cold' }`（0 Git/磁盘/codeAnalysis 调用）；
 * - 先校验 `summary_json` 与 `dirtyDigest`，失配即返回 `{ status: 'stale' }`（免解析大体积 `payload_json`）；
 * - 再严格校验 `payload_json` 结构合法性，任何残缺/坏类型均 fail-closed 返回 `{ status: 'stale' }`。
 */
export async function loadReadyFileGraphSnapshot(
  host: GraphServiceHost,
  realRoot: string,
  repoKey: string,
  signal?: AbortSignal,
): Promise<ObservedFileGraphSnapshot> {
  const row = host.store.db
    .prepare(
      `SELECT summary_json, payload_json
       FROM workbench_arch_snapshots
       WHERE id = ? AND repo_key = ? AND kind = 'file_graph'`,
    )
    .get(`fg_${repoKey}`, repoKey) as { summary_json: string; payload_json: string } | undefined;

  if (!row) {
    return { status: 'cold' };
  }

  let summaryRaw: unknown;
  try {
    summaryRaw = JSON.parse(row.summary_json);
  } catch {
    return { status: 'stale' };
  }
  if (!summaryRaw || typeof summaryRaw !== 'object' || Array.isArray(summaryRaw)) {
    return { status: 'stale' };
  }
  const summary = summaryRaw as Record<string, unknown>;

  const storedAnchor = parseStoredAnchor(summary['workspaceAnchor']);
  const storedDirtyDigest = summary['dirtyDigest'];
  if (
    summary['formatVersion'] !== 2
    || typeof summary['captureSeq'] !== 'number'
    || !Number.isSafeInteger(summary['captureSeq'])
    || summary['captureSeq'] < 1
    || typeof summary['nodesDigest'] !== 'string'
    || summary['nodesDigest'].length !== 64
    || typeof summary['payloadDigest'] !== 'string'
    || summary['payloadDigest'].length !== 64
    || typeof summary['unresolvedCount'] !== 'number'
    || !Number.isSafeInteger(summary['unresolvedCount'])
    || summary['unresolvedCount'] < 0
  ) {
    return { status: 'stale' };
  }
  const probe = await host.probeFn(realRoot, signal);

  const codeDirtyPaths = probe.kind === 'git' ? filterCodeDirtyPaths(probe.dirtyPaths) : [];
  if (
    !storedAnchor
    || storedAnchor.kind !== 'git'
    || probe.kind !== 'git'
    || probe.truncated
    || !storedAnchor.headOid
    || storedAnchor.headOid === 'unknown'
    || !probe.oid
    || probe.oid === 'unknown'
    || storedAnchor.branch !== probe.head
    || storedAnchor.headOid !== probe.oid
    || storedAnchor.worktreeDirty === null
    || storedAnchor.worktreeDirty !== (codeDirtyPaths.length > 0)
    || typeof storedDirtyDigest !== 'string'
    || storedDirtyDigest === 'unknown'
  ) {
    return { status: 'stale' };
  }

  const currentDirtyDigest = await computeWorkspaceDirtyDigest(realRoot, probe, signal);
  if (currentDirtyDigest === 'unknown' || currentDirtyDigest !== storedDirtyDigest) {
    return { status: 'stale' };
  }

  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(row.payload_json);
  } catch {
    return { status: 'stale' };
  }
  if (!payloadRaw || typeof payloadRaw !== 'object' || Array.isArray(payloadRaw)) {
    return { status: 'stale' };
  }
  const payload = payloadRaw as Record<string, unknown>;
  if (
    typeof payload['complete'] !== 'boolean'
    || !Array.isArray(payload['nodes'])
    || !Array.isArray(payload['edges'])
    || !Array.isArray(payload['completeFromPaths'])
  ) {
    return { status: 'stale' };
  }

  const nodes: string[] = [];
  const nodeSet = new Set<string>();
  for (const item of payload['nodes']) {
    if (typeof item !== 'string' || nodeSet.has(item)) return { status: 'stale' };
    nodeSet.add(item);
    nodes.push(item);
  }

  const edges: Array<{ from: string; to: string; typeOnly: boolean }> = [];
  const edgePairSeen = new Set<string>();
  for (const item of payload['edges']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { status: 'stale' };
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec['from'] !== 'string'
      || typeof rec['to'] !== 'string'
      || typeof rec['typeOnly'] !== 'boolean'
      || !nodeSet.has(rec['from'])
      || !nodeSet.has(rec['to'])
    ) {
      return { status: 'stale' };
    }
    const pairKey = `${rec['from']}\0${rec['to']}`;
    if (edgePairSeen.has(pairKey)) {
      return { status: 'stale' };
    }
    edgePairSeen.add(pairKey);
    edges.push({ from: rec['from'], to: rec['to'], typeOnly: rec['typeOnly'] });
  }

  const completeFromPaths: string[] = [];
  for (const p of payload['completeFromPaths']) {
    if (typeof p !== 'string' || !nodeSet.has(p)) return { status: 'stale' };
    completeFromPaths.push(p);
  }

  if (
    typeof summary['complete'] !== 'boolean'
    || summary['complete'] !== payload['complete']
    || summary['nodeCount'] !== nodes.length
    || summary['edgeCount'] !== edges.length
    || computeFileGraphPayloadDigest(payload['complete'], nodes, edges, completeFromPaths) !== summary['payloadDigest']
  ) {
    return { status: 'stale' };
  }

  const unresolvedCount = summary['unresolvedCount'];

  return {
    status: 'ready',
    complete: payload['complete'],
    nodes,
    edges,
    completeFromPaths,
    unresolvedCount,
  };
}

/** 查询当前工作线已注册笔记引用的所有安全 `basisFiles` 路径集合，供调度器与写钩子识别相关源码改写。 */
export function listRegisteredBasisFiles(
  store: WorkbenchSqlStore,
  repoKey: string,
  lineRef: string,
): Set<string> {
  const rows = store.db
    .prepare(
      `SELECT meta_json
       FROM workbench_knowledge_files
       WHERE repo_key = ? AND line_ref = ? AND kind = 'note'`,
    )
    .all(repoKey, lineRef) as Array<{ meta_json: string }>;

  const basis = new Set<string>();
  for (const row of rows) {
    const meta = parseMetaJson(row.meta_json);
    if (hasDecodeError(meta)) continue;
    const raw = meta['basisFiles'];
    if (!Array.isArray(raw)) continue;
    for (const p of raw) {
      if (typeof p === 'string' && isSafeCatalogPath(p)) {
        basis.add(p);
      }
    }
  }
  return basis;
}

/** 判断指定 `(repoKey, lineRef)` 是否已存在任何已索引知识库行，用于冷库写钩子保守降级探针。 */
export function hasIndexedKnowledgeRows(
  store: WorkbenchSqlStore,
  repoKey: string,
  lineRef: string,
): boolean {
  const row = store.db
    .prepare(
      `SELECT 1
       FROM workbench_knowledge_files
       WHERE repo_key = ? AND line_ref = ?
       LIMIT 1`,
    )
    .get(repoKey, lineRef);
  return row !== undefined;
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
