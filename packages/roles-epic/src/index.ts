import type { Context } from '@deepseek-ai/cordis';
import s from '@deepseek-ai/schemastery';
import {
  ensureWorkbenchSchema,
  resolveSharedSqlStore,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';
import {
  EpicDagService,
  type CreateEpicInput,
  type EpicDagNode,
  type EpicNodeStatus,
  type EpicRecord,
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

export const name = 'dsh-workbench-roles-epic';

export const Config = s.object({
  defaultPlanOnly: s.boolean().default(true)
    .description('Default Epic DAG creation mode requiring explicit confirmation before worker execution.'),
  dbPath: s.string()
    .description('Fallback SQLite path when workbenchGraph and orchestrator.store are unavailable (defaults to :memory:).'),
});

export interface RolesEpicConfig {
  defaultPlanOnly?: boolean;
  dbPath?: string;
}

export interface RolesEpicService {
  readonly defaultPlanOnly: boolean;
  readonly epics: EpicDagService;
  readonly presets: readonly WorkbenchRolePreset[];
  createEpic(input: CreateEpicInput): EpicRecord;
  confirmEpic(epicId: string): EpicRecord;
  updateNodeStatus(epicId: string, nodeId: string, status: EpicNodeStatus, ticketId?: string | null): EpicRecord;
  getReadyNodes(epicId: string): EpicDagNode[];
  getEpic(epicId: string): EpicRecord | null;
  listEpics(repoKey?: string): EpicRecord[];
  cancelEpic(epicId: string): EpicRecord;
  askReadOnly(input: AskReadOnlyInput): Promise<AskReadOnlyResult>;
  interveneSafepoint(input: InterveneSafepointInput): Promise<InterveneSafepointResult>;
  registerPresets(): Promise<RegisterPresetsResult>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    rolesEpic: RolesEpicService;
  }
}

interface AgentCreatedPayload {
  agent?: {
    id?: string;
    preset?: string;
    ctx?: {
      tools?: {
        restrict?: (restriction: { allow?: readonly string[]; deny?: readonly string[] }) => unknown;
      };
      systemPrompt?: {
        section?: (spec: { name: string; order: number; text: string }) => unknown;
      };
    };
  };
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
  const defaultPlanOnly = config.defaultPlanOnly ?? true;

  const service: RolesEpicService = {
    defaultPlanOnly,
    epics: epicService,
    presets: WORKBENCH_ROLE_PRESETS,
    createEpic: input =>
      epicService.createEpic({
        ...input,
        mode: input.mode ?? (defaultPlanOnly ? 'plan_only' : 'execute'),
      }),
    confirmEpic: epicId => epicService.confirmEpic(epicId),
    updateNodeStatus: (epicId, nodeId, status, ticketId) =>
      epicService.updateNodeStatus(epicId, nodeId, status, ticketId),
    getReadyNodes: epicId => epicService.getReadyNodes(epicId),
    getEpic: epicId => epicService.getEpic(epicId),
    listEpics: repoKey => epicService.listEpics(repoKey),
    cancelEpic: epicId => epicService.cancelEpic(epicId),
    askReadOnly: input => askReadOnly(ctxLike, input),
    interveneSafepoint: input => interveneSafepoint(ctxLike, input),
    registerPresets: () => registerWorkbenchPresets(ctxLike),
  };

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('rolesEpic', service);

  const registeredRegistries = new WeakSet<object>();
  const presetDisposers: Array<() => Promise<void>> = [];

  const ensurePresetsRegistered = async (targetCtx: StructuralContextLike): Promise<void> => {
    const registry = targetCtx.get?.('agentPresets');
    if (!registry || typeof registry !== 'object' || registeredRegistries.has(registry)) return;
    registeredRegistries.add(registry);
    const res = await registerWorkbenchPresets(targetCtx);
    presetDisposers.push(res.dispose);
  };

  void ensurePresetsRegistered(ctxLike);

  // Non-blocking dynamic watch in case agentPresets mounts after roles-epic (e.g., full DSH boot).
  (ctx as unknown as { inject?: (deps: string[], callback: (child: Context) => void) => void }).inject?.(
    ['agentPresets'],
    childCtx => {
      void ensurePresetsRegistered(childCtx as unknown as StructuralContextLike);
    },
  );

  // Enforce minimal tool budget & role prompt when a dsh-workbench-* preset spawns an agent.
  (ctx as unknown as { on(event: string, listener: (payload: AgentCreatedPayload) => void): () => void }).on(
    'agent/created',
    payload => {
      const agent = payload?.agent;
      const preset = findWorkbenchRolePreset(agent?.preset);
      if (!preset || !agent?.ctx) return;
      agent.ctx.tools?.restrict?.({ allow: [...preset.allowTools] });
      agent.ctx.systemPrompt?.section?.({
        name: 'dsh-workbench-role',
        order: preset.order,
        text: preset.systemPromptRole,
      });
    },
  );

  ctx.effect(() => async () => {
    for (const dispose of presetDisposers) {
      await dispose().catch(() => undefined);
    }
    epicService.close();
    closeSql();
  });
}

export * from './presets.js';
export * from './epic-service.js';
export * from './interaction.js';
