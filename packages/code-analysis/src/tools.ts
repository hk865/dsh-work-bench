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

/** 显式 preset 优先判定 Reviewer 身份，未声明 preset 时再回退到 reviewer-* 前缀。 */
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
 * 通过可信闭包解析工作区并为 Reviewer 强制 `strict` 新鲜度。工作区差异包含 `.workbench/` 契约与文档变更，供第二轮核对。
 */
export function createCodeAnalysisTools(
  service: CodeAnalysisService,
  resolveWorkspaceRoot: (exec: DshToolRunContext) => string,
  registeredAgent?: DshAgentLike,
): DshToolDefinition[] {
  const resolveReviewerPolicy = (exec: DshToolRunContext): { freshnessMode?: FreshnessMode } =>
    isReviewerAgent(exec.agent ?? registeredAgent) ? { freshnessMode: 'strict' } : {};
  const codeSymbols: DshToolDefinition = {
    name: 'code_symbols',
    description:
      '支持 TypeScript、Python、C/C++ 的快速持久化符号索引（符号、定义、引用、导入、调用）。探索阶段优先调用一次定位函数、类、结构体或调用点，替代多轮 bash grep/find/sed 盲扫。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '可选工作区相对文件路径（如 src/app.ts），省略时自动推断语言。',
        },
        prefix: {
          type: 'string',
          description: '可选目录前缀过滤（如 src/core）。',
        },
        language: {
          type: 'string',
          enum: ['typescript', 'python', 'cpp'],
          description: '可选显式指定语言。',
        },
        query: {
          type: 'string',
          description: '可选不区分大小写的符号名、类型或路径子串过滤。',
        },
        operation: {
          type: 'string',
          enum: ['symbols', 'definitions', 'references', 'imports', 'calls'],
          description: '语义查询类型（默认 symbols）。',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: '1-based 行号（definitions/references 必填）。',
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: '1-based UTF-16 列号（definitions/references 必填）。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最大返回条数（默认 50，上限 200）。',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: '可选分页偏移量（默认 0）。',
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
          ...resolveReviewerPolicy(exec),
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
      '相对 HEAD（或 base_commit）输出精简 Git 改动摘要、变更文件列表与行数统计。交卷前或审阅时优先调用，替代冗长 bash git status/diff 循环。',
    parameters: {
      type: 'object',
      properties: {
        base_commit: {
          type: 'string',
          description: '可选 Git commit OID 或引用（默认 HEAD）。',
        },
        prefix: {
          type: 'string',
          description: '可选目录前缀，限定差异与重复扫描范围。',
        },
        include_duplicates: {
          type: 'boolean',
          description: '是否同时执行重复声明与字面量候选扫描（默认 false 以提速，复用审计时置 true）。',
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
      const prefix = typeof args['prefix'] === 'string' && args['prefix'].trim().length > 0
        ? args['prefix'].trim()
        : undefined;
      const result = await service.analyzeWorkspaceDiff(
        root,
        {
          ...(typeof args['base_commit'] === 'string' ? { baseCommit: args['base_commit'] } : {}),
          ...(prefix ? { prefix } : {}),
          ...resolveReviewerPolicy(exec),
          includeDuplicates: args['include_duplicates'] === true,
        },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  return [codeSymbols, workspaceDiff];
}
