import {
  NOTE_KINDS,
  type ArchitectureFileV1,
  type ModuleFileV1,
  type NoteKindV1,
  type NoteTrustState,
} from './codec.js';
import type { KnowledgeLintOptions } from './doc-linter.js';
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
      'Record or update a structured note under .workbench/notes/ (supports in-place note_id edits, multi-hop extra_anchors, and basis_paths pointers).',
    parameters: {
      type: 'object',
      properties: {
        note_id: {
          type: 'string',
          description: 'Optional existing noteId for in-place revision/update without duplicating files.',
        },
        anchor: {
          type: 'string',
          description: 'Primary anchor: "module:<id>", "interface:<moduleId>/<interfaceId>", or "file:<relPath>".',
        },
        extra_anchors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra anchors to chain dynamic flow/link hops across modules/interfaces/files.',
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
          description: 'Optional relative source or existing repo doc paths (e.g. docs/PRD.md) supporting this note.',
        },
        trust_state: {
          type: 'string',
          enum: ['observed', 'verified'],
          description: 'Optional lightweight trust label ("observed" for frontline notes, "verified" after check).',
        },
        updated_by: {
          type: 'string',
          description: 'Optional role or agent identifier recording this update.',
        },
        supersedes: {
          type: 'string',
          description: 'Optional previous ADR noteId superseded by this decision.',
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
      const extraAnchors = Array.isArray(args['extra_anchors'])
        ? args['extra_anchors'].filter((a): a is string => typeof a === 'string')
        : [];
      const rawTrust = args['trust_state'];
      const trustState: NoteTrustState | undefined =
        rawTrust === 'observed' || rawTrust === 'verified' ? rawTrust : undefined;
      const defaultAgentTag =
        exec.agent?.preset === 'dsh-workbench-worker' || exec.agent?.id?.startsWith('worker-')
          ? 'worker'
          : exec.agent?.preset ?? exec.agent?.id;
      const updatedBy =
        typeof args['updated_by'] === 'string' && args['updated_by'].trim().length > 0
          ? args['updated_by'].trim()
          : defaultAgentTag;
      const noteId = typeof args['note_id'] === 'string' && args['note_id'].trim().length > 0 ? args['note_id'].trim() : undefined;
      const supersedes =
        typeof args['supersedes'] === 'string' && args['supersedes'].trim().length > 0 ? args['supersedes'].trim() : undefined;

      const result = await service.recordNote(root, {
        ...(noteId !== undefined ? { noteId } : {}),
        anchor: typeof args['anchor'] === 'string' ? args['anchor'] : '',
        ...(extraAnchors.length > 0 ? { extraAnchors } : {}),
        kind,
        topic: typeof args['topic'] === 'string' ? args['topic'] : '',
        conclusion: typeof args['conclusion'] === 'string' ? args['conclusion'] : '',
        body: typeof args['body'] === 'string' ? args['body'] : '',
        basisPaths,
        ...(trustState !== undefined ? { trustState } : {}),
        ...(updatedBy !== undefined ? { updatedBy } : {}),
        ...(supersedes !== undefined ? { supersedes } : {}),
      });
      return result as unknown as Record<string, unknown>;
    },
  };

  return [graphLook, graphFind, noteRecord];
}

/**
 * 仅供 Scribe（书记）使用的 `.workbench/` 园丁体检与结构化维护工具（绝不向 Worker/Reviewer 暴露）。
 */
export function createScribeMaintenanceTools(
  service: WorkbenchGraphService,
  resolveWorkspaceRoot: (exec: DshToolRunContext) => string,
): DshToolDefinition[] {
  const graphLint: DshToolDefinition = {
    name: 'graph_lint',
    description:
      'Run deterministic P0/P1/P2 Doc Linter over .workbench/ (broken anchors, missing/changed basisHashes, unowned files, module split signals).',
    parameters: {
      type: 'object',
      properties: {
        max_note_body_bytes: { type: 'integer', minimum: 256, maximum: 65536 },
        max_module_notes: { type: 'integer', minimum: 1, maximum: 100 },
        max_module_total_bytes: { type: 'integer', minimum: 512, maximum: 131072 },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const report = value as {
          severity?: string;
          triggeredRules?: string[];
          p0Broken?: { brokenAnchors?: unknown[]; missingBasisFiles?: unknown[] };
          p1Drift?: { changedBasisNotes?: unknown[]; unownedSourceFiles?: unknown[] };
          p2Hygiene?: { fragmentedModules?: unknown[]; oversizedNotes?: unknown[] };
        };
        const text = [
          `Knowledge Drift Severity: ${report.severity ?? 'unknown'}`,
          `Rules: ${(report.triggeredRules ?? []).join(', ') || '(none)'}`,
          `P0 brokenAnchors=${report.p0Broken?.brokenAnchors?.length ?? 0}, missingBasis=${report.p0Broken?.missingBasisFiles?.length ?? 0}`,
          `P1 changedBasis=${report.p1Drift?.changedBasisNotes?.length ?? 0}, unownedFiles=${report.p1Drift?.unownedSourceFiles?.length ?? 0}`,
          `P2 oversized=${report.p2Hygiene?.oversizedNotes?.length ?? 0}, fragmentedModules=${report.p2Hygiene?.fragmentedModules?.length ?? 0}`,
        ].join('\n');
        return [{ type: 'text', text }];
      },
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const opts: KnowledgeLintOptions = {
        ...(typeof args['max_note_body_bytes'] === 'number' ? { maxNoteBodyBytes: args['max_note_body_bytes'] } : {}),
        ...(typeof args['max_module_notes'] === 'number' ? { maxModuleNotes: args['max_module_notes'] } : {}),
        ...(typeof args['max_module_total_bytes'] === 'number' ? { maxModuleTotalBytes: args['max_module_total_bytes'] } : {}),
      };
      const report = await service.lintKnowledge(root, opts, exec.signal);
      return report as unknown as Record<string, unknown>;
    },
  };

  const graphMaintain: DshToolDefinition = {
    name: 'graph_maintain',
    description:
      'Perform schema-validated Scribe maintenance inside .workbench/ only (upsert_architecture, upsert_module, verify_note, archive_note).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['upsert_architecture', 'upsert_module', 'verify_note', 'archive_note'],
        },
        architecture: { type: 'object', additionalProperties: true },
        module: { type: 'object', additionalProperties: true },
        note_id: { type: 'string' },
        updated_by: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const action = args['action'];

      if (action === 'verify_note') {
        const noteId = typeof args['note_id'] === 'string' ? args['note_id'].trim() : '';
        if (!noteId) return { status: 'rejected', reason: 'note_id is required for verify_note' };
        const updatedBy =
          typeof args['updated_by'] === 'string' && args['updated_by'].trim().length > 0
            ? args['updated_by'].trim()
            : 'scribe';
        return (await service.verifyNote(root, noteId, { updatedBy })) as unknown as Record<string, unknown>;
      }

      if (action === 'archive_note') {
        const noteId = typeof args['note_id'] === 'string' ? args['note_id'].trim() : '';
        if (!noteId) return { status: 'rejected', reason: 'note_id is required for archive_note' };
        return (await service.archiveNote(root, noteId)) as unknown as Record<string, unknown>;
      }

      if (action === 'upsert_architecture') {
        const arch = args['architecture'] as Partial<ArchitectureFileV1> | undefined;
        if (!arch || typeof arch !== 'object' || !Array.isArray(arch.modules)) {
          return { status: 'rejected', reason: 'architecture.modules array is required' };
        }
        const normalized: ArchitectureFileV1 = {
          modules: arch.modules.filter((m): m is string => typeof m === 'string'),
          crossWorkspace: {
            dependsOn: Array.isArray(arch.crossWorkspace?.dependsOn) ? arch.crossWorkspace.dependsOn : [],
            contains: Array.isArray(arch.crossWorkspace?.contains) ? arch.crossWorkspace.contains : [],
          },
          ...(arch.baseline ? { baseline: arch.baseline } : {}),
        };
        const res = await service.writeArchitecture(root, normalized);
        return { status: 'updated', ...res };
      }

      if (action === 'upsert_module') {
        const mod = args['module'] as Partial<ModuleFileV1> | undefined;
        if (
          !mod
          || typeof mod !== 'object'
          || typeof mod.id !== 'string'
          || typeof mod.name !== 'string'
          || typeof mod.responsibility !== 'string'
          || !Array.isArray(mod.paths)
        ) {
          return { status: 'rejected', reason: 'module.{id,name,responsibility,paths} are required' };
        }
        const normalized: ModuleFileV1 = {
          id: mod.id,
          name: mod.name,
          responsibility: mod.responsibility,
          paths: mod.paths.filter((p): p is string => typeof p === 'string'),
          interfaces: Array.isArray(mod.interfaces) ? mod.interfaces : [],
          ...(Array.isArray(mod.contains) ? { contains: mod.contains } : {}),
          dependsOn: Array.isArray(mod.dependsOn) ? mod.dependsOn : [],
        };
        const res = await service.writeModule(root, normalized);
        return { status: 'updated', ...res };
      }

      return { status: 'rejected', reason: `unsupported action: ${String(action)}` };
    },
  };

  return [graphLint, graphMaintain];
}
