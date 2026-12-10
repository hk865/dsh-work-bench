import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { CodeAnalysisService, FreshnessMode } from '@dsh-workbench/code-analysis';
import { SqlCodeIndexStore } from './code-index-store.js';
import type { KnowledgeStorageMode } from './knowledge-storage.js';
import { resolveSharedSqlStore } from './schema.js';
import { WorkbenchGraphService } from './service.js';
import {
  createScribeMaintenanceTools,
  createWorkbenchGraphTools,
  type DshAgentLike,
  type DshToolRunContext,
} from './tools.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    workbenchGraph: WorkbenchGraphService;
  }
}

export interface WorkbenchGraphConfig {
  knowledgeMode?: KnowledgeStorageMode;
  shadowBaseDir?: string;
  dbPath?: string;
  defaultWorkspaceRoot?: string;
  registerTools?: boolean;
  injectStaleContext?: boolean;
  freshnessMode?: FreshnessMode;
  reconcileOnIdle?: boolean;
  reconcileIntervalMs?: number;
}

export const name = 'dsh-workbench-graph';

export const Config = Schema.object({
  knowledgeMode: Schema.union(['auto', 'repo', 'shadow', 'off']).default('auto').description('Knowledge storage mode. Auto uses the repository when it already contains knowledge and shadow storage otherwise.'),
  shadowBaseDir: Schema.string().description('Parent directory for per-workspace shadow storage.'),
  dbPath: Schema.string().description('Fallback SQLite path when orchestrator.store is unavailable (defaults to :memory:).'),
  defaultWorkspaceRoot: Schema.string().description('Fallback workspace root when agent session cwd is unavailable.'),
  registerTools: Schema.boolean().default(true).description('Register graph_look, graph_find, and note_record on created agents.'),
  injectStaleContext: Schema.boolean().default(true).description('Inject non-prefix-breaking stale .workbench/ summary via systemPrompt.context().'),
  freshnessMode: Schema.union(['cache_first', 'hybrid', 'strict']).default('hybrid').description('Knowledge freshness strategy (defaults to hybrid).'),
  reconcileOnIdle: Schema.boolean().default(true).description('Trigger coalesced knowledge probe on worker idle status.'),
  reconcileIntervalMs: Schema.number().min(0).default(0).description('Optional background probe interval in ms (0 disables periodic polling).'),
});

const KNOWLEDGE_WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'multi_edit',
  'patch',
  'apply_patch',
  'delete',
  'delete_file',
  'move',
  'rename',
]);

export type WorkbenchAgentRole =
  | 'reviewer'
  | 'secretary'
  | 'advisor'
  | 'scribe'
  | 'worker'
  | 'master'
  | 'unknown';

const PRESET_TO_ROLE: Readonly<Record<string, WorkbenchAgentRole>> = {
  'dsh-workbench-reviewer': 'reviewer',
  'dsh-workbench-secretary': 'secretary',
  'dsh-workbench-advisor': 'advisor',
  'dsh-workbench-scribe': 'scribe',
  'dsh-workbench-worker': 'worker',
};

/** 优先依据可信 preset 解析运行时角色，仅在无有效 preset 时才参考 id 前缀，避免 id 伪造越权。 */
export function resolveWorkbenchRole(agent?: DshAgentLike): WorkbenchAgentRole {
  if (typeof agent?.preset === 'string' && PRESET_TO_ROLE[agent.preset]) {
    return PRESET_TO_ROLE[agent.preset]!;
  }
  const id = agent?.id;
  if (typeof id !== 'string' || id.length === 0) return 'unknown';
  if (id === 'master' || id.startsWith('master-')) return 'master';
  if (id.startsWith('reviewer-')) return 'reviewer';
  if (id.startsWith('secretary-')) return 'secretary';
  if (id.startsWith('advisor-')) return 'advisor';
  if (id.startsWith('scribe-')) return 'scribe';
  if (id.startsWith('worker-')) return 'worker';
  return 'unknown';
}

function isMasterAgent(agent?: DshAgentLike): boolean {
  return resolveWorkbenchRole(agent) === 'master';
}

function isReviewerAgent(agent?: DshAgentLike): boolean {
  return resolveWorkbenchRole(agent) === 'reviewer';
}

function resolveAgentWorkspaceRootStrict(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string | null {
  const wd = (ctx as unknown as { get?: (key: string) => unknown }).get?.('workingDirectory') as
    | { get?: (session: unknown) => string | undefined }
    | undefined;
  const fromWd = agent?.session ? wd?.get?.(agent.session) : undefined;
  if (typeof fromWd === 'string' && fromWd.length > 0) return fromWd;
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  if (fallbackRoot && fallbackRoot.length > 0) return fallbackRoot;
  return null;
}

function resolveAgentWorkspaceRoot(
  ctx: Context,
  agent: DshAgentLike | undefined,
  fallbackRoot?: string,
): string {
  return resolveAgentWorkspaceRootStrict(ctx, agent, fallbackRoot) ?? process.cwd();
}

function resolveAgentLineRef(ctx: Context, agent?: DshAgentLike): string | undefined {
  if (typeof agent?.lineRef === 'string' && agent.lineRef.trim().length > 0) {
    return agent.lineRef.trim();
  }
  const fromHeader = agent?.session?.header?.lineRef;
  if (typeof fromHeader === 'string' && fromHeader.trim().length > 0) {
    return fromHeader.trim();
  }
  const lineRefs = (ctx as unknown as { get?: (key: string) => unknown }).get?.('lineRefs') as
    | { get?: (session: unknown) => string | undefined }
    | undefined;
  const fromCtx = agent?.session ? lineRefs?.get?.(agent.session) : undefined;
  return typeof fromCtx === 'string' && fromCtx.trim().length > 0 ? fromCtx.trim() : undefined;
}

const CANDIDATE_PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'old_path',
  'new_path',
  'source',
  'destination',
  'from',
  'to',
  'src',
  'dest',
] as const;

function collectPathsFromRecord(rec: Record<string, unknown>, out: string[]): void {
  for (const key of CANDIDATE_PATH_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) {
      out.push(val);
    }
  }
}

function extractCandidatePaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const out: string[] = [];
  collectPathsFromRecord(rec, out);
  if (Array.isArray(rec['paths'])) {
    for (const item of rec['paths']) {
      if (typeof item === 'string' && item.length > 0) out.push(item);
    }
  }
  for (const arrKey of ['edits', 'files', 'changes'] as const) {
    const list = rec[arrKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.length > 0) {
        out.push(item);
      } else if (item && typeof item === 'object') {
        collectPathsFromRecord(item as Record<string, unknown>, out);
      }
    }
  }
  return [...new Set(out)];
}

export function apply(ctx: Context, config: WorkbenchGraphConfig = {}): void {
  const ctxLike = ctx as unknown as {
    get?: (key: string) => unknown;
    on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  };
  const sql = resolveSharedSqlStore(ctxLike, config.dbPath ?? ':memory:');
  const codeIndexStore = new SqlCodeIndexStore(sql.store);

  const service = new WorkbenchGraphService({
    store: sql.store,
    knowledgeMode: config.knowledgeMode,
    shadowBaseDir: config.shadowBaseDir,
    ...(config.freshnessMode ? { defaultFreshnessMode: config.freshnessMode } : {}),
    resolveCodeAnalysis: () =>
      ctxLike.get?.('codeAnalysis') as CodeAnalysisService | undefined,
  });
  service.enableBuiltinFtsMemorySource();

  const reflect = (ctx as unknown as { reflect: { provide(key: string, val: unknown): void } }).reflect;
  reflect.provide('workbenchGraph', service);
  reflect.provide('workbenchCodeIndexStore', codeIndexStore);

  const disposers: Array<() => void> = [];
  const attachedAgents = new WeakSet<object>();

  const attachToAgent = (agent: DshAgentLike | undefined): void => {
    if (!agent || typeof agent !== 'object' || attachedAgents.has(agent)) return;
    attachedAgents.add(agent);

    const role = resolveWorkbenchRole(agent);

    // 独立审阅者（dsh-workbench-reviewer / reviewer-*）必须与 .workbench/ 知识目录完全隔离，既不挂知识工具，也不注入陈旧摘要。
    if (role === 'reviewer') {
      return;
    }

    if (config.registerTools !== false && typeof agent.ctx?.tools?.register === 'function') {
      const resolveRoot = (exec: DshToolRunContext): string =>
        resolveAgentWorkspaceRoot(ctx, exec.agent ?? agent, config.defaultWorkspaceRoot);
      const resolveLineRef = (exec: DshToolRunContext): string | undefined =>
        resolveAgentLineRef(ctx, exec.agent ?? agent);
      const baseTools = createWorkbenchGraphTools(service, resolveRoot, { actorRole: role, resolveLineRef });
      // 秘书保持只读（仅挂 graph_look / graph_find），不挂写笔记工具；Scribe 额外挂载维护工具；Worker 保持 3 个 M2 工具。
      const toolsToRegister =
        role === 'secretary'
          ? baseTools.filter(t => t.name !== 'note_record')
          : baseTools;
      for (const tool of toolsToRegister) {
        agent.ctx.tools.register(tool);
      }
      if (role === 'scribe') {
        for (const scribeTool of createScribeMaintenanceTools(service, resolveRoot, { actorRole: role, resolveLineRef })) {
          agent.ctx.tools.register(scribeTool);
        }
      }
    }

    if (
      config.injectStaleContext !== false
      && !isMasterAgent(agent)
      && typeof agent.ctx?.systemPrompt?.context === 'function'
    ) {
      agent.ctx.systemPrompt.context({
        name: 'dsh-workbench-stale-knowledge',
        order: 90,
        interpolate: false,
        text: () => {
          const root = resolveAgentWorkspaceRoot(ctx, agent, config.defaultWorkspaceRoot);
          return service.getStaleSummarySync(root, resolveAgentLineRef(ctx, agent)) ?? '';
        },
      });
    }
  };

  if (config.registerTools !== false || config.injectStaleContext !== false) {
    const existingAgents = ctxLike.get?.('agents') as
      | { list?: () => DshAgentLike[] }
      | undefined;
    for (const agent of existingAgents?.list?.() ?? []) {
      attachToAgent(agent);
    }

    const offCreated = ctxLike.on('agent/created', payload => {
      attachToAgent((payload as { agent?: DshAgentLike } | undefined)?.agent);
    });
    if (typeof offCreated === 'function') disposers.push(offCreated);
  }

  // 事件监听独立于 registerTools，保证写入 .workbench/、依据源码或运行 shell 后能异步合并触发对账。
  const offToolResult = ctxLike.on('tools/result', (rawExec, rawResult) => {
    const exec = rawExec as { name?: unknown; arguments?: unknown; args?: unknown; agent?: DshAgentLike } | undefined;
    // Reviewer 四层盲审隔离：事件钩子最先拦截，禁止读取任何知识库元数据或触发对账探测。
    if (isReviewerAgent(exec?.agent)) return;

    const result = rawResult as { isError?: unknown } | undefined;
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    const root = resolveAgentWorkspaceRootStrict(ctx, exec?.agent, config.defaultWorkspaceRoot);
    if (!root) return;
    const lineRef = resolveAgentLineRef(ctx, exec?.agent);

    if (toolName === 'bash' || toolName === 'pwsh') {
      void service
        .scheduleReconcile(root, { trigger: 'run_end', probeFirst: true, ...(lineRef ? { lineRef } : {}) })
        .catch(() => undefined);
      return;
    }

    if (KNOWLEDGE_WRITE_TOOLS.has(toolName)) {
      const rawArgs = exec?.arguments ?? exec?.args;
      const paths = extractCandidatePaths(rawArgs);
      if (result?.isError === true || toolName === 'patch' || toolName === 'apply_patch' || paths.length === 0) {
        void service
          .scheduleReconcile(root, { trigger: 'run_end', probeFirst: true, ...(lineRef ? { lineRef } : {}) })
          .catch(() => undefined);
        return;
      }
      const argRec = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : undefined;
      const argCwd = typeof argRec?.['cwd'] === 'string' ? argRec['cwd'] : undefined;
      void service
        .isRelevantWriteTarget(root, paths, {
          ...(argCwd ? { cwd: argCwd } : {}),
          ...(lineRef ? { lineRef } : {}),
        })
        .then(relevance => {
          if (relevance === 'matched') {
            return (lineRef ? service.markDirty(root, lineRef) : service.markDirty(root))
              .then(() => service.scheduleReconcile(root, { trigger: 'run_end', ...(lineRef ? { lineRef } : {}) }));
          }
          if (relevance === 'unknown') {
            return service.scheduleReconcile(root, {
              trigger: 'run_end',
              probeFirst: true,
              ...(lineRef ? { lineRef } : {}),
            });
          }
          return undefined;
        })
        .catch(() => undefined);
    }
  });
  if (typeof offToolResult === 'function') disposers.push(offToolResult);

  if (config.reconcileOnIdle !== false) {
    const offAgentStatus = ctxLike.on('agent/status', rawPayload => {
      const payload = rawPayload as { agent?: DshAgentLike; status?: unknown } | undefined;
      if (payload?.status !== 'idle') return;
      if (isMasterAgent(payload.agent) || isReviewerAgent(payload.agent)) return;
      const root = resolveAgentWorkspaceRootStrict(ctx, payload.agent, config.defaultWorkspaceRoot);
      if (!root) return;
      const lineRef = resolveAgentLineRef(ctx, payload.agent);
      void service
        .scheduleReconcile(root, { trigger: 'run_end', probeFirst: true, ...(lineRef ? { lineRef } : {}) })
        .catch(() => undefined);
    });
    if (typeof offAgentStatus === 'function') disposers.push(offAgentStatus);
  }

  if (typeof config.reconcileIntervalMs === 'number' && config.reconcileIntervalMs > 0) {
    service.startReconcileInterval(config.reconcileIntervalMs);
  }

  // 严格停机顺序：摘除监听与定时器 -> 等待服务/调度器在途任务收敛 -> 关闭持久化端口与自有数据库连接。
  ctx.effect(() => async () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 卸载期间忽略清理异常。
      }
    }
    service.getScheduler().stopTimers();
    await service.close();
    codeIndexStore.markClosed();
    sql.close();
  });
}

export * from './anchor.js';
export * from './context-projection.js';
export * from './derived-index.js';
export * from './doc-linter.js';
export * from './schema.js';
export * from './code-index-store.js';
export * from './codec.js';
export * from './formal-diff.js';
export * from './git-probe.js';
export * from './knowledge-storage.js';
export * from './memory-source.js';
export * from './overlay-ops.js';
export * from './reconcile-scheduler.js';
export * from './reflection-ops.js';
export * from './scribe-invalidation.js';
export * from './service.js';
export * from './tools.js';
export * from './topology-views.js';
