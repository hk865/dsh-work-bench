import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import {
  ensureWorkbenchSchema,
  resolveSharedSqlStore,
  type RoleContextProvider,
  type WorkbenchGraphService,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';
import {
  createDshWorkerLauncher,
  EpicDispatcher,
  type DispatchRunnableResult,
  type EpicIsolationMode,
  type EpicLifecycleEvent,
  type OverlapGateRecord,
} from './dispatcher.js';
import type { GitWorktreeManager } from './worktree-manager.js';
import {
  detectClaimOverlaps,
  EpicDagService,
  type ClaimOverlapWarning,
  type CreateEpicInput,
  type EpicDagNode,
  type EpicNodeDisposition,
  type EpicNodeStatus,
  type EpicRecord,
  type ReviseEpicInput,
} from './epic-service.js';
import {
  askReadOnly,
  interveneSafepoint,
  type AskReadOnlyInput,
  type AskReadOnlyResult,
  type InterveneSafepointInput,
  type InterveneSafepointResult,
  type StructuralContextLike,
} from './interaction.js';
import {
  WORKBENCH_ROLE_PRESETS,
  findWorkbenchRolePreset,
  registerWorkbenchPresets,
  type RegisterPresetsResult,
  type WorkbenchRolePreset,
} from './presets.js';
import {
  findRoleSkillByPreset,
  registerScopedRoleSkill,
  registerWorkbenchSkillProvider,
  WORKBENCH_ROLE_SKILLS,
  type DshSkillsRegistryLike,
} from './role-skills.js';
import {
  createAdvisorEpicTools,
  type AdvisorToolDefinition,
  type AdvisorToolRunContext,
} from './tools.js';

export const name = 'dsh-workbench-roles-epic';

export const Config = s.object({
  defaultPlanOnly: s.boolean().default(true)
    .description('Default Epic DAG creation mode requiring explicit confirmation before worker execution.'),
  maxConcurrency: s.number().default(2)
    .description('Maximum concurrent active nodes dispatched per Epic when no module/path claim overlaps exist.'),
  isolationMode: s.union(['overlap_gate', 'worktree']).default('overlap_gate')
    .description('Concurrency isolation mode between sibling nodes: overlap_gate or git worktree.'),
  defaultWorkspaceRoot: s.string()
    .description('Fallback workspace root when Advisor session cwd is unavailable.'),
  dbPath: s.string()
    .description('Fallback SQLite path when workbenchGraph and orchestrator.store are unavailable (defaults to :memory:).'),
});

export interface RolesEpicConfig {
  defaultPlanOnly?: boolean;
  maxConcurrency?: number;
  isolationMode?: EpicIsolationMode;
  defaultWorkspaceRoot?: string;
  dbPath?: string;
}

export interface RolesEpicService {
  readonly defaultPlanOnly: boolean;
  readonly epics: EpicDagService;
  readonly dispatcher: EpicDispatcher;
  readonly presets: readonly WorkbenchRolePreset[];
  createEpic(input: CreateEpicInput): EpicRecord;
  reviseEpic(epicId: string, input: ReviseEpicInput): EpicRecord;
  confirmEpic(epicId: string): EpicRecord;
  confirmAndDispatch(epicId: string, opts?: { workspaceRoot?: string; signal?: AbortSignal }): Promise<{
    epic: EpicRecord;
    dispatch: DispatchRunnableResult;
  }>;
  updateNodeStatus(
    epicId: string,
    nodeId: string,
    status: EpicNodeStatus,
    ticketIdOrOpts?: string | null | { ticketId?: string | null; statusReason?: string },
  ): EpicRecord;
  setNodeDisposition(
    epicId: string,
    nodeId: string,
    disposition: EpicNodeDisposition,
    options?: { reason?: string; replacedByTaskId?: string | null },
  ): EpicRecord;
  getRunnableNodes(epicId: string): EpicDagNode[];
  getReadyNodes(epicId: string): EpicDagNode[];
  getEpic(epicId: string): EpicRecord | null;
  listEpics(repoKey?: string): EpicRecord[];
  cancelEpic(epicId: string): EpicRecord;
  findNodesByModuleOrPath(
    repoKey: string,
    query: { moduleId?: string; path?: string; includeCompleted?: boolean },
  ): Array<{ epicId: string; epicTitle: string; node: EpicDagNode }>;
  findNodeBySession(sessionId: string, repoKey?: string): { epicId: string; epicTitle: string; node: EpicDagNode } | null;
  detectClaimOverlaps(nodes: readonly EpicDagNode[]): ClaimOverlapWarning[];
  onEpicEvent(listener: (event: EpicLifecycleEvent) => void): () => void;
  askReadOnly(input: AskReadOnlyInput): Promise<AskReadOnlyResult>;
  interveneSafepoint(input: InterveneSafepointInput): Promise<InterveneSafepointResult>;
  registerPresets(): Promise<RegisterPresetsResult>;
  listOverlapGates(epicId: string, workspaceRoot?: string): OverlapGateRecord[];
  releaseOverlapGate(
    epicId: string,
    gateId: string,
    opts?: { releasedBy?: string; resolution?: string; workspaceRoot?: string },
  ): OverlapGateRecord | null;
  readonly worktreeManager: GitWorktreeManager;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    rolesEpic: RolesEpicService;
  }
}

interface AgentLikeForRoles {
  id?: string;
  preset?: string;
  session?: {
    id?: string;
    header?: { cwd?: string };
  };
  ctx?: {
    tools?: {
      register?: (tool: AdvisorToolDefinition) => (() => void) | void;
      restrict?: (restriction: { allow?: readonly string[]; deny?: readonly string[] }) => unknown;
    };
    skills?: DshSkillsRegistryLike;
    systemPrompt?: {
      section?: (spec: { name: string; order: number; text: string }) => unknown;
      context?: (spec: { name: string; order: number; text: string | (() => string | Promise<string>) }) => unknown;
    };
  };
}

interface AgentCreatedPayload {
  agent?: AgentLikeForRoles;
}

const MAX_ROLE_CONTEXT_TOTAL_BYTES = 4096;

function resolveStrictAgentWorkspaceRoot(
  ctxLike: StructuralContextLike,
  agent: AgentLikeForRoles,
): string | null {
  const wd = ctxLike.get?.('workingDirectory') as { get?: (session: unknown) => string | undefined } | undefined;
  const fromWd = agent.session ? wd?.get?.(agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = agent.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  return null;
}

function repoKeyFor(realRoot: string): string {
  return createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 16);
}

/** 从 workbench-graph 的只读上下文投影器按严格字节预算拼装尾部动态上下文。 */
async function buildRoleContextText(
  provider: RoleContextProvider,
  preset: WorkbenchRolePreset,
): Promise<string> {
  if (preset.hideKnowledgeDir || preset.defaultContextSlices.length === 0) {
    return '';
  }

  const perSliceBudget = Math.max(
    256,
    Math.floor(MAX_ROLE_CONTEXT_TOTAL_BYTES / preset.defaultContextSlices.length),
  );
  const blocks: string[] = [];

  for (const slice of preset.defaultContextSlices) {
    const res = await provider.project({ slice, maxBytes: perSliceBudget });
    if (res.availability === 'ready' && res.text.length > 0) {
      const anomalyLine = res.hiddenAnomalySummary ? `\n[摘要提示] ${res.hiddenAnomalySummary}` : '';
      blocks.push(`[${slice} @ ${res.sourceVersion}]\n${res.text}${anomalyLine}`);
    } else if (res.availability === 'stale') {
      blocks.push(`[${slice}] 数据已过期：${res.reason ?? 'needs_refresh'}`);
    }
  }

  if (blocks.length === 0) return '';
  let combined = blocks.join('\n\n');
  if (Buffer.byteLength(combined, 'utf8') > MAX_ROLE_CONTEXT_TOTAL_BYTES) {
    let acc = '';
    let bytes = 0;
    for (const ch of combined) {
      const chBytes = Buffer.byteLength(ch, 'utf8');
      if (bytes + chBytes > MAX_ROLE_CONTEXT_TOTAL_BYTES) break;
      acc += ch;
      bytes += chBytes;
    }
    combined = acc;
  }
  return combined;
}

export function apply(ctx: Context, config: RolesEpicConfig = {}): void {
  const ctxLike = ctx as unknown as StructuralContextLike;
  const workbenchGraph = ctxLike.get?.('workbenchGraph') as
    | { getSqlStore?: () => WorkbenchSqlStore }
    | undefined;

  let closeSql: () => void = () => undefined;
  let store: WorkbenchSqlStore;
  if (workbenchGraph && typeof workbenchGraph.getSqlStore === 'function') {
    store = workbenchGraph.getSqlStore();
    ensureWorkbenchSchema(store);
  } else {
    const resolved = resolveSharedSqlStore(ctxLike, config.dbPath ?? ':memory:');
    store = resolved.store;
    closeSql = resolved.close;
  }

  const epicService = new EpicDagService(store);
  const dispatcher = new EpicDispatcher(epicService, {
    launcher: createDshWorkerLauncher(ctxLike),
    maxConcurrency: config.maxConcurrency ?? 2,
    isolationMode: config.isolationMode ?? 'overlap_gate',
  });
  const defaultPlanOnly = config.defaultPlanOnly ?? true;

  const service: RolesEpicService = {
    defaultPlanOnly,
    epics: epicService,
    dispatcher,
    presets: WORKBENCH_ROLE_PRESETS,
    createEpic: input => {
      const created = epicService.createEpic({
        ...input,
        mode: input.mode ?? (defaultPlanOnly ? 'plan_only' : 'execute'),
      });
      dispatcher.emitEvent({ type: 'epic_created', epicId: created.id, status: created.status });
      return created;
    },
    reviseEpic: (epicId, input) => {
      const revised = epicService.reviseEpic(epicId, input);
      dispatcher.emitEvent({ type: 'epic_revised', epicId: revised.id, revision: revised.revision ?? 1 });
      return revised;
    },
    confirmEpic: epicId => {
      const confirmed = epicService.confirmEpic(epicId);
      dispatcher.emitEvent({ type: 'epic_confirmed', epicId: confirmed.id });
      return confirmed;
    },
    confirmAndDispatch: async (epicId, opts) => {
      const epic = epicService.confirmEpic(epicId);
      dispatcher.emitEvent({ type: 'epic_confirmed', epicId: epic.id });
      const dispatch = await dispatcher.dispatchRunnable(epic.id, {
        ...(opts?.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : config.defaultWorkspaceRoot ? { workspaceRoot: config.defaultWorkspaceRoot } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      return { epic: epicService.getEpic(epic.id) ?? epic, dispatch };
    },
    updateNodeStatus: (epicId, nodeId, status, ticketIdOrOpts) =>
      epicService.updateNodeStatus(epicId, nodeId, status, ticketIdOrOpts),
    setNodeDisposition: (epicId, nodeId, disposition, options) => {
      const updated = epicService.setNodeDisposition(epicId, nodeId, disposition, options);
      dispatcher.emitEvent({ type: 'epic_revised', epicId: updated.id, revision: updated.revision ?? 1 });
      return updated;
    },
    getRunnableNodes: epicId => epicService.getRunnableNodes(epicId),
    getReadyNodes: epicId => epicService.getReadyNodes(epicId),
    getEpic: epicId => epicService.getEpic(epicId),
    listEpics: repoKey => epicService.listEpics(repoKey),
    cancelEpic: epicId => epicService.cancelEpic(epicId),
    findNodesByModuleOrPath: (repoKey, query) => epicService.findNodesByModuleOrPath(repoKey, query),
    findNodeBySession: (sessionId, repoKey) => epicService.findNodeBySession(sessionId, repoKey),
    detectClaimOverlaps,
    onEpicEvent: listener => dispatcher.onEvent(listener),
    askReadOnly: input => askReadOnly(ctxLike, input),
    interveneSafepoint: input => interveneSafepoint(ctxLike, input),
    registerPresets: () => registerWorkbenchPresets(ctxLike),
    listOverlapGates: (epicId, workspaceRoot) =>
      dispatcher.listOverlapGates(epicId, workspaceRoot ?? config.defaultWorkspaceRoot),
    releaseOverlapGate: (epicId, gateId, opts) =>
      dispatcher.releaseOverlapGate(epicId, gateId, {
        ...(opts ?? {}),
        ...(opts?.workspaceRoot ? {} : config.defaultWorkspaceRoot ? { workspaceRoot: config.defaultWorkspaceRoot } : {}),
      }),
    worktreeManager: dispatcher.getWorktreeManager(),
  };

  // 若 sessionController 在 roles-epic 之后异步就绪，则自动补挂默认 Worker 派发器。
  (ctx as unknown as { inject?: (deps: string[], callback: (child: Context) => void) => void }).inject?.(
    ['sessionController'],
    childCtx => {
      const launcher = createDshWorkerLauncher(childCtx as unknown as StructuralContextLike);
      if (launcher) {
        dispatcher.setLauncher(launcher);
      }
    },
  );

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('rolesEpic', service);

  const registeredRegistries = new WeakSet<object>();
  const presetDisposers: Array<() => Promise<void>> = [];

  const syncDisposers: Array<() => void> = [];
  const asyncDisposers: Array<() => Promise<void>> = [];
  const attachedAgents = new WeakSet<object>();
  let disposed = false;

  const ensurePresetsRegistered = async (targetCtx: StructuralContextLike): Promise<void> => {
    const registry = targetCtx.get?.('agentPresets');
    if (!registry || typeof registry !== 'object' || registeredRegistries.has(registry)) return;
    registeredRegistries.add(registry);
    const res = await registerWorkbenchPresets(targetCtx);
    asyncDisposers.push(res.dispose);
  };

  void ensurePresetsRegistered(ctxLike);

  // M5-A: 全局层仅挂载内置角色规程，禁止经由全局 SkillRegistry 向 Reviewer 暴露工作区 `.workbench/skills/`。
  const disposeSkillProvider = registerWorkbenchSkillProvider(ctxLike, {
    ...(config.defaultWorkspaceRoot ? { defaultWorkspaceRoot: config.defaultWorkspaceRoot } : {}),
    includeWorkspaceOverrides: false,
  });
  syncDisposers.push(disposeSkillProvider);

  // 非阻塞动态监听：避免因 agentPresets 挂载时机晚于 roles-epic 而阻塞启动。
  (ctx as unknown as { inject?: (deps: string[], callback: (child: Context) => void) => void }).inject?.(
    ['agentPresets'],
    childCtx => {
      void ensurePresetsRegistered(childCtx as unknown as StructuralContextLike);
    },
  );

  const attachRoleToAgent = (agent: AgentLikeForRoles | undefined): void => {
    if (disposed || !agent || !agent.ctx || attachedAgents.has(agent)) return;

    const preset = findWorkbenchRolePreset(agent.preset);
    if (preset) {
      attachedAgents.add(agent);
      // 仅对 Advisor 注册 `epic_plan` 聚合工具，先注册工具再应用 allowTools 白名单。
      if (preset.roleKind === 'advisor' && typeof agent.ctx.tools?.register === 'function') {
        const advisorTools = createAdvisorEpicTools(
          epicService,
          (exec: AdvisorToolRunContext) =>
            resolveStrictAgentWorkspaceRoot(ctxLike, (exec.agent ?? agent) as AgentLikeForRoles)
            ?? config.defaultWorkspaceRoot
            ?? process.cwd(),
        );
        for (const tool of advisorTools) {
          const disposeTool = agent.ctx.tools.register(tool);
          if (typeof disposeTool === 'function') {
            syncDisposers.push(disposeTool);
          }
        }
      }
      agent.ctx.tools?.restrict?.({ allow: [...preset.allowTools] });
      agent.ctx.systemPrompt?.section?.({
        name: 'dsh-workbench-role',
        order: preset.order,
        text: preset.systemPromptRole,
      });

      const skill = findRoleSkillByPreset(preset.id);
      if (skill) {
        void registerScopedRoleSkill(ctxLike, agent, skill).then(disposeSkill => {
          if (disposed) {
            return disposeSkill();
          }
          asyncDisposers.push(disposeSkill);
        });
      }
      // 仅对非 Reviewer 的作用域 SkillRegistry 挂载工作区 `.workbench/skills/` 覆盖。
      if (!preset.hideKnowledgeDir && typeof agent.ctx.skills?.registerProvider === 'function') {
        const resolvedAgentRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
        const disposeAgentProvider = registerWorkbenchSkillProvider(
          { get: (k: string) => (k === 'skills' ? agent.ctx?.skills : undefined) },
          {
            includeWorkspaceOverrides: true,
            roleKind: preset.roleKind,
            ...(resolvedAgentRoot ? { defaultWorkspaceRoot: resolvedAgentRoot } : {}),
          },
        );
        syncDisposers.push(disposeAgentProvider);
      }

      // 仅对非 Reviewer（`defaultContextSlices.length > 0` 且 `!hideKnowledgeDir`）挂接尾部动态只读上下文投影。
      if (!preset.hideKnowledgeDir && preset.defaultContextSlices.length > 0) {
        const ctxHandle = agent.ctx.systemPrompt?.context?.({
          name: 'dsh-workbench-role-context',
          order: preset.order,
          text: async () => {
            const rawRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent);
            if (!rawRoot) return '';
            const graph = ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined;
            if (!graph || typeof graph.createRoleContextProvider !== 'function') return '';
            try {
              const realRoot = await realpath(resolve(rawRoot));
              const provider = graph.createRoleContextProvider({
                role: preset.roleKind,
                repoKey: repoKeyFor(realRoot),
                workspaceRoot: realRoot,
                ...(agent.session?.id ? { sessionId: agent.session.id } : {}),
                allowedSlices: preset.defaultContextSlices,
              });
              return await buildRoleContextText(provider, preset);
            } catch {
              return '';
            }
          },
        });
        if (typeof ctxHandle === 'function') {
          syncDisposers.push(ctxHandle as () => void);
        }
      }
      return;
    }

    // Worker 会话：不改变工具限制或 section，仅挂载 Worker 中文行为规程 SKILL.md 与工作区覆盖。
    if (typeof agent.id === 'string' && agent.id.startsWith('worker-')) {
      attachedAgents.add(agent);
      const workerSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker');
      if (workerSkill) {
        void registerScopedRoleSkill(ctxLike, agent, workerSkill).then(disposeSkill => {
          if (disposed) {
            return disposeSkill();
          }
          asyncDisposers.push(disposeSkill);
        });
      }
      if (typeof agent.ctx.skills?.registerProvider === 'function') {
        const resolvedWorkerRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
        const disposeWorkerProvider = registerWorkbenchSkillProvider(
          { get: (k: string) => (k === 'skills' ? agent.ctx?.skills : undefined) },
          {
            includeWorkspaceOverrides: true,
            roleKind: 'worker',
            ...(resolvedWorkerRoot ? { defaultWorkspaceRoot: resolvedWorkerRoot } : {}),
          },
        );
        syncDisposers.push(disposeWorkerProvider);
      }
    }
  };

  const existingAgents = ctxLike.get?.('agents') as { list?: () => AgentLikeForRoles[] } | undefined;
  for (const existing of existingAgents?.list?.() ?? []) {
    attachRoleToAgent(existing);
  }

  const offCreated = (
    ctx as unknown as { on(event: string, listener: (payload: AgentCreatedPayload) => void): () => void }
  ).on('agent/created', payload => {
    attachRoleToAgent(payload?.agent);
  });
  if (typeof offCreated === 'function') {
    syncDisposers.push(offCreated);
  }

  ctx.effect(() => async () => {
    disposed = true;
    for (const dispose of syncDisposers) {
      try {
        dispose();
      } catch {
        // 卸载期间忽略监听清理异常。
      }
    }
    for (const dispose of [...presetDisposers, ...asyncDisposers]) {
      await dispose().catch(() => undefined);
    }
    epicService.close();
    closeSql();
  });
}

export * from './presets.js';
export * from './role-skills.js';
export * from './epic-service.js';
export * from './interaction.js';
export * from './tools.js';
export * from './dispatcher.js';
export * from './worktree-manager.js';
