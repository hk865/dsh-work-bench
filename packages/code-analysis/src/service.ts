import { createHash } from 'node:crypto';
import { extname, resolve } from 'node:path';
import type { ArchitectureSourceSnapshotV1 } from './contracts/architecture-source.js';
import type { CoreCallContext } from './contracts/core/call-context.js';
import { messageOf } from './contracts/error-message.js';
import type { WorkspaceRef } from './contracts/ledger.js';
import { PathBoundary } from './path-boundary.js';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';
import { CppSourceIndex } from './workspace/cpp-source-index.js';
import { createNativeSingleFile, type NativeSingleFilePort, type NativeSymbolV1 } from './workspace/native-single-file.js';
import type { ProjectSourceAccess } from './workspace/project-source-snapshot.js';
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
  WorkspaceResult,
} from './workspace/ports.js';
import { UNCOMMITTED_FILES_MAX_PATHS } from './workspace/ports.js';
import { navigationItemsOf } from './workspace/single-file-syntax.js';
import { gitBlobId, pickObjectFormat, readHead, readRef } from './workspace/workspace-change-capture.js';
import { createWorkspaceAccessFactory } from './workspace/access.js';
import {
  DEFAULT_WORKSPACE_LIMITS,
  createWorkspaceTools,
  type WorkspaceToolsHandle,
} from './workspace/workspace-tools.js';

export type CodeLanguage = 'typescript' | 'python' | 'cpp';
export type SymbolOperation = 'symbols' | 'definitions' | 'references' | 'imports' | 'calls';

export type CodeAnalysisServiceOptions = {
  pythonPath?: string;
  cppLibraryPath?: string;
  unitTimeoutMs?: number;
  languageTimeoutMs?: number;
  deniedPrefixes?: readonly string[];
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
};

export type CompactSymbolHit = {
  kind: SourceHit['kind'];
  path: string;
  name?: string;
  symbolKind?: string;
  expression?: string;
  resolution?: 'resolved' | 'static_candidate' | 'unknown';
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
  declarationRanges?: { startLine: number; endLine: number }[];
  targets?: { path: string; line: number; column: number }[];
};

export type SymbolQueryResult = {
  status: 'ready' | 'unsupported' | 'rejected';
  language: CodeLanguage;
  operation: SymbolOperation;
  engine?: string;
  complete: boolean;
  totalMatched: number;
  items: CompactSymbolHit[];
  reason?: string;
};

export type FileGraphOptions = {
  prefix?: string;
};

export type FileGraphResult = WorkspaceResult<ProjectFileGraphV1>;

export type WorkspaceDiffOptions = {
  baseCommit?: string;
  prefix?: string;
  includeDuplicates?: boolean;
  maxBytes?: number;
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
  workspace: WorkspaceRef;
  boundary: PathBoundary;
  handle: WorkspaceToolsHandle;
  native: NativeSingleFilePort;
  cppIndex: CppSourceIndex;
};

const DEFAULT_DIFF_MAX_BYTES = 16 * 1024;
const PYTHON_EXTS = new Set(['.py', '.pyi']);
const CPP_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.inc', '.ipp', '.inl', '.tcc', '.def']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function detectLanguage(path?: string): CodeLanguage {
  if (!path) return 'typescript';
  const ext = extname(path).toLowerCase();
  if (PYTHON_EXTS.has(ext)) return 'python';
  if (CPP_EXTS.has(ext)) return 'cpp';
  if (TS_EXTS.has(ext)) return 'typescript';
  return 'typescript';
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
export class CodeAnalysisService {
  private readonly entries = new Map<string, WorkspaceEntry>();
  private readonly deniedPrefixes: readonly string[];

  constructor(private readonly options: CodeAnalysisServiceOptions = {}) {
    this.deniedPrefixes = options.deniedPrefixes ?? WORKSPACE_DENIED_PREFIXES;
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
    const entry: WorkspaceEntry = { root: resolvedRoot, workspace, boundary, handle, native, cppIndex };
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
  ): Promise<SymbolQueryResult> {
    let targetPaths: string[] = [];
    if (opts.path) {
      targetPaths = [opts.path];
    } else {
      const listed = await entry.boundary.listFiles(2000, { signal: ctx.signal });
      targetPaths = listed.paths
        .filter(p => (p.endsWith('.py') || p.endsWith('.pyi')))
        .filter(p => !opts.prefix || p === opts.prefix || p.startsWith(opts.prefix + '/'))
        .slice(0, 50);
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
            totalMatched: 0,
            items: [],
            reason: fileRes.reason,
          };
        }
        continue;
      }
      const lookup = await entry.native.lookup(ctx, {
        language: 'python',
        path: relPath,
        text: fileRes.value.content,
        digest: fileRes.value.digest,
        mode: 'read',
      });
      if (lookup.status === 'parsed') {
        hits.push(...nativeSymbolsToHits(relPath, lookup.symbols));
      } else if (opts.path) {
        return {
          status: lookup.status === 'unsupported' ? 'unsupported' : 'rejected',
          language: 'python',
          operation: 'symbols',
          engine: 'python-ast',
          complete: false,
          totalMatched: 0,
          items: [],
          reason: lookup.status === 'syntax_error'
            ? `Python syntax error at line ${lookup.line}: ${lookup.message}`
            : lookup.status === 'unavailable'
              ? lookup.reason
              : 'Python single-file lookup unsupported',
        };
      }
    }

    const matched = hits.filter(h => matchesSubstring(h, opts.query));
    return {
      status: 'ready',
      language: 'python',
      operation: 'symbols',
      engine: 'python-ast',
      complete: true,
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
  ): Promise<SymbolQueryResult> {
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
        totalMatched: 0,
        items: [],
        reason: fileRes.reason,
      };
    }

    let hits: CompactSymbolHit[] = [];
    let engine = language === 'typescript' ? 'typescript-syntactic' : 'libclang-single-file';
    if (language === 'typescript') {
      const nav = navigationItemsOf(relPath, fileRes.value.content);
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
          totalMatched: 0,
          items: [],
          reason: lookup.status === 'unavailable' ? lookup.reason : 'C++ single-file lookup unsupported',
        };
      }
      hits = nativeSymbolsToHits(relPath, lookup.symbols);
    }

    const matched = hits.filter(h => matchesSubstring(h, opts.query));
    return {
      status: 'ready',
      language,
      operation: 'symbols',
      engine,
      complete: true,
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
    const language = opts.language ?? detectLanguage(opts.path);
    const operation = opts.operation ?? 'symbols';
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
    const offset = Math.max(0, opts.offset ?? 0);

    if (language === 'python' && operation === 'symbols') {
      return this.queryPythonSymbolsFallback(entry, ctx, opts, limit, offset);
    }

    if (language === 'cpp') {
      const cppRes = await entry.cppIndex.query(
        {
          operation,
          ...(opts.path ? { path: opts.path } : {}),
          ...(opts.prefix ? { prefix: opts.prefix } : {}),
          ...(opts.line !== undefined ? { line: opts.line } : {}),
          ...(opts.column !== undefined ? { column: opts.column } : {}),
          offset: 0,
          limit: 200,
        },
        ctx.signal,
      );
      if (cppRes.status === 'sourced') {
        const mapped: CompactSymbolHit[] = cppRes.results.map(row => {
          const path = typeof row['path'] === 'string' ? row['path'] : (opts.path ?? '');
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
        });
        const matched = mapped.filter(hit => matchesSubstring(hit, opts.query));
        return {
          status: 'ready',
          language: 'cpp',
          operation,
          engine: cppRes.engine,
          complete: true,
          totalMatched: matched.length,
          items: matched.slice(offset, offset + limit),
        };
      }
      if (opts.path && operation === 'symbols') {
        return this.querySingleFileFallback(entry, ctx, 'cpp', opts.path, opts, limit, offset);
      }
      return {
        status: cppRes.status === 'unsupported' ? 'unsupported' : 'rejected',
        language: 'cpp',
        operation,
        complete: false,
        totalMatched: 0,
        items: [],
        reason: 'message' in cppRes ? cppRes.message : cppRes.status,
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
        return this.querySingleFileFallback(entry, ctx, language, opts.path, opts, limit, offset);
      }
      return {
        status: captureRes.code === 'unsupported' ? 'unsupported' : 'rejected',
        language,
        operation,
        complete: false,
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

      const collected: CompactSymbolHit[] = [];
      let cursor: string | null = null;
      let complete = true;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const pageRes: WorkspaceResult<SourcePage> = await entry.handle.tools.querySource(ctx, {
          capture: captureRes.value.ref,
          query: sourceQuery,
          cursor,
          limit: 100,
        });
        if (pageRes.status !== 'ready') {
          if (language === 'typescript' && opts.path && operation === 'symbols') {
            return this.querySingleFileFallback(entry, ctx, language, opts.path, opts, limit, offset);
          }
          return {
            status: pageRes.code === 'unsupported' ? 'unsupported' : 'rejected',
            language,
            operation,
            engine: captureRes.value.coverage.engine,
            complete: false,
            totalMatched: 0,
            items: [],
            reason: pageRes.reason,
          };
        }
        complete = complete && pageRes.value.complete;
        for (const item of pageRes.value.items) {
          const compact = toCompactHit(item);
          if (matchesSubstring(compact, opts.query)) {
            collected.push(compact);
          }
        }
        cursor = pageRes.value.nextCursor;
        if (cursor === null || collected.length >= offset + limit) break;
      }

      return {
        status: 'ready',
        language,
        operation,
        engine: captureRes.value.coverage.engine,
        complete,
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
    const rawChanges = comparison.changes;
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
    const duplicates = comparison.duplicates ?? null;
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
   * Release all cached workspace handles and shut down resident Python / libclang analyzers.
   */
  async close(): Promise<void> {
    const closing = [...this.entries.values()].map(async entry => {
      await Promise.allSettled([entry.native.close(), entry.handle.close()]);
    });
    this.entries.clear();
    await Promise.allSettled(closing);
  }
}

export { gitBlobId } from './workspace/workspace-change-capture.js';
export { messageOf } from './contracts/error-message.js';
