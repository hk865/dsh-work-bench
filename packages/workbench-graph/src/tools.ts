import {
  NOTE_KINDS,
  decodeArchitectureFile,
  decodeModuleFile,
  normalizeAndValidateFlowSteps,
  type ArchitectureFileV1,
  type ModuleFileV1,
  type NoteBasisPolicy,
  type NoteFlowStepV1,
  type NoteKindV1,
  type NoteTrustState,
} from './codec.js';
import type { KnowledgeDriftReport, KnowledgeLintOptions } from './doc-linter.js';
import { TRUSTED_VERIFIER_ROLES } from './note-helpers.js';
import type { GraphFindFormat, GraphLookView, GraphTreeDirection } from './service-types.js';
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
  readonly lineRef?: string;
  readonly session?: {
    readonly header?: {
      readonly cwd?: string;
      readonly lineRef?: string;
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
        interpolate?: boolean;
        text: string | (() => string);
      }): () => void;
    };
  };
}

export interface GraphToolBindingOptions {
  readonly actorRole?: string;
  readonly resolveLineRef?: (exec: DshToolRunContext) => string | undefined;
}

export const SECRETARY_ALLOWED_NOTE_KINDS: ReadonlySet<NoteKindV1> = new Set<NoteKindV1>(['decision', 'preference', 'open_question', 'tradeoff', 'convention']);

const PRESET_TO_ACTOR_ROLE = new Map<string, string>([
  ['dsh-workbench-reviewer', 'reviewer'],
  ['dsh-workbench-worker', 'worker'],
  ['dsh-workbench-scribe', 'scribe'],
  ['dsh-workbench-secretary', 'secretary'],
  ['dsh-workbench-advisor', 'advisor'],
]);

/**
 * Build the 3 flat DSH tools for M2 (`graph_look`, `graph_find`, `note_record`).
 * `workspaceRoot` and `actorRole` are captured via closure and NEVER exposed in parameters.
 */
export function createWorkbenchGraphTools(
  service: WorkbenchGraphService,
  resolveWorkspaceRoot: (exec: DshToolRunContext) => string,
  options: GraphToolBindingOptions = {},
): DshToolDefinition[] {
  const graphLook: DshToolDefinition = {
    name: 'graph_look',
    description:
      '查看 .workbench/ 正式架构图、模块文档与拓扑树（module:<id>）、业务流追踪（trace:<flowId>）、单条笔记（note:<id>）或文件归属/笔记/符号。当工作区存在 .workbench/ 时，开工前优先调用以核对模块边界与契约。',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '查看目标："architecture"、"module:<id>"、"note:<id>"、"trace:<flowId>" 或相对工作区的文件路径。',
        },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: '查看深度（1 = 元信息与 1 层笔记/拓扑，2 = 含模块符号或 2 层拓扑）。',
        },
        view: {
          type: 'string',
          enum: ['doc', 'tree', 'trace'],
          description: '可选视图："doc"（默认文档）、"tree"（邻居拓扑）或 "trace"（流程步骤）。',
        },
        direction: {
          type: 'string',
          enum: ['downstream', 'upstream'],
          description: 'view="tree" 时的遍历方向（默认 "downstream"）。',
        },
        cursor: {
          type: 'string',
          description: '上一页模块文档返回的分页游标。',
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
      const lineRef = options.resolveLineRef?.(exec);
      const target = typeof args['target'] === 'string' ? args['target'] : 'architecture';
      const depth = typeof args['depth'] === 'number' ? args['depth'] : undefined;
      const rawView = args['view'];
      const view: GraphLookView | undefined =
        rawView === 'doc' || rawView === 'tree' || rawView === 'trace' ? rawView : undefined;
      const rawDirection = args['direction'];
      const direction: GraphTreeDirection | undefined =
        rawDirection === 'downstream' || rawDirection === 'upstream' ? rawDirection : undefined;
      const cursor = typeof args['cursor'] === 'string' && args['cursor'].trim().length > 0 ? args['cursor'].trim() : undefined;
      const result = await service.look(
        root,
        target,
        {
          ...(depth !== undefined ? { depth } : {}),
          ...(view !== undefined ? { view } : {}),
          ...(direction !== undefined ? { direction } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(lineRef ? { lineRef } : {}),
        },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  const graphFind: DshToolDefinition = {
    name: 'graph_find',
    description:
      '在 .workbench/ 知识笔记（支持中文与英文）、模块与决策中快速检索（自动识别 supersedes 替代链）。存在 .workbench/ 时开工前优先调用，核对现行契约与历史坑点。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（支持中文与子串匹配）。',
        },
        kind: {
          type: 'string',
          enum: ['module', 'file', 'note', 'all'],
          description: '按类型过滤结果（默认 "all"）。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '最大返回条数（默认 20，上限 50）。',
        },
        format: {
          type: 'string',
          enum: ['md', 'json'],
          description: '输出格式（默认 "json"，可选 "md" 输出精简卡片）。',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => {
        const argRec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
        const valRec = value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
        if (argRec?.['format'] === 'md' && typeof valRec?.['markdown'] === 'string') {
          return [{ type: 'text', text: valRec['markdown'] }];
        }
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const lineRef = options.resolveLineRef?.(exec);
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      const rawKind = args['kind'];
      const kind =
        rawKind === 'module' || rawKind === 'file' || rawKind === 'note' || rawKind === 'all' ? rawKind : 'all';
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 20;
      const format: GraphFindFormat | undefined =
        args['format'] === 'md' || args['format'] === 'json' ? args['format'] : undefined;
      const result = await service.find(
        root,
        query,
        { kind, limit, ...(format ? { format } : {}), ...(lineRef ? { lineRef } : {}) },
        exec.signal,
      );
      return result as unknown as Record<string, unknown>;
    },
  };

  const noteRecord: DshToolDefinition = {
    name: 'note_record',
    description:
      '在 .workbench/notes/ 下新建或原地修订结构化中文笔记（支持 note_id 原地更新、supersedes 替代链、extra_anchors 与 basis_paths）。当契约变化或验证出非显而易见坑点时在收尾记录。',
    parameters: {
      type: 'object',
      properties: {
        note_id: {
          type: 'string',
          description: '可选既有 noteId，传入后原地修订不产生重复文件。',
        },
        anchor: {
          type: 'string',
          description: '主锚点："module:<id>"、"interface:<moduleId>/<interfaceId>" 或 "file:<relPath>"。',
        },
        extra_anchors: {
          type: 'array',
          items: { type: 'string' },
          description: '可选附加锚点，用于串联跨模块语义联系（link）或流程（flow）。',
        },
        kind: {
          type: 'string',
          enum: [...NOTE_KINDS],
          description: '笔记分类（秘书默认 "decision"，其余角色默认 "understanding"）。',
        },
        topic: {
          type: 'string',
          description: '简短笔记标题（默认使用中文）。',
        },
        conclusion: {
          type: 'string',
          description: '一句话核心结论（默认使用中文）。',
        },
        body: {
          type: 'string',
          description: 'Markdown 正文（默认使用中文，写动机、边界与坑点，不逐行复述源码）。',
        },
        basis_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '可选支撑该笔记的相对源码或文档路径（如 src/mini_vcs.cpp）。',
        },
        trust_state: {
          type: 'string',
          enum: ['observed', 'verified'],
          description: '可信度标签：默认 "observed"（仅书记或人工角色可写入 "verified"）。',
        },
        updated_by: {
          type: 'string',
          description: '可选记录者角色或 Agent 标识。',
        },
        supersedes: {
          type: 'string',
          description: '可选被本条新决策替代的旧笔记 noteId。',
        },
        doc_order: {
          type: 'integer',
          minimum: 0,
          description: '可选模块文档排序索引（非负整数）。',
        },
        basis_policy: {
          type: 'string',
          enum: ['content', 'export-contract'],
          description: '可选漂移校验策略（默认 "content"，"export-contract" 仅校验导出签名）。',
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              via: { type: 'string' },
              label: { type: 'string' },
            },
            required: ['via'],
            additionalProperties: false,
          },
          description: 'kind="flow" 时可选的有序流程步骤。',
        },
        expected_write_rev: {
          type: 'integer',
          minimum: 1,
          description: '修订既有笔记时可选的 SQLite write_rev 乐观锁版本号。',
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
      // 仅采信显式绑定 options.actorRole 或已知平台 preset 映射，绝不回退到任意 agent.id / 未知 preset。
      const boundRole =
        options.actorRole?.trim()
        || (exec.agent?.preset ? PRESET_TO_ACTOR_ROLE.get(exec.agent.preset) : undefined);
      const effectiveRole = boundRole ?? 'unknown';
      if (effectiveRole === 'reviewer') {
        return { status: 'rejected', reason: 'role "reviewer" is read-only and cannot invoke note_record' };
      }

      const root = resolveWorkspaceRoot(exec);
      const rawKind = args['kind'];
      let kind: NoteKindV1 | undefined;
      if (rawKind !== undefined) {
        if (typeof rawKind !== 'string' || !(NOTE_KINDS as readonly string[]).includes(rawKind)) {
          return { status: 'rejected', reason: `invalid kind: ${String(rawKind)}` };
        }
        kind = rawKind as NoteKindV1;
      }
      if (effectiveRole === 'secretary') {
        kind ??= 'decision';
        if (!SECRETARY_ALLOWED_NOTE_KINDS.has(kind)) {
          return {
            status: 'rejected',
            reason: 'role "secretary" may only record human-alignment note kinds (decision, preference, open_question, tradeoff, convention)',
          };
        }
      }

      // 严格区分“缺省未传”与“显式传 []”，避免局部修订误清空既有 basis_paths / extra_anchors。
      let basisPaths: string[] | undefined;
      if (Object.hasOwn(args, 'basis_paths') && args['basis_paths'] !== undefined) {
        if (!Array.isArray(args['basis_paths']) || !args['basis_paths'].every(p => typeof p === 'string')) {
          return { status: 'rejected', reason: 'basis_paths must be an array of relative path strings' };
        }
        basisPaths = [...args['basis_paths']];
      }

      let extraAnchors: string[] | undefined;
      if (Object.hasOwn(args, 'extra_anchors') && args['extra_anchors'] !== undefined) {
        if (!Array.isArray(args['extra_anchors']) || !args['extra_anchors'].every(a => typeof a === 'string')) {
          return { status: 'rejected', reason: 'extra_anchors must be an array of anchor strings' };
        }
        extraAnchors = [...args['extra_anchors']];
      }

      const rawTrust = args['trust_state'];
      if (rawTrust !== undefined && rawTrust !== 'observed' && rawTrust !== 'verified') {
        return { status: 'rejected', reason: 'trust_state must be "observed" or "verified"' };
      }
      const trustState: NoteTrustState | undefined = rawTrust ?? (effectiveRole === 'secretary' ? 'observed' : undefined);
      const isTrustedRole = TRUSTED_VERIFIER_ROLES.has(effectiveRole);
      const noteId = typeof args['note_id'] === 'string' && args['note_id'].trim().length > 0 ? args['note_id'].trim() : undefined;
      const supersedes =
        typeof args['supersedes'] === 'string' && args['supersedes'].trim().length > 0 ? args['supersedes'].trim() : undefined;

      // 仅 scribe/human 角色的工具闭包允许写入 verified 或声明 supersedes，其余角色与未绑定角色一律拦截。
      if (!isTrustedRole) {
        if (trustState === 'verified') {
          return { status: 'rejected', reason: `role "${effectiveRole}" cannot set trust_state to "verified"` };
        }
        if (supersedes !== undefined) {
          return { status: 'rejected', reason: `role "${effectiveRole}" cannot declare supersedes` };
        }
      }

      // 可信闭包角色存在时严格绑定 updatedBy，阻止模型伪造署名。
      const updatedBy =
        boundRole
        ?? (typeof args['updated_by'] === 'string' && args['updated_by'].trim().length > 0
          ? args['updated_by'].trim()
          : undefined);
      const docOrder = Object.hasOwn(args, 'doc_order') ? args['doc_order'] : undefined;
      if (docOrder !== undefined && (typeof docOrder !== 'number' || !Number.isSafeInteger(docOrder) || docOrder < 0)) {
        return { status: 'rejected', reason: 'doc_order must be a non-negative safe integer' };
      }
      const rawBasisPolicy = args['basis_policy'];
      if (rawBasisPolicy !== undefined && rawBasisPolicy !== 'content' && rawBasisPolicy !== 'export-contract') {
        return { status: 'rejected', reason: 'basis_policy must be "content" or "export-contract"' };
      }
      const basisPolicy: NoteBasisPolicy | undefined = rawBasisPolicy;
      let steps: NoteFlowStepV1[] | undefined;
      if (Object.hasOwn(args, 'steps') && args['steps'] !== undefined) {
        const stepRes = normalizeAndValidateFlowSteps(args['steps'], {
          allowStringVia: true,
          strictJsonKeys: false,
        });
        if (!stepRes.ok) {
          return { status: 'rejected', reason: stepRes.reason };
        }
        steps = stepRes.steps;
      }
      const expectedWriteRev =
        typeof args['expected_write_rev'] === 'number' && Number.isSafeInteger(args['expected_write_rev'])
          ? args['expected_write_rev']
          : undefined;

      const lineRef = options.resolveLineRef?.(exec);
      const result = await service.recordNote(root, {
        ...(noteId !== undefined ? { noteId } : {}),
        anchor: typeof args['anchor'] === 'string' ? args['anchor'] : '',
        ...(extraAnchors !== undefined ? { extraAnchors } : {}),
        ...(kind !== undefined ? { kind } : {}),
        topic: typeof args['topic'] === 'string' ? args['topic'] : '',
        conclusion: typeof args['conclusion'] === 'string' ? args['conclusion'] : '',
        body: typeof args['body'] === 'string' ? args['body'] : '',
        ...(basisPaths !== undefined ? { basisPaths } : {}),
        ...(trustState !== undefined ? { trustState } : {}),
        ...(updatedBy !== undefined ? { updatedBy } : {}),
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(docOrder !== undefined ? { docOrder } : {}),
        ...(basisPolicy !== undefined ? { basisPolicy } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(expectedWriteRev !== undefined ? { expectedWriteRev } : {}),
        actorRole: effectiveRole,
      }, lineRef ? { lineRef } : {});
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
  options: GraphToolBindingOptions = {},
): DshToolDefinition[] {
  const boundActorRole = options.actorRole?.trim() || 'unknown';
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
        const report = value as Partial<KnowledgeDriftReport>;
        const lines = [
          `Knowledge Drift Severity: ${report.severity ?? 'unknown'} (codeCoverage=${report.codeCoverageStatus ?? 'unknown'}${report.importEdgeCoverageStatus === 'skipped' ? ', importEdgeCheck=skipped' : ''})`,
          `Rules: ${(report.triggeredRules ?? []).join(', ') || '(none)'}`,
        ];
        if (report.p0Broken) {
          for (const d of report.p0Broken.decodeErrors.slice(0, 5)) {
            lines.push(`- [P0 decode] ${d.path}: ${d.reason}`);
          }
          for (const b of report.p0Broken.brokenAnchors.slice(0, 5)) {
            lines.push(`- [P0 anchor] note:${b.noteId} -> ${b.anchor} (${b.reason})`);
          }
          for (const m of report.p0Broken.missingBasisFiles.slice(0, 5)) {
            lines.push(`- [P0 missing_basis] note:${m.noteId} -> ${m.missingPath}`);
          }
        }
        if (report.p1Drift) {
          for (const c of report.p1Drift.changedBasisNotes.slice(0, 5)) {
            lines.push(`- [P1 changed] note:${c.noteId} (${c.kind}): ${c.changedPaths.join(', ')}`);
          }
          for (const u of report.p1Drift.unbaselinedBasisNotes.slice(0, 5)) {
            lines.push(`- [P1 unbaselined] note:${u.noteId}: ${u.basisPaths.join(', ')}`);
          }
          for (const e of report.p1Drift.basisAccessErrors.slice(0, 5)) {
            lines.push(`- [P1 access_err] note:${e.noteId} -> ${e.basisPath} (${e.reason})`);
          }
          if (report.p1Drift.unownedSourceDirs.length > 0) {
            lines.push(`- [P1 unowned_dirs] ${report.p1Drift.unownedSourceDirs.slice(0, 6).join(', ')}`);
          }
        }
        if (report.p2Hygiene) {
          for (const o of report.p2Hygiene.oversizedNotes.slice(0, 5)) {
            lines.push(`- [P2 oversized] note:${o.noteId} (${o.bytes}/${o.limitBytes} B)`);
          }
          for (const f of report.p2Hygiene.fragmentedModules.slice(0, 5)) {
            lines.push(`- [P2 fragmented] module:${f.moduleId} notes=${f.noteCount} subdirs=${f.distinctSubdirs} files=${f.moduleSourceFileCount} -> ${f.suggestion}`);
          }
        }
        if (report.flowCoverage) {
          lines.push(
            `Flow/Link Coverage: total=${report.flowCoverage.totalFlowAndLinkNotes}, verified=${report.flowCoverage.verifiedFlowAndLinkNotes}, stale=${report.flowCoverage.staleFlowAndLinkNotes}, danglingHops=${report.flowCoverage.danglingFlowHops}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    execute: async (args, exec) => {
      const root = resolveWorkspaceRoot(exec);
      const lineRef = options.resolveLineRef?.(exec);
      const opts: KnowledgeLintOptions = {
        ...(typeof args['max_note_body_bytes'] === 'number' ? { maxNoteBodyBytes: args['max_note_body_bytes'] } : {}),
        ...(typeof args['max_module_notes'] === 'number' ? { maxModuleNotes: args['max_module_notes'] } : {}),
        ...(typeof args['max_module_total_bytes'] === 'number' ? { maxModuleTotalBytes: args['max_module_total_bytes'] } : {}),
        ...(lineRef ? { lineRef } : {}),
      };
      const report = await service.lintKnowledge(root, opts, exec.signal);
      return report as unknown as Record<string, unknown>;
    },
  };

  const graphMaintain: DshToolDefinition = {
    name: 'graph_maintain',
    description:
      'Maintain workbench knowledge, inspect its storage, promote shadow knowledge to the repository, or move repository knowledge to shadow storage.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'upsert_architecture', 'upsert_module', 'verify_note', 'archive_note', 'deepen_architecture',
            'storage_status', 'promote_to_repo', 'move_to_shadow',
          ],
        },
        payload_json: {
          type: 'string',
          description: 'JSON string representing full ArchitectureFileV1 (for upsert_architecture) or full ModuleFileV1 (for upsert_module).',
        },
        architecture: { type: 'object', additionalProperties: true },
        module: { type: 'object', additionalProperties: true },
        module_id: { type: 'string', description: 'Optional target module ID for deepen_architecture.' },
        max_depth: { type: 'integer', minimum: 1, maximum: 2, description: 'Optional max depth (1-2) for deepen_architecture.' },
        note_id: { type: 'string' },
        updated_by: { type: 'string' },
        expected_write_rev: { type: 'integer', minimum: 1 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!TRUSTED_VERIFIER_ROLES.has(boundActorRole)) {
        return {
          status: 'rejected',
          reason: `role "${boundActorRole}" is not permitted to invoke graph_maintain`,
        };
      }
      const root = resolveWorkspaceRoot(exec);
      const lineRef = options.resolveLineRef?.(exec);
      const action = args['action'];
      if (action === 'storage_status') {
        return { ...service.getKnowledgeStorageStatus(root) };
      }
      if (action === 'promote_to_repo') {
        return { ...await service.migrateKnowledge(root, 'shadow_to_repo') };
      }
      if (action === 'move_to_shadow') {
        return { ...await service.migrateKnowledge(root, 'repo_to_shadow', { removeSource: true }) };
      }

      const expectedWriteRev =
        typeof args['expected_write_rev'] === 'number' && Number.isSafeInteger(args['expected_write_rev'])
          ? args['expected_write_rev']
          : undefined;

      if (action === 'verify_note') {
        const noteId = typeof args['note_id'] === 'string' ? args['note_id'].trim() : '';
        if (!noteId) return { status: 'rejected', reason: 'note_id is required for verify_note' };
        const rawUpdatedBy =
          typeof args['updated_by'] === 'string' && args['updated_by'].trim().length > 0
            ? args['updated_by'].trim()
            : undefined;
        const updatedBy =
          boundActorRole !== 'unknown' ? (rawUpdatedBy ?? boundActorRole) : rawUpdatedBy;
        return (await service.verifyNote(root, noteId, {
          actorRole: boundActorRole,
          ...(updatedBy !== undefined ? { updatedBy } : {}),
          ...(expectedWriteRev !== undefined ? { expectedWriteRev } : {}),
          ...(lineRef ? { lineRef } : {}),
        })) as unknown as Record<string, unknown>;
      }

      if (action === 'archive_note') {
        const noteId = typeof args['note_id'] === 'string' ? args['note_id'].trim() : '';
        if (!noteId) return { status: 'rejected', reason: 'note_id is required for archive_note' };
        return (await service.archiveNote(root, noteId, {
          ...(expectedWriteRev !== undefined ? { expectedWriteRev } : {}),
          ...(lineRef ? { lineRef } : {}),
        })) as unknown as Record<string, unknown>;
      }

      if (action === 'upsert_architecture') {
        // 强制走严格全量替换契约：必须显式提供完整合法架构定义，禁止缺失 crossWorkspace 时静默置空既有依赖。
        let rawPayload: unknown = args['architecture'];
        if (typeof args['payload_json'] === 'string') {
          try {
            rawPayload = JSON.parse(args['payload_json']) as unknown;
          } catch {
            return { status: 'rejected', reason: 'payload_json is not valid JSON' };
          }
        }
        if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
          return { status: 'rejected', reason: 'full architecture object (payload_json or architecture) is required' };
        }
        const bytes = new TextEncoder().encode(JSON.stringify(rawPayload));
        const decoded = decodeArchitectureFile(bytes);
        if (typeof decoded === 'string') {
          return { status: 'rejected', reason: decoded };
        }
        const res = await service.writeArchitecture(root, decoded as ArchitectureFileV1, lineRef ? { lineRef } : {});
        return { status: 'updated', ...res };
      }

      if (action === 'upsert_module') {
        let rawPayload: unknown = args['module'];
        if (typeof args['payload_json'] === 'string') {
          try {
            rawPayload = JSON.parse(args['payload_json']) as unknown;
          } catch {
            return { status: 'rejected', reason: 'payload_json is not valid JSON' };
          }
        }
        if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
          return { status: 'rejected', reason: 'full module object (payload_json or module) is required' };
        }
        const modRec = rawPayload as Record<string, unknown>;
        if (typeof modRec['id'] !== 'string' || !modRec['id'].trim()) {
          return { status: 'rejected', reason: 'module.id must be a non-empty string' };
        }
        const relPath = `.workbench/modules/${modRec['id']}.json`;
        const bytes = new TextEncoder().encode(JSON.stringify(rawPayload));
        const decoded = decodeModuleFile(relPath, bytes);
        if (typeof decoded === 'string') {
          return { status: 'rejected', reason: decoded };
        }
        const res = await service.writeModule(root, decoded as ModuleFileV1, lineRef ? { lineRef } : {});
        return { status: 'updated', ...res };
      }

      if (action === 'deepen_architecture') {
        const moduleId = typeof args['module_id'] === 'string' && args['module_id'].trim()
          ? args['module_id'].trim()
          : undefined;
        const maxDepth = typeof args['max_depth'] === 'number' && Number.isSafeInteger(args['max_depth'])
          ? args['max_depth']
          : undefined;
        const res = await service.deepenArchitecture(root, {
          ...(moduleId !== undefined ? { moduleId } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(lineRef ? { lineRef } : {}),
        });
        return { status: 'deepened', ...res };
      }

      return { status: 'rejected', reason: `unsupported action: ${String(action)}` };
    },
  };

  return [graphLint, graphMaintain];
}
