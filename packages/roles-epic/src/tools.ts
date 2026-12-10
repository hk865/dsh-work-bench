import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  detectClaimOverlaps,
  normalizeNodeBranchOptions,
  type EpicContract,
  type EpicDagNode,
  type EpicDagService,
  type EpicNodeInput,
  type EpicPhase,
  type EpicRecord,
} from './epic-service.js';
import { interveneSafepoint, type StructuralContextLike } from './interaction.js';

export interface AdvisorToolContentBlock {
  type: 'text';
  text: string;
}

export interface AdvisorToolRunContext {
  readonly signal: AbortSignal;
  readonly agent?: {
    readonly id?: string;
    readonly preset?: string;
    readonly session?: {
      readonly id?: string;
      readonly header?: {
        readonly cwd?: string;
      };
    };
  };
}

export interface AdvisorToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): AdvisorToolContentBlock[];
  };
  execute(args: Record<string, unknown>, exec: AdvisorToolRunContext): Promise<Record<string, unknown>>;
}

const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;

function clampUtf8Text(text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n...(已按 16 KiB 上限截断)';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

function repoKeyFromRoot(root: string): string {
  let real = resolve(root);
  try {
    real = realpathSync(real);
  } catch {
    // 若路径尚未落盘则退回规范化绝对路径。
  }
  return createHash('sha256').update(real, 'utf8').digest('hex').slice(0, 16);
}

function parseOptionalStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .filter((v): v is string => typeof v === 'string')
    .map(v => v.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parsePhasesArg(raw: unknown): EpicPhase[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: EpicPhase[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!id || !title) {
      throw new Error(`phases[${i}] 必须包含非空 id 与 title`);
    }
    out.push({
      id,
      title,
      order: typeof rec['order'] === 'number' && Number.isFinite(rec['order']) ? rec['order'] : i,
      ...(typeof rec['description'] === 'string' ? { description: rec['description'] } : {}),
    });
  }
  return out;
}

function parseNodesArg(raw: unknown): EpicNodeInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('nodes 必须为至少包含 1 个节点的数组');
  }
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`nodes[${i}] 必须为对象`);
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!id || !title) {
      throw new Error(`nodes[${i}] 必须包含非空 id 与 title`);
    }
    return {
      id,
      title,
      ...(typeof rec['description'] === 'string' ? { description: rec['description'] } : {}),
      ...normalizeNodeBranchOptions(
        rec['base_ref'] !== undefined ? rec['base_ref'] : rec['baseRef'],
        rec['merge_policy'] !== undefined ? rec['merge_policy'] : rec['mergePolicy'],
      ),
      ...(typeof rec['module_id'] === 'string'
        ? { moduleId: rec['module_id'] }
        : typeof rec['moduleId'] === 'string'
          ? { moduleId: rec['moduleId'] }
          : {}),
      ...(typeof rec['phase_id'] === 'string'
        ? { phaseId: rec['phase_id'] }
        : typeof rec['phaseId'] === 'string'
          ? { phaseId: rec['phaseId'] }
          : {}),
      ...(typeof rec['batch_id'] === 'string'
        ? { batchId: rec['batch_id'] }
        : typeof rec['batchId'] === 'string'
          ? { batchId: rec['batchId'] }
          : {}),
      ...(parseOptionalStringArray(rec['claim_paths'] ?? rec['claimPaths'])
        ? { claimPaths: parseOptionalStringArray(rec['claim_paths'] ?? rec['claimPaths']) }
        : {}),
      ...(parseOptionalStringArray(rec['depends_on'] ?? rec['dependsOn'])
        ? { dependsOn: parseOptionalStringArray(rec['depends_on'] ?? rec['dependsOn']) }
        : {}),
      ...(parseOptionalStringArray(rec['acceptance_criteria'] ?? rec['acceptanceCriteria'])
        ? { acceptanceCriteria: parseOptionalStringArray(rec['acceptance_criteria'] ?? rec['acceptanceCriteria']) }
        : {}),
      ...(typeof rec['disposition'] === 'string'
        ? { disposition: rec['disposition'] as EpicNodeInput['disposition'] }
        : {}),
      ...(typeof rec['disposition_reason'] === 'string'
        ? { dispositionReason: rec['disposition_reason'] }
        : typeof rec['dispositionReason'] === 'string'
          ? { dispositionReason: rec['dispositionReason'] }
          : {}),
      ...(typeof rec['replaced_by_task_id'] === 'string' || rec['replaced_by_task_id'] === null
        ? { replacedByTaskId: rec['replaced_by_task_id'] as string | null }
        : typeof rec['replacedByTaskId'] === 'string' || rec['replacedByTaskId'] === null
          ? { replacedByTaskId: rec['replacedByTaskId'] as string | null }
          : {}),
      ...(typeof rec['status_reason'] === 'string'
        ? { statusReason: rec['status_reason'] }
        : typeof rec['statusReason'] === 'string'
          ? { statusReason: rec['statusReason'] }
          : {}),
      ...(typeof rec['line_ref'] === 'string'
        ? { lineRef: rec['line_ref'] }
        : typeof rec['lineRef'] === 'string'
          ? { lineRef: rec['lineRef'] }
          : {}),
      ...(typeof rec['ticket_id'] === 'string'
        ? { ticketId: rec['ticket_id'] }
        : typeof rec['ticketId'] === 'string'
          ? { ticketId: rec['ticketId'] }
          : {}),
    };
  });
}

function parseContractsArg(raw: unknown): EpicContract[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`contracts[${i}] 必须为对象`);
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : `contract_${i + 1}`;
    const moduleId = typeof rec['module_id'] === 'string'
      ? rec['module_id'].trim()
      : typeof rec['moduleId'] === 'string'
        ? rec['moduleId'].trim()
        : '';
    const summary = typeof rec['summary'] === 'string' ? rec['summary'].trim() : '';
    if (!moduleId || !summary) {
      throw new Error(`contracts[${i}] 必须包含 moduleId 与 summary`);
    }
    const paths = parseOptionalStringArray(rec['paths']);
    return { id, moduleId, summary, ...(paths ? { paths } : {}) };
  });
}

function summarizeEpicMarkdown(epic: EpicRecord, overlaps: ReturnType<typeof detectClaimOverlaps>): string {
  const lines: string[] = [
    `## Epic \`${epic.id}\` — ${epic.title}`,
    `- 状态: \`${epic.status}\` · 模式: \`${epic.mode}\` · 修订: r${epic.revision ?? 1}`,
    ...(epic.lineRef ? [`- 工作线/基线: \`${epic.lineRef}\` (commit=${epic.baseCommitOid ?? 'working-tree'})`] : []),
    ...(epic.objective ? [`- 目标: ${epic.objective}`] : []),
    `- 节点 (${epic.nodes.length}):`,
  ];
  for (const node of epic.nodes.slice(0, 24)) {
    const deps = node.dependsOn.length > 0 ? ` <- [${node.dependsOn.join(', ')}]` : '';
    const agent = node.sessionId ? ` @session:${node.sessionId}` : '';
    const mod = node.moduleId ? ` [${node.moduleId}]` : '';
    const run = node.attempts?.at(-1);
    const tags: string[] = [];
    if (node.mergePolicy) tags.push(`[${node.mergePolicy}]`);
    if (node.baseRef) tags.push(`base=${node.baseRef}`);
    if (run?.commitOid) tags.push(`commit=${run.commitOid.slice(0, 8)}`);
    if (run?.worktreeMerged === true) tags.push('merged');
    if (run?.worktreeMerged === false) tags.push((run.mergePolicy ?? node.mergePolicy) === 'discard' ? 'discarded' : 'branch-kept');
    if (run?.metrics) tags.push(`metrics={${Object.entries(run.metrics).map(([k, v]) => `${k}=${v}`).join(', ')}}`);
    lines.push([`  - \`${node.id}\` (${node.status})${mod}: ${node.title}${deps}${agent}`, ...tags].join(' '));
  }
  if (overlaps.length > 0) {
    lines.push(`- 并发重叠预警 (${overlaps.length}):`);
    for (const w of overlaps.slice(0, 8)) {
      lines.push(`  - ${w.nodeA} <-> ${w.nodeB}: ${w.reason} (${w.target})`);
    }
  }
  return clampUtf8Text(lines.join('\n'), MAX_TOOL_OUTPUT_BYTES - 512);
}

/** 参谋向运行中节点下发下行安全点纠偏指令的入参契约。 */
export interface AdvisorSteerNodeInput {
  readonly epicId: string;
  readonly nodeId: string;
  readonly mode: 'steer' | 'queue';
  readonly message: string;
}

/** `createAdvisorEpicTools` 可选配置项：支持注入上下文与自定义下行安全点干预处理器。 */
export interface CreateAdvisorEpicToolsOptions {
  readonly ctx?: StructuralContextLike;
  readonly intervene?: (
    ctx: StructuralContextLike,
    epics: EpicDagService,
    input: AdvisorSteerNodeInput,
  ) => Promise<unknown>;
}

async function defaultInterveneNodeSafepoint(
  ctx: StructuralContextLike,
  epics: EpicDagService,
  input: AdvisorSteerNodeInput,
): Promise<unknown> {
  const epic = epics.getEpic(input.epicId);
  if (!epic) {
    return { status: 'unavailable', reason: `未找到 Epic: ${input.epicId}` };
  }
  const node = epic.nodes.find(n => n.id === input.nodeId);
  if (!node) {
    return { status: 'unavailable', reason: `在 Epic ${input.epicId} 中未找到节点: ${input.nodeId}` };
  }
  // 仅允许对处于 active 运行中的节点下发安全点纠偏，严禁投递给已结算/取消/待运行节点或历史 attempt 会话。
  if (node.status !== 'active') {
    return {
      status: 'unavailable',
      epicId: input.epicId,
      nodeId: input.nodeId,
      reason: `节点 ${input.nodeId} 当前状态为 ${node.status}（仅运行中 active 节点允许下发安全点纠偏）`,
    };
  }
  const activeAttempt = [...(node.attempts ?? [])]
    .reverse()
    .find(a => a.status === 'running' && a.finishedAt === null && typeof a.sessionId === 'string' && a.sessionId.trim().length > 0);
  const targetAgentId = activeAttempt?.sessionId?.trim() ?? '';
  if (!targetAgentId) {
    return {
      status: 'unavailable',
      epicId: input.epicId,
      nodeId: input.nodeId,
      reason: `节点 ${input.nodeId} 暂无活动运行中的 attempt 会话（拒绝回退历史 sessionId）`,
    };
  }
  return interveneSafepoint(ctx, {
    agentId: targetAgentId,
    instruction: input.message,
    cancelActive: input.mode !== 'queue',
  });
}

/**
 * 仅为 Workbench Advisor（参谋）暴露 1 个聚合扁平工具 `epic_plan`：
 * 保持工具总数 <= 10，支持规划/修订/查看与 `steer_node` 下行安全点纠偏，并强制新建计划默认为 `plan_only`。
 */
export function createAdvisorEpicTools(
  epics: EpicDagService,
  resolveWorkspaceRoot: (exec: AdvisorToolRunContext) => string,
  options?: CreateAdvisorEpicToolsOptions,
): AdvisorToolDefinition[] {
  const effectiveCtx: StructuralContextLike = options?.ctx ?? {};
  const interveneFn = options?.intervene ?? defaultInterveneNodeSafepoint;

  const epicPlan: AdvisorToolDefinition = {
    name: 'epic_plan',
    description:
      'Propose, revise, inspect an Epic DAG plan, or steer_node to send a downward safepoint intervention to a running Worker node (new proposals always enter plan_only awaiting_confirm).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['propose', 'revise', 'inspect', 'steer_node'],
          description:
            'propose new plan_only Epic, revise an existing Epic DAG, inspect active Epics, or steer_node to intervene a running Worker node at safepoint.',
        },
        epic_id: {
          type: 'string',
          description: 'Target Epic ID (required for revise and steer_node; optional filter for inspect).',
        },
        node_id: {
          type: 'string',
          description: 'Target Epic node ID (required for steer_node).',
        },
        message: {
          type: 'string',
          description: 'Downward intervention or contract alignment instruction (required for steer_node).',
        },
        intervention_mode: {
          type: 'string',
          enum: ['steer', 'queue'],
          description: 'Safepoint intervention mode for steer_node: steer (cancel turn and steer) or queue (deliver without cancelling active turn).',
        },
        reason: {
          type: 'string',
          description: 'Revision reason (required for revise).',
        },
        title: {
          type: 'string',
          description: 'Epic title (required for propose).',
        },
        objective: {
          type: 'string',
          description: 'Concise Epic objective statement separated from acceptance criteria.',
        },
        acceptance_criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Structured completion criteria.',
        },
        line_ref: {
          type: 'string',
          description: 'Optional branch / workline ref anchored by this Epic.',
        },
        base_commit_oid: {
          type: 'string',
          description: 'Optional baseline Git commit OID for architecture comparison.',
        },
        base_arch_snapshot_id: {
          type: 'string',
          description: 'Optional baseline M2 architecture snapshot ID.',
        },
        phases: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Optional ordered phases [{ id, title, order?, description? }].',
        },
        nodes: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description:
            'DAG nodes [{ id, title, description?, module_id?, phase_id?, batch_id?, claim_paths?, depends_on?, acceptance_criteria?, disposition?, disposition_reason?, status_reason?, base_ref?, merge_policy? }]. base_ref (baseRef) selects the starting Git ref. merge_policy (mergePolicy) accepts auto_merge, keep_branch or discard.',
        },
        contracts: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Module contracts [{ id?, module_id, summary, paths? }].',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const rec = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const text = typeof rec['summary'] === 'string' ? rec['summary'] : JSON.stringify(value);
        return [{ type: 'text', text: clampUtf8Text(text) }];
      },
    },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted();
      const action = args['action'];
      const root = resolveWorkspaceRoot(exec);
      const repoKey = repoKeyFromRoot(root);

      try {
        if (action === 'propose') {
          const title = typeof args['title'] === 'string' ? args['title'].trim() : '';
          if (!title) {
            return { status: 'rejected', reason: 'propose 缺少非空 title' };
          }
          const phases = parsePhasesArg(args['phases']);
          const nodes = parseNodesArg(args['nodes']);
          const contracts = parseContractsArg(args['contracts']);
          // 安全红线：Advisor 工具建图强制默认 `plan_only`，必须经过人工确认才能切入执行。
          const created = epics.createEpic({
            repoKey,
            title,
            ...(typeof args['objective'] === 'string' ? { objective: args['objective'] } : {}),
            ...(parseOptionalStringArray(args['acceptance_criteria'])
              ? { acceptanceCriteria: parseOptionalStringArray(args['acceptance_criteria']) }
              : {}),
            ...(typeof args['line_ref'] === 'string' ? { lineRef: args['line_ref'] } : {}),
            ...(typeof args['base_commit_oid'] === 'string' ? { baseCommitOid: args['base_commit_oid'] } : {}),
            ...(typeof args['base_arch_snapshot_id'] === 'string'
              ? { baseArchSnapshotId: args['base_arch_snapshot_id'] }
              : {}),
            ...(phases ? { phases } : {}),
            nodes,
            ...(contracts ? { contracts } : {}),
            mode: 'plan_only',
          });
          const overlaps = detectClaimOverlaps(created.nodes);
          return {
            status: 'ready',
            action: 'propose',
            epicId: created.id,
            epicStatus: created.status,
            mode: created.mode,
            overlaps,
            summary: summarizeEpicMarkdown(created, overlaps),
          };
        }

        if (action === 'revise') {
          const epicId = typeof args['epic_id'] === 'string' ? args['epic_id'].trim() : '';
          const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : '';
          if (!epicId || !reason) {
            return { status: 'rejected', reason: 'revise 必须提供 epic_id 与 reason' };
          }
          const phases = args['phases'] !== undefined ? parsePhasesArg(args['phases']) : undefined;
          const nodes = args['nodes'] !== undefined ? parseNodesArg(args['nodes']) : undefined;
          const contracts = args['contracts'] !== undefined ? parseContractsArg(args['contracts']) : undefined;
          const revised = epics.reviseEpic(epicId, {
            reason,
            ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
            ...(typeof args['objective'] === 'string' ? { objective: args['objective'] } : {}),
            ...(parseOptionalStringArray(args['acceptance_criteria'])
              ? { acceptanceCriteria: parseOptionalStringArray(args['acceptance_criteria']) }
              : {}),
            ...(phases ? { phases } : {}),
            ...(nodes ? { nodes } : {}),
            ...(contracts ? { contracts } : {}),
          });
          const overlaps = detectClaimOverlaps(revised.nodes);
          return {
            status: 'ready',
            action: 'revise',
            epicId: revised.id,
            revision: revised.revision,
            latestChange: revised.revisions?.at(-1) ?? null,
            overlaps,
            summary: summarizeEpicMarkdown(revised, overlaps),
          };
        }

        if (action === 'inspect') {
          const epicId = typeof args['epic_id'] === 'string' ? args['epic_id'].trim() : '';
          if (epicId) {
            const epic = epics.getEpic(epicId);
            if (!epic) {
              return { status: 'not_found', epicId, summary: `未找到 Epic: ${epicId}` };
            }
            const overlaps = detectClaimOverlaps(epic.nodes);
            const runnable = epics.getRunnableNodes(epic.id).map((n: EpicDagNode) => n.id);
            return {
              status: 'ready',
              action: 'inspect',
              epicId: epic.id,
              epicStatus: epic.status,
              mode: epic.mode,
              runnableNodeIds: runnable,
              overlaps,
              epic,
              summary: summarizeEpicMarkdown(epic, overlaps),
            };
          }
          const all = epics.listEpics(repoKey).slice(0, 10);
          const lines = all.map(
            e => `- \`${e.id}\` [${e.status}/${e.mode}] ${e.title} (${e.nodes.filter(n => n.status === 'done').length}/${e.nodes.length})`,
          );
          return {
            status: 'ready',
            action: 'inspect',
            epics: all.map(e => ({
              id: e.id,
              title: e.title,
              status: e.status,
              mode: e.mode,
              nodeCount: e.nodes.length,
              doneCount: e.nodes.filter(n => n.status === 'done').length,
            })),
            summary: clampUtf8Text(lines.length > 0 ? lines.join('\n') : '当前仓库暂无 Epic 任务图。'),
          };
        }

        if (action === 'steer_node') {
          const epicId = typeof args['epic_id'] === 'string' ? args['epic_id'].trim() : '';
          const nodeId = typeof args['node_id'] === 'string' ? args['node_id'].trim() : '';
          const message = typeof args['message'] === 'string' ? args['message'].trim() : '';
          const rawMode = args['intervention_mode'];
          if (rawMode !== undefined && rawMode !== 'steer' && rawMode !== 'queue') {
            return { status: 'rejected', reason: `无效 intervention_mode: ${String(rawMode)}` };
          }
          const mode: 'steer' | 'queue' = rawMode === 'queue' ? 'queue' : 'steer';
          if (!epicId || !nodeId || !message) {
            return { status: 'rejected', reason: 'steer_node 必须提供非空 epic_id、node_id 与 message' };
          }

          const epic = epics.getEpic(epicId);
          if (!epic) {
            return { status: 'not_found', epicId, nodeId, summary: `未找到 Epic: ${epicId}` };
          }
          // 校验目标 Epic 是否归属当前 Advisor 所在工作区，防止跨仓库误纠偏。
          const matchesCallerRepo =
            epic.repoKey === repoKey
            || epic.repoKey === root
            || resolve(epic.repoKey) === resolve(root)
            || repoKeyFromRoot(epic.repoKey) === repoKey;
          if (!matchesCallerRepo) {
            return {
              status: 'rejected',
              action: 'steer_node',
              epicId,
              nodeId,
              reason: `Epic ${epicId} 不属于当前工作区 (${root})`,
            };
          }
          const node = epic.nodes.find(n => n.id === nodeId);
          if (!node) {
            return { status: 'not_found', epicId, nodeId, summary: `在 Epic ${epicId} 中未找到节点: ${nodeId}` };
          }

          const intervention = await interveneFn(effectiveCtx, epics, {
            epicId,
            nodeId,
            mode,
            message,
          });
          const interventionRec =
            intervention && typeof intervention === 'object' ? (intervention as Record<string, unknown>) : null;
          const interventionStatus = interventionRec?.['status'];
          const isExplicitSuccess =
            interventionStatus === 'dispatched'
            || interventionStatus === 'ready'
            || interventionStatus === 'steered'
            || interventionStatus === 'queued'
            || interventionStatus === 'ok';
          if (!isExplicitSuccess) {
            const knownFailureStatus =
              interventionStatus === 'unavailable'
              || interventionStatus === 'rejected'
              || interventionStatus === 'error'
              || interventionStatus === 'stale'
              || interventionStatus === 'not_found'
              || interventionStatus === 'cancelled'
                ? interventionStatus
                : 'error';
            const reason =
              typeof interventionRec?.['reason'] === 'string'
                ? interventionRec['reason']
                : typeof interventionStatus === 'string'
                  ? `安全点纠偏下游返回未就绪状态: ${interventionStatus}`
                  : '安全点纠偏下游未返回有效成功状态';
            return {
              status: knownFailureStatus,
              action: 'steer_node',
              epicId,
              nodeId,
              mode,
              intervention,
              reason,
              summary: `未能向节点 \`${nodeId}\` 下发安全点纠偏：${reason}`,
            };
          }

          return {
            status: 'ready',
            action: 'steer_node',
            epicId,
            nodeId,
            mode,
            intervention,
            summary: `已向 Epic \`${epicId}\` 节点 \`${nodeId}\` 下发 ${mode} 安全点纠偏指令。`,
          };
        }

        return { status: 'rejected', reason: `未知 action: ${String(action)}` };
      } catch (error) {
        return {
          status: 'rejected',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };

  return [epicPlan];
}
