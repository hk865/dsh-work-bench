/**
 * `@dsh-workbench/code-analysis` 核心门面服务：管理工作区句柄、工作集缓存、工具驱动观测，
 * 并委托专用子模块执行符号查询、外部引用聚合、文件图与工作区 diff 分析。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extname, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import * as ts from 'typescript';

const execFileAsync = promisify(execFile);
import type { ArchitectureSourceSnapshotV1 } from './contracts/architecture-source.js';
import type { CoreCallContext } from './contracts/core/call-context.js';
import { messageOf } from './contracts/error-message.js';
import type { WorkspaceRef } from './contracts/ledger.js';
import { withinKnowledgeDirectory } from './contracts/knowledge.js';
import {
  ExternalFileFactCache,
  computeSymbolSignatureMapForWorkspace,
  diffSymbolSignatureMaps,
  listFileExternalSymbolsForWorkspace,
} from './external-symbols.js';
import {
  FileGraphLruCache,
  cloneFileGraphShallow,
  computeFileGraphWeight,
  computeWorkspaceFreshnessState,
  filterFileGraphByPrefix,
  listGitWorktreeChangedPaths,
  tryBuildIncrementalFileGraph,
} from './file-graph-cache.js';
import { PathBoundary } from './path-boundary.js';
import {
  DEFAULT_DIFF_MAX_BYTES,
  detectLanguage,
  formatDiffSummary,
  getPythonScriptDigest,
  MAX_PATH_INVALIDATION_KEYS,
  nativeSymbolsToHits,
  normalizeQueryPathArg,
  normalizeWorkspaceRelPath,
  scopeIdFor,
  truncateUtf8,
  workspaceIdFor,
  type BashProbeDirtyResult,
  type CodeAnalysisServiceOptions,
  type CodeLanguage,
  type CompactSymbolHit,
  type ExternalSymbolCacheStats,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolsHost,
  type ExternalSymbolSummary,
  type FileAccessEvent,
  type FileExternalSymbolsResult,
  type FileGraphCacheStats,
  type FileGraphOptions,
  type FileGraphResult,
  type FileSymbolSignatureMapResult,
  type FreshnessMode,
  type GitBlobInfo,
  type IncrementalFileGraphOptions,
  type SymbolOperation,
  type SymbolQueryHost,
  type SymbolQueryOptions,
  type SymbolQueryResult,
  type SymbolSignatureDiff,
  type SymbolSignatureEntry,
  type WorkspaceDiffChange,
  type WorkspaceDiffOptions,
  type WorkspaceDiffResult,
  type WorkspaceEntry,
} from './service-types.js';
import { executeSymbolQuery } from './symbol-query.js';
import { PersistentCodeSymbolIndex } from './symbol-index.js';
import {
  captureWorktreeTreeOid,
  cleanupWorkspaceProbeEnv,
  getWorkspaceProbeGitEnv,
  probeDirtyPathsCore,
} from './tree-probe.js';
import { createWorkspaceAccessFactory } from './workspace/access.js';
import { DEFAULT_MAX_RECORD_BYTES, type CodeFileIndexRecord, type CodeIndexStore } from './workspace/code-index-store.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import { CppSourceIndex } from './workspace/cpp-source-index.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';
import { createNativeSingleFile } from './workspace/native-single-file.js';
import type { ProjectSourceAccess } from './workspace/project-source-snapshot.js';
import { resolvePythonExecutable } from './workspace/runtime-paths.js';
import {
  UNCOMMITTED_FILES_MAX_PATHS,
  type DuplicateReportV1,
  type GitWorkingTreeComparison,
  type UncommittedFileV1,
  type WorkspaceFile,
  type WorkspaceResult,
} from './workspace/ports.js';
import { navigationItemsOf } from './workspace/single-file-syntax.js';
import { readSourceIdentity } from './workspace/source-identity.js';
import { WorkingSetCodeIndex } from './workspace/working-set-index.js';
import { gitBlobId, pickObjectFormat, readHead, readRef } from './workspace/workspace-change-capture.js';
import { createWorkspaceTools, DEFAULT_WORKSPACE_LIMITS, type WorkspaceToolsHandle } from './workspace/workspace-tools.js';

export {
  BASH_PROBE_MAX_INCREMENTAL_PATHS,
  DEFAULT_DIFF_MAX_BYTES,
  detectLanguage,
  formatDiffSummary,
  getPythonScriptDigest,
  mapCppRowToCompactHit,
  matchesSubstring,
  MAX_PATH_INVALIDATION_KEYS,
  nativeSymbolsToHits,
  normalizeQueryPathArg,
  normalizeWorkspaceRelPath,
  scopeIdFor,
  toCompactHit,
  TREE_CAPTURE_TIMEOUT_MS,
  truncateUtf8,
  workspaceIdFor,
  type BashProbeDirtyResult,
  type CodeAnalysisServiceOptions,
  type CodeLanguage,
  type CompactSymbolHit,
  type ExternalSymbolCacheStats,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolsHost,
  type ExternalSymbolSummary,
  type FileAccessEvent,
  type FileExternalSymbolsResult,
  type FileGraphCacheStats,
  type FileGraphOptions,
  type FileGraphResult,
  type FileSymbolSignatureMapResult,
  type FreshnessMode,
  type GitBlobInfo,
  type IncrementalFileGraphOptions,
  type SymbolOperation,
  type SymbolQueryHost,
  type SymbolQueryOptions,
  type SymbolQueryResult,
  type SymbolSignatureDiff,
  type SymbolSignatureEntry,
  type WorkspaceDiffChange,
  type WorkspaceDiffOptions,
  type WorkspaceDiffResult,
  type WorkspaceEntry,
} from './service-types.js';
export { computeSymbolSignatureMapFromBytes, computeSymbolSurfaceDigest, diffSymbolSignatureMaps } from './external-symbols.js';
export { captureWorktreeTreeOid, cleanupWorkspaceProbeEnv, getWorkspaceProbeGitEnv } from './tree-probe.js';

export class CodeAnalysisService {
  private static readonly MAX_WORKSPACE_ENTRIES = 16;
  private readonly entries = new Map<string, WorkspaceEntry>();
  private readonly pendingEntries = new Map<string, Promise<WorkspaceEntry>>();
  private closeGen = 0;
  private readonly symbolIndexes = new Map<string, PersistentCodeSymbolIndex>();
  private readonly deniedPrefixes: readonly string[];
  private readonly workingSet: WorkingSetCodeIndex;
  private readonly maxRecordBytes: number;
  // 按工作区和按路径记录失效代次，防止失效前启动的慢解析在事后回填旧缓存。
  private readonly workspaceInvalidationGen = new Map<string, number>();
  private readonly pathInvalidationGen = new Map<string, number>();
  private readonly fileGraphGen = new Map<string, number>();
  private readonly fileGraphCache = new FileGraphLruCache();
  private readonly externalFactCache: ExternalFileFactCache;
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
    this.externalFactCache = new ExternalFileFactCache({
      maxBytes: options.disableCache ? 0 : Math.min(8 * 1024 * 1024, options.cacheMaxBytes ?? 8 * 1024 * 1024),
    });
  }

  getWorkingSetStats(): { entries: number; accountedBytes: number; maxBytes: number; evictions: number } {
    return this.workingSet.stats();
  }

  getFileGraphCacheStats(): FileGraphCacheStats {
    return this.fileGraphCache.stats();
  }

  getExternalSymbolCacheStats(): ExternalSymbolCacheStats {
    return this.externalFactCache.stats();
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
    }).catch(() => {});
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
    return probeDirtyPathsCore({
      workspaceRoot,
      baselineTreeOid,
      lastShellTreeByWorkspace: this.lastShellTreeByWorkspace,
      invalidatePath: (root, path) => this.invalidatePath(root, path),
      invalidateWorkspace: root => this.invalidateWorkspace(root),
      recordShellDiff: (root, path) => {
        this.recordFileAccess(root, { kind: 'shell_diff', path, toolName: 'bash_probe' });
      },
    });
  }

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

    for (const suffix of ['', '\0blind']) {
      const entry = this.entries.get(`${resolvedRoot}${suffix}`);
      if (entry) {
        this.workingSet.invalidatePath(entry.workspace.workspaceId, entry.scopeId, normalized);
      } else if (!suffix) {
        this.workingSet.invalidateRepo(workspaceIdFor(resolvedRoot));
      }
    }
    this.bumpFileGraphGen(resolvedRoot);
  }

  /** 对整个工作区推进失效代次并清空其内存缓存（用于 bash/pwsh 等不可精确追踪路径的命令后）。 */
  invalidateWorkspace(workspaceRoot: string): void {
    const resolvedRoot = resolve(workspaceRoot);
    this.workspaceInvalidationGen.set(resolvedRoot, (this.workspaceInvalidationGen.get(resolvedRoot) ?? 0) + 1);
    const entry = this.entries.get(resolvedRoot) ?? this.entries.get(`${resolvedRoot}\0blind`);
    this.workingSet.invalidateRepo(entry ? entry.workspace.workspaceId : workspaceIdFor(resolvedRoot));
    this.bumpFileGraphGen(resolvedRoot);
  }

  private bumpFileGraphGen(resolvedRoot: string): void {
    this.fileGraphGen.set(resolvedRoot, (this.fileGraphGen.get(resolvedRoot) ?? 0) + 1);
    this.fileGraphCache.delete(resolvedRoot);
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
    // 缓存键使用解析后的绝对解释器路径：切换到不同 venv 的同名 python3 也不会误命中持久缓存。
    const pyBin = resolvePythonExecutable(this.options.pythonPath);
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

  /** 释放一个工作区入口的常驻 Python / libclang 分析器与工具句柄（切换 venv 或服务关闭时复用）。 */
  private async closeWorkspaceEntry(entry: WorkspaceEntry): Promise<void> {
    await Promise.allSettled([entry.native.close(), entry.handle.close()]);
  }

  private async ensureWorkspace(
    workspaceRoot: string,
    opts?: { excludeKnowledgeDir?: boolean },
  ): Promise<WorkspaceEntry> {
    const resolvedRoot = resolve(workspaceRoot);
    const blind = Boolean(opts?.excludeKnowledgeDir);
    const entryKey = blind ? `${resolvedRoot}\0blind` : resolvedRoot;

    const callerCloseGen = this.closeGen;
    for (;;) {
      // 每次建立/复用入口都重新解析绑定解释器：运行期 PATH 或 venv 切换必须被检测到。
      const pyExe = resolvePythonExecutable(this.options.pythonPath);
      const inflight = this.pendingEntries.get(entryKey);
      if (inflight) {
        const resolved = await inflight;
        if (
          this.closeGen !== callerCloseGen
          || (resolved.pythonExecutable === pyExe && this.entries.get(entryKey) === resolved)
        ) {
          return resolved;
        }
        continue;
      }

      const existing = this.entries.get(entryKey);
      if (existing && existing.pythonExecutable === pyExe) {
        // LRU touch
        this.entries.delete(entryKey);
        this.entries.set(entryKey, existing);
        return existing;
      }

      const startCloseGen = this.closeGen;
      const createPromise = (async (): Promise<WorkspaceEntry> => {
        if (existing) {
          // 解释器已变化：先摘除并释放旧常驻分析器，再按新解释器重建，避免旧 venv 进程继续服务新缓存键。
          this.entries.delete(entryKey);
          await this.closeWorkspaceEntry(existing);
        }

        // 独立盲审查询必须将 `.workbench` 压入底层 PathBoundary 拒绝前缀，确保遍历与读取前即彻底跳过。
        const effectiveDenied = blind ? [...new Set([...this.deniedPrefixes, '.workbench'])] : this.deniedPrefixes;
        const boundary = await PathBoundary.create(resolvedRoot, {
          deniedPrefixes: effectiveDenied,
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
              subjectKey: blind ? 'dsh-workbench-reviewer' : 'dsh-workbench',
              permissionRevision: '1',
              allowsRead: rel => boundary.isAllowedPath(rel),
            },
          }),
        });

        const sourceAnalyzers = {
          pythonPath: pyExe,
          ...(this.options.cppLibraryPath ? { cppLibraryPath: this.options.cppLibraryPath } : {}),
          ...(this.options.unitTimeoutMs !== undefined ? { unitTimeoutMs: this.options.unitTimeoutMs } : {}),
          ...(this.options.languageTimeoutMs !== undefined ? { languageTimeoutMs: this.options.languageTimeoutMs } : {}),
        };
        const handle = createWorkspaceTools({
          access,
          now: () => new Date().toISOString(),
          limits: { ...DEFAULT_WORKSPACE_LIMITS },
          sourceAnalyzers,
          deniedPrefixes: effectiveDenied,
        });
        const native = createNativeSingleFile({
          readWorkspaceFiles: handle.readWorkspaceFiles,
          sourceAnalyzers: {
            pythonPath: pyExe,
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
          pythonPath: pyExe,
          ...(this.options.cppLibraryPath ? { libraryPath: this.options.cppLibraryPath } : {}),
        });
        const entry: WorkspaceEntry = {
          root: resolvedRoot,
          scopeId: scopeIdFor(boundary.identity, effectiveDenied),
          workspace,
          boundary,
          handle,
          native,
          cppIndex,
          pythonExecutable: pyExe,
        };

        // 若创建过程中发生 close()，立即释放新入口避免孤立常驻子进程。
        if (this.closeGen !== startCloseGen) {
          await this.closeWorkspaceEntry(entry);
          return entry;
        }

        while (this.entries.size >= CodeAnalysisService.MAX_WORKSPACE_ENTRIES) {
          const oldest = this.entries.entries().next().value as [string, WorkspaceEntry] | undefined;
          if (!oldest) break;
          this.entries.delete(oldest[0]);
          await this.closeWorkspaceEntry(oldest[1]);
        }

        if (this.closeGen !== startCloseGen) {
          await this.closeWorkspaceEntry(entry);
          return entry;
        }

        const displaced = this.entries.get(entryKey);
        if (displaced && displaced !== entry) {
          this.entries.delete(entryKey);
          await this.closeWorkspaceEntry(displaced);
        }
        this.entries.set(entryKey, entry);
        return entry;
      })();

      this.pendingEntries.set(entryKey, createPromise);
      try {
        return await createPromise;
      } finally {
        if (this.pendingEntries.get(entryKey) === createPromise) {
          this.pendingEntries.delete(entryKey);
        }
      }
    }
  }

  private getPersistentSymbolIndex(
    workspaceRoot: string,
    opts?: { excludeKnowledgeDir?: boolean },
  ): PersistentCodeSymbolIndex | null {
    const resolvedRoot = resolve(workspaceRoot);
    const blind = Boolean(opts?.excludeKnowledgeDir);
    const key = blind ? `${resolvedRoot}\0blind` : resolvedRoot;
    const existing = this.symbolIndexes.get(key);
    if (existing && existing.isOpen()) {
      this.symbolIndexes.delete(key);
      this.symbolIndexes.set(key, existing);
      return existing;
    }
    const created = new PersistentCodeSymbolIndex(resolvedRoot, {
      disableDisk: blind || Boolean(this.options.disableCache),
    });
    if (this.symbolIndexes.size >= CodeAnalysisService.MAX_WORKSPACE_ENTRIES) {
      const oldest = this.symbolIndexes.entries().next().value as [string, PersistentCodeSymbolIndex] | undefined;
      if (oldest) {
        this.symbolIndexes.delete(oldest[0]);
        oldest[1].close();
      }
    }
    this.symbolIndexes.set(key, created);
    return created;
  }

  private callContext(entry: WorkspaceEntry, signal?: AbortSignal): CoreCallContext {
    return {
      projectId: entry.workspace.projectId,
      workspaceId: entry.workspace.workspaceId,
      signal: signal ?? new AbortController().signal,
    };
  }


  async querySymbols(
    workspaceRoot: string,
    opts: SymbolQueryOptions = {},
    signal?: AbortSignal,
  ): Promise<SymbolQueryResult> {
    const host: SymbolQueryHost = {
      defaultFreshnessMode: this.options.freshnessMode ?? 'hybrid',
      ensureWorkspace: (root, ensureOpts) => this.ensureWorkspace(root, ensureOpts),
      callContext: (entry, sig) => this.callContext(entry, sig),
      getPersistentSymbolIndex: (root, symOpts) => this.getPersistentSymbolIndex(root, symOpts),
      resolveCachedSingleFileSymbols: (entry, ctx, language, relPath, file, freshnessMode) =>
        this.resolveCachedSingleFileSymbols(entry, ctx, language, relPath, file, freshnessMode),
    };
    return executeSymbolQuery(host, workspaceRoot, opts, signal);
  }

  async captureFileGraph(
    workspaceRoot: string,
    opts: FileGraphOptions = {},
    signal?: AbortSignal,
  ): Promise<FileGraphResult> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    const effectiveMode = opts.freshnessMode ?? this.options.freshnessMode ?? 'hybrid';
    const canUseCache = !this.options.disableCache && effectiveMode !== 'strict';
    const genAtStart = this.fileGraphGen.get(entry.root) ?? 0;
    let currentSig: string | null = null;
    let currentHeadOid: string | null = null;
    let currentClean = false;

    if (canUseCache) {
      const cached = this.fileGraphCache.get(entry.root);
      if (cached && cached.gen === genAtStart) {
        if (effectiveMode === 'cache_first') {
          this.fileGraphCache.recordHit();
          return { status: 'ready', value: filterFileGraphByPrefix(cloneFileGraphShallow(cached.graph), opts.prefix) };
        }
        const st = await computeWorkspaceFreshnessState(entry.root, entry);
        currentSig = st.sig;
        currentHeadOid = st.headOid;
        currentClean = st.isClean;
        if (currentSig !== null && cached.freshnessSig !== null && currentSig === cached.freshnessSig) {
          this.fileGraphCache.recordHit();
          return { status: 'ready', value: filterFileGraphByPrefix(cloneFileGraphShallow(cached.graph), opts.prefix) };
        }
      } else if (effectiveMode === 'hybrid') {
        const st = await computeWorkspaceFreshnessState(entry.root, entry);
        currentSig = st.sig;
        currentHeadOid = st.headOid;
        currentClean = st.isClean;
      } else {
        // cache_first 首次冷扫时同步采样一次干净态/HEAD 供后续增量基线判断是否安全。
        const st = await computeWorkspaceFreshnessState(entry.root, entry);
        currentSig = st.sig;
        currentHeadOid = st.headOid;
        currentClean = st.isClean;
      }
      this.fileGraphCache.recordMiss();
    }

    const ctx = this.callContext(entry, signal);
    const cap = await entry.handle.tools.captureObservation(ctx, {
      workspace: entry.workspace,
      workspaceRevision: 1,
      provider: 'typescript',
    });
    if (cap.status !== 'ready') return cap;
    try {
      const graphRes = await entry.handle.tools.captureFileGraph(ctx, { capture: cap.value.ref });
      if (graphRes.status !== 'ready') return graphRes;

      if (!this.options.disableCache && (this.fileGraphGen.get(entry.root) ?? 0) === genAtStart) {
        if (!canUseCache) {
          // strict 模式强制实读，但读取完毕后同步采样 freshnessSig 回填 L1 LRU，使紧随其后的 hybrid 调用命中热缓存。
          const st = await computeWorkspaceFreshnessState(entry.root, entry);
          currentSig = st.sig;
          currentHeadOid = st.headOid;
          currentClean = st.isClean;
        }
        const evictedRoots = this.fileGraphCache.put(entry.root, {
          gen: genAtStart,
          freshnessSig: currentSig,
          headOid: currentHeadOid,
          baseClean: currentClean,
          weight: computeFileGraphWeight(graphRes.value),
          graph: graphRes.value,
        });
        for (const evicted of evictedRoots) {
          this.fileGraphGen.delete(evicted);
        }
      }

      // 始终返回浅拷贝视图，避免调用方就地修改数组污染进程内缓存。
      const safeClone = cloneFileGraphShallow(graphRes.value);
      return {
        status: 'ready',
        value: opts.prefix ? filterFileGraphByPrefix(safeClone, opts.prefix) : safeClone,
      };
    } finally {
      await entry.handle.tools.releaseCapture(ctx, cap.value.ref).catch(() => undefined);
    }
  }

  /**
   * 基于主仓 Base 文件图构建 Worktree 增量文件依赖图：
   * 先通过失效缓存取得主仓 Base 图，再按 `changedPaths`/`deletedPaths` 增量重算受影响节点出边，
   * 避免并发多 Worktree 重复全仓冷扫；触及工程配置、删除被引用目标、未知 alias 或主仓非干净基线时保守回退全仓扫描。
   */
  async captureIncrementalFileGraph(
    worktreeRoot: string,
    opts: IncrementalFileGraphOptions,
    signal?: AbortSignal,
  ): Promise<FileGraphResult> {
    const fgOpts: FileGraphOptions = opts.freshnessMode ? { freshnessMode: opts.freshnessMode } : {};
    const resolvedWt = resolve(worktreeRoot);
    const resolvedBase = resolve(opts.baseWorkspaceRoot);
    if (resolvedWt === resolvedBase) {
      return this.captureFileGraph(worktreeRoot, fgOpts, signal);
    }

    const baseRes = await this.captureFileGraph(opts.baseWorkspaceRoot, fgOpts, signal);
    if (baseRes.status !== 'ready') {
      return this.captureFileGraph(worktreeRoot, { ...fgOpts, freshnessMode: 'strict' }, signal);
    }

    const baseEntry = await this.ensureWorkspace(opts.baseWorkspaceRoot);
    const effectiveMode = opts.freshnessMode ?? this.options.freshnessMode ?? 'hybrid';
    const canUseBaseCache = !this.options.disableCache && effectiveMode !== 'strict';
    const cachedBaseRecord = canUseBaseCache ? this.fileGraphCache.get(baseEntry.root) : undefined;
    let baseClean = false;
    let baseActualHeadOid: string | null = null;
    if (cachedBaseRecord) {
      baseClean = cachedBaseRecord.baseClean;
      baseActualHeadOid = cachedBaseRecord.headOid;
    } else {
      // strict 或禁用缓存时绝不复用旧缓存记录里的 baseClean/OID；实时探测主仓干净态与实际 HEAD OID。
      const baseFreshness = await computeWorkspaceFreshnessState(baseEntry.root, baseEntry);
      baseClean = baseFreshness.isClean;
      baseActualHeadOid = baseFreshness.headOid;
    }
    const expectedBaseOid = opts.baseHeadOid?.trim();
    if (expectedBaseOid && baseActualHeadOid !== expectedBaseOid) {
      baseClean = false;
    }

    const wtEntry = await this.ensureWorkspace(worktreeRoot);
    const patched = await tryBuildIncrementalFileGraph({
      baseGraph: baseRes.value,
      baseClean,
      worktreeRoot: wtEntry.root,
      entry: wtEntry,
      deniedPrefixes: this.deniedPrefixes,
      changedPaths: opts.changedPaths,
      deletedPaths: opts.deletedPaths ?? [],
      factCache: this.externalFactCache,
      signal,
    });
    if (patched) {
      return { status: 'ready', value: patched };
    }

    return this.captureFileGraph(worktreeRoot, { ...fgOpts, freshnessMode: 'strict' }, signal);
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
   * 轻量探测 Git 工作区/Worktree 真实改动与删除路径（合并已提交未合入差异与工作树状态），
   * 默认 `diffMode: 'merge_base'`（`baseCommit...HEAD`）仅返回工作线自有改动；传 `'direct'` 则比较 `baseCommit..HEAD`。
   */
  async listWorktreeChangedPaths(
    workspaceRoot: string,
    opts: { excludeKnowledgeDir?: boolean; baseCommit?: string; diffMode?: 'merge_base' | 'direct' } = {},
  ): Promise<{ status: 'ready' | 'not_git' | 'failed'; headOid: string | null; changedPaths: string[]; deletedPaths: string[] }> {
    const entry = await this.ensureWorkspace(workspaceRoot);
    return listGitWorktreeChangedPaths(entry.root, entry, opts);
  }

  /**
   * Analyze git working-tree diff against HEAD or a specified base commit/ref, plus duplicate candidates.
   */
  async analyzeWorkspaceDiff(
    workspaceRoot: string,
    opts: WorkspaceDiffOptions = {},
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffResult> {
    const entry = await this.ensureWorkspace(workspaceRoot, { excludeKnowledgeDir: Boolean(opts.excludeKnowledgeDir) });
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
      const reason = compareRes.reason ?? '';
      const canFallbackGitSummary =
        /non-regular file|not readable UTF-8|exceeds|capacity|binary/i.test(reason);
      if (canFallbackGitSummary) {
        const fallback = await this.fallbackGitDiffSummary(entry, baseCommit, opts, maxBytes, signal);
        if (fallback) return fallback;
      }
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
   * 当仓库包含符号链接、二进制测试产物（如 `__pycache__/*.pyc`）或超大目录树导致严格全文 `compareWorkspace` 拒答时，
   * 回退到有界只读 `git diff --numstat -z` + `git status --porcelain=v1 -z`，严格遵守 `PathBoundary`、`prefix` 与盲审 `.workbench/` 隔离。
   */
  private async fallbackGitDiffSummary(
    entry: WorkspaceEntry,
    baseCommit: string,
    opts: WorkspaceDiffOptions,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<WorkspaceDiffResult | null> {
    const normPrefix = opts.prefix ? normalizeQueryPathArg(opts.prefix) : undefined;
    const isTransientNoise = (p: string): boolean => {
      const lower = p.toLowerCase();
      return (
        lower.includes('/__pycache__/')
        || lower.startsWith('__pycache__/')
        || lower.startsWith('.workbench/local/')
        || lower.endsWith('.pyc')
        || lower.endsWith('.pyo')
      );
    };
    const keepPath = (p: string): boolean => {
      if (!p || isTransientNoise(p)) return false;
      if (opts.excludeKnowledgeDir && withinKnowledgeDirectory(p)) return false;
      if (normPrefix && p !== normPrefix && !p.startsWith(`${normPrefix}/`)) return false;
      return entry.boundary.isAllowedPath(p);
    };

    try {
      const gitArgs = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotePath=false', '-c', 'diff.external='];
      const paths = normPrefix ? [normPrefix] : [];
      const gitOptions = {
        cwd: entry.root,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
        signal,
      };
      const [numstatRes, statusRes] = await Promise.all([
        execFileAsync('git', [...gitArgs, 'diff', '--numstat', '-z', baseCommit, '--', ...paths], gitOptions),
        execFileAsync('git', [...gitArgs, 'status', '--porcelain=v1', '-z', '-uall', '--', ...paths], gitOptions),
      ]);

      const lineStats = new Map<string, { added: number; deleted: number } | null>();
      const numParts = numstatRes.stdout.split('\0');
      for (let i = 0; i < numParts.length; i += 1) {
        const rec = numParts[i];
        if (!rec) continue;
        const tab1 = rec.indexOf('\t');
        const tab2 = tab1 >= 0 ? rec.indexOf('\t', tab1 + 1) : -1;
        if (tab1 < 0 || tab2 < 0) continue;
        const addStr = rec.slice(0, tab1);
        const delStr = rec.slice(tab1 + 1, tab2);
        let relPath = rec.slice(tab2 + 1);
        if (!relPath) {
          // rename format: `\0old\0new`
          relPath = numParts[i + 2] ?? '';
          i += 2;
        }
        if (!keepPath(relPath)) continue;
        const added = Number.parseInt(addStr, 10);
        const deleted = Number.parseInt(delStr, 10);
        lineStats.set(
          relPath,
          Number.isFinite(added) && Number.isFinite(deleted) ? { added, deleted } : null,
        );
      }

      const kindByPath = new Map<string, 'added' | 'modified' | 'deleted'>();
      for (const p of lineStats.keys()) {
        kindByPath.set(p, 'modified');
      }
      const statusParts = statusRes.stdout.split('\0');
      for (let i = 0; i < statusParts.length; i += 1) {
        const entryStr = statusParts[i];
        if (!entryStr || entryStr.length < 4) continue;
        const xy = entryStr.slice(0, 2);
        const relPath = entryStr.slice(3);
        if (xy.includes('R') || xy.includes('C')) {
          i += 1;
        }
        if (!keepPath(relPath)) continue;
        if (xy === '??' || xy.includes('A')) {
          kindByPath.set(relPath, 'added');
        } else if (xy.includes('D')) {
          kindByPath.set(relPath, 'deleted');
        } else {
          kindByPath.set(relPath, 'modified');
        }
      }

      const placeholderIdentity = {
        digest: '',
        digestBasis: 'raw_bytes' as const,
        sizeBytes: 0,
        mode: '100644' as const,
      };
      const changes: WorkspaceDiffChange[] = [...kindByPath.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, UNCOMMITTED_FILES_MAX_PATHS)
        .map(([path, kind]): WorkspaceDiffChange => {
          const linesProp = lineStats.has(path) ? { lines: lineStats.get(path) ?? null } : {};
          if (kind === 'added') {
            return { kind: 'added', path, after: placeholderIdentity, ...linesProp };
          }
          if (kind === 'deleted') {
            return { kind: 'deleted', path, before: placeholderIdentity, ...linesProp };
          }
          return { kind: 'modified', path, before: placeholderIdentity, after: placeholderIdentity, ...linesProp };
        });

      const { summary, truncated } = formatDiffSummary(baseCommit, changes, null, maxBytes);
      return {
        status: 'ready',
        baseCommit,
        changes,
        duplicates: null,
        summary,
        summaryTruncated: truncated,
      };
    } catch (err) {
      if (signal?.aborted || (typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')) {
        throw err;
      }
      return null;
    }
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
    opts?: {
      fileGraph?: import('./workspace/architecture-language-provider.js').ProjectFileGraphV1;
      importersByTarget?: ReadonlyMap<string, readonly string[]>;
      signal?: AbortSignal;
    },
  ): Promise<FileExternalSymbolsResult> {
    const pyExe = resolvePythonExecutable(this.options.pythonPath);
    const host: ExternalSymbolsHost = {
      deniedPrefixes: this.deniedPrefixes,
      ensureWorkspace: root => this.ensureWorkspace(root),
      captureFileGraph: (root, fgOpts, sig) => this.captureFileGraph(root, fgOpts, sig),
      querySymbols: (root, qOpts, sig) => this.querySymbols(root, qOpts, sig),
      ...(this.options.disableCache ? {} : { externalFactCache: this.externalFactCache }),
      pythonPath: pyExe,
    };
    return listFileExternalSymbolsForWorkspace(host, workspaceRoot, relPath, opts);
  }

  /**
   * 计算单文件公开导出表面声明级指纹（剥离函数体、私有成员与注释），
   * 供上层 `workbench-graph` 区分纯实现改动与破坏性声明漂移。
   */
  async computeSymbolSignatureMap(
    workspaceRoot: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<FileSymbolSignatureMapResult> {
    const pyExe = resolvePythonExecutable(this.options.pythonPath);
    return computeSymbolSignatureMapForWorkspace(
      {
        deniedPrefixes: this.deniedPrefixes,
        ensureWorkspace: root => this.ensureWorkspace(root),
        ...(this.options.disableCache ? {} : { externalFactCache: this.externalFactCache }),
        pythonPath: pyExe,
      },
      workspaceRoot,
      relPath,
      signal,
    );
  }

  /**
   * Release all cached workspace handles, clear in-memory working-set cache, and shut down resident Python / libclang analyzers.
   */
  async close(): Promise<void> {
    this.closeGen += 1;
    await this.waitForPendingProbes();
    while (this.pendingEntries.size > 0) {
      await Promise.allSettled([...this.pendingEntries.values()]);
    }
    const roots = [...new Set([...[...this.entries.values()].map(e => e.root), ...this.lastShellTreeByWorkspace.keys()])];
    this.workingSet.clear();
    this.fileGraphCache.clear();
    this.externalFactCache.clear();
    this.lastShellTreeByWorkspace.clear();
    for (const symIdx of this.symbolIndexes.values()) {
      symIdx.close();
    }
    this.symbolIndexes.clear();
    const closing = [...this.entries.values()].map(entry => this.closeWorkspaceEntry(entry));
    this.entries.clear();
    await Promise.allSettled(closing);
    await Promise.allSettled(roots.map(r => cleanupWorkspaceProbeEnv(r)));
  }
}

export { gitBlobId } from './workspace/workspace-change-capture.js';
export { messageOf } from './contracts/error-message.js';
