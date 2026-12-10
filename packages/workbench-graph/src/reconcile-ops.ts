/** `@dsh-workbench/workbench-graph` 磁盘知识库与 SQLite 对账及漂移标脏流程。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  PathBoundary,
  computeSymbolSignatureMapFromBytes,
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
  recordReconciledProbeObservation,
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
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, evaluateNoteBasisFreshness,
  extractTextSnippet, extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError,
  isPathDeletable, matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState,
  readGitHeadOid, repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown,
  truncateUtf8, validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * Reconcile `.workbench/` disk files against `workbench_knowledge_files` (`gitBlobId` staleness)
   * and refresh `workbench_notes_fts` cleanly inside `store.atomic()`.
   */
export async function runReconcile(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger } = {},
    signal?: AbortSignal,
  ): Promise<ReconcileReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const trigger: ReconcileTrigger = opts.trigger ?? 'manual';
    // 在扫描知识目录前先记录基准知识锚点，扫描写库结束后复核窗口一致性。
    const beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
      probeFn: host.probeFn,
      signal,
    });

    const existingRows = host.store.db
      .prepare(
        `SELECT doc_id, path, kind, blob_sha, verify_state, verify_reason, meta_json, entity_id, codec_rev, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind NOT IN ('overlay', 'shared_contract')`,
      )
      .all(repoKey, lineRef) as ExistingKnowledgeRow[];
    const existingByPath = new Map(existingRows.map(r => [r.path, r]));

    const ftsJoinRows = host.store.db
      .prepare(
        `SELECT kf.doc_id
         FROM workbench_knowledge_files kf
         JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
         WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
      )
      .all(repoKey, lineRef) as Array<{ doc_id: number | bigint }>;
    const existingFtsDocIds = new Set(ftsJoinRows.map(r => Number(r.doc_id)));

    const scanResult = await host.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
    const scanned = scanResult.files;
    const issues: { path: string; reason: string }[] = [...scanResult.issues];
    const scannedMap = new Map(scanned.map(item => [item.relPath, item]));

    type PreparedUpsert = {
      file: ScannedKnowledgeFile;
      prev: ExistingKnowledgeRow | undefined;
      verifyState: VerifyState;
      verifyReason: VerifyReason;
      meta: Record<string, unknown>;
      entityId: string | null;
      decodedNote: NoteFileV1 | null;
      countsAsChanged: boolean;
    };

    const upserts: PreparedUpsert[] = [];
    const stalePathsSet = new Set<string>();
    const now = new Date().toISOString();

    // Decode changed/unindexed files outside the SQLite write transaction.
    for (const file of scanned) {
      const prev = existingByPath.get(file.relPath);
      const prevDocId = prev ? Number(prev.doc_id) : -1;
      const prevMeta = prev ? parseMetaJson(prev.meta_json) : {};
      const canSkip =
        prev !== undefined
        && prev.blob_sha === file.blobSha
        && prev.kind === file.kind
        && Number(prev.codec_rev) === CURRENT_CODEC_REV
        && !hasDecodeError(prevMeta)
        && (file.kind !== 'note' || existingFtsDocIds.has(prevDocId));

      if (canSkip) {
        if (prev.verify_state === 'needs_verification') {
          stalePathsSet.add(file.relPath);
        }
        continue;
      }

      const meta: Record<string, unknown> = {};
      let entityId: string | null = null;
      let decodedNote: NoteFileV1 | null = null;

      if (file.kind === 'architecture') {
        const decoded = decodeArchitectureFile(file.bytes);
        if (typeof decoded === 'string') {
          issues.push({ path: file.relPath, reason: decoded });
          meta['decodeError'] = decoded;
        } else {
          meta['moduleCount'] = decoded.modules.length;
          meta['architecture'] = decoded;
        }
      } else if (file.kind === 'module') {
        const decoded = decodeModuleFile(file.relPath, file.bytes);
        if (typeof decoded === 'string') {
          issues.push({ path: file.relPath, reason: decoded });
          meta['decodeError'] = decoded;
        } else {
          entityId = decoded.id;
          meta['moduleId'] = decoded.id;
          meta['name'] = decoded.name;
          meta['module'] = decoded;
        }
      } else {
        const decoded = decodeNoteFile(file.relPath, file.bytes);
        if (typeof decoded === 'string') {
          issues.push({ path: file.relPath, reason: decoded });
          meta['decodeError'] = decoded;
        } else {
          decodedNote = decoded;
          entityId = decoded.id;
          // 严禁在此按现行磁盘重采 basisHashes 或从磁盘伪造 verifiedBlobSha；仅当同文件未修改且此前已干净入库时沿用受信任摘要。
          const basisHashes = decoded.basisHashes ? { ...decoded.basisHashes } : {};
          const preservedVerifiedSha =
            prev !== undefined
            && prev.blob_sha === file.blobSha
            && prev.verify_state !== 'needs_verification'
            && typeof prevMeta['verifiedBlobSha'] === 'string'
            && prevMeta['verifiedBlobSha'] === file.blobSha
              ? file.blobSha
              : undefined;
          Object.assign(meta, buildNoteMeta(decoded, basisHashes, [], undefined, preservedVerifiedSha));
        }
      }

      const reasonsSet = extractVerifyReasons(
        prevMeta,
        (prev?.verify_state as VerifyState) ?? null,
        (prev?.verify_reason as VerifyReason) ?? null,
      );
      // 若之前有过 decodeError 且此次解码成功，清除 decode_error 标记。
      if (!meta['decodeError']) {
        reasonsSet.delete('decode_error');
      }

      let countsAsChanged = false;
      if (!prev) {
        reasonsSet.add(
          trigger === 'joined'
            ? 'joined_existing_checkout'
            : trigger === 'line_merged'
              ? 'merged'
              : 'external_edit',
        );
        countsAsChanged = true;
      } else if (prev.blob_sha !== file.blobSha) {
        reasonsSet.add(trigger === 'line_merged' ? 'merged' : 'external_edit');
        countsAsChanged = true;
      }

      if (meta['decodeError']) {
        reasonsSet.add('decode_error');
      }
      if (decodedNote) {
        if (decodedNote.basisFiles.length > 0) {
          const hasMissingBaseline = decodedNote.basisFiles.some(
            bp => typeof decodedNote?.basisHashes?.[bp] !== 'string',
          );
          if (hasMissingBaseline) {
            reasonsSet.add('basis_unbaselined');
          } else {
            reasonsSet.delete('basis_unbaselined');
          }
        } else {
          // 笔记移除全部 basisFiles 后不会进入 pass 2，需在此同步清除历史依据类待核验标记。
          for (const br of BASIS_PENDING_REASONS) {
            reasonsSet.delete(br);
          }
        }
      }

      if (file.kind === 'note' && entityId && host.isNoteLocked?.(realRoot, entityId)) {
        // 笔记正处于进程内互斥写/核验/归档锁保护期时延后对账，避免并发改写同一 SQLite 行与磁盘文件。
        if (prev?.verify_state === 'needs_verification') {
          stalePathsSet.add(file.relPath);
        }
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-locked:${entityId}`);
        continue;
      }

      const projected = projectVerifyState(reasonsSet);
      if (file.kind === 'note' && decodedNote) {
        meta['verifyReasons'] = projected.verifyReasons;
      }
      const verifyState = projected.verifyState;
      const verifyReason = projected.verifyReason;

      upserts.push({
        file,
        prev,
        verifyState,
        verifyReason,
        meta,
        entityId,
        decodedNote,
        countsAsChanged,
      });
    }

    const deletableRows = existingRows.filter(
      row => !scannedMap.has(row.path) && isPathDeletable(row.path, scanResult.coverage, scanResult.readErrors),
    );
    // Keep verify_state awareness for retained rows that encountered transient I/O errors.
    for (const row of existingRows) {
      if (!scannedMap.has(row.path) && !isPathDeletable(row.path, scanResult.coverage, scanResult.readErrors)) {
        if (row.verify_state === 'needs_verification') {
          stalePathsSet.add(row.path);
        }
      }
    }

    let changed = 0;
    let removed = 0;

    if (deletableRows.length > 0 || upserts.length > 0) {
      const nonNoteDeletions: typeof deletableRows = [];
      const nonNoteUpserts: typeof upserts = [];
      const noteBuckets = new Map<
        string,
        { deletions: typeof deletableRows; upserts: typeof upserts }
      >();
      const ensureNoteBucket = (key: string) => {
        let bucket = noteBuckets.get(key);
        if (!bucket) {
          bucket = { deletions: [], upserts: [] };
          noteBuckets.set(key, bucket);
        }
        return bucket;
      };
      for (const row of deletableRows) {
        if (row.kind === 'note') {
          const noteId = row.entity_id || noteRefFromFilePath(row.path)?.noteId || row.path;
          ensureNoteBucket(noteId).deletions.push(row);
        } else {
          nonNoteDeletions.push(row);
        }
      }
      for (const item of upserts) {
        if (item.file.kind === 'note') {
          const noteId = item.entityId || noteRefFromFilePath(item.file.relPath)?.noteId || item.file.relPath;
          ensureNoteBucket(noteId).upserts.push(item);
        } else {
          nonNoteUpserts.push(item);
        }
      }

      const applyBatchAtomic = (
        batchDeletions: typeof deletableRows,
        batchUpserts: typeof upserts,
        extraGuard?: () => boolean,
      ): void => {
        if (batchDeletions.length === 0 && batchUpserts.length === 0) return;
        host.store.atomic(() => {
          if (extraGuard && !extraGuard()) return;
          const selectCurrent = host.store.db.prepare(
            'SELECT doc_id, write_rev, blob_sha FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?',
          );

          for (const row of batchDeletions) {
            const cur = selectCurrent.get(repoKey, lineRef, row.path) as
              | { doc_id: number | bigint; write_rev: number; blob_sha: string }
              | undefined;
            if (
              !cur
              || Number(cur.doc_id) !== Number(row.doc_id)
              || Number(cur.write_rev) !== Number(row.write_rev)
              || cur.blob_sha !== row.blob_sha
            ) {
              continue;
            }
            const curDocId = Number(cur.doc_id);
            host.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(curDocId);
            host.store.db.prepare('DELETE FROM workbench_knowledge_files WHERE doc_id = ?').run(curDocId);
            removed += 1;
          }

          for (const item of batchUpserts) {
            const cur = selectCurrent.get(repoKey, lineRef, item.file.relPath) as
              | { doc_id: number | bigint; write_rev: number; blob_sha: string }
              | undefined;
            if (item.prev) {
              if (
                !cur
                || Number(cur.doc_id) !== Number(item.prev.doc_id)
                || Number(cur.write_rev) !== Number(item.prev.write_rev)
                || cur.blob_sha !== item.prev.blob_sha
              ) {
                continue;
              }
            } else if (cur) {
              continue;
            }

            host.upsertKnowledgeAndSyncFts(
              repoKey,
              lineRef,
              item.file.relPath,
              item.file.kind,
              item.file.blobSha,
              item.verifyState,
              item.verifyReason,
              item.meta,
              item.entityId,
              item.decodedNote,
              now,
            );
            if (item.countsAsChanged) changed += 1;
            if (item.verifyState === 'needs_verification') {
              stalePathsSet.add(item.file.relPath);
            }
          }
        });
      };

      applyBatchAtomic(nonNoteDeletions, nonNoteUpserts);

      const knowledgeBaseRoot = noteBuckets.size > 0
        ? host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false })
        : null;
      if (knowledgeBaseRoot !== null) {
        const noteBoundary = await PathBoundary.create(knowledgeBaseRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        const sortedNoteIds = [...noteBuckets.keys()].sort(compareAscii);
        for (const noteId of sortedNoteIds) {
          const bucket = noteBuckets.get(noteId)!;
          await host.withNoteLock(realRoot, `note:${noteId}`, async lease => {
            const verifiedDeletions: typeof deletableRows = [];
            for (const row of bucket.deletions) {
              try {
                await noteBoundary.readRaw(row.path, MAX_KNOWLEDGE_FILE_BYTES);
                host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-disk-reappeared:${noteId}`);
              } catch (readErr) {
                if (classifyFsReadError(readErr) === 'missing') {
                  verifiedDeletions.push(row);
                } else {
                  host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-del-err:${noteId}`);
                }
              }
            }

            const verifiedUpserts: typeof upserts = [];
            for (const item of bucket.upserts) {
              try {
                const buf = await noteBoundary.readRaw(item.file.relPath, MAX_KNOWLEDGE_FILE_BYTES);
                const liveSha = gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1');
                if (liveSha === item.file.blobSha) {
                  verifiedUpserts.push(item);
                } else {
                  host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-disk-drifted:${noteId}`);
                }
              } catch {
                host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-disk-missing:${noteId}`);
              }
            }

            applyBatchAtomic(verifiedDeletions, verifiedUpserts, () => lease.isValid());
          });
        }
      }
    }

    // 针对带 basisFiles 的笔记校验外部源码与老文档指纹，仅增减依据类原因，绝不冲掉 external_edit/merged 等历史未核验状态。
    const noteRowsForBasisCheck = host.store.db
      .prepare(
        `SELECT doc_id, path, entity_id, blob_sha, verify_state, verify_reason, meta_json, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note'`,
      )
      .all(repoKey, lineRef) as Array<{
        doc_id: number | bigint;
        path: string;
        entity_id: string | null;
        blob_sha: string;
        verify_state: VerifyState;
        verify_reason: VerifyReason;
        meta_json: string;
        write_rev: number;
      }>;

    const allBasisPaths = new Set<string>();
    const parsedBasisRows: Array<{
      row: (typeof noteRowsForBasisCheck)[number];
      meta: Record<string, unknown>;
      basisFiles: string[];
      basisHashes: Record<string, string>;
      basisSymbolDigests: Record<string, Record<string, string>>;
      basisPolicy?: 'content' | 'export-contract';
      prevImplOnlyPaths: string[];
    }> = [];
    for (const row of noteRowsForBasisCheck) {
      if (row.entity_id && host.isNoteLocked?.(realRoot, row.entity_id)) {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `reconcile-locked:${row.entity_id}`);
        continue;
      }
      const meta = parseMetaJson(row.meta_json);
      if (hasDecodeError(meta)) continue;
      const basisFiles = Array.isArray(meta['basisFiles'])
        ? meta['basisFiles'].filter((p): p is string => typeof p === 'string' && isSafeCatalogPath(p))
        : [];
      if (basisFiles.length === 0) continue;
      const rawHashes = meta['basisHashes'];
      const basisHashes =
        rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
          ? (rawHashes as Record<string, string>)
          : {};
      const rawSymDigests = meta['basisSymbolDigests'];
      const basisSymbolDigests =
        rawSymDigests && typeof rawSymDigests === 'object' && !Array.isArray(rawSymDigests)
          ? (rawSymDigests as Record<string, Record<string, string>>)
          : {};
      const rawPolicy = meta['basisPolicy'];
      const basisPolicy = rawPolicy === 'content' || rawPolicy === 'export-contract' ? rawPolicy : undefined;
      const prevImplOnlyPaths = Array.isArray(meta['implOnlyChangedPaths'])
        ? meta['implOnlyChangedPaths'].filter((p): p is string => typeof p === 'string').sort()
        : [];
      for (const bp of basisFiles) allBasisPaths.add(bp);
      parsedBasisRows.push({
        row,
        meta,
        basisFiles,
        basisHashes,
        basisSymbolDigests,
        ...(basisPolicy ? { basisPolicy } : {}),
        prevImplOnlyPaths,
      });
    }

    const basisTokens = new Map<string, string>();
    if (allBasisPaths.size > 0) {
      // 预收集仅针对 export-contract 策略且带声明指纹基线的历史预期哈希，仅在当前文件哈希与预期不符时按需流式提取符号。
      const expectedHashesByPath = new Map<string, Set<string>>();
      for (const item of parsedBasisRows) {
        if (item.basisPolicy !== 'export-contract') continue;
        for (const bp of item.basisFiles) {
          const expectedHash = item.basisHashes[bp];
          const baselineSyms = item.basisSymbolDigests[bp];
          if (typeof expectedHash === 'string' && baselineSyms && Object.keys(baselineSyms).length > 0) {
            let set = expectedHashesByPath.get(bp);
            if (!set) {
              set = new Set<string>();
              expectedHashesByPath.set(bp, set);
            }
            set.add(expectedHash);
          }
        }
      }

      const codeAnalysis = host.getCodeAnalysis();
      const liveSigCache = new Map<string, FileSymbolSignatureMapResult | null>();
      const liveBasis = await computeBasisHashes(realRoot, [...allBasisPaths], {
        onFileBytes: (relPath, bytes, sha1) => {
          const expectedSet = expectedHashesByPath.get(relPath);
          if (!expectedSet) return;
          let anyDiff = false;
          for (const exp of expectedSet) {
            if (exp !== sha1) {
              anyDiff = true;
              break;
            }
          }
          if (!anyDiff) return;
          try {
            liveSigCache.set(relPath, computeSymbolSignatureMapFromBytes(relPath, bytes));
          } catch {
            liveSigCache.set(relPath, null);
          }
        },
      });
      for (const bp of allBasisPaths) {
        if (liveBasis.hashes[bp] !== undefined) {
          basisTokens.set(bp, `hash:${liveBasis.hashes[bp]}`);
        } else if (liveBasis.missing.includes(bp)) {
          basisTokens.set(bp, 'missing');
        } else {
          const err = liveBasis.errors.find(e => e.path === bp);
          basisTokens.set(bp, err ? `error:${err.reason}` : 'unknown');
        }
      }

      const resolveLiveSymbolMap = async (relPath: string): Promise<FileSymbolSignatureMapResult | null> => {
        if (liveSigCache.has(relPath)) return liveSigCache.get(relPath)!;
        if (typeof codeAnalysis.computeSymbolSignatureMap === 'function') {
          try {
            const res = await codeAnalysis.computeSymbolSignatureMap(realRoot, relPath, signal);
            liveSigCache.set(relPath, res);
            return res;
          } catch {
            liveSigCache.set(relPath, null);
            return null;
          }
        }
        return null;
      };

      const pendingBasisUpdates: Array<{
        docId: number;
        entityId: string | null;
        writeRev: number;
        blobSha: string;
        path: string;
        nextState: VerifyState;
        nextReason: VerifyReason;
        nextMetaJson: string;
      }> = [];

      for (const item of parsedBasisRows) {
        const existingReasons = extractVerifyReasons(item.meta, item.row.verify_state, item.row.verify_reason);
        const prevReasonsJson = JSON.stringify(projectVerifyState(existingReasons).verifyReasons);
        const prevImplJson = JSON.stringify(item.prevImplOnlyPaths);

        const evaluated = await evaluateNoteBasisFreshness({
          basisFiles: item.basisFiles,
          basisHashes: item.basisHashes,
          basisSymbolDigests: item.basisSymbolDigests,
          ...(item.basisPolicy ? { basisPolicy: item.basisPolicy } : {}),
          liveBasis,
          existingReasons,
          resolveLiveSymbolMap,
        });

        const nextReasonsJson = JSON.stringify(evaluated.verifyReasons);
        const nextImplJson = JSON.stringify(evaluated.implOnlyChangedPaths);
        if (evaluated.verifyState === 'needs_verification') {
          stalePathsSet.add(item.row.path);
        } else {
          stalePathsSet.delete(item.row.path);
        }

        if (
          evaluated.verifyState !== item.row.verify_state
          || evaluated.verifyReason !== item.row.verify_reason
          || prevReasonsJson !== nextReasonsJson
          || prevImplJson !== nextImplJson
        ) {
          const nextMeta: Record<string, unknown> = { ...item.meta, verifyReasons: evaluated.verifyReasons };
          if (evaluated.verifyState === 'needs_verification') {
            delete nextMeta['verifiedBlobSha'];
          }
          if (evaluated.implOnlyChangedPaths.length > 0) {
            nextMeta['implOnlyChangedPaths'] = evaluated.implOnlyChangedPaths;
          } else {
            delete nextMeta['implOnlyChangedPaths'];
          }
          pendingBasisUpdates.push({
            docId: Number(item.row.doc_id),
            entityId: item.row.entity_id,
            writeRev: item.row.write_rev,
            blobSha: item.row.blob_sha,
            path: item.row.path,
            nextState: evaluated.verifyState,
            nextReason: evaluated.verifyReason,
            nextMetaJson: JSON.stringify(nextMeta),
          });
        }
      }

      if (pendingBasisUpdates.length > 0) {
        const staleOverrides: Array<{ path: string; isStale: boolean }> = [];
        let needsFollowupMarkDirty = false;
        const updateStmt = host.store.db.prepare(
          `UPDATE workbench_knowledge_files
           SET verify_state = ?, verify_reason = ?, meta_json = ?, updated_at = ?, write_rev = write_rev + 1
           WHERE doc_id = ? AND write_rev = ? AND blob_sha = ?`,
        );
        const rereadStmt = host.store.db.prepare(
          'SELECT verify_state FROM workbench_knowledge_files WHERE doc_id = ?',
        );
        const sortedBasisUpdates = [...pendingBasisUpdates].sort((a, b) =>
          compareAscii(
            a.entityId || noteRefFromFilePath(a.path)?.noteId || a.path,
            b.entityId || noteRefFromFilePath(b.path)?.noteId || b.path,
          ),
        );
        for (const upd of sortedBasisUpdates) {
          const lockNoteId = upd.entityId || noteRefFromFilePath(upd.path)?.noteId || upd.path;
          await host.withNoteLock(realRoot, `note:${lockNoteId}`, async lease => {
            host.store.atomic(() => {
              if (!lease.isValid()) {
                needsFollowupMarkDirty = true;
                return;
              }
              const res = updateStmt.run(
                upd.nextState,
                upd.nextReason,
                upd.nextMetaJson,
                now,
                upd.docId,
                upd.writeRev,
                upd.blobSha,
              );
              // 若 CAS 竞争失败，重读已提交状态以决定 stalePathsSet，并标脏促使后续轮次复核新提交行。
              if (Number(res.changes) === 0) {
                const latest = rereadStmt.get(upd.docId) as { verify_state: VerifyState } | undefined;
                staleOverrides.push({
                  path: upd.path,
                  isStale: latest?.verify_state === 'needs_verification',
                });
                if (latest !== undefined) {
                  needsFollowupMarkDirty = true;
                }
              }
            });
          });
        }
        for (const ov of staleOverrides) {
          if (ov.isStale) stalePathsSet.add(ov.path);
          else stalePathsSet.delete(ov.path);
        }
        if (needsFollowupMarkDirty) {
          host.scheduler.markDirty(realRoot, repoKey, lineRef);
        }
      }
    }

    const afterKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
      probeFn: host.probeFn,
      signal,
    });
    const windowAnchor = reconcileCaptureWindowAnchor(beforeKnowledgeAnchor, afterKnowledgeAnchor);
    host.knowledgeAnchorsByScope.set(`${repoKey}\0${lineRef}`, windowAnchor);

    const stalePaths = [...stalePathsSet].sort();
    const report: ReconcileReport = {
      repoKey,
      lineRef,
      trigger,
      scanned: scanned.length,
      changed,
      removed,
      staleCount: stalePaths.length,
      stalePaths,
      issues,
    };
    recordReconciledProbeObservation(report, {
      basisTokens,
      knowledgeDirFingerprint: windowAnchor.kind === 'dir' ? (windowAnchor.dirtyFingerprint ?? null) : null,
    });
    return report;
  }

