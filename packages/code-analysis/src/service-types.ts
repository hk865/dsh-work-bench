/**
 * `@dsh-workbench/code-analysis` 公共类型定义、语言检测与纯辅助转换函数。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, posix, relative, resolve } from 'node:path';
import type { ArchitectureSourceSnapshotV1 } from './contracts/architecture-source.js';
import type { CoreCallContext } from './contracts/core/call-context.js';
import type { WorkspaceRef } from './contracts/ledger.js';
import { PathBoundary } from './path-boundary.js';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import type { CodeIndexStore, CompactSymbolHit } from './workspace/code-index-store.js';
import type { CppSourceIndex } from './workspace/cpp-source-index.js';
import type { NativeSingleFilePort, NativeSymbolV1 } from './workspace/native-single-file.js';
import type {
  DuplicateCandidateV1,
  DuplicateReportV1,
  GitWorkingTreeChange,
  SourceHit,
  WorkspaceFile,
  WorkspaceResult,
} from './workspace/ports.js';
import { queryScriptPath } from './workspace/script-path.js';
import type { WorkspaceToolsHandle } from './workspace/workspace-tools.js';
import type { PersistentCodeSymbolIndex } from './symbol-index.js';

export const TREE_CAPTURE_TIMEOUT_MS = 10_000;
export const BASH_PROBE_MAX_INCREMENTAL_PATHS = 200;

export type { CompactSymbolHit } from './workspace/code-index-store.js';

export type CodeLanguage = 'typescript' | 'python' | 'cpp';
export type SymbolOperation = 'symbols' | 'definitions' | 'references' | 'imports' | 'calls';
/** 缓存新鲜度策略：cache_first / hybrid（默认）/ strict（强制实读与绕过缓存）。 */
export type FreshnessMode = 'cache_first' | 'hybrid' | 'strict';

export type CodeAnalysisServiceOptions = {
  pythonPath?: string;
  cppLibraryPath?: string;
  unitTimeoutMs?: number;
  languageTimeoutMs?: number;
  deniedPrefixes?: readonly string[];
  codeIndexStore?: CodeIndexStore;
  resolveCodeIndexStore?: () => CodeIndexStore | undefined;
  cacheMaxBytes?: number;
  cacheMaxRecordBytes?: number;
  disableCache?: boolean;
  /** 默认新鲜度策略（默认 hybrid）。 */
  freshnessMode?: FreshnessMode;
  /** 普通读取后是否写回 LRU 与 SQLite（默认 true）。 */
  writeThrough?: boolean;
};

export type SymbolQueryOptions = {
  language?: CodeLanguage;
  path?: string;
  prefix?: string;
  query?: string;
  operation?: SymbolOperation;
  line?: number;
  column?: number;
  limit?: number;
  offset?: number;
  /** 单次查询可覆写新鲜度策略（例如独立审阅者强制 strict）。 */
  freshnessMode?: FreshnessMode;
  /** 独立盲审启用时拒绝并过滤 `.workbench/` 目录结果。 */
  excludeKnowledgeDir?: boolean;
};

export type SymbolQueryResult = {
  status: 'ready' | 'unsupported' | 'rejected';
  language: CodeLanguage | 'unknown';
  operation: SymbolOperation;
  engine?: string;
  complete: boolean;
  hasMore?: boolean;
  nextOffset?: number | null;
  exact?: boolean;
  coverageReason?: string;
  totalMatched: number;
  items: CompactSymbolHit[];
  reason?: string;
};

export type FileGraphOptions = {
  prefix?: string;
  freshnessMode?: FreshnessMode;
};

/** 基于主仓 Base 文件图的增量 Worktree 文件图构建参数。 */
export interface IncrementalFileGraphOptions {
  /** 主仓（Base）工作区根目录；增量更新优先复用其已缓存的 ProjectFileGraphV1。 */
  readonly baseWorkspaceRoot: string;
  /** 期望主仓 Base 对应的 HEAD OID；若与实际捕获到的 Base OID 不一致，保守回退全仓扫描。 */
  readonly baseHeadOid?: string | null;
  /** 当前 Worktree 内发生新增或修改的相对路径列表。 */
  readonly changedPaths: readonly string[];
  /** 当前 Worktree 内已删除的相对路径列表。 */
  readonly deletedPaths?: readonly string[];
  /** 可选新鲜度策略（默认继承服务配置）。 */
  readonly freshnessMode?: FreshnessMode;
}

/** `listWorktreeChangedPaths` 参数。 */
export interface WorktreeChangedPathsOptions {
  /** 是否过滤 `.workbench/` 目录路径。 */
  readonly excludeKnowledgeDir?: boolean;
  /** 基线提交 OID 或 ref。 */
  readonly baseCommit?: string;
  /**
   * 差异模式：
   * - `merge_base`（默认）：基于 `baseCommit...HEAD` 仅计算工作分支相对共同祖先的自有改动（用于碰撞归属，防止主线单侧新增文件误报为 Worktree 删除）；
   * - `direct`：基于 `baseCommit..HEAD` 计算两树之间的精确端到端差异（用于与指定 Base OID 对齐的增量构图）。
   */
  readonly diffMode?: 'merge_base' | 'direct';
}

/** 文件依赖图缓存命中与容量统计。 */
export interface FileGraphCacheStats {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly weight?: number;
  readonly maxWeight?: number;
}

/** 按文件 raw-sha256 内容哈希跨 Worktree 复用的单文件导出/导入摘要缓存统计。 */
export interface ExternalSymbolCacheStats {
  readonly entries: number;
  readonly accountedBytes: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

export type FileGraphResult = WorkspaceResult<ProjectFileGraphV1>;

export type WorkspaceDiffOptions = {
  baseCommit?: string;
  prefix?: string;
  includeDuplicates?: boolean;
  maxBytes?: number;
  freshnessMode?: FreshnessMode;
  /** 独立盲审启用时隐藏 `.workbench/` 知识目录变更与重复候选。 */
  excludeKnowledgeDir?: boolean;
};

export type WorkspaceDiffChange = GitWorkingTreeChange & {
  lines?: { added: number; deleted: number } | null;
};

export type WorkspaceDiffResult = {
  status: 'ready' | 'not_git' | 'rejected';
  baseCommit: string | null;
  changes: WorkspaceDiffChange[];
  duplicates: DuplicateReportV1 | null;
  summary: string;
  summaryTruncated: boolean;
  reason?: string;
};

export type GitBlobInfo = {
  path: string;
  blobId: string;
  byteLength: number;
  format: 'sha1' | 'sha256';
};

/** 外部文件引用单个公开符号的精确位置（行号 1-based）。 */
export interface ExternalSymbolReferenceSite {
  readonly path: string;
  readonly line: number;
}

/** 单个被外部引用的导出符号摘要（含行号范围、一行签名与引用来源）。 */
export interface ExternalSymbolSummary {
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
  readonly refCount: number;
  readonly referencedBy: readonly ExternalSymbolReferenceSite[];
}

/** 单个导出符号的声明级稳定性指纹（剥离函数体与注释）。 */
export interface SymbolSignatureEntry {
  readonly name: string;
  readonly kind: string;
  readonly signature: string;
  readonly declDigest: string;
  readonly reexportSource?: string;
}

/** 单文件公开导出表面声明级指纹集合结果。 */
export interface FileSymbolSignatureMapResult {
  readonly status: 'ready' | 'unsupported' | 'missing' | 'rejected';
  readonly path: string;
  readonly language: CodeLanguage | 'unknown';
  readonly exportSurfaceDigest: string | null;
  readonly symbols: readonly SymbolSignatureEntry[];
  readonly byName: Readonly<Record<string, string>>;
  readonly reason?: string;
}

/** 两组导出声明指纹映射之间的差异明细。 */
export interface SymbolSignatureDiff {
  readonly changed: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly modified: readonly string[];
}

/** 单文件“被外部引用的公开符号”汇总结果（供架构页文件详情按需展开）。 */
export interface FileExternalSymbolsResult {
  readonly status: 'ready' | 'unsupported' | 'not_found';
  readonly path: string;
  readonly language: CodeLanguage | 'unknown';
  readonly totalExports: number;
  readonly importerCount: number;
  readonly unreferencedExportCount: number;
  readonly symbols: readonly ExternalSymbolSummary[];
}

export type WorkspaceEntry = {
  root: string;
  scopeId: string;
  workspace: WorkspaceRef;
  boundary: PathBoundary;
  handle: WorkspaceToolsHandle;
  native: NativeSingleFilePort;
  cppIndex: CppSourceIndex;
  /** 该入口建立时绑定的 Python 解释器绝对路径；运行期 PATH/venv 变化时据此重建入口。 */
  pythonExecutable: string;
};

export interface FileAccessEvent {
  seq: number;
  ts: string;
  workspaceRoot: string;
  kind: 'read' | 'write' | 'shell_diff';
  path: string;
  toolName: string;
  cached?: boolean;
}

export interface BashProbeDirtyResult {
  mode: 'incremental' | 'full_fallback' | 'clean';
  dirtyPaths: string[];
  baselineTreeOid?: string | null;
  currentTreeOid?: string | null;
  reason?: string;
}


export interface SymbolQueryHost {
  readonly defaultFreshnessMode: FreshnessMode;
  ensureWorkspace(workspaceRoot: string, opts?: { excludeKnowledgeDir?: boolean }): Promise<WorkspaceEntry>;
  callContext(entry: WorkspaceEntry, signal?: AbortSignal): CoreCallContext;
  getPersistentSymbolIndex?(workspaceRoot: string, opts?: { excludeKnowledgeDir?: boolean }): PersistentCodeSymbolIndex | null;
  resolveCachedSingleFileSymbols(
    entry: WorkspaceEntry,
    ctx: CoreCallContext,
    language: 'typescript' | 'python',
    relPath: string,
    file: WorkspaceFile,
    freshnessMode: FreshnessMode,
  ): Promise<
    | { status: 'ready'; hits: CompactSymbolHit[] }
    | { status: 'error'; code: 'unsupported' | 'rejected'; reason: string }
  >;
}

export interface ExternalFileFactCacheLike {
  readonly kind: 'external_file_fact_cache';
}

export interface ExternalSymbolsHost {
  readonly deniedPrefixes: readonly string[];
  ensureWorkspace(workspaceRoot: string): Promise<WorkspaceEntry>;
  captureFileGraph(workspaceRoot: string, opts?: FileGraphOptions, signal?: AbortSignal): Promise<FileGraphResult>;
  querySymbols(workspaceRoot: string, opts?: SymbolQueryOptions, signal?: AbortSignal): Promise<SymbolQueryResult>;
  /** 可选共享单文件导出/导入事实缓存（按 raw-sha256 内容哈希跨 Worktree 复用）。 */
  readonly externalFactCache?: ExternalFileFactCacheLike;
  /** 可选 Python 解释器（已解析的绝对路径或显式配置）：Python 事实与签名提取严格使用该解释器。 */
  readonly pythonPath?: string;
}

export function normalizeWorkspaceRelPath(resolvedRoot: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
    ? relative(resolvedRoot, resolve(trimmed))
    : trimmed;
  const normalized = posix.normalize(candidate.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, ''));
  if (!normalized || normalized === '.' || normalized.startsWith('..')) return null;
  return normalized;
}

let cachedPythonScriptDigest: string | null = null;

export function getPythonScriptDigest(): string {
  if (cachedPythonScriptDigest !== null) return cachedPythonScriptDigest;
  try {
    const raw = readFileSync(queryScriptPath('python-source-query.py'));
    cachedPythonScriptDigest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  } catch {
    cachedPythonScriptDigest = 'unknown';
  }
  return cachedPythonScriptDigest;
}

export function scopeIdFor(rootIdentity: string, deniedPrefixes: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ rootIdentity, denied: [...deniedPrefixes].sort() }))
    .digest('hex')
    .slice(0, 24);
}

export const DEFAULT_DIFF_MAX_BYTES = 16 * 1024;
export const PYTHON_EXTS = new Set(['.py', '.pyi']);
export const CPP_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.cu', '.cuh', '.h', '.hh', '.hpp', '.hxx', '.inc', '.ipp', '.inl', '.tcc', '.def']);
export const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

export function detectLanguage(path?: string): CodeLanguage | null {
  if (!path) return 'typescript';
  const ext = extname(path).toLowerCase();
  if (PYTHON_EXTS.has(ext)) return 'python';
  if (CPP_EXTS.has(ext)) return 'cpp';
  if (TS_EXTS.has(ext)) return 'typescript';
  // 未识别后缀（如 .rs / Makefile）不再静默回落到 TypeScript，由上层显式返回 unsupported。
  return null;
}

export function normalizeQueryPathArg(raw: string | undefined): string {
  return raw ? posix.normalize(raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')) : '';
}

export function workspaceIdFor(resolvedRoot: string): string {
  return createHash('sha256').update(resolvedRoot, 'utf8').digest('hex').slice(0, 16);
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const notice = '\n\n...(truncated to byte limit)';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
  }
  return { text: out + notice, truncated: true };
}

export function toCompactHit(hit: SourceHit): CompactSymbolHit {
  switch (hit.kind) {
    case 'symbol':
      return {
        kind: 'symbol',
        path: hit.location.path,
        name: hit.name,
        symbolKind: hit.symbolKind,
        startLine: hit.location.start.line,
        startColumn: hit.location.start.column,
        endLine: hit.location.end.line,
        endColumn: hit.location.end.column,
        ...(hit.declarationRanges ? { declarationRanges: hit.declarationRanges } : {}),
      };
    case 'relation':
      return {
        kind: 'relation',
        path: hit.relation.from.path,
        expression: hit.relation.expression,
        resolution: hit.relation.resolution,
        startLine: hit.relation.from.start.line,
        startColumn: hit.relation.from.start.column,
        endLine: hit.relation.from.end.line,
        endColumn: hit.relation.from.end.column,
        targets: hit.relation.targets.map(t => ({
          path: t.path,
          line: t.start.line,
          column: t.start.column,
        })),
      };
    case 'location':
      return {
        kind: 'location',
        path: hit.location.path,
        startLine: hit.location.start.line,
        startColumn: hit.location.start.column,
        endLine: hit.location.end.line,
        endColumn: hit.location.end.column,
      };
    case 'text':
      return {
        kind: 'text',
        path: hit.location.path,
        expression: hit.excerpt,
        startLine: hit.location.start.line,
        startColumn: hit.location.start.column,
        endLine: hit.location.end.line,
        endColumn: hit.location.end.column,
      };
    case 'file':
      return {
        kind: 'file',
        path: hit.file.path,
      };
  }
}

export function matchesSubstring(hit: CompactSymbolHit, query?: string): boolean {
  if (!query || query.trim() === '') return true;
  const needle = query.trim().toLowerCase();
  return (
    hit.path.toLowerCase().includes(needle)
    || (hit.name?.toLowerCase().includes(needle) ?? false)
    || (hit.symbolKind?.toLowerCase().includes(needle) ?? false)
    || (hit.expression?.toLowerCase().includes(needle) ?? false)
  );
}

export function normalizeCppCursorKind(rawKind: string): string {
  switch (rawKind) {
    case 'FunctionDecl':
    case 'FunctionTemplate':
      return 'function';
    case 'CXXMethod':
    case 'Constructor':
    case 'Destructor':
    case 'ConversionFunction':
      return 'method';
    case 'ClassDecl':
    case 'ClassTemplate':
      return 'class';
    case 'StructDecl':
      return 'struct';
    case 'EnumDecl':
      return 'enum';
    case 'Namespace':
      return 'namespace';
    case 'VarDecl':
    case 'FieldDecl':
      return 'variable';
    case 'TypedefDecl':
    case 'TypeAliasDecl':
      return 'type';
    default:
      return rawKind;
  }
}

export function nativeSymbolsToHits(path: string, symbols: readonly NativeSymbolV1[], language?: CodeLanguage): CompactSymbolHit[] {
  return symbols.map(sym => ({
    kind: 'symbol',
    path,
    name: sym.name,
    symbolKind: language === 'cpp' ? normalizeCppCursorKind(sym.kind) : sym.kind,
    startLine: sym.start.line,
    startColumn: sym.start.column,
    endLine: sym.end.line,
    endColumn: sym.end.column,
  }));
}

export function mapCppRowToCompactHit(row: Record<string, unknown>, fallbackPath: string): CompactSymbolHit {
  const path = typeof row['path'] === 'string' ? row['path'] : fallbackPath;
  const targetsRaw = Array.isArray(row['targets']) ? (row['targets'] as Array<Record<string, unknown>>) : undefined;
  if (typeof row['module'] === 'string' || targetsRaw !== undefined) {
    return {
      kind: typeof row['module'] === 'string' || typeof row['resolution'] === 'string' ? 'relation' : 'symbol',
      path,
      ...(typeof row['name'] === 'string' ? { name: row['name'] } : {}),
      ...(typeof row['kind'] === 'string' ? { symbolKind: normalizeCppCursorKind(row['kind']) } : {}),
      ...(typeof row['module'] === 'string' ? { expression: row['module'] } : {}),
      ...(row['resolution'] === 'resolved' || row['resolution'] === 'static_candidate' || row['resolution'] === 'unknown'
        ? { resolution: row['resolution'] }
        : {}),
      ...(typeof row['line'] === 'number' ? { startLine: row['line'] } : {}),
      ...(typeof row['column'] === 'number' ? { startColumn: row['column'] } : {}),
      ...(typeof row['endLine'] === 'number' ? { endLine: row['endLine'] } : {}),
      ...(typeof row['endColumn'] === 'number' ? { endColumn: row['endColumn'] } : {}),
      ...(targetsRaw
        ? {
            targets: targetsRaw.map(t => ({
              path: typeof t['path'] === 'string' ? t['path'] : path,
              line: typeof t['line'] === 'number' ? t['line'] : 1,
              column: typeof t['column'] === 'number' ? t['column'] : 1,
            })),
          }
        : {}),
    };
  }
  return {
    kind: 'symbol',
    path,
    ...(typeof row['name'] === 'string' ? { name: row['name'] } : {}),
    ...(typeof row['kind'] === 'string' ? { symbolKind: normalizeCppCursorKind(row['kind']) } : {}),
    ...(typeof row['line'] === 'number' ? { startLine: row['line'] } : {}),
    ...(typeof row['column'] === 'number' ? { startColumn: row['column'] } : {}),
    ...(typeof row['endLine'] === 'number' ? { endLine: row['endLine'] } : {}),
    ...(typeof row['endColumn'] === 'number' ? { endColumn: row['endColumn'] } : {}),
  };
}

function formatDuplicateLine(candidate: DuplicateCandidateV1): string {
  if (candidate.kind === 'definition') {
    return `- [definition] \`${candidate.name}\` at \`${candidate.first.path}:${candidate.first.line}\` and \`${candidate.second.path}:${candidate.second.line}\``;
  }
  return `- [literal] (${candidate.length} chars) \`${candidate.preview}\` at \`${candidate.first.path}:${candidate.first.line}\` and \`${candidate.second.path}:${candidate.second.line}\``;
}

export function formatDiffSummary(
  baseCommit: string,
  changes: readonly WorkspaceDiffChange[],
  duplicates: DuplicateReportV1 | null,
  maxBytes: number,
): { summary: string; truncated: boolean } {
  const lines: string[] = [
    `## Workspace Diff Summary`,
    `- Base commit: \`${baseCommit}\``,
    `- Changed files: ${changes.length}`,
  ];
  for (const ch of changes) {
    const lineStat = ch.lines ? ` (+${ch.lines.added}/-${ch.lines.deleted})` : '';
    lines.push(`- \`${ch.kind}\` \`${ch.path}\`${lineStat}`);
  }
  if (duplicates !== null) {
    lines.push(``);
    lines.push(`## Duplicate Candidates (${duplicates.candidates.length}, scanned ${duplicates.coverage.scanned})`);
    if (duplicates.candidates.length === 0) {
      lines.push(`- None detected.`);
    } else {
      for (const candidate of duplicates.candidates) {
        lines.push(formatDuplicateLine(candidate));
      }
      if (duplicates.truncated) {
        lines.push(`- ...(duplicate report truncated)`);
      }
    }
  }
  const bounded = truncateUtf8(lines.join('\n'), maxBytes);
  return { summary: bounded.text, truncated: bounded.truncated };
}

/**
 * Clean read-only facade over M1 static analysis, Git diff capture, and duplicate detection.
 * Manages per-workspace `WorkspaceToolsHandle` + resident native analyzers with explicit disposal.
 */
export const MAX_PATH_INVALIDATION_KEYS = 4096;
