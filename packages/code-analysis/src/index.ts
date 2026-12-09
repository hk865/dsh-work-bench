import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { PathBoundary } from './path-boundary.js';
import {
  CodeAnalysisService,
  type ExternalSymbolCacheStats,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolSummary,
  type FileExternalSymbolsResult,
  type FileGraphCacheStats,
  type FreshnessMode,
  type IncrementalFileGraphOptions,
} from './service.js';
import {
  createCodeAnalysisTools,
  type DshAgentLike,
  type DshToolRunContext,
} from './tools.js';
import type { CodeIndexStore } from './workspace/code-index-store.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';

export { buildMinimalPythonEnv, resolveLibclangPath, resolvePythonExecutable, resolvePythonPath } from './workspace/runtime-paths.js';
export {
  PersistentCodeSymbolIndex,
  extractCppSymbolsFast,
  extractPythonSymbolsFast,
  extractTypeScriptSymbolsFast,
  type PersistentSymbolLanguage,
} from './symbol-index.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    codeAnalysis: CodeAnalysisService;
    workbenchCodeIndexStore?: CodeIndexStore;
  }
}

export type ShellProbeMode = 'incremental' | 'eager';

export interface CodeAnalysisPluginConfig {
  pythonPath?: string;
  cppLibraryPath?: string;
  defaultWorkspaceRoot?: string;
  registerTools?: boolean;
  freshnessMode?: FreshnessMode;
  writeThrough?: boolean;
  shellProbeMode?: ShellProbeMode;
}

export const name = 'dsh-workbench-code-analysis';

export const Config = Schema.object({
  pythonPath: Schema.string().description('Optional Python 3 interpreter path (falls back to DSH_WORKBENCH_PYTHON, then python/python3 on PATH).'),
  cppLibraryPath: Schema.string().description('Optional libclang shared library path; resolved via cppLibraryPath, DSH_WORKBENCH_LIBCLANG / LIBCLANG_PATH, or platform auto-detection.'),
  defaultWorkspaceRoot: Schema.string().description('Fallback workspace root when agent session cwd is unavailable.'),
  registerTools: Schema.boolean().default(true).description('Register flat code_symbols and workspace_diff tools on each created agent.'),
  freshnessMode: Schema.union(['cache_first', 'hybrid', 'strict']).default('hybrid').description('Index freshness strategy (defaults to hybrid).'),
  writeThrough: Schema.boolean().default(true).description('Populate LRU and SQLite index on verified hybrid/cache_first reads.'),
  shellProbeMode: Schema.union(['incremental', 'eager']).default('incremental').description('Post-shell cache invalidation mode (defaults to incremental git tree diff).'),
});

const FILE_READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'cat',
]);

const WORKSPACE_CONFIG_BASENAMES = new Set([
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'compile_commands.json',
  'cmakelists.txt',
]);

function isWorkspaceConfigFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  const base = (normalized.split('/').pop() ?? '').toLowerCase();
  return WORKSPACE_CONFIG_BASENAMES.has(base);
}

const FILE_WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'multi_edit',
  'patch',
  'apply_patch',
  'delete',
  'delete_file',
  'move',
  'rename',
]);

function resolveAgentWorkspaceRootStrict(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string | null {
  const wd = (ctx as unknown as { get?: (key: string) => unknown }).get?.('workingDirectory') as
    | { get?: (session: unknown) => string | undefined }
    | undefined;
  const fromWd = agent?.session ? wd?.get?.(agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  if (fallbackRoot && fallbackRoot.length > 0) return fallbackRoot;
  return null;
}

function resolveAgentWorkspaceRoot(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string {
  return resolveAgentWorkspaceRootStrict(ctx, agent, fallbackRoot) ?? process.cwd();
}

function extractWrittenPaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'target', 'old_path', 'new_path', 'source', 'destination']) {
    if (typeof rec[key] === 'string' && rec[key].length > 0) {
      paths.push(rec[key]);
    }
  }
  if (Array.isArray(rec['paths'])) {
    for (const item of rec['paths']) {
      if (typeof item === 'string' && item.length > 0) paths.push(item);
    }
  }
  return [...new Set(paths)];
}

export function apply(ctx: Context, config: CodeAnalysisPluginConfig = {}): void {
  const ctxLike = ctx as unknown as {
    get?: (key: string) => unknown;
    on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  };
  const service = new CodeAnalysisService({
    ...(config.pythonPath ? { pythonPath: config.pythonPath } : {}),
    ...(config.cppLibraryPath ? { cppLibraryPath: config.cppLibraryPath } : {}),
    ...(config.freshnessMode ? { freshnessMode: config.freshnessMode } : {}),
    ...(config.writeThrough !== undefined ? { writeThrough: config.writeThrough } : {}),
    resolveCodeIndexStore: () => ctxLike.get?.('workbenchCodeIndexStore') as CodeIndexStore | undefined,
  });

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('codeAnalysis', service);

  const disposers: Array<() => void> = [];

  if (config.registerTools !== false) {
    const attachToolsToAgent = (agent: DshAgentLike | undefined): void => {
      if (!agent || typeof agent.ctx?.tools?.register !== 'function') return;
      const tools = createCodeAnalysisTools(
        service,
        (exec: DshToolRunContext) => resolveAgentWorkspaceRoot(ctx, exec.agent ?? agent, config.defaultWorkspaceRoot),
        agent,
      );
      for (const tool of tools) {
        agent.ctx.tools.register(tool);
      }
    };

    const existingAgents = ctxLike.get?.('agents') as
      | { list?: () => DshAgentLike[] }
      | undefined;
    for (const agent of existingAgents?.list?.() ?? []) {
      attachToolsToAgent(agent);
    }

    const offCreated = ctxLike.on('agent/created', payload => {
      attachToolsToAgent((payload as { agent?: DshAgentLike } | undefined)?.agent);
    });
    if (typeof offCreated === 'function') disposers.push(offCreated);
  }

  // M5-A: 记录 bash/pwsh 执行前的非破坏性 tree OID，以便 tools/result 时做精确增量 diff 标脏。
  // 作为 Cordis tools/pre-execute waterfall 监听者，每条分支都必须显式调用并返回 next()。
  const preShellTrees = new WeakMap<object, Promise<string | null>>();
  const offPreExec = (
    ctxLike as unknown as {
      on(event: string, listener: (exec: unknown, next?: () => unknown) => unknown): () => void;
    }
  ).on('tools/pre-execute', async (rawExec, next) => {
    const continueNext = (): unknown => (typeof next === 'function' ? next() : undefined);
    const exec = rawExec as { name?: unknown; agent?: DshAgentLike } | undefined;
    if (!exec || typeof exec !== 'object') {
      return continueNext();
    }
    const toolName = typeof exec.name === 'string' ? exec.name : '';
    if (toolName !== 'bash' && toolName !== 'pwsh') {
      return continueNext();
    }
    const root = resolveAgentWorkspaceRootStrict(ctx, exec.agent, config.defaultWorkspaceRoot);
    if (!root) {
      return continueNext();
    }
    const snapTask = service.trackBackgroundProbe(service.snapshotWorkspaceTree(root));
    preShellTrees.set(exec, snapTask);
    await snapTask.catch(() => null);
    return continueNext();
  });
  if (typeof offPreExec === 'function') disposers.push(offPreExec);

  // 事件失效监听独立于 registerTools，保证不挂载工具的会话读/写文件或执行 shell 后也能同步预热/标脏。
  const offResult = ctxLike.on('tools/result', (rawExec, rawResult) => {
    const exec = rawExec as { name?: unknown; arguments?: unknown; args?: unknown; agent?: DshAgentLike } | undefined;
    const result = rawResult as { isError?: unknown } | undefined;
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    const root = resolveAgentWorkspaceRootStrict(ctx, exec?.agent, config.defaultWorkspaceRoot);
    if (!root) return;

    if (toolName === 'bash' || toolName === 'pwsh') {
      if (config.shellProbeMode === 'eager') {
        // 显式要求急切模式时按旧语义整库失效。
        service.invalidateWorkspace(root);
        return;
      }
      const prePromise = exec && typeof exec === 'object' ? preShellTrees.get(exec) : undefined;
      void service.trackBackgroundProbe((async () => {
        const baseline = prePromise ? await prePromise.catch(() => null) : undefined;
        await service.probeDirtyPaths(root, baseline);
      })()).catch(() => {});
      return;
    }

    if (FILE_READ_TOOL_NAMES.has(toolName) && result?.isError !== true) {
      const readPaths = extractWrittenPaths(exec?.arguments ?? exec?.args);
      for (const p of readPaths) {
        service.recordFileAccess(root, { kind: 'read', path: p, toolName });
        void service.trackBackgroundProbe(service.warmPathCache(root, p)).catch(() => {});
      }
      return;
    }

    if (FILE_WRITE_TOOL_NAMES.has(toolName) && result?.isError !== true) {
      const writtenPaths = extractWrittenPaths(exec?.arguments ?? exec?.args);
      if (writtenPaths.length === 0) {
        service.invalidateWorkspace(root);
      } else {
        for (const p of writtenPaths) {
          if (isWorkspaceConfigFile(p)) {
            service.invalidateWorkspace(root);
          } else {
            service.invalidatePath(root, p);
          }
          service.recordFileAccess(root, { kind: 'write', path: p, toolName });
        }
      }
    }
  });
  if (typeof offResult === 'function') disposers.push(offResult);

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 卸载期间忽略清理异常。
      }
    }
    return service.close();
  });
}

export { PathBoundary, type PathBoundaryOptions, type BoundaryReadFile, type BoundaryBatchResult } from './path-boundary.js';
export {
  captureWorktreeTreeOid,
  cleanupWorkspaceProbeEnv,
  CodeAnalysisService,
  computeSymbolSignatureMapFromBytes,
  computeSymbolSurfaceDigest,
  diffSymbolSignatureMaps,
  getWorkspaceProbeGitEnv,
  gitBlobId,
  messageOf,
  type BashProbeDirtyResult,
  type CodeAnalysisServiceOptions,
  type CodeLanguage,
  type CompactSymbolHit,
  type ExternalSymbolCacheStats,
  type FileAccessEvent,
  type FileGraphCacheStats,
  type FileGraphOptions,
  type FileGraphResult,
  type FileSymbolSignatureMapResult,
  type FreshnessMode,
  type GitBlobInfo,
  type IncrementalFileGraphOptions,
  type SymbolOperation,
  type SymbolQueryOptions,
  type SymbolQueryResult,
  type SymbolSignatureDiff,
  type SymbolSignatureEntry,
  type WorkspaceDiffChange,
  type WorkspaceDiffOptions,
  type WorkspaceDiffResult,
} from './service.js';
export {
  createCodeAnalysisTools,
  type DshAgentLike,
  type DshContentBlock,
  type DshToolDefinition,
  type DshToolRegistryLike,
  type DshToolRunContext,
} from './tools.js';
export {
  CODE_FACTS_VERSION,
  DEFAULT_MAX_RECORD_BYTES,
  validateCodeFileFactsV1,
  type CodeFileFactsV1,
  type CodeFileIndexRecord,
  type CodeIndexCoverage,
  type CodeIndexLanguage,
  type CodeIndexStore,
} from './workspace/code-index-store.js';
export {
  WorkingSetCodeIndex,
  type WorkingSetCodeIndexOptions,
} from './workspace/working-set-index.js';
export { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';
export {
  extractQuickFileImports,
  type ExtractedImportSpecifier,
} from './external-symbols.js';
export type {
  ExternalSymbolReferenceSite,
  ExternalSymbolSummary,
  FileExternalSymbolsResult,
};
export type { ProjectFileGraphNodeV1, ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
export type {
  DuplicateCandidateV1,
  DuplicateReportV1,
  GitWorkingTreeChange,
  WorkspaceResult,
} from './workspace/ports.js';
export type {
  ArchitectureSourceMapping,
  ArchitectureSourceSnapshotV1,
} from './contracts/architecture-source.js';
