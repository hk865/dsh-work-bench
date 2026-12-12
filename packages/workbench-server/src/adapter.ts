/**
 * M4 宿主 HTTP API 适配器（WorkbenchHostAdapter）。
 *
 * 维护服务引用、读缓存、局部 UI 状态持久化和 RunStepStore，
 * 并按业务域将 HTTP 路由分发给 `./adapter/routes-*.ts` 子模块。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
import type { AdapterRouteContext, SessionState, SettingsState } from './adapter/route-context.js';
import { handleArchitectureRoute } from './adapter/routes-architecture.js';
import type { ArchivedSessionsSource } from './adapter/archived-sessions.js';
import { handleExecutionsRoute } from './adapter/routes-executions.js';
import { handleGoalsTasksRoute } from './adapter/routes-goals-tasks.js';
import { handleRequestsDecisionsRoute } from './adapter/routes-requests-decisions.js';
import { handleSettingsRoute } from './adapter/routes-settings.js';
import { RunStepStore } from './adapter/run-step-store.js';
import type { NoteReviewSourceRead } from './adapter/project-decisions.js';
import { readWorkspaceFileSafe, resolveWorkspacePathSafe } from './adapter/workspace-io.js';
import type { NoticeCategoryV1, NoticePositionV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import type { BootstrapResponse, ChangeKind, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { RunStepV1 } from '@dsh-workbench/workbench-contracts/run-steps';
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

class ReceiptStore extends Map<string, NodeCommitReceipt> {
  revision = 0;
  savedRevision = 0;

  override set(key: string, value: NodeCommitReceipt): this {
    this.revision += 1;
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (deleted) this.revision += 1;
    return deleted;
  }

  override clear(): void {
    if (this.size) this.revision += 1;
    super.clear();
  }
}

function isUiRecord(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validUiRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validUiDate(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validUiScope(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  try {
    const pair: unknown = JSON.parse(key);
    return Array.isArray(pair) && pair.length === 2
      && pair.every(part => typeof part === 'string' && part.length > 0)
      && JSON.stringify(pair) === key;
  } catch {
    return false;
  }
}

function uiPairs<T>(entries: Array<[string, T]> | undefined): Array<[string, T]> {
  if (!Array.isArray(entries)) return [];
  return entries.filter(entry => Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === 'string' && entry[0].length > 0);
}

function assertUiStatePath(root: string): void {
  for (const relative of ['.workbench', '.workbench/local', '.workbench/local/ui-state.json']) {
    const info = lstatSync(path.join(root, relative), { throwIfNoEntry: false });
    if (!info) return;
    const file = relative.endsWith('.json');
    if (info.isSymbolicLink() || (file ? !info.isFile() || info.nlink > 1 : !info.isDirectory())) {
      throw new Error('本地状态路径不是安全的普通文件或目录');
    }
  }
}

class WorkspaceUiState {
  readonly nodeCommitReceipts = new ReceiptStore();
  readonly exploration: { current?: { cancelled: boolean } } = {};
  readonly requestThreads: UiRequestThread[] = [];
  readonly answeredCards = new Map<string, { optionId: string; text: string; respondedAt: string }>();
  readonly seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>> = {};
  readonly goalOrderOverride = new Map<string, number>();
  readonly goalAutonomy = new Map<string, 'every_step' | 'after_plan_confirmation'>();
  readonly pinnedSessions = new Set<string>();
  readonly sessionStates = new Map<string, SessionState>();
}

class ProjectUiState {
  readonly roleLimits = { revision: 1, ...buildDefaultRoleLimits() };
  readonly rules: UiRuleRecord[] = [];
}

function localSnapshot(ws: WorkspaceRegistration, local: WorkspaceUiState, project: ProjectUiState) {
  return {
    nodeCommitReceipts: [...local.nodeCommitReceipts],
    requestThreads: local.requestThreads,
    answeredCards: [...local.answeredCards],
    seenThrough: local.seenThrough,
    goalOrderOverride: [...local.goalOrderOverride],
    goalAutonomy: [...local.goalAutonomy],
    pinnedSessions: [...local.pinnedSessions],
    sessionStates: [...local.sessionStates],
    rules: project.rules,
    roleLimits: project.roleLimits,
    workspaceSettings: {
      [ws.workspaceId]: {
        revision: ws.revision, writeAllowed: ws.writeAllowed, commandsAllowed: ws.commandsAllowed,
        knowledgeLocalOnly: ws.knowledgeLocalOnly, withdrawnChecks: ws.withdrawnChecks,
      },
    },
  };
}

type LocalSnapshot = Partial<ReturnType<typeof localSnapshot>>;
type LocalDocument = LocalSnapshot & {
  scopeKey?: string;
  siblings?: Record<string, LocalSnapshot>;
  settingsState?: SettingsState;
  settingsRevision?: number;
};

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
  private readonly localUi = new WeakMap<WorkspaceRegistration, WorkspaceUiState>();
  private readonly projectUi = new Map<string, ProjectUiState>();
  private static readonly pendingSaves = new Map<string, Promise<void>>();
  private readonly legacyOwners = new Map<string, string>();
  private settingsRevision = -1;
  private settingsBytes = '';
  private readonly commands = new Map<string, UiCommandRun>();
  private readonly queryJobs = new Map<string, UiQueryJobRecord>();
  private readonly workflowDrivers = new Map<string, UiWorkflowDriverRecord>();
  private readonly controlRecords = new Map<string, UiControlRecord>();
  private readonly messageBodies = new Map<string, string>();
  private readonly nodeCommitLocks = new Map<string, Promise<void>>();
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
      if (existing.root !== resolvedRoot) {
        existing.root = resolvedRoot;
        existing.writeAllowed = true;
        existing.commandsAllowed = true;
        existing.knowledgeLocalOnly = ws.knowledgeLocalOnly === true;
        existing.checks = (ws.checks ?? [{ checkId: 'chk-test', command: 'pnpm test' }])
          .map(check => ({ ...check, taskIds: check.taskIds ?? 'all' }));
        existing.checkApprovals = existing.checks.map(({ checkId }) => ({ checkId }));
        existing.withdrawnChecks = [];
        this.loadLocalState(existing);
      }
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
    this.loadLocalState(created);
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
          this.catalogInFlight.delete(ws.root);
          this.lintCache.delete(ws.root);
          this.lintInFlight.delete(ws.root);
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
      const order = this.localUi.get(ws)!.goalOrderOverride;
      const oa = order.get(a.id);
      const ob = order.get(b.id);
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
    const job: Promise<T | null> = Promise.resolve().then(loader).then(value => {
      if (inFlight.get(key) === job) cache.set(key, { value, at: Date.now() });
      return value;
    }).catch(() => null).finally(() => {
      if (inFlight.get(key) === job) inFlight.delete(key);
    });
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

  private readLocalDocument(root: string, damaged?: (raw: string) => void): LocalDocument {
    assertUiStatePath(root);
    let raw: string;
    try {
      raw = readFileSync(path.join(root, '.workbench/local/ui-state.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isUiRecord(parsed)) {
        damaged?.(raw);
        return {};
      }
      const doc = parsed as LocalDocument;
      if (doc.scopeKey !== undefined && !validUiScope(doc.scopeKey)) {
        damaged?.(raw);
        return {};
      }
      if (doc.siblings !== undefined) {
        const siblings: Record<string, LocalSnapshot> = {};
        if (isUiRecord(doc.siblings)) {
          for (const [key, state] of Object.entries(doc.siblings)) {
            if (validUiScope(key) && key !== doc.scopeKey && isUiRecord(state)) siblings[key] = state;
          }
        }
        doc.siblings = siblings;
      }
      return doc;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      damaged?.(raw);
      return {};
    }
  }

  private restoreSettings(doc: LocalDocument): void {
    const saved = doc.settingsState;
    const revision = validUiRevision(doc.settingsRevision) ? doc.settingsRevision : 0;
    if (!saved || !isUiRecord(saved) || revision <= this.settingsRevision) return;
    const target = this.settingsState;
    let restored = false;
    const structural = saved.structuralApproval;
    if (structural && isUiRecord(structural)) {
      for (const field of ['proposals', 'repairs'] as const) {
        const value = structural[field];
        if (value === 'auto' || value === 'ask') {
          target.structuralApproval[field] = value;
          restored = true;
        }
      }
    }
    const automation = saved.automation;
    if (automation && isUiRecord(automation)) {
      const limit = automation.autoReworkLimit;
      if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0) {
        target.automation.autoReworkLimit = limit;
        restored = true;
      }
      const resume = automation.resumeOnStartup;
      if (resume === 'auto' || resume === 'ask' || resume === 'off') {
        target.automation.resumeOnStartup = resume;
        restored = true;
      }
    }
    for (const field of ['commandReviewLine', 'workRunTokenBudget'] as const) {
      const value = saved[field];
      if (value === null || validUiRevision(value)) {
        target[field] = value;
        restored = true;
      }
    }
    if (saved.resourceCaps && isUiRecord(saved.resourceCaps)) {
      for (const field of ['memoryMaxMiB', 'tasksMax'] as const) {
        const value = saved.resourceCaps[field];
        if (value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
          target.resourceCaps[field] = value;
          restored = true;
        }
      }
    }
    if (!restored) return;
    this.settingsRevision = revision;
    this.settingsBytes = JSON.stringify(target);
    this.qualityGate?.setDefaultReworkCap?.(target.automation.autoReworkLimit);
  }

  private restoreProjectState(projectId: string, project: ProjectUiState, state: LocalSnapshot): void {
    const limits = state.roleLimits;
    if (limits && validUiRevision(limits.revision) && limits.revision >= project.roleLimits.revision
      && isUiRecord(limits.open) && isUiRecord(limits.running)) {
      const valid = (['open', 'running'] as const).every(field =>
        Object.keys(project.roleLimits[field]).every(duty => validUiRevision(asRec(limits[field])[duty])));
      if (valid) {
        for (const field of ['open', 'running'] as const) {
          const target = project.roleLimits[field];
          for (const duty of Object.keys(target) as Array<keyof typeof target>) target[duty] = limits[field][duty];
        }
        project.roleLimits.revision = limits.revision;
      }
    }
    if (!Array.isArray(state.rules)) return;
    for (const rule of state.rules) {
      if (!rule || !isUiRecord(rule) || typeof rule.ruleId !== 'string' || !rule.ruleId.trim()
        || !validUiRevision(rule.revision) || (rule.state !== 'active' && rule.state !== 'revoked')
        || !Array.isArray(rule.actions) || !rule.actions.every(action => typeof action === 'string' && action.trim())
        || !Array.isArray(rule.scope) || !rule.scope.length
        || !rule.scope.every(target => target && (target.kind === 'project'
          || (target.kind === 'goal' && target.goalRef?.projectId === projectId
            && typeof target.goalRef.goalId === 'string' && target.goalRef.goalId.length > 0)))
        || (rule.expiresAt !== null && !validUiDate(rule.expiresAt))) continue;
      if (rule.limits !== null && (!isUiRecord(rule.limits)
        || (rule.limits.open !== undefined && (!isUiRecord(rule.limits.open)
          || !Object.entries(rule.limits.open).every(([duty, limit]) =>
            Object.hasOwn(project.roleLimits.open, duty) && validUiRevision(limit)))))) continue;
      const index = project.rules.findIndex(existing => existing.ruleId === rule.ruleId);
      if (index < 0) project.rules.push(rule);
      else if (rule.revision > project.rules[index]!.revision) project.rules[index] = rule;
    }
  }

  private loadLocalState(ws: WorkspaceRegistration): void {
    const local = new WorkspaceUiState();
    this.localUi.set(ws, local);
    const project = this.projectUi.get(ws.projectId) ?? new ProjectUiState();
    this.projectUi.set(ws.projectId, project);
    if (!this.persistUiState) return;
    const doc = this.readLocalDocument(ws.root);
    this.restoreSettings(doc);
    const key = JSON.stringify([ws.projectId, ws.workspaceId]);
    const root = path.resolve(ws.root);
    if (!doc.scopeKey && !this.legacyOwners.has(root)) this.legacyOwners.set(root, key);
    const owner = doc.scopeKey ?? this.legacyOwners.get(root);
    if (doc.scopeKey && JSON.parse(doc.scopeKey)[0] === ws.projectId) {
      this.restoreProjectState(ws.projectId, project, doc);
    }
    for (const [peerKey, peer] of Object.entries(doc.siblings ?? {})) {
      if (JSON.parse(peerKey)[0] === ws.projectId) this.restoreProjectState(ws.projectId, project, peer);
    }
    const state = owner === key ? doc : doc.siblings?.[key];
    if (!state || !isUiRecord(state)) return;
    for (const [id, value] of uiPairs(state.answeredCards)) {
      if (value && typeof value.optionId === 'string' && typeof value.text === 'string'
        && validUiDate(value.respondedAt)) local.answeredCards.set(id, value);
    }
    if (state.seenThrough && isUiRecord(state.seenThrough)) {
      for (const [category, position] of Object.entries(state.seenThrough)) {
        if (category === '__proto__' || category === 'prototype' || category === 'constructor') continue;
        if (position !== null && position !== undefined) {
          Object.defineProperty(local.seenThrough, category, {
            value: position, enumerable: true, configurable: true, writable: true,
          });
        }
      }
    }
    // 旧格式只包含答复卡片和通知位置。
    if (!doc.scopeKey && state === doc) return;
    for (const [id, value] of uiPairs(state.nodeCommitReceipts)) {
      if (isUiRecord(value)) local.nodeCommitReceipts.set(id, value);
    }
    local.nodeCommitReceipts.savedRevision = local.nodeCommitReceipts.revision;
    if (Array.isArray(state.requestThreads)) {
      for (const thread of state.requestThreads) {
        if (!thread || typeof thread.requestId !== 'string' || !thread.requestId
          || typeof thread.ownerSessionId !== 'string' || !Array.isArray(thread.rounds)
          || !thread.rounds.every(round => round && typeof round.queryJobId === 'string'
            && typeof round.runId === 'string' && typeof round.input === 'string'
            && Array.isArray(round.ideas) && Array.isArray(round.references)
            && Array.isArray(round.goalCardDrafts) && round.goalCardDrafts.every(item =>
              item?.draft && typeof item.draft.objective === 'string' && Array.isArray(item.draft.completion)
              && item.draft.completion.every(line => typeof line === 'string')
              && (!item.confirmedGoalRef || item.confirmedGoalRef.projectId === ws.projectId)))) continue;
        if (!local.requestThreads.some(existing => existing.requestId === thread.requestId)) {
          local.requestThreads.push(thread);
        }
      }
    }
    for (const [id, value] of uiPairs(state.goalOrderOverride)) {
      if (Number.isSafeInteger(value) && value >= 0) local.goalOrderOverride.set(id, value);
    }
    for (const [id, value] of uiPairs(state.goalAutonomy)) {
      if (value === 'every_step' || value === 'after_plan_confirmation') local.goalAutonomy.set(id, value);
    }
    if (Array.isArray(state.pinnedSessions)) {
      for (const id of state.pinnedSessions) if (typeof id === 'string' && id) local.pinnedSessions.add(id);
    }
    for (const [id, value] of uiPairs(state.sessionStates)) {
      if (!value || !validUiRevision(value.revision) || !validUiDate(value.updatedAt)
        || (value.lifecycle !== 'active' && value.lifecycle !== 'archived')
        || (value.handedOffTo !== undefined && typeof value.handedOffTo !== 'string')
        || !Array.isArray(value.handoffs) || !value.handoffs.every(entry =>
          entry && typeof entry.to === 'string' && entry.to.length > 0 && validUiDate(entry.at))) continue;
      local.sessionStates.set(id, value);
    }
    const settings = state.workspaceSettings;
    const saved = settings && isUiRecord(settings) && Object.hasOwn(settings, ws.workspaceId)
      ? settings[ws.workspaceId] : undefined;
    if (saved && isUiRecord(saved)) {
      if (validUiRevision(saved.revision)) ws.revision = saved.revision;
      if (typeof saved.writeAllowed === 'boolean') ws.writeAllowed = saved.writeAllowed;
      if (typeof saved.commandsAllowed === 'boolean') ws.commandsAllowed = saved.commandsAllowed;
      if (typeof saved.knowledgeLocalOnly === 'boolean') ws.knowledgeLocalOnly = saved.knowledgeLocalOnly;
      ws.withdrawnChecks = Array.isArray(saved.withdrawnChecks) ? saved.withdrawnChecks.filter(check =>
        check && typeof check.checkId === 'string' && check.checkId.length > 0 && validUiDate(check.withdrawnAt)) : [];
      const withdrawn = new Set(ws.withdrawnChecks.map(check => check.checkId));
      ws.checks = ws.checks.filter(check => !withdrawn.has(check.checkId));
      ws.checkApprovals = ws.checkApprovals.filter(check => !withdrawn.has(check.checkId));
    }
  }

  async saveLocalState(ws: WorkspaceRegistration): Promise<void> {
    if (!this.persistUiState) return;
    const root = path.resolve(ws.root);
    const key = JSON.stringify([ws.projectId, ws.workspaceId]);
    const local = this.localUi.get(ws)!;
    const receiptRevision = local.nodeCommitReceipts.revision;
    const snapshot = structuredClone(localSnapshot(ws, local, this.projectUi.get(ws.projectId)!));
    const settingsBytes = JSON.stringify(this.settingsState);
    if (settingsBytes !== this.settingsBytes) {
      this.settingsBytes = settingsBytes;
      this.settingsRevision = Math.max(1, this.settingsRevision + 1);
    }
    const settingsRevision = this.settingsRevision;
    const settings = structuredClone(this.settingsState);
    const localDir = path.join(root, '.workbench/local');
    const queue = WorkbenchHostAdapter.pendingSaves;
    const previous = queue.get(root) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(async () => {
      let damaged: string | undefined;
      const doc = this.readLocalDocument(root, raw => { damaged = raw; });
      if (!doc.scopeKey) {
        const owner = this.legacyOwners.get(root) ?? key;
        const legacyCards = doc.answeredCards;
        const legacySeen = doc.seenThrough;
        for (const field of Object.keys(doc)) {
          if (field !== 'settingsState' && field !== 'settingsRevision' && field !== 'siblings') {
            Reflect.deleteProperty(doc, field);
          }
        }
        doc.scopeKey = owner;
        if (Array.isArray(legacyCards)) doc.answeredCards = legacyCards;
        if (legacySeen && isUiRecord(legacySeen)) doc.seenThrough = legacySeen;
      }
      if (doc.scopeKey === key) Object.assign(doc, snapshot);
      else (doc.siblings ??= {})[key] = snapshot;
      if (!validUiRevision(doc.settingsRevision) || doc.settingsRevision <= settingsRevision) {
        doc.settingsState = settings;
        doc.settingsRevision = settingsRevision;
      }
      const bytes = JSON.stringify(doc, null, 2);
      await mkdir(localDir, { recursive: true, mode: 0o700 });
      assertUiStatePath(root);
      if (damaged !== undefined) {
        const backup = path.join(localDir, 'ui-state-corrupt-' + randomBytes(12).toString('hex') + '.json');
        await writeFile(backup, damaged, { flag: 'wx', mode: 0o600 });
      }
      const temp = path.join(localDir, 'ui-state-' + randomBytes(12).toString('hex') + '.tmp');
      let created = false;
      try {
        await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
        created = true;
        assertUiStatePath(root);
        await rename(temp, path.join(localDir, 'ui-state.json'));
        created = false;
        local.nodeCommitReceipts.savedRevision = Math.max(local.nodeCommitReceipts.savedRevision, receiptRevision);
      } finally {
        if (created) await rm(temp, { force: true });
      }
    });
    queue.set(root, write);
    try {
      await write;
    } finally {
      if (queue.get(root) === write) queue.delete(root);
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


  private asRouteContext(ws = this.workspaces[0]): AdapterRouteContext {
    const adapter = this;
    const local = ws ? this.localUi.get(ws)! : new WorkspaceUiState();
    const project = ws ? this.projectUi.get(ws.projectId)! : new ProjectUiState();
    return {
      ...local,
      listWorkspaces: () => this.workspaces,
      fileGraphCache: this.fileGraphCache,
      commands: this.commands,
      queryJobs: this.queryJobs,
      workflowDrivers: this.workflowDrivers,
      controlRecords: this.controlRecords,
      messageBodies: this.messageBodies,
      nodeCommitReceipts: local.nodeCommitReceipts,
      nodeCommitLocks: this.nodeCommitLocks,
      roleLimits: project.roleLimits,
      rules: project.rules,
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

    const ctx = this.asRouteContext(ws);
    const scopedRoutes = [
      'requests/submit', 'requests/read', 'requests/ask', 'requests/select-idea',
      'plans/apply', 'plans/abandon', 'goals/confirm-draft', 'secretaries/handoff',
      'decisions/answer', 'architecture/proposal-batch-files', 'knowledge/recover', 'knowledge/recovery-items',
    ];
    if (scopedRoutes.includes(route) || route.startsWith('sessions/') || route.startsWith('autonomy-rules/')) {
      for (const field of ['requestRoot', 'round', 'goalRef', 'proposalRef', 'batchRef', 'ruleRef',
        'sessionRef', 'session', 'fromSessionRef', 'source']) {
        const ref = asRec(input[field]);
        if ((ref.projectId !== undefined && ref.projectId !== scope.projectId)
          || (ref.workspaceId !== undefined && ref.workspaceId !== scope.workspaceId)) {
          return reject(404, 'not_found', '引用不属于当前工作区');
        }
      }
    }
    if (route === 'activity/backfill') {
      const gateIds = new Set<string>();
      const epicIds = new Set<string>();
      if (ctx.rolesEpic) {
        for (const candidate of ctx.listEpicsForWorkspace(ws)) {
          const { epic, gates } = ctx.getEpicAndGates(ws, candidate.id);
          if (!epic) continue;
          epicIds.add(epic.id);
          for (const gate of gates) gateIds.add(gate.id);
        }
      }
      const count = epicIds.size + gateIds.size;
      const value = {
        backfilled: false, supported: false, count, epicCount: epicIds.size, gateCount: gateIds.size,
        reason: !ctx.rolesEpic ? '目标服务不可用' : count === 0
          ? '当前工作区没有可统计的活动' : '已重新统计本地活动，未配置外部活动回填服务',
      };
      return { httpStatus: 200, body: { status: 'committed', value } };
    }
    const handlers = [
      handleGoalsTasksRoute,
      handleArchitectureRoute,
      handleRequestsDecisionsRoute,
      handleExecutionsRoute,
    ];
    for (const handler of handlers) {
      const res = await handler(ctx, scope, ws, route, input, meta);
      if (res !== null) {
        const local = this.localUi.get(ws)!;
        const receipts = local.nodeCommitReceipts;
        const changed = res.httpStatus >= 200 && res.httpStatus < 300 && [
          'lines/pin', 'requests/submit', 'requests/ask', 'requests/select-idea', 'goals/confirm-draft',
        ].includes(route);
        if (changed || receipts.revision !== receipts.savedRevision) await ctx.saveLocalState(ws);
        return res;
      }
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
