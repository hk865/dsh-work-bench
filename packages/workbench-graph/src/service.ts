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

const execFileAsync = promisify(execFile);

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

const VERIFY_REASON_PRIORITY: readonly PendingVerifyReason[] = [
  'basis_missing',
  'basis_changed',
  'decode_error',
  'external_edit',
  'merged',
  'joined_existing_checkout',
  'basis_unbaselined',
];
const BASIS_PENDING_REASONS = new Set<PendingVerifyReason>([
  'basis_missing',
  'basis_changed',
  'basis_unbaselined',
]);

function extractVerifyReasons(
  meta: Record<string, unknown>,
  legacyState: VerifyState,
  legacyReason: VerifyReason,
): Set<PendingVerifyReason> {
  const set = new Set<PendingVerifyReason>();
  const raw = meta['verifyReasons'];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && (VERIFY_REASON_PRIORITY as readonly string[]).includes(item)) {
        set.add(item as PendingVerifyReason);
      }
    }
  }
  if (legacyState === 'needs_verification' && legacyReason && !set.has(legacyReason)) {
    set.add(legacyReason);
  }
  return set;
}

function projectVerifyState(reasons: Iterable<PendingVerifyReason>): {
  verifyReasons: PendingVerifyReason[];
  verifyState: VerifyState;
  verifyReason: VerifyReason;
} {
  const inputSet = new Set<PendingVerifyReason>(reasons);
  const sorted = VERIFY_REASON_PRIORITY.filter(reason => inputSet.has(reason));
  if (sorted.length === 0) {
    return { verifyReasons: [], verifyState: null, verifyReason: null };
  }
  return {
    verifyReasons: sorted,
    verifyState: 'needs_verification',
    verifyReason: sorted[0]!,
  };
}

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

export interface WorkbenchGraphServiceOptions {
  store: WorkbenchSqlStore;
  resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  defaultLineRef?: string;
  /** 默认新鲜度策略（默认 hybrid）。 */
  defaultFreshnessMode?: FreshnessMode;
  /** 可注入的知识库变更探针（测试可替换为确定性探针）。 */
  probeFn?: KnowledgeProbeFn;
}

type ScannedKnowledgeFile = {
  relPath: string;
  kind: 'architecture' | 'module' | 'note';
  bytes: Uint8Array;
  blobSha: string;
};

type KnowledgeScanCoverage = {
  root: boolean;
  modules: boolean;
  notes: boolean;
  completeNoteBuckets: Set<string>;
  incompleteNoteBuckets: Set<string>;
};

type KnowledgeScanResult = {
  files: ScannedKnowledgeFile[];
  readErrors: Set<string>;
  issues: { path: string; reason: string }[];
  coverage: KnowledgeScanCoverage;
};

type ExistingKnowledgeRow = {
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

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// codec_rev=4 支持笔记头部 basisHashes 与独立待核验原因集合 verifyReasons。
const CURRENT_CODEC_REV = 4;
const KNOWLEDGE_DENIED_PREFIXES = ['.git', '.workbench/local', '.env'] as const;
const MAX_KNOWLEDGE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;

function truncateUtf8(text: string, maxBytes: number, notice = '\n\n...(truncated to byte limit)'): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  const budget = Math.max(0, maxBytes - noticeBytes);
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return { text: budget === 0 && maxBytes < noticeBytes ? '' : out + notice, truncated: true };
}

function truncateMarkdown(text: string, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  return truncateUtf8(text, maxBytes);
}

function parseMetaJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty metadata on corrupt JSON.
  }
  return {};
}

function hasDecodeError(meta: Record<string, unknown>): boolean {
  return typeof meta['decodeError'] === 'string' && meta['decodeError'].length > 0;
}

function noteBucketFromRelPath(relPath: string): string | null {
  if (!relPath.startsWith(`${NOTES_DIRECTORY}/`)) return null;
  const rest = relPath.slice(NOTES_DIRECTORY.length + 1);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(0, slash) : null;
}

function isPathDeletable(relPath: string, coverage: KnowledgeScanCoverage, readErrors: Set<string>): boolean {
  if (readErrors.has(relPath)) return false;
  if (relPath === ARCHITECTURE_FILE_PATH) return coverage.root;
  if (relPath.startsWith(`${MODULES_DIRECTORY}/`)) return coverage.root && coverage.modules;
  if (relPath.startsWith(`${NOTES_DIRECTORY}/`)) {
    if (!coverage.root || !coverage.notes) return false;
    const bucket = noteBucketFromRelPath(relPath);
    if (!bucket) return true;
    if (coverage.incompleteNoteBuckets.has(bucket)) return false;
    return true;
  }
  return coverage.root;
}

function extractTextSnippet(text: string, terms: readonly string[], maxChars = 180): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const lower = normalized.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos <= 40) {
    return `${normalized.slice(0, maxChars).trimEnd()}…`;
  }
  const start = Math.max(0, bestPos - 48);
  const end = Math.min(normalized.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end).trim()}${end < normalized.length ? '…' : ''}`;
}

function matchPositionMetrics(
  fieldsByTier: ReadonlyArray<{ tier: number; values: readonly string[] }>,
  fullPhraseLower: string,
  termsLower: readonly string[],
): { matched: boolean; matchTier: number; fieldTier: number; firstCodePointPos: number } {
  if (termsLower.length === 0) {
    return { matched: true, matchTier: 0, fieldTier: 0, firstCodePointPos: 0 };
  }

  let bestMatchTier = 0;
  let bestFieldTier = 0;
  let bestPos = Number.MAX_SAFE_INTEGER;
  const allLowerJoined = fieldsByTier.flatMap(g => g.values.map(v => v.toLowerCase()));

  for (const term of termsLower) {
    if (!allLowerJoined.some(v => v.includes(term))) {
      return { matched: false, matchTier: 0, fieldTier: 0, firstCodePointPos: Number.MAX_SAFE_INTEGER };
    }
  }

  for (const group of fieldsByTier) {
    for (const raw of group.values) {
      const lower = raw.toLowerCase();
      let candidateMatchTier = 0;
      let matchIdx = -1;
      if (lower === fullPhraseLower) {
        candidateMatchTier = 4;
        matchIdx = 0;
      } else if (lower.startsWith(fullPhraseLower)) {
        candidateMatchTier = 3;
        matchIdx = 0;
      } else {
        const phraseIdx = lower.indexOf(fullPhraseLower);
        if (phraseIdx !== -1) {
          candidateMatchTier = 2;
          matchIdx = phraseIdx;
        } else {
          for (const term of termsLower) {
            const termIdx = lower.indexOf(term);
            if (termIdx !== -1) {
              candidateMatchTier = 1;
              if (matchIdx === -1 || termIdx < matchIdx) matchIdx = termIdx;
            }
          }
        }
      }

      if (candidateMatchTier > 0) {
        const cpPos = Array.from(lower.slice(0, Math.max(0, matchIdx))).length;
        if (
          candidateMatchTier > bestMatchTier
          || (candidateMatchTier === bestMatchTier && group.tier > bestFieldTier)
          || (candidateMatchTier === bestMatchTier && group.tier === bestFieldTier && cpPos < bestPos)
        ) {
          bestMatchTier = candidateMatchTier;
          bestFieldTier = group.tier;
          bestPos = cpPos;
        }
      }
    }
  }

  return {
    matched: bestMatchTier > 0,
    matchTier: bestMatchTier,
    fieldTier: bestFieldTier,
    firstCodePointPos: bestPos === Number.MAX_SAFE_INTEGER ? 0 : bestPos,
  };
}

function finalizeLookResult(result: GraphLookResult, maxBytes = MAX_OUTPUT_BYTES): GraphLookResult {
  const cloneData = (val: unknown): Record<string, unknown> => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    return structuredClone(val) as Record<string, unknown>;
  };

  let out: GraphLookResult = {
    ...result,
    data: cloneData(result.data),
  };

  const fits = (): boolean => Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes;
  if (fits()) return out;

  out.truncated = true;
  const noteObj = out.data['note'];
  if (noteObj && typeof noteObj === 'object' && !Array.isArray(noteObj)) {
    const rec = noteObj as Record<string, unknown>;
    if (typeof rec['body'] === 'string' && rec['body'].length > 240) {
      rec['body'] = truncateUtf8(rec['body'], Math.floor(maxBytes / 3), '…(truncated)').text;
    }
    if (!fits() && typeof rec['body'] === 'string') {
      rec['body'] = truncateUtf8(rec['body'], 256, '…(truncated)').text;
    }
  }

  for (const key of ['findings', 'notes', 'linkedNotes', 'referencedByNotes', 'symbols', 'modules', 'staleFiles', 'dependencies', 'conflicts', 'issues']) {
    if (fits()) break;
    const arr = out.data[key];
    if (Array.isArray(arr) && arr.length > 0) {
      while (!fits() && arr.length > 0) {
        arr.splice(Math.max(1, Math.floor(arr.length / 2)));
        if (arr.length === 1 && !fits()) {
          arr.pop();
        }
      }
    }
  }

  if (!fits() && out.data['observed'] && typeof out.data['observed'] === 'object') {
    delete out.data['observed'];
  }

  if (!fits()) {
    const reserved = Buffer.byteLength(JSON.stringify({ ...out, summary: '', data: {} }), 'utf8');
    const halfBudget = Math.max(256, Math.floor((maxBytes - reserved) / 2));
    out.summary = truncateUtf8(out.summary, halfBudget, '\n...(truncated)').text;
    if (!fits()) {
      out.data = { summaryTruncated: true };
    }
    if (!fits()) {
      const bare = Buffer.byteLength(JSON.stringify({ ...out, summary: '' }), 'utf8');
      out.summary = truncateUtf8(out.summary, Math.max(64, maxBytes - bare), '…').text;
    }
  }

  return out;
}

function repoKeyFor(realRoot: string): string {
  return createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 16);
}

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii.length > 0 ? ascii : 'note';
}

function validateSafeRelativeSegment(segment: string): boolean {
  return (
    typeof segment === 'string'
    && segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
    && !segment.startsWith('.')
  );
}

function escapeSqlLike(input: string): string {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function ftsTrigramPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function sanitizeModuleId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_.]+|[-_]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'module';
}

function moduleGroupingForPath(relPath: string): { id: string; pathPrefix: string } {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return { id: 'root', pathPrefix: relPath };
  }
  if (parts[0] === 'packages' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(parts[1]),
      pathPrefix: `packages/${parts[1]}`,
    };
  }
  if (parts[0] === 'src' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(`src-${parts[1]}`),
      pathPrefix: `src/${parts[1]}`,
    };
  }
  return {
    id: sanitizeModuleId(parts[0]!),
    pathPrefix: parts[0]!,
  };
}

async function readGitHeadOid(root: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', '-q', 'HEAD'],
      { timeout: 5000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return /^[a-f0-9]{40,64}$/.test(trimmed) ? trimmed : 'working-tree';
  } catch {
    return 'working-tree';
  }
}

async function resolveContainment(root: string, relPath: string): Promise<{ realRoot: string; target: string }> {
  const realRoot = await realpath(resolve(root));
  const normalized = posix.normalize(relPath);
  if (!isSafeCatalogPath(normalized) && normalized !== ARCHITECTURE_FILE_PATH) {
    throw new Error(`unsafe relative path: ${relPath}`);
  }
  const parts = normalized.split('/');
  let ancestor = realRoot;
  for (const part of parts) {
    ancestor = join(ancestor, part);
    try {
      const st = await lstat(ancestor);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink blocked inside workspace: ${relPath}`);
      }
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
  const target = join(realRoot, ...parts);
  if (!target.startsWith(realRoot + sep) && target !== realRoot) {
    throw new Error(`path escaped workspace root: ${relPath}`);
  }
  return { realRoot, target };
}

async function writeFileAtomicUnderRoot(root: string, relPath: string, bytes: Uint8Array): Promise<{ realRoot: string }> {
  const { realRoot, target } = await resolveContainment(root, relPath);
  const parentDir = resolve(target, '..');
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    throw new Error(`parent directory escaped workspace root: ${relPath}`);
  }
  const tmpTarget = join(realParent, `.tmp-${randomUUID()}`);
  await writeFile(tmpTarget, bytes);
  try {
    await rename(tmpTarget, target);
  } catch (error) {
    await unlink(tmpTarget).catch(() => undefined);
    throw error;
  }
  return { realRoot };
}

interface BasisAccessFailure {
  path: string;
  reason: 'too_large' | 'denied' | 'io_error';
}

interface BasisHashCheckResult {
  hashes: Record<string, string>;
  missing: string[];
  errors: BasisAccessFailure[];
}

function classifyFsReadError(error: unknown): 'missing' | 'too_large' | 'denied' | 'io_error' {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === 'not_found' || code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    if (code === 'too_large') {
      return 'too_large';
    }
    if (
      code === 'permission_denied'
      || code === 'invalid_path'
      || code === 'EACCES'
      || code === 'EPERM'
      || code === 'not_file'
    ) {
      return 'denied';
    }
  }
  return 'io_error';
}

/** 计算 `basisFiles` 指向的源码或既有文档的 SHA1 内容指纹，并严格区分不存在与超限/越权/IO 失败。 */
async function computeBasisHashes(
  realRoot: string,
  basisFiles: readonly string[],
): Promise<BasisHashCheckResult> {
  const hashes: Record<string, string> = {};
  const missing: string[] = [];
  const errors: BasisAccessFailure[] = [];
  const uniquePaths = [...new Set(basisFiles)].filter(p => isSafeCatalogPath(p));
  if (uniquePaths.length === 0) {
    return { hashes, missing, errors };
  }
  const boundary = await PathBoundary.create(realRoot, {
    deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
    maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
  });
  for (const relPath of uniquePaths) {
    try {
      const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      hashes[relPath] = gitBlobId(bytes, 'sha1');
    } catch (error) {
      const kind = classifyFsReadError(error);
      if (kind === 'missing') {
        missing.push(relPath);
      } else {
        errors.push({ path: relPath, reason: kind });
      }
    }
  }
  return { hashes, missing, errors };
}

function buildNoteMeta(
  decodedNote: NoteFileV1,
  basisHashes: Record<string, string>,
  verifyReasons: readonly PendingVerifyReason[] = [],
): Record<string, unknown> {
  return {
    noteId: decodedNote.id,
    noteKind: decodedNote.kind,
    anchor: formatAnchorString(decodedNote.anchor),
    extraAnchors: decodedNote.extraAnchors.map(formatAnchorString),
    topic: decodedNote.topic,
    conclusion: decodedNote.conclusion,
    basisFiles: [...decodedNote.basisFiles],
    basisHashes,
    bodyBytes: Buffer.byteLength(decodedNote.body, 'utf8'),
    ...(verifyReasons.length > 0 ? { verifyReasons: [...verifyReasons] } : {}),
    ...(decodedNote.trustState !== undefined ? { trustState: decodedNote.trustState } : {}),
    ...(decodedNote.updatedBy !== undefined ? { updatedBy: decodedNote.updatedBy } : {}),
    ...(decodedNote.updatedAt !== undefined ? { updatedAt: decodedNote.updatedAt } : {}),
    ...(decodedNote.supersedes !== undefined ? { supersedes: decodedNote.supersedes } : {}),
  };
}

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

interface IndexedNoteSummary extends NoteRoutingCard {
  docId: number;
  blobSha: string;
  anchor: NoteAnchorV1 | null;
  basisHashes: Record<string, string>;
  verifyReasons: PendingVerifyReason[];
}

function toRoutingCard(note: IndexedNoteSummary): NoteRoutingCard {
  return {
    path: note.path,
    noteId: note.noteId,
    kind: note.kind,
    anchorStr: note.anchorStr,
    extraAnchors: note.extraAnchors,
    topic: note.topic,
    conclusion: note.conclusion,
    basisFiles: note.basisFiles,
    hasBasisBaseline: note.basisFiles.every(bp => typeof note.basisHashes[bp] === 'string'),
    ...(note.trustState !== undefined ? { trustState: note.trustState } : {}),
    ...(note.updatedBy !== undefined ? { updatedBy: note.updatedBy } : {}),
    ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
    ...(note.supersedes !== undefined ? { supersedes: note.supersedes } : {}),
    bodyBytes: note.bodyBytes,
    verifyState: note.verifyState,
    verifyReason: note.verifyReason,
  };
}

function anchorMatchesModuleId(anchorStr: string, moduleId: string): boolean {
  return anchorStr === `module:${moduleId}` || anchorStr.startsWith(`interface:${moduleId}/`);
}

function formatFreshnessBadge(
  trustState: NoteTrustState | undefined,
  verifyState: VerifyState,
  verifyReason: VerifyReason,
): string {
  if (verifyState === 'needs_verification') {
    return `stale:${verifyReason ?? 'needs_verification'}`;
  }
  return trustState ?? 'observed';
}

/**
 * M2 `.workbench/` knowledge repository, SQLite FTS5 trigram index, gitBlobId staleness tracker,
 * and formal-vs-observed architecture comparison service.
 */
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
  private async resolveUniqueNoteLocation(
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
    const rows = this.store.db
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

  constructor(options: WorkbenchGraphServiceOptions) {
    this.store = options.store;
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.defaultLineRef = options.defaultLineRef ?? 'main';
    this.defaultFreshnessMode = options.defaultFreshnessMode ?? 'hybrid';
    this.probeFn = options.probeFn ?? probeGitStatusV2;
    this.scheduler = new ReconcileScheduler({ probeFn: this.probeFn });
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
        const q = query?.trim().toLowerCase() ?? '';
        const out: NoteDigestProjectionRow[] = [];
        for (const r of rows) {
          const meta = parseMetaJson(r.meta_json);
          if (hasDecodeError(meta)) continue;
          const noteId = r.entity_id ?? noteRefFromFilePath(r.path)?.noteId ?? r.path;
          const topic = r.fts_topic || (typeof meta['topic'] === 'string' ? meta['topic'] : noteId);
          const conclusion = r.fts_conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
          if (q.length > 0) {
            const hay = `${noteId}\0${topic}\0${conclusion}\0${r.path}`.toLowerCase();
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
      listKnowledgeSources: () => this.listKnowledgeSources(),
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

  private upsertKnowledgeAndSyncFts(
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
    const row = this.store.db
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
    this.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(docId);
    if (kind === 'note' && decodedNote) {
      this.store.db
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

  private async scanKnowledgeFiles(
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

  /**
   * Reconcile `.workbench/` disk files against `workbench_knowledge_files` (`gitBlobId` staleness)
   * and refresh `workbench_notes_fts` cleanly inside `store.atomic()`.
   */
  async reconcile(
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger } = {},
    signal?: AbortSignal,
  ): Promise<ReconcileReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const trigger: ReconcileTrigger = opts.trigger ?? 'manual';
    // 在扫描知识目录前先记录基准知识锚点，扫描写库结束后复核窗口一致性。
    const beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
      probeFn: this.probeFn,
      signal,
    });

    const existingRows = this.store.db
      .prepare(
        `SELECT doc_id, path, kind, blob_sha, verify_state, verify_reason, meta_json, entity_id, codec_rev, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ?`,
      )
      .all(repoKey, lineRef) as ExistingKnowledgeRow[];
    const existingByPath = new Map(existingRows.map(r => [r.path, r]));

    const ftsJoinRows = this.store.db
      .prepare(
        `SELECT kf.doc_id
         FROM workbench_knowledge_files kf
         JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
         WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
      )
      .all(repoKey, lineRef) as Array<{ doc_id: number | bigint }>;
    const existingFtsDocIds = new Set(ftsJoinRows.map(r => Number(r.doc_id)));

    const scanResult = await this.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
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
          // 严禁在此按现行磁盘重采 basisHashes，始终以笔记头部随 Git 提交的基准为准。
          const basisHashes = decoded.basisHashes ? { ...decoded.basisHashes } : {};
          Object.assign(meta, buildNoteMeta(decoded, basisHashes));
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
      if (decodedNote && decodedNote.basisFiles.length > 0) {
        const hasMissingBaseline = decodedNote.basisFiles.some(
          bp => typeof decodedNote?.basisHashes?.[bp] !== 'string',
        );
        if (hasMissingBaseline) {
          reasonsSet.add('basis_unbaselined');
        } else {
          reasonsSet.delete('basis_unbaselined');
        }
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
      this.store.atomic(() => {
        const selectCurrent = this.store.db.prepare(
          'SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?',
        );

        for (const row of deletableRows) {
          const cur = selectCurrent.get(repoKey, lineRef, row.path) as
            | { doc_id: number | bigint; write_rev: number }
            | undefined;
          if (!cur || Number(cur.doc_id) !== Number(row.doc_id) || Number(cur.write_rev) !== Number(row.write_rev)) {
            continue;
          }
          const curDocId = Number(cur.doc_id);
          this.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(curDocId);
          this.store.db.prepare('DELETE FROM workbench_knowledge_files WHERE doc_id = ?').run(curDocId);
          removed += 1;
        }

        for (const item of upserts) {
          const cur = selectCurrent.get(repoKey, lineRef, item.file.relPath) as
            | { doc_id: number | bigint; write_rev: number }
            | undefined;
          if (item.prev) {
            if (
              !cur
              || Number(cur.doc_id) !== Number(item.prev.doc_id)
              || Number(cur.write_rev) !== Number(item.prev.write_rev)
            ) {
              continue;
            }
          } else if (cur) {
            continue;
          }

          this.upsertKnowledgeAndSyncFts(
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
    }

    // 针对带 basisFiles 的笔记校验外部源码与老文档指纹，仅增减依据类原因，绝不冲掉 external_edit/merged 等历史未核验状态。
    const noteRowsForBasisCheck = this.store.db
      .prepare(
        `SELECT doc_id, path, verify_state, verify_reason, meta_json, write_rev
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note'`,
      )
      .all(repoKey, lineRef) as Array<{
        doc_id: number | bigint;
        path: string;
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
    }> = [];
    for (const row of noteRowsForBasisCheck) {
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
      for (const bp of basisFiles) allBasisPaths.add(bp);
      parsedBasisRows.push({ row, meta, basisFiles, basisHashes });
    }

    if (allBasisPaths.size > 0) {
      const liveBasis = await computeBasisHashes(realRoot, [...allBasisPaths]);
      const missingSet = new Set(liveBasis.missing);
      const pendingBasisUpdates: Array<{
        docId: number;
        writeRev: number;
        path: string;
        nextState: VerifyState;
        nextReason: VerifyReason;
        nextMetaJson: string;
      }> = [];

      for (const item of parsedBasisRows) {
        const hasMissing = item.basisFiles.some(bp => missingSet.has(bp));
        const hasUnbaselined = item.basisFiles.some(bp => typeof item.basisHashes[bp] !== 'string');
        const hasChanged = item.basisFiles.some(bp => {
          const expected = item.basisHashes[bp];
          const actual = liveBasis.hashes[bp];
          return typeof expected === 'string' && actual !== undefined && actual !== expected;
        });

        const reasons = extractVerifyReasons(item.meta, item.row.verify_state, item.row.verify_reason);
        const prevReasonsJson = JSON.stringify(projectVerifyState(reasons).verifyReasons);

        for (const br of BASIS_PENDING_REASONS) {
          reasons.delete(br);
        }
        if (hasMissing) reasons.add('basis_missing');
        if (hasChanged) reasons.add('basis_changed');
        if (hasUnbaselined) reasons.add('basis_unbaselined');

        const projected = projectVerifyState(reasons);
        const nextReasonsJson = JSON.stringify(projected.verifyReasons);
        if (projected.verifyState === 'needs_verification') {
          stalePathsSet.add(item.row.path);
        } else {
          stalePathsSet.delete(item.row.path);
        }

        if (
          projected.verifyState !== item.row.verify_state
          || projected.verifyReason !== item.row.verify_reason
          || prevReasonsJson !== nextReasonsJson
        ) {
          const nextMeta = { ...item.meta, verifyReasons: projected.verifyReasons };
          pendingBasisUpdates.push({
            docId: Number(item.row.doc_id),
            writeRev: item.row.write_rev,
            path: item.row.path,
            nextState: projected.verifyState,
            nextReason: projected.verifyReason,
            nextMetaJson: JSON.stringify(nextMeta),
          });
        }
      }

      if (pendingBasisUpdates.length > 0) {
        const staleOverrides: Array<{ path: string; isStale: boolean }> = [];
        this.store.atomic(() => {
          const updateStmt = this.store.db.prepare(
            `UPDATE workbench_knowledge_files
             SET verify_state = ?, verify_reason = ?, meta_json = ?, updated_at = ?, write_rev = write_rev + 1
             WHERE doc_id = ? AND write_rev = ?`,
          );
          const rereadStmt = this.store.db.prepare(
            'SELECT verify_state FROM workbench_knowledge_files WHERE doc_id = ?',
          );
          for (const upd of pendingBasisUpdates) {
            const res = updateStmt.run(
              upd.nextState,
              upd.nextReason,
              upd.nextMetaJson,
              now,
              upd.docId,
              upd.writeRev,
            );
            // 若 CAS 竞争失败，重读已提交状态以决定 stalePathsSet，避免污染提示快照。
            if (Number(res.changes) === 0) {
              const latest = rereadStmt.get(upd.docId) as { verify_state: VerifyState } | undefined;
              staleOverrides.push({
                path: upd.path,
                isStale: latest?.verify_state === 'needs_verification',
              });
            }
          }
        });
        for (const ov of staleOverrides) {
          if (ov.isStale) stalePathsSet.add(ov.path);
          else stalePathsSet.delete(ov.path);
        }
      }
    }

    const afterKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
      probeFn: this.probeFn,
      signal,
    });
    this.knowledgeAnchorsByScope.set(
      `${repoKey}\0${lineRef}`,
      reconcileCaptureWindowAnchor(beforeKnowledgeAnchor, afterKnowledgeAnchor),
    );

    const stalePaths = [...stalePathsSet].sort();
    return {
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
  }

  private loadCatalogFromSqlCache(repoKey: string, lineRef: string): LoadedArchitectureCatalog | null {
    const rows = this.store.db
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

  /**
   * Read and validate the formal catalog from `.workbench/architecture.json` and `.workbench/modules/*.json`.
   */
  async loadArchitecture(workspaceRoot: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const scanResult = await this.scanKnowledgeFiles(realRoot, { includeNotes: false }, signal);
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
  async writeArchitecture(
    workspaceRoot: string,
    arch: ArchitectureFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    const bytes = encodeArchitectureFile(arch);
    const { realRoot } = await writeFileAtomicUnderRoot(workspaceRoot, ARCHITECTURE_FILE_PATH, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    this.upsertCleanKnowledgeRow(realRoot, lineRef, ARCHITECTURE_FILE_PATH, 'architecture', blobSha, {
      moduleCount: arch.modules.length,
      architecture: arch,
    }, null);
    this.knowledgeAnchorsByScope.set(
      `${repoKeyFor(realRoot)}\0${lineRef}`,
      await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn }),
    );
    return { path: ARCHITECTURE_FILE_PATH, blobSha };
  }

  /**
   * Persist `.workbench/modules/<id>.json` atomically and record clean platform state in SQLite.
   */
  async writeModule(
    workspaceRoot: string,
    mod: ModuleFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    if (!validateSafeRelativeSegment(mod.id)) {
      throw new Error(`unsafe module id: ${mod.id}`);
    }
    const relPath = `${MODULES_DIRECTORY}/${mod.id}.json`;
    const bytes = encodeModuleFile(mod);
    const { realRoot } = await writeFileAtomicUnderRoot(workspaceRoot, relPath, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    this.upsertCleanKnowledgeRow(realRoot, lineRef, relPath, 'module', blobSha, {
      moduleId: mod.id,
      name: mod.name,
      module: mod,
    }, mod.id);
    this.knowledgeAnchorsByScope.set(
      `${repoKeyFor(realRoot)}\0${lineRef}`,
      await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn }),
    );
    return { path: relPath, blobSha };
  }

  private upsertCleanKnowledgeRow(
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
    this.store.atomic(() => {
      this.upsertKnowledgeAndSyncFts(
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

  /**
   * Write or revise a structured `.workbench/notes/<bucket>/<noteId>.md` atomically and index it in FTS5.
   * Uses per-note lock, unique path resolution, field-level preservation on existing noteId, and CAS guards.
   */
  async recordNote(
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
    const lineRef = opts.lineRef ?? this.defaultLineRef;

    const noteId =
      input.noteId
      ?? `${slugify(input.topic)}-${createHash('sha1').update(`${formatAnchorString(anchor)}\0${input.topic}\0${Date.now()}`).digest('hex').slice(0, 8)}`;

    return this.withNoteLock(realRoot, noteId, async () => {
      const loc = await this.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, noteId);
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

      // 将 basisHashes 写入笔记头随 Git 持久化（无 basisFiles 时省略以兼容旧测试快照）。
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
        ? (this.store.db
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
        committedWriteRev = this.store.atomic(() => {
          if (existingRow) {
            const cur = this.store.db
              .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
              .get(repoKey, lineRef, relPath) as { doc_id: number | bigint; write_rev: number } | undefined;
            if (!cur || Number(cur.doc_id) !== Number(existingRow.doc_id) || Number(cur.write_rev) !== Number(existingRow.write_rev)) {
              throw new Error('__CAS_CONFLICT__');
            }
          }
          this.upsertKnowledgeAndSyncFts(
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
          const after = this.store.db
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

      this.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn }),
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
  async verifyNote(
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
    const lineRef = opts.lineRef ?? this.defaultLineRef;

    return this.withNoteLock(realRoot, trimmedId, async () => {
      const loc = await this.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, trimmedId);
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

      const now = new Date().toISOString();
      const updatedNote: NoteFileV1 = {
        ...decoded,
        trustState: 'verified',
        updatedBy: opts.updatedBy?.trim() || decoded.updatedBy || 'scribe',
        updatedAt: now,
        ...(Object.keys(basisCheck.hashes).length > 0 ? { basisHashes: basisCheck.hashes } : {}),
      };
      const nextBytes = encodeNoteFile(updatedNote);
      const nextBlobSha = gitBlobId(nextBytes, 'sha1');
      const meta = buildNoteMeta(updatedNote, basisCheck.hashes, []);

      if (loc.row) {
        const pre = this.store.db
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
        committedWriteRev = this.store.atomic(() => {
          if (loc.row) {
            const cur = this.store.db
              .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
              .get(repoKey, lineRef, loc.path) as { doc_id: number | bigint; write_rev: number } | undefined;
            if (!cur || Number(cur.doc_id) !== Number(loc.row.doc_id) || Number(cur.write_rev) !== Number(loc.row.write_rev)) {
              throw new Error('__CAS_CONFLICT__');
            }
          }
          this.upsertKnowledgeAndSyncFts(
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
          const after = this.store.db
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

      this.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn }),
      );

      return { status: 'verified', noteId: trimmedId, path: loc.path, blobSha: nextBlobSha, writeRev: committedWriteRev };
    });
  }

  /**
   * 归档删除不再需要的草稿/废弃笔记：按锁与 write_rev CAS 校验未发生并发修订后删除索引与磁盘文件。
   */
  async archiveNote(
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
    const lineRef = opts.lineRef ?? this.defaultLineRef;

    return this.withNoteLock(realRoot, trimmedId, async () => {
      const loc = await this.resolveUniqueNoteLocation(realRoot, repoKey, lineRef, trimmedId);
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
        const deleted = this.store.atomic(() => {
          const cur = this.store.db
            .prepare('SELECT doc_id, write_rev FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .get(repoKey, lineRef, loc.path) as { doc_id: number | bigint; write_rev: number } | undefined;
          if (!cur || Number(cur.doc_id) !== Number(loc.row!.doc_id) || Number(cur.write_rev) !== Number(loc.row!.write_rev)) {
            return false;
          }
          const delRow = this.store.db
            .prepare('DELETE FROM workbench_knowledge_files WHERE doc_id = ? AND write_rev = ?')
            .run(Number(cur.doc_id), Number(cur.write_rev));
          if (Number(delRow.changes) !== 1) {
            return false;
          }
          this.store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(Number(cur.doc_id));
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

      this.knowledgeAnchorsByScope.set(
        `${repoKey}\0${lineRef}`,
        await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn }),
      );

      return { status: 'archived', noteId: trimmedId, path: loc.path };
    });
  }

  /**
   * Compare `.workbench/` formal catalog against M1 observed multi-language dependency graph.
   */
  async compareArchitecture(
    workspaceRoot: string,
    opts: { prefix?: string; persistSnapshot?: boolean; maxBytes?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
    signal?: AbortSignal,
  ): Promise<CompareArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? this.defaultFreshnessMode;

    let catalog: LoadedArchitectureCatalog;
    let beforeKnowledgeAnchor: WorkspaceAnchor;
    if (mode === 'strict') {
      // strict 模式先采知识锚再实盘加载目录，避免给旧读取盖上新提交锚点。
      beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
        probeFn: this.probeFn,
        signal,
      });
      catalog = await this.loadArchitecture(realRoot, signal);
    } else if (mode === 'hybrid') {
      await this.scheduler.ensureFresh(realRoot, repoKey, lineRef, 'hybrid', this.runReconcileBound, signal);
      const cached = this.loadCatalogFromSqlCache(repoKey, lineRef);
      if (cached) {
        catalog = cached;
        beforeKnowledgeAnchor =
          this.knowledgeAnchorsByScope.get(`${repoKey}\0${lineRef}`) ?? unknownAnchor('knowledge');
      } else {
        beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
          probeFn: this.probeFn,
          signal,
        });
        catalog = await this.loadArchitecture(realRoot, signal);
      }
    } else {
      const cached = this.loadCatalogFromSqlCache(repoKey, lineRef);
      if (cached) {
        catalog = cached;
        beforeKnowledgeAnchor =
          this.knowledgeAnchorsByScope.get(`${repoKey}\0${lineRef}`) ?? unknownAnchor('knowledge');
      } else {
        beforeKnowledgeAnchor = await captureWorkspaceAnchor(realRoot, 'knowledge', {
          probeFn: this.probeFn,
          signal,
        });
        catalog = await this.loadArchitecture(realRoot, signal);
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
      probeFn: this.probeFn,
      signal,
    });
    const graphRes = await this.getCodeAnalysis().captureFileGraph(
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
    const summary = summarizeFormalDiff(findings, opts.maxBytes ?? MAX_OUTPUT_BYTES);
    const [afterWorkspaceAnchor, afterKnowledgeAnchor] = await Promise.all([
      captureWorkspaceAnchor(realRoot, 'workspace', { probeFn: this.probeFn, signal }),
      captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn, signal }),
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
      this.store.atomic(() => {
        this.store.db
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

  /**
   * Search tracked `.workbench/` notes (hybrid FTS5 trigram + short-term filter + BM25/snippet),
   * SQLite-cached modules, and knowledge files with unified ranking and exact `total` / `hasMore`.
   */
  async find(
    workspaceRoot: string,
    query: string,
    opts: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
    signal?: AbortSignal,
  ): Promise<GraphFindResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? this.defaultFreshnessMode;
    await this.scheduler.ensureFresh(realRoot, repoKey, lineRef, mode, this.runReconcileBound, signal);
    const kind = opts.kind ?? 'all';
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const trimmed = query.trim();
    const fullPhraseLower = trimmed.toLowerCase();
    const rawTerms = trimmed.length > 0 ? trimmed.split(/\s+/).filter(Boolean) : [];
    const termsLower = [...new Set(rawTerms.map(t => t.toLowerCase()))];
    const longTerms = rawTerms.filter(t => Array.from(t).length >= 3);
    const shortTermsLower = termsLower.filter(t => Array.from(t).length < 3);

    type RankedHit = {
      hit: GraphFindHit;
      matchTier: number;
      fieldTier: number;
      intraScore: number;
      kindOrder: number;
      pathKey: string;
      idKey: string;
    };

    const ranked: RankedHit[] = [];

    if (trimmed.length > 0 && (kind === 'note' || kind === 'all')) {
      type NoteCandidateRow = {
        path: string;
        verify_state: VerifyState;
        note_id: string;
        anchor: string;
        topic: string;
        conclusion: string;
        body: string;
        raw_bm25: number;
        body_snippet: string;
        auto_snippet: string;
      };

      let rows: NoteCandidateRow[];
      if (longTerms.length > 0) {
        const matchExpr = longTerms.map(t => ftsTrigramPhrase(t)).join(' AND ');
        rows = this.store.db
          .prepare(
            `SELECT kf.path, kf.verify_state, f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    bm25(workbench_notes_fts, 0.0, 0.0, 4.0, 6.0, 2.0, 1.0) AS raw_bm25,
                    snippet(workbench_notes_fts, 5, '', '', '…', 24) AS body_snippet,
                    snippet(workbench_notes_fts, -1, '', '', '…', 24) AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
               AND workbench_notes_fts MATCH ?`,
          )
          .all(repoKey, lineRef, matchExpr) as NoteCandidateRow[];
      } else {
        rows = this.store.db
          .prepare(
            `SELECT kf.path, kf.verify_state, f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
          )
          .all(repoKey, lineRef) as NoteCandidateRow[];
      }

      for (const row of rows) {
        const fieldsByTier = [
          { tier: 3, values: [row.topic] },
          { tier: 2, values: [row.anchor, row.conclusion] },
          { tier: 1, values: [row.body] },
        ] as const;

        if (shortTermsLower.length > 0) {
          const allValuesLower = fieldsByTier.flatMap(g => g.values.map(v => v.toLowerCase()));
          if (!shortTermsLower.every(st => allValuesLower.some(v => v.includes(st)))) {
            continue;
          }
        }

        const metrics = matchPositionMetrics(fieldsByTier, fullPhraseLower, termsLower);
        if (!metrics.matched) continue;

        let intraScore = 1 / (1 + metrics.firstCodePointPos);
        if (longTerms.length > 0 && row.raw_bm25 < 0) {
          const posBm25 = -row.raw_bm25;
          intraScore = posBm25 / (1 + posBm25);
        }

        const chosenSnippet =
          longTerms.length > 0 && shortTermsLower.length === 0
            ? (row.body_snippet || row.auto_snippet || extractTextSnippet(row.body, rawTerms))
            : extractTextSnippet(row.body, rawTerms);

        ranked.push({
          hit: {
            kind: 'note',
            id: row.note_id,
            title: row.topic,
            subtitle: `${row.anchor} — ${row.conclusion}`,
            snippet: chosenSnippet,
            path: row.path,
            verifyState: row.verify_state,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          intraScore,
          kindOrder: 0,
          pathKey: row.path,
          idKey: row.note_id,
        });
      }
    }

    if (kind === 'module' || kind === 'all') {
      const catalog =
        mode === 'strict'
          ? await this.loadArchitecture(realRoot, signal)
          : (this.loadCatalogFromSqlCache(repoKey, lineRef) ?? (await this.loadArchitecture(realRoot, signal)));
      for (const mod of catalog.modules) {
        const fieldsByTier = [
          { tier: 3, values: [mod.id, mod.name] },
          { tier: 2, values: [mod.responsibility, ...mod.paths] },
        ] as const;
        const metrics = matchPositionMetrics(fieldsByTier, fullPhraseLower, termsLower);
        if (!metrics.matched) continue;
        const modPath = `${MODULES_DIRECTORY}/${mod.id}.json`;
        ranked.push({
          hit: {
            kind: 'module',
            id: mod.id,
            title: mod.name,
            subtitle: mod.paths.join(', '),
            snippet: mod.responsibility,
            path: modPath,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          intraScore: termsLower.length === 0 ? 1 : 1 / (1 + metrics.firstCodePointPos),
          kindOrder: 1,
          pathKey: modPath,
          idKey: mod.id,
        });
      }
    }

    if (kind === 'file' || kind === 'all') {
      type FileCandidateRow = {
        path: string;
        kind: string;
        verify_state: VerifyState;
      };
      const rows = (
        termsLower.length === 1
          ? this.store.db
              .prepare(
                `SELECT path, kind, verify_state
                 FROM workbench_knowledge_files
                 WHERE repo_key = ? AND line_ref = ? AND LOWER(path) LIKE ? ESCAPE '\\'
                 ORDER BY path ASC`,
              )
              .all(repoKey, lineRef, `%${escapeSqlLike(termsLower[0]!)}%`)
          : this.store.db
              .prepare(
                `SELECT path, kind, verify_state
                 FROM workbench_knowledge_files
                 WHERE repo_key = ? AND line_ref = ?
                 ORDER BY path ASC`,
              )
              .all(repoKey, lineRef)
      ) as FileCandidateRow[];

      for (const row of rows) {
        const metrics = matchPositionMetrics([{ tier: 3, values: [row.path] }], fullPhraseLower, termsLower);
        if (!metrics.matched) continue;
        ranked.push({
          hit: {
            kind: 'file',
            id: row.path,
            title: row.path,
            subtitle: row.kind,
            snippet: row.verify_state ? `verify_state=${row.verify_state}` : 'clean',
            path: row.path,
            verifyState: row.verify_state,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          intraScore: termsLower.length === 0 ? 1 : 1 / (1 + metrics.firstCodePointPos),
          kindOrder: 2,
          pathKey: row.path,
          idKey: row.path,
        });
      }
    }

    ranked.sort((a, b) => {
      if (b.matchTier !== a.matchTier) return b.matchTier - a.matchTier;
      if (b.fieldTier !== a.fieldTier) return b.fieldTier - a.fieldTier;
      if (b.intraScore !== a.intraScore) return b.intraScore - a.intraScore;
      if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
      if (a.pathKey !== b.pathKey) return a.pathKey < b.pathKey ? -1 : 1;
      return a.idKey < b.idKey ? -1 : a.idKey > b.idKey ? 1 : 0;
    });

    const total = ranked.length;
    const hasMore = total > limit;
    const bounded = ranked.slice(0, limit).map(entry => entry.hit);
    return {
      query,
      kind,
      total,
      hasMore,
      hits: bounded,
    };
  }

  /**
   * Inspect a knowledge target: `architecture` / `overview`, `module:<id>`, `note:<id>`, or a file path.
   */
  async look(
    workspaceRoot: string,
    target: string,
    opts: { depth?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
    signal?: AbortSignal,
  ): Promise<GraphLookResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? this.defaultFreshnessMode;
    await this.scheduler.ensureFresh(realRoot, repoKey, lineRef, mode, this.runReconcileBound, signal);
    const trimmed = target.trim();
    const depth = Math.max(1, Math.min(opts.depth ?? 1, 3));

    if (trimmed.startsWith('note:')) {
      const noteId = trimmed.slice('note:'.length).trim();
      const indexedRows = this.store.db
        .prepare(
          `SELECT path, verify_state, verify_reason, meta_json
           FROM workbench_knowledge_files
           WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id = ?
           ORDER BY path ASC`,
        )
        .all(repoKey, lineRef, noteId) as Array<{
          path: string;
          verify_state: VerifyState;
          verify_reason: VerifyReason;
          meta_json: string;
        }>;

      const formatNoteLookText = async (
        decoded: NoteFileV1,
        verifyState: VerifyState,
        verifyReason: VerifyReason,
        storedHashes: Record<string, string>,
      ): Promise<{
        text: string;
        effectiveFreshness: string;
        basisStatus: Record<string, 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error'>;
      }> => {
        const effectiveHashes =
          Object.keys(storedHashes).length > 0 ? storedHashes : (decoded.basisHashes ?? {});
        const liveBasis = await computeBasisHashes(realRoot, decoded.basisFiles);
        const missingSet = new Set(liveBasis.missing);
        const errorMap = new Map(liveBasis.errors.map(e => [e.path, e.reason]));
        const basisStatus: Record<string, 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error'> = {};
        let hasMissing = false;
        let hasChanged = false;
        let hasUnbaselined = false;
        let hasError = false;

        for (const bp of decoded.basisFiles) {
          if (missingSet.has(bp)) {
            basisStatus[bp] = 'missing';
            hasMissing = true;
          } else if (errorMap.has(bp)) {
            basisStatus[bp] = 'error';
            hasError = true;
          } else if (typeof effectiveHashes[bp] !== 'string') {
            basisStatus[bp] = 'unbaselined';
            hasUnbaselined = true;
          } else if (liveBasis.hashes[bp] !== undefined && liveBasis.hashes[bp] !== effectiveHashes[bp]) {
            basisStatus[bp] = 'changed';
            hasChanged = true;
          } else {
            basisStatus[bp] = 'ok';
          }
        }

        // 实时检测到的缺依据/漂移/访问异常优先于历史 verified 标签，防止同卡出现互相矛盾的结论。
        let effectiveFreshness: string;
        if (hasMissing) {
          effectiveFreshness = 'stale:basis_missing';
        } else if (hasChanged) {
          effectiveFreshness = 'stale:basis_changed';
        } else if (hasError) {
          effectiveFreshness = 'stale:basis_access_error';
        } else if (hasUnbaselined) {
          effectiveFreshness = 'stale:basis_unbaselined';
        } else {
          effectiveFreshness = formatFreshnessBadge(decoded.trustState, verifyState, verifyReason);
        }

        const extraStr =
          decoded.extraAnchors.length > 0
            ? decoded.extraAnchors.map(formatAnchorString).join(', ')
            : '(none)';
        const basisStr =
          decoded.basisFiles.length > 0
            ? decoded.basisFiles.map(bp => `${bp} [${basisStatus[bp]}]`).join(', ')
            : '(none)';
        const headerLines = [
          `# Note: ${decoded.topic}`,
          `- ID: ${decoded.id}`,
          `- Anchor: ${formatAnchorString(decoded.anchor)}`,
          `- Extra Anchors: ${extraStr}`,
          `- Kind: ${decoded.kind}`,
          `- Freshness: ${effectiveFreshness}`,
          ...(decoded.updatedBy || decoded.updatedAt
            ? [`- Updated: ${decoded.updatedBy ?? 'unknown'} @ ${decoded.updatedAt ?? 'unknown'}`]
            : []),
          ...(decoded.supersedes ? [`- Supersedes: note:${decoded.supersedes}`] : []),
          `- Basis Paths: ${basisStr}`,
          `- Conclusion: ${decoded.conclusion}`,
          '',
          decoded.body,
        ];
        return { text: headerLines.join('\n'), effectiveFreshness, basisStatus };
      };

      if (indexedRows.length > 0) {
        const boundary = await PathBoundary.create(realRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        for (const row of indexedRows) {
          try {
            const buf = await boundary.readRaw(row.path, MAX_KNOWLEDGE_FILE_BYTES);
            const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const decoded = decodeNoteFile(row.path, bytes);
            if (typeof decoded !== 'string') {
              const rowMeta = parseMetaJson(row.meta_json);
              const rawHashes = rowMeta['basisHashes'];
              const storedHashes =
                rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
                  ? (rawHashes as Record<string, string>)
                  : {};
              const rendered = await formatNoteLookText(
                decoded,
                row.verify_state,
                row.verify_reason,
                storedHashes,
              );
              const bounded = truncateMarkdown(rendered.text);
              return finalizeLookResult({
                status: 'ready',
                target,
                resolvedKind: 'note',
                data: {
                  path: row.path,
                  note: decoded,
                  verifyState: row.verify_state,
                  verifyReason: row.verify_reason,
                  effectiveFreshness: rendered.effectiveFreshness,
                  basisStatus: rendered.basisStatus,
                },
                summary: bounded.text,
                truncated: bounded.truncated,
              });
            }
          } catch {
            // Try next matching candidate or return not_found below.
          }
        }
        return finalizeLookResult({
          status: 'not_found',
          target,
          resolvedKind: 'note',
          data: {},
          summary: `Note not found: ${noteId}`,
          truncated: false,
        });
      }

      const hasAnyIndexedNote = this.store.db
        .prepare("SELECT 1 FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND kind = 'note' LIMIT 1")
        .get(repoKey, lineRef);

      if (!hasAnyIndexedNote) {
        const scanResult = await this.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
        for (const file of scanResult.files) {
          if (file.kind !== 'note') continue;
          const decoded = decodeNoteFile(file.relPath, file.bytes);
          if (typeof decoded !== 'string' && decoded.id === noteId) {
            const rendered = await formatNoteLookText(decoded, null, null, decoded.basisHashes ?? {});
            const bounded = truncateMarkdown(rendered.text);
            return finalizeLookResult({
              status: 'ready',
              target,
              resolvedKind: 'note',
              data: {
                path: file.relPath,
                note: decoded,
                effectiveFreshness: rendered.effectiveFreshness,
                basisStatus: rendered.basisStatus,
              },
              summary: bounded.text,
              truncated: bounded.truncated,
            });
          }
        }
      }

      return finalizeLookResult({
        status: 'not_found',
        target,
        resolvedKind: 'note',
        data: {},
        summary: `Note not found: ${noteId}`,
        truncated: false,
      });
    }

    const catalog = await this.loadArchitecture(realRoot, signal);
    const staleRows = this.listStaleRows(repoKey, lineRef);

    if (trimmed === '' || trimmed === 'architecture' || trimmed === 'overview' || trimmed === '.') {
      const lines = [
        `## Architecture Overview (${catalog.status})`,
        `- Modules: ${catalog.modules.length}`,
        `- Dependencies: ${catalog.adopted?.dependencies.length ?? 0}`,
        `- Catalog conflicts: ${catalog.conflicts.length}`,
        `- Stale .workbench files: ${staleRows.length}`,
      ];
      for (const mod of catalog.modules) {
        lines.push(`- **${mod.id}** (${mod.name}): ${mod.responsibility} [${mod.paths.join(', ')}]`);
      }
      if (staleRows.length > 0) {
        lines.push(``);
        lines.push(`### Needs Verification`);
        for (const s of staleRows.slice(0, 12)) {
          lines.push(`- \`${s.path}\` (${s.verifyReason ?? 'external_edit'})`);
        }
      }
      const bounded = truncateMarkdown(lines.join('\n'));
      return finalizeLookResult({
        status: 'ready',
        target: trimmed || 'architecture',
        resolvedKind: 'architecture',
        data: {
          catalogStatus: catalog.status,
          modules: catalog.modules,
          dependencies: catalog.adopted?.dependencies ?? [],
          conflicts: catalog.conflicts,
          issues: catalog.issues,
          staleFiles: staleRows,
        },
        summary: bounded.text,
        truncated: bounded.truncated,
      });
    }

    const explicitModuleId = trimmed.startsWith('module:') ? trimmed.slice('module:'.length).trim() : null;
    const matchedModule = catalog.modules.find(
      m => m.id === (explicitModuleId ?? trimmed),
    );
    if (matchedModule || explicitModuleId !== null) {
      if (!matchedModule) {
        return finalizeLookResult({
          status: 'not_found',
          target,
          resolvedKind: 'module',
          data: {},
          summary: `Module not found: ${explicitModuleId}`,
          truncated: false,
        });
      }
      const relatedNotes = await this.find(realRoot, `module:${matchedModule.id}`, { kind: 'note', limit: 20, lineRef });
      const allIndexedNotes = this.listIndexedNotes(repoKey, lineRef);
      const linkedNotes = allIndexedNotes.filter(
        note =>
          anchorMatchesModuleId(note.anchorStr, matchedModule.id)
          || note.extraAnchors.some(extra => anchorMatchesModuleId(extra, matchedModule.id)),
      );

      const lines = [
        `## Module \`${matchedModule.id}\` (${matchedModule.name})`,
        `- Responsibility: ${matchedModule.responsibility}`,
        `- Paths: ${matchedModule.paths.join(', ') || '(none)'}`,
        `- DependsOn: ${matchedModule.dependsOn.map(d => `${d.to} (${d.reason})`).join('; ') || '(none)'}`,
        `- Interfaces: ${matchedModule.interfaces.map(i => `${i.id}: ${i.paths.join(', ')}`).join('; ') || '(none)'}`,
        `- Linked notes: ${linkedNotes.length}`,
      ];

      // 按三跳渐进路由卡形式分组渲染决策/老文档指针、动态调用链与一线笔记。
      const formatModuleNoteCard = (n: IndexedNoteSummary): string => {
        const viaExtra = !anchorMatchesModuleId(n.anchorStr, matchedModule.id) ? ' via extra_anchor' : '';
        const nextHops = [n.anchorStr, ...n.extraAnchors].filter(a => !anchorMatchesModuleId(a, matchedModule.id));
        const basisPart = n.basisFiles.length > 0 ? ` | basis: ${n.basisFiles.join(', ')}` : '';
        const nextPart = nextHops.length > 0 ? ` | next: ${nextHops.join(', ')}` : '';
        const badge = formatFreshnessBadge(n.trustState, n.verifyState, n.verifyReason);
        return `- \`note:${n.noteId}\` [${n.kind}${viaExtra}] ${n.topic}: ${n.conclusion}${basisPart}${nextPart} (${badge})`;
      };

      const decisions = linkedNotes.filter(n => n.kind === 'decision' || n.kind === 'tradeoff' || n.kind === 'preference');
      const flows = linkedNotes.filter(n => n.kind === 'flow' || n.kind === 'link');
      const others = linkedNotes.filter(
        n => n.kind !== 'decision' && n.kind !== 'tradeoff' && n.kind !== 'preference' && n.kind !== 'flow' && n.kind !== 'link',
      );
      if (decisions.length > 0) {
        lines.push('', '### Decisions & External Docs', ...decisions.slice(0, 12).map(formatModuleNoteCard));
      }
      if (flows.length > 0) {
        lines.push('', '### Dynamic Flows & Links', ...flows.slice(0, 12).map(formatModuleNoteCard));
      }
      if (others.length > 0) {
        lines.push('', '### Notes & Pitfalls', ...others.slice(0, 12).map(formatModuleNoteCard));
      }

      let observed: Partial<Record<'symbols', SymbolQueryResult>> | undefined;
      if (depth >= 2 && matchedModule.paths[0] && matchedModule.paths[0] !== '.') {
        observed = {
          symbols: await this.getCodeAnalysis().querySymbols(
            realRoot,
            { prefix: matchedModule.paths[0], limit: 20, freshnessMode: mode },
            signal,
          ),
        };
      }
      const bounded = truncateMarkdown(lines.join('\n'));
      const linkedCards = linkedNotes.slice(0, 36).map(toRoutingCard);
      return finalizeLookResult({
        status: 'ready',
        target,
        resolvedKind: 'module',
        data: {
          module: matchedModule,
          notes: relatedNotes.hits,
          totalLinkedNotes: linkedNotes.length,
          linkedNotes: linkedCards,
          ...(observed ? { observed } : {}),
        },
        summary: bounded.text,
        truncated: bounded.truncated,
      });
    }

    const filePath = trimmed.startsWith('file:') ? trimmed.slice('file:'.length).trim() : trimmed;
    if (!isSafeCatalogPath(filePath)) {
      return finalizeLookResult({
        status: 'invalid',
        target,
        resolvedKind: 'file',
        data: {},
        summary: `Invalid file path target: ${filePath}`,
        truncated: false,
      });
    }

    const ownership = pathOwnershipOf(
      filePath,
      catalog.modules.map(m => ({ value: m, paths: m.paths })),
    );
    const notes = await this.find(realRoot, filePath, { kind: 'note', limit: 10, lineRef });
    const fileAnchor = `file:${filePath}`;
    const referencedByNotes = this.listIndexedNotes(repoKey, lineRef).filter(
      note =>
        note.basisFiles.includes(filePath)
        || note.anchorStr === fileAnchor
        || note.extraAnchors.includes(fileAnchor),
    );
    const symbols = await this.getCodeAnalysis().querySymbols(
      realRoot,
      { path: filePath, limit: 30, freshnessMode: mode },
      signal,
    );

    const ownerSummary =
      ownership.status === 'owner'
        ? `${ownership.owner.id} (via ${ownership.prefix})`
        : ownership.status === 'tie'
          ? `ambiguous (${ownership.owners.map(o => o.id).join(', ')})`
          : 'ungrouped';

    const lines = [
      `## File \`${filePath}\``,
      `- Module owner: ${ownerSummary}`,
      `- Symbols (${symbols.items.length}): ${symbols.items.slice(0, 12).map(s => s.name ?? s.expression ?? '').filter(Boolean).join(', ') || '(none)'}`,
      `- Matching notes: ${notes.hits.length}`,
      `- Referenced by notes (basis/anchor): ${referencedByNotes.length}`,
    ];
    if (referencedByNotes.length > 0) {
      lines.push('', '### Reverse-Referenced Notes');
      for (const n of referencedByNotes.slice(0, 12)) {
        const badge = formatFreshnessBadge(n.trustState, n.verifyState, n.verifyReason);
        lines.push(`- \`note:${n.noteId}\` [${n.kind}] @ ${n.anchorStr}: ${n.conclusion} (${badge})`);
      }
    }
    const bounded = truncateMarkdown(lines.join('\n'));
    const referencedCards = referencedByNotes.slice(0, 36).map(toRoutingCard);
    return finalizeLookResult({
      status: 'ready',
      target,
      resolvedKind: 'file',
      data: {
        path: filePath,
        ownership:
          ownership.status === 'owner'
            ? { status: 'owner', moduleId: ownership.owner.id, prefix: ownership.prefix }
            : ownership.status === 'tie'
              ? { status: 'tie', moduleIds: ownership.owners.map(o => o.id), prefix: ownership.prefix }
              : { status: 'none' },
        symbols: symbols.items,
        notes: notes.hits,
        totalReferencedByNotes: referencedByNotes.length,
        referencedByNotes: referencedCards,
      },
      summary: bounded.text,
      truncated: bounded.truncated,
    });
  }

  private listIndexedNotes(repoKey: string, lineRef: string): IndexedNoteSummary[] {
    // 仅从元信息与 FTS 摘要字段投影轻量结构，禁止全表加载 f.body 正文。
    const rows = this.store.db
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

  /**
   * 确定性知识库体检（Doc Linter）：输出 P0 硬损坏 / P1 依据漂移 / P2 上下文卫生与切分信号。
   */
  async lintKnowledge(
    workspaceRoot: string,
    opts: KnowledgeLintOptions = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeDriftReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const maxNoteBodyBytes = opts.maxNoteBodyBytes ?? 4096;
    const maxModuleNotes = opts.maxModuleNotes ?? 8;
    const maxModuleTotalBytes = opts.maxModuleTotalBytes ?? 8192;

    const reconcileReport = await this.reconcile(realRoot, { lineRef, trigger: 'manual' }, signal);
    const catalog = await this.loadArchitecture(realRoot, signal);
    const anchor = await captureWorkspaceAnchor(realRoot, 'knowledge', { probeFn: this.probeFn, signal });
    const notes = this.listIndexedNotes(repoKey, lineRef);

    // 显式收集所有解码失败的架构/模块/笔记行，防止静默跳过导致坏库误报 clean。
    const decodeErrors: DecodeErrorIssue[] = [];
    const seenDecodePaths = new Set<string>();
    const rawMetaRows = this.store.db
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
    const validateOneAnchor = async (note: IndexedNoteSummary, rawAnchor: NoteAnchorV1 | null, rawStr: string): Promise<void> => {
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
      }
    };

    const allBasisPaths = new Set<string>();
    for (const note of notes) {
      await validateOneAnchor(note, note.anchor, note.anchorStr);
      for (const extraStr of note.extraAnchors) {
        await validateOneAnchor(note, parseAnchorString(extraStr), extraStr);
      }
      for (const bp of note.basisFiles) {
        allBasisPaths.add(bp);
      }
    }

    const liveBasis = await computeBasisHashes(realRoot, [...allBasisPaths]);
    const missingSet = new Set(liveBasis.missing);
    const errorMap = new Map(liveBasis.errors.map(e => [e.path, e.reason]));
    const missingBasisFiles: MissingBasisIssue[] = [];
    const basisAccessErrors: BasisAccessErrorIssue[] = [];
    const changedBasisNotes: ChangedBasisIssue[] = [];
    const unbaselinedBasisNotes: UnbaselinedBasisIssue[] = [];
    const staleBasisNoteIds = new Set<string>();

    for (const note of notes) {
      let hasMissing = false;
      let hasAccessError = false;
      const noteUnbaselined: string[] = [];
      const noteChanged: string[] = [];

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
          staleBasisNoteIds.add(note.noteId);
          noteChanged.push(bp);
        }
      }

      if (noteUnbaselined.length > 0) {
        unbaselinedBasisNotes.push({ noteId: note.noteId, path: note.path, basisPaths: noteUnbaselined });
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
    if (catalog.modules.length > 0) {
      try {
        const graphRes = await this.getCodeAnalysis().captureFileGraph(realRoot, {}, signal);
        if (graphRes.status === 'ready') {
          codeCoverageStatus = 'ready';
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
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        codeCoverageStatus = 'unavailable';
      }
    } else {
      codeCoverageStatus = 'ready';
    }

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
      catalogConflicts,
      decodeErrors,
      brokenAnchors,
      missingBasisFiles,
      changedBasisNotes,
      unbaselinedBasisNotes,
      basisAccessErrors,
      unownedSourceFiles: unownedSourceFiles.sort(),
      unownedSourceDirs: [...unownedDirSet].sort(),
      oversizedNotes,
      fragmentedModules,
      unverifiedObservedCount,
      flowCoverage,
      options: opts,
    });
  }

  private listStaleRows(
    repoKey: string,
    lineRef: string,
  ): Array<{ path: string; kind: string; verifyReason: VerifyReason }> {
    const rows = this.store.db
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
  async getStaleSummary(workspaceRoot: string, lineRef?: string): Promise<string | null> {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(workspaceRoot));
    } catch {
      return null;
    }
    const rows = this.listStaleRows(repoKeyFor(realRoot), lineRef ?? this.defaultLineRef);
    if (rows.length === 0) return null;
    const listed = rows
      .slice(0, 8)
      .map(r => `- ${r.path} (${r.verifyReason ?? 'external_edit'})`)
      .join('\n');
    const suffix = rows.length > 8 ? `\n- ...and ${rows.length - 8} more` : '';
    return `[.workbench/ verification needed]\n${listed}${suffix}`;
  }

  /**
   * Cold-start bootstrap: infer `.workbench/architecture.json` and `.workbench/modules/<id>.json`
   * from M1 `captureFileGraph`, grouped by module path and capped at `maxModules` (default 20).
   */
  async bootstrapArchitecture(
    workspaceRoot: string,
    opts: BootstrapArchitectureOptions = {},
    signal?: AbortSignal,
  ): Promise<BootstrapArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const graphRes = await this.getCodeAnalysis().captureFileGraph(realRoot, {}, signal);
    if (graphRes.status !== 'ready') {
      throw new Error(`captureFileGraph failed: ${graphRes.reason}`);
    }

    const sourceNodes = graphRes.value.nodes.filter(
      node => node.language !== 'other' && isSafeCatalogPath(node.path),
    );

    type ModuleBucket = { id: string; paths: Set<string>; files: Set<string> };
    const buckets = new Map<string, ModuleBucket>();
    for (const node of sourceNodes) {
      const { id, pathPrefix } = moduleGroupingForPath(node.path);
      if (!isSafeCatalogPath(pathPrefix)) continue;
      let bucket = buckets.get(id);
      if (!bucket) {
        bucket = { id, paths: new Set(), files: new Set() };
        buckets.set(id, bucket);
      }
      bucket.paths.add(pathPrefix);
      bucket.files.add(node.path);
    }

    const maxModules = Math.max(1, opts.maxModules ?? 20);
    const sorted = [...buckets.values()].sort((a, b) => {
      if (b.files.size !== a.files.size) return b.files.size - a.files.size;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let finalBuckets: ModuleBucket[];
    if (sorted.length > maxModules) {
      const keepCount = maxModules === 1 ? 0 : maxModules - 1;
      const kept = sorted.slice(0, keepCount);
      const overflow = sorted.slice(keepCount);
      const existingMisc = kept.find(b => b.id === 'misc');
      const miscBucket: ModuleBucket = existingMisc ?? { id: 'misc', paths: new Set(), files: new Set() };
      for (const extra of overflow) {
        for (const p of extra.paths) miscBucket.paths.add(p);
        for (const f of extra.files) miscBucket.files.add(f);
      }
      finalBuckets = existingMisc ? kept : [...kept, miscBucket];
    } else {
      finalBuckets = sorted;
    }

    finalBuckets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const computeDependsByModule = (activeBuckets: readonly ModuleBucket[]): Map<string, Set<string>> => {
      const fileToModule = new Map<string, string>();
      const deps = new Map<string, Set<string>>();
      for (const bucket of activeBuckets) {
        deps.set(bucket.id, new Set());
        for (const f of bucket.files) {
          fileToModule.set(f, bucket.id);
        }
      }
      for (const edge of graphRes.value.edges) {
        const fromMod = fileToModule.get(edge.from);
        const toMod = fileToModule.get(edge.to);
        if (fromMod && toMod && fromMod !== toMod) {
          deps.get(fromMod)?.add(toMod);
        }
      }
      return deps;
    };

    const isSrcOnlyBucket = (bucket: ModuleBucket): boolean =>
      bucket.paths.size > 0 && [...bucket.paths].every(p => p === 'src' || p.startsWith('src/'));

    // 分层单包仓库按 src/<subDir> 切分后易形成模块级双向依赖环（如 hono / stripe-node）；
    // 将成环的纯 src/* 子分桶合并回父模块 src，确保冷启动生成合法 DAG。
    let dependsByModule = computeDependsByModule(finalBuckets);
    while (finalBuckets.length > 1) {
      const bucketById = new Map(finalBuckets.map(b => [b.id, b] as const));
      const depEdges: { from: string; to: string }[] = [];
      for (const [from, tos] of dependsByModule.entries()) {
        for (const to of tos) depEdges.push({ from, to });
      }
      const cycles = detectModuleCycles(
        finalBuckets.map(b => b.id),
        depEdges,
      );
      const srcCycleMembers = new Set<string>();
      for (const component of cycles) {
        if (component.length < 2) continue;
        if (component.every(id => {
          const b = bucketById.get(id);
          return b ? isSrcOnlyBucket(b) : false;
        })) {
          for (const id of component) srcCycleMembers.add(id);
        }
      }
      if (srcCycleMembers.size === 0) break;

      const target = bucketById.get('src') ?? {
        id: 'src',
        paths: new Set<string>(),
        files: new Set<string>(),
      };
      for (const id of srcCycleMembers) {
        if (id === 'src') continue;
        const member = bucketById.get(id);
        if (!member) continue;
        for (const p of member.paths) target.paths.add(p);
        for (const f of member.files) target.files.add(f);
      }
      if (target.paths.has('src')) {
        for (const p of [...target.paths]) {
          if (p !== 'src') target.paths.delete(p);
        }
      }
      const nextBuckets = finalBuckets.filter(b => b.id === 'src' || !srcCycleMembers.has(b.id));
      if (!bucketById.has('src')) {
        nextBuckets.push(target);
      }
      nextBuckets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      finalBuckets = nextBuckets;
      dependsByModule = computeDependsByModule(finalBuckets);
    }

    const writeOpts = opts.lineRef !== undefined ? { lineRef: opts.lineRef } : {};
    const filesWritten: string[] = [];

    const archRes = await this.writeArchitecture(
      realRoot,
      {
        modules: finalBuckets.map(b => b.id),
        crossWorkspace: { dependsOn: [], contains: [] },
      },
      writeOpts,
    );
    filesWritten.push(archRes.path);

    let dependencies = 0;
    for (const bucket of finalBuckets) {
      const sortedPaths = [...bucket.paths].sort();
      const sortedDeps = [...(dependsByModule.get(bucket.id) ?? [])].sort();
      dependencies += sortedDeps.length;
      const modRes = await this.writeModule(
        realRoot,
        {
          id: bucket.id,
          name: bucket.id,
          responsibility: `Bootstrapped module covering ${sortedPaths.join(', ')} (${bucket.files.size} source files)`,
          paths: sortedPaths,
          interfaces: [],
          dependsOn: sortedDeps.map(to => ({ to, reason: 'observed import dependency' })),
        },
        writeOpts,
      );
      filesWritten.push(modRes.path);
    }

    return {
      modules: finalBuckets.length,
      dependencies,
      filesWritten,
    };
  }

  /**
   * 对现有扁平模块执行确定性架构分层探索与细化：
   * - 为拥有多子目录的模块自动拆出第 2 层子模块（`${parentId}--${child}`），填充父模块 `contains` 与 `crossWorkspace.contains`；
   * - 按入口/边界文件规律提取模块 `interfaces[]`，并在无环前提下计算子模块间依赖；
   * - 不覆盖已手工编辑的现有子模块（除非显式传入 `force: true`）。
   */
  async deepenArchitecture(
    workspaceRoot: string,
    opts: DeepenArchitectureOptions = {},
  ): Promise<DeepenArchitectureResult> {
    let loaded = await this.loadArchitecture(workspaceRoot);
    if (loaded.status === 'missing' || !loaded.architecture) {
      await this.bootstrapArchitecture(workspaceRoot, { lineRef: opts.lineRef });
      loaded = await this.loadArchitecture(workspaceRoot);
    }
    if (!loaded.architecture) {
      throw new Error('architecture catalog unavailable for deepenArchitecture');
    }

    const analysis = this.getCodeAnalysis();
    const graphRes = await analysis.captureFileGraph(workspaceRoot);
    if (graphRes.status !== 'ready') {
      throw new Error(`captureFileGraph failed: ${graphRes.reason}`);
    }

    const sourceFiles = graphRes.value.nodes
      .filter(n => n.language !== 'other' && isSafeCatalogPath(n.path))
      .map(n => n.path)
      .sort(compareAscii);

    const minFiles = Math.max(2, opts.minFilesPerChild ?? 2);
    const maxDepth = Math.max(1, Math.min(2, opts.maxDepth ?? 2));
    const lineRef = opts.lineRef ?? this.defaultLineRef;

    const moduleById = new Map<string, ModuleFileV1>(loaded.modules.map(m => [m.id, { ...m }]));
    const archModules = [...loaded.architecture.modules];
    const containsEdges = [...loaded.architecture.crossWorkspace.contains];
    const containsSet = new Set(containsEdges.map(e => `${e.parent}\0${e.child}`));

    const existingContainsChildren = new Set(containsEdges.map(e => e.child));
    const targetParents = opts.moduleId
      ? loaded.modules.filter(m => m.id === opts.moduleId)
      : loaded.modules.filter(m => !existingContainsChildren.has(m.id));

    const entryFilePattern = /(?:^|\/)(index|main|routes|router|service|tools|adapter|client|schema|presets|dispatcher|codec)\.[^/]+$/i;
    const detectInterfacesForPaths = (paths: readonly string[]): ModuleInterfaceV1[] => {
      const matchedFiles = sourceFiles.filter(f =>
        paths.some(p => f === p || f.startsWith(`${p}/`)),
      );
      const entryFiles = matchedFiles.filter(f => entryFilePattern.test(f));
      if (entryFiles.length === 0) return [];
      const ifaceMap = new Map<string, { desc: string; paths: string[] }>();
      for (const f of entryFiles.slice(0, 6)) {
        const base = f.split('/').pop()!.replace(/\.[^.]+$/, '').toLowerCase();
        const id = base.replace(/[^a-z0-9_-]/g, '-');
        const prev = ifaceMap.get(id);
        if (prev) {
          prev.paths.push(f);
        } else {
          ifaceMap.set(id, {
            desc: `模块边界入口（${f}）`,
            paths: [f],
          });
        }
      }
      return [...ifaceMap.entries()].map(([id, info]) => ({
        id,
        description: info.desc,
        paths: info.paths,
      }));
    };

    const filesWritten: string[] = [];
    const createdChildModules: string[] = [];
    let deepenedModules = 0;
    let updatedInterfaces = 0;

    // 1. 先为自身缺乏接口的已有目标模块补齐入口接口分组。
    for (const parent of targetParents) {
      if (parent.interfaces.length === 0) {
        const detected = detectInterfacesForPaths(parent.paths);
        if (detected.length > 0) {
          const updatedParent: ModuleFileV1 = { ...parent, interfaces: detected };
          moduleById.set(parent.id, updatedParent);
          const res = await this.writeModule(workspaceRoot, updatedParent, { lineRef });
          filesWritten.push(res.path);
          updatedInterfaces += detected.length;
        }
      }
    }

    if (maxDepth >= 2) {
      // 2. 为拥有多个核心子目录的父模块拆分出第 2 层子模块（限制每父最多 12 个子模块）。
      const childPathOwners: Array<{ id: string; paths: string[]; files: Set<string>; parentId: string }> = [];

      for (const parent of targetParents) {
        const latestParent = moduleById.get(parent.id) ?? parent;
        const ownedFiles = sourceFiles.filter(f =>
          latestParent.paths.some(p => f === p || f.startsWith(`${p}/`)),
        );
        if (ownedFiles.length < minFiles) continue;

        const childBuckets = new Map<string, { seg: string; pathPrefix: string; files: Set<string> }>();
        for (const f of ownedFiles) {
          for (const basePath of latestParent.paths) {
            const normBase = basePath.replace(/\/+$/, '');
            if (!f.startsWith(`${normBase}/`)) continue;
            let rel = f.slice(normBase.length + 1);
            let prefixBase = normBase;
            // 若父模块根目录先经过单一 `src/` 层，再往下一级子目录拆分更有结构意义。
            if (rel.startsWith('src/')) {
              rel = rel.slice('src/'.length);
              prefixBase = `${normBase}/src`;
            }
            const firstSlash = rel.indexOf('/');
            if (firstSlash <= 0) continue;
            const seg = rel.slice(0, firstSlash);
            const pathPrefix = `${prefixBase}/${seg}`;
            if (!isSafeCatalogPath(pathPrefix)) continue;
            let b = childBuckets.get(pathPrefix);
            if (!b) {
              b = { seg, pathPrefix, files: new Set() };
              childBuckets.set(pathPrefix, b);
            }
            b.files.add(f);
            break;
          }
        }

        const qualifiedChildren = [...childBuckets.values()]
          .filter(b => b.files.size >= minFiles)
          .sort((a, b) => b.files.size - a.files.size || compareAscii(a.pathPrefix, b.pathPrefix))
          .slice(0, 12);

        if (qualifiedChildren.length < 2) continue;

        const parentContains = new Set<string>(latestParent.contains ?? []);
        let createdForThisParent = 0;

        for (const child of qualifiedChildren) {
          const safeSeg = child.seg.replace(/[^a-zA-Z0-9_-]/g, '-');
          const childId = `${latestParent.id}--${safeSeg}`;
          if (!validateSafeRelativeSegment(childId)) continue;
          if (moduleById.has(childId) && !opts.force) {
            if (!parentContains.has(childId)) parentContains.add(childId);
            continue;
          }

          const ifaces = detectInterfacesForPaths([child.pathPrefix]);
          const childMod: ModuleFileV1 = {
            id: childId,
            name: `${latestParent.name} / ${child.seg}`,
            responsibility: `${latestParent.name} 下属「${child.seg}」子模块（覆盖 ${child.pathPrefix}，共 ${child.files.size} 个源码文件）`,
            paths: [child.pathPrefix],
            interfaces: ifaces,
            dependsOn: [],
          };
          moduleById.set(childId, childMod);
          parentContains.add(childId);
          if (!archModules.includes(childId)) archModules.push(childId);
          if (!containsSet.has(`${latestParent.id}\0${childId}`)) {
            containsSet.add(`${latestParent.id}\0${childId}`);
            containsEdges.push({ parent: latestParent.id, child: childId });
          }
          childPathOwners.push({ id: childId, paths: [child.pathPrefix], files: child.files, parentId: latestParent.id });
          createdChildModules.push(childId);
          createdForThisParent += 1;
          updatedInterfaces += ifaces.length;
        }

        if (createdForThisParent > 0 || parentContains.size !== (latestParent.contains?.length ?? 0)) {
          deepenedModules += 1;
          const updatedParent: ModuleFileV1 = {
            ...latestParent,
            contains: [...parentContains].sort(compareAscii),
          };
          moduleById.set(latestParent.id, updatedParent);
          const pRes = await this.writeModule(workspaceRoot, updatedParent, { lineRef });
          filesWritten.push(pRes.path);
        }
      }

      // 3. 为新增子模块补齐无环文件级引用依赖并落盘。
      if (childPathOwners.length > 0) {
        const fileToChild = new Map<string, string>();
        for (const owner of childPathOwners) {
          for (const f of owner.files) fileToChild.set(f, owner.id);
        }
        const rawDeps = new Map<string, Set<string>>();
        for (const edge of graphRes.value.edges) {
          const fromMod = fileToChild.get(edge.from);
          const toMod = fileToChild.get(edge.to);
          if (!fromMod || !toMod || fromMod === toMod) continue;
          let set = rawDeps.get(fromMod);
          if (!set) {
            set = new Set();
            rawDeps.set(fromMod, set);
          }
          set.add(toMod);
        }

        const existingEdgeList = loaded.adopted?.dependencies.map(d => ({ from: d.from, to: d.to })) ?? [];
        const allIds = [...moduleById.keys()];
        for (const owner of childPathOwners) {
          const mod = moduleById.get(owner.id)!;
          const nextDeps: Array<{ to: string; reason: string }> = [];
          for (const targetId of [...(rawDeps.get(owner.id) ?? [])].sort(compareAscii)) {
            const candidateEdges = [...existingEdgeList, { from: owner.id, to: targetId }];
            if (detectModuleCycles(allIds, candidateEdges).length === 0) {
              existingEdgeList.push({ from: owner.id, to: targetId });
              nextDeps.push({ to: targetId, reason: `子模块静态引用 (${owner.id} -> ${targetId})` });
            }
          }
          const finalMod: ModuleFileV1 = { ...mod, dependsOn: nextDeps };
          moduleById.set(owner.id, finalMod);
          const cRes = await this.writeModule(workspaceRoot, finalMod, { lineRef });
          filesWritten.push(cRes.path);
        }
      }
    }

    if (createdChildModules.length > 0) {
      const nextArch: ArchitectureFileV1 = {
        ...loaded.architecture,
        modules: archModules.sort(compareAscii),
        crossWorkspace: {
          dependsOn: loaded.architecture.crossWorkspace.dependsOn,
          contains: containsEdges.sort((a, b) => compareAscii(a.parent, b.parent) || compareAscii(a.child, b.child)),
        },
      };
      const aRes = await this.writeArchitecture(workspaceRoot, nextArch, { lineRef });
      filesWritten.push(aRes.path);
    }

    await this.reconcile(workspaceRoot, { lineRef });
    return {
      deepenedModules,
      createdChildModules,
      updatedInterfaces,
      filesWritten,
    };
  }

  /** 从 SQLite 索引获取每条笔记已记录的 basisHashes 与版本号元信息。 */
  private readIndexedNoteMetaMap(realRoot: string, lineRef: string): Map<string, { version: number; basisHashes: Record<string, string> }> {
    const repoKey = repoKeyFor(realRoot);
    const rows = this.store.db
      .prepare(
        `SELECT entity_id, write_rev, meta_json FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id IS NOT NULL`,
      )
      .all(repoKey, lineRef) as Array<{ entity_id: string; write_rev: number | null; meta_json: string }>;
    const out = new Map<string, { version: number; basisHashes: Record<string, string> }>();
    for (const row of rows) {
      const meta = parseMetaJson(row.meta_json);
      const rawHashes = meta['basisHashes'];
      const basisHashes =
        rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
          ? (rawHashes as Record<string, string>)
          : {};
      out.set(row.entity_id, {
        version: typeof row.write_rev === 'number' && row.write_rev >= 1 ? row.write_rev : 1,
        basisHashes,
      });
    }
    return out;
  }

  /** 解析笔记正文中的轻量语义指令（`relation:` / `from_symbol:` / `to_symbol:` / `steps:`）。 */
  private parseSemanticDirectives(body: string): {
    relation: string;
    fromSymbol: string | null;
    toSymbol: string | null;
    steps: string[];
  } {
    let relation = 'calls';
    let fromSymbol: string | null = null;
    let toSymbol: string | null = null;
    const steps: string[] = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/^[-*]\s+/, '');
      const mRel = /^relation\s*:\s*([a-zA-Z0-9_-]+)/i.exec(line);
      if (mRel) {
        relation = mRel[1]!.toLowerCase();
        continue;
      }
      const mFromSym = /^from_symbol\s*:\s*(.+)$/i.exec(line);
      if (mFromSym) {
        const val = mFromSym[1]!.trim();
        if (val) fromSymbol = val;
        continue;
      }
      const mToSym = /^to_symbol\s*:\s*(.+)$/i.exec(line);
      if (mToSym) {
        const val = mToSym[1]!.trim();
        if (val) toSymbol = val;
        continue;
      }
      const mSteps = /^steps\s*:\s*(.+)$/i.exec(line);
      if (mSteps) {
        for (const item of mSteps[1]!.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
          steps.push(item);
        }
      }
    }
    return { relation, fromSymbol, toSymbol, steps };
  }

  /** 解析锚点对应的模块归属、文件路径、符号行号及实时存活状态。 */
  private async resolveSemanticEndpoint(
    boundary: PathBoundary,
    anchor: NoteAnchorV1,
    symbolName: string | null,
    catalog: LoadedArchitectureCatalog,
  ): Promise<{ info: SemanticLinkEndpointInfo; brokenReason: string | null }> {
    const matchModuleForPath = (relPath: string): string | null => {
      let bestId: string | null = null;
      let bestLen = -1;
      for (const mod of catalog.modules) {
        for (const p of mod.paths) {
          const cleanP = p.replace(/\/+$/, '');
          if (relPath === cleanP || relPath.startsWith(`${cleanP}/`)) {
            if (cleanP.length > bestLen) {
              bestLen = cleanP.length;
              bestId = mod.id;
            }
          }
        }
      }
      return bestId;
    };

    if (anchor.kind === 'module') {
      const mod = catalog.modules.find(m => m.id === anchor.moduleId);
      if (!mod) {
        return {
          info: {
            anchor,
            moduleId: anchor.moduleId,
            filePath: null,
            symbolName,
            range: null,
            anchorStatus: 'retired',
          },
          brokenReason: `模块 ${anchor.moduleId} 不存在`,
        };
      }
      return {
        info: {
          anchor,
          moduleId: mod.id,
          filePath: mod.paths[0] ?? null,
          symbolName,
          range: null,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    }

    if (anchor.kind === 'interface') {
      const mod = catalog.modules.find(m => m.id === anchor.moduleId);
      const ifc = mod?.interfaces.find(i => i.id === anchor.interfaceId);
      if (!mod || !ifc) {
        return {
          info: {
            anchor,
            moduleId: anchor.moduleId,
            filePath: null,
            symbolName,
            range: null,
            anchorStatus: 'retired',
          },
          brokenReason: `接口 ${anchor.moduleId}/${anchor.interfaceId} 不存在`,
        };
      }
      return {
        info: {
          anchor,
          moduleId: mod.id,
          filePath: ifc.paths[0] ?? mod.paths[0] ?? null,
          symbolName,
          range: null,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    }

    // anchor.kind === 'file'
    const filePath = anchor.path;
    const moduleId = matchModuleForPath(filePath);
    try {
      const buf = await boundary.readRaw(filePath, MAX_KNOWLEDGE_FILE_BYTES);
      const text = buf.toString('utf8');
      let range: { startLine: number; endLine: number } | null = null;
      if (symbolName) {
        const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const symRe = new RegExp(`\\b(?:function|class|interface|type|const|let|var|def|export\\s+(?:async\\s+)?function)\\s+${escaped}\\b|\\b${escaped}\\s*[:=]`);
        const lines = text.split(/\r?\n/);
        const hitIdx = lines.findIndex(line => symRe.test(line));
        if (hitIdx < 0) {
          return {
            info: {
              anchor,
              moduleId,
              filePath,
              symbolName,
              range: null,
              anchorStatus: 'retired',
            },
            brokenReason: `文件 ${filePath} 中找不到导出符号 ${symbolName}`,
          };
        }
        range = { startLine: hitIdx + 1, endLine: hitIdx + 1 };
      }
      return {
        info: {
          anchor,
          moduleId,
          filePath,
          symbolName,
          range,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    } catch {
      return {
        info: {
          anchor,
          moduleId,
          filePath,
          symbolName,
          range: null,
          anchorStatus: 'retired',
        },
        brokenReason: `锚点文件不存在：${filePath}`,
      };
    }
  }

  /** 对单个语义连接/步骤执行真实基线哈希与锚点实时校验。 */
  private async evaluateSemanticVerification(
    boundary: PathBoundary,
    basisFiles: readonly string[],
    basisHashes: Readonly<Record<string, string>>,
    fromBroken: string | null,
    toBroken: string | null,
  ): Promise<SemanticVerificationState> {
    if (fromBroken || toBroken) {
      return { status: 'broken', reason: fromBroken || toBroken! };
    }
    for (const relPath of basisFiles) {
      try {
        const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
        const expected = basisHashes[relPath];
        if (expected) {
          const actual = gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1');
          if (actual !== expected) {
            return { status: 'suspect', reason: `依据文件已改动（${relPath}），语义需复核` };
          }
        }
      } catch {
        return { status: 'broken', reason: `依据文件缺失：${relPath}` };
      }
    }
    return { status: 'verified' };
  }

  /** 加载全部 `.workbench/notes` 目录下的解码笔记及实时边界上下文。 */
  private async loadNotesAndContext(workspaceRoot: string, signal?: AbortSignal): Promise<{
    realRoot: string;
    boundary: PathBoundary;
    catalog: LoadedArchitectureCatalog;
    notes: NoteFileV1[];
    indexedMeta: Map<string, { version: number; basisHashes: Record<string, string> }>;
  }> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const scanResult = await this.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
    const boundary = await PathBoundary.create(realRoot, {
      deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
      maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
    });
    const catalog = await this.loadArchitecture(realRoot, signal);
    const indexedMeta = this.readIndexedNoteMetaMap(realRoot, this.defaultLineRef);
    const notes: NoteFileV1[] = [];
    for (const file of scanResult.files) {
      if (file.kind !== 'note') continue;
      const decoded = decodeNoteFile(file.relPath, file.bytes);
      if (typeof decoded !== 'string') notes.push(decoded);
    }
    notes.sort((a, b) => compareAscii(a.id, b.id));
    return { realRoot, boundary, catalog, notes, indexedMeta };
  }

  /**
   * 查询所有结构化语义联系（`kind === 'link'` 笔记），并附带模块归属、符号行号与实时新鲜度检验。
   */
  async listSemanticLinks(
    workspaceRoot: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ items: SemanticLinkRecord[]; catalogRevision: number }> {
    const { boundary, catalog, notes, indexedMeta } = await this.loadNotesAndContext(workspaceRoot, opts.signal);
    const items: SemanticLinkRecord[] = [];
    for (const note of notes) {
      if (note.kind !== 'link') continue;
      const dir = this.parseSemanticDirectives(note.body);
      const toAnchor = note.extraAnchors[0] ?? note.anchor;
      const fromRes = await this.resolveSemanticEndpoint(boundary, note.anchor, dir.fromSymbol, catalog);
      const toRes = await this.resolveSemanticEndpoint(boundary, toAnchor, dir.toSymbol, catalog);
      const meta = indexedMeta.get(note.id);
      const mergedHashes = { ...(meta?.basisHashes ?? {}), ...(note.basisHashes ?? {}) };
      const verification = await this.evaluateSemanticVerification(
        boundary,
        note.basisFiles,
        mergedHashes,
        fromRes.brokenReason,
        toRes.brokenReason,
      );
      items.push({
        noteId: note.id,
        version: meta?.version ?? 1,
        topic: note.topic,
        conclusion: note.conclusion,
        relation: dir.relation,
        from: fromRes.info,
        to: toRes.info,
        verification,
        currentEligible: verification.status === 'verified',
        freshness: verification.status === 'verified' ? 'fresh' : 'stale',
        ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
        ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
      });
    }
    return { items, catalogRevision: Math.max(1, catalog.modules.length) };
  }

  /**
   * 查询跨模块执行流程图（`kind === 'flow'` 笔记），支持显式引用 `link` 序列或从多跳 `extraAnchors` 合成步骤并检测断链缺口。
   */
  async listSemanticFlows(
    workspaceRoot: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ items: SemanticFlowRecord[]; catalogRevision: number }> {
    const { boundary, catalog, notes, indexedMeta } = await this.loadNotesAndContext(workspaceRoot, opts.signal);
    const linkList = await this.listSemanticLinks(workspaceRoot, opts);
    const linkById = new Map(linkList.items.map(l => [l.noteId, l]));

    const flows: SemanticFlowRecord[] = [];
    for (const note of notes) {
      if (note.kind !== 'flow') continue;
      const dir = this.parseSemanticDirectives(note.body);
      const meta = indexedMeta.get(note.id);
      const mergedHashes = { ...(meta?.basisHashes ?? {}), ...(note.basisHashes ?? {}) };
      const flowBasisVerification = await this.evaluateSemanticVerification(
        boundary,
        note.basisFiles,
        mergedHashes,
        null,
        null,
      );

      const steps: SemanticFlowStepRecord[] = [];
      if (dir.steps.length > 0) {
        dir.steps.forEach((stepLinkId, idx) => {
          const found = linkById.get(stepLinkId) ?? null;
          steps.push({
            index: idx + 1,
            linkNoteId: stepLinkId,
            item: found,
            problem: found ? null : `缺失语义联系 ${stepLinkId}`,
          });
        });
      } else {
        const anchors = [note.anchor, ...note.extraAnchors];
        for (let i = 0; i < anchors.length - 1; i += 1) {
          const fromRes = await this.resolveSemanticEndpoint(boundary, anchors[i]!, null, catalog);
          const toRes = await this.resolveSemanticEndpoint(boundary, anchors[i + 1]!, null, catalog);
          const stepVerif = await this.evaluateSemanticVerification(
            boundary,
            note.basisFiles,
            mergedHashes,
            fromRes.brokenReason,
            toRes.brokenReason,
          );
          const synthId = `${note.id}#step-${i + 1}`;
          const synthItem: SemanticLinkRecord = {
            noteId: synthId,
            version: meta?.version ?? 1,
            topic: `${fromRes.info.moduleId ?? formatAnchorString(anchors[i]!)} → ${toRes.info.moduleId ?? formatAnchorString(anchors[i + 1]!)}`,
            conclusion: note.conclusion,
            relation: dir.relation,
            from: fromRes.info,
            to: toRes.info,
            verification: stepVerif,
            currentEligible: stepVerif.status === 'verified',
            freshness: stepVerif.status === 'verified' ? 'fresh' : 'stale',
            ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
            ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
          };
          steps.push({
            index: i + 1,
            linkNoteId: synthId,
            item: synthItem,
            problem: stepVerif.status === 'verified' ? null : stepVerif.reason,
          });
        }
      }

      const gapsAfter: number[] = [];
      for (let i = 0; i < steps.length - 1; i += 1) {
        const cur = steps[i]!.item;
        const next = steps[i + 1]!.item;
        if (!cur || !next) {
          gapsAfter.push(i + 1);
          continue;
        }
        const curToMod = cur.to.moduleId;
        const nextFromMod = next.from.moduleId;
        const curToFile = cur.to.filePath;
        const nextFromFile = next.from.filePath;
        const sameMod = curToMod !== null && curToMod === nextFromMod;
        const sameFile = curToFile !== null && curToFile === nextFromFile;
        if (!sameMod && !sameFile) {
          gapsAfter.push(i + 1);
        }
      }

      const allStepsOk =
        steps.length > 0 &&
        steps.every(s => s.problem === null && s.item !== null && s.item.verification.status === 'verified');
      const eligible = flowBasisVerification.status === 'verified' && allStepsOk && gapsAfter.length === 0;

      flows.push({
        noteId: note.id,
        version: meta?.version ?? 1,
        topic: note.topic,
        conclusion: note.conclusion,
        steps,
        gapsAfter,
        currentEligible: eligible,
        freshness: eligible ? 'fresh' : 'stale',
        ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
        ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
      });
    }

    return { items: flows, catalogRevision: linkList.catalogRevision };
  }

  /** 按需复检一组语义联系笔记的最新存活状态。 */
  async checkSemanticLinks(
    workspaceRoot: string,
    requests: ReadonlyArray<{ noteId: string; version?: number }>,
  ): Promise<SemanticLinkCheckResult[]> {
    const { items } = await this.listSemanticLinks(workspaceRoot);
    const byId = new Map(items.map(item => [item.noteId, item]));
    return requests.map(req => {
      const hit = byId.get(req.noteId);
      return {
        noteId: req.noteId,
        version: hit?.version ?? req.version ?? 1,
        verification: hit
          ? hit.verification
          : { status: 'broken', reason: `未找到语义联系笔记 ${req.noteId}` },
      };
    });
  }

  async close(): Promise<void> {
    await this.scheduler.close();
    if (this.ownedCodeAnalysis) {
      await this.ownedCodeAnalysis.close();
      this.ownedCodeAnalysis = null;
    }
  }
}
