import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { PathBoundary } from './path-boundary.js';
import {
  CodeAnalysisService,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolSummary,
  type FileExternalSymbolsResult,
  type FreshnessMode,
} from './service.js';
import {
  createCodeAnalysisTools,
  type DshAgentLike,
  type DshToolRunContext,
} from './tools.js';
import type { CodeIndexStore } from './workspace/code-index-store.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    codeAnalysis: CodeAnalysisService;
    workbenchCodeIndexStore?: CodeIndexStore;
  }
}

export interface CodeAnalysisPluginConfig {
  pythonPath?: string;
  cppLibraryPath?: string;
  defaultWorkspaceRoot?: string;
  registerTools?: boolean;
  freshnessMode?: FreshnessMode;
  writeThrough?: boolean;
}

export const name = 'dsh-workbench-code-analysis';

export const Config = Schema.object({
  pythonPath: Schema.string().description('Optional Python 3 interpreter path for Python AST and libclang bindings.'),
  cppLibraryPath: Schema.string().description('Optional libclang shared library path (defaults to /usr/lib/llvm-18/lib/libclang.so.1).'),
  defaultWorkspaceRoot: Schema.string().description('Fallback workspace root when agent session cwd is unavailable.'),
  registerTools: Schema.boolean().default(true).description('Register flat code_symbols and workspace_diff tools on each created agent.'),
  freshnessMode: Schema.union(['cache_first', 'hybrid', 'strict']).default('hybrid').description('Index freshness strategy (defaults to hybrid).'),
  writeThrough: Schema.boolean().default(true).description('Populate LRU and SQLite index on verified hybrid/cache_first reads.'),
});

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

  // 事件失效监听独立于 registerTools，保证不挂载工具的会话修改文件或执行 shell 后也能同步标脏。
  const offResult = ctxLike.on('tools/result', (rawExec, rawResult) => {
    const exec = rawExec as { name?: unknown; arguments?: unknown; args?: unknown; agent?: DshAgentLike } | undefined;
    const result = rawResult as { isError?: unknown } | undefined;
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    const root = resolveAgentWorkspaceRootStrict(ctx, exec?.agent, config.defaultWorkspaceRoot);
    if (!root) return;

    if (toolName === 'bash' || toolName === 'pwsh') {
      // shell 即使返回非零退出码也可能已产生部分磁盘改动，统一按工作区推进失效代次。
      service.invalidateWorkspace(root);
      return;
    }

    if (FILE_WRITE_TOOL_NAMES.has(toolName) && result?.isError !== true) {
      const writtenPaths = extractWrittenPaths(exec?.arguments ?? exec?.args);
      if (writtenPaths.length === 0) {
        service.invalidateWorkspace(root);
      } else {
        for (const p of writtenPaths) {
          service.invalidatePath(root, p);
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
  CodeAnalysisService,
  gitBlobId,
  messageOf,
  type CodeAnalysisServiceOptions,
  type CodeLanguage,
  type CompactSymbolHit,
  type FileGraphOptions,
  type FileGraphResult,
  type FreshnessMode,
  type GitBlobInfo,
  type SymbolOperation,
  type SymbolQueryOptions,
  type SymbolQueryResult,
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
