/**
 * 多语言（TypeScript / Python / C++）符号、定义、引用、导入与调用查询实现。
 */
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { CoreCallContext } from './contracts/core/call-context.js';
import { messageOf } from './contracts/error-message.js';
import { withinKnowledgeDirectory } from './contracts/knowledge.js';
import { extractCppSymbolsFast, type PersistentSymbolLanguage } from './symbol-index.js';
import type { CompactSymbolHit } from './workspace/code-index-store.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import type { SourcePage, SourceProvider, SourceQuery, WorkspaceResult } from './workspace/ports.js';
import { DEFAULT_WORKSPACE_LIMITS } from './workspace/workspace-tools.js';
import {
  CPP_EXTS,
  detectLanguage,
  mapCppRowToCompactHit,
  matchesSubstring,
  nativeSymbolsToHits,
  normalizeQueryPathArg,
  PYTHON_EXTS,
  toCompactHit,
  TS_EXTS,
  type CodeLanguage,
  type FreshnessMode,
  type SymbolQueryHost,
  type SymbolQueryOptions,
  type SymbolQueryResult,
  type WorkspaceEntry,
} from './service-types.js';

async function queryPythonSymbolsFallback(
    host: SymbolQueryHost,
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
      const resolved = await host.resolveCachedSingleFileSymbols(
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

async function querySingleFileFallback(
    host: SymbolQueryHost,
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
      const resolved = await host.resolveCachedSingleFileSymbols(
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
      const isCuda = /\.cuh?$/i.test(relPath);
      const lookup = isCuda
        ? null
        : await entry.native.lookup(ctx, {
            language: 'cpp',
            path: relPath,
            text: fileRes.value.content,
            digest: fileRes.value.digest,
            mode: 'read',
          });
      if (lookup?.status !== 'parsed') {
        const fastSymbols = extractCppSymbolsFast(relPath, fileRes.value.content);
        const fastHits: CompactSymbolHit[] = fastSymbols.map(s => ({
          kind: 'symbol',
          path: relPath,
          startLine: s.line,
          startColumn: s.column,
          endLine: s.endLine,
          endColumn: s.endColumn,
          name: s.name,
          symbolKind: s.kind,
          ...(s.signature !== undefined ? { signature: s.signature } : {}),
        }));
        const fastMatched = fastHits.filter(h => matchesSubstring(h, opts.query));
        const fastHasMore = offset + limit < fastMatched.length;
        return {
          status: 'ready',
          language: 'cpp',
          operation: 'symbols',
          engine: 'cpp-syntactic',
          complete: true,
          hasMore: fastHasMore,
          nextOffset: fastHasMore ? offset + limit : null,
          exact: false,
          totalMatched: fastMatched.length,
          items: fastMatched.slice(offset, offset + limit),
        };
      }
      exact = lookup.exact;
      hits = nativeSymbolsToHits(relPath, lookup.symbols, language);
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

function isIgnoredPersistentPath(p: string): boolean {
  return (
    p.includes('/node_modules/')
    || p.startsWith('node_modules/')
    || p.includes('/dist/')
    || p.startsWith('dist/')
    || p.includes('/build/')
    || p.startsWith('build/')
    || p.includes('/.venv/')
    || p.startsWith('.venv/')
    || p.includes('/__pycache__/')
    || p.startsWith('__pycache__/')
    || p.includes('/vendor/')
    || p.startsWith('vendor/')
  );
}

async function queryPersistentMultiFileSymbols(
  host: SymbolQueryHost,
  entry: WorkspaceEntry,
  ctx: CoreCallContext,
  language: PersistentSymbolLanguage,
  opts: SymbolQueryOptions,
  limit: number,
  offset: number,
): Promise<SymbolQueryResult | null> {
  if (!host.getPersistentSymbolIndex) return null;
  const symIndex = host.getPersistentSymbolIndex(entry.root, {
    excludeKnowledgeDir: Boolean(opts.excludeKnowledgeDir),
  });
  if (!symIndex || !symIndex.isOpen()) return null;

  const exts = language === 'typescript' ? TS_EXTS : language === 'python' ? PYTHON_EXTS : CPP_EXTS;
  const listed = await entry.boundary.listFiles(50_000, { signal: ctx.signal });
  const normPrefix = opts.prefix ? normalizeQueryPathArg(opts.prefix) : undefined;
  const candidatePaths = listed.paths.filter(p => {
    const ext = posix.extname(p).toLowerCase();
    if (!exts.has(ext)) return false;
    if (isIgnoredPersistentPath(p)) return false;
    if (opts.excludeKnowledgeDir && withinKnowledgeDirectory(p)) return false;
    if (normPrefix && p !== normPrefix && !p.startsWith(`${normPrefix}/`)) return false;
    return true;
  });
  const scopeKey = `${entry.root}\0${opts.excludeKnowledgeDir ? 'blind' : 'full'}`;
  const indexed = await symIndex.syncAndQuery({
    workspaceRoot: entry.root,
    scopeKey,
    language,
    candidatePaths,
    fullInventory: !listed.truncated,
    readFileSafe: async (relPath, maxBytes) => {
      try {
        const f = await entry.boundary.read(relPath, maxBytes);
        return { content: f.content, revision: f.revision, byteLength: f.byteLength };
      } catch {
        return null;
      }
    },
    ...(normPrefix ? { prefix: normPrefix } : {}),
    ...(opts.query ? { query: opts.query } : {}),
    limit,
    offset,
    signal: ctx.signal,
  });
  return {
    status: 'ready',
    language,
    operation: 'symbols',
    engine: `${language}-persistent-index`,
    complete: !listed.truncated,
    hasMore: indexed.hasMore,
    nextOffset: indexed.nextOffset,
    ...(listed.truncated ? { coverageReason: 'workspace file inventory truncated at 50000 files' } : {}),
    totalMatched: indexed.totalMatched,
    items: indexed.items,
  };
}

export async function executeSymbolQuery(
    host: SymbolQueryHost,
    workspaceRoot: string,
    opts: SymbolQueryOptions = {},
    signal?: AbortSignal,
  ): Promise<SymbolQueryResult> {
    const entry = await host.ensureWorkspace(workspaceRoot, { excludeKnowledgeDir: Boolean(opts.excludeKnowledgeDir) });
    const ctx = host.callContext(entry, signal);
    const detectedLanguage = opts.language ?? detectLanguage(opts.path);
    const operation = opts.operation ?? 'symbols';
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
    const offset = Math.max(0, opts.offset ?? 0);
    const freshnessMode: FreshnessMode = opts.freshnessMode ?? host.defaultFreshnessMode;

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

    // 多文件 TS / Python 符号查询优先走持久化内容寻址符号索引（毫秒级 100% 召回，彻底消除 50 文件截断与冷建 LanguageService 拒答）。
    if (operation === 'symbols' && !opts.path && (language === 'typescript' || language === 'python')) {
      const persistent = await queryPersistentMultiFileSymbols(host, entry, ctx, language, opts, limit, offset);
      if (persistent) return persistent;
    }

    // 无 compile_commands.json 的 C/C++ 仓库同样走持久化内容寻址符号索引，避免 libclang 报错不可用。
    if (
      operation === 'symbols'
      && !opts.path
      && language === 'cpp'
      && !existsSync(join(entry.root, 'compile_commands.json'))
    ) {
      const persistent = await queryPersistentMultiFileSymbols(host, entry, ctx, 'cpp', opts, limit, offset);
      if (persistent) return persistent;
    }

    if (language === 'python' && operation === 'symbols') {
      return queryPythonSymbolsFallback(host, entry, ctx, opts, limit, offset, freshnessMode);
    }

    // 单文件语法/常驻快路径：优先于项目级 capture 与 cppIndex 启动。
    if (operation === 'symbols' && opts.path) {
      if (language === 'typescript') {
        return querySingleFileFallback(host, entry, ctx, 'typescript', opts.path, opts, limit, offset, freshnessMode);
      }
      if (language === 'cpp') {
        const singleRes = await querySingleFileFallback(host, entry, ctx, 'cpp', opts.path, opts, limit, offset, freshnessMode);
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
        return querySingleFileFallback(host, entry, ctx, language, opts.path, opts, limit, offset, freshnessMode);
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
            return querySingleFileFallback(host, entry, ctx, language, opts.path, opts, limit, offset, freshnessMode);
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
