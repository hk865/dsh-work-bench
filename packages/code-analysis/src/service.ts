import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import * as ts from 'typescript';
import type { ArchitectureSourceSnapshotV1 } from './contracts/architecture-source.js';
import type { CoreCallContext } from './contracts/core/call-context.js';
import { messageOf } from './contracts/error-message.js';
import type { WorkspaceRef } from './contracts/ledger.js';
import { PathBoundary } from './path-boundary.js';
import { withinKnowledgeDirectory } from './contracts/knowledge.js';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import {
  DEFAULT_MAX_RECORD_BYTES,
  type CodeFileIndexRecord,
  type CodeIndexStore,
  type CompactSymbolHit,
} from './workspace/code-index-store.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';
import { CppSourceIndex } from './workspace/cpp-source-index.js';
import { createNativeSingleFile, type NativeSingleFilePort, type NativeSymbolV1 } from './workspace/native-single-file.js';
import type { ProjectSourceAccess } from './workspace/project-source-snapshot.js';
import { queryScriptPath } from './workspace/script-path.js';
import { readSourceIdentity } from './workspace/source-identity.js';
import type {
  DuplicateCandidateV1,
  DuplicateReportV1,
  GitWorkingTreeChange,
  GitWorkingTreeComparison,
  SourceHit,
  SourcePage,
  SourceProvider,
  SourceQuery,
  UncommittedFileV1,
  WorkspaceFile,
  WorkspaceResult,
} from './workspace/ports.js';
import { UNCOMMITTED_FILES_MAX_PATHS } from './workspace/ports.js';
import { navigationItemsOf } from './workspace/single-file-syntax.js';
import { gitBlobId, gitTopLevel, pickObjectFormat, readHead, readRef } from './workspace/workspace-change-capture.js';
import { createWorkspaceAccessFactory } from './workspace/access.js';
import { WorkingSetCodeIndex } from './workspace/working-set-index.js';
import {
  DEFAULT_WORKSPACE_LIMITS,
  createWorkspaceTools,
  type WorkspaceToolsHandle,
} from './workspace/workspace-tools.js';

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

type WorkspaceEntry = {
  root: string;
  scopeId: string;
  workspace: WorkspaceRef;
  boundary: PathBoundary;
  handle: WorkspaceToolsHandle;
  native: NativeSingleFilePort;
  cppIndex: CppSourceIndex;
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

const execFileAsync = promisify(execFile);
const TREE_CAPTURE_TIMEOUT_MS = 10_000;
const BASH_PROBE_MAX_INCREMENTAL_PATHS = 200;

function normalizeWorkspaceRelPath(resolvedRoot: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
    ? relative(resolvedRoot, resolve(trimmed))
    : trimmed;
  const normalized = posix.normalize(candidate.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, ''));
  if (!normalized || normalized === '.' || normalized.startsWith('..')) return null;
  return normalized;
}

/**
 * 捕获工作区当前快照（已提交 + 暂存区 + 工作区未忽略改动）对应的 Git tree OID。
 * 全程使用独立临时 GIT_INDEX_FILE，绝不污染真实 `.git/index` 或执行写入操作。
 */
export async function captureWorktreeTreeOid(workspaceRoot: string): Promise<string | null> {
  const resolvedRoot = resolve(workspaceRoot);
  const topLevel = await gitTopLevel(resolvedRoot).catch(() => null);
  if (!topLevel) return null;

  const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-wb-tree-'));
  const tmpIndex = join(tmpDir, 'index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const baseArgs = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', resolvedRoot];

  try {
    const headOid = await readHead(resolvedRoot).catch(() => null);
    if (headOid) {
      await execFileAsync('git', [...baseArgs, 'read-tree', 'HEAD'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    }
    await execFileAsync('git', [...baseArgs, 'add', '-A', '--', '.'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    const { stdout } = await execFileAsync('git', [...baseArgs, 'write-tree'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    const oid = stdout.trim();
    return oid.length > 0 ? oid : null;
  } catch {
    return null;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

let cachedPythonScriptDigest: string | null = null;
function getPythonScriptDigest(): string {
  if (cachedPythonScriptDigest !== null) return cachedPythonScriptDigest;
  try {
    const raw = readFileSync(queryScriptPath('python-source-query.py'));
    cachedPythonScriptDigest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  } catch {
    cachedPythonScriptDigest = 'unknown';
  }
  return cachedPythonScriptDigest;
}

function scopeIdFor(rootIdentity: string, deniedPrefixes: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ rootIdentity, denied: [...deniedPrefixes].sort() }))
    .digest('hex')
    .slice(0, 24);
}

const DEFAULT_DIFF_MAX_BYTES = 16 * 1024;
const PYTHON_EXTS = new Set(['.py', '.pyi']);
const CPP_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.inc', '.ipp', '.inl', '.tcc', '.def']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function detectLanguage(path?: string): CodeLanguage | null {
  if (!path) return 'typescript';
  const ext = extname(path).toLowerCase();
  if (PYTHON_EXTS.has(ext)) return 'python';
  if (CPP_EXTS.has(ext)) return 'cpp';
  if (TS_EXTS.has(ext)) return 'typescript';
  // 未识别后缀（如 .cu / .rs / Makefile）不再静默回落到 TypeScript，由上层显式返回 unsupported。
  return null;
}

function normalizeQueryPathArg(raw: string | undefined): string {
  return raw ? posix.normalize(raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')) : '';
}

function workspaceIdFor(resolvedRoot: string): string {
  return createHash('sha256').update(resolvedRoot, 'utf8').digest('hex').slice(0, 16);
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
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

function toCompactHit(hit: SourceHit): CompactSymbolHit {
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

function matchesSubstring(hit: CompactSymbolHit, query?: string): boolean {
  if (!query || query.trim() === '') return true;
  const needle = query.trim().toLowerCase();
  return (
    hit.path.toLowerCase().includes(needle)
    || (hit.name?.toLowerCase().includes(needle) ?? false)
    || (hit.symbolKind?.toLowerCase().includes(needle) ?? false)
    || (hit.expression?.toLowerCase().includes(needle) ?? false)
  );
}

function nativeSymbolsToHits(path: string, symbols: readonly NativeSymbolV1[]): CompactSymbolHit[] {
  return symbols.map(sym => ({
    kind: 'symbol',
    path,
    name: sym.name,
    symbolKind: sym.kind,
    startLine: sym.start.line,
    startColumn: sym.start.column,
    endLine: sym.end.line,
    endColumn: sym.end.column,
  }));
}

function mapCppRowToCompactHit(row: Record<string, unknown>, fallbackPath: string): CompactSymbolHit {
  const path = typeof row['path'] === 'string' ? row['path'] : fallbackPath;
  const targetsRaw = Array.isArray(row['targets']) ? (row['targets'] as Array<Record<string, unknown>>) : undefined;
  if (typeof row['module'] === 'string' || targetsRaw !== undefined) {
    return {
      kind: typeof row['module'] === 'string' || typeof row['resolution'] === 'string' ? 'relation' : 'symbol',
      path,
      ...(typeof row['name'] === 'string' ? { name: row['name'] } : {}),
      ...(typeof row['kind'] === 'string' ? { symbolKind: row['kind'] } : {}),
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
    ...(typeof row['kind'] === 'string' ? { symbolKind: row['kind'] } : {}),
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

function formatDiffSummary(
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
const MAX_PATH_INVALIDATION_KEYS = 4096;

export class CodeAnalysisService {
  private readonly entries = new Map<string, WorkspaceEntry>();
  private readonly deniedPrefixes: readonly string[];
  private readonly workingSet: WorkingSetCodeIndex;
  private readonly maxRecordBytes: number;
  // 按工作区和按路径记录失效代次，防止失效前启动的慢解析在事后回填旧缓存。
  private readonly workspaceInvalidationGen = new Map<string, number>();
  private readonly pathInvalidationGen = new Map<string, number>();
  // M5-A 工具驱动增量缓存观察：读取/写入/Shell diff 轨迹环形缓冲与基线 tree OID 缓存。
  private readonly accessTrace: FileAccessEvent[] = [];
  private accessSeq = 0;
  private readonly maxAccessTraceEntries = 2000;
  private readonly lastShellTreeByWorkspace = new Map<string, string>();
  private readonly pendingProbes = new Set<Promise<unknown>>();

  constructor(private readonly options: CodeAnalysisServiceOptions = {}) {
    this.deniedPrefixes = options.deniedPrefixes ?? WORKSPACE_DENIED_PREFIXES;
    this.maxRecordBytes = Math.max(1024, options.cacheMaxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES);
    this.workingSet = new WorkingSetCodeIndex({
      maxBytes: options.disableCache ? 0 : (options.cacheMaxBytes ?? 16 * 1024 * 1024),
      maxRecordBytes: this.maxRecordBytes,
    });
  }

  getWorkingSetStats(): { entries: number; accountedBytes: number; maxBytes: number; evictions: number } {
    return this.workingSet.stats();
  }

  /** 记录工作区文件访问/变更轨迹（用于 M5-A 缓存观察与 M5-D 轨迹重建）。 */
  recordFileAccess(
    workspaceRoot: string,
    event: Omit<FileAccessEvent, 'seq' | 'ts' | 'workspaceRoot'>,
  ): FileAccessEvent | null {
    const resolvedRoot = resolve(workspaceRoot);
    const normalizedPath = normalizeWorkspaceRelPath(resolvedRoot, event.path) ?? event.path.trim();
    if (!normalizedPath) return null;
    this.accessSeq += 1;
    const recorded: FileAccessEvent = {
      seq: this.accessSeq,
      ts: new Date().toISOString(),
      workspaceRoot: resolvedRoot,
      kind: event.kind,
      path: normalizedPath,
      toolName: event.toolName,
      ...(event.cached !== undefined ? { cached: event.cached } : {}),
    };
    this.accessTrace.push(recorded);
    if (this.accessTrace.length > this.maxAccessTraceEntries) {
      this.accessTrace.splice(0, this.accessTrace.length - this.maxAccessTraceEntries);
    }
    return recorded;
  }

  /** 读取记录的文件读写轨迹（可选按工作区根目录过滤）。 */
  getAccessTrace(workspaceRoot?: string): FileAccessEvent[] {
    if (!workspaceRoot) return [...this.accessTrace];
    const resolvedRoot = resolve(workspaceRoot);
    return this.accessTrace.filter(ev => ev.workspaceRoot === resolvedRoot);
  }

  /** Read-Through 缓存预热：agent 读取源码文件后异步填充单文件符号缓存。 */
  async warmPathCache(workspaceRoot: string, rawPath: string): Promise<boolean> {
    const resolvedRoot = resolve(workspaceRoot);
    const normalized = normalizeWorkspaceRelPath(resolvedRoot, rawPath);
    if (!normalized || withinKnowledgeDirectory(normalized)) return false;
    const lang = detectLanguage(normalized);
    if (!lang) return false;
    try {
      const res = await this.querySymbols(resolvedRoot, {
        path: normalized,
        operation: 'symbols',
        freshnessMode: 'hybrid',
        limit: 200,
      });
      return res.status === 'ready';
    } catch {
      return false;
    }
  }

  /** 捕获并记录工作区当前 tree OID，供 bash/pwsh 前后精确 diff 比较。 */
  async snapshotWorkspaceTree(workspaceRoot: string): Promise<string | null> {
    const resolvedRoot = resolve(workspaceRoot);
    const treeOid = await captureWorktreeTreeOid(resolvedRoot);
    if (treeOid) {
      this.lastShellTreeByWorkspace.set(resolvedRoot, treeOid);
    }
    return treeOid;
  }

  /** 跟踪后台增量探测任务，便于优雅关闭与确定性测试等待。 */
  trackBackgroundProbe<T>(task: Promise<T>): Promise<T> {
    this.pendingProbes.add(task);
    void task.finally(() => {
      this.pendingProbes.delete(task);
    });
    return task;
  }

  /** 等待所有正在运行的工具驱动缓存预热与增量 diff 探测任务结束。 */
  async waitForPendingProbes(): Promise<void> {
    while (this.pendingProbes.size > 0) {
      await Promise.allSettled([...this.pendingProbes]);
    }
  }

  /**
   * 针对 bash/pwsh 命令执行后的确定性增量探测：
   * 对比基线与当前非破坏性工作区 tree OID（或 git status），只对真实变更路径精准标脏；
   * 若工作区完全未发生文件改动，则 0 失效保留全部既有缓存。
   */
  async probeDirtyPaths(
    workspaceRoot: string,
    baselineTreeOid?: string | null,
  ): Promise<BashProbeDirtyResult> {
    const resolvedRoot = resolve(workspaceRoot);
    const currentTreeOid = await captureWorktreeTreeOid(resolvedRoot);
    if (!currentTreeOid) {
      this.invalidateWorkspace(resolvedRoot);
      return {
        mode: 'full_fallback',
        dirtyPaths: [],
        baselineTreeOid: baselineTreeOid ?? null,
        currentTreeOid: null,
        reason: 'tree_capture_unavailable',
      };
    }

    const effectiveBaseline = baselineTreeOid !== undefined
      ? baselineTreeOid
      : (this.lastShellTreeByWorkspace.get(resolvedRoot) ?? null);
    this.lastShellTreeByWorkspace.set(resolvedRoot, currentTreeOid);

    let dirtyPaths: string[] = [];
    if (effectiveBaseline) {
      if (effectiveBaseline === currentTreeOid) {
        return {
          mode: 'clean',
          dirtyPaths: [],
          baselineTreeOid: effectiveBaseline,
          currentTreeOid,
        };
      }
      try {
        const { stdout } = await execFileAsync(
          'git',
          [
            '--no-optional-locks',
            '-c',
            'core.fsmonitor=false',
            '-C',
            resolvedRoot,
            'diff-tree',
            '-r',
            '--name-only',
            '-z',
            '--no-commit-id',
            '--relative',
            effectiveBaseline,
            currentTreeOid,
          ],
          { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8' },
        );
        dirtyPaths = stdout
          .split('\0')
          .map(p => normalizeWorkspaceRelPath(resolvedRoot, p))
          .filter((p): p is string => Boolean(p));
      } catch {
        this.invalidateWorkspace(resolvedRoot);
        return {
          mode: 'full_fallback',
          dirtyPaths: [],
          baselineTreeOid: effectiveBaseline,
          currentTreeOid,
          reason: 'diff_tree_failed',
        };
      }
    } else {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', resolvedRoot, 'status', '--porcelain=v1', '-z', '-uall'],
          { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8' },
        );
        const tokens = stdout.split('\0').filter(Boolean);
        const parsed = new Set<string>();
        for (let i = 0; i < tokens.length; i += 1) {
          const entry = tokens[i]!;
          if (entry.length < 4) continue;
          const status = entry.slice(0, 2);
          const rawPath = entry.slice(3);
          const norm = normalizeWorkspaceRelPath(resolvedRoot, rawPath);
          if (norm) parsed.add(norm);
          if ((status.includes('R') || status.includes('C')) && i + 1 < tokens.length) {
            i += 1;
            const prevNorm = normalizeWorkspaceRelPath(resolvedRoot, tokens[i]!);
            if (prevNorm) parsed.add(prevNorm);
          }
        }
        dirtyPaths = [...parsed];
      } catch {
        this.invalidateWorkspace(resolvedRoot);
        return {
          mode: 'full_fallback',
          dirtyPaths: [],
          baselineTreeOid: null,
          currentTreeOid,
          reason: 'git_status_failed',
        };
      }
    }

    const deduped = [...new Set(dirtyPaths)];
    if (deduped.length === 0) {
      return {
        mode: 'clean',
        dirtyPaths: [],
        baselineTreeOid: effectiveBaseline,
        currentTreeOid,
      };
    }

    if (deduped.length > BASH_PROBE_MAX_INCREMENTAL_PATHS) {
      this.invalidateWorkspace(resolvedRoot);
      return {
        mode: 'full_fallback',
        dirtyPaths: deduped,
        baselineTreeOid: effectiveBaseline,
        currentTreeOid,
        reason: 'exceeded_incremental_threshold',
      };
    }

    for (const p of deduped) {
      this.invalidatePath(resolvedRoot, p);
      this.recordFileAccess(resolvedRoot, {
        kind: 'shell_diff',
        path: p,
        toolName: 'bash_probe',
      });
    }
    return {
      mode: 'incremental',
      dirtyPaths: deduped,
      baselineTreeOid: effectiveBaseline,
      currentTreeOid,
    };
  }

  /** 对单个工作区路径立即标脏并清理内存 LRU（异步写库延迟到后续校验或显式清理）。 */
  invalidatePath(workspaceRoot: string, relPath: string): void {
    const resolvedRoot = resolve(workspaceRoot);
    const normalized = posix.normalize(relPath.replace(/\\/g, '/').replace(/^\/+/, ''));
    if (!normalized || normalized === '.' || normalized.startsWith('..')) {
      this.invalidateWorkspace(resolvedRoot);
      return;
    }

    const pathKey = `${resolvedRoot}\0${normalized}`;
    if (!this.pathInvalidationGen.has(pathKey) && this.pathInvalidationGen.size >= MAX_PATH_INVALIDATION_KEYS) {
      // 防止单路径失效映射无限增长，超出上限后退化为清理映射并推进工作区代次。
      this.pathInvalidationGen.clear();
      this.workspaceInvalidationGen.set(resolvedRoot, (this.workspaceInvalidationGen.get(resolvedRoot) ?? 0) + 1);
    } else {
      this.pathInvalidationGen.set(pathKey, (this.pathInvalidationGen.get(pathKey) ?? 0) + 1);
    }

    const entry = this.entries.get(resolvedRoot);
    if (entry) {
      this.workingSet.invalidatePath(entry.workspace.workspaceId, entry.scopeId, normalized);
    } else {
      this.workingSet.invalidateRepo(workspaceIdFor(resolvedRoot));
    }
  }

  /** 对整个工作区推进失效代次并清空其内存缓存（用于 bash/pwsh 等不可精确追踪路径的命令后）。 */
  invalidateWorkspace(workspaceRoot: string): void {
    const resolvedRoot = resolve(workspaceRoot);
    this.workspaceInvalidationGen.set(resolvedRoot, (this.workspaceInvalidationGen.get(resolvedRoot) ?? 0) + 1);
    const entry = this.entries.get(resolvedRoot);
    this.workingSet.invalidateRepo(entry ? entry.workspace.workspaceId : workspaceIdFor(resolvedRoot));
  }

  private currentInvalidationToken(resolvedRoot: string, relPath: string): string {
    const wsGen = this.workspaceInvalidationGen.get(resolvedRoot) ?? 0;
    const pGen = this.pathInvalidationGen.get(`${resolvedRoot}\0${relPath}`) ?? 0;
    return `${wsGen}:${pGen}`;
  }

  private getActiveCodeIndexStore(): CodeIndexStore | undefined {
    if (this.options.disableCache) return undefined;
    const resolved = this.options.resolveCodeIndexStore?.() ?? this.options.codeIndexStore;
    if (!resolved || !resolved.isOpen()) return undefined;
    return resolved;
  }

  private parserKeyFor(language: 'typescript' | 'python', relPath: string): string {
    const ext = extname(relPath).toLowerCase() || '.none';
    if (language === 'typescript') {
      return `ts-nav-v1:${ts.version}:${ext}`;
    }
    const pyBin = this.options.pythonPath ?? '/usr/bin/python3';
    return `py-ast-v1:${getPythonScriptDigest()}:${pyBin}:${ext}`;
  }

  private async resolveCachedSingleFileSymbols(
    entry: WorkspaceEntry,
    ctx: CoreCallContext,
    language: 'typescript' | 'python',
    relPath: string,
    file: WorkspaceFile,
    freshnessMode: FreshnessMode,
  ): Promise<
    | { status: 'ready'; hits: CompactSymbolHit[] }
    | { status: 'error'; code: 'unsupported' | 'rejected'; reason: string }
  > {
    // strict 模式下跳过全部读写缓存；hybrid/cache_first 均保留安全读盘摘要校验，确保文件缺失/越权不被缓存掩盖。
    const canUseCache = !this.options.disableCache && freshnessMode !== 'strict' && file.digestBasis === 'raw_bytes';
    const writeThrough = this.options.writeThrough !== false;
    const repoKey = entry.workspace.workspaceId;
    const scopeId = entry.scopeId;
    const parserKey = this.parserKeyFor(language, relPath);
    const storeAtStart = canUseCache ? this.getActiveCodeIndexStore() : undefined;
    const tokenAtStart = canUseCache ? this.currentInvalidationToken(entry.root, relPath) : '';
    let observedWriteRev: number | null = null;

    if (canUseCache) {
      const lruHit = this.workingSet.getMatching(repoKey, scopeId, relPath, {
        language,
        blobAlgo: 'raw-sha256',
        blobSha: file.digest,
        parserKey,
      });
      if (lruHit && lruHit.coverage === 'full' && Array.isArray(lruHit.facts.symbols)) {
        return { status: 'ready', hits: lruHit.facts.symbols };
      }

      if (storeAtStart) {
        const sqlRow = storeAtStart.getByPath(repoKey, scopeId, relPath);
        observedWriteRev = sqlRow?.writeRev ?? null;
        if (
          sqlRow
          && sqlRow.language === language
          && sqlRow.blobAlgo === 'raw-sha256'
          && sqlRow.blobSha === file.digest
          && sqlRow.parserKey === parserKey
          && sqlRow.coverage === 'full'
          && Array.isArray(sqlRow.facts.symbols)
        ) {
          this.workingSet.put(sqlRow);
          return { status: 'ready', hits: sqlRow.facts.symbols };
        }
      }
    }

    let hits: CompactSymbolHit[] = [];
    if (language === 'typescript') {
      const nav = navigationItemsOf(relPath, file.content);
      hits = nav.map(item => ({
        kind: 'symbol',
        path: relPath,
        name: item.name,
        symbolKind: item.kind,
        startLine: item.start.line,
        startColumn: item.start.column,
        endLine: item.end.line,
        endColumn: item.end.column,
        declarationRanges: item.declarationRanges,
      }));
    } else {
      const lookup = await entry.native.lookup(ctx, {
        language: 'python',
        path: relPath,
        text: file.content,
        digest: file.digest,
        mode: 'read',
      });
      if (lookup.status !== 'parsed') {
        return {
          status: 'error',
          code: lookup.status === 'unsupported' ? 'unsupported' : 'rejected',
          reason: lookup.status === 'syntax_error'
            ? `Python syntax error at line ${lookup.line}: ${lookup.message}`
            : lookup.status === 'unavailable'
              ? lookup.reason
              : 'Python single-file lookup unsupported',
        };
      }
      hits = nativeSymbolsToHits(relPath, lookup.symbols);
    }

    // 仅在非 strict、允许 writeThrough、且解析期间未收到路径/工作区失效事件时允许写回缓存。
    if (canUseCache && writeThrough && this.currentInvalidationToken(entry.root, relPath) === tokenAtStart) {
      const record: CodeFileIndexRecord = {
        repoKey,
        scopeId,
        path: relPath,
        language,
        blobAlgo: 'raw-sha256',
        blobSha: file.digest,
        parserKey,
        coverage: 'full',
        exact: null,
        byteSize: file.sizeBytes,
        nonBlankLines: null,
        facts: { v: 1, symbols: hits },
        updatedAt: new Date().toISOString(),
      };
      const encodedBytes = Buffer.byteLength(JSON.stringify(record.facts), 'utf8');
      if (encodedBytes <= this.maxRecordBytes) {
        this.workingSet.put(record, encodedBytes);
        const storeAtPublish = this.getActiveCodeIndexStore();
        if (storeAtStart && storeAtPublish && storeAtPublish.isOpen() && storeAtPublish.instanceId === storeAtStart.instanceId) {
          storeAtPublish.upsertIfUnchanged(record, observedWriteRev);
        }
      }
    }

    return { status: 'ready', hits };
  }

  private async ensureWorkspace(workspaceRoot: string): Promise<WorkspaceEntry> {
    const resolvedRoot = resolve(workspaceRoot);
    const existing = this.entries.get(resolvedRoot);
    if (existing) return existing;

    const boundary = await PathBoundary.create(resolvedRoot, {
      deniedPrefixes: this.deniedPrefixes,
      maxFileBytes: 32 * 1024 * 1024,
    });
    const workspace: WorkspaceRef = {
      aggregateType: 'Workspace',
      projectId: 'dsh-workbench',
      workspaceId: workspaceIdFor(resolvedRoot),
    };
    const access = createWorkspaceAccessFactory({
      resolveRoot: async req => {
        if (req.workspaceId !== workspace.workspaceId) {
          return { status: 'rejected', code: 'not_found', reason: 'workspace mismatch' };
        }
        return { status: 'ready', value: { root: boundary.root, workspaceRevision: 1 } };
      },
      authorize: async () => ({
        status: 'ready',
        value: {
          subjectKey: 'dsh-workbench',
          permissionRevision: '1',
          allowsRead: rel => boundary.isAllowedPath(rel),
        },
      }),
    });

    const sourceAnalyzers = {
      ...(this.options.pythonPath ? { pythonPath: this.options.pythonPath } : {}),
      ...(this.options.cppLibraryPath ? { cppLibraryPath: this.options.cppLibraryPath } : {}),
      ...(this.options.unitTimeoutMs !== undefined ? { unitTimeoutMs: this.options.unitTimeoutMs } : {}),
      ...(this.options.languageTimeoutMs !== undefined ? { languageTimeoutMs: this.options.languageTimeoutMs } : {}),
    };
    const handle = createWorkspaceTools({
      access,
      now: () => new Date().toISOString(),
      limits: { ...DEFAULT_WORKSPACE_LIMITS },
      sourceAnalyzers,
      deniedPrefixes: this.deniedPrefixes,
    });
    const native = createNativeSingleFile({
      readWorkspaceFiles: handle.readWorkspaceFiles,
      sourceAnalyzers: {
        ...(this.options.pythonPath ? { pythonPath: this.options.pythonPath } : {}),
        ...(this.options.cppLibraryPath ? { cppLibraryPath: this.options.cppLibraryPath } : {}),
      },
    });
    const projectSourceAccess: ProjectSourceAccess = {
      allowed: rel => boundary.isAllowedPath(rel),
      inventory: sig => boundary.listFiles(DEFAULT_WORKSPACE_LIMITS.maxInventoryFiles, { signal: sig }),
      sourceIdentity: () => readSourceIdentity(boundary.root, boundary.identity),
      read: (rel, maxBytes) => boundary.read(rel, maxBytes),
      hostRoot: boundary.root,
    };
    const cppIndex = new CppSourceIndex(projectSourceAccess, {
      ...(this.options.pythonPath ? { pythonPath: this.options.pythonPath } : {}),
      ...(this.options.cppLibraryPath ? { libraryPath: this.options.cppLibraryPath } : {}),
    });
    const entry: WorkspaceEntry = {
      root: resolvedRoot,
      scopeId: scopeIdFor(boundary.identity, this.deniedPrefixes),
      workspace,
      boundary,
      handle,
      native,
      cppIndex,
    };
    this.entries.set(resolvedRoot, entry);
    return entry;
  }

  private callContext(entry: WorkspaceEntry, signal?: AbortSignal): CoreCallContext {
    return {
      projectId: entry.workspace.projectId,
      workspaceId: entry.workspace.workspaceId,
      signal: signal ?? new AbortController().signal,
    };
  }

  private async queryPythonSymbolsFallback(
    entry: WorkspaceEntry,
    ctx: CoreCallContext,
    opts: SymbolQueryOptions,
    limit: number,
    offset: number,
    freshnessMode: FreshnessMode,
  ): Promise<SymbolQueryResult> {
    const PYTHON_MAX_LIST = 2000;
    const PYTHON_MAX_FILES = 50;
    let inventoryTruncated = false;
    let totalCandidateFiles = 0;
    let failedFiles = 0;
    let targetPaths: string[] = [];

    if (opts.path) {
      if (opts.prefix && opts.path !== opts.prefix && !opts.path.startsWith(opts.prefix + '/')) {
        return {
          status: 'ready',
          language: 'python',
          operation: 'symbols',
          engine: 'python-ast',
          complete: true,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
        };
      }
      targetPaths = [opts.path];
      totalCandidateFiles = 1;
    } else {
      const listed = await entry.boundary.listFiles(PYTHON_MAX_LIST, { signal: ctx.signal });
      inventoryTruncated = listed.truncated;
      const matchingPaths = listed.paths
        .filter(p => p.endsWith('.py') || p.endsWith('.pyi'))
        .filter(p => !opts.excludeKnowledgeDir || !withinKnowledgeDirectory(p))
        .filter(p => !opts.prefix || p === opts.prefix || p.startsWith(opts.prefix + '/'));
      totalCandidateFiles = matchingPaths.length;
      targetPaths = matchingPaths.slice(0, PYTHON_MAX_FILES);
    }

    const hits: CompactSymbolHit[] = [];
    for (const relPath of targetPaths) {
      ctx.signal.throwIfAborted();
      const fileRes = await entry.handle.tools.readWorkspace(ctx, {
        workspace: entry.workspace,
        path: relPath,
        maxBytes: DEFAULT_WORKSPACE_LIMITS.maxFileBytes,
        version: { kind: 'working_tree' },
      });
      if (fileRes.status !== 'ready') {
        if (opts.path) {
          return {
            status: 'rejected',
            language: 'python',
            operation: 'symbols',
            complete: false,
            hasMore: false,
            nextOffset: null,
            totalMatched: 0,
            items: [],
            reason: fileRes.reason,
          };
        }
        failedFiles += 1;
        continue;
      }
      const resolved = await this.resolveCachedSingleFileSymbols(
        entry,
        ctx,
        'python',
        relPath,
        fileRes.value,
        freshnessMode,
      );
      if (resolved.status === 'ready') {
        hits.push(...resolved.hits);
      } else if (opts.path) {
        return {
          status: resolved.code,
          language: 'python',
          operation: 'symbols',
          engine: 'python-ast',
          complete: false,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
          reason: resolved.reason,
        };
      } else {
        failedFiles += 1;
      }
    }

    const matched = hits.filter(h => matchesSubstring(h, opts.query));
    const coverageIssues: string[] = [];
    if (inventoryTruncated) coverageIssues.push(`inventory truncated at ${PYTHON_MAX_LIST} paths`);
    if (totalCandidateFiles > PYTHON_MAX_FILES) {
      coverageIssues.push(`sampled ${targetPaths.length} of ${totalCandidateFiles} Python files`);
    }
    if (failedFiles > 0) coverageIssues.push(`${failedFiles} Python file(s) failed to read or parse`);
    const complete = coverageIssues.length === 0;
    const hasMore = offset + limit < matched.length;
    return {
      status: 'ready',
      language: 'python',
      operation: 'symbols',
      engine: 'python-ast',
      complete,
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
      ...(coverageIssues.length > 0 ? { coverageReason: coverageIssues.join('; ') } : {}),
      totalMatched: matched.length,
      items: matched.slice(offset, offset + limit),
    };
  }

  private async querySingleFileFallback(
    entry: WorkspaceEntry,
    ctx: CoreCallContext,
    language: 'typescript' | 'cpp',
    relPath: string,
    opts: SymbolQueryOptions,
    limit: number,
    offset: number,
    freshnessMode: FreshnessMode,
  ): Promise<SymbolQueryResult> {
    if (opts.prefix && relPath !== opts.prefix && !relPath.startsWith(opts.prefix + '/')) {
      return {
        status: 'ready',
        language,
        operation: 'symbols',
        engine: language === 'typescript' ? 'typescript-syntactic' : 'libclang-single-file',
        complete: true,
        hasMore: false,
        nextOffset: null,
        totalMatched: 0,
        items: [],
      };
    }

    const fileRes = await entry.handle.tools.readWorkspace(ctx, {
      workspace: entry.workspace,
      path: relPath,
      maxBytes: DEFAULT_WORKSPACE_LIMITS.maxFileBytes,
      version: { kind: 'working_tree' },
    });
    if (fileRes.status !== 'ready') {
      return {
        status: 'rejected',
        language,
        operation: 'symbols',
        complete: false,
        hasMore: false,
        nextOffset: null,
        totalMatched: 0,
        items: [],
        reason: fileRes.reason,
      };
    }

    let hits: CompactSymbolHit[] = [];
    const engine = language === 'typescript' ? 'typescript-syntactic' : 'libclang-single-file';
    let exact: boolean | undefined;
    if (language === 'typescript') {
      const resolved = await this.resolveCachedSingleFileSymbols(
        entry,
        ctx,
        'typescript',
        relPath,
        fileRes.value,
        freshnessMode,
      );
      if (resolved.status !== 'ready') {
        return {
          status: resolved.code,
          language: 'typescript',
          operation: 'symbols',
          engine,
          complete: false,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
          reason: resolved.reason,
        };
      }
      hits = resolved.hits;
    } else {
      const lookup = await entry.native.lookup(ctx, {
        language: 'cpp',
        path: relPath,
        text: fileRes.value.content,
        digest: fileRes.value.digest,
        mode: 'read',
      });
      if (lookup.status !== 'parsed') {
        return {
          status: lookup.status === 'unsupported' ? 'unsupported' : 'rejected',
          language: 'cpp',
          operation: 'symbols',
          engine,
          complete: false,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
          reason: lookup.status === 'unavailable' ? lookup.reason : 'C++ single-file lookup unsupported',
        };
      }
      exact = lookup.exact;
      hits = nativeSymbolsToHits(relPath, lookup.symbols);
    }

    const matched = hits.filter(h => matchesSubstring(h, opts.query));
    const hasMore = offset + limit < matched.length;
    return {
      status: 'ready',
      language,
      operation: 'symbols',
      engine,
      complete: true,
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
      ...(exact !== undefined ? { exact } : {}),
      totalMatched: matched.length,
      items: matched.slice(offset, offset + limit),
    };
  }

  /**
   * Query multi-language symbols, definitions, references, imports, or calls across TS/Python/C++.
   */
  async querySymbols(
    workspaceRoot: string,
    opts: SymbolQueryOptions = {},
    signal?: AbortSignal,
  ): Promise<SymbolQueryResult> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const ctx = this.callContext(entry, signal);
    const detectedLanguage = opts.language ?? detectLanguage(opts.path);
    const operation = opts.operation ?? 'symbols';
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
    const offset = Math.max(0, opts.offset ?? 0);
    const freshnessMode: FreshnessMode = opts.freshnessMode ?? this.options.freshnessMode ?? 'hybrid';

    if (opts.excludeKnowledgeDir) {
      const normPath = normalizeQueryPathArg(opts.path);
      const normPrefix = normalizeQueryPathArg(opts.prefix);
      if ((normPath && withinKnowledgeDirectory(normPath)) || (normPrefix && withinKnowledgeDirectory(normPrefix))) {
        return {
          status: 'rejected',
          language: detectedLanguage ?? 'unknown',
          operation,
          complete: false,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
          reason: 'path excluded for blind reviewer',
        };
      }
    }

    if (detectedLanguage === null) {
      return {
        status: 'unsupported',
        language: 'unknown',
        operation,
        complete: false,
        hasMore: false,
        nextOffset: null,
        totalMatched: 0,
        items: [],
        reason: `unsupported language for path: ${opts.path}`,
      };
    }

    const language: CodeLanguage = detectedLanguage;

    if (language === 'python' && operation === 'symbols') {
      return this.queryPythonSymbolsFallback(entry, ctx, opts, limit, offset, freshnessMode);
    }

    // 单文件语法/常驻快路径：优先于项目级 capture 与 cppIndex 启动。
    if (operation === 'symbols' && opts.path) {
      if (language === 'typescript') {
        return this.querySingleFileFallback(entry, ctx, 'typescript', opts.path, opts, limit, offset, freshnessMode);
      }
      if (language === 'cpp') {
        const singleRes = await this.querySingleFileFallback(entry, ctx, 'cpp', opts.path, opts, limit, offset, freshnessMode);
        if (singleRes.status === 'ready' || singleRes.engine !== 'libclang-single-file') {
          return singleRes;
        }
      }
    }

    if (language === 'cpp') {
      const CPP_PAGE_SIZE = 200;
      const CPP_MAX_PAGES = 25;
      const mappedMatched: CompactSymbolHit[] = [];
      let upstreamOffset: number | null = 0;
      let engine = 'libclang';
      let pageCount = 0;
      let partialError: { status: 'unsupported' | 'rejected'; reason: string } | null = null;
      let targetUnconfigured = false;
      const normTargetPath = opts.path ? normalizeQueryPathArg(opts.path) : '';

      while (upstreamOffset !== null && pageCount < CPP_MAX_PAGES) {
        pageCount += 1;
        const cppRes = await entry.cppIndex.query(
          {
            operation,
            ...(opts.path ? { path: opts.path } : {}),
            ...(opts.prefix ? { prefix: opts.prefix } : {}),
            ...(opts.line !== undefined ? { line: opts.line } : {}),
            ...(opts.column !== undefined ? { column: opts.column } : {}),
            offset: upstreamOffset,
            limit: CPP_PAGE_SIZE,
          },
          ctx.signal,
        );
        if (cppRes.status !== 'sourced') {
          partialError = {
            status: cppRes.status === 'unsupported' ? 'unsupported' : 'rejected',
            reason: 'message' in cppRes && typeof cppRes.message === 'string' ? cppRes.message : cppRes.status,
          };
          break;
        }
        engine = cppRes.engine;
        // 若显式查询的 C/C++ 文件不在 compile_commands.json 覆盖范围内，显式标记 complete: false 防止静默空结果。
        if (normTargetPath) {
          const coverage = (cppRes as { coverage?: { unconfiguredSources?: unknown } }).coverage;
          if (
            coverage
            && Array.isArray(coverage.unconfiguredSources)
            && coverage.unconfiguredSources.some(p => typeof p === 'string' && p === normTargetPath)
          ) {
            targetUnconfigured = true;
          }
        }
        for (const row of cppRes.results) {
          const compact = mapCppRowToCompactHit(row, opts.path ?? '');
          if (opts.excludeKnowledgeDir && withinKnowledgeDirectory(compact.path)) continue;
          if (matchesSubstring(compact, opts.query)) {
            mappedMatched.push(compact);
          }
        }
        upstreamOffset = cppRes.nextOffset;
        if (mappedMatched.length >= offset + limit + 1) {
          break;
        }
      }

      if (partialError !== null && pageCount === 1 && mappedMatched.length === 0) {
        return {
          status: partialError.status,
          language: 'cpp',
          operation,
          complete: false,
          hasMore: false,
          nextOffset: null,
          totalMatched: 0,
          items: [],
          reason: partialError.reason,
        };
      }

      const exhausted = upstreamOffset === null && partialError === null;
      const complete = exhausted && !targetUnconfigured;
      const hasMore = mappedMatched.length > offset + limit || !exhausted;
      const nextOffset = hasMore ? offset + limit : null;
      const coverageReason =
        partialError !== null
          ? partialError.reason
          : upstreamOffset !== null
            ? pageCount >= CPP_MAX_PAGES
              ? `reached C++ upstream page limit (${CPP_MAX_PAGES} pages)`
              : 'stopped after collecting requested window + 1'
            : targetUnconfigured
              ? `path is not listed in compile_commands.json: ${opts.path}`
              : undefined;

      return {
        status: 'ready',
        language: 'cpp',
        operation,
        engine,
        complete,
        hasMore,
        nextOffset,
        ...(coverageReason ? { coverageReason } : {}),
        totalMatched: mappedMatched.length,
        items: mappedMatched.slice(offset, offset + limit),
      };
    }

    const provider: SourceProvider = language;
    const captureRes = await entry.handle.tools.captureSourceChanges(ctx, {
      workspace: entry.workspace,
      workspaceRevision: 1,
      provider,
      ...(opts.prefix ? { prefix: opts.prefix } : {}),
    });

    if (captureRes.status !== 'ready') {
      if (language === 'typescript' && opts.path && operation === 'symbols') {
        return this.querySingleFileFallback(entry, ctx, language, opts.path, opts, limit, offset, freshnessMode);
      }
      return {
        status: captureRes.code === 'unsupported' ? 'unsupported' : 'rejected',
        language,
        operation,
        complete: false,
        hasMore: false,
        nextOffset: null,
        totalMatched: 0,
        items: [],
        reason: captureRes.reason,
      };
    }

    try {
      const sourceQuery: SourceQuery =
        operation === 'definitions' || operation === 'references'
          ? {
              kind: operation,
              path: opts.path ?? '',
              line: opts.line ?? 1,
              column: opts.column ?? 1,
            }
          : {
              kind: operation,
              ...(opts.path ? { path: opts.path } : {}),
              ...(opts.prefix ? { prefix: opts.prefix } : {}),
            };

      const TS_MAX_PAGES = 10;
      const collected: CompactSymbolHit[] = [];
      let cursor: string | null = null;
      let pagesComplete = true;
      let pageCount = 0;

      while (pageCount < TS_MAX_PAGES) {
        pageCount += 1;
        const pageRes: WorkspaceResult<SourcePage> = await entry.handle.tools.querySource(ctx, {
          capture: captureRes.value.ref,
          query: sourceQuery,
          cursor,
          limit: 100,
        });
        if (pageRes.status !== 'ready') {
          if (language === 'typescript' && opts.path && operation === 'symbols') {
            return this.querySingleFileFallback(entry, ctx, language, opts.path, opts, limit, offset, freshnessMode);
          }
          return {
            status: pageRes.code === 'unsupported' ? 'unsupported' : 'rejected',
            language,
            operation,
            engine: captureRes.value.coverage.engine,
            complete: false,
            hasMore: false,
            nextOffset: null,
            totalMatched: 0,
            items: [],
            reason: pageRes.reason,
          };
        }
        pagesComplete = pagesComplete && pageRes.value.complete;
        for (const item of pageRes.value.items) {
          const compact = toCompactHit(item);
          if (opts.excludeKnowledgeDir && withinKnowledgeDirectory(compact.path)) continue;
          if (matchesSubstring(compact, opts.query)) {
            collected.push(compact);
          }
        }
        cursor = pageRes.value.nextCursor;
        if (cursor === null || collected.length >= offset + limit + 1) break;
      }

      const exhausted = cursor === null;
      const hasMore = collected.length > offset + limit || !exhausted;
      const nextOffset = hasMore ? offset + limit : null;
      const complete = pagesComplete && exhausted;
      const coverageReason = !exhausted
        ? pageCount >= TS_MAX_PAGES
          ? `reached querySource page limit (${TS_MAX_PAGES} pages)`
          : 'stopped after collecting requested window + 1'
        : !pagesComplete
          ? 'provider reported partial page coverage'
          : undefined;

      return {
        status: 'ready',
        language,
        operation,
        engine: captureRes.value.coverage.engine,
        complete,
        hasMore,
        nextOffset,
        ...(coverageReason ? { coverageReason } : {}),
        totalMatched: collected.length,
        items: collected.slice(offset, offset + limit),
      };
    } finally {
      await entry.handle.tools.releaseCapture(ctx, captureRes.value.ref).catch(() => undefined);
    }
  }

  /**
   * Capture the observed multi-language file graph (TS light scan + Python AST + C++ libclang).
   */
  async captureFileGraph(
    workspaceRoot: string,
    opts: FileGraphOptions = {},
    signal?: AbortSignal,
  ): Promise<FileGraphResult> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const ctx = this.callContext(entry, signal);
    const cap = await entry.handle.tools.captureObservation(ctx, {
      workspace: entry.workspace,
      workspaceRevision: 1,
      provider: 'typescript',
      ...(opts.prefix ? { prefix: opts.prefix } : {}),
    });
    if (cap.status !== 'ready') return cap;
    try {
      const graphRes = await entry.handle.tools.captureFileGraph(ctx, { capture: cap.value.ref });
      if (graphRes.status !== 'ready' || !opts.prefix) return graphRes;
      const prefix = opts.prefix;
      const keep = (p: string) => p === prefix || p.startsWith(prefix + '/');
      const graph = graphRes.value;
      return {
        status: 'ready',
        value: {
          ...graph,
          nodes: graph.nodes.filter(n => keep(n.path)),
          edges: graph.edges.filter(e => keep(e.from) || keep(e.to)),
          unresolved: graph.unresolved.filter(u => keep(u.from)),
        },
      };
    } finally {
      await entry.handle.tools.releaseCapture(ctx, cap.value.ref).catch(() => undefined);
    }
  }

  /**
   * Capture architecture source snapshot (used by M2 formal-vs-observed checks).
   */
  async captureArchitectureSource(
    workspaceRoot: string,
    mappings: Parameters<WorkspaceToolsHandle['tools']['captureArchitectureSource']>[1]['mappings'],
    signal?: AbortSignal,
  ): Promise<WorkspaceResult<ArchitectureSourceSnapshotV1>> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const ctx = this.callContext(entry, signal);
    const cap = await entry.handle.tools.captureObservation(ctx, {
      workspace: entry.workspace,
      workspaceRevision: 1,
      provider: 'typescript',
    });
    if (cap.status !== 'ready') return cap;
    try {
      return await entry.handle.tools.captureArchitectureSource(ctx, { capture: cap.value.ref, mappings });
    } finally {
      await entry.handle.tools.releaseCapture(ctx, cap.value.ref).catch(() => undefined);
    }
  }

  /**
   * Analyze git working-tree diff against HEAD or a specified base commit/ref, plus duplicate candidates.
   */
  async analyzeWorkspaceDiff(
    workspaceRoot: string,
    opts: WorkspaceDiffOptions = {},
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffResult> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const ctx = this.callContext(entry, signal);
    const maxBytes = Math.max(256, Math.min(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES, DEFAULT_DIFF_MAX_BYTES));

    if (opts.excludeKnowledgeDir && opts.prefix) {
      const normPrefix = normalizeQueryPathArg(opts.prefix);
      if (normPrefix && withinKnowledgeDirectory(normPrefix)) {
        return {
          status: 'rejected',
          baseCommit: null,
          changes: [],
          duplicates: null,
          summary: 'Diff comparison rejected: path excluded for blind reviewer',
          summaryTruncated: false,
          reason: 'path excluded for blind reviewer',
        };
      }
    }

    let baseCommit: string | null = null;
    if (opts.baseCommit) {
      const resolved = await readRef(entry.root, opts.baseCommit);
      if (resolved.status !== 'commit') {
        return {
          status: resolved.status === 'absent' ? 'not_git' : 'rejected',
          baseCommit: null,
          changes: [],
          duplicates: null,
          summary: `Unable to resolve base commit/ref: ${opts.baseCommit}`,
          summaryTruncated: false,
          reason: `base commit not found or unreadable: ${opts.baseCommit}`,
        };
      }
      baseCommit = resolved.oid;
    } else {
      baseCommit = await readHead(entry.root);
    }

    if (baseCommit === null) {
      return {
        status: 'not_git',
        baseCommit: null,
        changes: [],
        duplicates: null,
        summary: 'Workspace is not a git repository or has no HEAD commit.',
        summaryTruncated: false,
        reason: 'not_git',
      };
    }

    const compareRes = await entry.handle.tools.compareWorkspace(ctx, {
      workspace: entry.workspace,
      before: { kind: 'git', commit: baseCommit },
      after: { kind: 'working_tree' },
      ...(opts.prefix ? { prefix: opts.prefix } : {}),
      ...(opts.includeDuplicates !== false ? { duplicates: true as const } : {}),
    });

    if (compareRes.status !== 'ready') {
      return {
        status: 'rejected',
        baseCommit,
        changes: [],
        duplicates: null,
        summary: `Diff comparison rejected: ${compareRes.reason}`,
        summaryTruncated: false,
        reason: compareRes.reason,
      };
    }

    const comparison = compareRes.value as GitWorkingTreeComparison;
    // 独立盲审模式下先过滤 .workbench/ 路径，再计算未提交行数统计与摘要，防止泄露知识正文/路径。
    const rawChanges = opts.excludeKnowledgeDir
      ? comparison.changes.filter(ch => !withinKnowledgeDirectory(ch.path))
      : comparison.changes;
    const changedPaths = rawChanges.map(c => c.path).slice(0, UNCOMMITTED_FILES_MAX_PATHS);
    const lineStats = new Map<string, { added: number; deleted: number } | null>();

    if (!opts.baseCommit && changedPaths.length > 0) {
      const uncommitted = await entry.handle.tools.readUncommittedFiles(ctx, {
        workspace: entry.workspace,
        paths: changedPaths,
      });
      if (uncommitted.status === 'ready' && uncommitted.value.repository === 'git') {
        for (const item of uncommitted.value.files as UncommittedFileV1[]) {
          if (item.state === 'uncommitted') {
            lineStats.set(item.path, item.lines);
          }
        }
      }
    }

    const changes: WorkspaceDiffChange[] = rawChanges.map(ch => ({
      ...ch,
      ...(lineStats.has(ch.path) ? { lines: lineStats.get(ch.path) ?? null } : {}),
    }));
    const rawDuplicates = comparison.duplicates ?? null;
    const duplicates: DuplicateReportV1 | null =
      rawDuplicates && opts.excludeKnowledgeDir
        ? {
            ...rawDuplicates,
            candidates: rawDuplicates.candidates.filter(
              c => !withinKnowledgeDirectory(c.first.path) && !withinKnowledgeDirectory(c.second.path),
            ),
          }
        : rawDuplicates;
    const { summary, truncated } = formatDiffSummary(baseCommit, changes, duplicates, maxBytes);

    return {
      status: 'ready',
      baseCommit,
      changes,
      duplicates,
      summary,
      summaryTruncated: truncated,
    };
  }

  /**
   * Compute a normalized Git blob OID for one relative file path (used by M2 staleness checks).
   */
  async gitBlobId(
    workspaceRoot: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<GitBlobInfo> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const effSignal = signal ?? new AbortController().signal;
    if (!entry.boundary.isAllowedPath(relPath)) {
      throw new Error(`path outside readable scope: ${relPath}`);
    }
    const read = await readContinuationCurrentFile(entry.root, relPath, this.deniedPrefixes, {
      allowsRead: p => entry.boundary.isAllowedPath(p),
      signal: effSignal,
    });
    if (read.status !== 'ready') {
      throw new Error(`unable to read blob for ${relPath}: ${read.reason}`);
    }
    const head = await readHead(entry.root);
    const format = head ? pickObjectFormat(head) : 'sha1';
    return {
      path: relPath,
      blobId: gitBlobId(read.bytes, format),
      byteLength: read.bytes.byteLength,
      format,
    };
  }

  /**
   * 统计单个文件“被外部文件实际引用到的导出符号”（函数/类/接口/类型/变量），
   * 过滤掉纯内部实现与未被引用的导出项，用于架构详情面板按需展开及控制上下文体积。
   */
  async listFileExternalSymbols(
    workspaceRoot: string,
    relPath: string,
    opts?: { fileGraph?: ProjectFileGraphV1; signal?: AbortSignal },
  ): Promise<FileExternalSymbolsResult> {
    const normalizedRelPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const ext = posix.extname(normalizedRelPath).toLowerCase();
    const language: CodeLanguage | 'unknown' = TS_EXTS.has(ext)
      ? 'typescript'
      : PYTHON_EXTS.has(ext)
        ? 'python'
        : CPP_EXTS.has(ext)
          ? 'cpp'
          : 'unknown';

    const entry = await this.ensureWorkspace(workspaceRoot);
    const effSignal = opts?.signal ?? new AbortController().signal;
    if (!normalizedRelPath || !entry.boundary.isAllowedPath(normalizedRelPath)) {
      return {
        status: 'not_found',
        path: normalizedRelPath,
        language,
        totalExports: 0,
        importerCount: 0,
        unreferencedExportCount: 0,
        symbols: [],
      };
    }

    const readTarget = await readContinuationCurrentFile(entry.root, normalizedRelPath, this.deniedPrefixes, {
      allowsRead: p => entry.boundary.isAllowedPath(p),
      signal: effSignal,
    });
    if (readTarget.status !== 'ready') {
      return {
        status: 'not_found',
        path: normalizedRelPath,
        language,
        totalExports: 0,
        importerCount: 0,
        unreferencedExportCount: 0,
        symbols: [],
      };
    }

    if (language === 'unknown') {
      return {
        status: 'unsupported',
        path: normalizedRelPath,
        language,
        totalExports: 0,
        importerCount: 0,
        unreferencedExportCount: 0,
        symbols: [],
      };
    }

    const targetText = Buffer.from(readTarget.bytes).toString('utf8');
    const targetLines = targetText.split(/\r?\n/);

    let graph = opts?.fileGraph ?? null;
    if (!graph) {
      const captured = await this.captureFileGraph(workspaceRoot, {}, effSignal);
      if (captured.status === 'ready') graph = captured.value;
    }

    const importers = graph
      ? [...new Set(graph.edges.filter(e => e.to === normalizedRelPath && e.from !== normalizedRelPath).map(e => e.from))]
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, 60)
      : [];

    type ExportMeta = {
      name: string;
      kind: string;
      startLine: number;
      endLine: number;
      signature: string;
    };

    const truncateSig = (raw: string): string => {
      const single = raw.split(/\r?\n/)[0]?.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim() ?? '';
      return single.length > 100 ? `${single.slice(0, 99)}…` : single;
    };

    const exportMap = new Map<string, ExportMeta>();

    if (language === 'typescript') {
      const sf = ts.createSourceFile(normalizedRelPath, targetText, ts.ScriptTarget.Latest, true);
      const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
      const rangeOfNode = (node: ts.Node): { startLine: number; endLine: number } => ({
        startLine: lineOfPos(node.getStart(sf)),
        endLine: Math.max(lineOfPos(node.getStart(sf)), lineOfPos(node.getEnd())),
      });

      const hasKeyword = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
        ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(m => m.kind === kind) ?? false);

      // 1) 记录全部顶层声明，供 `export { local as exported }` 查找起止行号与签名
      const localDecls = new Map<string, Omit<ExportMeta, 'name'>>();
      for (const stmt of sf.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          const r = rangeOfNode(stmt);
          localDecls.set(stmt.name.text, { kind: 'function', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isClassDeclaration(stmt) && stmt.name) {
          const r = rangeOfNode(stmt);
          localDecls.set(stmt.name.text, { kind: 'class', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isInterfaceDeclaration(stmt)) {
          const r = rangeOfNode(stmt);
          localDecls.set(stmt.name.text, { kind: 'interface', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isTypeAliasDeclaration(stmt)) {
          const r = rangeOfNode(stmt);
          localDecls.set(stmt.name.text, { kind: 'type', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isEnumDeclaration(stmt)) {
          const r = rangeOfNode(stmt);
          localDecls.set(stmt.name.text, { kind: 'enum', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isVariableStatement(stmt)) {
          const r = rangeOfNode(stmt);
          const sig = truncateSig(stmt.getText(sf));
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              localDecls.set(decl.name.text, { kind: 'const', ...r, signature: sig });
            }
          }
        }
      }

      // 2) 收集全部导出入口
      for (const stmt of sf.statements) {
        if (hasKeyword(stmt, ts.SyntaxKind.ExportKeyword)) {
          const isDef = hasKeyword(stmt, ts.SyntaxKind.DefaultKeyword);
          const r = rangeOfNode(stmt);
          const sig = truncateSig(stmt.getText(sf));
          if (isDef) {
            const kind = ts.isFunctionDeclaration(stmt) ? 'function' : ts.isClassDeclaration(stmt) ? 'class' : 'default';
            exportMap.set('default', { name: 'default', kind, ...r, signature: sig });
            continue;
          }
          if (ts.isFunctionDeclaration(stmt) && stmt.name) {
            exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'function', ...r, signature: sig });
          } else if (ts.isClassDeclaration(stmt) && stmt.name) {
            exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'class', ...r, signature: sig });
          } else if (ts.isInterfaceDeclaration(stmt)) {
            exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'interface', ...r, signature: sig });
          } else if (ts.isTypeAliasDeclaration(stmt)) {
            exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'type', ...r, signature: sig });
          } else if (ts.isEnumDeclaration(stmt)) {
            exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'enum', ...r, signature: sig });
          } else if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name)) {
                exportMap.set(decl.name.text, { name: decl.name.text, kind: 'const', ...r, signature: sig });
              }
            }
          }
        } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
          const r = rangeOfNode(stmt);
          exportMap.set('default', { name: 'default', kind: 'default', ...r, signature: truncateSig(stmt.getText(sf)) });
        } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          const stmtRange = rangeOfNode(stmt);
          const stmtSig = truncateSig(stmt.getText(sf));
          for (const el of stmt.exportClause.elements) {
            const expName = el.name.text;
            const localName = (el.propertyName ?? el.name).text;
            const hit = !stmt.moduleSpecifier ? localDecls.get(localName) : undefined;
            exportMap.set(expName, {
              name: expName,
              kind: hit?.kind ?? (stmt.moduleSpecifier ? 'reexport' : 'export'),
              startLine: hit?.startLine ?? stmtRange.startLine,
              endLine: hit?.endLine ?? stmtRange.endLine,
              signature: hit?.signature ?? stmtSig,
            });
          }
        }
      }
    } else if (language === 'python') {
      // Python 顶层公开符号（忽略 `_` 开头内部实现）
      const pyDeclRe = /^(async\s+def|def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/;
      for (let i = 0; i < targetLines.length; i += 1) {
        const line = targetLines[i]!;
        const m = pyDeclRe.exec(line);
        if (!m) continue;
        const rawKind = m[1]!;
        const symName = m[2]!;
        if (symName.startsWith('_')) continue;
        let endIdx = i;
        for (let j = i + 1; j < targetLines.length; j += 1) {
          const nxt = targetLines[j]!;
          if (nxt.trim() === '') continue;
          if (/^\s/.test(nxt)) {
            endIdx = j;
          } else {
            break;
          }
        }
        exportMap.set(symName, {
          name: symName,
          kind: rawKind.startsWith('class') ? 'class' : 'function',
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: truncateSig(line),
        });
      }
    } else {
      // C / C++ 复用 M1 querySymbols 获取顶层符号与起止行
      const qRes = await this.querySymbols(
        workspaceRoot,
        { path: normalizedRelPath, operation: 'symbols', language: 'cpp', limit: 200 },
        effSignal,
      );
      if (qRes.status === 'ready') {
        for (const item of qRes.items) {
          if (!item.name || item.name.startsWith('~') || exportMap.has(item.name)) continue;
          const lineIdx = Math.max(0, (item.startLine ?? 1) - 1);
          const rawLine = targetLines[lineIdx] ?? item.name;
          exportMap.set(item.name, {
            name: item.name,
            kind: item.kind || 'symbol',
            startLine: item.startLine ?? 1,
            endLine: item.endLine ?? item.startLine ?? 1,
            signature: truncateSig(rawLine),
          });
        }
      }
    }

    const totalExports = exportMap.size;
    if (totalExports === 0 || importers.length === 0) {
      return {
        status: 'ready',
        path: normalizedRelPath,
        language,
        totalExports,
        importerCount: importers.length,
        unreferencedExportCount: totalExports,
        symbols: [],
      };
    }

    const refsBySymbol = new Map<string, ExternalSymbolReferenceSite[]>();
    const addSite = (symName: string, sitePath: string, line: number): void => {
      if (!exportMap.has(symName)) return;
      const list = refsBySymbol.get(symName) ?? [];
      if (!list.some(s => s.path === sitePath && s.line === line)) {
        list.push({ path: sitePath, line });
        refsBySymbol.set(symName, list);
      }
    };

    const stripTsExt = (p: string): string => p.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, '');
    const targetStem = stripTsExt(normalizedRelPath);
    const targetBarrel = targetStem.endsWith('/index') ? targetStem.slice(0, -'/index'.length) : null;
    const isPackageEntry = targetStem.endsWith('/src/index') || targetStem.endsWith('/index');

    const matchesTsSpecifier = (importerPath: string, spec: string): boolean => {
      const cleaned = spec.split('?')[0] ?? spec;
      if (cleaned.startsWith('.')) {
        const joined = stripTsExt(posix.normalize(posix.join(posix.dirname(importerPath), cleaned)));
        return joined === targetStem || (targetBarrel !== null && joined === targetBarrel);
      }
      if (!isPackageEntry) return false;
      const pkgSeg = targetStem.replace(/\/(?:src\/)?index$/, '').split('/').pop();
      return Boolean(pkgSeg && (cleaned === pkgSeg || cleaned.endsWith(`/${pkgSeg}`)));
    };

    // 扫描直接依赖该文件的外部文件，收集精确的符号级跨文件引用站点
    for (const impPath of importers) {
      const impRead = await readContinuationCurrentFile(entry.root, impPath, this.deniedPrefixes, {
        allowsRead: p => entry.boundary.isAllowedPath(p),
        signal: effSignal,
      });
      if (impRead.status !== 'ready') continue;
      const impText = Buffer.from(impRead.bytes).toString('utf8');

      if (language === 'typescript') {
        const impSf = ts.createSourceFile(impPath, impText, ts.ScriptTarget.Latest, true);
        const impLineOf = (pos: number): number => impSf.getLineAndCharacterOfPosition(pos).line + 1;
        const nsAliases = new Set<string>();

        for (const stmt of impSf.statements) {
          if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
            if (!matchesTsSpecifier(impPath, stmt.moduleSpecifier.text)) continue;
            const clause = stmt.importClause;
            if (!clause) continue;
            if (clause.name) {
              addSite('default', impPath, impLineOf(clause.name.getStart(impSf)));
            }
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                nsAliases.add(clause.namedBindings.name.text);
              } else if (ts.isNamedImports(clause.namedBindings)) {
                for (const el of clause.namedBindings.elements) {
                  const orig = (el.propertyName ?? el.name).text;
                  addSite(orig, impPath, impLineOf(el.getStart(impSf)));
                }
              }
            }
          } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
            if (!matchesTsSpecifier(impPath, stmt.moduleSpecifier.text)) continue;
            if (!stmt.exportClause) {
              const starLine = impLineOf(stmt.getStart(impSf));
              for (const expName of exportMap.keys()) {
                addSite(expName, impPath, starLine);
              }
            } else if (ts.isNamedExports(stmt.exportClause)) {
              for (const el of stmt.exportClause.elements) {
                const orig = (el.propertyName ?? el.name).text;
                addSite(orig, impPath, impLineOf(el.getStart(impSf)));
              }
            }
          }
        }

        if (nsAliases.size > 0) {
          const walkNs = (node: ts.Node): void => {
            if (
              ts.isPropertyAccessExpression(node)
              && ts.isIdentifier(node.expression)
              && nsAliases.has(node.expression.text)
            ) {
              addSite(node.name.text, impPath, impLineOf(node.name.getStart(impSf)));
            }
            ts.forEachChild(node, walkNs);
          };
          walkNs(impSf);
        }
      } else if (language === 'python') {
        const targetPyMod = normalizedRelPath.replace(/\.pyi?$/i, '').split('/').pop() ?? '';
        const impLines = impText.split(/\r?\n/);
        const fromRe = /^\s*from\s+([^\s]+)\s+import\s+(.+)$/;
        for (let i = 0; i < impLines.length; i += 1) {
          const l = impLines[i]!;
          const fm = fromRe.exec(l);
          if (fm && (!targetPyMod || fm[1]!.endsWith(targetPyMod))) {
            const specList = fm[2]!.replace(/[()]/g, '');
            if (specList.trim() === '*') {
              for (const symName of exportMap.keys()) addSite(symName, impPath, i + 1);
            } else {
              for (const part of specList.split(',')) {
                const rawName = part.trim().split(/\s+as\s+/)[0]?.trim();
                if (rawName && exportMap.has(rawName)) addSite(rawName, impPath, i + 1);
              }
            }
          } else {
            for (const symName of exportMap.keys()) {
              if (new RegExp(`\\b${symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(l)) {
                addSite(symName, impPath, i + 1);
              }
            }
          }
        }
      } else {
        const impLines = impText.split(/\r?\n/);
        for (const symName of exportMap.keys()) {
          const re = new RegExp(`\\b${symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
          for (let i = 0; i < impLines.length; i += 1) {
            const l = impLines[i]!;
            if (/^\s*#\s*include\b/.test(l)) continue;
            if (re.test(l)) {
              addSite(symName, impPath, i + 1);
              break;
            }
          }
        }
      }
    }

    const referencedSymbols: ExternalSymbolSummary[] = [];
    for (const [name, meta] of exportMap.entries()) {
      const sites = refsBySymbol.get(name);
      if (!sites || sites.length === 0) continue;
      const sortedSites = [...sites].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
      referencedSymbols.push({
        ...meta,
        refCount: sortedSites.length,
        referencedBy: sortedSites.slice(0, 12),
      });
    }

    referencedSymbols.sort((a, b) => b.refCount - a.refCount || a.startLine - b.startLine || (a.name < b.name ? -1 : 1));

    return {
      status: 'ready',
      path: normalizedRelPath,
      language,
      totalExports,
      importerCount: importers.length,
      unreferencedExportCount: Math.max(0, totalExports - referencedSymbols.length),
      symbols: referencedSymbols,
    };
  }

  /**
   * Release all cached workspace handles, clear in-memory working-set cache, and shut down resident Python / libclang analyzers.
   */
  async close(): Promise<void> {
    await this.waitForPendingProbes();
    this.workingSet.clear();
    this.lastShellTreeByWorkspace.clear();
    const closing = [...this.entries.values()].map(async entry => {
      await Promise.allSettled([entry.native.close(), entry.handle.close()]);
    });
    this.entries.clear();
    await Promise.allSettled(closing);
  }
}

export { gitBlobId } from './workspace/workspace-change-capture.js';
export { messageOf } from './contracts/error-message.js';
