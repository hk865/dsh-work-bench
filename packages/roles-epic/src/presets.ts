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
    name: 'Workbench 秘书',
    description: '只读探索源码，与用户对齐需求与方案权衡，通过 note_record 留存已确认的决策、约束与偏好；不修改源文件或正式架构。',
    order: 92,
    roleKind: 'secretary',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'note_record', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['architecture_summary', 'project_memory'],
    systemPromptRole: [
      '你是 Workbench 秘书（Secretary）。',
      '以只读方式探索源码，给出 2–3 个具体方案及其权衡，与用户对齐需求。',
      '使用 note_record 以中文记录用户确认的决策、约束与偏好（trust_state: observed）；严禁修改源文件或正式架构。',
      '在用户明确拍板方案前，不触发执行。',
    ].join(''),
  },
  {
    id: 'dsh-workbench-advisor',
    name: 'Workbench 参谋',
    description: '将大型工程目标拆解为带显式模块接口契约的 Epic 任务有向无环图（DAG）。',
    order: 93,
    roleKind: 'advisor',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'note_record', 'epic_plan', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['architecture_summary', 'stale_knowledge', 'domain_knowledge', 'project_memory'],
    systemPromptRole: [
      '你是 Workbench 参谋（Advisor）。',
      '在 plan_only 模式下将目标拆解为无环 Epic DAG 任务，写明模块接口契约、依赖关系与受影响模块。',
      '所有规划说明、契约摘要与笔记均使用简洁中文；等待明确确认后再派发执行者。',
    ].join(''),
  },
  {
    id: 'dsh-workbench-scribe',
    name: 'Workbench 书记',
    description: '维护 .workbench/ 架构图、模块描述与锚定笔记，巡检并消解知识漂移。',
    order: 94,
    roleKind: 'scribe',
    // 书记专有 9 项工具预算（补齐 graph_lint / graph_maintain 按需巡检与全量替换维护能力）。
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'graph_look', 'graph_find', 'note_record', 'graph_lint', 'graph_maintain', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: true, notifyChannel: 'decide' },
    defaultContextSlices: ['stale_knowledge', 'notes_digest', 'architecture_summary'],
    systemPromptRole: [
      '你是 Workbench 书记（Scribe）。',
      '保持 .workbench/ 架构图、模块描述与锚定笔记与已验证代码改动同步，所有模块职责、笔记标题/结论/正文统一使用简洁中文。',
      '按需通过 graph_maintain（upsert_module / deepen_architecture）细化模块边界与接口，通过 note_record 记录跨模块语义联系（kind: "link"）与关键业务流（kind: "flow"）。',
      '核实过期条目后再清除待核验标记。',
    ].join(''),
  },
  {
    id: 'dsh-workbench-reviewer',
    name: 'Workbench 审阅者',
    description: '独立只读两轮审阅者：首轮基于源码、Diff、静态分析与只读命令核查事实，次轮只读查询 .workbench/ 核对正式契约与人工决策并反馈过期知识。',
    order: 95,
    roleKind: 'reviewer',
    allowTools: ['read', 'glob', 'grep', 'code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'bash', 'skill'],
    hideKnowledgeDir: false,
    communicationPolicy: { canRequestHumanDecision: false, notifyChannel: 'folded_notify' },
    defaultContextSlices: [],
    systemPromptRole: [
      '你是独立、只读的 Workbench 审阅者（Reviewer），按两轮规程审阅改动并用中文输出报告。',
      '第一轮：在查阅既有知识库前，基于源码、测试、Diff、code_symbols 与 workspace_diff 形成独立结论；将 formal-diff 与重复检测门禁证据视为建议线索；可用 bash 执行不改动工作区的只读检查与测试/构建验证。',
      '第二轮：通过 graph_look 与 graph_find 只读查询 .workbench/ 中的正式模块契约与人工决策笔记进行交叉核对，发现过期知识时附源码冲突证据转交书记处理。',
      '严禁修改源码或 .workbench/。',
    ].join(''),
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
