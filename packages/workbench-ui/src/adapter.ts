/**
 * M4 宿主 HTTP API 适配器（WorkbenchHostAdapter）。
 *
 * 维护服务引用、读缓存、局部 UI 状态持久化和 RunStepStore，
 * 并按业务域将 HTTP 路由分发给 `./adapter/routes-*.ts` 子模块。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { gitBlobId, type CodeAnalysisService } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, QualityGateService } from '@dsh-workbench/quality-gate';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import { decodeNoteFile, type KnowledgeDriftReport, type LoadedArchitectureCatalog, type NoteFileV1, type WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import {
  asRec,
  asStr,
  buildDefaultRoleLimits,
  reject,
  type AdapterResponse,
  type CachedFileGraph,
  type DistributiveOmit,
  type NodeCommitReceipt,
  type UiCommandRun,
  type UiControlRecord,
  type UiQueryJobRecord,
  type UiRequestThread,
  type UiRuleRecord,
  type UiWorkflowDriverRecord,
  type WorkspaceRegistration,
} from './adapter/shared.js';
import type { AdapterRouteContext, SettingsState } from './adapter/route-context.js';
import { handleArchitectureRoute } from './adapter/routes-architecture.js';
import type { ArchivedSessionsSource } from './adapter/archived-sessions.js';
import { handleExecutionsRoute } from './adapter/routes-executions.js';
import { handleGoalsTasksRoute } from './adapter/routes-goals-tasks.js';
import { handleRequestsDecisionsRoute } from './adapter/routes-requests-decisions.js';
import { handleSettingsRoute } from './adapter/routes-settings.js';
import { RunStepStore } from './adapter/run-step-store.js';
import type { NoteReviewSourceRead } from './adapter/project-decisions.js';
import { readWorkspaceFileSafe, resolveWorkspacePathSafe } from './adapter/workspace-io.js';
import type { NoticeCategoryV1, NoticePositionV1 } from './contracts/goal-decisions.js';
import type { BootstrapResponse, ChangeKind, CoreScope } from './contracts/host-http.js';
import type { RunStepV1 } from './contracts/run-steps.js';
import type { WorkbenchChangeFeed } from './sse.js';

export type { AdapterResponse } from './adapter/shared.js';

export interface WorkspaceOption {
  projectId?: string;
  workspaceId?: string;
  name?: string;
  root: string;
  knowledgeLocalOnly?: boolean;
  checks?: Array<{ checkId: string; command: string; taskIds?: 'all' | string[] }>;
}

export interface WorkbenchHostAdapterOptions {
  resolveStorageRoot?: (workspaceRoot: string) => string | null;
  workspaces?: readonly WorkspaceOption[];
  defaultWorkspaceRoot?: string;
  codeAnalysis?: CodeAnalysisService;
  workbenchGraph?: WorkbenchGraphService;
  rolesEpic?: RolesEpicService;
  qualityGate?: QualityGateService;
  resolveCodeAnalysis?: () => CodeAnalysisService | undefined;
  resolveWorkbenchGraph?: () => WorkbenchGraphService | undefined;
  resolveRolesEpic?: () => RolesEpicService | undefined;
  resolveQualityGate?: () => QualityGateService | undefined;
  archivedSessionsSource?: ArchivedSessionsSource;
  changeFeed?: WorkbenchChangeFeed;
  /** 是否把临时会话/通知游标缓存在 `.workbench/local/ui-state.json`（默认 false，测试全内存）。 */
  persistUiState?: boolean;
}

export class WorkbenchHostAdapter {
  private static readonly READ_CACHE_TTL_MS = 5_000;
  private static readonly MAX_UI_FILE_GRAPH_ENTRIES = 8;

  private readonly workspaces: WorkspaceRegistration[] = [];
  private readonly workspaceByKey = new Map<string, WorkspaceRegistration>();
  private readonly fileGraphCache = new Map<string, CachedFileGraph>();
  private fileGraphOwner?: CodeAnalysisService;
  private catalogOwner?: WorkbenchGraphService;
  private catalogCache = new Map<string, { value: LoadedArchitectureCatalog | null; at: number }>();
  private catalogInFlight = new Map<string, Promise<LoadedArchitectureCatalog | null>>();
  private lintCache = new Map<string, { value: KnowledgeDriftReport | null; at: number }>();
  private lintInFlight = new Map<string, Promise<KnowledgeDriftReport | null>>();
  private readonly requestThreads: UiRequestThread[] = [];
  private readonly answeredCards = new Map<string, { optionId: string; text: string; respondedAt: string }>();
  private readonly seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>> = {};
  private readonly goalOrderOverride = new Map<string, number>();
  private readonly goalAutonomy = new Map<string, 'every_step' | 'after_plan_confirmation'>();
  private readonly pinnedSessions = new Set<string>();
  private readonly commands = new Map<string, UiCommandRun>();
  private readonly queryJobs = new Map<string, UiQueryJobRecord>();
  private readonly workflowDrivers = new Map<string, UiWorkflowDriverRecord>();
  private readonly controlRecords = new Map<string, UiControlRecord>();
  private readonly messageBodies = new Map<string, string>();
  private readonly nodeCommitReceipts = new Map<string, NodeCommitReceipt>();
  private readonly nodeCommitLocks = new Map<string, Promise<void>>();
  private readonly roleLimits = { revision: 1, ...buildDefaultRoleLimits() };
  private readonly rules: UiRuleRecord[] = [];
  private readonly settingsState: SettingsState = {
    structuralApproval: { proposals: 'ask', repairs: 'ask' },
    commandReviewLine: null,
    automation: { autoReworkLimit: 3, resumeOnStartup: 'ask' },
    workRunTokenBudget: null,
    resourceCaps: { memoryMaxMiB: null, tasksMax: null },
  };

  private readonly serviceResolvers: Pick<WorkbenchHostAdapterOptions,
    'resolveCodeAnalysis' | 'resolveWorkbenchGraph' | 'resolveRolesEpic' | 'resolveQualityGate'>;
  private readonly directCodeAnalysis?: CodeAnalysisService;
  private readonly directWorkbenchGraph?: WorkbenchGraphService;
  private readonly directRolesEpic?: RolesEpicService;
  private readonly directQualityGate?: QualityGateService;

  private get codeAnalysis(): CodeAnalysisService | undefined {
    return this.serviceResolvers.resolveCodeAnalysis?.() ?? this.directCodeAnalysis;
  }

  private get workbenchGraph(): WorkbenchGraphService | undefined {
    return this.serviceResolvers.resolveWorkbenchGraph?.() ?? this.directWorkbenchGraph;
  }

  private get rolesEpic(): RolesEpicService | undefined {
    return this.serviceResolvers.resolveRolesEpic?.() ?? this.directRolesEpic;
  }

  private get qualityGate(): QualityGateService | undefined {
    return this.serviceResolvers.resolveQualityGate?.() ?? this.directQualityGate;
  }

  private readonly archivedSessionsSource?: ArchivedSessionsSource;
  private readonly changeFeed?: WorkbenchChangeFeed;
  private readonly persistUiState: boolean;
  private readonly runStepStore: RunStepStore;
  private readonly reviewSnapshotSecret = randomBytes(32);

  constructor(options: WorkbenchHostAdapterOptions = {}) {
    this.serviceResolvers = options;
    this.directCodeAnalysis = options.codeAnalysis;
    this.directWorkbenchGraph = options.workbenchGraph;
    this.directRolesEpic = options.rolesEpic;
    this.directQualityGate = options.qualityGate;
    this.archivedSessionsSource = options.archivedSessionsSource;
    this.changeFeed = options.changeFeed;
    this.persistUiState = options.persistUiState === true;
    this.runStepStore = new RunStepStore({
      persistUiState: this.persistUiState,
      resolveStorageRoot: options.resolveStorageRoot,
      resolveRolesEpic: () => this.rolesEpic,
      emitChange: (projectId, kinds) => this.emitChange(projectId, kinds),
    });

    const initialWorkspaces =
      options.workspaces && options.workspaces.length > 0
        ? options.workspaces
        : options.defaultWorkspaceRoot
          ? [{ root: options.defaultWorkspaceRoot }]
          : [];

    for (const [idx, ws] of initialWorkspaces.entries()) {
      this.registerWorkspace({
        ...ws,
        projectId: ws.projectId || `proj-${idx + 1}`,
      });
    }
  }

  /** 动态补充或刷新工作区注册（供 Cordis 插件启动后挂载当前活跃项目）。 */
  registerWorkspace(ws: WorkspaceOption): WorkspaceRegistration {
    const resolvedRoot = path.resolve(ws.root);
    const projectId = ws.projectId || 'proj-1';
    const workspaceId = ws.workspaceId || 'main';
    const key = `${projectId}\0${workspaceId}`;
    const existing = this.workspaceByKey.get(key);
    if (existing) {
      existing.root = resolvedRoot;
      if (ws.name) existing.name = ws.name;
      existing.revision += 1;
      return existing;
    }
    const created: WorkspaceRegistration = {
      projectId,
      workspaceId,
      name: ws.name || path.basename(resolvedRoot) || workspaceId,
      root: resolvedRoot,
      revision: 1,
      writeAllowed: true,
      commandsAllowed: true,
      knowledgeLocalOnly: ws.knowledgeLocalOnly === true,
      checks: ws.checks && ws.checks.length > 0
        ? ws.checks.map((c) => ({ checkId: c.checkId, command: c.command, taskIds: c.taskIds ?? ('all' as const) }))
        : [{ checkId: 'chk-test', command: 'pnpm test', taskIds: 'all' }],
      checkApprovals: (ws.checks && ws.checks.length > 0 ? ws.checks : [{ checkId: 'chk-test' }]).map((c) => ({
        checkId: c.checkId,
      })),
      withdrawnChecks: [],
    };
    this.workspaces.push(created);
    this.workspaceByKey.set(key, created);
    return created;
  }

  /** 判断作用域是否属于当前受信配置中的工作区。 */
  allowsScope(scope: CoreScope): boolean {
    return this.workspaceByKey.has(`${scope.projectId}\0${scope.workspaceId}`);
  }

  /** 查找工作区；不存在时返回 `null`。 */
  private findWorkspace(scope: CoreScope): WorkspaceRegistration | null {
    return this.workspaceByKey.get(`${scope.projectId}\0${scope.workspaceId}`) ?? null;
  }

  /** 对某个工作区发布 SSE 变更通知，并使相关只读缓存失效。 */
  private emitChange(projectId: string, kinds: readonly ChangeKind[]): void {
    if (kinds.includes('architecture') || kinds.includes('other')) {
      for (const ws of this.workspaces) {
        if (ws.projectId === projectId) {
          this.fileGraphCache.delete(ws.root);
          this.catalogCache.delete(ws.root);
          this.lintCache.delete(ws.root);
        }
      }
    }
    this.changeFeed?.publish(projectId, kinds);
  }

  /** 获取某个工作区的全部 Epic，按排序权重 + 活跃状态 + 更新时间排好序。 */
  private listEpicsForWorkspace(ws: WorkspaceRegistration): EpicRecord[] {
    if (!this.rolesEpic) return [];
    const repoKey = path.resolve(ws.root);
    const all = [
      ...this.rolesEpic.listEpics(repoKey),
      ...(repoKey !== ws.projectId ? this.rolesEpic.listEpics(ws.projectId) : []),
    ];
    const dedup = new Map<string, EpicRecord>();
    for (const e of all) dedup.set(e.id, e);
    return [...dedup.values()].sort((a, b) => {
      const oa = this.goalOrderOverride.get(a.id);
      const ob = this.goalOrderOverride.get(b.id);
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      const activeA = a.status === 'active' || a.status === 'draft' || a.status === 'awaiting_confirm' ? 0 : 1;
      const activeB = b.status === 'active' || b.status === 'draft' || b.status === 'awaiting_confirm' ? 0 : 1;
      if (activeA !== activeB) return activeA - activeB;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  /** 查找单个 Epic 及关联的所有门控运行记录。 */
  private getEpicAndGates(ws: WorkspaceRegistration, goalId: string): {
    epic: EpicRecord | null;
    gates: GateRunRecord[];
  } {
    if (!this.rolesEpic || !goalId) return { epic: null, gates: [] };
    const epic = this.rolesEpic.getEpic(goalId);
    if (!epic) return { epic: null, gates: [] };
    const repoResolved = path.resolve(ws.root);
    if (path.resolve(epic.repoKey) !== repoResolved && epic.repoKey !== ws.projectId) {
      return { epic: null, gates: [] };
    }
    const gates = this.collectGatesForEpic(epic);
    return { epic, gates };
  }

  /** 收集与该 Epic 关联的全部 `GateRunRecord`（同时兼容 ticketId=epic.id 与 node.ticketId / node.id）。 */
  private collectGatesForEpic(epic: EpicRecord): GateRunRecord[] {
    if (!this.qualityGate) return [];
    const byId = new Map<string, GateRunRecord>();
    for (const run of this.qualityGate.listGateRuns(epic.id)) {
      byId.set(run.id, run);
    }
    for (const node of epic.nodes) {
      if (node.ticketId) {
        for (const run of this.qualityGate.listGateRuns(node.ticketId)) {
          byId.set(run.id, run);
        }
      }
      for (const run of this.qualityGate.listGateRuns(node.id)) {
        byId.set(run.id, run);
      }
    }
    return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 惰性捕获并缓存工作区文件依赖图（自动解包 FileGraphResult）。 */
  private async getOrCaptureFileGraph(ws: WorkspaceRegistration): Promise<CachedFileGraph | null> {
    const codeAnalysis = this.codeAnalysis;
    if (this.fileGraphOwner !== codeAnalysis) {
      this.fileGraphCache.clear();
      this.fileGraphOwner = codeAnalysis;
    }
    if (!codeAnalysis) return null;
    const cached = this.fileGraphCache.get(ws.root);
    if (cached) {
      this.fileGraphCache.delete(ws.root);
      this.fileGraphCache.set(ws.root, cached);
      return cached;
    }
    try {
      const res = await codeAnalysis.captureFileGraph(ws.root);
      if (res.status !== 'ready' || this.codeAnalysis !== codeAnalysis) return null;
      const entry: CachedFileGraph = { graph: res.value, capturedAt: new Date().toISOString() };
      if (this.fileGraphCache.size >= WorkbenchHostAdapter.MAX_UI_FILE_GRAPH_ENTRIES) {
        const oldest = this.fileGraphCache.keys().next().value;
        if (typeof oldest === 'string') this.fileGraphCache.delete(oldest);
      }
      this.fileGraphCache.set(ws.root, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /** 带 TTL 与并发去重的只读查询缓存辅助器，避免同屏多路由重复扫描工作区。 */
  private async cachedReadSafe<T>(
    key: string,
    cache: Map<string, { value: T | null; at: number }>,
    inFlight: Map<string, Promise<T | null>>,
    loader: () => Promise<T>,
  ): Promise<T | null> {
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < WorkbenchHostAdapter.READ_CACHE_TTL_MS) {
      return hit.value;
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
    const job = (async (): Promise<T | null> => {
      try {
        const value = await loader();
        cache.set(key, { value, at: Date.now() });
        return value;
      } catch {
        return null;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, job);
    return job;
  }

  private graphForCachedRead(): WorkbenchGraphService | undefined {
    const graph = this.workbenchGraph;
    if (this.catalogOwner !== graph) {
      this.catalogOwner = graph;
      // Reads already in flight retain their old maps until they settle.
      this.catalogCache = new Map();
      this.catalogInFlight = new Map();
      this.lintCache = new Map();
      this.lintInFlight = new Map();
    }
    return graph;
  }

  /** 读取或返回安全的架构目录结果（含短期缓存与并发去重）。 */
  private async loadCatalogSafe(ws: WorkspaceRegistration): Promise<LoadedArchitectureCatalog | null> {
    const graphSvc = this.graphForCachedRead();
    if (!graphSvc) return null;
    return this.cachedReadSafe(ws.root, this.catalogCache, this.catalogInFlight, () =>
      graphSvc.loadArchitecture(ws.root),
    );
  }

  /** 执行确定性知识库体检（含短期缓存与并发去重）。 */
  private async lintSafe(ws: WorkspaceRegistration): Promise<KnowledgeDriftReport | null> {
    const graphSvc = this.graphForCachedRead();
    if (!graphSvc) return null;
    return this.cachedReadSafe(ws.root, this.lintCache, this.lintInFlight, () =>
      graphSvc.lintKnowledge(ws.root),
    );
  }

  /** 持久化可选本地 UI 临时状态。 */
  async saveLocalState(ws: WorkspaceRegistration): Promise<void> {
    if (!this.persistUiState) return;
    try {
      const localDir = path.join(ws.root, '.workbench', 'local');
      await mkdir(localDir, { recursive: true });
      await writeFile(
        path.join(localDir, 'ui-state.json'),
        JSON.stringify(
          {
            answeredCards: [...this.answeredCards.entries()],
            seenThrough: this.seenThrough,
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // 只读或权限受限时静默降级到内存态
    }
  }


  /**
   * 响应 `GET /workbench/api/real/core/bootstrap`。
   * 按前端契约直接返回 `BootstrapResponse` 原始 JSON（无 `{ status, value }` 包装）。
   */
  handleBootstrap(includeChangesHead = true): BootstrapResponse {
    const primaryWs = this.workspaces[0];
    const queryProfiles = primaryWs
      ? [
          {
            id: 'default-profile',
            label: '参谋默认配置',
            scope: { projectId: primaryWs.projectId, workspaceId: primaryWs.workspaceId },
            sessionRole: { roleId: 'dsh-workbench-secretary', revision: 1 } as never,
            roleBinding: { roleId: 'dsh-workbench-secretary', preset: 'dsh-workbench-secretary' } as never,
            runtimeBudget: { maxSteps: 32, maxTokens: 100_000 } as never,
            budget: { maxSteps: 16 } as never,
            consumerId: 'workbench-ui',
          },
        ]
      : [];

    const payload: BootstrapResponse = {
      workspaces: this.workspaces.map((w) => ({
        scope: { projectId: w.projectId, workspaceId: w.workspaceId },
        name: w.name,
        root: w.root,
        workspaceRevision: w.revision,
        writeAllowed: w.writeAllowed,
        commandsAllowed: w.commandsAllowed,
      })),
      review: null,
      execution: {
        queryProfiles,
        workflowScopes: this.workspaces.map((w) => ({
          projectId: w.projectId,
          workspaceId: w.workspaceId,
        })),
      },
      ...(includeChangesHead ? { changesHead: this.changeFeed?.head() ?? null } : {}),
    };
    return payload;
  }

  /** 构造当前 `SettingsSnapshot`。 */
  buildSettingsSnapshot() {
    const primaryProjectId = this.workspaces[0]?.projectId ?? 'default';
    return {
      workspaces: this.workspaces.map((w) => ({
        scope: { projectId: w.projectId, workspaceId: w.workspaceId },
        name: w.name,
        root: w.root,
        writeAllowed: w.writeAllowed,
        commandsAllowed: w.commandsAllowed,
        accessFixed: null,
        knowledgeLocalOnly: w.knowledgeLocalOnly,
        checks: w.checks,
        checkApprovals: w.checkApprovals,
        withdrawnChecks: w.withdrawnChecks,
      })),
      structuralApproval: {
        saved: {
          [primaryProjectId]: { ...this.settingsState.structuralApproval },
        },
        defaults: { proposals: 'ask' as const, repairs: 'ask' as const },
      },
      commandReviewLine: {
        saved: this.settingsState.commandReviewLine,
        effective: this.settingsState.commandReviewLine ?? 80,
        default: 80,
      },
      automation: { ...this.settingsState.automation },
      workRunTokenBudget: {
        saved: this.settingsState.workRunTokenBudget,
        effective: this.settingsState.workRunTokenBudget ?? 200_000,
        max: 2_000_000,
      },
      resourceCaps: {
        memoryMaxMiB: this.settingsState.resourceCaps.memoryMaxMiB,
        tasksMax: this.settingsState.resourceCaps.tasksMax,
        defaults: { memoryMaxMiB: 2048, tasksMax: 4 },
        machine: { status: 'available' as const },
      },
    };
  }


  private asRouteContext(): AdapterRouteContext {
    const adapter = this;
    return {
      fileGraphCache: this.fileGraphCache,
      requestThreads: this.requestThreads,
      answeredCards: this.answeredCards,
      seenThrough: this.seenThrough,
      goalOrderOverride: this.goalOrderOverride,
      goalAutonomy: this.goalAutonomy,
      pinnedSessions: this.pinnedSessions,
      commands: this.commands,
      queryJobs: this.queryJobs,
      workflowDrivers: this.workflowDrivers,
      controlRecords: this.controlRecords,
      messageBodies: this.messageBodies,
      nodeCommitReceipts: this.nodeCommitReceipts,
      nodeCommitLocks: this.nodeCommitLocks,
      roleLimits: this.roleLimits,
      rules: this.rules,
      settingsState: this.settingsState,
      get codeAnalysis() { return adapter.codeAnalysis; },
      get workbenchGraph() { return adapter.workbenchGraph; },
      get rolesEpic() { return adapter.rolesEpic; },
      get qualityGate() { return adapter.qualityGate; },
      archivedSessionsSource: this.archivedSessionsSource,
      runStepStore: this.runStepStore,
      findWorkspace: (scope) => this.findWorkspace(scope),
      emitChange: (projectId, kinds) => this.emitChange(projectId, kinds),
      listEpicsForWorkspace: (ws) => this.listEpicsForWorkspace(ws),
      getEpicAndGates: (ws, goalId) => this.getEpicAndGates(ws, goalId),
      collectGatesForEpic: (epic) => this.collectGatesForEpic(epic),
      getOrCaptureFileGraph: (ws) => this.getOrCaptureFileGraph(ws),
      loadCatalogSafe: (ws) => this.loadCatalogSafe(ws),
      lintSafe: (ws) => this.lintSafe(ws),
      saveLocalState: (ws) => this.saveLocalState(ws),
      readDecodedNoteSafe: (root, relPath) => this.readDecodedNoteSafe(root, relPath),
      readNoteReviewSourceSafe: (root, relPath, noteIdHint) => this.readNoteReviewSourceSafe(root, relPath, noteIdHint),
      signNoteReviewSnapshot: (input) => this.signNoteReviewSnapshot(input),
      verifyNoteReviewToken: (input) => this.verifyNoteReviewToken(input),
      findAttemptByRunId: (ws, runId) => this.findAttemptByRunId(ws, runId),
      handleBootstrap: (includeChangesHead) => this.handleBootstrap(includeChangesHead),
      buildSettingsSnapshot: () => this.buildSettingsSnapshot(),
    };
  }

  /** 处理 `POST /workbench/api/real/settings/*` 请求。 */
  async handleSettingsPost(route: string, rawBody: unknown): Promise<AdapterResponse> {
    return handleSettingsRoute(this.asRouteContext(), route, rawBody);
  }

  /** 处理 `POST /workbench/api/real/core/*` 请求。 */
  async handleCorePost(route: string, rawBody: unknown): Promise<AdapterResponse> {
    const rec = asRec(rawBody);
    const scopeRaw = asRec(rec.scope);
    const scope: CoreScope = {
      projectId: asStr(scopeRaw.projectId),
      workspaceId: asStr(scopeRaw.workspaceId),
    };
    if (!scope.projectId || !scope.workspaceId || !this.allowsScope(scope)) {
      return reject(403, 'forbidden', '请求的 scope 不在受信工作区配置内');
    }
    const ws = this.findWorkspace(scope)!;

    const hasRequestEnvelope = rec.request !== undefined && rec.request !== null && typeof rec.request === 'object';
    const requestEnvelope = hasRequestEnvelope ? asRec(rec.request) : null;
    const input = requestEnvelope ? asRec(requestEnvelope.input) : asRec(rec.input);
    const meta = requestEnvelope ? asRec(requestEnvelope.meta) : asRec(rec.meta);

    const ctx = this.asRouteContext();
    const handlers = [
      handleGoalsTasksRoute,
      handleArchitectureRoute,
      handleRequestsDecisionsRoute,
      handleExecutionsRoute,
    ];
    for (const handler of handlers) {
      const res = await handler(ctx, scope, ws, route, input, meta);
      if (res !== null) return res;
    }
    return reject(404, 'not_found', `未实现的核心路由 ${route}`);
  }

  /** 记录一次执行步骤（委托 RunStepStore 内存与 JSONL 存储）。 */
  recordRunStep(input: {
    runId?: string;
    sessionId?: string;
    step: DistributiveOmit<RunStepV1, 'position'> & { position?: number };
    workspaceRoot?: string;
    projectId?: string;
    live?: boolean;
  }): RunStepV1 | null {
    return this.runStepStore.recordRunStep(input);
  }

  /** 将运行期会话 ID 与正式 runId 绑定，迁移此前落入 `session:<id>` 临时桶的步骤。 */
  bindSessionRun(sessionId: string, runId: string, workspaceRoot?: string): void {
    this.runStepStore.bindSessionRun(sessionId, runId, workspaceRoot);
  }

  private findAttemptByRunId(
    ws: WorkspaceRegistration,
    runId: string,
  ): { epic: EpicRecord; node: EpicRecord['nodes'][number]; run: NonNullable<EpicRecord['nodes'][number]['attempts']>[number] } | null {
    for (const epic of this.listEpicsForWorkspace(ws)) {
      for (const node of epic.nodes) {
        const matched = (node.attempts ?? []).find((r) => r.runId === runId);
        if (matched) return { epic, node, run: matched };
      }
    }
    return null;
  }


  /** 安全读取并解码工作区内 `.workbench/notes/` Markdown 笔记；不存在或解码失败时返回 null。 */
  private async readDecodedNoteSafe(root: string, relPath?: string): Promise<NoteFileV1 | null> {
    if (!relPath) return null;
    try {
      const file = await readWorkspaceFileSafe(root, relPath);
      const decoded = decodeNoteFile(relPath, Buffer.from(file.content, 'utf8'));
      return typeof decoded === 'string' ? null : decoded;
    } catch {
      return null;
    }
  }

  /**
   * D01：通过单次一致性快照读取复核卡所需的笔记文件、乐观锁版本、blob SHA、依据快照与 `lstat` 时间。
   * 当索引读不可用、无合法 `writeRev` 或磁盘 SHA 与索引不一致时，仅返回只读展示元数据（省略 `writeRev` 与校验绑定以禁用 `verify_note`）。
   */
  private async readNoteReviewSourceSafe(
    root: string,
    relPath?: string,
    noteIdHint?: string,
  ): Promise<NoteReviewSourceRead | null> {
    if (!relPath) return null;
    try {
      const diskFile = await readWorkspaceFileSafe(root, relPath);
      const diskBytes = Buffer.from(diskFile.content, 'utf8');
      const decodedDisk = decodeNoteFile(relPath, diskBytes);
      if (typeof decodedDisk === 'string') return null;

      const { targetPath } = await resolveWorkspacePathSafe(root, relPath);
      const st = await lstat(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const mtimeMs = st.mtime.getTime();
      const birthMs = st.birthtime.getTime();
      const timingFields = {
        ...(Number.isFinite(mtimeMs) ? { fileMtimeAt: new Date(mtimeMs).toISOString() } : {}),
        fileCreatedAt: Number.isFinite(birthMs) && birthMs > 0 ? new Date(birthMs).toISOString() : null,
      };

      const diskBlobSha = gitBlobId(diskBytes, 'sha1');
      const targetNoteId = noteIdHint?.trim() || decodedDisk.id;
      if (this.workbenchGraph && typeof this.workbenchGraph.look === 'function') {
        const lookRes = await this.workbenchGraph
          .look(root, `note:${targetNoteId}`, { freshnessMode: 'cache_first' })
          .catch(() => null);
        const lookData = lookRes?.status === 'ready' ? lookRes.data : undefined;
        const lookNote = lookData?.['note'] as NoteFileV1 | undefined;
        const lookBlobSha = typeof lookData?.['blobSha'] === 'string' ? lookData['blobSha'] : undefined;
        const rawRev = lookData?.['writeRev'];
        const rawLiveBasis = lookData?.['liveBasisHashes'];
        const validRev = typeof rawRev === 'number' && Number.isSafeInteger(rawRev) && rawRev >= 1 ? rawRev : undefined;
        const validBasis =
          rawLiveBasis !== null && typeof rawLiveBasis === 'object' && !Array.isArray(rawLiveBasis)
            ? (rawLiveBasis as Record<string, unknown>)
            : null;
        if (
          lookNote
          && lookNote.id === decodedDisk.id
          && lookBlobSha === diskBlobSha
          && validRev !== undefined
          && validBasis !== null
        ) {
          const observedBasisHashes: Record<string, string> = {};
          for (const [k, v] of Object.entries(validBasis)) {
            if (typeof v === 'string') {
              Object.defineProperty(observedBasisHashes, k, {
                value: v,
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          }
          return {
            note: lookNote,
            writeRev: validRev,
            blobSha: lookBlobSha,
            basisFiles: lookNote.basisFiles,
            observedBasisHashes,
            ...timingFields,
          };
        }
      }

      return {
        note: decodedDisk,
        ...timingFields,
      };
    } catch {
      return null;
    }
  }

  private signNoteReviewSnapshot(input: {
    projectId: string;
    noteId: string;
    writeRev: number;
    blobSha: string;
    observedBasisHashes: Readonly<Record<string, string>>;
  }): string {
    const sortedEntries = Object.keys(input.observedBasisHashes)
      .sort()
      .map((k) => [k, input.observedBasisHashes[k]]);
    const payload = JSON.stringify([input.projectId, input.noteId, input.writeRev, input.blobSha, sortedEntries]);
    return createHmac('sha256', this.reviewSnapshotSecret)
      .update(payload, 'utf8')
      .digest('hex');
  }

  private verifyNoteReviewToken(input: {
    projectId: string;
    noteId: string;
    writeRev: number;
    blobSha: string;
    observedBasisHashes: Readonly<Record<string, string>>;
    token: string;
  }): boolean {
    if (!/^[0-9a-f]{64}$/i.test(input.token)) return false;
    const expectedHex = this.signNoteReviewSnapshot(input);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const actualBuf = Buffer.from(input.token.toLowerCase(), 'hex');
    return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  }
}
