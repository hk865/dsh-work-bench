/** `@dsh-workbench/workbench-graph` 服务公共类型、常量与内部宿主协作者契约。 */

import type { CodeAnalysisService, FreshnessMode, ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';

import type { SnapshotAnchors, WorkspaceAnchor } from './anchor.js';

import type { RoleContextBinding, RoleContextProvider } from './context-projection.js';

import type { KnowledgeProbeFn, ReconcileScheduler } from './reconcile-scheduler.js';

import type { AdoptedArchitectureV1, ArchitectureFileV1, KnowledgeConflictV1, ModuleFileV1, NoteAnchorV1, NoteFileV1, NoteKindV1, NoteTrustState } from './codec.js';

import type { FlowCoverageSummary } from './doc-linter.js';

import type { FormalDiffSummary, FormalObservedFindingV1 } from './formal-diff.js';

import type { WorkbenchSqlStore } from './schema.js';

export type VerifyState = 'needs_verification' | null;
export type VerifyReason =
  | 'external_edit'
  | 'merged'
  | 'joined_existing_checkout'
  | 'basis_changed'
  | 'basis_missing'
  | 'basis_unbaselined'
  | 'decode_error'
  | null;
export type PendingVerifyReason = Exclude<VerifyReason, null>;
export type ReconcileTrigger = 'startup' | 'run_end' | 'joined' | 'line_merged' | 'manual';


export const VERIFY_REASON_PRIORITY: readonly PendingVerifyReason[] = [
  'basis_missing',
  'basis_changed',
  'decode_error',
  'external_edit',
  'merged',
  'joined_existing_checkout',
  'basis_unbaselined',
];

export const BASIS_PENDING_REASONS = new Set<PendingVerifyReason>(['basis_changed', 'basis_missing', 'basis_unbaselined']);

export const CURRENT_CODEC_REV = 4;

export const KNOWLEDGE_DENIED_PREFIXES = ['.git', '.workbench/local', '.env'] as const;

export const MAX_KNOWLEDGE_FILE_BYTES = 4 * 1024 * 1024;

export const MAX_OUTPUT_BYTES = 16 * 1024;

export interface KnowledgeFileRow {
  repoKey: string;
  lineRef: string;
  path: string;
  kind: 'architecture' | 'module' | 'note';
  blobSha: string;
  verifyState: VerifyState;
  verifyReason: VerifyReason;
  meta: Record<string, unknown>;
  updatedAt: string;
}

export interface LoadedArchitectureCatalog {
  status: 'ready' | 'missing' | 'invalid';
  architecture: ArchitectureFileV1 | null;
  modules: ModuleFileV1[];
  adopted: AdoptedArchitectureV1 | null;
  conflicts: KnowledgeConflictV1[];
  issues: { path: string; reason: string }[];
}

export interface ReconcileReport {
  repoKey: string;
  lineRef: string;
  trigger: ReconcileTrigger;
  scanned: number;
  changed: number;
  removed: number;
  staleCount: number;
  stalePaths: string[];
  issues: { path: string; reason: string }[];
}

export interface RecordNoteInput {
  noteId?: string;
  bucket?: string;
  anchor: string | NoteAnchorV1;
  extraAnchors?: (string | NoteAnchorV1)[];
  kind?: NoteKindV1;
  topic: string;
  conclusion: string;
  body: string;
  basisPaths?: string[];
  trustState?: NoteTrustState;
  updatedBy?: string;
  supersedes?: string;
  /** 可选乐观锁版本号；修订已有笔记时若数据库 write_rev 已变化则返回 conflict。 */
  expectedWriteRev?: number;
  /** 由可信工具闭包注入的真实调用者角色，用于防止模型伪造署名提升信任等级。 */
  actorRole?: string;
}

export interface RecordNoteResult {
  status: 'recorded' | 'rejected' | 'conflict';
  path?: string;
  noteId?: string;
  blobSha?: string;
  writeRev?: number;
  verifyState?: VerifyState;
  verifyReason?: VerifyReason;
  reason?: string;
}

export interface VerifyNoteResult {
  status: 'verified' | 'not_found' | 'rejected' | 'conflict';
  noteId: string;
  path?: string;
  blobSha?: string;
  writeRev?: number;
  reason?: string;
}

export interface ArchiveNoteResult {
  status: 'archived' | 'not_found' | 'rejected' | 'conflict';
  noteId: string;
  path?: string;
  reason?: string;
}

export interface CompareArchitectureResult {
  status: 'ready' | 'missing' | 'invalid' | 'rejected';
  snapshotId?: string;
  commitOid?: string;
  /** 本次正式对比采集到的工作区与知识库版本锚点，供消费方做 freshness / Dismiss Stale 判定。 */
  anchors?: SnapshotAnchors;
  catalogConflicts: KnowledgeConflictV1[];
  findings: FormalObservedFindingV1[];
  summary: FormalDiffSummary;
  languages: ProjectFileGraphV1['languages'];
  issues: { path: string; reason: string }[];
  reason?: string;
}

export interface GraphFindHit {
  kind: 'note' | 'module' | 'file';
  id: string;
  title: string;
  subtitle: string;
  snippet: string;
  path?: string;
  verifyState?: VerifyState;
}

export interface GraphFindResult {
  query: string;
  kind: 'module' | 'file' | 'note' | 'all';
  total: number;
  hasMore: boolean;
  hits: GraphFindHit[];
}

export interface GraphLookResult {
  status: 'ready' | 'not_found' | 'invalid';
  target: string;
  resolvedKind: 'architecture' | 'module' | 'note' | 'file';
  data: Record<string, unknown>;
  summary: string;
  truncated: boolean;
}

export interface BootstrapArchitectureOptions {
  maxModules?: number;
  lineRef?: string;
}

export interface BootstrapArchitectureResult {
  modules: number;
  dependencies: number;
  filesWritten: string[];
}

export interface DeepenArchitectureOptions {
  moduleId?: string;
  maxDepth?: number;
  minFilesPerChild?: number;
  force?: boolean;
  lineRef?: string;
}

export interface DeepenArchitectureResult {
  deepenedModules: number;
  createdChildModules: string[];
  updatedInterfaces: number;
  filesWritten: string[];
}

export interface SemanticLinkEndpointInfo {
  anchor: NoteAnchorV1;
  moduleId: string | null;
  filePath: string | null;
  symbolName: string | null;
  range: { startLine: number; endLine: number } | null;
  anchorStatus: 'live' | 'retired';
}

export type SemanticVerificationState =
  | { status: 'verified' }
  | { status: 'suspect'; reason: string }
  | { status: 'broken'; reason: string };

export interface SemanticLinkRecord {
  noteId: string;
  version: number;
  topic: string;
  conclusion: string;
  relation: string;
  from: SemanticLinkEndpointInfo;
  to: SemanticLinkEndpointInfo;
  verification: SemanticVerificationState;
  currentEligible: boolean;
  freshness: 'fresh' | 'stale';
  updatedBy?: string;
  updatedAt?: string;
}

export interface SemanticFlowStepRecord {
  index: number;
  linkNoteId: string;
  item: SemanticLinkRecord | null;
  problem: string | null;
}

export interface SemanticFlowRecord {
  noteId: string;
  version: number;
  topic: string;
  conclusion: string;
  steps: SemanticFlowStepRecord[];
  gapsAfter: number[];
  currentEligible: boolean;
  freshness: 'fresh' | 'stale';
  updatedBy?: string;
  updatedAt?: string;
}

export interface SemanticLinkCheckResult {
  noteId: string;
  version: number;
  verification: SemanticVerificationState;
}

/** 单个 Worktree 叠加层触达的导出符号信息。 */
export interface WorktreeOverlaySymbolTouch {
  filePath: string;
  symbolName: string;
  kind?: string;
  isExported: boolean;
  callersCount?: number;
}

/** 投影 Worktree 叠加层时的输入参数。 */
export interface WorktreeOverlayInput {
  workspaceRoot: string;
  lineRef: string;
  worktreePath?: string;
  epicId?: string;
  nodeId?: string;
  moduleId?: string;
  claimPaths?: readonly string[];
  changedPaths?: readonly string[];
}

/** 持久化在 `workbench_knowledge_files` 中的单个 Worktree 叠加层快照。 */
export interface WorktreeOverlayRecord {
  repoKey: string;
  lineRef: string;
  worktreePath: string;
  epicId?: string;
  nodeId?: string;
  moduleId?: string;
  claimPaths: readonly string[];
  changedPaths: readonly string[];
  deletedPaths?: readonly string[];
  touchedSymbols: readonly WorktreeOverlaySymbolTouch[];
  crossModuleImports: readonly {
    fromFile: string;
    toFile: string;
    fromModule: string | null;
    toModule: string | null;
  }[];
  updatedAt: string;
}

/** 跨 Worktree 碰撞雷达可检出的三类确定性冲突类型。 */
export type OverlayCollisionKind =
  | 'exported_symbol_conflict'
  | 'boundary_file_conflict'
  | 'undeclared_cross_module_edge';

/** 碰撞雷达检出的单条冲突项。 */
export interface OverlayCollisionItem {
  kind: OverlayCollisionKind;
  lineRefs: readonly string[];
  nodeIds: readonly string[];
  target: string;
  symbolName?: string;
  reason: string;
}

/** 一次确定性叠加层碰撞扫描报告。 */
export interface OverlayCollisionReport {
  epicId?: string;
  overlays: readonly WorktreeOverlayRecord[];
  collisions: readonly OverlayCollisionItem[];
  /** 当工作区尚未加载或未对账到经过 PathBoundary 校验的正式目录快照时标记为 true。 */
  catalogIncomplete?: boolean;
  detectedAt: string;
}

/** 发布或更新跨 Worktree 共享契约笔记的输入参数。 */
export interface SharedContractNoteInput {
  workspaceRoot: string;
  contractId: string;
  moduleId: string;
  summary: string;
  paths?: readonly string[];
  epicId?: string;
  lineRef?: string;
  version?: number;
  authorRole?: string;
}

/** 持久化在 `workbench_knowledge_files`（`kind = 'shared_contract'`）的共享契约记录。 */
export interface SharedContractNoteRecord {
  contractId: string;
  epicId?: string;
  lineRef: string;
  moduleId: string;
  summary: string;
  paths: readonly string[];
  version: number;
  authorRole?: string;
  updatedAt: string;
}

export interface WorkbenchGraphServiceOptions {
  store: WorkbenchSqlStore;
  resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  defaultLineRef?: string;
  /** 默认新鲜度策略（默认 hybrid）。 */
  defaultFreshnessMode?: FreshnessMode;
  /** 可注入的知识库变更探针（测试可替换为确定性探针）。 */
  probeFn?: KnowledgeProbeFn;
}

export type ScannedKnowledgeFile = {
  relPath: string;
  kind: 'architecture' | 'module' | 'note';
  bytes: Uint8Array;
  blobSha: string;
};

export type KnowledgeScanCoverage = {
  root: boolean;
  modules: boolean;
  notes: boolean;
  completeNoteBuckets: Set<string>;
  incompleteNoteBuckets: Set<string>;
};

export type KnowledgeScanResult = {
  files: ScannedKnowledgeFile[];
  readErrors: Set<string>;
  issues: { path: string; reason: string }[];
  coverage: KnowledgeScanCoverage;
};

export type ExistingKnowledgeRow = {
  doc_id: number | bigint;
  path: string;
  kind: string;
  blob_sha: string;
  verify_state: string | null;
  verify_reason: string | null;
  meta_json: string;
  entity_id: string | null;
  codec_rev: number;
  write_rev: number;
};


/** 轻量路由卡结构：禁止将大体积逐文件 basisHashes 混入 module/file 视图返回，守护 16 KiB 输出预算。 */
export interface NoteRoutingCard {
  path: string;
  noteId: string;
  kind: NoteKindV1;
  anchorStr: string;
  extraAnchors: string[];
  topic: string;
  conclusion: string;
  basisFiles: string[];
  hasBasisBaseline: boolean;
  trustState?: NoteTrustState;
  updatedBy?: string;
  updatedAt?: string;
  supersedes?: string;
  bodyBytes: number;
  verifyState: VerifyState;
  verifyReason: VerifyReason;
}

export interface IndexedNoteSummary extends NoteRoutingCard {
  docId: number;
  blobSha: string;
  anchor: NoteAnchorV1 | null;
  basisHashes: Record<string, string>;
  verifyReasons: PendingVerifyReason[];
}


export interface GraphServiceHost {
  readonly store: WorkbenchSqlStore;
  readonly defaultLineRef: string;
  readonly defaultFreshnessMode: FreshnessMode;
  readonly probeFn: KnowledgeProbeFn;
  readonly scheduler: ReconcileScheduler;
  readonly knowledgeAnchorsByScope: Map<string, WorkspaceAnchor>;
  readonly runReconcileBound: (
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger },
    signal?: AbortSignal,
  ) => Promise<ReconcileReport>;
  getCodeAnalysis(): CodeAnalysisService;
  withNoteLock<T>(realRoot: string, noteId: string, fn: () => Promise<T>): Promise<T>;
  resolveUniqueNoteLocation(realRoot: string, repoKey: string, lineRef: string, noteId: string): Promise<
    | { status: 'not_found' }
    | { status: 'duplicate'; paths: string[] }
    | { status: 'found'; path: string; bucket: string; row: ExistingKnowledgeRow | undefined; diskExists: boolean }
  >;
  upsertKnowledgeAndSyncFts(repoKey: string, lineRef: string, relPath: string, kind: 'architecture' | 'module' | 'note', blobSha: string, verifyState: VerifyState, verifyReason: VerifyReason, meta: Record<string, unknown>, entityId: string | null, decodedNote: NoteFileV1 | null, now: string): number;
  upsertCleanKnowledgeRow(realRoot: string, lineRef: string, relPath: string, kind: 'architecture' | 'module' | 'note', blobSha: string, meta: Record<string, unknown>, entityId: string | null, decodedNote?: NoteFileV1 | null): void;
  scanKnowledgeFiles(realRoot: string, opts?: { includeNotes?: boolean }, signal?: AbortSignal): Promise<KnowledgeScanResult>;
  loadCatalogFromSqlCache(repoKey: string, lineRef: string): LoadedArchitectureCatalog | null;
  getVerifiedCatalogSnapshot(repoKey: string): LoadedArchitectureCatalog | null;
  listIndexedNotes(repoKey: string, lineRef: string): IndexedNoteSummary[];
  listStaleRows(repoKey: string, lineRef: string): Array<{ path: string; kind: string; verifyReason: VerifyReason }>;
  reconcile(workspaceRoot: string, opts?: { lineRef?: string; trigger?: ReconcileTrigger }, signal?: AbortSignal): Promise<ReconcileReport>;
  loadArchitecture(workspaceRoot: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog>;
  writeArchitecture(workspaceRoot: string, arch: ArchitectureFileV1, opts?: { lineRef?: string }): Promise<{ path: string; blobSha: string }>;
  writeModule(workspaceRoot: string, mod: ModuleFileV1, opts?: { lineRef?: string }): Promise<{ path: string; blobSha: string }>;
  find(workspaceRoot: string, query: string, opts?: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string; freshnessMode?: FreshnessMode }, signal?: AbortSignal): Promise<GraphFindResult>;
}
