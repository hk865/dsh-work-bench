/**
 * `@dsh-workbench/workbench-graph` 核心门面服务：
 * 持有 SQLite Store、Reconcile 调度器与上下文投影绑定，将各领域操作委托至专用子模块。
 */
import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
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
import { loadSqlBuiltinSlicePage, sqlScopeRevision } from './projection-sql.js';
import { inSqliteReadSnapshot } from './sqlite-hash.js';
import {
  hasIndexedKnowledgeRows,
  listIndexedNotes as runListIndexedNotes,
  listNotesLinkedToFile as runListNotesLinkedToFile,
  listNotesLinkedToModule as runListNotesLinkedToModule,
  listRegisteredBasisFiles,
  listStaleRows as runListStaleRows,
  loadCatalogFromSqlCache as runLoadCatalogFromSqlCache,
  resolveUniqueNoteLocation as runResolveUniqueNoteLocation,
  scanKnowledgeFiles as runScanKnowledgeFiles,
  upsertCleanKnowledgeRow as runUpsertCleanKnowledgeRow,
  upsertKnowledgeAndSyncFts as runUpsertKnowledgeAndSyncFts,
} from './knowledge-store-ops.js';
import { runGetStaleSummary, runLintKnowledge } from './lint-ops.js';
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
  DeepenArchitectureOptions, DeepenArchitectureResult, GraphFindResult, GraphLookResult, GraphServiceHost,
  LoadedArchitectureCatalog, ObservedDraftEntry, OverlayCollisionItem, OverlayCollisionKind, OverlayCollisionReport,
  ReconcileReport, ReconcileTrigger, RecordNoteInput, RecordNoteResult, ScribeInvalidationBatch,
  ScribeInvalidationBatchOptions, ScribeInvalidationTrigger, SemanticFlowRecord,
  SemanticLinkCheckResult, SemanticLinkRecord, SharedContractNoteInput, SharedContractNoteRecord,
  SuspectLedgerReport, SuspectNoteEntry, SuspectNoteReason, SymbolSignatureDeltaItem,
  VerifyNoteResult, VerifyState, WorkbenchGraphServiceOptions, WorktreeOverlayInput, WorktreeOverlayRecord,
  WorktreeOverlaySymbolTouch,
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
  type ExistingKnowledgeRow,
  type GraphFindHit,
  type GraphFindResult,
  type GraphLookResult,
  type GraphServiceHost,
  type IndexedNoteSummary,
  type KnowledgeFileRow,
  type KnowledgeScanCoverage,
  type KnowledgeScanResult,
  type LoadedArchitectureCatalog,
  type NoteRoutingCard,
  type ObservedDraftEntry,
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
  type VerifyNoteResult,
  type VerifyReason,
  type VerifyState,
  type WorkbenchGraphServiceOptions,
  type WorktreeOverlayInput,
  type WorktreeOverlayRecord,
  type WorktreeOverlaySymbolTouch,
} from './service-types.js';

export class WorkbenchGraphService {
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
  private readonly noteLocks = new Map<string, Promise<void>>();
  private readonly runReconcileBound = (
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger },
    signal?: AbortSignal,
  ) => this.reconcile(workspaceRoot, opts, signal);

  /** 按工作区与 noteId 串行化进程内笔记写/核验/归档操作，防止交错读取旧版本覆盖更新。 */
  private async withNoteLock<T>(
    realRoot: string,
    noteId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lockKey = `${realRoot}\0${noteId}`;
    const prev = this.noteLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.noteLocks.set(lockKey, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.noteLocks.get(lockKey) === tail) {
        this.noteLocks.delete(lockKey);
      }
    }
  }

  /** 联合检索 SQLite 与磁盘 `.workbench/notes/<bucket>/<noteId>.md`，唯一解析并拦截同名多副本冲突。 */

  constructor(options: WorkbenchGraphServiceOptions) {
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
      withNoteLock: (realRoot, noteId, fn) => this.withNoteLock(realRoot, noteId, fn),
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
  async verifyNote(workspaceRoot: string, noteId: string, opts: { updatedBy?: string; lineRef?: string; expectedWriteRev?: number } = {}): Promise<VerifyNoteResult> {
    return runVerifyNote(this.asHost(), workspaceRoot, noteId, opts);
  }
  async archiveNote(workspaceRoot: string, noteId: string, opts: { lineRef?: string; expectedWriteRev?: number } = {}): Promise<ArchiveNoteResult> {
    return runArchiveNote(this.asHost(), workspaceRoot, noteId, opts);
  }
  async compareArchitecture(workspaceRoot: string, opts: { prefix?: string; persistSnapshot?: boolean; maxBytes?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {}, signal?: AbortSignal): Promise<CompareArchitectureResult> {
    return runCompareArchitecture(this.asHost(), workspaceRoot, opts, signal);
  }
  async find(workspaceRoot: string, query: string, opts: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {}, signal?: AbortSignal): Promise<GraphFindResult> {
    return runFind(this.asHost(), workspaceRoot, query, opts, signal);
  }
  async look(workspaceRoot: string, target: string, opts: { depth?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {}, signal?: AbortSignal): Promise<GraphLookResult> {
    return runLook(this.asHost(), workspaceRoot, target, opts, signal);
  }
  async lintKnowledge(workspaceRoot: string, opts: KnowledgeLintOptions = {}, signal?: AbortSignal): Promise<KnowledgeDriftReport> {
    return runLintKnowledge(this.asHost(), workspaceRoot, opts, signal);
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

  async close(): Promise<void> {
    await this.scheduler.close();
    if (this.ownedCodeAnalysis) {
      await this.ownedCodeAnalysis.close();
      this.ownedCodeAnalysis = null;
    }
  }
}

