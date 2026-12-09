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

/** 将 `code_symbols` 结构化结果渲染为高信噪比紧凑文本表（比原始 JSON 省 ~4–6× token，零破损截断）。 */
export function renderCodeSymbolsCompact(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value ?? '');
  const rec = value as Record<string, unknown>;
  const status = String(rec['status'] ?? 'unknown');
  const lang = String(rec['language'] ?? 'unknown');
  const op = String(rec['operation'] ?? 'symbols');
  const engine = typeof rec['engine'] === 'string' ? ` engine=${rec['engine']}` : '';
  if (status !== 'ready') {
    const reason = typeof rec['reason'] === 'string' ? ` reason=${rec['reason']}` : '';
    return `code_symbols: status=${status} lang=${lang} op=${op}${engine}${reason}`;
  }
  const items = Array.isArray(rec['items']) ? (rec['items'] as Array<Record<string, unknown>>) : [];
  const total = typeof rec['totalMatched'] === 'number' ? rec['totalMatched'] : items.length;
  const hasMore = rec['hasMore'] === true;
  const nextOffset = typeof rec['nextOffset'] === 'number' ? rec['nextOffset'] : null;
  const header = [
    `code_symbols: status=ready lang=${lang} op=${op}${engine} total=${total} shown=${items.length}`,
    rec['complete'] === false && typeof rec['coverageReason'] === 'string' ? `coverage="${rec['coverageReason']}"` : '',
    hasMore && nextOffset !== null ? `hasMore=true nextOffset=${nextOffset}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (items.length === 0) {
    return `${header}\n(no matches)`;
  }
  const lines = [header];
  for (const item of items) {
    const path = String(item['path'] ?? '');
    const startLine = Number(item['startLine'] ?? 0);
    const endLine = Number(item['endLine'] ?? startLine);
    const lineRange = endLine > startLine ? `L${startLine}-${endLine}` : `L${startLine}`;
    const symKind = String(item['symbolKind'] ?? item['kind'] ?? 'symbol');
    const name = String(item['name'] ?? item['target'] ?? '');
    lines.push(`${path}:${lineRange} ${symKind} ${name}`.trimEnd());
  }
  if (hasMore && nextOffset !== null) {
    lines.push(`(+${Math.max(0, total - items.length)} more; narrow with query/prefix or pass offset=${nextOffset})`);
  }
  return lines.join('\n');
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
      'Fast persistent symbol index for TypeScript, Python, and C/C++ (symbols, definitions, references, imports, calls). Use this FIRST during exploration to locate functions, classes, structs, exports, or call sites in 1 call instead of multi-step bash grep/find/sed scans.',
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
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Optional pagination offset (defaults to 0).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderCodeSymbolsCompact(value) }],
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
          ...(typeof args['offset'] === 'number' ? { offset: Math.max(0, args['offset']) } : {}),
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
      'Compact git diff summary against HEAD (or base_commit) with changed files and line counts. Use this before finishing edits or during review instead of verbose bash git status/diff loops.',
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
          description: 'Whether to run duplicate declaration & literal candidate detection (defaults to false for speed; set true during reuse audit).',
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
          includeDuplicates: args['include_duplicates'] === true,
        },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  return [codeSymbols, workspaceDiff];
}
