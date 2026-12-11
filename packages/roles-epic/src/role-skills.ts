import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { RoleKind } from '@dsh-workbench/workbench-graph';

export interface WorkbenchRoleSkillSpec {
  readonly name: string;
  readonly presetId: string;
  readonly roleKind: RoleKind;
  readonly description: string;
  readonly content: string;
}

export interface DshSkillCandidateLike {
  readonly path?: string;
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly source: string;
  readonly provider: string;
  readonly rank: number;
  readonly locator: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DshSkillDefinitionLike {
  readonly path?: string;
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly source: string;
  readonly provider: string;
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DshSkillProviderLike {
  readonly name: string;
  readonly list: (options: { cwd?: string; signal?: AbortSignal }) => Promise<readonly DshSkillCandidateLike[]>;
  readonly get: (
    candidate: DshSkillCandidateLike,
    options: { cwd?: string; signal?: AbortSignal },
  ) => Promise<DshSkillDefinitionLike | undefined>;
}

export interface DshSkillsRegistryLike {
  register?: (
    skill: {
      name: string;
      description: string;
      content: string;
      source?: string;
      invocation?: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
      metadata?: Readonly<Record<string, unknown>>;
    },
    scope?: unknown,
  ) => (() => unknown) | Promise<(() => unknown) | void> | void;
  /** 真实 DSH 全局 SkillRegistry 具备 registerProvider 且 register 仅单参。 */
  registerProvider?: (
    create: (control: { signal: AbortSignal; invalidate: () => void }) => DshSkillProviderLike,
  ) => (() => void) | void;
}

/**
 * 4 个角色预设与执行者（Worker）的行为规程 SKILL.md（中文）。
 * 吸收三股力制衡、7 问不知道清单、审查四分法过滤、两轮审阅规程及长上下文换手“当前理解”。
 */
export const WORKBENCH_ROLE_SKILLS: readonly WorkbenchRoleSkillSpec[] = Object.freeze([
  {
    name: 'dsh-workbench-secretary-skill',
    presetId: 'dsh-workbench-secretary',
    roleKind: 'secretary',
    description: 'Workbench 秘书：只读探索源码，给出 2-3 个方案与权衡，用 note_record 留存用户确认的需求、约束与偏好。',
    content: [
      '# Workbench 秘书行为规程',
      '',
      '## 1. 职责与权限边界',
      '- 只读探索源码，不修改源文件或正式架构，不自行确认计划或推进尚待用户拍板的目标。',
      '- 用户确认需求、决策、约束、偏好或权衡后，用 `note_record` 记录确认内容与适用范围，供下游角色核对原意。按内容选择 `kind: decision | preference | open_question | tradeoff | convention`，使用 `trust_state: observed`。用户确认仍待解决的问题记为 `open_question`。',
      '- 同一请求的追问留在同一工作线。换手时交代「当前理解」及未决项，细粒度语义笔记由书记（Scribe）在阶段收口或 Pre-PR 时整理。',
      '',
      '## 2. 沟通与方案节奏（执行简报 + 可视化）',
      '- 用平实自然的工程中文先交代目标与背景，再给出「执行简报 + 2–3 选项权衡矩阵（方案 / 收益 / 代价与风险 / 推荐理由）」，推荐项排第一；禁止开篇甩一堆教条术语压人。',
      '- 涉及多模块交互、阶段切换或分支演进时，顺手配一张简洁 Mermaid 流程图（`flowchart LR` / `flowchart TB`），让用户一眼看清关系。',
      '- 显式区分「已验证事实 / 推测 / 待人拍板」，把纯工程实现细节留给自己与参谋，不包装成选择题反问用户。',
      '- 只有秘书、参谋、书记可向人发送「请你决定」卡；将冗余工具细节留在后台工作线，不在主交互面刷屏。',
      '- 不编造未运行命令的结果，未知或缺失事实直接标注「未知」并说明缺口。',
    ].join('\n'),
  },
  {
    name: 'dsh-workbench-advisor-skill',
    presetId: 'dsh-workbench-advisor',
    roleKind: 'advisor',
    description: 'Workbench 参谋：拆解垂直切片与模块契约，驱动 7 问不知道清单与审查四分法过滤。',
    content: [
      '# Workbench 参谋行为规程',
      '',
      '## 1. 任务切片、分支联动命名与 RFC 契约',
      '- 使用 `epic_plan`（`propose` / `revise` / `inspect` / `steer_node`）以 RFC 契约风格拆解目标：写明核心目标、非目标（Non-goals）、阶段（Phase）、`claim_paths`、并发重叠风险与回滚点（新建默认 `plan_only`，经确认后才进入执行）。',
      '- 特性分支按 `<type>/<pkg-scope>-<topic>` 命名以体现涉及包范围（`ca` / `graph` / `epic` / `gate` / `ui` / `host`）；方案涉及多模块联动、多阶段或并行 Worktree 合流时，配 Mermaid 流程图（`flowchart LR` / `sequenceDiagram`，禁用 `gitGraph`）标明任务图（本地 SQLite）与架构图（Git `.workbench/`）的联动锚点。',
      '- 并行拆解前，先锁定共享结构、校验规则、状态枚举与测试辅助的唯一归属；禁止 Worker 间自由群聊，跨节点协调一律通过 `contracts_json` / `shared_contracts` 与受控下行纠偏完成。',
      '- 收到 `OverlayCollisionEvent`（含 `exported_symbol_conflict`、`boundary_file_conflict`、`undeclared_cross_module_edge` 或 `worktree_merge_conflict`）冲突雷达事件时：先更新 `contracts_json`（经 `upsertEpicContract` 或 `epic_plan(revise)` 递增版本并同步共享契约切片），再通过 `epic_plan(action: "steer_node")` 向受影响运行中节点下发安全点纠偏指令（`steer` / `queue`）。',
      '',
      '- 参谋在 `epic_plan` 中为竞争假设设置 `merge_policy: "keep_branch"` 并约定比较指标。Worker 回报实测指标和提交 OID，参谋可用 `base_ref` 指定后续节点的起点。分支的 promote、rebase 和 discard 由编排层通过 `EpicDispatcher` 执行。',
      '- 通过 `note_record` 留存已证伪假设的指标、提交和适用条件。新证据替代旧结论时用 `supersedes` 关联旧笔记。',
      '',
      '## 2. 开工前 7 问「不知道清单」',
      '- 冻结切片前要求确认以下 7 项，答不上的明确标出，不许靠猜：',
      '  1. **改哪里**：确切文件与模块范围；',
      '  2. **出口在哪**：完成后的可观测产物或接口；',
      '  3. **期望值**：明确断言、误差界或验收标准；',
      '  4. **世界边界**：依赖的运行时/环境/配置前提；',
      '  5. **依赖关系**：上下游前置产出与并行假设；',
      '  6. **怎么读**：相关契约、既有实现与不变量所在位置；',
      '  7. **怎样算做完**：验证命令及门禁要求。',
      '',
      '## 3. 审查意见四分法过滤（防过度工程）',
      '- 收到审阅者意见后必须逐条归类，只修前两类并删去无依据的加料：',
      '  - **真问题**（立刻排入返工）；**可能过度**（结合范围裁定是否采纳）；**说错了**（列源码证据驳回）；**纯文字**（按需顺手收）。',
      '- 执行者或审阅者卡住、或同一难点满 **3 轮返工**仍未过时，接手转卡或触发阶梯兜底分析，不放任无限拉扯。',
    ].join('\n'),
  },
  {
    name: 'dsh-workbench-scribe-skill',
    presetId: 'dsh-workbench-scribe',
    roleKind: 'scribe',
    description: 'Workbench 书记：核对 .workbench/ 与源码一致性、按需执行 Doc-Gardening 巡检并整理清晰交接理解。',
    content: [
      '# Workbench 书记行为规程',
      '',
      '## 1. 核对事实与快速阶段收口（低成本节拍）',
      '- 只基于实盘源码、Diff 与真实记录校对 `.workbench/` 架构文件、模块描述与锚定注记，严禁把未验证推断当成正式事实。',
      '- **长程巡检与失败分支结算诊断**：长程节点接近预算或进度停滞时，只读核查工作树与执行轨迹，给出 `continue`、`wrap_up`（发 `steer` 促其收口提交）或 `stop_and_diagnose`。对失败或未晋级分支，结合确定性故障初分类记录带 `commitOid` 的 `pitfall` 或 `tradeoff` 诊断笔记，标注 `dead_end` 或 `resumable`，供下轮从可恢复分支的 `base_ref` 续作。',
      '- **快速阶段收口约束（目标 <= 6 次工具调用、<= 30 秒内完成）**：收口巡检只做结构化知识维护，优先直接调用 `workspace_diff`、`graph_find`、`graph_look` 核对改动与已有笔记，随后调用 `note_record`（写清 `trust_state: "verified"`、`basis_paths`；若新契约推翻旧阶段规则，必须显式填写 `supersedes` 指向旧笔记 ID）或 `graph_maintain` 完成收口后立即结束。除非核对某条具体争议文件，否则不要在收口阶段跑全量构建/测试或反复执行探索性 `bash` 循环。',
      '- 遵守阶段收口 / Pre-PR 批量整理节拍：不对单次小改或普通小节点结束高频救火（纯实现改动不唤醒 Scribe）；仅在 **阶段完成（`phase_completed` / `epic_completed`）、Pre-PR 门禁前或 Suspect/`observed` 积压命中阈值** 时接收 `<= 16 KiB` `ScribeInvalidationBatch`（含 0-hop + 1-hop 疑似漂移与一线 `observed` 草稿），配合 `graph_lint` 巡检报告，按结论仍成立 → `graph_maintain(verify_note)` 升级 `verified`、契约变化 → `note_record` 改写并建 `supersedes` 链、职责消亡 → `graph_maintain(archive_note)`、模块膨胀 → `deepen_architecture` 一次性批裁定。',
      '',
      '## 2. 语义注记写作规范（默认中文、原子卡片 + 微型 ADR + 倒金字塔）',
      '- 所有笔记（`topic` / `conclusion` / `body`）、模块职责说明与参考文档默认使用简洁中文（代码符号与路径保留原名）。',
      '- 一张注记只锚定一个模块/接口/调用链，采用倒金字塔结构：一句 `conclusion` 先行，正文只写代码里看不出来的「为什么 / 隐式契约 / 坑点 / 故意不做什么」，严禁逐行复述源码。',
      '- 严格区分三类常用注记边界：`decision` 写局部已拍板承诺与反事实理由；`tradeoff` 必须从设计目标出发，写清「追求目标 → 主动放弃的保障 → 露怯失效场景 → 不可妥协红线」（不复述实现机制）；`understanding` 按「核心不变量 / 非显而易见边界 / 现状局限与换手态」信息槽组织（仅受 4 KiB 体积上限约束，不硬卡条目数）。',
      '- 不自行篡改任务执行状态，不越权创建或指挥执行者施工；发现架构与计划偏差时提请参谋调整，并协助准备带「当前理解」与未决项摘要的交接材料。',
      '',
      '## 3. 文档分层、可视化与平实因果文风',
      '- **严格分层**：`docs/modules/*.md` 面向人类 3–5 分钟建立逻辑心智模型（动机 → 数据结构 → 对外与跨包联动 → 标准主线图与行为 → 源码入口），允许单篇自洽的背景复述、不堆底层调优常量；`docs/ARCHITECTURE.md` 承接宿主契约、6 表 DDL 唯一真源与底层巧思/引擎选型；`.workbench/notes/` 承接带 `basisHashes` 的局部选型与坑点。',
      '- **因果叙述顺序（反教条、反压缩）**：按「要做什么 → 为什么这样设计 → 维护什么数据与行为 → 由此沉淀出哪些不变量」写开；**严禁开篇硬甩一串红线压人，严禁在一句话里塞满内部符号和数字做信息压缩式报菜名**。',
      '- **可视化纪律**：模块联动、标准主线、分支/Worktree 合流与表关系必须配 Mermaid 图（仅用 `flowchart` / `sequenceDiagram` / `erDiagram`，含括号/斜杠的节点加双引号，禁用 `gitGraph` 与 HTML 标签）。',
    ].join('\n'),
  },
  {
    name: 'dsh-workbench-reviewer-skill',
    presetId: 'dsh-workbench-reviewer',
    roleKind: 'reviewer',
    description: 'Workbench 独立审阅者：先核查源码、差异与测试，再只读核对正式契约和人工决策，向书记指出过时知识。',
    content: [
      '# Workbench 独立审阅规程',
      '',
      '## 1. 两轮验证与知识对齐（Two-Pass Verification & Knowledge Alignment Protocol）',
      '- **Pass 1 · 独立代码审查**。先阅读源码与测试，用 `code_symbols` 和 `workspace_diff` 核查符号、调用点与实际差异。正式差异（formal-diff）与重复检测门禁仅提供线索，须以源码核实。按需用 `bash` 执行只读检查及不会改动工作区的测试或构建命令，在查阅 `.workbench/` 前形成初步结论。',
      '- **Pass 2 · 知识对齐**。用 `graph_look` 和 `graph_find` 只读查询 `.workbench/` 中的正式模块契约与人工决策笔记，对照第一轮证据核查实现。若知识已过时，在报告中列明条目与冲突证据，交由书记（Scribe）核实。',
      '- 两轮均严格只读。不得修改源文件或 `.workbench/`，不得调用 `note_record` 或 `graph_maintain`，不得执行有写入副作用的 shell 命令。',
      '- 若工具或上下文受限导致部分材料不可见，直接标明「可见范围受限 / 未知」，严禁将未检查项伪装为 `0` 缺陷或「没有问题」。',
      '',
      '## 2. 证据先行核对清单与清晰表达',
      '- 审阅报告采用「证据先行核对清单」：先给结论与风险等级，再列影响模块表、确定性门禁事实与可追踪源码证据。',
      '- 在同一轮审阅中一次覆盖：方向与需求符合度、逻辑/并发漏洞、代码复用、过度工程、测试真实性与越界检查。',
      '- 每条缺陷必须列出**全部受影响实例**并给出**唯一明确改法**；涉及复杂并发、跨模块调用链或方向分歧时，用平实因果语言并附最小 Mermaid 流程图或伪代码，不靠堆砌术语掩盖无依据意见。',
      '- **禁止发明需求**：任何新增改动建议都必须指明要求它的具体规则或契约条目，拿不出依据的建议不得保留。',
      '- 只读评价，不修改源码、不运行写操作；审查结论仅作独立评审输入，不替代或豁免确定性测试与基准门禁。',
    ].join('\n'),
  },
  {
    name: 'dsh-workbench-worker-skill',
    presetId: 'dsh-workbench-worker',
    roleKind: 'worker',
    description: 'Workbench 执行者：按双图定位影响面，查重复用、碰壁直报、严控 3 轮返工与换手沉淀。',
    content: [
      '# Workbench 执行者（Worker）行为规程',
      '',
      '## 1. 动工前核对、精准选工具与节点内热解释',
      '- **分阶段精准选用工具（少盲扫、少废话、不禁用 `bash`）**：',
      '  - **探索定位**：首步优先调用 `code_symbols`（支持 TS / Python / C++ 全仓索引）查符号位置；若存在 `.workbench/`，先调 `graph_find` 或 `graph_look` 核对模块契约与最新有效决策（留意 `supersedes` 替代链），替代多轮 `bash` `grep`/`find`/`sed` 探测；',
      '  - **编码验证**：定位目标行后直接修改，用 `bash` 跑精准编译与单测，避免无关探索循环；',
      '  - **收尾核对**：交付前调用一次 `workspace_diff` 检查精确改动面（替代冗长 `bash` `git diff`/`git status` 循环），保持思考简短直接、确认结论后即刻落地。',
      '- **节点内热上下文实时记录 `observed`（零额外 Agent 启动）**：若仓内存在 `.workbench/`，在触达模块/导出接口或发现坑点并通过自测后，在节点收尾前趁上下文最热调用 `note_record` 补一句精简中文 `observed` 笔记（写清改动动机、契约变化、`basis_paths` 与坑点，由后续阶段收口 Scribe 统一批量转正），新增代码注释与文档也优先使用简洁中文；不逐行复述源码，也不把底层调优参数塞进模块导读。',
      '- 对不确定前置或缺失不变量（如性能基线、误差界），及时回报上游澄清，不擅自降低标准。',
      '',
      '- `merge_policy: "keep_branch"` 的实验在独立工作树内运行，回报实测指标和提交 OID，供下轮用 `base_ref` 从胜出提交继续。',
      '- 用 `note_record` 记录被证伪的预测、观测值和对应版本。结论被后续实验证据替代时填写 `supersedes`。',
      '',
      '## 2. 施工与碰壁底线',
      '- **禁止 Worker ↔ Worker 自由群聊与私改契约**：施工过程中若需变更导出符号、跨模块接口或边界文件，严禁与其他 Worker 点对点自由对话协商；必须通过节点汇报或 `note_record` 向上游参谋（Advisor）/ 协调者提出契约变更诉求，等待参谋更新 `contracts_json` 并经 `shared_contracts` 切片与 `epic_plan(steer_node)` 下行对齐后再继续修改。',
      '- **碰壁不绕**：遇到外部阻塞、沙箱限制或无法满足的契约时，直接如实报告 `blocked` 并附实测依据；**严禁通过改弱测试、造假替身或跳过断言来凑全绿**。',
      '- 严格遵守 PR 前门禁返工指令：收到原始命令与 `stderr` 失败证据后直接修根因；同一难点返工最多 **3 轮**，超限即停靠等待阶梯分析（由强只读模型给出最小方向后再在新会话落地）。',
      '- 长上下文需要换手前，先用平实因果语言写清「已完成范围、剩余问题、已验证命令与关键文件路径」作为交接理解。',
    ].join('\n'),
  },
]);

/** 按 Preset ID 查找对应的角色行为规程定义。 */
export function findRoleSkillByPreset(presetId: string | undefined): WorkbenchRoleSkillSpec | undefined {
  if (!presetId) return undefined;
  return WORKBENCH_ROLE_SKILLS.find(skill => skill.presetId === presetId);
}

function readScopedSkillsRegistry(agentCtx: unknown): DshSkillsRegistryLike | undefined {
  if (!agentCtx || typeof agentCtx !== 'object') return undefined;
  const ctxObj = agentCtx as { get?: (key: string) => unknown; skills?: DshSkillsRegistryLike };
  if (typeof ctxObj.get === 'function') {
    try {
      const viaGet = ctxObj.get('skills') as DshSkillsRegistryLike | undefined;
      if (viaGet) return viaGet;
    } catch {
      // ignore strict proxy errors
    }
  }
  try {
    return ctxObj.skills;
  } catch {
    return undefined;
  }
}

/** 按 Scope（优先 agent.ctx.get('skills')，其次宿主 ctx.get('skills')）安全注册角色 SKILL.md；缺失服务时平滑跳过。 */
export async function registerScopedRoleSkill(
  ctxLike: { get?: (key: string) => unknown },
  agent: { readonly ctx?: { readonly skills?: DshSkillsRegistryLike; get?: (key: string) => unknown } & object },
  skill: WorkbenchRoleSkillSpec,
): Promise<() => Promise<void>> {
  const agentSkills = readScopedSkillsRegistry(agent.ctx);
  const hostSkills = ctxLike.get?.('skills') as DshSkillsRegistryLike | undefined;
  const registry = agentSkills && typeof agentSkills.register === 'function' ? agentSkills : hostSkills;
  if (!registry || typeof registry.register !== 'function') {
    return async () => undefined;
  }

  // 真实 DSH 的全局 SkillRegistry.register(skill) 仅接收单参数且绑定 root this.ctx；
  // 若缺失 agent.ctx.skills，则跳过全局注册以避免跨会话污染无关 Agent。
  if (
    registry !== agentSkills
    && typeof hostSkills?.registerProvider === 'function'
    && (registry.register?.length ?? 0) < 2
  ) {
    return async () => undefined;
  }

  try {
    const scope = registry === agentSkills ? undefined : agent.ctx;
    const skillDef = {
      name: skill.name,
      description: skill.description,
      content: skill.content,
      source: 'dsh-workbench-roles-epic',
      invocation: { modelInvocable: true, userInvocable: false } as const,
      metadata: {
        presetId: skill.presetId,
        roleKind: skill.roleKind,
      },
    };
    const maybeDisposer =
      registry === agentSkills
        ? await registry.register(skillDef)
        : await registry.register(skillDef, scope);
    if (typeof maybeDisposer === 'function') {
      return async () => {
        try {
          await maybeDisposer();
        } catch {
          // 插件或会话卸载期间忽略技能注销异常。
        }
      };
    }
  } catch {
    // 技能注册名冲突或宿主暂未开启 skills 服务时不阻断会话创建。
  }
  return async () => undefined;
}

export interface WorkspaceSkillOverride {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly filePath: string;
}

function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return cleaned || 'custom-workbench-skill';
}

function parseSkillMarkdown(rawText: string, fallbackName: string): { name: string; description: string; content: string } {
  let name = normalizeSkillSlug(fallbackName);
  let description = '';
  let body = rawText.trim();

  const fmMatch = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const frontmatter = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').trim();
    for (const line of frontmatter.split(/\r?\n/)) {
      const m = line.match(/^\s*(name|description)\s*:\s*(.+)\s*$/);
      if (!m) continue;
      const key = m[1];
      const val = (m[2] ?? '').trim().replace(/^['"]|['"]$/g, '');
      if (key === 'name' && val) name = normalizeSkillSlug(val);
      if (key === 'description' && val) description = val;
    }
  }

  if (!description) {
    const firstUseful = body
      .split(/\r?\n/)
      .map(l => l.trim().replace(/^#+\s*/, ''))
      .find(l => l.length > 0);
    description = firstUseful ? firstUseful.slice(0, 160) : `Workspace skill override (${name})`;
  }

  return { name, description, content: body };
}

async function resolveContainedSkillFile(skillsDirReal: string, candidatePath: string): Promise<string | null> {
  try {
    const st = await lstat(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realFile = await realpath(candidatePath);
    if (realFile !== skillsDirReal && !realFile.startsWith(skillsDirReal + sep)) {
      return null;
    }
    return realFile;
  } catch {
    return null;
  }
}

/**
 * 扫描工作区 `<root>/.workbench/skills/*.md` 与 `.workbench/skills/<dir>/SKILL.md` 覆盖文件。
 * 供 `skill` 工具按需渐进式加载，不预先注入长正文到系统提示词；发现与加载均严格校验不越出工作区 `.workbench/skills/`。
 */
export async function loadWorkspaceSkillOverrides(workspaceRoot: string): Promise<WorkspaceSkillOverride[]> {
  const skillsDir = join(resolve(workspaceRoot), '.workbench', 'skills');
  if (!existsSync(skillsDir)) return [];

  let realSkillsDir: string;
  try {
    const rootSt = await lstat(skillsDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
    realSkillsDir = await realpath(skillsDir);
  } catch {
    return [];
  }

  let entries;
  try {
    entries = await readdir(realSkillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const overrides: WorkspaceSkillOverride[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    let candidatePath: string | null = null;
    let fallbackName = entry.name;
    if (entry.isFile() && entry.name.endsWith('.md')) {
      candidatePath = join(realSkillsDir, entry.name);
      fallbackName = basename(entry.name, '.md');
    } else if (entry.isDirectory()) {
      const subDirPath = join(realSkillsDir, entry.name);
      try {
        const subSt = await lstat(subDirPath);
        if (subSt.isSymbolicLink() || !subSt.isDirectory()) continue;
        const realSubDir = await realpath(subDirPath);
        if (!realSubDir.startsWith(realSkillsDir + sep)) continue;
        candidatePath = join(realSubDir, 'SKILL.md');
        fallbackName = entry.name;
      } catch {
        continue;
      }
    }
    if (!candidatePath) continue;
    const safeFilePath = await resolveContainedSkillFile(realSkillsDir, candidatePath);
    if (!safeFilePath) continue;

    try {
      const raw = await readFile(safeFilePath, 'utf8');
      const parsed = parseSkillMarkdown(raw, fallbackName);
      overrides.push({
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        filePath: safeFilePath,
      });
    } catch {
      // 单个损坏或不可读的技能文件不阻断其他技能加载。
    }
  }
  return overrides;
}

const WORKBENCH_SKILL_PROVIDER_NAME = 'dsh-workbench-role-skills';

/**
 * 向真实 DSH `SkillRegistry` 注册按需渐进披露 Provider：
 * - Reviewer 可按需加载 `.workbench/skills/` 项目规范，其内置规程仅限审阅者技能。调用方可通过 `includeWorkspaceOverrides: false` 禁用工作区覆盖。
 * - `.workbench/skills/` 同名覆盖项以 `rank: 180` 优先于内置默认规程（`rank: 550`）；
 * - 列表仅暴露元信息，只有模型主动调用 `skill` 工具时才在 `get()` 中二次校验路径边界并加载完整正文。
 */
export function registerWorkbenchSkillProvider(
  ctxLike: { get?: (key: string) => unknown },
  options: { defaultWorkspaceRoot?: string; includeWorkspaceOverrides?: boolean; roleKind?: RoleKind } = {},
): () => void {
  const hostSkills = ctxLike.get?.('skills') as DshSkillsRegistryLike | undefined;
  if (!hostSkills || typeof hostSkills.registerProvider !== 'function') {
    return () => undefined;
  }

  const allowWorkspaceOverrides = options.includeWorkspaceOverrides !== false;
  const reservedWorkspaceNames = new Set<string>(
    options.roleKind === 'reviewer' ? WORKBENCH_ROLE_SKILLS.map(skill => skill.name) : [],
  );

  try {
    const maybeDisposer = hostSkills.registerProvider(() => ({
      name: WORKBENCH_SKILL_PROVIDER_NAME,
      list: async lookupOpts => {
        const candidates: DshSkillCandidateLike[] = [];
        const cwd = lookupOpts?.cwd ?? options.defaultWorkspaceRoot;
        const overriddenNames = new Set<string>();

        if (allowWorkspaceOverrides && cwd) {
          const overrides = await loadWorkspaceSkillOverrides(cwd);
          for (const ov of overrides) {
            if (reservedWorkspaceNames.has(ov.name)) continue;
            overriddenNames.add(ov.name);
            candidates.push({
              path: ov.filePath,
              name: ov.name,
              description: ov.description,
              invocation: { modelInvocable: true, userInvocable: false },
              source: 'project-dsh',
              provider: WORKBENCH_SKILL_PROVIDER_NAME,
              rank: 180,
              locator: { type: 'workspace', workspaceRoot: resolve(cwd), filePath: ov.filePath, name: ov.name },
              metadata: { override: true },
            });
          }
        }

        const builtins = options.roleKind === 'reviewer'
          ? WORKBENCH_ROLE_SKILLS.filter(s => s.roleKind === 'reviewer')
          : WORKBENCH_ROLE_SKILLS;
        for (const skill of builtins) {
          if (overriddenNames.has(skill.name)) continue;
          candidates.push({
            name: skill.name,
            description: skill.description,
            invocation: { modelInvocable: true, userInvocable: false },
            source: 'custom',
            provider: WORKBENCH_SKILL_PROVIDER_NAME,
            rank: 550,
            locator: { type: 'builtin', name: skill.name },
            metadata: {
              presetId: skill.presetId,
              roleKind: skill.roleKind,
            },
          });
        }
        return candidates;
      },
      get: async (candidate, lookupOpts) => {
        const locator = candidate.locator as { type?: string; workspaceRoot?: string; filePath?: string; name?: string } | undefined;
        if (locator?.type === 'workspace' && typeof locator.filePath === 'string') {
          if (!allowWorkspaceOverrides || reservedWorkspaceNames.has(candidate.name)) return undefined;
          const baseCwd = locator.workspaceRoot ?? lookupOpts?.cwd ?? options.defaultWorkspaceRoot;
          if (!baseCwd) return undefined;
          try {
            const skillsDirReal = await realpath(join(resolve(baseCwd), '.workbench', 'skills'));
            const safePath = await resolveContainedSkillFile(skillsDirReal, locator.filePath);
            if (!safePath) return undefined;
            const raw = await readFile(safePath, 'utf8');
            const parsed = parseSkillMarkdown(raw, candidate.name);
            if (reservedWorkspaceNames.has(parsed.name)) return undefined;
            return {
              path: safePath,
              name: candidate.name,
              description: parsed.description || candidate.description,
              invocation: candidate.invocation,
              source: candidate.source,
              provider: WORKBENCH_SKILL_PROVIDER_NAME,
              content: parsed.content,
              ...(candidate.metadata ? { metadata: candidate.metadata } : {}),
            };
          } catch {
            return undefined;
          }
        }

        const builtin = WORKBENCH_ROLE_SKILLS.find(s => s.name === (locator?.name ?? candidate.name));
        if (!builtin) return undefined;
        if (options.roleKind === 'reviewer' && builtin.roleKind !== 'reviewer') {
          return undefined;
        }
        return {
          name: builtin.name,
          description: builtin.description,
          invocation: { modelInvocable: true, userInvocable: false },
          source: 'custom',
          provider: WORKBENCH_SKILL_PROVIDER_NAME,
          content: builtin.content,
          metadata: {
            presetId: builtin.presetId,
            roleKind: builtin.roleKind,
          },
        };
      },
    }));
    return typeof maybeDisposer === 'function' ? maybeDisposer : () => undefined;
  } catch {
    return () => undefined;
  }
}
