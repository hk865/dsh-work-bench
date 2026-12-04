/** `@dsh-workbench/workbench-graph` 笔记记录、依据核验与归档操作。 */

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
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, computeBasisSymbolDigests, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * Write or revise a structured `.workbench/notes/<bucket>/<noteId>.md` atomically and index it in FTS5.
   * Uses per-note lock, unique path resolution, field-level preservation on existing noteId, and CAS guards.
   */
export async function runRecordNote(
  host: GraphServiceHost,
    workspaceRoot: string,
    input: RecordNoteInput,
    opts: { lineRef?: string } = {},
  ): Promise<RecordNoteResult> {
    const anchor = typeof input.anchor === 'string' ? parseAnchorString(input.anchor) : input.anchor;
    if (!anchor) {
      return {
        status: 'rejected',
        reason: 'invalid anchor; expected module:<id>, interface:<mod>/<iface>, or file:<path>',
      };
    }

    let parsedExtraAnchors: NoteAnchorV1[] | undefined;
    if (input.extraAnchors !== undefined) {
      parsedExtraAnchors = [];
      for (const rawExtra of input.extraAnchors) {
        const parsed = typeof rawExtra === 'string' ? parseAnchorString(rawExtra) : rawExtra;
        if (!parsed) {
          return { status: 'rejected', reason: 'invalid extra anchor' };
        }
        parsedExtraAnchors.push(parsed);
      }
    }

    let explicitBasisFiles: string[] | undefined;
    if (input.basisPaths !== undefined) {
      explicitBasisFiles = [...new Set(input.basisPaths)];
      for (const bp of explicitBasisFiles) {
        if (!isSafeCatalogPath(bp)) {
          return { status: 'rejected', reason: `invalid basis path: ${bp}` };
        }
      }
    }

    if (input.supersedes !== undefined) {
      const supTrimmed = input.supersedes.trim();
      if (supTrimmed.length > 0 && !isSafeNoteIdSegment(supTrimmed)) {
        return { status: 'rejected', reason: `invalid supersedes noteId: ${input.supersedes}` };
      }
    }

    if (input.noteId !== undefined && !isSafeNoteIdSegment(input.noteId)) {
      return { status: 'rejected', reason: `unsafe noteId: ${input.noteId}` };
    }

    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;

    const noteId =
      input.noteId
      ?? `${slugify(input.topic)}-${createHash('sha1').update(`${formatAnchorString(anchor)}\0${input.topic}\0${Date.now()}`).digest('hex').slice(0, 8)}`;

    return host.withNoteLock(realRoot, noteId, async () => {
      const loc = await host.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, noteId);
      if (loc.status === 'duplicate') {
        return {
          status: 'rejected',
          noteId,
          reason: `duplicate note paths detected for noteId "${noteId}": ${loc.paths.join(', ')}`,
        };
      }

      if (loc.status === 'found' && input.expectedWriteRev !== undefined) {
        if (!loc.row || Number(loc.row.write_rev) !== input.expectedWriteRev) {
          return {
            status: 'conflict',
            noteId,
            path: loc.path,
            reason: `write_rev conflict for note "${noteId}" (expected ${input.expectedWriteRev}, actual ${loc.row?.write_rev ?? 'unindexed'})`,
          };
        }
      }

      if (loc.status === 'found' && input.bucket !== undefined && slugify(input.bucket) !== loc.bucket) {
        return {
          status: 'rejected',
          noteId,
          path: loc.path,
          reason: `cannot move existing note "${noteId}" from bucket "${loc.bucket}" to "${slugify(input.bucket)}"`,
        };
      }

      let existingNote: NoteFileV1 | null = null;
      if (loc.status === 'found' && loc.diskExists) {
        const boundary = await PathBoundary.create(realRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        try {
          const buf = await boundary.readRaw(loc.path, MAX_KNOWLEDGE_FILE_BYTES);
          const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          const diskSha = gitBlobId(bytes, 'sha1');
          if (input.expectedWriteRev !== undefined && loc.row && loc.row.blob_sha !== diskSha) {
            return {
              status: 'conflict',
              noteId,
              path: loc.path,
              reason: `disk file "${loc.path}" changed externally since last index; reconcile or verify before overwriting`,
            };
          }
          const decoded = decodeNoteFile(loc.path, bytes);
          if (typeof decoded !== 'string') {
            existingNote = decoded;
          }
        } catch {
          return {
            status: 'rejected',
            noteId,
            path: loc.path,
            reason: `existing note unreadable: ${loc.path}`,
          };
        }
      }

      const bucket =
        loc.status === 'found'
          ? loc.bucket
          : input.bucket
            ? slugify(input.bucket)
            : anchor.kind === 'module' || anchor.kind === 'interface'
              ? slugify(anchor.moduleId)
              : 'files';

      // 字段级更新语义：已有 noteId 修订时，省略可选数组/字段（含 kind）保留原值，显式传 [] 才清空。
      const kind: NoteKindV1 = input.kind ?? existingNote?.kind ?? 'understanding';
      const extraAnchors = parsedExtraAnchors ?? existingNote?.extraAnchors ?? [];
      const basisFiles = explicitBasisFiles ?? existingNote?.basisFiles ?? [];
      const supersedes =
        input.supersedes !== undefined
          ? input.supersedes.trim() || undefined
          : existingNote?.supersedes;
      const updatedBy = input.updatedBy?.trim() || undefined;
      const trustState: NoteTrustState | undefined =
        input.trustState !== undefined
          ? input.trustState
          : input.actorRole === 'worker'
            ? 'observed'
            : existingNote?.trustState;
      const updatedAt = new Date().toISOString();

      const basisCheck = await computeBasisHashes(realRoot, basisFiles);
      if (basisCheck.errors.length > 0) {
        return {
          status: 'rejected',
          noteId,
          reason: `inaccessible basis path(s): ${basisCheck.errors.map(e => `${e.path}(${e.reason})`).join(', ')}`,
        };
      }

      const basisSymbolDigests = await computeBasisSymbolDigests(host.getCodeAnalysis(), realRoot, basisFiles);

      // 将 basisHashes 与源码声明级 basisSymbolDigests 写入笔记头随 Git 持久化（无内容时省略以兼容旧测试快照）。
      const relPath = loc.status === 'found' ? loc.path : `${NOTES_DIRECTORY}/${bucket}/${noteId}.md`;
      const decodedNote: NoteFileV1 = {
        id: noteId,
        bucket,
        anchor,
        extraAnchors,
        kind,
        topic: input.topic.trim(),
        conclusion: input.conclusion.trim(),
        basisFiles,
        ...(trustState !== undefined ? { trustState } : {}),
        ...(updatedBy !== undefined ? { updatedBy } : {}),
        updatedAt,
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(Object.keys(basisCheck.hashes).length > 0 ? { basisHashes: basisCheck.hashes } : {}),
        ...(Object.keys(basisSymbolDigests).length > 0 ? { basisSymbolDigests } : {}),
        body: input.body,
      };
      const bytes = encodeNoteFile(decodedNote);
      const blobSha = gitBlobId(bytes, 'sha1');

      const pendingReasons: PendingVerifyReason[] = [];
      if (basisCheck.missing.length > 0) {
        pendingReasons.push('basis_missing');
      }
      const projected = projectVerifyState(pendingReasons);
      const meta = buildNoteMeta(decodedNote, basisCheck.hashes, projected.verifyReasons);

      // 先校验 SQLite 当前 write_rev 未发生外部竞态，再原子落盘并提交 CAS 更新。
      const existingRow = loc.status === 'found' ? loc.row : undefined;
      const preRow = existingRow
        ? (host.store.db
            .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, relPath) as { doc_id: number | bigint; write_rev: number } | undefined)
        : undefined;
      if (existingRow && (!preRow || Number(preRow.write_rev) !== Number(existingRow.write_rev))) {
        return {
          status: 'conflict',
          noteId,
          path: relPath,
          reason: `concurrent SQLite write detected before writing "${relPath}"`,
        };
      }

      await writeFileAtomicUnderRoot(realRoot, relPath, bytes);

      let committedWriteRev = 1;
      try {
        committedWriteRev = host.store.atomic(() => {
          if (existingRow) {
            const cur = host.store.db
              .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
              .get(repoKey, lineRef, relPath) as { doc_id: number | bigint; write_rev: number } | undefined;
            if (!cur || Number(cur.doc_id) !== Number(existingRow.doc_id) || Number(cur.write_rev) !== Number(existingRow.write_rev)) {
              throw new Error('__CAS_CONFLICT__');
            }
          }
          host.upsertKnowledgeAndSyncFts(
            repoKey,
            lineRef,
            relPath,
            'note',
            blobSha,
            projected.verifyState,
            projected.verifyReason,
            meta,
            noteId,
            decodedNote,
            updatedAt,
          );
          const after = host.store.db
            .prepare('SELECT write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, relPath) as { write_rev: number } | undefined;
          return Number(after?.write_rev ?? 1);
        });
      } catch (error) {
        if (error instanceof Error && error.message === '__CAS_CONFLICT__') {
          return {
            status: 'conflict',
            noteId,
            path: relPath,
            reason: `concurrent SQLite write_rev mismatch during commit for "${relPath}"`,
          };
        }
        throw error;
      }

      host.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
      );

      return {
        status: 'recorded',
        path: relPath,
        noteId,
        blobSha,
        writeRev: committedWriteRev,
        verifyState: projected.verifyState,
        verifyReason: projected.verifyReason,
      };
    });
  }

  /**
   * 核验笔记与其 `basisFiles` 对齐：使用每笔记锁 + write_rev CAS 防止覆盖并发更新；
   * 缺依据或不可读时拒绝清除脏标；齐全时将 refreshed `basisHashes` 与 `verified` 写回笔记文件。
   */
export async function runVerifyNote(
  host: GraphServiceHost,
    workspaceRoot: string,
    noteId: string,
    opts: { updatedBy?: string; lineRef?: string; expectedWriteRev?: number } = {},
  ): Promise<VerifyNoteResult> {
    const trimmedId = noteId.trim();
    if (!trimmedId || !isSafeNoteIdSegment(trimmedId)) {
      return { status: 'rejected', noteId, reason: 'invalid or empty noteId' };
    }
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;

    return host.withNoteLock(realRoot, trimmedId, async () => {
      const loc = await host.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, trimmedId);
      if (loc.status === 'not_found') {
        return { status: 'not_found', noteId: trimmedId, reason: `note not found: ${trimmedId}` };
      }
      if (loc.status === 'duplicate') {
        return {
          status: 'rejected',
          noteId: trimmedId,
          reason: `duplicate note paths detected for "${trimmedId}": ${loc.paths.join(', ')}`,
        };
      }
      if (opts.expectedWriteRev !== undefined && (!loc.row || Number(loc.row.write_rev) !== opts.expectedWriteRev)) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `write_rev conflict for verifyNote (expected ${opts.expectedWriteRev}, actual ${loc.row?.write_rev ?? 'unindexed'})`,
        };
      }

      const boundary = await PathBoundary.create(realRoot, {
        deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
        maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
      });
      let bytes: Uint8Array;
      try {
        const buf = await boundary.readRaw(loc.path, MAX_KNOWLEDGE_FILE_BYTES);
        bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } catch {
        return { status: 'not_found', noteId: trimmedId, path: loc.path, reason: `note file unreadable: ${loc.path}` };
      }

      const diskSha = gitBlobId(bytes, 'sha1');
      if (loc.row && loc.row.blob_sha !== diskSha) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `disk file "${loc.path}" changed since last index; reconcile or re-read before verifying`,
        };
      }

      const decoded = decodeNoteFile(loc.path, bytes);
      if (typeof decoded === 'string') {
        return { status: 'rejected', noteId: trimmedId, path: loc.path, reason: decoded };
      }

      const basisCheck = await computeBasisHashes(realRoot, decoded.basisFiles);
      if (basisCheck.missing.length > 0) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `missing basis file(s): ${basisCheck.missing.join(', ')}`,
        };
      }
      if (basisCheck.errors.length > 0) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `inaccessible basis file(s): ${basisCheck.errors.map(e => `${e.path}(${e.reason})`).join(', ')}`,
        };
      }

      const basisSymbolDigests = await computeBasisSymbolDigests(host.getCodeAnalysis(), realRoot, decoded.basisFiles);
      const now = new Date().toISOString();
      const updatedNote: NoteFileV1 = {
        ...decoded,
        trustState: 'verified',
        updatedBy: opts.updatedBy?.trim() || decoded.updatedBy || 'scribe',
        updatedAt: now,
        ...(Object.keys(basisCheck.hashes).length > 0 ? { basisHashes: basisCheck.hashes } : {}),
        ...(Object.keys(basisSymbolDigests).length > 0
          ? { basisSymbolDigests }
          : decoded.basisSymbolDigests
            ? { basisSymbolDigests: undefined }
            : {}),
      };
      const nextBytes = encodeNoteFile(updatedNote);
      const nextBlobSha = gitBlobId(nextBytes, 'sha1');
      const meta = buildNoteMeta(updatedNote, basisCheck.hashes, []);

      if (loc.row) {
        const pre = host.store.db
          .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
          .get(repoKey, lineRef, loc.path) as { doc_id: number | bigint; write_rev: number } | undefined;
        if (!pre || Number(pre.doc_id) !== Number(loc.row.doc_id) || Number(pre.write_rev) !== Number(loc.row.write_rev)) {
          return {
            status: 'conflict',
            noteId: trimmedId,
            path: loc.path,
            reason: `concurrent SQLite modification detected for "${loc.path}"`,
          };
        }
      }

      await writeFileAtomicUnderRoot(realRoot, loc.path, nextBytes);

      let committedWriteRev = 1;
      try {
        committedWriteRev = host.store.atomic(() => {
          if (loc.row) {
            const cur = host.store.db
              .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
              .get(repoKey, lineRef, loc.path) as { doc_id: number | bigint; write_rev: number } | undefined;
            if (!cur || Number(cur.doc_id) !== Number(loc.row.doc_id) || Number(cur.write_rev) !== Number(loc.row.write_rev)) {
              throw new Error('__CAS_CONFLICT__');
            }
          }
          host.upsertKnowledgeAndSyncFts(
            repoKey,
            lineRef,
            loc.path,
            'note',
            nextBlobSha,
            null,
            null,
            meta,
            trimmedId,
            updatedNote,
            now,
          );
          const after = host.store.db
            .prepare('SELECT write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, loc.path) as { write_rev: number } | undefined;
          return Number(after?.write_rev ?? 1);
        });
      } catch (error) {
        if (error instanceof Error && error.message === '__CAS_CONFLICT__') {
          return {
            status: 'conflict',
            noteId: trimmedId,
            path: loc.path,
            reason: `write_rev CAS failed during verifyNote for "${loc.path}"`,
          };
        }
        throw error;
      }

      host.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
      );

      return { status: 'verified', noteId: trimmedId, path: loc.path, blobSha: nextBlobSha, writeRev: committedWriteRev };
    });
  }

  /**
   * 归档删除不再需要的草稿/废弃笔记：按锁与 write_rev CAS 校验未发生并发修订后删除索引与磁盘文件。
   */
export async function runArchiveNote(
  host: GraphServiceHost,
    workspaceRoot: string,
    noteId: string,
    opts: { lineRef?: string; expectedWriteRev?: number } = {},
  ): Promise<ArchiveNoteResult> {
    const trimmedId = noteId.trim();
    if (!trimmedId || !isSafeNoteIdSegment(trimmedId)) {
      return { status: 'rejected', noteId, reason: 'invalid or empty noteId' };
    }
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;

    return host.withNoteLock(realRoot, trimmedId, async () => {
      const loc = await host.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, trimmedId);
      if (loc.status === 'not_found') {
        return { status: 'not_found', noteId: trimmedId, reason: `note not found: ${trimmedId}` };
      }
      if (loc.status === 'duplicate') {
        return {
          status: 'rejected',
          noteId: trimmedId,
          reason: `duplicate note paths detected for "${trimmedId}": ${loc.paths.join(', ')}`,
        };
      }
      if (!loc.path.startsWith(`${NOTES_DIRECTORY}/`)) {
        return { status: 'rejected', noteId: trimmedId, path: loc.path, reason: 'archiveNote only operates inside .workbench/notes/' };
      }
      if (opts.expectedWriteRev !== undefined && (!loc.row || Number(loc.row.write_rev) !== opts.expectedWriteRev)) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `write_rev conflict for archiveNote (expected ${opts.expectedWriteRev}, actual ${loc.row?.write_rev ?? 'unindexed'})`,
        };
      }

      if (loc.row && loc.diskExists) {
        const boundary = await PathBoundary.create(realRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        try {
          const buf = await boundary.readRaw(loc.path, MAX_KNOWLEDGE_FILE_BYTES);
          const diskSha = gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1');
          if (diskSha !== loc.row.blob_sha) {
            return {
              status: 'conflict',
              noteId: trimmedId,
              path: loc.path,
              reason: `disk file "${loc.path}" changed externally; archive aborted`,
            };
          }
        } catch {
          return { status: 'not_found', noteId: trimmedId, path: loc.path, reason: `note file unreadable: ${loc.path}` };
        }
      }

      if (loc.row) {
        const deleted = host.store.atomic(() => {
          const cur = host.store.db
            .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, loc.path) as { doc_id: number | bigint; write_rev: number } | undefined;
          if (!cur || Number(cur.doc_id) !== Number(loc.row!.doc_id) || Number(cur.write_rev) !== Number(loc.row!.write_rev)) {
            return false;
          }
          const delRow = host.store.db
            .prepare('DELETE FROM workbench_knowledge_files WHERE doc_id = ? AND write_rev = ?')
            .run(Number(cur.doc_id), Number(cur.write_rev));
          if (Number(delRow.changes) !== 1) {
            return false;
          }
          host.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(Number(cur.doc_id));
          return true;
        });
        if (!deleted) {
          return {
            status: 'conflict',
            noteId: trimmedId,
            path: loc.path,
            reason: `concurrent modification prevented archive of "${loc.path}"`,
          };
        }
      }

      const { target } = await resolveContainment(realRoot, loc.path);
      try {
        await unlink(target);
      } catch (error) {
        const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
        if (code !== 'ENOENT') {
          throw error;
        }
      }

      host.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
      );

      return { status: 'archived', noteId: trimmedId, path: loc.path };
    });
  }

