/**
 * `@dsh-workbench/workbench-graph` 核心门面服务：
 * 持有 SQLite Store、Reconcile 调度器与上下文投影绑定，将各领域操作委托至专用子模块。
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, lstatSync, rmdirSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { CodeAnalysisService, type FreshnessMode } from '@dsh-workbench/code-analysis';
import { parseStoredAnchor, type SnapshotAnchors, type WorkspaceAnchor } from './anchor.js';
import { runBootstrapArchitecture, runDeepenArchitecture } from './architecture-bootstrap.js';
import { runCompareArchitecture, runLoadArchitecture, runWriteArchitecture, runWriteModule } from './architecture-ops.js';
import {
  createWorkbenchContextProvider,
  type ContextProjectionBackend,
  type KnowledgeMemorySource,
  type NoteDigestProjectionRow,
  type RoleContextBinding,
  type RoleContextProvider,
  type StaleKnowledgeProjectionRow,
} from './context-projection.js';
import { isTrackedKnowledgePath, probeGitStatusV2 } from './git-probe.js';
import {
  ensureKnowledgeBaseRootReady,
  migrateKnowledgeStorage,
  parseKnowledgeStorageMode,
  resolveKnowledgeStorage,
  type KnowledgeStorageMode,
  type MigrateKnowledgeOptions,
  type MigrateKnowledgeResult,
  type ResolvedKnowledgeStorage,
} from './knowledge-storage.js';
import { DerivedWorkbenchIndex, deleteDerivedIndexFiles, resolveDerivedIndexPath } from './derived-index.js';
import { loadSqlBuiltinSlicePage, sqlScopeRevision } from './projection-sql.js';
import { inSqliteReadSnapshot } from './sqlite-hash.js';
import {
  captureWorkspaceSnapshotWindow,
  hasIndexedKnowledgeRows,
  listIndexedNotes as runListIndexedNotes,
  listNotesByAnchors as runListNotesByAnchors,
  listNotesLinkedToFile as runListNotesLinkedToFile,
  listNotesLinkedToModule as runListNotesLinkedToModule,
  listRegisteredBasisFiles,
  listStaleRows as runListStaleRows,
  loadCatalogFromSqlCache as runLoadCatalogFromSqlCache,
  persistObservedFileGraphSnapshot,
  resolveUniqueNoteLocation as runResolveUniqueNoteLocation,
  scanKnowledgeFiles as runScanKnowledgeFiles,
  upsertCleanKnowledgeRow as runUpsertCleanKnowledgeRow,
  upsertKnowledgeAndSyncFts as runUpsertKnowledgeAndSyncFts,
} from './knowledge-store-ops.js';
import { runGetStaleSummary, runGetStaleSummarySync, runLintKnowledge } from './lint-ops.js';
import { hasDecodeError, parseMetaJson, repoKeyFor, unicodeCaseFold } from './note-helpers.js';
import { runArchiveNote, runRecordNote, runVerifyNote } from './note-ops.js';
import { runFind, runLook } from './query-ops.js';
import {
  runClearWorktreeOverlay,
  runDetectOverlayCollisions,
  runListSharedContractNotes,
  runListSharedContractsForProjection,
  runListWorktreeOverlays,
  runProjectWorktreeOverlay,
  runPublishSharedContractNote,
} from './overlay-ops.js';
import {
  BUILTIN_FTS_MEMORY_SOURCE_ID,
  createFtsKnowledgeMemorySource,
  createHybridRrfMemorySource,
  type BuiltinFtsMemorySourceOptions,
  type HybridRrfMemorySourceOptions,
} from './memory-source.js';
import { runRecordEpicReflection, type EpicReflectionInput } from './reflection-ops.js';
import { ReconcileScheduler, type KnowledgeProbeFn } from './reconcile-scheduler.js';
import { runReconcile } from './reconcile-ops.js';
import {
  runBuildScribeInvalidationBatch,
  runDetectSuspectNotes,
  type DetectSuspectNotesOptions,
} from './scribe-invalidation.js';
import { runCheckSemanticLinks, runListSemanticFlows, runListSemanticLinks } from './semantic-links-ops.js';
import { noteRefFromFilePath, type ArchitectureFileV1, type ModuleFileV1, type NoteFileV1 } from './codec.js';
import type { KnowledgeDriftReport, KnowledgeLintOptions } from './doc-linter.js';
import type { WorkbenchSqlStore } from './schema.js';
import type {
  ArchiveNoteResult, BootstrapArchitectureOptions, BootstrapArchitectureResult, CompareArchitectureResult,
  DeepenArchitectureOptions, DeepenArchitectureResult, GraphFindFormat, GraphFindResult, GraphLookResult,
  GraphLookView, GraphServiceHost, GraphTreeDirection, LoadedArchitectureCatalog, ObservedDraftEntry,
  ObservedFileGraphSnapshot, OverlayCollisionItem, OverlayCollisionKind, OverlayCollisionReport, ReconcileReport,
  ReconcileTrigger, RecordNoteInput, RecordNoteResult, ScribeInvalidationBatch, ScribeInvalidationBatchOptions,
  ScribeInvalidationTrigger, SemanticFlowRecord, SemanticLinkCheckResult, SemanticLinkRecord,
  SharedContractNoteInput, SharedContractNoteRecord, SuspectLedgerReport, SuspectNoteEntry, SuspectNoteReason,
  SymbolSignatureDeltaItem, VerifyNoteOptions, VerifyNoteResult, VerifyState, WorkbenchGraphServiceOptions, WorktreeOverlayInput,
  WorktreeOverlayRecord, WorktreeOverlaySymbolTouch,
} from './service-types.js';

export {
  CURRENT_CODEC_REV,
  KNOWLEDGE_DENIED_PREFIXES,
  MAX_KNOWLEDGE_FILE_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_SCRIBE_BATCH_BYTES,
  VERIFY_REASON_PRIORITY,
  type ArchiveNoteResult,
  type BootstrapArchitectureOptions,
  type BootstrapArchitectureResult,
  type CompareArchitectureResult,
  type DeepenArchitectureOptions,
  type DeepenArchitectureResult,
  type EffectiveNoteStatus,
  type ExistingKnowledgeRow,
  type GraphFindFormat,
  type GraphFindHit,
  type GraphFindResult,
  type GraphLookResult,
  type GraphLookView,
  type GraphServiceHost,
  type GraphTreeDirection,
  type IndexedNoteSummary,
  type KnowledgeFileRow,
  type KnowledgeScanCoverage,
  type KnowledgeScanResult,
  type LoadedArchitectureCatalog,
  type NoteRoutingCard,
  type ObservedDraftEntry,
  type ObservedFileGraphSnapshot,
  type OverlayCollisionItem,
  type OverlayCollisionKind,
  type OverlayCollisionReport,
  type PendingVerifyReason,
  type ReconcileReport,
  type ReconcileTrigger,
  type RecordNoteInput,
  type RecordNoteResult,
  type ScannedKnowledgeFile,
  type ScribeInvalidationBatch,
  type ScribeInvalidationBatchOptions,
  type ScribeInvalidationTrigger,
  type SemanticFlowRecord,
  type SemanticFlowStepRecord,
  type SemanticLinkCheckResult,
  type SemanticLinkEndpointInfo,
  type SemanticLinkRecord,
  type SemanticVerificationState,
  type SharedContractNoteInput,
  type SharedContractNoteRecord,
  type SuspectLedgerReport,
  type SuspectNoteEntry,
  type SuspectNoteReason,
  type SymbolSignatureDeltaItem,
  type VerifyNoteOptions,
  type VerifyNoteResult,
  type VerifyReason,
  type VerifyState,
  type WorkbenchGraphServiceOptions,
  type WorktreeOverlayInput,
  type WorktreeOverlayRecord,
  type WorktreeOverlaySymbolTouch,
} from './service-types.js';

const LOCK_LEASE_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5_000;
const MAX_LOCK_FILE_BYTES = 1024;
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
/** 同进程全局锁队列：确保同一进程内多个 WorkbenchGraphService 实例也按 FIFO 严格串行访问同一锁键。 */
const processNoteLocks = new Map<string, Promise<void>>();

const DIR_OPEN_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

function isProcessDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 'ESRCH';
  }
}


/**
 * 在宿主每 UID 隔离临时目录（`<tmpdir>/dsh-workbench-locks-<uid>/<repoKey>`）逐段以 `O_DIRECTORY|O_NOFOLLOW` 打开锁目录，
 * 校验归属 UID 与非常规目录，使工作区可写进程无法替换/破坏父目录。
 */
async function ensureSafeLockDirHandle(realRoot: string): Promise<{ dirFh: FileHandle; dirPath: string; uid: number | undefined }> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const hostTmpRoot = await realpath(tmpdir());
  const segments = [`dsh-workbench-locks-${uid ?? 'u'}`, repoKeyFor(realRoot)];
  let curFh = await open(hostTmpRoot, DIR_OPEN_FLAGS);
  let curPath = hostTmpRoot;
  try {
    for (const seg of segments) {
      const nextViaFd = process.platform === 'linux' ? `/proc/self/fd/${curFh.fd}/${seg}` : join(curPath, seg);
      let nextFh: FileHandle | null = null;
      try {
        nextFh = await open(nextViaFd, DIR_OPEN_FLAGS);
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
          throw err;
        }
        try {
          await mkdir(nextViaFd, { mode: 0o700 });
        } catch (mkErr) {
          if ((mkErr as { code?: unknown } | null)?.code !== 'EEXIST') {
            throw mkErr;
          }
        }
        nextFh = await open(nextViaFd, DIR_OPEN_FLAGS);
      }
      const st = await nextFh.stat();
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
        await nextFh.close().catch(() => undefined);
        throw new Error(`Unsafe host lock directory owner or type for ${join(curPath, seg)}`);
      }
      const prevFh = curFh;
      curFh = nextFh;
      curPath = join(curPath, seg);
      await prevFh.close();
    }
    const finalFh = curFh;
    return { dirFh: finalFh, dirPath: curPath, uid };
  } catch (err) {
    await curFh.close().catch(() => undefined);
    throw err;
  }
}


async function readLockMetadataSafe(lockPath: string): Promise<{
  token?: string;
  pid?: number;
  expiresAtMs?: number;
  createdAtMs?: number;
  mtimeMs: number;
  dev: number;
  ino: number;
} | null> {
  let fh;
  try {
    fh = await open(lockPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new Error(`Refusing symlinked lock file: ${lockPath}`);
    }
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular lock file: ${lockPath}`);
    }
    if (st.size > MAX_LOCK_FILE_BYTES) {
      return { mtimeMs: st.mtimeMs, dev: Number(st.dev), ino: Number(st.ino) };
    }
    const buf = Buffer.alloc(Math.max(1, Number(st.size)));
    const { bytesRead } = await fh.read(buf, 0, Number(st.size), 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    try {
      const parsed = JSON.parse(text) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          ...(typeof parsed['token'] === 'string' ? { token: parsed['token'] } : {}),
          ...(typeof parsed['pid'] === 'number' && Number.isFinite(parsed['pid']) ? { pid: parsed['pid'] } : {}),
          ...(typeof parsed['expiresAtMs'] === 'number' && Number.isFinite(parsed['expiresAtMs'])
            ? { expiresAtMs: parsed['expiresAtMs'] }
            : {}),
          ...(typeof parsed['createdAtMs'] === 'number' && Number.isFinite(parsed['createdAtMs'])
            ? { createdAtMs: parsed['createdAtMs'] }
            : {}),
          mtimeMs: st.mtimeMs,
          dev: Number(st.dev),
          ino: Number(st.ino),
        };
      }
    } catch {
      // 损坏的锁文件内容仍返回基础 stat 供过期判定。
    }
    return { mtimeMs: st.mtimeMs, dev: Number(st.dev), ino: Number(st.ino) };
  } finally {
    await fh.close();
  }
}


/**
 * 非 Linux（或跨平台回退）排他文件锁：
 * 1) 先在同目录 `O_CREAT|O_EXCL|O_NOFOLLOW` 写入完整 JSON staging 文件，再通过原子 `link(staging, lockPath)` 建锁，杜绝 0 字节竞争窗口；
 * 2) 死锁/残留坏锁回收全程在排他 `.recover` 锁保护下验证并原子交接，心跳通过写临时文件 + `rename` 刷新（严禁 `truncate(0)`）。
 */
export async function withFallbackExclOsLock<T>(
  lockPath: string,
  lockSubject: string,
  fn: (lease: { isValid: () => boolean }) => Promise<T>,
): Promise<T> {
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  const stagingPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;
  const recoverPath = `${lockPath}.recover`;

  const stageFh = await open(
    stagingPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await stageFh.writeFile(
      JSON.stringify({ token, pid: process.pid, expiresAtMs: Date.now() + LOCK_LEASE_MS }),
      'utf8',
    );
  } finally {
    await stageFh.close().catch(() => undefined);
  }

  let acquired = false;
  try {
    while (!acquired) {
      try {
        await link(stagingPath, lockPath);
        acquired = true;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== 'EEXIST') {
          throw error;
        }
        let reclaimedAndLinked = false;
        const recoverToken = `${process.pid}:${randomUUID()}`;
        const recoverStaging = `${recoverPath}.tmp.${process.pid}.${randomUUID()}`;
        try {
          const recStageFh = await open(
            recoverStaging,
            fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
            0o600,
          );
          try {
            await recStageFh.writeFile(
              JSON.stringify({ token: recoverToken, pid: process.pid, createdAtMs: Date.now() }),
              'utf8',
            );
          } finally {
            await recStageFh.close().catch(() => undefined);
          }
          try {
            await link(recoverStaging, recoverPath);
          } finally {
            await unlink(recoverStaging).catch(() => undefined);
          }

          const recStatMeta = await readLockMetadataSafe(recoverPath);
          try {
            const meta = await readLockMetadataSafe(lockPath);
            if (!meta) {
              await link(stagingPath, lockPath);
              acquired = true;
              reclaimedAndLinked = true;
            } else {
              const deadHolder =
                (meta.pid !== undefined && isProcessDead(meta.pid))
                || (meta.pid === undefined && Date.now() - meta.mtimeMs >= 50);
              if (deadHolder) {
                const curSt = await lstat(lockPath);
                if (!curSt.isSymbolicLink() && Number(curSt.dev) === meta.dev && Number(curSt.ino) === meta.ino) {
                  await unlink(lockPath);
                  await link(stagingPath, lockPath);
                  acquired = true;
                  reclaimedAndLinked = true;
                }
              }
            }
          } finally {
            const curRecMeta = await readLockMetadataSafe(recoverPath).catch(() => null);
            if (
              curRecMeta
              && recStatMeta
              && curRecMeta.token === recoverToken
              && curRecMeta.dev === recStatMeta.dev
              && curRecMeta.ino === recStatMeta.ino
            ) {
              await unlink(recoverPath).catch(() => undefined);
            }
          }
        } catch (recErr) {
          await unlink(recoverStaging).catch(() => undefined);
          const recCode = (recErr as { code?: unknown } | null)?.code;
          if (recCode === 'EEXIST') {
            const recMeta = await readLockMetadataSafe(recoverPath).catch(() => null);
            const canReclaimDeadRecover =
              recMeta !== null
              && ((recMeta.pid !== undefined && isProcessDead(recMeta.pid))
                || (recMeta.pid === undefined && Date.now() - recMeta.mtimeMs > 5_000));
            if (canReclaimDeadRecover && recMeta) {
              try {
                const curRecSt = await lstat(recoverPath);
                if (!curRecSt.isSymbolicLink() && Number(curRecSt.dev) === recMeta.dev && Number(curRecSt.ino) === recMeta.ino) {
                  const staleRecTmp = `${recoverPath}.stale.${randomUUID()}`;
                  await rename(recoverPath, staleRecTmp);
                  await unlink(staleRecTmp).catch(() => undefined);
                }
              } catch {
                // 另一竞争者已清理该死 .recover 锁。
              }
            }
          } else {
            throw recErr;
          }
        }
        if (acquired) break;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring OS note lock for ${lockSubject}`);
        }
        const jitterMs = reclaimedAndLinked ? 1 : 10 + Math.floor(Math.random() * 10);
        await new Promise(r => setTimeout(r, jitterMs));
      }
    }
  } finally {
    await unlink(stagingPath).catch(() => undefined);
  }

  let leaseValid = true;
  let released = false;
  let heartbeatInFlight: Promise<void> | null = null;
  const heartbeat = setInterval(() => {
    if (released || heartbeatInFlight) return;
    heartbeatInFlight = (async () => {
      const hbPath = `${lockPath}.hb.${process.pid}.${randomUUID()}`;
      try {
        const meta = await readLockMetadataSafe(lockPath);
        if (!meta || meta.token !== token) {
          leaseValid = false;
          return;
        }
        const hbFh = await open(
          hbPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
          0o600,
        );
        try {
          await hbFh.writeFile(
            JSON.stringify({ token, pid: process.pid, expiresAtMs: Date.now() + LOCK_LEASE_MS }),
            'utf8',
          );
        } finally {
          await hbFh.close().catch(() => undefined);
        }
        await rename(hbPath, lockPath);
      } catch {
        leaseValid = false;
      } finally {
        await unlink(hbPath).catch(() => undefined);
        heartbeatInFlight = null;
      }
    })();
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    return await fn({ isValid: () => leaseValid });
  } finally {
    released = true;
    clearInterval(heartbeat);
    if (heartbeatInFlight) {
      await Promise.resolve(heartbeatInFlight).catch(() => undefined);
    }
    try {
      const meta = await readLockMetadataSafe(lockPath);
      if (meta?.token === token) {
        await unlink(lockPath);
      }
    } catch {
      // 锁已被清理或不存在。
    }
  }
}


export class WorkbenchGraphService {
  private knowledgeMode: KnowledgeStorageMode;
  private shadowBaseDir?: string;
  private readonly store: WorkbenchSqlStore;
  private readonly resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  private ownedCodeAnalysis: CodeAnalysisService | null = null;
  private readonly defaultLineRef: string;
  private readonly defaultFreshnessMode: FreshnessMode;
  private readonly probeFn: KnowledgeProbeFn;
  private readonly scheduler: ReconcileScheduler;
  private readonly knowledgeSources = new Map<string, KnowledgeMemorySource>();
  private readonly knowledgeAnchorsByScope = new Map<string, WorkspaceAnchor>();
  // 进程内缓存经 PathBoundary 校验过的正式目录快照，供同步碰撞雷达直接复用而绝不裸读磁盘。
  private readonly verifiedCatalogCache = new Map<string, LoadedArchitectureCatalog>();
  // 可随时删除重建的派生索引库（`.workbench/local/index.sqlite` 或 `:memory:`），最多保留 16 个工作区句柄。
  private readonly derivedIndexes = new Map<string, DerivedWorkbenchIndex>();
  private readonly runReconcileBound = (
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger },
    signal?: AbortSignal,
  ) => this.reconcile(workspaceRoot, opts, signal);

  /**
   * 按工作区与锁键串行化写/核验/归档操作：
   * 进程内共享模块级 FIFO 互斥队列；跨进程通过宿主 per-UID 临时目录 `dsh-workbench-locks-<uid>/<repoKey>/<sha>.lock`
   *（Linux 下内核 `flock` 持有并校验文件句柄属主，非 Linux 走原子 staging+`link` 锁与死 PID 恢复）互斥。
   */
  private async withNoteLock<T>(
    realRoot: string,
    noteId: string,
    fn: (lease: { isValid: () => boolean }) => Promise<T>,
  ): Promise<T> {
    const lockKey = `${realRoot}\0${noteId}`;
    const prev = processNoteLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    processNoteLocks.set(lockKey, tail);
    await prev.catch(() => undefined);
    try {
      return await this.withOsNoteLock(realRoot, noteId, fn);
    } finally {
      release();
      if (processNoteLocks.get(lockKey) === tail) {
        processNoteLocks.delete(lockKey);
      }
    }
  }

  private async withOsNoteLock<T>(
    realRoot: string,
    lockSubject: string,
    fn: (lease: { isValid: () => boolean }) => Promise<T>,
  ): Promise<T> {
    const lockHash = createHash('sha256').update(lockSubject, 'utf8').digest('hex').slice(0, 24);
    const { dirFh, dirPath, uid } = await ensureSafeLockDirHandle(realRoot);
    const lockName = `${lockHash}.lock`;
    const lockPath = join(dirPath, lockName);

    if (process.platform === 'linux') {
      const lockViaFd = `/proc/self/fd/${dirFh.fd}/${lockName}`;
      let lockFh: FileHandle;
      try {
        lockFh = await open(
          lockViaFd,
          fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
          0o600,
        );
      } finally {
        await dirFh.close().catch(() => undefined);
      }
      try {
        const st = await lockFh.stat();
        if (!st.isFile() || (uid !== undefined && st.uid !== uid)) {
          throw new Error(`Refusing non-regular or untrusted note lock file: ${lockPath}`);
        }
      } catch (err) {
        await lockFh.close().catch(() => undefined);
        throw err;
      }

      const timeoutSec = Math.max(1, Math.ceil(LOCK_ACQUIRE_TIMEOUT_MS / 1000));
      const child = spawn(
        '/bin/sh',
        ['-c', `/usr/bin/flock -w ${timeoutSec} -x 3 || exit $?; printf READY\\n; IFS= read -r _`],
        { stdio: ['pipe', 'pipe', 'pipe', lockFh.fd] },
      );
      child.stdin?.on('error', () => undefined);

      let leaseValid = true;
      let released = false;
      const exitPromise = new Promise<void>(resolveExit => {
        child.once('exit', () => {
          if (!released) {
            leaseValid = false;
          }
          resolveExit();
        });
        child.once('error', () => {
          if (!released) {
            leaseValid = false;
          }
          resolveExit();
        });
      });

      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          let out = '';
          let errOut = '';
          let settled = false;
          const finishErr = (reason: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            child.kill('SIGKILL');
            rejectReady(new Error(reason));
          };
          const watchdog = setTimeout(() => {
            finishErr(`Timed out acquiring OS note lock for ${lockSubject}`);
          }, LOCK_ACQUIRE_TIMEOUT_MS + 1000);
          watchdog.unref?.();

          child.stdout?.on('data', chunk => {
            out += String(chunk);
            if (!settled && out.includes('READY')) {
              settled = true;
              clearTimeout(watchdog);
              resolveReady();
            }
          });
          child.stderr?.on('data', chunk => {
            errOut += String(chunk);
          });
          child.once('error', err => {
            finishErr(`Failed to spawn flock for ${lockSubject}: ${err instanceof Error ? err.message : String(err)}`);
          });
          child.once('exit', code => {
            if (!settled) {
              finishErr(
                code === 1
                  ? `Timed out acquiring OS note lock for ${lockSubject}`
                  : `flock exited (${String(code)}) before acquiring ${lockSubject}: ${errOut.trim()}`,
              );
            }
          });
        });
        } catch (err) {
          await exitPromise.catch(() => undefined);
          await lockFh.close().catch(() => undefined);
          throw err;
        }

        // 在 fn() 期间父进程保留 lockFh 打开，直到 finally 中 flock 子进程退出后再关闭以立即释放内核排他锁。
        try {
          return await fn({ isValid: () => leaseValid });
        } finally {
          released = true;
          try {
            child.stdin?.write('\n');
            child.stdin?.end();
          } catch {
            // 忽略已退出子进程管道关闭。
          }
          let timedOut = false;
          await Promise.race([
            exitPromise,
            new Promise<void>(resolveTimeout => {
              const t = setTimeout(() => {
                timedOut = true;
                child.kill('SIGKILL');
                resolveTimeout();
              }, 500);
              t.unref?.();
            }),
          ]);
          if (timedOut) {
            await exitPromise.catch(() => undefined);
          }
          await lockFh.close().catch(() => undefined);
        }
      }

      await dirFh.close().catch(() => undefined);
      return withFallbackExclOsLock(lockPath, lockSubject, fn);
    }

  private isNoteLocked(realRoot: string, noteId: string): boolean {
    return (
      processNoteLocks.has(`${realRoot}\0note:${noteId}`)
      || processNoteLocks.has(`${realRoot}\0scope:__supersedes_root__`)
    );
  }

  /** 联合检索 SQLite 与磁盘 `.workbench/notes/<bucket>/<noteId>.md`，唯一解析并拦截同名多副本冲突。 */

  constructor(options: WorkbenchGraphServiceOptions) {
    this.knowledgeMode = options.knowledgeMode ?? parseKnowledgeStorageMode(process.env.DSH_WORKBENCH_KNOWLEDGE_MODE) ?? 'repo';
    this.shadowBaseDir = options.shadowBaseDir;
    this.store = options.store;
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.defaultLineRef = options.defaultLineRef ?? 'main';
    this.defaultFreshnessMode = options.defaultFreshnessMode ?? 'hybrid';
    this.probeFn = options.probeFn ?? probeGitStatusV2;
    this.scheduler = new ReconcileScheduler({
      probeFn: this.probeFn,
      getRegisteredBasisFiles: (repoKey, lineRef) => listRegisteredBasisFiles(this.store, repoKey, lineRef),
    });
  }

  /** 注册可插拔领域知识 / 项目记忆只读源（按唯一 id 管理，返回幂等注销函数）。 */
  registerKnowledgeSource(source: KnowledgeMemorySource): () => void {
    const id = source.id.trim();
    if (!id) {
      throw new Error('KnowledgeMemorySource id must be a non-empty string');
    }
    if (this.knowledgeSources.has(id)) {
      throw new Error(`Duplicate KnowledgeMemorySource id: ${id}`);
    }
    this.knowledgeSources.set(id, source);
    return () => {
      if (this.knowledgeSources.get(id) === source) {
        this.knowledgeSources.delete(id);
      }
    };
  }

  listKnowledgeSources(): readonly KnowledgeMemorySource[] {
    return [...this.knowledgeSources.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 注册基于已有 SQLite FTS5（`workbench_notes_fts`）的内置项目记忆只读源（严格排除 Reviewer）。 */
  enableBuiltinFtsMemorySource(opts: BuiltinFtsMemorySourceOptions = {}): () => void {
    const id = opts.id?.trim() || BUILTIN_FTS_MEMORY_SOURCE_ID;
    const existing = this.knowledgeSources.get(id);
    if (existing) {
      return () => {
        if (this.knowledgeSources.get(id) === existing) {
          this.knowledgeSources.delete(id);
        }
      };
    }
    return this.registerKnowledgeSource(createFtsKnowledgeMemorySource(this.store, opts));
  }

  /** 将内置 FTS 记忆源与外部向量/语义检索适配器经 RRF 融合并注册到投影后端（严禁向 Reviewer 暴露）。 */
  registerHybridMemorySources(
    externalSources: readonly KnowledgeMemorySource[],
    opts: HybridRrfMemorySourceOptions & { ftsOptions?: BuiltinFtsMemorySourceOptions } = {},
  ): () => void {
    const ftsSource = createFtsKnowledgeMemorySource(this.store, opts.ftsOptions);
    const hybrid = createHybridRrfMemorySource([ftsSource, ...externalSources], opts);
    if (this.knowledgeSources.has(hybrid.id)) {
      this.knowledgeSources.delete(hybrid.id);
    }
    return this.registerKnowledgeSource(hybrid);
  }

  /** 为指定 Role 作用域创建与存储解耦的只读上下文投影器（供 M3 roles-epic 消费）。 */
  createRoleContextProvider(binding: RoleContextBinding): RoleContextProvider {
    const backend: ContextProjectionBackend = {
      defaultLineRef: this.defaultLineRef,
      loadArchitectureForProjection: (workspaceRoot, _lineRef, signal) =>
        this.loadArchitecture(workspaceRoot, signal),
      listStaleKnowledgeForProjection: (repoKey, lineRef): readonly StaleKnowledgeProjectionRow[] => {
        const rows = this.store.db
          .prepare(
            `SELECT path, kind, blob_sha, verify_state, verify_reason
             FROM workbench_knowledge_files
             WHERE repo_key = ? AND line_ref = ? AND verify_state = 'needs_verification'
             ORDER BY path ASC`,
          )
          .all(repoKey, lineRef) as Array<{
            path: string;
            kind: string;
            blob_sha: string;
            verify_state: VerifyState;
            verify_reason: string | null;
          }>;
        return rows.map(r => ({
          path: r.path,
          kind: r.kind,
          blobSha: r.blob_sha,
          verifyState: r.verify_state,
          verifyReason: r.verify_reason,
        }));
      },
      listNotesForProjection: (repoKey, lineRef, query): readonly NoteDigestProjectionRow[] => {
        const rows = this.store.db
          .prepare(
            `SELECT kf.path, kf.blob_sha, kf.verify_state, kf.meta_json, kf.entity_id,
                    COALESCE(f.topic, '') AS fts_topic,
                    COALESCE(f.conclusion, '') AS fts_conclusion
             FROM workbench_knowledge_files kf
             LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
             ORDER BY kf.path ASC`,
          )
          .all(repoKey, lineRef) as Array<{
            path: string;
            blob_sha: string;
            verify_state: VerifyState;
            meta_json: string;
            entity_id: string | null;
            fts_topic: string;
            fts_conclusion: string;
          }>;
        const q = query === undefined ? '' : unicodeCaseFold(query.trim());
        const out: NoteDigestProjectionRow[] = [];
        for (const r of rows) {
          const meta = parseMetaJson(r.meta_json);
          if (hasDecodeError(meta)) continue;
          const noteId = r.entity_id ?? noteRefFromFilePath(r.path)?.noteId ?? r.path;
          const topic = r.fts_topic || (typeof meta['topic'] === 'string' && meta['topic'].length > 0 ? meta['topic'] : noteId);
          const conclusion = r.fts_conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
          if (q.length > 0) {
            const hay = unicodeCaseFold(`${noteId}\0${topic}\0${conclusion}\0${r.path}`);
            if (!hay.includes(q)) continue;
          }
          out.push({
            noteId,
            path: r.path,
            blobSha: r.blob_sha,
            topic,
            conclusion,
            verifyState: r.verify_state,
          });
        }
        return out;
      },
      listSharedContractsForProjection: (repoKey, lineRef, query): readonly SharedContractNoteRecord[] =>
        runListSharedContractsForProjection(this.asHost(), repoKey, lineRef, query),
      listKnowledgeSources: () => this.listKnowledgeSources(),
      loadBuiltinSliceRevision: (repoKey, lineRef, slice) =>
        inSqliteReadSnapshot(this.store.db, () => sqlScopeRevision(this.store, repoKey, lineRef, slice, this.defaultLineRef)),
      loadBuiltinSlicePage: (repoKey, lineRef, slice, query, itemIndex, charOffset, budgetBytes) =>
        inSqliteReadSnapshot(this.store.db, () => loadSqlBuiltinSlicePage(this.store, repoKey, lineRef, this.defaultLineRef, slice, query, itemIndex, charOffset, budgetBytes)),
    };
    return createWorkbenchContextProvider(backend, binding);
  }

  /** 读取最近一次持久化架构快照的锚点；旧格式快照缺锚点时安全返回 null。 */
  async getLatestArchSnapshotAnchors(workspaceRoot: string): Promise<SnapshotAnchors | null> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const row = this.store.db
      .prepare(
        `SELECT summary_json
         FROM workbench_arch_snapshots
         WHERE repo_key = ? AND kind = 'formal_diff'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(repoKey) as { summary_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.summary_json) as Record<string, unknown>;
      const anchors = parsed['anchors'];
      if (!anchors || typeof anchors !== 'object' || Array.isArray(anchors)) return null;
      const rec = anchors as Record<string, unknown>;
      const ws = parseStoredAnchor(rec['workspace']);
      const kb = parseStoredAnchor(rec['knowledge']);
      if (!ws || !kb) return null;
      return { workspace: ws, knowledge: kb };
    } catch {
      return null;
    }
  }

  getSqlStore(): WorkbenchSqlStore {
    return this.store;
  }

  getScheduler(): ReconcileScheduler {
    return this.scheduler;
  }

  /** 判断写工具涉及的路径是否命中 `.workbench/`、已注册 `basisFiles` 或覆盖其目录前缀，冷库或无法解析时返回 `unknown`。 */
  async isRelevantWriteTarget(
    workspaceRoot: string,
    rawPaths: readonly string[],
    opts: { lineRef?: string; cwd?: string } = {},
  ): Promise<'matched' | 'unmatched' | 'unknown'> {
    if (rawPaths.length === 0) return 'unknown';

    const resolvedWorkspaceRoot = resolve(workspaceRoot);
    const realRoot = await realpath(resolvedWorkspaceRoot);
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;

    const rawBaseDir = opts.cwd && opts.cwd.trim().length > 0
      ? resolve(resolvedWorkspaceRoot, opts.cwd.trim().replace(/\\/g, '/'))
      : resolvedWorkspaceRoot;
    const realBaseDir = opts.cwd && opts.cwd.trim().length > 0
      ? await realpath(rawBaseDir).catch(() => resolve(realRoot, opts.cwd!.trim().replace(/\\/g, '/')))
      : realRoot;

    const extractContainedRel = (absPath: string, rootDir: string): string | null => {
      if (absPath === rootDir) return '.';
      if (absPath.startsWith(rootDir + sep)) {
        const rel = absPath.slice(rootDir.length + 1).split(sep).join('/').replace(/\/+$/, '');
        return rel.length > 0 ? rel : '.';
      }
      return null;
    };

    const resolveTargetCandidates = async (raw: string): Promise<{ candidates: string[]; valid: boolean }> => {
      if (typeof raw !== 'string') return { candidates: [], valid: false };
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.includes('\0')) return { candidates: [], valid: false };
      const slashPath = trimmed.replace(/\\/g, '/');
      const candidates = new Set<string>();

      const absFromReal = resolve(realBaseDir, slashPath);
      const fromReal = extractContainedRel(absFromReal, realRoot);
      if (fromReal !== null) candidates.add(fromReal);

      const absFromRaw = resolve(rawBaseDir, slashPath);
      const fromRaw = extractContainedRel(absFromRaw, resolvedWorkspaceRoot);
      if (fromRaw !== null) candidates.add(fromRaw);

      // 沿目标路径向上寻找最近存在的祖先目录做 realpath 归一化，覆盖工作区内符号链接目录（含尚未创建的子路径）。
      const tryResolveRealAncestors = async (absPath: string): Promise<void> => {
        const trailing: string[] = [];
        let cur = absPath;
        while (true) {
          const realCur = await realpath(cur).catch(() => null);
          if (realCur !== null) {
            const mappedAbs = trailing.length > 0 ? resolve(realCur, ...trailing.reverse()) : realCur;
            const mappedRel = extractContainedRel(mappedAbs, realRoot);
            if (mappedRel !== null) candidates.add(mappedRel);
            return;
          }
          const parent = dirname(cur);
          if (parent === cur) return;
          trailing.push(basename(cur));
          cur = parent;
        }
      };

      await tryResolveRealAncestors(absFromReal);
      if (absFromRaw !== absFromReal) {
        await tryResolveRealAncestors(absFromRaw);
      }

      return { candidates: [...candidates], valid: candidates.size > 0 };
    };

    const normalizedPaths: string[] = [];
    let hasUnknown = false;
    for (const raw of rawPaths) {
      const resolved = await resolveTargetCandidates(raw);
      if (!resolved.valid) {
        hasUnknown = true;
      } else {
        normalizedPaths.push(...resolved.candidates);
      }
    }

    for (const rel of normalizedPaths) {
      if (rel === '.' || isTrackedKnowledgePath(rel)) {
        return 'matched';
      }
    }

    if (!hasIndexedKnowledgeRows(this.store, repoKey, lineRef)) {
      return 'unknown';
    }

    const registeredBasis = listRegisteredBasisFiles(this.store, repoKey, lineRef);
    for (const rel of normalizedPaths) {
      if (registeredBasis.has(rel)) {
        return 'matched';
      }
      const prefix = `${rel}/`;
      for (const bp of registeredBasis) {
        if (bp.startsWith(prefix)) {
          return 'matched';
        }
      }
    }

    return hasUnknown ? 'unknown' : 'unmatched';
  }

  /** 同步标脏或按已知根路径推进请求代次（供 write 工具事件调用）。 */
  async markDirty(workspaceRoot: string, lineRef?: string): Promise<void> {
    const realRoot = await realpath(resolve(workspaceRoot));
    this.scheduler.markDirty(realRoot, repoKeyFor(realRoot), lineRef ?? this.defaultLineRef);
  }

  /** 按事件驱动调度去重对账：可选先跑只读 Git/目录探针再决定是否扫描。 */
  async scheduleReconcile(
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger; probeFirst?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ triggered: boolean; report?: ReconcileReport }> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const trigger: ReconcileTrigger = opts.trigger ?? 'run_end';
    if (opts.probeFirst) {
      return this.scheduler.probeAndScheduleIfChanged(
        realRoot,
        repoKey,
        lineRef,
        trigger,
        this.runReconcileBound,
        signal,
      );
    }
    const report = await this.scheduler.runCoalesced(
      realRoot,
      repoKey,
      lineRef,
      trigger,
      this.runReconcileBound,
      { markDirtyBeforeRun: true },
    );
    return { triggered: true, report };
  }

  async hasPendingReconcile(workspaceRoot: string, lineRef?: string): Promise<boolean> {
    const realRoot = await realpath(resolve(workspaceRoot));
    return this.scheduler.hasPending(repoKeyFor(realRoot), lineRef ?? this.defaultLineRef);
  }

  async getLastSchedulerError(workspaceRoot: string, lineRef?: string): Promise<string | null> {
    const realRoot = await realpath(resolve(workspaceRoot));
    return this.scheduler.getLastError(repoKeyFor(realRoot), lineRef ?? this.defaultLineRef);
  }

  startReconcileInterval(intervalMs: number): void {
    this.scheduler.startInterval(intervalMs, this.runReconcileBound);
  }

  private getCodeAnalysis(): CodeAnalysisService {
    const provided = this.resolveCodeAnalysis?.();
    if (provided) return provided;
    if (!this.ownedCodeAnalysis) {
      this.ownedCodeAnalysis = new CodeAnalysisService();
    }
    return this.ownedCodeAnalysis;
  }


  private scanKnowledgeFiles(
    realRoot: string,
    opts?: { includeNotes?: boolean },
    signal?: AbortSignal,
  ) {
    return runScanKnowledgeFiles(this.asHost(), realRoot, opts, signal);
  }

  private asHost(): GraphServiceHost {
    return {
      store: this.store,
      defaultLineRef: this.defaultLineRef,
      defaultFreshnessMode: this.defaultFreshnessMode,
      probeFn: this.probeFn,
      scheduler: this.scheduler,
      knowledgeAnchorsByScope: this.knowledgeAnchorsByScope,
      runReconcileBound: this.runReconcileBound,
      getCodeAnalysis: () => this.getCodeAnalysis(),
      resolveKnowledgeBaseRoot: (workspaceRoot, opts) => this.resolveKnowledgeBaseRoot(workspaceRoot, opts),
      getKnowledgeStorageStatus: workspaceRoot => this.getKnowledgeStorageStatus(workspaceRoot),
      getDerivedIndex: workspaceRoot => this.getDerivedIndex(workspaceRoot),
      withNoteLock: (realRoot, noteId, fn) => this.withNoteLock(realRoot, noteId, fn),
      isNoteLocked: (realRoot, noteId) => this.isNoteLocked(realRoot, noteId),
      resolveUniqueNoteLocation: (realRoot, repoKey, lineRef, noteId) =>
        runResolveUniqueNoteLocation(this.asHost(), realRoot, repoKey, lineRef, noteId),
      upsertKnowledgeAndSyncFts: (repoKey, lineRef, relPath, kind, blobSha, verifyState, verifyReason, meta, entityId, decodedNote, now) =>
        runUpsertKnowledgeAndSyncFts(this.asHost(), repoKey, lineRef, relPath, kind, blobSha, verifyState, verifyReason, meta, entityId, decodedNote, now),
      upsertCleanKnowledgeRow: (realRoot, lineRef, relPath, kind, blobSha, meta, entityId, decodedNote) =>
        runUpsertCleanKnowledgeRow(this.asHost(), realRoot, lineRef, relPath, kind, blobSha, meta, entityId, decodedNote),
      scanKnowledgeFiles: (realRoot, opts, signal) => this.scanKnowledgeFiles(realRoot, opts, signal),
      loadCatalogFromSqlCache: (repoKey, lineRef) => runLoadCatalogFromSqlCache(this.asHost(), repoKey, lineRef),
      getVerifiedCatalogSnapshot: repoKey => this.verifiedCatalogCache.get(repoKey) ?? null,
      listIndexedNotes: (repoKey, lineRef) => runListIndexedNotes(this.asHost(), repoKey, lineRef),
      listNotesLinkedToFile: (repoKey, lineRef, filePath) =>
        runListNotesLinkedToFile(this.asHost(), repoKey, lineRef, filePath),
      listNotesLinkedToModule: (repoKey, lineRef, moduleId) =>
        runListNotesLinkedToModule(this.asHost(), repoKey, lineRef, moduleId),
      listNotesByAnchors: (repoKey, lineRef, anchorStrs) =>
        runListNotesByAnchors(this.asHost(), repoKey, lineRef, anchorStrs),
      listStaleRows: (repoKey, lineRef) => runListStaleRows(this.asHost(), repoKey, lineRef),
      reconcile: (workspaceRoot, opts, signal) => this.reconcile(workspaceRoot, opts, signal),
      loadArchitecture: (workspaceRoot, signal) => this.loadArchitecture(workspaceRoot, signal),
      writeArchitecture: (workspaceRoot, arch, opts) => this.writeArchitecture(workspaceRoot, arch, opts),
      writeModule: (workspaceRoot, mod, opts) => this.writeModule(workspaceRoot, mod, opts),
      find: (workspaceRoot, query, opts, signal) => this.find(workspaceRoot, query, opts, signal),
    };
  }

  async reconcile(workspaceRoot: string, opts: { lineRef?: string; trigger?: ReconcileTrigger } = {}, signal?: AbortSignal): Promise<ReconcileReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const trigger: ReconcileTrigger = opts.trigger ?? 'manual';

    // 合入工作树分支线（line_merged）时先清理对应 Worktree 叠加层行，磁盘对账查询本身已严格排除虚拟行避免竞态复活。
    if (trigger === 'line_merged' && opts.lineRef) {
      runClearWorktreeOverlay(this.asHost(), realRoot, opts.lineRef);
    }

    const report = await runReconcile(this.asHost(), workspaceRoot, opts, signal);
    this.verifiedCatalogCache.delete(repoKey);
    return report;
  }

  /** 将指定 Worktree 的增量代码图与导出符号变更为 `kind = 'overlay'` 投影至 SQLite（零 LLM Token）。 */
  async projectWorktreeOverlay(input: WorktreeOverlayInput, signal?: AbortSignal): Promise<WorktreeOverlayRecord> {
    return runProjectWorktreeOverlay(this.asHost(), input, signal);
  }

  /** 列出工作区下活跃的 Worktree 叠加层记录。 */
  listWorktreeOverlays(workspaceRoot: string, filter?: { epicId?: string }): readonly WorktreeOverlayRecord[] {
    return runListWorktreeOverlays(this.asHost(), workspaceRoot, filter);
  }

  /** 清理指定 `lineRef` 对应的 Worktree 叠加层记录。 */
  clearWorktreeOverlay(workspaceRoot: string, lineRef: string): { cleared: number } {
    return runClearWorktreeOverlay(this.asHost(), workspaceRoot, lineRef);
  }

  /** 确定性检测活跃 Worktree 叠加层之间的导出符号、边界文件与未声明跨模块边冲突。 */
  detectOverlayCollisions(workspaceRoot: string, filter?: { epicId?: string }): OverlayCollisionReport {
    return runDetectOverlayCollisions(this.asHost(), workspaceRoot, filter);
  }

  /** 发布或更新跨 Worktree 共享契约笔记（仅对非 Reviewer 角色可见）。 */
  publishSharedContractNote(input: SharedContractNoteInput): SharedContractNoteRecord {
    return runPublishSharedContractNote(this.asHost(), input);
  }

  /** 列出工作区下持久化的共享契约笔记。 */
  listSharedContractNotes(workspaceRoot: string, filter?: { epicId?: string; lineRef?: string }): readonly SharedContractNoteRecord[] {
    return runListSharedContractNotes(this.asHost(), workspaceRoot, filter);
  }
  /** 确定性检测 0-hop + 1-hop 疑似漂移笔记账本与一线 `observed` 草稿（零 LLM Token）。 */
  async detectSuspectNotes(
    workspaceRoot: string,
    opts?: DetectSuspectNotesOptions,
    signal?: AbortSignal,
  ): Promise<SuspectLedgerReport> {
    return runDetectSuspectNotes(this.asHost(), workspaceRoot, opts, signal);
  }

  /** 为 Scribe 组装严格 `<= 16 KiB` 阶段收口 / Pre-PR / 阈值批整理清单。 */
  async buildScribeInvalidationBatch(
    workspaceRoot: string,
    opts?: ScribeInvalidationBatchOptions,
    signal?: AbortSignal,
  ): Promise<ScribeInvalidationBatch> {
    return runBuildScribeInvalidationBatch(this.asHost(), workspaceRoot, opts, signal);
  }

  async loadArchitecture(workspaceRoot: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog> {
    const res = await runLoadArchitecture(this.asHost(), workspaceRoot, signal);
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    if (res.status === 'missing') {
      this.verifiedCatalogCache.delete(repoKey);
    } else {
      this.verifiedCatalogCache.delete(repoKey);
      this.verifiedCatalogCache.set(repoKey, res);
      if (this.verifiedCatalogCache.size > 32) {
        const oldestKey = this.verifiedCatalogCache.keys().next().value;
        if (oldestKey !== undefined) this.verifiedCatalogCache.delete(oldestKey);
      }
    }
    return res;
  }
  async writeArchitecture(workspaceRoot: string, arch: ArchitectureFileV1, opts: { lineRef?: string } = {}): Promise<{ path: string; blobSha: string }> {
    const res = await runWriteArchitecture(this.asHost(), workspaceRoot, arch, opts);
    this.verifiedCatalogCache.delete(repoKeyFor(await realpath(resolve(workspaceRoot))));
    return res;
  }
  async writeModule(workspaceRoot: string, mod: ModuleFileV1, opts: { lineRef?: string } = {}): Promise<{ path: string; blobSha: string }> {
    const res = await runWriteModule(this.asHost(), workspaceRoot, mod, opts);
    this.verifiedCatalogCache.delete(repoKeyFor(await realpath(resolve(workspaceRoot))));
    return res;
  }
  async recordNote(workspaceRoot: string, input: RecordNoteInput, opts: { lineRef?: string } = {}): Promise<RecordNoteResult> {
    return runRecordNote(this.asHost(), workspaceRoot, input, opts);
  }
  async recordEpicReflection(workspaceRoot: string, input: EpicReflectionInput): Promise<RecordNoteResult> {
    return runRecordEpicReflection(this.asHost(), (root, noteIn) => this.recordNote(root, noteIn), workspaceRoot, input);
  }
  async verifyNote(
    workspaceRoot: string,
    noteId: string,
    opts: VerifyNoteOptions = {},
  ): Promise<VerifyNoteResult> {
    return runVerifyNote(this.asHost(), workspaceRoot, noteId, opts);
  }
  async archiveNote(workspaceRoot: string, noteId: string, opts: { lineRef?: string; expectedWriteRev?: number } = {}): Promise<ArchiveNoteResult> {
    return runArchiveNote(this.asHost(), workspaceRoot, noteId, opts);
  }
  async compareArchitecture(workspaceRoot: string, opts: { prefix?: string; persistSnapshot?: boolean; maxBytes?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {}, signal?: AbortSignal): Promise<CompareArchitectureResult> {
    return runCompareArchitecture(this.asHost(), workspaceRoot, opts, signal);
  }
  async find(
    workspaceRoot: string,
    query: string,
    opts: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string; freshnessMode?: FreshnessMode; format?: GraphFindFormat } = {},
    signal?: AbortSignal,
  ): Promise<GraphFindResult> {
    return runFind(this.asHost(), workspaceRoot, query, opts, signal);
  }
  async look(
    workspaceRoot: string,
    target: string,
    opts: { depth?: number; lineRef?: string; freshnessMode?: FreshnessMode; view?: GraphLookView; direction?: GraphTreeDirection; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<GraphLookResult> {
    return runLook(this.asHost(), workspaceRoot, target, opts, signal);
  }
  /** 显式预热并持久化工作区观测文件图快照（供 Tree/Trace 视图零扫描复用）。 */
  async warmObservedFileGraph(workspaceRoot: string, signal?: AbortSignal): Promise<ObservedFileGraphSnapshot> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const host = this.asHost();
    const beforeWindow = await captureWorkspaceSnapshotWindow(host, realRoot, {
      repoKey,
      allocateTicket: true,
      signal,
    });
    if (!beforeWindow.valid) {
      return { status: 'cold' };
    }
    const graphRes = await this.getCodeAnalysis().captureFileGraph(realRoot, { freshnessMode: 'strict' }, signal);
    if (graphRes.status !== 'ready') {
      return { status: 'cold' };
    }
    const afterWindow = await captureWorkspaceSnapshotWindow(host, realRoot, { signal });
    if (!afterWindow.valid) {
      return { status: 'cold' };
    }
    return persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
      beforeWindow,
      afterWindow,
      captureMode: 'fresh',
      signal,
    });
  }
  async lintKnowledge(workspaceRoot: string, opts: KnowledgeLintOptions = {}, signal?: AbortSignal): Promise<KnowledgeDriftReport> {
    return runLintKnowledge(this.asHost(), workspaceRoot, opts, signal);
  }
  getStaleSummarySync(workspaceRoot: string, lineRef?: string): string | null {
    return runGetStaleSummarySync(this.asHost(), workspaceRoot, lineRef);
  }
  async getStaleSummary(workspaceRoot: string, lineRef?: string): Promise<string | null> {
    return runGetStaleSummary(this.asHost(), workspaceRoot, lineRef);
  }
  async bootstrapArchitecture(workspaceRoot: string, opts: BootstrapArchitectureOptions = {}, signal?: AbortSignal): Promise<BootstrapArchitectureResult> {
    return runBootstrapArchitecture(this.asHost(), workspaceRoot, opts, signal);
  }
  async deepenArchitecture(workspaceRoot: string, opts: DeepenArchitectureOptions = {}): Promise<DeepenArchitectureResult> {
    return runDeepenArchitecture(this.asHost(), workspaceRoot, opts);
  }
  async listSemanticLinks(workspaceRoot: string, opts: { signal?: AbortSignal } = {}): Promise<{ items: SemanticLinkRecord[]; catalogRevision: number }> {
    return runListSemanticLinks(this.asHost(), workspaceRoot, opts);
  }
  async listSemanticFlows(workspaceRoot: string, opts: { signal?: AbortSignal } = {}): Promise<{ items: SemanticFlowRecord[]; catalogRevision: number }> {
    return runListSemanticFlows(this.asHost(), workspaceRoot, opts);
  }
  async checkSemanticLinks(workspaceRoot: string, requests: ReadonlyArray<{ noteId: string; version?: number }>): Promise<SemanticLinkCheckResult[]> {
    return runCheckSemanticLinks(this.asHost(), workspaceRoot, requests);
  }

  getKnowledgeStorageStatus(workspaceRoot: string): ResolvedKnowledgeStorage {
    return resolveKnowledgeStorage(workspaceRoot, { mode: this.knowledgeMode, shadowBaseDir: this.shadowBaseDir });
  }

  resolveKnowledgeBaseRoot(workspaceRoot: string, opts?: { createShadow?: boolean }): string | null {
    const storage = this.getKnowledgeStorageStatus(workspaceRoot);
    return opts?.createShadow ? ensureKnowledgeBaseRootReady(storage) : storage.knowledgeBaseRoot;
  }

  setKnowledgeMode(mode: KnowledgeStorageMode, opts?: { shadowBaseDir?: string }): void {
    for (const index of this.derivedIndexes.values()) {
      index.close();
    }
    this.derivedIndexes.clear();
    this.knowledgeMode = mode;
    if (opts?.shadowBaseDir !== undefined) this.shadowBaseDir = opts.shadowBaseDir;
  }

  async migrateKnowledge(
    workspaceRoot: string,
    direction: MigrateKnowledgeResult['direction'],
    opts?: MigrateKnowledgeOptions,
  ): Promise<MigrateKnowledgeResult> {
    const result = await migrateKnowledgeStorage(workspaceRoot, direction, {
      ...opts,
      shadowBaseDir: opts?.shadowBaseDir ?? this.shadowBaseDir,
    });
    this.resetDerivedIndex(workspaceRoot);
    if (direction === 'repo_to_shadow' && opts?.removeSource) {
      const realRoot = dirname(result.sourceDir);
      const localDir = join(result.sourceDir, 'local');
      const hasLocalDir = lstatSync(localDir, { throwIfNoEntry: false })?.isDirectory();
      if (hasLocalDir) deleteDerivedIndexFiles(realRoot);
      for (const dir of hasLocalDir ? [localDir, result.sourceDir] : [result.sourceDir]) {
        try {
          rmdirSync(dir);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
        }
      }
    }
    await this.reconcile(workspaceRoot);
    return result;
  }

  /**
   * 获取或惰性打开工作区的可重建派生索引库（`.workbench/local/index.sqlite` 或 `:memory:`）。
   * 若磁盘文件被外部删除，可调用 `resetDerivedIndex` 或下次冷启动自动重建。
   */
  getDerivedIndex(workspaceRoot: string): DerivedWorkbenchIndex {
    const key = resolve(workspaceRoot);
    const baseRoot = this.resolveKnowledgeBaseRoot(key, { createShadow: true });
    const dbPath = resolveDerivedIndexPath(baseRoot ?? undefined);
    const existing = this.derivedIndexes.get(key);
    if (existing?.isOpen() && existing.dbPath === dbPath) {
      // LRU touch
      this.derivedIndexes.delete(key);
      this.derivedIndexes.set(key, existing);
      return existing;
    }
    if (existing) this.resetDerivedIndex(key);
    const created = new DerivedWorkbenchIndex(dbPath);
    if (this.derivedIndexes.size >= 16) {
      const oldest = this.derivedIndexes.entries().next().value as [string, DerivedWorkbenchIndex] | undefined;
      if (oldest) {
        this.derivedIndexes.delete(oldest[0]);
        oldest[1].close();
      }
    }
    this.derivedIndexes.set(key, created);
    return created;
  }

  /** 关闭并删除工作区的派生索引缓存（用于灾备测试或手动重建，零数据丢失）。 */
  resetDerivedIndex(workspaceRoot: string, removeFiles = false): void {
    const key = resolve(workspaceRoot);
    const existing = this.derivedIndexes.get(key);
    if (existing) {
      this.derivedIndexes.delete(key);
      existing.close();
    }
    if (removeFiles) {
      const baseRoot = this.resolveKnowledgeBaseRoot(key);
      if (baseRoot !== null) deleteDerivedIndexFiles(baseRoot);
    }
  }

  async close(): Promise<void> {
    await this.scheduler.close();
    for (const idx of this.derivedIndexes.values()) {
      idx.close();
    }
    this.derivedIndexes.clear();
    if (this.ownedCodeAnalysis) {
      await this.ownedCodeAnalysis.close();
      this.ownedCodeAnalysis = null;
    }
  }
}
