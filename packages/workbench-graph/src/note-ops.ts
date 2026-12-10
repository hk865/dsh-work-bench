/** `@dsh-workbench/workbench-graph` 笔记记录、依据核验与归档操作。 */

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
  normalizeAndValidateFlowSteps,
  noteRefFromFilePath,
  parseAnchorString,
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
import { listSupersedesProjection } from './knowledge-store-ops.js';

import * as helpers from './note-helpers.js';
import {
  BASIS_PENDING_REASONS, CURRENT_CODEC_REV, KNOWLEDGE_DENIED_PREFIXES, MAX_KNOWLEDGE_FILE_BYTES, MAX_OUTPUT_BYTES, VERIFY_REASON_PRIORITY,
  type ArchiveNoteResult, type BootstrapArchitectureOptions, type BootstrapArchitectureResult, type CompareArchitectureResult,
  type DeepenArchitectureOptions, type DeepenArchitectureResult, type ExistingKnowledgeRow, type GraphFindHit, type GraphFindResult,
  type GraphLookResult, type GraphServiceHost, type IndexedNoteSummary, type KnowledgeFileRow, type KnowledgeScanCoverage,
  type KnowledgeScanResult, type LoadedArchitectureCatalog, type PendingVerifyReason, type ReconcileReport, type ReconcileTrigger,
  type RecordNoteInput, type RecordNoteResult, type ScannedKnowledgeFile, type SemanticFlowRecord, type SemanticFlowStepRecord,
  type SemanticLinkCheckResult, type SemanticLinkEndpointInfo, type SemanticLinkRecord, type SemanticVerificationState,
  type VerifyNoteOptions, type VerifyNoteResult, type VerifyReason, type VerifyState,
} from './service-types.js';

const execFileAsync = promisify(execFile);
const {
  TRUSTED_VERIFIER_ROLES, anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes,
  computeBasisSymbolDigests, computeBasisSymbolDigestsFromStream, evaluateNoteBasisFreshness, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


async function requireNoteWriteRoot(host: GraphServiceHost, realRoot: string): Promise<string> {
  const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: true });
  if (knowledgeBaseRoot === null) throw new Error('Cannot write notes while knowledgeMode is off');
  return knowledgeBaseRoot;
}

function deriveBucketForAnchor(anchor: NoteAnchorV1): string {
  if (anchor.kind === 'module' || anchor.kind === 'interface') {
    return slugify(anchor.moduleId);
  }
  if (anchor.kind === 'edge') {
    if (anchor.from.kind === 'module' || anchor.from.kind === 'interface') {
      return slugify(anchor.from.moduleId);
    }
    return 'edges';
  }
  return 'files';
}

function parseAnchorInput(raw: string | NoteAnchorV1): NoteAnchorV1 | null {
  return typeof raw === 'string' ? parseAnchorString(raw) : decodeNoteAnchor(raw);
}

type DbRowIdentity = { docId: number; writeRev: number; blobSha: string } | null;

function matchesDbRowIdentity(
  cur: { doc_id: number | bigint; write_rev: number; blob_sha: string } | undefined,
  expected: DbRowIdentity,
): boolean {
  if (expected === null) return cur === undefined;
  return (
    cur !== undefined
    && Number(cur.doc_id) === expected.docId
    && Number(cur.write_rev) === expected.writeRev
    && cur.blob_sha === expected.blobSha
  );
}

/**
 * 写入原子替换磁盘前复核目标路径相对锁初读时的状态是否未被外部直接修改或新建：
 * 若原有 SHA 变化或新建路径意外出现外部文件，立即中止并标脏防覆盖。
 */
async function verifyDiskUnchangedBeforeReplace(
  knowledgeBaseRoot: string,
  relPath: string,
  expectedPrevSha: string | null,
): Promise<'ok' | 'changed'> {
  const boundary = await PathBoundary.create(knowledgeBaseRoot, {
    deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
    maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
  });
  try {
    const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
    const curSha = gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1');
    return expectedPrevSha !== null && curSha === expectedPrevSha ? 'ok' : 'changed';
  } catch (err) {
    if (classifyFsReadError(err) === 'missing') {
      return expectedPrevSha === null ? 'ok' : 'changed';
    }
    return 'changed';
  }
}

/**
 * 在 SQLite 提交失败后有条件地回滚磁盘文件：
 * - 使用活锁租约 `lease.isValid()`（非预评估布尔快照）校验：任一刻租约失效均绝不改写/删除磁盘，仅标脏待对账；
 * - 严格比对完整行标识 `(docId, writeRev, blobSha)` 与磁盘刚写入的 uncommitted SHA，前后复核防对账并发覆写。
 */
async function safeConditionalDiskRollback(
  host: GraphServiceHost,
  realRoot: string,
  knowledgeBaseRoot: string,
  repoKey: string,
  lineRef: string,
  relPath: string,
  expectedWrittenSha: string,
  prevDiskBytes: Uint8Array | null,
  prevDbIdentity: DbRowIdentity,
  lease: { isValid: () => boolean },
): Promise<'rolled_back' | 'reconcile_conflict' | 'skipped'> {
  if (!lease.isValid()) {
    host.scheduler.markDirtyForObservation(
      realRoot,
      repoKey,
      lineRef,
      `rollback-skip-lease-lost:${relPath}`,
    );
    return 'skipped';
  }
  try {
    const selectRowStmt = host.store.db.prepare(
      'SELECT doc_id, write_rev, blob_sha FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?',
    );
    const curRow = selectRowStmt.get(repoKey, lineRef, relPath) as
      | { doc_id: number | bigint; write_rev: number; blob_sha: string }
      | undefined;
    const boundary = await PathBoundary.create(knowledgeBaseRoot, {
      deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
      maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
    });
    const readCurDiskSha = async (): Promise<{ ok: boolean; sha: string | null }> => {
      try {
        const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
        return { ok: true, sha: gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1') };
      } catch (readErr) {
        if (classifyFsReadError(readErr) === 'missing') {
          return { ok: true, sha: null };
        }
        return { ok: false, sha: null };
      }
    };
    const diskBefore = await readCurDiskSha();
    if (!diskBefore.ok) {
      host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `rollback-read-err:${relPath}`);
      return 'skipped';
    }

    if (diskBefore.sha === expectedWrittenSha && matchesDbRowIdentity(curRow, prevDbIdentity)) {
      const diskCheckAgain = await readCurDiskSha();
      const rowBeforeWrite = selectRowStmt.get(repoKey, lineRef, relPath) as
        | { doc_id: number | bigint; write_rev: number; blob_sha: string }
        | undefined;
      if (
        !lease.isValid()
        || !diskCheckAgain.ok
        || diskCheckAgain.sha !== expectedWrittenSha
        || !matchesDbRowIdentity(rowBeforeWrite, prevDbIdentity)
      ) {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `rollback-skip-drift:${relPath}`);
        return !matchesDbRowIdentity(rowBeforeWrite, prevDbIdentity) ? 'reconcile_conflict' : 'skipped';
      }
      if (prevDiskBytes !== null) {
        await writeFileAtomicUnderRoot(knowledgeBaseRoot, relPath, prevDiskBytes);
      } else {
        await unlink(resolve(knowledgeBaseRoot, relPath));
      }
      // 落盘回滚后立即复核完整行标识与锁租约，捕获写入瞬间的并发对账冲突。
      const curRowAfter = selectRowStmt.get(repoKey, lineRef, relPath) as
        | { doc_id: number | bigint; write_rev: number; blob_sha: string }
        | undefined;
      if (!lease.isValid() || !matchesDbRowIdentity(curRowAfter, prevDbIdentity)) {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `rollback-reconcile-conflict:${relPath}`);
        return 'reconcile_conflict';
      }
      return 'rolled_back';
    }
    host.scheduler.markDirtyForObservation(
      realRoot,
      repoKey,
      lineRef,
      `rollback-skip:${relPath}:${diskBefore.sha ?? 'missing'}:${curRow?.blob_sha ?? 'none'}`,
    );
    return !matchesDbRowIdentity(curRow, prevDbIdentity) ? 'reconcile_conflict' : 'skipped';
  } catch {
    host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `rollback-failed:${relPath}`);
    return 'skipped';
  }
}

function basisHashesMatchExactly(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): boolean {
  const expectedKeys = Object.keys(expected).sort(compareAscii);
  const actualKeys = Object.keys(actual).sort(compareAscii);
  if (expectedKeys.length !== actualKeys.length) return false;
  for (let i = 0; i < expectedKeys.length; i += 1) {
    const key = expectedKeys[i]!;
    if (key !== actualKeys[i] || expected[key] !== actual[key]) return false;
  }
  return true;
}

function hasSubstantiveNoteChange(
  prev: NoteFileV1,
  next: {
    anchor: NoteAnchorV1;
    extraAnchors: readonly NoteAnchorV1[];
    kind: NoteKindV1;
    topic: string;
    conclusion: string;
    body: string;
    basisFiles: readonly string[];
    basisPolicy?: NoteBasisPolicy;
    steps?: readonly NoteFlowStepV1[];
    supersedes?: string;
  },
): boolean {
  if (formatAnchorString(prev.anchor) !== formatAnchorString(next.anchor)) return true;
  if (prev.kind !== next.kind) return true;
  if (prev.topic !== next.topic) return true;
  if (prev.conclusion !== next.conclusion) return true;
  if (prev.body !== next.body) return true;
  if (prev.basisPolicy !== next.basisPolicy) return true;
  if (prev.supersedes !== next.supersedes) return true;
  const prevExtra = prev.extraAnchors.map(formatAnchorString);
  const nextExtra = next.extraAnchors.map(formatAnchorString);
  if (prevExtra.length !== nextExtra.length || prevExtra.some((v, idx) => v !== nextExtra[idx])) return true;
  if (prev.basisFiles.length !== next.basisFiles.length || prev.basisFiles.some((v, idx) => v !== next.basisFiles[idx])) return true;
  if (JSON.stringify(prev.steps ?? []) !== JSON.stringify(next.steps ?? [])) return true;
  return false;
}

/**
 * 沿 `supersedes` 链逐跳核验真实磁盘文件（不盲信未同步索引缓存），拒绝自引用、目标缺失、重复路径、损坏或成环。
 * 返回拒绝原因字符串；全部合法时返回 `null`。
 */
async function validateSupersedesChainOnDisk(
  host: GraphServiceHost,
  realRoot: string,
  repoKey: string,
  lineRef: string,
  noteId: string,
  supersedes: string,
): Promise<string | null> {
  if (supersedes === noteId) {
    return `note "${noteId}" cannot supersede itself`;
  }
  const knowledgeBaseRoot = await host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false });
  if (knowledgeBaseRoot === null) return `supersedes target note "${supersedes}" does not exist`;
  const boundary = await PathBoundary.create(knowledgeBaseRoot, {
    deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
    maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
  });
  const visited = new Set<string>([noteId]);
  let cursor: string | undefined = supersedes;
  let isFirstHop = true;
  while (cursor) {
    if (visited.has(cursor)) {
      return `supersedes cycle detected involving "${cursor}"`;
    }
    visited.add(cursor);
    const curLoc = await host.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, cursor);
    if (curLoc.status !== 'found' || !curLoc.diskExists) {
      return isFirstHop
        ? `supersedes target note "${cursor}" does not exist`
        : `supersedes chain note "${cursor}" does not exist on disk`;
    }
    let decodedTarget: NoteFileV1 | string;
    try {
      const buf = await boundary.readRaw(curLoc.path, MAX_KNOWLEDGE_FILE_BYTES);
      const diskBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      decodedTarget = decodeNoteFile(curLoc.path, diskBytes);
    } catch {
      return `supersedes chain note "${cursor}" unreadable on disk`;
    }
    if (typeof decodedTarget === 'string') {
      return `supersedes chain note "${cursor}" invalid: ${decodedTarget}`;
    }
    isFirstHop = false;
    cursor = decodedTarget.supersedes;
  }
  return null;
}

/** 按规范全局序获取锁（先 `scope:__supersedes_root__`，再 `note:<noteId>`），避免作用域与笔记键碰撞或死锁。 */
async function withScopedNoteLock<T>(
  host: GraphServiceHost,
  realRoot: string,
  noteId: string,
  withScopeLock: boolean,
  fn: (lease: { isValid: () => boolean }, hasScopeLock: boolean) => Promise<T>,
): Promise<T> {
  if (withScopeLock) {
    return host.withNoteLock(realRoot, 'scope:__supersedes_root__', scopeLease =>
      host.withNoteLock(realRoot, `note:${noteId}`, noteLease =>
        fn({ isValid: () => scopeLease.isValid() && noteLease.isValid() }, true),
      ),
    );
  }
  return host.withNoteLock(realRoot, `note:${noteId}`, noteLease => fn(noteLease, false));
}

function indexedNoteDeclaresSupersedes(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  noteId: string,
): boolean {
  const row = host.store.db
    .prepare(
      `SELECT meta_json
       FROM workbench_knowledge_files
       WHERE repo_key = ? AND line_ref = ? AND kind = 'note'
         AND json_valid(meta_json) = 1
         AND json_extract(meta_json, '$.noteId') = ?
       LIMIT 1`,
    )
    .get(repoKey, lineRef, noteId) as { meta_json: string } | undefined;
  if (!row) return false;
  const meta = parseMetaJson(row.meta_json);
  return typeof meta['supersedes'] === 'string' && meta['supersedes'].trim().length > 0;
}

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
    const anchor = parseAnchorInput(input.anchor);
    if (!anchor) {
      return {
        status: 'rejected',
        reason: 'invalid anchor; expected module:<id>, interface:<mod>/<iface>, file:<path>, or edge:<source>:...',
      };
    }

    let parsedExtraAnchors: NoteAnchorV1[] | undefined;
    if (input.extraAnchors !== undefined) {
      parsedExtraAnchors = [];
      for (const rawExtra of input.extraAnchors) {
        const parsed = parseAnchorInput(rawExtra);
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

    if (input.docOrder !== undefined) {
      if (typeof input.docOrder !== 'number' || !Number.isSafeInteger(input.docOrder) || input.docOrder < 0) {
        return { status: 'rejected', reason: 'docOrder must be a non-negative safe integer' };
      }
    }

    if (input.basisPolicy !== undefined) {
      if (input.basisPolicy !== 'content' && input.basisPolicy !== 'export-contract') {
        return { status: 'rejected', reason: 'basisPolicy must be "content" or "export-contract"' };
      }
    }

    let parsedSteps: NoteFlowStepV1[] | undefined;
    if (input.steps !== undefined) {
      const stepRes = normalizeAndValidateFlowSteps(input.steps, { allowStringVia: true });
      if (!stepRes.ok) {
        return { status: 'rejected', reason: stepRes.reason };
      }
      parsedSteps = stepRes.steps;
    }

    // 默认拒绝（default-deny）：未显式绑定可信 actorRole 时一律视作 'unknown'，严禁越权写入 verified 或 supersedes。
    const actorRole = input.actorRole?.trim() || 'unknown';
    const isTrustedActor = TRUSTED_VERIFIER_ROLES.has(actorRole);
    if (!isTrustedActor) {
      if (input.trustState === 'verified') {
        return { status: 'rejected', reason: `role "${actorRole}" cannot set trustState to "verified"` };
      }
      if (input.supersedes !== undefined) {
        return { status: 'rejected', reason: `role "${actorRole}" cannot declare or clear supersedes` };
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

    const knowledgeBaseRoot = await requireNoteWriteRoot(host, realRoot);
    const noteId =
      input.noteId
      ?? `${slugify(input.topic)}-${createHash('sha1').update(`${formatAnchorString(anchor)}\0${input.topic}\0${Date.now()}`).digest('hex').slice(0, 8)}`;

    const executeLockedRecord = async (
      lease: { isValid: () => boolean },
      hasScopeLock: boolean,
    ): Promise<RecordNoteResult | '__RETRY_WITH_SCOPE__'> => {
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
      let prevDiskBytes: Uint8Array | null = null;
      let prevDiskSha: string | null = null;
      if (loc.status === 'found' && loc.diskExists) {
        const boundary = await PathBoundary.create(knowledgeBaseRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        try {
          const buf = await boundary.readRaw(loc.path, MAX_KNOWLEDGE_FILE_BYTES);
          const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          prevDiskBytes = bytes;
          prevDiskSha = gitBlobId(bytes, 'sha1');
          if (input.expectedWriteRev !== undefined && loc.row && loc.row.blob_sha !== prevDiskSha) {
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

      if (!isTrustedActor && existingNote?.supersedes !== undefined) {
        return {
          status: 'rejected',
          noteId,
          ...(loc.status === 'found' ? { path: loc.path } : {}),
          reason: `role "${actorRole}" cannot modify or clear a note with supersedes`,
        };
      }
      if (!hasScopeLock && existingNote?.supersedes !== undefined) {
        // 磁盘已有未入库 supersedes 边时回退至外层按规范顺序重获 scope:__supersedes_root__ 锁，防止反向加锁死锁。
        return '__RETRY_WITH_SCOPE__';
      }

      const bucket =
        loc.status === 'found'
          ? loc.bucket
          : input.bucket
            ? slugify(input.bucket)
            : deriveBucketForAnchor(anchor);

      // 字段级更新语义：已有 noteId 修订时，省略可选数组/字段（含 kind）保留原值，显式传 [] 才清空。
      if (existingNote?.kind === 'flow' && (existingNote.steps?.length ?? 0) > 0 && input.kind !== undefined && input.kind !== 'flow') {
        return {
          status: 'rejected',
          noteId,
          reason: 'cannot change kind away from "flow" while note still carries steps',
        };
      }
      const kind: NoteKindV1 = input.kind ?? existingNote?.kind ?? 'understanding';
      if (parsedSteps !== undefined && kind !== 'flow') {
        return {
          status: 'rejected',
          noteId,
          reason: 'steps is only allowed when kind is "flow"',
        };
      }
      const extraAnchors = parsedExtraAnchors ?? existingNote?.extraAnchors ?? [];
      const basisFiles = explicitBasisFiles ?? existingNote?.basisFiles ?? [];
      if (anchor.kind === 'edge' && anchor.source === 'dynamic' && basisFiles.length === 0) {
        return {
          status: 'rejected',
          noteId,
          reason: 'dynamic edge anchor requires non-empty basisPaths',
        };
      }

      const supersedes = isTrustedActor
        ? (input.supersedes !== undefined ? input.supersedes.trim() || undefined : existingNote?.supersedes)
        : undefined;
      if (supersedes !== undefined) {
        const chainErr = await validateSupersedesChainOnDisk(
          host,
          realRoot,
          repoKey,
          lineRef,
          noteId,
          supersedes,
        );
        if (chainErr !== null) {
          return { status: 'rejected', noteId, reason: chainErr };
        }
      }

      // 可信闭包的 actorRole 强制覆盖模型传入的 updatedBy；修订既有笔记省略 trustState 时，仅当实质内容零改动且已核验基线匹配时才保留 verified。
      const updatedBy = actorRole !== 'unknown' ? actorRole : (input.updatedBy?.trim() || undefined);
      const docOrder = input.docOrder !== undefined ? input.docOrder : existingNote?.docOrder;
      const basisPolicy: NoteBasisPolicy | undefined =
        input.basisPolicy !== undefined ? input.basisPolicy : existingNote?.basisPolicy;
      const steps: ReadonlyArray<NoteFlowStepV1> | undefined =
        kind === 'flow' ? (parsedSteps ?? existingNote?.steps) : undefined;
      const normalizedTopic = input.topic.trim();
      const normalizedConclusion = input.conclusion.trim();
      const existingMeta = loc.status === 'found' && loc.row ? parseMetaJson(loc.row.meta_json) : null;
      const substantiveChanged = existingNote
        ? hasSubstantiveNoteChange(existingNote, {
            anchor,
            extraAnchors,
            kind,
            topic: normalizedTopic,
            conclusion: normalizedConclusion,
            body: input.body,
            basisFiles,
            ...(basisPolicy !== undefined ? { basisPolicy } : {}),
            ...(steps !== undefined ? { steps } : {}),
            ...(supersedes !== undefined ? { supersedes } : {}),
          })
        : true;
      const canPreserveExistingVerified =
        !substantiveChanged
        && loc.status === 'found'
        && loc.row !== undefined
        && loc.row.verify_state !== 'needs_verification'
        && typeof existingMeta?.['verifiedBlobSha'] === 'string'
        && existingMeta['verifiedBlobSha'] === loc.row.blob_sha
        && prevDiskSha !== null
        && loc.row.blob_sha === prevDiskSha;
      const updatedAt = new Date().toISOString();

      const isMetadataPreserveEdit =
        existingNote !== null
        && !substantiveChanged
        && input.trustState === undefined;

      const prefetchedDigests = new Map<string, Record<string, string>>();
      const liveSigCache = new Map<string, FileSymbolSignatureMapResult | null>();
      const basisCheck = await computeBasisHashes(realRoot, basisFiles, {
        onFileBytes: (bp, basisBytes, sha1) => {
          // 在流式读取回调内就地提取摘要/签名，随即释放原始 Uint8Array 缓冲，避免整组依据文件驻留内存。
          if (isMetadataPreserveEdit && existingNote) {
            if (
              existingNote.basisPolicy === 'export-contract'
              && typeof existingNote.basisHashes?.[bp] === 'string'
              && existingNote.basisHashes[bp] !== sha1
            ) {
              try {
                liveSigCache.set(bp, computeSymbolSignatureMapFromBytes(bp, basisBytes));
              } catch {
                liveSigCache.set(bp, null);
              }
            }
          } else {
            prefetchedDigests.set(bp, computeBasisSymbolDigestsFromStream(bp, basisBytes) ?? {});
          }
        },
      });
      if (basisCheck.errors.length > 0) {
        return {
          status: 'rejected',
          noteId,
          reason: `inaccessible basis path(s): ${basisCheck.errors.map(e => `${e.path}(${e.reason})`).join(', ')}`,
        };
      }

      let evaluatedPreserve: Awaited<ReturnType<typeof evaluateNoteBasisFreshness>> | null = null;
      if (isMetadataPreserveEdit && existingNote) {
        const locRow = loc.status === 'found' ? loc.row : undefined;
        evaluatedPreserve = await evaluateNoteBasisFreshness({
          basisFiles,
          basisHashes: existingNote.basisHashes ?? {},
          basisSymbolDigests: existingNote.basisSymbolDigests ?? {},
          ...(existingNote.basisPolicy ? { basisPolicy: existingNote.basisPolicy } : {}),
          liveBasis: basisCheck,
          existingReasons: extractVerifyReasons(
            existingMeta ?? {},
            (locRow?.verify_state as VerifyState) ?? null,
            (locRow?.verify_reason as VerifyReason) ?? null,
          ),
          resolveLiveSymbolMap: async relPath => liveSigCache.get(relPath) ?? null,
        });
      }

      const basisStillCleanOnPreserve = evaluatedPreserve !== null && evaluatedPreserve.verifyState === null;
      const trustState: NoteTrustState | undefined = isTrustedActor
        ? (input.trustState !== undefined
            ? input.trustState
            : existingNote?.trustState === 'verified'
              ? (isMetadataPreserveEdit && canPreserveExistingVerified && basisStillCleanOnPreserve ? 'verified' : 'observed')
              : existingNote?.trustState)
        : 'observed';
      const verifiedBy: string | undefined =
        isTrustedActor && trustState === 'verified'
          ? (input.trustState === 'verified' ? actorRole : (existingNote?.verifiedBy ?? actorRole))
          : undefined;

      // 仅做 docOrder 等非实质性元信息修订时（无论当前是否已标 needs_verification），始终保留原 basisHashes/basisSymbolDigests；
      // 严禁把已变更（甚至含 implOnly）的最新字节静默重新封签进基线。
      const noteBasisHashes: Record<string, string> = isMetadataPreserveEdit && existingNote
        ? (existingNote.basisHashes ?? {})
        : basisCheck.hashes;
      const basisSymbolDigests: Record<string, Record<string, string>> = isMetadataPreserveEdit && existingNote
        ? (existingNote.basisSymbolDigests ?? {})
        : await computeBasisSymbolDigests(host.getCodeAnalysis(), realRoot, basisFiles, {
            prefetchedDigests,
          });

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
        ...(verifiedBy !== undefined ? { verifiedBy } : {}),
        updatedAt,
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(docOrder !== undefined ? { docOrder } : {}),
        ...(basisPolicy !== undefined ? { basisPolicy } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(Object.keys(noteBasisHashes).length > 0 ? { basisHashes: noteBasisHashes } : {}),
        ...(Object.keys(basisSymbolDigests).length > 0 ? { basisSymbolDigests } : {}),
        body: input.body,
      };
      const bytes = encodeNoteFile(decodedNote);
      const blobSha = gitBlobId(bytes, 'sha1');

      const pendingReasons: PendingVerifyReason[] = [];
      if (isMetadataPreserveEdit && evaluatedPreserve !== null) {
        for (const r of evaluatedPreserve.verifyReasons) {
          pendingReasons.push(r);
        }
      } else if (basisCheck.missing.length > 0) {
        pendingReasons.push('basis_missing');
      }
      const projected = projectVerifyState(pendingReasons);
      const verifiedBlobSha =
        isTrustedActor && trustState === 'verified' ? blobSha : undefined;
      const meta = buildNoteMeta(
        decodedNote,
        noteBasisHashes,
        projected.verifyReasons,
        isMetadataPreserveEdit && evaluatedPreserve !== null ? evaluatedPreserve.implOnlyChangedPaths : undefined,
        verifiedBlobSha,
      );

      // 先校验 SQLite 当前完整行标识、锁租约及目标磁盘未被外部篡改，再原子落盘并提交 CAS 更新。
      const existingRow = loc.status === 'found' ? loc.row : undefined;
      const prevDbIdentity: DbRowIdentity = existingRow
        ? {
            docId: Number(existingRow.doc_id),
            writeRev: Number(existingRow.write_rev),
            blobSha: existingRow.blob_sha,
          }
        : null;
      const preRow = existingRow
        ? (host.store.db
            .prepare('SELECT doc_id, write_rev, blob_sha FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, relPath) as { doc_id: number | bigint; write_rev: number; blob_sha: string } | undefined)
        : undefined;
      if (existingRow && !matchesDbRowIdentity(preRow, prevDbIdentity)) {
        return {
          status: 'conflict',
          noteId,
          path: relPath,
          reason: `concurrent SQLite write detected before writing "${relPath}"`,
        };
      }
      if (!lease.isValid()) {
        return {
          status: 'conflict',
          noteId,
          path: relPath,
          reason: `note lock lease lost before writing "${relPath}"`,
        };
      }
      if ((await verifyDiskUnchangedBeforeReplace(knowledgeBaseRoot, relPath, prevDiskSha)) !== 'ok') {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `external-disk-race:${relPath}`);
        return {
          status: 'conflict',
          noteId,
          path: relPath,
          reason: `external disk modification detected on "${relPath}" before writing`,
        };
      }

      await writeFileAtomicUnderRoot(knowledgeBaseRoot, relPath, bytes);

      let committedWriteRev = 1;
      try {
        committedWriteRev = host.store.atomic(() => {
          if (!lease.isValid()) {
            throw new Error('__LEASE_LOST__');
          }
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
        const isLeaseLost = !lease.isValid() || (error instanceof Error && error.message === '__LEASE_LOST__');
        const rollbackOutcome = await safeConditionalDiskRollback(
          host,
          realRoot,
          knowledgeBaseRoot,
          repoKey,
          lineRef,
          relPath,
          blobSha,
          prevDiskBytes,
          prevDbIdentity,
          lease,
        );
        if (isLeaseLost || rollbackOutcome === 'reconcile_conflict' || (error instanceof Error && error.message === '__CAS_CONFLICT__')) {
          return {
            status: 'conflict',
            noteId,
            path: relPath,
            reason: isLeaseLost
              ? `note lock lease lost during commit for "${relPath}"`
              : `concurrent SQLite write_rev mismatch during commit for "${relPath}"`,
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
    };

    const initialScopeNeeded =
      input.supersedes !== undefined || indexedNoteDeclaresSupersedes(host, repoKey, lineRef, noteId);
    const firstAttempt = await withScopedNoteLock(host, realRoot, noteId, initialScopeNeeded, executeLockedRecord);
    if (firstAttempt !== '__RETRY_WITH_SCOPE__') {
      return firstAttempt;
    }
    const retryAttempt = await withScopedNoteLock(host, realRoot, noteId, true, executeLockedRecord);
    if (retryAttempt === '__RETRY_WITH_SCOPE__') {
      return {
        status: 'conflict',
        noteId,
        reason: `supersedes lock retry failed for "${noteId}"`,
      };
    }
    return retryAttempt;
  }

  /**
   * 核验笔记与其 `basisFiles` 对齐：使用每笔记锁 + write_rev CAS 防止覆盖并发更新；
   * 缺依据或不可读时拒绝清除脏标；齐全时将 refreshed `basisHashes` 与 `verified` 写回笔记文件。
   */
export async function runVerifyNote(
  host: GraphServiceHost,
  workspaceRoot: string,
  noteId: string,
  opts: VerifyNoteOptions = {},
): Promise<VerifyNoteResult> {
    const actorRole = opts.actorRole?.trim() || 'unknown';
    if (!TRUSTED_VERIFIER_ROLES.has(actorRole)) {
      return {
        status: 'rejected',
        noteId: noteId.trim(),
        reason: `role "${actorRole}" is not permitted to verify notes`,
      };
    }
    const trimmedId = noteId.trim();
    if (!trimmedId || !isSafeNoteIdSegment(trimmedId)) {
      return { status: 'rejected', noteId, reason: 'invalid or empty noteId' };
    }
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;

    const knowledgeBaseRoot = await requireNoteWriteRoot(host, realRoot);
    const executeLockedVerify = async (
      lease: { isValid: () => boolean },
      hasScopeLock: boolean,
    ): Promise<VerifyNoteResult | '__RETRY_WITH_SCOPE__'> => {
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

      const boundary = await PathBoundary.create(knowledgeBaseRoot, {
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
      if (opts.expectedBlobSha !== undefined && diskSha !== opts.expectedBlobSha) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `disk file "${loc.path}" blob SHA mismatch against review snapshot`,
        };
      }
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

      if (decoded.supersedes !== undefined) {
        if (!hasScopeLock) {
          return '__RETRY_WITH_SCOPE__';
        }
        const chainErr = await validateSupersedesChainOnDisk(
          host,
          realRoot,
          repoKey,
          lineRef,
          trimmedId,
          decoded.supersedes,
        );
        if (chainErr !== null) {
          return { status: 'rejected', noteId: trimmedId, path: loc.path, reason: chainErr };
        }
      }

      const prefetchedDigests = new Map<string, Record<string, string>>();
      const basisCheck = await computeBasisHashes(realRoot, decoded.basisFiles, {
        onFileBytes: (bp, basisBytes) => {
          prefetchedDigests.set(bp, computeBasisSymbolDigestsFromStream(bp, basisBytes) ?? {});
        },
      });
      if (basisCheck.errors.length > 0) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `inaccessible basis file(s): ${basisCheck.errors.map(e => `${e.path}(${e.reason})`).join(', ')}`,
        };
      }
      if (opts.expectedBasisHashes !== undefined && !basisHashesMatchExactly(opts.expectedBasisHashes, basisCheck.hashes)) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `basis files changed after review card was issued for "${loc.path}"`,
        };
      }
      if (basisCheck.missing.length > 0) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `missing basis file(s): ${basisCheck.missing.join(', ')}`,
        };
      }

      const updatedBy = opts.updatedBy?.trim() || actorRole;
      const basisSymbolDigests = await computeBasisSymbolDigests(host.getCodeAnalysis(), realRoot, decoded.basisFiles, {
        prefetchedDigests,
      });
      const now = new Date().toISOString();
      const updatedNote: NoteFileV1 = {
        ...decoded,
        trustState: 'verified',
        updatedBy,
        verifiedBy: actorRole,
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
      const meta = buildNoteMeta(updatedNote, basisCheck.hashes, [], undefined, nextBlobSha);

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
      if (!lease.isValid()) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `note lock lease lost before verifying "${loc.path}"`,
        };
      }

      const prevDbIdentity: DbRowIdentity = loc.row
        ? {
            docId: Number(loc.row.doc_id),
            writeRev: Number(loc.row.write_rev),
            blobSha: loc.row.blob_sha,
          }
        : null;
      if ((await verifyDiskUnchangedBeforeReplace(knowledgeBaseRoot, loc.path, diskSha)) !== 'ok') {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `external-disk-race:${loc.path}`);
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `external disk modification detected on "${loc.path}" before verifying`,
        };
      }
      await writeFileAtomicUnderRoot(knowledgeBaseRoot, loc.path, nextBytes);

      let committedWriteRev = 1;
      try {
        committedWriteRev = host.store.atomic(() => {
          if (!lease.isValid()) {
            throw new Error('__LEASE_LOST__');
          }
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
        const isLeaseLost = !lease.isValid() || (error instanceof Error && error.message === '__LEASE_LOST__');
        const rollbackOutcome = await safeConditionalDiskRollback(
          host,
          realRoot,
          knowledgeBaseRoot,
          repoKey,
          lineRef,
          loc.path,
          nextBlobSha,
          bytes,
          prevDbIdentity,
          lease,
        );
        if (isLeaseLost || rollbackOutcome === 'reconcile_conflict' || (error instanceof Error && error.message === '__CAS_CONFLICT__')) {
          return {
            status: 'conflict',
            noteId: trimmedId,
            path: loc.path,
            reason: isLeaseLost
              ? `note lock lease lost during verifyNote for "${loc.path}"`
              : `write_rev CAS failed during verifyNote for "${loc.path}"`,
          };
        }
        throw error;
      }

      host.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: host.probeFn }),
      );

      return { status: 'verified', noteId: trimmedId, path: loc.path, blobSha: nextBlobSha, writeRev: committedWriteRev };
    };

    const initialVerifyScope = indexedNoteDeclaresSupersedes(host, repoKey, lineRef, trimmedId);
    const firstVerify = await withScopedNoteLock(host, realRoot, trimmedId, initialVerifyScope, executeLockedVerify);
    if (firstVerify !== '__RETRY_WITH_SCOPE__') {
      return firstVerify;
    }
    const retryVerify = await withScopedNoteLock(host, realRoot, trimmedId, true, executeLockedVerify);
    if (retryVerify === '__RETRY_WITH_SCOPE__') {
      return {
        status: 'conflict',
        noteId: trimmedId,
        reason: `supersedes lock retry failed during verifyNote for "${trimmedId}"`,
      };
    }
    return retryVerify;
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

    // 与 recordNote/verifyNote 共用全局 scope:__supersedes_root__ -> note:<noteId> 规范锁序，并拦截仍被 supersedes 引用的目标归档。
    const knowledgeBaseRoot = await requireNoteWriteRoot(host, realRoot);
    return withScopedNoteLock(host, realRoot, trimmedId, true, async lease => {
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

      // 检查索引与工作区磁盘是否存在仍引用该笔记的 supersedes 声明，阻止制造悬空替代链。
      const indexedReferer = listSupersedesProjection(host, repoKey, lineRef).find(
        n => n.noteId !== trimmedId && n.supersedes === trimmedId,
      );
      if (indexedReferer) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `cannot archive note "${trimmedId}" while note "${indexedReferer.noteId}" supersedes it`,
        };
      }
      const scannedNotes = await host.scanKnowledgeFiles(realRoot, { includeNotes: true });
      if (
        !scannedNotes.coverage.root
        || !scannedNotes.coverage.notes
        || scannedNotes.coverage.incompleteNoteBuckets.size > 0
        || scannedNotes.readErrors.size > 0
      ) {
        return {
          status: 'rejected',
          noteId: trimmedId,
          path: loc.path,
          reason: `cannot archive note "${trimmedId}": incomplete note directory coverage or unreadable note files`,
        };
      }
      for (const file of scannedNotes.files) {
        if (file.kind !== 'note') continue;
        // 先解码再判定是否为自身：防止损坏的待归档目标笔记绕过解码守卫。
        const decodedOther = decodeNoteFile(file.relPath, file.bytes);
        if (typeof decodedOther === 'string') {
          return {
            status: 'rejected',
            noteId: trimmedId,
            path: loc.path,
            reason: `cannot archive note "${trimmedId}": undecodable note "${file.relPath}" may reference it`,
          };
        }
        if (file.relPath === loc.path || decodedOther.id === trimmedId) continue;
        if (decodedOther.supersedes === trimmedId) {
          return {
            status: 'rejected',
            noteId: trimmedId,
            path: loc.path,
            reason: `cannot archive note "${trimmedId}" while disk note "${decodedOther.id}" supersedes it`,
          };
        }
      }

      if (loc.row && loc.diskExists) {
        const boundary = await PathBoundary.create(knowledgeBaseRoot, {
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

      if (!lease.isValid()) {
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `note lock lease lost before archiving "${loc.path}"`,
        };
      }

      if (loc.row) {
        let outcome: 'deleted' | 'cas_conflict' | 'lease_lost' = 'cas_conflict';
        try {
          const deleted = host.store.atomic(() => {
            if (!lease.isValid()) {
              throw new Error('__LEASE_LOST__');
            }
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
          outcome = deleted ? 'deleted' : 'cas_conflict';
        } catch (error) {
          if (error instanceof Error && error.message === '__LEASE_LOST__') {
            outcome = 'lease_lost';
          } else {
            throw error;
          }
        }
        if (outcome !== 'deleted') {
          return {
            status: 'conflict',
            noteId: trimmedId,
            path: loc.path,
            reason:
              outcome === 'lease_lost'
                ? `note lock lease lost during archiveNote of "${loc.path}"`
                : `concurrent modification prevented archive of "${loc.path}"`,
          };
        }
      }

      if (!lease.isValid()) {
        host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, `archive-lease-lost:${loc.path}`);
        return {
          status: 'conflict',
          noteId: trimmedId,
          path: loc.path,
          reason: `note lock lease lost before unlinking "${loc.path}"`,
        };
      }

      const { target } = await resolveContainment(knowledgeBaseRoot, loc.path);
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

