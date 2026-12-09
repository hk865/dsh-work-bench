import type {
  CodeAnalysisService,
  CodeLanguage,
  FreshnessMode,
  SymbolOperation,
} from './service.js';

export type DshContentBlock = {
  type: 'text';
  text: string;
};

export interface DshToolRunContext {
  readonly signal: AbortSignal;
  readonly agent?: DshAgentLike;
}

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): DshContentBlock[];
  };
  execute(args: Record<string, unknown>, exec: DshToolRunContext): Promise<Record<string, unknown>>;
}

export interface DshToolRegistryLike {
  register(tool: DshToolDefinition): () => void;
}

export interface DshAgentLike {
  readonly id?: string;
  readonly preset?: string;
  readonly session?: {
    readonly header?: {
      readonly cwd?: string;
    };
  };
  readonly ctx: {
    readonly tools: DshToolRegistryLike;
  };
}

/** 显式 preset 优先判定是否为独立盲审 Reviewer，未声明 preset 时再回退到 reviewer-* 前缀。 */
function isReviewerAgent(agent?: DshAgentLike): boolean {
  if (typeof agent?.preset === 'string' && agent.preset.trim().length > 0) {
    return agent.preset.trim() === 'dsh-workbench-reviewer';
  }
  return typeof agent?.id === 'string' && agent.id.startsWith('reviewer-');
}

/**
 * 为指定 Agent 作用域创建 2 个扁平 DSH 工具（`code_symbols` 与 `workspace_diff`）。
 * `workspaceRoot`、审阅者强制 `strict` 策略与 `.workbench/` 隔离均通过可信闭包注入，绝不暴露给模型参数。
 */
export function createCodeAnalysisTools(
  service: CodeAnalysisService,
  resolveWorkspaceRoot: (exec: DshToolRunContext) => string,
  registeredAgent?: DshAgentLike,
): DshToolDefinition[] {
  const resolveReviewerPolicy = (exec: DshToolRunContext): { freshnessMode?: FreshnessMode; excludeKnowledgeDir?: true } =>
    isReviewerAgent(exec.agent ?? registeredAgent)
      ? { freshnessMode: 'strict', excludeKnowledgeDir: true }
      : {};
  const codeSymbols: DshToolDefinition = {
    name: 'code_symbols',
    description:
      'Fast indexed AST/symbol lookup across TypeScript, Python, and C++ (symbols, definitions, references, imports, calls). Prefer this over repeated bash grep/sed scans when locating functions, classes, exports, or call sites.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional workspace-relative file path (e.g. src/app.ts). Language is inferred if omitted.',
        },
        prefix: {
          type: 'string',
          description: 'Optional workspace-relative directory prefix filter (e.g. src/core).',
        },
        language: {
          type: 'string',
          enum: ['typescript', 'python', 'cpp'],
          description: 'Optional explicit language override.',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter over symbol name, kind, or path.',
        },
        operation: {
          type: 'string',
          enum: ['symbols', 'definitions', 'references', 'imports', 'calls'],
          description: 'Semantic query kind (defaults to symbols).',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'One-based line number (required for definitions/references).',
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: 'One-based UTF-16 column (required for definitions/references).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum matched items to return (default 50, max 200).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const language =
        args['language'] === 'typescript' || args['language'] === 'python' || args['language'] === 'cpp'
          ? (args['language'] as CodeLanguage)
          : undefined;
      const operation =
        args['operation'] === 'symbols'
        || args['operation'] === 'definitions'
        || args['operation'] === 'references'
        || args['operation'] === 'imports'
        || args['operation'] === 'calls'
          ? (args['operation'] as SymbolOperation)
          : undefined;
      const { freshnessMode, excludeKnowledgeDir } = resolveReviewerPolicy(exec);
      const result = await service.querySymbols(
        root,
        {
          ...(typeof args['path'] === 'string' ? { path: args['path'] } : {}),
          ...(typeof args['prefix'] === 'string' ? { prefix: args['prefix'] } : {}),
          ...(language ? { language } : {}),
          ...(typeof args['query'] === 'string' ? { query: args['query'] } : {}),
          ...(operation ? { operation } : {}),
          ...(typeof args['line'] === 'number' ? { line: args['line'] } : {}),
          ...(typeof args['column'] === 'number' ? { column: args['column'] } : {}),
          ...(freshnessMode ? { freshnessMode } : {}),
          ...(excludeKnowledgeDir ? { excludeKnowledgeDir: true } : {}),
          limit: typeof args['limit'] === 'number' ? Math.min(Math.max(1, args['limit']), 200) : 50,
        },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  const workspaceDiff: DshToolDefinition = {
    name: 'workspace_diff',
    description:
      'Compact working-tree diff summary against HEAD (or base_commit) with changed files, line counts, and duplicate declaration/literal candidates. Prefer this over verbose bash git-diff/status loops for quick change and reuse review.',
    parameters: {
      type: 'object',
      properties: {
        base_commit: {
          type: 'string',
          description: 'Optional git commit OID or ref (defaults to HEAD).',
        },
        prefix: {
          type: 'string',
          description: 'Optional workspace-relative directory prefix to scope diff and duplicate scanning.',
        },
        include_duplicates: {
          type: 'boolean',
          description: 'Whether to run duplicate declaration & literal candidate detection (defaults to true).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const text = typeof record['summary'] === 'string' ? record['summary'] : JSON.stringify(value);
        return [{ type: 'text', text }];
      },
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const { freshnessMode, excludeKnowledgeDir } = resolveReviewerPolicy(exec);
      const prefix = typeof args['prefix'] === 'string' && args['prefix'].trim().length > 0
        ? args['prefix'].trim()
        : undefined;
      const result = await service.analyzeWorkspaceDiff(
        root,
        {
          ...(typeof args['base_commit'] === 'string' ? { baseCommit: args['base_commit'] } : {}),
          ...(prefix ? { prefix } : {}),
          ...(freshnessMode ? { freshnessMode } : {}),
          ...(excludeKnowledgeDir ? { excludeKnowledgeDir: true } : {}),
          includeDuplicates: args['include_duplicates'] !== false,
        },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  return [codeSymbols, workspaceDiff];
}
