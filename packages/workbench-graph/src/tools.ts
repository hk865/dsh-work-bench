import { NOTE_KINDS, type NoteKindV1 } from './codec.js';
import type { WorkbenchGraphService } from './service.js';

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

export interface DshAgentLike {
  readonly id?: string;
  readonly preset?: string;
  readonly session?: {
    readonly header?: {
      readonly cwd?: string;
    };
  };
  readonly ctx: {
    readonly tools: {
      register(tool: DshToolDefinition): () => void;
    };
    readonly systemPrompt?: {
      context(spec: {
        name: string;
        order?: number;
        text: string | (() => string | Promise<string>);
      }): () => void;
    };
  };
}

/**
 * Build the 3 flat DSH tools for M2 (`graph_look`, `graph_find`, `note_record`).
 * `workspaceRoot` is captured via closure and NEVER exposed in parameters.
 */
export function createWorkbenchGraphTools(
  service: WorkbenchGraphService,
  resolveWorkspaceRoot: (exec: DshToolRunContext) => string,
): DshToolDefinition[] {
  const graphLook: DshToolDefinition = {
    name: 'graph_look',
    description:
      'Inspect formal .workbench/ architecture, a module (module:<id>), a note (note:<id>), or a file owner/notes/symbols.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Target to inspect: "architecture", "module:<id>", "note:<id>", or workspace-relative file path.',
        },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'Inspection depth (1 = metadata + notes, 2 = include module symbols summary).',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        return [{ type: 'text', text: typeof record['summary'] === 'string' ? record['summary'] : JSON.stringify(value) }];
      },
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const target = typeof args['target'] === 'string' ? args['target'] : 'architecture';
      const depth = typeof args['depth'] === 'number' ? args['depth'] : undefined;
      const result = await service.look(root, target, depth !== undefined ? { depth } : {}, exec.signal);
      return result as unknown as Record<string, unknown>;
    },
  };

  const graphFind: DshToolDefinition = {
    name: 'graph_find',
    description:
      'Search tracked .workbench/ knowledge notes (FTS5 trigram with CJK support), modules, and knowledge files.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search text (supports CJK and substring matches).',
        },
        kind: {
          type: 'string',
          enum: ['module', 'file', 'note', 'all'],
          description: 'Filter result kind (defaults to "all").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum results to return (default 20, max 50).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      const rawKind = args['kind'];
      const kind =
        rawKind === 'module' || rawKind === 'file' || rawKind === 'note' || rawKind === 'all' ? rawKind : 'all';
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 20;
      const result = await service.find(root, query, { kind, limit }, exec.signal);
      return result as unknown as Record<string, unknown>;
    },
  };

  const noteRecord: DshToolDefinition = {
    name: 'note_record',
    description:
      'Record a durable structured note under .workbench/notes/ and index it in FTS5 for future lookup.',
    parameters: {
      type: 'object',
      properties: {
        anchor: {
          type: 'string',
          description: 'Primary anchor: "module:<id>", "interface:<moduleId>/<interfaceId>", or "file:<relPath>".',
        },
        kind: {
          type: 'string',
          enum: [...NOTE_KINDS],
          description: 'Note classification (defaults to "understanding").',
        },
        topic: {
          type: 'string',
          description: 'Short note title/topic.',
        },
        conclusion: {
          type: 'string',
          description: 'One-sentence conclusion.',
        },
        body: {
          type: 'string',
          description: 'Markdown note body.',
        },
        basis_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative source paths supporting this note.',
        },
      },
      required: ['anchor', 'topic', 'conclusion', 'body'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const rawKind = args['kind'];
      const kind: NoteKindV1 =
        typeof rawKind === 'string' && (NOTE_KINDS as readonly string[]).includes(rawKind)
          ? (rawKind as NoteKindV1)
          : 'understanding';
      const basisPaths = Array.isArray(args['basis_paths'])
        ? args['basis_paths'].filter((p): p is string => typeof p === 'string')
        : [];
      const result = await service.recordNote(root, {
        anchor: typeof args['anchor'] === 'string' ? args['anchor'] : '',
        kind,
        topic: typeof args['topic'] === 'string' ? args['topic'] : '',
        conclusion: typeof args['conclusion'] === 'string' ? args['conclusion'] : '',
        body: typeof args['body'] === 'string' ? args['body'] : '',
        basisPaths,
      });
      return result as unknown as Record<string, unknown>;
    },
  };

  return [graphLook, graphFind, noteRecord];
}
