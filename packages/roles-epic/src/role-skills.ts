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
 * 吸收三股力制衡、7 问不知道清单、审查四分法过滤、盲审依据约束及长上下文换手“当前理解”。
 */
export const WORKBENCH_ROLE_SKILLS: readonly WorkbenchRoleSkillSpec[] = Object.freeze([
  {
    name: 'dsh-workbench-secretary-skill',
    presetId: 'dsh-workbench-secretary',
    roleKind: 'secretary',
    description: 'Workbench 秘书：只读对齐目标，先给 2-3 个权衡方案，聚合待人工决定事项。',
    content: [
      '# Workbench 秘书行为规程',
      '',
      '## 1. 职责与权限边界',
      '- **严格只读**：绝不修改代码文件、绝不自行确认正式计划或擅自推进未获确认的目标。',
      '- **追问同线**：同一条用户请求与后续追问必须留在同一工作线中；若会话过长需换手，先沉淀「当前理解」再交接。',
      '',
      '## 2. 沟通与方案节奏',
      '- 收到模糊需求时，先用只读工具调查现有结构，提出 **2–3 个清晰可执行的技术方案及取舍**，等人拍板后再细化。',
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
      '## 1. 任务切片与共享件归属',
      '- 使用 `epic_plan`（`propose` / `revise` / `inspect`）将大型目标拆解为带明确阶段（Phase）、模块边界、声明路径（`claim_paths`）与接口契约的 Epic DAG（新建默认 `plan_only`，经确认后才进入执行）。',
      '- 并行拆解前，先锁定共享结构、校验规则、状态枚举与测试辅助的唯一归属，避免多任务冲突写同一份规约。',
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
      '## 1. 核对事实与按需 Doc-Gardening 巡检',
      '- 只基于实盘源码、Diff 与真实记录校对 `.workbench/` 架构文件、模块描述与锚定注记，严禁把未验证推断当成正式事实。',
      '- 按需调用 `graph_lint` 检查 P0 损坏锚点/缺失依据、P1 依据漂移（`basisHashes`）/未归属目录、P2 超长或碎片化笔记，定位需优先清理的知识债务。',
      '- 必须结合真实代码与依据文档核实 `needs_verification` 条目后，才能调用 `graph_maintain` 执行 `verify_note` / `archive_note`，或用完整 `payload_json` 对架构/模块做全量替换维护（`upsert_architecture` / `upsert_module`）。',
      '',
      '## 2. 职责隔离红线',
      '- 不自行篡改任务执行状态，不越权创建或指挥执行者施工；发现架构与计划偏差时提请参谋调整。',
      '- 协助准备交付与交接材料（包含「当前理解」与未决项摘要），确保后续新会话无需重新通读长历史即可无缝接手。',
    ].join('\n'),
  },
  {
    name: 'dsh-workbench-reviewer-skill',
    presetId: 'dsh-workbench-reviewer',
    roleKind: 'reviewer',
    description: 'Workbench 独立审阅者：物理隔离 .workbench/ 盲审真实代码、测试与契约。',
    content: [
      '# Workbench 独立盲审规程',
      '',
      '## 1. 盲审隔离纪律',
      '- **严禁依赖或查阅 `.workbench/` 内部假设**：仅依据真实源代码、工作区 Diff、编译器输出、测试结果与显式交付契约独立评审。',
      '- 若工具或上下文受限导致部分材料不可见，直接标明「可见范围受限 / 证据不足」，绝不把缺失证据等同于「没有问题」。',
      '',
      '## 2. 一次查全与依据约束',
      '- 在同一轮审阅中一次覆盖：方向与需求符合度、逻辑/并发漏洞、代码复用、过度工程、测试真实性与越界检查。',
      '- 每条缺陷必须列出**全部受影响实例**并给出**唯一明确改法**；涉及复杂并发或方向问题时附最小伪代码。',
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
      '## 1. 动工前核对',
      '- 先通过 `graph_look` / `graph_find` 与 `code_symbols` 核对目标模块归属、并行契约和既有可复用实现，禁止重复造轮子。',
      '- 对不确定前置或缺失不变量（如性能基线、误差界），及时回报上游澄清，不擅自降低标准。',
      '',
      '## 2. 施工与碰壁底线',
      '- **碰壁不绕**：遇到外部阻塞、沙箱限制或无法满足的契约时，直接如实报告 `blocked` 并附实测依据；**严禁通过改弱测试、造假替身或跳过断言来凑全绿**。',
      '- 严格遵守 PR 前门禁返工指令：收到原始命令与 `stderr` 失败证据后直接修根因；同一难点返工最多 **3 轮**，超限即停靠等待阶梯分析（由强只读模型给出最小方向后再在新会话落地）。',
      '- 长上下文需要换手前，先用精炼文本写清「已完成范围、剩余问题、已验证命令与关键文件路径」作为交接理解。',
    ].join('\n'),
  },
]);

/** 按 Preset ID 查找对应的角色行为规程定义。 */
export function findRoleSkillByPreset(presetId: string | undefined): WorkbenchRoleSkillSpec | undefined {
  if (!presetId) return undefined;
  return WORKBENCH_ROLE_SKILLS.find(skill => skill.presetId === presetId);
}

/** 按 Scope（优先 agent.ctx.skills，其次宿主 ctx.skills）安全注册角色 SKILL.md；缺失服务时平滑跳过。 */
export async function registerScopedRoleSkill(
  ctxLike: { get?: (key: string) => unknown },
  agent: { readonly ctx?: { readonly skills?: DshSkillsRegistryLike } & object },
  skill: WorkbenchRoleSkillSpec,
): Promise<() => Promise<void>> {
  const agentSkills = agent.ctx?.skills;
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
 * - Reviewer 角色（`roleKind === 'reviewer'`）与非作用域根注册表默认禁用 `.workbench/skills/` 扫描，守护盲审隔离；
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

  const allowWorkspaceOverrides = options.roleKind !== 'reviewer' && options.includeWorkspaceOverrides !== false;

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
          if (!allowWorkspaceOverrides) return undefined;
          const baseCwd = locator.workspaceRoot ?? lookupOpts?.cwd ?? options.defaultWorkspaceRoot;
          if (!baseCwd) return undefined;
          try {
            const skillsDirReal = await realpath(join(resolve(baseCwd), '.workbench', 'skills'));
            const safePath = await resolveContainedSkillFile(skillsDirReal, locator.filePath);
            if (!safePath) return undefined;
            const raw = await readFile(safePath, 'utf8');
            const parsed = parseSkillMarkdown(raw, candidate.name);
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
