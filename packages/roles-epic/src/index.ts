import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import {
  ensureWorkbenchSchema,
  resolveKnowledgeStorage,
  resolveSharedSqlStore,
  type ContextSliceKind,
  type ContextSliceProjection,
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
  type OverlayCollisionEvent,
  type ScribeBatchReadyEvent,
  type ScribeInvalidationServicePort,
  type WorktreeOverlayServicePort,
} from './dispatcher.js';
import { GitWorktreeManager } from './worktree-manager.js';
import {
  detectClaimOverlaps,
  EpicDagService,
  type ClaimOverlapWarning,
  type CreateEpicInput,
  type EpicContract,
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
  knowledgeMode: s.union(['auto', 'repo', 'shadow', 'off'])
    .description('Optional knowledge storage mode for managed worktrees. Defaults to the graph service mode.'),
  defaultWorkspaceRoot: s.string()
    .description('Fallback workspace root when Advisor session cwd is unavailable.'),
  dbPath: s.string()
    .description('Fallback SQLite path when workbenchGraph and orchestrator.store are unavailable (defaults to :memory:).'),
});

export interface RolesEpicConfig {
  knowledgeMode?: 'auto' | 'repo' | 'shadow' | 'off';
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
  upsertEpicContract(
    epicId: string,
    contract: Omit<EpicContract, 'version' | 'updatedAt'> & { version?: number },
    opts?: { updatedBy?: string; workspaceRoot?: string; lineRef?: string },
  ): EpicRecord;
  checkOverlayCollisions(
    epicId: string,
    workspaceRoot: string,
    opts?: { trigger?: OverlayCollisionEvent['trigger'] },
  ): OverlayCollisionEvent | null;
  listOverlayCollisions(epicId?: string): readonly OverlayCollisionEvent[];
  listScribeBatches?(epicId?: string): readonly ScribeBatchReadyEvent[];
  requestPrePrScribeBatch?(
    epicId: string,
    workspaceRoot: string,
    signalOrOpts?: AbortSignal | { scanWorkspaceRoot?: string; signal?: AbortSignal },
  ): Promise<ScribeBatchReadyEvent | null>;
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
      section?: (spec: { name: string; order: number; interpolate?: boolean; text: string }) => unknown;
      context?: (spec: { name: string; order: number; interpolate?: boolean; text: string | (() => string) }) => unknown;
    };
  };
}

interface AgentCreatedPayload {
  agent?: AgentLikeForRoles;
}

export const MAX_ROLE_CONTEXT_TOTAL_BYTES = 12288;

const SHARED_CONTRACTS_SLICE = 'shared_contracts' as unknown as ContextSliceKind;

/**
 * 解析角色预设实际订阅的只读上下文切片列表：
 * - Reviewer 或声明 `hideKnowledgeDir: true` 的预设严格返回空数组，绝不接收 `shared_contracts` 或 `.workbench/` 切片；
 * - 其余非 Reviewer 角色自动补充 `shared_contracts` 切片，并共同受 12 KiB 注水预算约束。
 */
export function resolveRoleContextSlices(preset: WorkbenchRolePreset): readonly ContextSliceKind[] {
  if (preset.hideKnowledgeDir || preset.roleKind === 'reviewer' || preset.defaultContextSlices.length === 0) {
    return [];
  }
  if ((preset.defaultContextSlices as readonly string[]).includes('shared_contracts')) {
    return preset.defaultContextSlices;
  }
  return [...preset.defaultContextSlices, SHARED_CONTRACTS_SLICE];
}

interface RenderedSliceBlock {
  readonly slice: ContextSliceKind;
  readonly res: ContextSliceProjection;
  readonly block: string;
  readonly blockBytes: number;
  readonly overheadBytes: number;
}

function renderSliceBlock(
  slice: ContextSliceKind,
  res: ContextSliceProjection,
): RenderedSliceBlock | null {
  if (res.availability === 'ready' && res.text.length > 0) {
    const header = `[${slice} @ ${res.sourceVersion}]\n`;
    const anomalyLine = res.hiddenAnomalySummary ? `\n[摘要提示] ${res.hiddenAnomalySummary}` : '';
    const block = `${header}${res.text}${anomalyLine}`;
    return {
      slice,
      res,
      block,
      blockBytes: Buffer.byteLength(block, 'utf8'),
      overheadBytes: Buffer.byteLength(`${header}${anomalyLine}`, 'utf8'),
    };
  }
  if (res.availability === 'stale') {
    const block = `[${slice}] 数据已过期：${res.reason ?? 'needs_refresh'}`;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    return { slice, res, block, blockBytes, overheadBytes: blockBytes };
  }
  return null;
}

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

/** 从 workbench-graph 的只读上下文投影器按 12 KiB 总预算与动态注水算法拼装尾部动态上下文。 */
export async function buildRoleContextText(
  provider: RoleContextProvider,
  preset: WorkbenchRolePreset,
): Promise<string> {
  const effectiveSlices = resolveRoleContextSlices(preset);
  if (effectiveSlices.length === 0) {
    return '';
  }

  // 第一轮：按总上限探明各订阅切片的真实需求，unavailable/restricted/empty 切片自然退出、零预算浪费。
  const active: RenderedSliceBlock[] = [];
  for (const slice of effectiveSlices) {
    const res = await provider.project({ slice, maxBytes: MAX_ROLE_CONTEXT_TOTAL_BYTES });
    const rendered = renderSliceBlock(slice, res);
    if (rendered) {
      active.push(rendered);
    }
  }

  if (active.length === 0) return '';

  const fastCombined = active.map(item => item.block).join('\n\n');
  if (Buffer.byteLength(fastCombined, 'utf8') <= MAX_ROLE_CONTEXT_TOTAL_BYTES) {
    return fastCombined;
  }

  // 第二轮：注水式动态重分配——短切片全额保留，剩余配额均分给超长切片后按新限额重投影。
  const sepBytes = Math.max(0, active.length - 1) * 2;
  let remainingBudget = Math.max(0, MAX_ROLE_CONTEXT_TOTAL_BYTES - sepBytes);
  const allocated = new Array<number>(active.length).fill(0);
  let remainingIndices = active
    .map((_, i) => i)
    .sort((a, b) => active[a]!.blockBytes - active[b]!.blockBytes);

  while (remainingIndices.length > 0) {
    const fairShare = Math.floor(remainingBudget / remainingIndices.length);
    const fit = remainingIndices.filter(i => active[i]!.blockBytes <= fairShare);
    if (fit.length > 0) {
      const fitSet = new Set(fit);
      for (const i of fit) {
        allocated[i] = active[i]!.blockBytes;
        remainingBudget -= active[i]!.blockBytes;
      }
      remainingIndices = remainingIndices.filter(i => !fitSet.has(i));
    } else {
      const base = Math.floor(remainingBudget / remainingIndices.length);
      const rem = remainingBudget % remainingIndices.length;
      for (let k = 0; k < remainingIndices.length; k += 1) {
        const idx = remainingIndices[k]!;
        allocated[idx] = base + (k < rem ? 1 : 0);
      }
      break;
    }
  }

  const finalBlocks: string[] = [];
  for (let i = 0; i < active.length; i += 1) {
    const item = active[i]!;
    const quota = allocated[i]!;
    if (item.blockBytes <= quota || item.res.availability !== 'ready') {
      finalBlocks.push(item.block);
      continue;
    }
    const targetTextBytes = Math.max(64, quota - item.overheadBytes);
    const reproj = await provider.project({ slice: item.slice, maxBytes: targetTextBytes });
    const rerendered = renderSliceBlock(item.slice, reproj);
    if (rerendered) {
      finalBlocks.push(rerendered.block);
    }
  }

  if (finalBlocks.length === 0) return '';
  let combined = finalBlocks.join('\n\n');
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
    | (WorktreeOverlayServicePort & ScribeInvalidationServicePort & { getSqlStore?: () => WorkbenchSqlStore })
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
  const worktreeManager = new GitWorktreeManager({
    worktreesRootResolver(realRoot) {
      const graph = ctxLike.get?.('workbenchGraph') as {
        knowledgeMode?: RolesEpicConfig['knowledgeMode'];
        getKnowledgeStorageStatus?: (root: string) => { effectiveMode: 'repo' | 'shadow' | 'off'; shadowBaseRoot?: string };
      } | undefined;
      const storage = graph?.getKnowledgeStorageStatus?.(realRoot) ?? resolveKnowledgeStorage(realRoot);
      const mode = config.knowledgeMode;
      const effectiveMode = mode === undefined || mode === 'auto' ? storage.effectiveMode : mode;
      const base = effectiveMode === 'repo' ? realRoot : storage.shadowBaseRoot ?? resolveKnowledgeStorage(realRoot).shadowBaseRoot;
      return resolve(base, '.workbench', 'local', 'worktrees');
    },
  });
  const dispatcher = new EpicDispatcher(epicService, {
    worktreeManager,
    launcher: createDshWorkerLauncher(ctxLike),
    maxConcurrency: config.maxConcurrency ?? 2,
    isolationMode: config.isolationMode ?? 'overlap_gate',
    ...(workbenchGraph ? { overlayService: workbenchGraph, scribeInvalidationService: workbenchGraph } : {}),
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
    upsertEpicContract: (epicId, contract, opts) => {
      const updated = epicService.upsertEpicContract(epicId, contract, opts);
      const effectiveRoot = opts?.workspaceRoot ?? config.defaultWorkspaceRoot;
      if (effectiveRoot) {
        const overlaySvc = dispatcher.getOverlayService();
        const saved = updated.contracts.find(c => c.id === contract.id.trim());
        if (saved && typeof overlaySvc?.publishSharedContractNote === 'function') {
          try {
            overlaySvc.publishSharedContractNote({
              workspaceRoot: effectiveRoot,
              contractId: saved.id,
              moduleId: saved.moduleId,
              summary: saved.summary,
              ...(saved.paths ? { paths: saved.paths } : {}),
              epicId: updated.id,
              ...(opts?.lineRef ?? updated.lineRef ? { lineRef: opts?.lineRef ?? updated.lineRef } : {}),
              ...(saved.version !== undefined ? { version: saved.version } : {}),
              ...(saved.updatedBy ? { authorRole: saved.updatedBy } : {}),
            });
          } catch {
            // 共享契约投影失败不阻断本地 contracts_json 持久化。
          }
        }
        dispatcher.checkOverlayCollisions(updated.id, effectiveRoot, { trigger: 'contract_changed' });
      }
      return updated;
    },
    checkOverlayCollisions: (epicId, workspaceRoot, opts) =>
      dispatcher.checkOverlayCollisions(epicId, workspaceRoot, opts),
    listOverlayCollisions: epicId => dispatcher.listOverlayCollisions(epicId),
    listScribeBatches: epicId => dispatcher.listScribeBatches(epicId),
    requestPrePrScribeBatch: (epicId, workspaceRoot, signalOrOpts) =>
      dispatcher.requestPrePrScribeBatch(epicId, workspaceRoot, signalOrOpts),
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

  // 若 sessionController 或 workbenchGraph 在 roles-epic 之后异步就绪，则自动补挂默认派发器与覆盖层端口。
  (ctx as unknown as { inject?: (deps: string[], callback: (child: Context) => void) => void }).inject?.(
    ['sessionController'],
    childCtx => {
      const launcher = createDshWorkerLauncher(childCtx as unknown as StructuralContextLike);
      if (launcher) {
        dispatcher.setLauncher(launcher);
      }
    },
  );
  (ctx as unknown as { inject?: (deps: string[], callback: (child: Context) => void) => void }).inject?.(
    ['workbenchGraph'],
    childCtx => {
      const graph = (childCtx as unknown as StructuralContextLike).get?.('workbenchGraph') as
        | (WorktreeOverlayServicePort & ScribeInvalidationServicePort)
        | undefined;
      if (graph && !dispatcher.getOverlayService()) {
        dispatcher.setOverlayService(graph);
      }
      if (graph && !dispatcher.getScribeInvalidationService()) {
        dispatcher.setScribeInvalidationService(graph);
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

  const readAgentCtxService = <T>(agentCtx: unknown, key: string): T | undefined => {
    if (!agentCtx || typeof agentCtx !== 'object') return undefined;
    const obj = agentCtx as Record<string, unknown> & { get?: (k: string) => unknown };
    if (typeof obj.get === 'function') {
      try {
        const v = obj.get(key) as T | undefined;
        if (v !== undefined) return v;
      } catch {
        // ignore
      }
    }
    try {
      return obj[key] as T | undefined;
    } catch {
      return undefined;
    }
  };

/** 判定工作区是否已存在正式 `.workbench/` 架构或知识笔记（忽略纯运行态 `.workbench/local/`）。 */
function hasWorkbenchKnowledgeBase(workspaceRoot: string | null | undefined): boolean {
  if (!workspaceRoot) return false;
  return (
    existsSync(join(workspaceRoot, '.workbench', 'architecture.json'))
    || existsSync(join(workspaceRoot, '.workbench', 'architecture.md'))
    || existsSync(join(workspaceRoot, '.workbench', 'notes'))
  );
}

/** 面向已启用 `.workbench/` 知识库工作区的默认阶段工具指引（静态、`interpolate: false`，不禁用 `bash`）。 */
const WORKBENCH_FULL_TOOL_GUIDE = [
  '# Workbench Precision Workflow',
  'Stay fast, direct, and minimal (keep `bash` for builds, tests, and targeted scripts):',
  '1. **Locate**: Start with `graph_look("architecture")` or `graph_find` (instead of `cat .workbench/*.json` via `bash`) and `code_symbols` (`query`/`prefix`/`path`) to locate TS, Python, or C/C++ declarations in one shot instead of repeated `bash` `grep`/`find`/`sed` scans.',
  '2. **Edit & Test**: Read only targeted lines, batch independent reads, apply edits directly, and run focused build/test commands via `bash`.',
  '3. **Review & Close**: After tests pass, call `workspace_diff` once to confirm exact changes (instead of `bash` `git status`/`git diff`). Record one brief `note_record` only if a contract changed or a non-obvious pitfall was verified (omit `trust_state` so it defaults to `"observed"`, and pass `supersedes` when replacing an older rule).',
  '4. **Precision**: Do not load extra role skills unless needed; keep reasoning brief and stop as soon as verification passes.',
].join('\n');

/** 面向无 `.workbench/` 知识库的普通代码仓阶段工具指引（静态、`interpolate: false`，不禁用 `bash`，不诱导空探 `.workbench/`）。 */
const CODE_ONLY_TOOL_GUIDE = [
  '# Code Precision Workflow',
  'Stay fast, direct, and minimal (keep `bash` for builds, tests, and targeted scripts):',
  '1. **Locate**: Call `code_symbols` (`query`/`prefix`/`path`) to locate TypeScript, Python, or C/C++ declarations directly instead of repeated `bash` `grep`/`find`/`sed` scans. This repository has no `.workbench/` knowledge base—do not probe `.workbench/`, call `graph_find`/`graph_look`/`note_record`, or load Workbench role skills.',
  '2. **Edit & Test**: Read only targeted lines around matched symbols, batch independent reads, apply edits directly, and run focused build/test commands via `bash`.',
  '3. **Review**: After tests pass, call `workspace_diff` once to verify exact changed files and line counts (instead of verbose `bash` `git status`/`git diff`).',
  '4. **Precision**: Keep reasoning short and concrete; stop exploring once the target code and tests pass.',
].join('\n');

const WORKBENCH_SHADOW_TOOL_GUIDE = [
  '# Shadow Workbench Workflow',
  'Shadow Workbench knowledge is enabled outside this repository. Knowledge writes leave its Git status unchanged.',
  'Use `code_symbols` to locate declarations and `graph_find` or `graph_look` to consult architecture and notes.',
  'Keep `bash` for builds and tests. Review changes with `workspace_diff`. Use `note_record` for a changed contract or a verified pitfall.',
].join('\n');

const selectDefaultToolGuide = (workspaceRoot: string | null | undefined, preferFull = false): string => {
  if (workspaceRoot) {
    const graph = ctxLike.get?.('workbenchGraph') as {
      getKnowledgeStorageStatus?: (root: string) => { effectiveMode: 'off' | 'shadow' | 'repo' };
    } | undefined;
    const mode = graph?.getKnowledgeStorageStatus?.(workspaceRoot)?.effectiveMode;
    if (mode === 'off') return CODE_ONLY_TOOL_GUIDE;
    if (mode === 'shadow') return WORKBENCH_SHADOW_TOOL_GUIDE;
    if (mode === 'repo') return WORKBENCH_FULL_TOOL_GUIDE;
  }
  return preferFull || hasWorkbenchKnowledgeBase(workspaceRoot) ? WORKBENCH_FULL_TOOL_GUIDE : CODE_ONLY_TOOL_GUIDE;
};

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
          { ctx: ctxLike },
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
        interpolate: false,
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
      // 仅对非 Reviewer 的作用域 SkillRegistry 挂载工作区 `.workbench/skills/` 覆盖（必须经 ctx.get 避开 Cordis 严格代理抛错）。
      const presetAgentSkills = readAgentCtxService<DshSkillsRegistryLike>(agent.ctx, 'skills');
      if (!preset.hideKnowledgeDir && typeof presetAgentSkills?.registerProvider === 'function') {
        const resolvedAgentRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
        const disposeAgentProvider = registerWorkbenchSkillProvider(
          { get: (k: string) => (k === 'skills' ? presetAgentSkills : undefined) },
          {
            includeWorkspaceOverrides: true,
            roleKind: preset.roleKind,
            ...(resolvedAgentRoot ? { defaultWorkspaceRoot: resolvedAgentRoot } : {}),
          },
        );
        syncDisposers.push(disposeAgentProvider);
      }

      // 仅对非 Reviewer（`effectiveSlices.length > 0` 且 `!hideKnowledgeDir`）挂接尾部动态只读上下文投影（含 `shared_contracts`）。
      // DSH `SystemPrompt.context()` 要求同步 `() => string` 回调且默认启用 `{{var}}` 插值，因此后台异步刷新缓存快照并显式设置 `interpolate: false`。
      const effectiveSlices = resolveRoleContextSlices(preset);
      if (!preset.hideKnowledgeDir && effectiveSlices.length > 0) {
        let cachedRoleContext = '';
        let refreshInFlight = false;
        let lastRefreshMs = 0;
        const ROLE_CONTEXT_REFRESH_COOLDOWN_MS = 1000;

        const refreshRoleContext = (): void => {
          if (disposed || refreshInFlight) return;
          refreshInFlight = true;
          void (async () => {
            try {
              const rawRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent);
              if (!rawRoot) {
                cachedRoleContext = '';
                return;
              }
              const graph = ctxLike.get?.('workbenchGraph') as WorkbenchGraphService | undefined;
              if (!graph || typeof graph.createRoleContextProvider !== 'function') {
                cachedRoleContext = '';
                return;
              }
              const realRoot = await realpath(resolve(rawRoot));
              const provider = graph.createRoleContextProvider({
                role: preset.roleKind,
                repoKey: repoKeyFor(realRoot),
                workspaceRoot: realRoot,
                ...(agent.session?.id ? { sessionId: agent.session.id } : {}),
                allowedSlices: effectiveSlices,
              });
              const rendered = await buildRoleContextText(provider, preset);
              if (!disposed) {
                cachedRoleContext = rendered;
                lastRefreshMs = Date.now();
              }
            } catch {
              // 保留最近一次有效快照，避免瞬时异常清空角色上下文。
            } finally {
              refreshInFlight = false;
            }
          })();
        };

        refreshRoleContext();

        const ctxHandle = agent.ctx.systemPrompt?.context?.({
          name: 'dsh-workbench-role-context',
          order: preset.order,
          interpolate: false,
          text: () => {
            if (!refreshInFlight && Date.now() - lastRefreshMs >= ROLE_CONTEXT_REFRESH_COOLDOWN_MS) {
              refreshRoleContext();
            }
            return cachedRoleContext;
          },
        });
        if (typeof ctxHandle === 'function') {
          syncDisposers.push(ctxHandle as () => void);
        }
      }
      return;
    }

    // 非 Preset 按角色 sessionId 前缀挂载（保留完整工具包括 bash，仅补充角色专属工具、提示词与 SKILL.md，不限制工具白名单）。
    if (typeof agent.id === 'string') {
      const idRole: 'worker' | 'advisor' | 'scribe' | 'reviewer' | null =
        agent.id.startsWith('worker-')
          ? 'worker'
          : agent.id.startsWith('advisor-')
            ? 'advisor'
            : agent.id.startsWith('scribe-')
              ? 'scribe'
              : agent.id.startsWith('reviewer-')
                ? 'reviewer'
                : null;
      if (idRole) {
        attachedAgents.add(agent);
        if (idRole === 'advisor' && typeof agent.ctx.tools?.register === 'function') {
          const advisorTools = createAdvisorEpicTools(
            epicService,
            (exec: AdvisorToolRunContext) =>
              resolveStrictAgentWorkspaceRoot(ctxLike, (exec.agent ?? agent) as AgentLikeForRoles)
              ?? config.defaultWorkspaceRoot
              ?? process.cwd(),
            { ctx: ctxLike },
          );
          for (const tool of advisorTools) {
            const disposeTool = agent.ctx.tools.register(tool);
            if (typeof disposeTool === 'function') {
              syncDisposers.push(disposeTool);
            }
          }
        }
        const rolePreset = WORKBENCH_ROLE_PRESETS.find(p => p.roleKind === idRole);
        if (rolePreset) {
          agent.ctx.systemPrompt?.section?.({
            name: 'dsh-workbench-role',
            order: rolePreset.order,
            interpolate: false,
            text: rolePreset.systemPromptRole,
          });
        } else if (idRole === 'worker') {
          const workerRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
          agent.ctx.systemPrompt?.section?.({
            name: 'dsh-workbench-tool-guide',
            order: 65,
            interpolate: false,
            text: selectDefaultToolGuide(workerRoot, true),
          });
        }
        const roleSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === idRole);
        if (roleSkill) {
          void registerScopedRoleSkill(ctxLike, agent, roleSkill).then(disposeSkill => {
            if (disposed) {
              return disposeSkill();
            }
            asyncDisposers.push(disposeSkill);
          });
        }
        const roleAgentSkills = readAgentCtxService<DshSkillsRegistryLike>(agent.ctx, 'skills');
        if (idRole !== 'reviewer' && typeof roleAgentSkills?.registerProvider === 'function') {
          const resolvedRoleRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
          const disposeRoleProvider = registerWorkbenchSkillProvider(
            { get: (k: string) => (k === 'skills' ? roleAgentSkills : undefined) },
            {
              includeWorkspaceOverrides: true,
              roleKind: idRole,
              ...(resolvedRoleRoot ? { defaultWorkspaceRoot: resolvedRoleRoot } : {}),
            },
          );
          syncDisposers.push(disposeRoleProvider);
        }
        return;
      }
    }

    // 默认非 Preset / 非角色前缀会话（如普通单 Agent `dsh`）：按工作区是否存在 `.workbench/` 知识库注入对应静态阶段指引（不禁用 bash、不触碰 Reviewer）。
    attachedAgents.add(agent);
    const plainRoot = resolveStrictAgentWorkspaceRoot(ctxLike, agent) ?? config.defaultWorkspaceRoot;
    agent.ctx.systemPrompt?.section?.({
      name: 'dsh-workbench-tool-guide',
      order: 65,
      interpolate: false,
      text: selectDefaultToolGuide(plainRoot, false),
    });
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
