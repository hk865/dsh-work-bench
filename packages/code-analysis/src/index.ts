import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { PathBoundary } from './path-boundary.js';
import { CodeAnalysisService } from './service.js';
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
}

export const name = 'dsh-workbench-code-analysis';

export const Config = Schema.object({
  pythonPath: Schema.string().description('Optional Python 3 interpreter path for Python AST and libclang bindings.'),
  cppLibraryPath: Schema.string().description('Optional libclang shared library path (defaults to /usr/lib/llvm-18/lib/libclang.so.1).'),
  defaultWorkspaceRoot: Schema.string().description('Fallback workspace root when agent session cwd is unavailable.'),
  registerTools: Schema.boolean().default(true).description('Register flat code_symbols and workspace_diff tools on each created agent.'),
});

function resolveAgentWorkspaceRoot(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string {
  const wd = (ctx as unknown as { get?: (key: string) => unknown }).get?.('workingDirectory') as
    | { get?: (session: unknown) => string | undefined }
    | undefined;
  const fromWd = agent?.session ? wd?.get?.(agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  if (fallbackRoot && fallbackRoot.length > 0) return fallbackRoot;
  return process.cwd();
}

export function apply(ctx: Context, config: CodeAnalysisPluginConfig = {}): void {
  const ctxLike = ctx as unknown as { get?: (key: string) => unknown };
  const service = new CodeAnalysisService({
    ...(config.pythonPath ? { pythonPath: config.pythonPath } : {}),
    ...(config.cppLibraryPath ? { cppLibraryPath: config.cppLibraryPath } : {}),
    resolveCodeIndexStore: () => ctxLike.get?.('workbenchCodeIndexStore') as CodeIndexStore | undefined,
  });

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('codeAnalysis', service);
  ctx.effect(() => () => service.close());

  if (config.registerTools !== false) {
    const attachToolsToAgent = (agent: DshAgentLike | undefined): void => {
      if (!agent || typeof agent.ctx?.tools?.register !== 'function') return;
      const tools = createCodeAnalysisTools(
        service,
        (exec: DshToolRunContext) => resolveAgentWorkspaceRoot(ctx, exec.agent ?? agent, config.defaultWorkspaceRoot),
      );
      for (const tool of tools) {
        agent.ctx.tools.register(tool);
      }
    };

    const existingAgents = (ctx as unknown as { get?: (key: string) => unknown }).get?.('agents') as
      | { list?: () => DshAgentLike[] }
      | undefined;
    for (const agent of existingAgents?.list?.() ?? []) {
      attachToolsToAgent(agent);
    }

    (ctx as unknown as { on(event: string, listener: (payload: { agent?: DshAgentLike }) => void): () => void }).on(
      'agent/created',
      payload => {
        attachToolsToAgent(payload?.agent);
      },
    );
  }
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
