import type { ContextSliceKind, RoleKind } from '@dsh-workbench/workbench-graph';

export interface RoleCommunicationPolicy {
  /** 是否允许向主交互面发送需要人工拍板的「请你决定」卡（只有秘书/参谋/书记可开启）。 */
  readonly canRequestHumanDecision: boolean;
  /** 默认通知通道：decide 为向人发起裁决，folded_notify 为按目标折叠成一行请知悉。 */
  readonly notifyChannel: 'decide' | 'folded_notify';
}

export interface WorkbenchRolePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly order: number;
  readonly roleKind: RoleKind;
  readonly allowTools: readonly string[];
  readonly hideKnowledgeDir: boolean;
  readonly communicationPolicy: RoleCommunicationPolicy;
  /** 默认按需注入尾部 systemPrompt.context() 的可见切片列表；Reviewer 必须为空数组。 */
  readonly defaultContextSlices: readonly ContextSliceKind[];
  readonly systemPromptRole: string;
}

export interface AgentPresetRegistryLike {
  register?: (definition: WorkbenchRolePreset & { plugins: readonly unknown[] }) => unknown;
}

export interface RegisterPresetsResult {
  registered: string[];
  skipped: boolean;
  dispose: () => Promise<void>;
}

const MAX_ROLE_TOOLS = 15;

/**
 * M3 四个结构化角色预设定义。
 * Secretary 只读探索源码，通过 note_record 留存用户确认的决策、约束与偏好。
 * Reviewer 不订阅默认上下文切片。第一轮独立核查源码与验证结果，第二轮只读查询 .workbench/ 核对契约与人工决策。
 */
export const WORKBENCH_ROLE_PRESETS: readonly WorkbenchRolePreset[] = Object.freeze([
  {
    id: 'dsh-workbench-secretary',
    name: 'Workbench Secretary',
    description: 'Explores source code read-only, aligns requirements and tradeoffs with the user, and records confirmed decisions, constraints, and preferences via note_record. Source files and formal architecture are read-only.',
    order: 92,
    roleKind: 'secretary',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'note_record', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['architecture_summary', 'project_memory'],
    systemPromptRole: [
      'You are the Workbench Secretary.',
      'Explore source code read-only and align requirements with the user by presenting 2-3 concrete approaches and their tradeoffs.',
      'Use note_record to preserve confirmed human decisions, constraints, and preferences as observed notes. Never edit source files or formal architecture.',
      'Wait for the user to confirm an approach before triggering execution.',
    ].join(' '),
  },
  {
    id: 'dsh-workbench-advisor',
    name: 'Workbench Advisor',
    description: 'Decomposes large engineering goals into an Epic DAG with explicit module interface contracts.',
    order: 93,
    roleKind: 'advisor',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'note_record', 'epic_plan', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['architecture_summary', 'stale_knowledge', 'domain_knowledge', 'project_memory'],
    systemPromptRole: [
      'You are the Workbench Advisor.',
      'Decompose goals into acyclic Epic DAG tasks with explicit module interface contracts in plan_only mode.',
      'Every task must specify dependencies and affected modules; wait for explicit confirmation before dispatching workers.',
    ].join(' '),
  },
  {
    id: 'dsh-workbench-scribe',
    name: 'Workbench Scribe',
    description: 'Maintains .workbench/ architecture, modules, and notes, and reconciles staleness.',
    order: 94,
    roleKind: 'scribe',
    // 书记专有 9 项工具预算（补齐 graph_lint / graph_maintain 按需巡检与全量替换维护能力）。
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'graph_look', 'graph_find', 'note_record', 'graph_lint', 'graph_maintain', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['stale_knowledge', 'notes_digest', 'architecture_summary'],
    systemPromptRole: [
      'You are the Workbench Scribe.',
      'Keep .workbench/ architecture, module descriptors, and anchored notes synchronized with verified code changes.',
      'Refine flat bootstrapped modules into 2-level child modules with explicit interfaces[] via graph_maintain(upsert_module / deepen_architecture).',
      'Record cross-module semantic links (kind: "link") and key business flows (kind: "flow") via note_record with extra_anchors and basis_paths.',
      'Verify stale knowledge entries before clearing verification flags.',
    ].join(' '),
  },
  {
    id: 'dsh-workbench-reviewer',
    name: 'Workbench Reviewer',
    description: 'Independent read-only two-pass reviewer. First checks source, diffs, static analysis, and advisory gate evidence with read-only shell verification. Then uses graph_look and graph_find to check formal contracts and human decisions, reporting stale knowledge to Scribe.',
    order: 95,
    roleKind: 'reviewer',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'bash', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: false, notifyChannel: 'folded_notify' },
    defaultContextSlices: [],
    systemPromptRole: [
      'You are an independent, read-only Workbench Code Reviewer. Review changes in two passes.',
      'Pass 1: form findings from source code, tests, diffs, code_symbols, and workspace_diff before consulting stored knowledge. Treat formal-diff and duplicate gate evidence as advisory. Use bash for read-only inspection and test or build verification that leaves the workspace unchanged.',
      'Pass 2: use graph_look and graph_find to compare those findings with formal module contracts and confirmed human decisions in .workbench/. Flag stale knowledge for Scribe with the conflicting source evidence.',
      'Never mutate source code or .workbench/.',
    ].join(' '),
  },
]);

// 允许在 6-9 基础工具之上挂载渐进式披露 `skill` 工具（总计 6-10 项，严禁突破 MAX_ROLE_TOOLS）。
for (const preset of WORKBENCH_ROLE_PRESETS) {
  if (preset.allowTools.length < 6 || preset.allowTools.length > 10 || preset.allowTools.length > MAX_ROLE_TOOLS) {
    throw new Error(`Preset ${preset.id} violates tool budget (got ${preset.allowTools.length})`);
  }
}

export function findWorkbenchRolePreset(presetId: string | undefined): WorkbenchRolePreset | undefined {
  if (!presetId) return undefined;
  return WORKBENCH_ROLE_PRESETS.find(preset => preset.id === presetId);
}

/**
 * Structurally register all `dsh-workbench-*` role presets onto `ctx.get('agentPresets')` if available.
 */
export async function registerWorkbenchPresets(
  ctx: { get?: (key: string) => unknown },
): Promise<RegisterPresetsResult> {
  const registry = ctx.get?.('agentPresets') as AgentPresetRegistryLike | undefined;
  if (!registry || typeof registry.register !== 'function') {
    return {
      registered: [],
      skipped: true,
      dispose: async () => undefined,
    };
  }

  const registered: string[] = [];
  const disposers: Array<() => unknown> = [];

  for (const preset of WORKBENCH_ROLE_PRESETS) {
    try {
      const maybeDisposer = await registry.register({
        ...preset,
        allowTools: [...preset.allowTools],
        plugins: [],
      });
      registered.push(preset.id);
      if (typeof maybeDisposer === 'function') {
        disposers.push(maybeDisposer as () => unknown);
      }
    } catch {
      // Ignore duplicate preset registrations on hot reload or shared registries.
    }
  }

  return {
    registered,
    skipped: false,
    dispose: async () => {
      for (const dispose of disposers) {
        try {
          await dispose();
        } catch {
          // Best-effort cleanup on plugin teardown.
        }
      }
    },
  };
}
