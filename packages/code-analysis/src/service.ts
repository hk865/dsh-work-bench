import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, posix, resolve } from 'node:path';
import { version as tsVersion } from 'typescript';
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
import { gitBlobId, pickObjectFormat, readHead, readRef } from './workspace/workspace-change-capture.js';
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

type WorkspaceEntry = {
  root: string;
  scopeId: string;
  workspace: WorkspaceRef;
  boundary: PathBoundary;
  handle: WorkspaceToolsHandle;
  native: NativeSingleFilePort;
  cppIndex: CppSourceIndex;
};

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
      return `ts-nav-v1:${tsVersion}:${ext}`;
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
   * Release all cached workspace handles, clear in-memory working-set cache, and shut down resident Python / libclang analyzers.
   */
  async close(): Promise<void> {
    this.workingSet.clear();
    const closing = [...this.entries.values()].map(async entry => {
      await Promise.allSettled([entry.native.close(), entry.handle.close()]);
    });
    this.entries.clear();
    await Promise.allSettled(closing);
  }
}

export { gitBlobId } from './workspace/workspace-change-capture.js';
export { messageOf } from './contracts/error-message.js';
