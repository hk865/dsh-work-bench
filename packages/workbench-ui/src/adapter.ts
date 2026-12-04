/**
 * M4 宿主 HTTP API 适配器（WorkbenchHostAdapter）。
 *
 * 将前端 React 19 UI 的 `/workbench/api/real/core/*` 与 `/workbench/api/real/settings/*`
 * 请求桥接到真实的 4 个工作台服务（CodeAnalysis / WorkbenchGraph / RolesEpic / QualityGate）
 * 以及工作区文件系统/git，不新增任何第 7 张 SQLite 表。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, QualityGateService } from '@dsh-workbench/quality-gate';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import {
  decodeNoteFile,
  type KnowledgeDriftReport,
  type LoadedArchitectureCatalog,
  type NoteFileV1,
  type WorkbenchGraphService,
} from '@dsh-workbench/workbench-graph';
import {
  buildArchitectureFindResult,
  buildArchitectureWorkScope,
  buildDefaultRoleLimits,
  collectGitUncommitted,
  collectKnowledgeGitStatus,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  execGit,
  gateFeedbackText,
  listWorkspaceFilesSafe,
  makeGoalRef,
  mapNodeStatusToPhase,
  presetSessionId,
  projectActivityForEpic,
  projectCatalogToAdopted,
  projectDecisionQueue,
  projectEpicToGoalDisplay,
  projectEpicToGoalRow,
  projectEpicToTaskGraph,
  projectFileGraphToObserved,
  projectSemanticFlowToDto,
  projectSemanticLinkToDto,
  projectSemanticLinkVerification,
  projectWorkLinesList,
  readWorkspaceFileSafe,
  saveWorkspaceFileSafe,
  sha256Hex,
  type CachedFileGraph,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
} from './adapter-helpers.js';
import type { NoticeCategoryV1, NoticePositionV1 } from './contracts/goal-decisions.js';
import type { BootstrapResponse, ChangeKind, CoreScope } from './contracts/host-http.js';
import type { QueryJobRef } from './contracts/query-job.js';
import { ROLE_LINE_DUTIES, type RoleLineDutyV1 } from './contracts/role-line-duties.js';
import { RUN_STEPS_PAGE_LIMIT, type RunStepsSummaryV1, type RunStepV1 } from './contracts/run-steps.js';
import type { WorkbenchChangeFeed } from './sse.js';
import { exportEpicEvalBundle, formatEvalBundleJsonl } from './trace-exporter.js';

export interface WorkspaceOption {
  projectId?: string;
  workspaceId?: string;
  name?: string;
  root: string;
  knowledgeLocalOnly?: boolean;
  checks?: Array<{ checkId: string; command: string; taskIds?: 'all' | string[] }>;
}

export interface WorkbenchHostAdapterOptions {
  workspaces?: readonly WorkspaceOption[];
  defaultWorkspaceRoot?: string;
  codeAnalysis?: CodeAnalysisService;
  workbenchGraph?: WorkbenchGraphService;
  rolesEpic?: RolesEpicService;
  qualityGate?: QualityGateService;
  changeFeed?: WorkbenchChangeFeed;
  /** 是否把临时会话/通知游标缓存在 `.workbench/local/ui-state.json`（默认 false，测试全内存）。 */
  persistUiState?: boolean;
}

export interface AdapterResponse {
  httpStatus: number;
  body: unknown;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function reject(httpStatus: number, code: string, reason: string, extra?: Record<string, unknown>): AdapterResponse {
  return {
    httpStatus,
    body: { status: 'rejected', code, reason, ...(extra ?? {}) },
  };
}

function okReady(value: unknown): AdapterResponse {
  return { httpStatus: 200, body: { status: 'ready', value } };
}

function okCommitted(value: unknown, extra?: Record<string, unknown>): AdapterResponse {
  return { httpStatus: 200, body: { status: 'committed', value, ...(extra ?? {}) } };
}

function asRec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * 宿主 API 适配器实现类。
 */
export class WorkbenchHostAdapter {
  private static readonly READ_CACHE_TTL_MS = 5_000;

  private readonly workspaces: WorkspaceRegistration[] = [];
  private readonly workspaceByKey = new Map<string, WorkspaceRegistration>();
  private readonly fileGraphCache = new Map<string, CachedFileGraph>();
  private readonly catalogCache = new Map<string, { value: LoadedArchitectureCatalog | null; at: number }>();
  private readonly catalogInFlight = new Map<string, Promise<LoadedArchitectureCatalog | null>>();
  private readonly lintCache = new Map<string, { value: KnowledgeDriftReport | null; at: number }>();
  private readonly lintInFlight = new Map<string, Promise<KnowledgeDriftReport | null>>();
  private readonly requestThreads: UiRequestThread[] = [];
  private readonly answeredCards = new Map<string, { optionId: string; text: string; respondedAt: string }>();
  private readonly seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>> = {};
  private readonly goalOrderOverride = new Map<string, number>();
  private readonly goalAutonomy = new Map<string, 'every_step' | 'after_plan_confirmation'>();
  private readonly pinnedSessions = new Set<string>();
  private readonly commands = new Map<string, UiCommandRun>();
  private readonly runSteps = new Map<string, { steps: RunStepV1[]; summary: RunStepsSummaryV1 }>();
  private readonly runIdBySession = new Map<string, string>();
  private readonly messageBodies = new Map<string, string>();
  private readonly roleLimits = { revision: 1, ...buildDefaultRoleLimits() };
  private readonly rules: UiRuleRecord[] = [];
  private readonly settingsState = {
    structuralApproval: {
      proposals: 'ask' as 'auto' | 'ask',
      repairs: 'ask' as 'auto' | 'ask',
    },
    commandReviewLine: null as number | null,
    automation: {
      autoReworkLimit: 3,
      resumeOnStartup: 'ask' as 'auto' | 'ask' | 'off',
    },
    workRunTokenBudget: null as number | null,
    resourceCaps: {
      memoryMaxMiB: null as number | null,
      tasksMax: null as number | null,
    },
  };

  private readonly codeAnalysis?: CodeAnalysisService;
  private readonly workbenchGraph?: WorkbenchGraphService;
  private readonly rolesEpic?: RolesEpicService;
  private readonly qualityGate?: QualityGateService;
  private readonly changeFeed?: WorkbenchChangeFeed;
  private readonly persistUiState: boolean;

  constructor(options: WorkbenchHostAdapterOptions = {}) {
    this.codeAnalysis = options.codeAnalysis;
    this.workbenchGraph = options.workbenchGraph;
    this.rolesEpic = options.rolesEpic;
    this.qualityGate = options.qualityGate;
    this.changeFeed = options.changeFeed;
    this.persistUiState = options.persistUiState === true;

    const initialWorkspaces =
      options.workspaces && options.workspaces.length > 0
        ? options.workspaces
        : options.defaultWorkspaceRoot
          ? [{ root: options.defaultWorkspaceRoot }]
          : [];

    initialWorkspaces.forEach((ws, idx) => {
      const resolvedRoot = path.resolve(ws.root);
      const projectId = ws.projectId || `proj-${idx + 1}`;
      const workspaceId = ws.workspaceId || 'main';
      const entry: WorkspaceRegistration = {
        projectId,
        workspaceId,
        name: ws.name || path.basename(resolvedRoot) || workspaceId,
        root: resolvedRoot,
        revision: 1,
        writeAllowed: true,
        commandsAllowed: true,
        knowledgeLocalOnly: ws.knowledgeLocalOnly === true,
        checks: (ws.checks && ws.checks.length > 0
          ? ws.checks
          : [{ checkId: 'chk-test', command: 'pnpm test', taskIds: 'all' as const }]
        ).map((c) => ({
          checkId: c.checkId,
          command: c.command,
          taskIds: c.taskIds ?? 'all',
        })),
        checkApprovals: [{ checkId: 'chk-test' }],
        withdrawnChecks: [],
      };
      this.workspaces.push(entry);
      this.workspaceByKey.set(`${projectId}\0${workspaceId}`, entry);
    });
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
      checks: [{ checkId: 'chk-test', command: 'pnpm test', taskIds: 'all' }],
      checkApprovals: [{ checkId: 'chk-test' }],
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
    const cached = this.fileGraphCache.get(ws.root);
    if (cached) return cached;
    if (!this.codeAnalysis) return null;
    try {
      const res = await this.codeAnalysis.captureFileGraph(ws.root);
      if (res.status !== 'ready') return null;
      const entry: CachedFileGraph = { graph: res.value, capturedAt: new Date().toISOString() };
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

  /** 读取或返回安全的架构目录结果（含短期缓存与并发去重）。 */
  private async loadCatalogSafe(ws: WorkspaceRegistration): Promise<LoadedArchitectureCatalog | null> {
    const graphSvc = this.workbenchGraph;
    if (!graphSvc) return null;
    return this.cachedReadSafe(ws.root, this.catalogCache, this.catalogInFlight, () =>
      graphSvc.loadArchitecture(ws.root),
    );
  }

  /** 执行确定性知识库体检（含短期缓存与并发去重）。 */
  private async lintSafe(ws: WorkspaceRegistration): Promise<KnowledgeDriftReport | null> {
    const graphSvc = this.workbenchGraph;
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

  /** 处理 `POST /workbench/api/real/settings/*` 请求。 */
  async handleSettingsPost(route: string, rawBody: unknown): Promise<AdapterResponse> {
    const body = asRec(rawBody);
    switch (route) {
      case 'snapshot':
        return okReady(this.buildSettingsSnapshot());

      case 'workspaces/access': {
        const scope = asRec(body.scope);
        const ws = this.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到对应工作区');
        if (typeof body.writeAllowed === 'boolean') ws.writeAllowed = body.writeAllowed;
        if (typeof body.commandsAllowed === 'boolean') ws.commandsAllowed = body.commandsAllowed;
        ws.revision += 1;
        this.emitChange(ws.projectId, ['project']);
        return okReady({ settings: this.buildSettingsSnapshot(), bootstrap: this.handleBootstrap(false) });
      }

      case 'knowledge-local': {
        const scope = asRec(body.scope);
        const ws = this.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到对应工作区');
        if (typeof body.knowledgeLocalOnly === 'boolean') {
          ws.knowledgeLocalOnly = body.knowledgeLocalOnly;
        } else if (typeof body.localOnly === 'boolean') {
          ws.knowledgeLocalOnly = body.localOnly;
        }
        ws.revision += 1;
        this.emitChange(ws.projectId, ['project', 'architecture']);
        return okReady({ settings: this.buildSettingsSnapshot(), bootstrap: this.handleBootstrap(false) });
      }

      case 'structural-approval/save': {
        const val = body.value && typeof body.value === 'object' ? asRec(body.value) : body;
        if (val.proposals === 'auto' || val.proposals === 'ask') {
          this.settingsState.structuralApproval.proposals = val.proposals;
        }
        if (val.repairs === 'auto' || val.repairs === 'ask') {
          this.settingsState.structuralApproval.repairs = val.repairs;
        }
        return okReady(this.buildSettingsSnapshot());
      }

      case 'command-review/save': {
        const val = body.commandReviewLineMinutes ?? body.lines ?? body.value ?? body.commandReviewLine;
        this.settingsState.commandReviewLine =
          typeof val === 'number' && Number.isFinite(val) ? Math.max(1, Math.round(val)) : null;
        return okReady(this.buildSettingsSnapshot());
      }

      case 'automation/save': {
        if (typeof body.autoReworkLimit === 'number' && Number.isFinite(body.autoReworkLimit)) {
          this.settingsState.automation.autoReworkLimit = Math.max(0, Math.min(20, Math.round(body.autoReworkLimit)));
        }
        if (body.resumeOnStartup === 'auto' || body.resumeOnStartup === 'ask' || body.resumeOnStartup === 'off') {
          this.settingsState.automation.resumeOnStartup = body.resumeOnStartup;
        }
        return okReady(this.buildSettingsSnapshot());
      }

      case 'run-budget/save': {
        const budget = body.workRunTokenBudget ?? body.budget ?? body.tokens;
        this.settingsState.workRunTokenBudget =
          typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.round(budget) : null;
        return okReady(this.buildSettingsSnapshot());
      }

      case 'resource-caps/save': {
        if (body.memoryMaxMiB === null || typeof body.memoryMaxMiB === 'number') {
          this.settingsState.resourceCaps.memoryMaxMiB = body.memoryMaxMiB as number | null;
        }
        if (body.tasksMax === null || typeof body.tasksMax === 'number') {
          this.settingsState.resourceCaps.tasksMax = body.tasksMax as number | null;
        }
        return okReady(this.buildSettingsSnapshot());
      }

      case 'checks/withdraw': {
        const scope = asRec(body.scope);
        const checkId = asStr(body.checkId);
        const ws = this.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到工作区');
        const idx = ws.checks.findIndex((c) => c.checkId === checkId);
        if (idx >= 0) {
          ws.checks.splice(idx, 1);
          ws.withdrawnChecks.push({ checkId, withdrawnAt: new Date().toISOString() });
        }
        return okReady(this.buildSettingsSnapshot());
      }

      default:
        return reject(404, 'not_found', `未发布设置路由 ${route}`);
    }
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

    switch (route) {
      // -------------------------------------------------------------------
      // Goals & Epics
      // -------------------------------------------------------------------
      case 'goals/list': {
        const epics = this.listEpicsForWorkspace(ws);
        const goals = epics.map((epic, i) =>
          projectEpicToGoalRow(scope, epic, i + 1, this.collectGatesForEpic(epic), i),
        );
        return okReady({
          goals,
          sourceCursor: cursorFromIso(new Date().toISOString()),
        });
      }

      case 'goals/read': {
        const goalId = asStr(input.goalId) || asStr(asRec(input.goalRef).goalId);
        const epics = this.listEpicsForWorkspace(ws);
        const idx = epics.findIndex((e) => e.id === goalId);
        if (idx < 0) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        const epic = epics[idx]!;
        const autonomy = this.goalAutonomy.get(epic.id) ?? 'after_plan_confirmation';
        return okReady({
          goal: {
            ref: makeGoalRef(scope.projectId, epic.id),
            objective: epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title,
            revision: Math.max(1, epic.revision ?? 1),
            workspaceRef: {
              aggregateType: 'Workspace',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
            },
            settings: {
              schemaVersion: 1,
              autonomy,
              order: idx,
              waitForGoalRef: null,
              parallelRisks: [],
            },
          },
          ordinal: idx + 1,
        });
      }

      case 'goals/display': {
        const goalRef = asRec(input.goalRef);
        const goalId = asStr(goalRef.goalId) || asStr(input.goalId);
        const { epic, gates } = this.getEpicAndGates(ws, goalId);
        if (!epic) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        return okReady(projectEpicToGoalDisplay(scope, epic, gates));
      }

      case 'goals/delivery': {
        const goalRef = asRec(input.goalRef);
        const goalId = asStr(goalRef.goalId);
        const { epic, gates } = this.getEpicAndGates(ws, goalId);
        if (!epic) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        const secretary = { projectId: scope.projectId, sessionId: presetSessionId('secretary') };
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        const nodes = graph.tasks.map((t) => ({
          task: {
            taskId: t.definition.taskId,
            title: t.definition.title,
            taskKind: t.definition.taskKind,
            requirementLevel: t.definition.requirementLevel,
            disposition: t.disposition,
            phase: t.effectivePhase,
          },
          reduction:
            t.effectivePhase === 'satisfied'
              ? { revision: 1, phase: 'satisfied', reducedAt: epic.updatedAt }
              : null,
          runs: t.execution ? [t.execution] : [],
          files: (t.definition.plannedFiles ?? []).map((p) => ({
            path: p,
            blob: null,
            sharedWithGoalRefs: [],
          })),
          review: epic.status === 'done' ? { review: { kind: 'committed' as const } } : null,
          pending: false,
          draft: null,
        }));
        return okReady({
          goal: {
            revision: Math.max(1, epic.revision ?? 1),
            workspaceRef: { projectId: scope.projectId, workspaceId: scope.workspaceId },
            settings: { autonomy: this.goalAutonomy.get(epic.id) ?? 'after_plan_confirmation' },
            objective: epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title,
          },
          phaseRevision: 1,
          acceptance: epic.status === 'done' ? { kind: 'accepted', acceptedAt: epic.updatedAt } : null,
          nodes,
          secretary,
        });
      }

      case 'goals/conflicts': {
        const epics = this.listEpicsForWorkspace(ws);
        return okReady({
          cards: [],
          footprintCompleteness: epics.map((e) => ({
            goalRef: makeGoalRef(scope.projectId, e.id),
            complete: true,
          })),
        });
      }

      case 'goals/overlap-gates': {
        const goalFilter = asStr(asRec(input.goalRef).goalId) || asStr(input.goalId);
        const epics = this.listEpicsForWorkspace(ws).filter((e) => !goalFilter || e.id === goalFilter);
        const gates: Array<Record<string, unknown>> = [];
        for (const epic of epics) {
          const rawGates = this.rolesEpic?.listOverlapGates?.(epic.id, ws.root) ?? [];
          for (const g of rawGates) {
            const candidateNode = epic.nodes.find((n) => n.id === g.candidateNodeId);
            const moduleId = candidateNode?.moduleId ?? 'root';
            gates.push({
              gateId: g.gateId,
              epicId: g.epicId,
              candidateNodeId: g.candidateNodeId,
              conflictingNodeIds: g.conflictingNodeIds,
              status: g.status,
              createdAt: g.createdAt,
              releasedAt: g.releasedAt ?? null,
              ref: {
                aggregateType: 'ModuleOverlapGate',
                projectId: scope.projectId,
                goalId: epic.id,
                taskId: g.candidateNodeId,
                moduleId,
              },
              revision: 1,
              waiting: { projectId: scope.projectId, goalId: epic.id, taskId: g.candidateNodeId },
              moduleId,
              running: g.conflictingNodeIds.map((tid) => ({
                task: { projectId: scope.projectId, goalId: epic.id, taskId: tid },
              })),
              noteRequest: null,
              release:
                g.status === 'released'
                  ? {
                      releasedAt: g.releasedAt ?? null,
                      releasedBy: g.releasedBy ?? 'human',
                      reason: g.resolution ?? '',
                    }
                  : null,
            });
          }
        }
        return okReady({ gates });
      }

      case 'goals/overlap-release': {
        const ref = asRec(input.ref ?? input.gateRef);
        const epicId = asStr(input.goalId ?? input.epicId ?? ref.goalId);
        let gateId = asStr(input.gateId);
        const candidateTaskId = asStr(input.taskId ?? ref.taskId);
        if (!gateId && epicId && candidateTaskId && this.rolesEpic) {
          const matched = this.rolesEpic
            .listOverlapGates(epicId, ws.root)
            .find((g) => g.candidateNodeId === candidateTaskId && g.status === 'open');
          gateId = matched?.gateId ?? '';
        }
        const released =
          this.rolesEpic && epicId && gateId
            ? this.rolesEpic.releaseOverlapGate(epicId, gateId, {
                releasedBy: asStr(input.releasedBy) || 'human',
                resolution: asStr(input.reason ?? input.resolution),
                workspaceRoot: ws.root,
              })
            : null;
        if (released) {
          this.emitChange(scope.projectId, ['goals', 'tasks']);
        }
        return {
          httpStatus: 200,
          body: {
            status: 'released',
            value: {
              released: Boolean(released),
              ...(released ? { gate: released } : {}),
            },
          },
        };
      }

      case 'goals/adviser-queue':
        return okReady({
          ref: {
            aggregateType: 'GoalAdviserQueue',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
          },
          revision: 1,
          schemaVersion: 1,
          entries: [],
        });

      case 'goals/reorder': {
        const goalOrder = Array.isArray(input.goalOrder) ? input.goalOrder : [];
        goalOrder.forEach((ref, idx) => {
          const gid = asStr(asRec(ref).goalId);
          if (gid) this.goalOrderOverride.set(gid, idx);
        });
        this.emitChange(scope.projectId, ['goals']);
        return okCommitted({ reordered: true });
      }

      case 'goals/settings/set': {
        const goalRef = asRec(input.goalRef);
        const gid = asStr(goalRef.goalId);
        const autonomy = asStr(asRec(input.settings).autonomy);
        if (gid && (autonomy === 'every_step' || autonomy === 'after_plan_confirmation')) {
          this.goalAutonomy.set(gid, autonomy);
        }
        this.emitChange(scope.projectId, ['goals']);
        return okCommitted({ updated: true });
      }

      case 'goals/control': {
        const goalRef = asRec(input.goalRef);
        const gid = asStr(goalRef.goalId);
        const kind = asStr(input.kind);
        if (this.rolesEpic && gid && kind === 'cancel') {
          this.rolesEpic.cancelEpic(gid);
          this.emitChange(scope.projectId, ['goals', 'tasks', 'executions']);
        }
        return okCommitted({
          fanOut: { problem: null, runs: [], continuations: [] },
        });
      }

      case 'goals/confirm-draft': {
        const idx = typeof input.index === 'number' ? input.index : 0;
        const roundRef = asRec(input.round);
        const qid = asStr(roundRef.queryJobId);
        let createdEpic: EpicRecord | null = null;
        for (const t of this.requestThreads) {
          const r = t.rounds.find((x) => x.queryJobId === qid);
          const draftItem = r?.goalCardDrafts[idx];
          if (r && draftItem && this.rolesEpic) {
            createdEpic = this.rolesEpic.createEpic({
              repoKey: path.resolve(ws.root),
              title: draftItem.draft.objective,
              objective: draftItem.draft.completion.join('\n'),
              nodes: [
                {
                  id: 'task-1',
                  title: draftItem.draft.objective,
                  assigneeRole: 'worker',
                  dependsOn: [],
                },
              ],
            });
            draftItem.confirmedGoalRef = makeGoalRef(scope.projectId, createdEpic.id);
            break;
          }
        }
        if (createdEpic) {
          this.emitChange(scope.projectId, ['goals', 'tasks']);
          return okCommitted({ goalRef: makeGoalRef(scope.projectId, createdEpic.id) });
        }
        return okCommitted({ confirmed: true });
      }

      case 'goals/accept-delivery':
      case 'goals/accept-partial': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const epic = this.rolesEpic?.getEpic(gid);
        if (epic && this.rolesEpic) {
          for (const n of epic.nodes) {
            if (n.status !== 'done') {
              this.rolesEpic.updateNodeStatus(epic.id, n.id, 'done');
            }
          }
          this.emitChange(scope.projectId, ['goals', 'tasks']);
        }
        return okCommitted({ accepted: true });
      }

      case 'goals/copy-draft':
        return okReady({
          draft: { objective: '继续完善交付成果', completion: [], autonomy: 'after_plan_confirmation' },
        });

      case 'goals/copy-confirm':
        return okCommitted({ copied: true });

      // -------------------------------------------------------------------
      // Tasks & Graph
      // -------------------------------------------------------------------
      case 'tasks/query': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        if (!epic) return reject(404, 'not_found', '该目标尚未制定执行计划');
        return okReady(projectEpicToTaskGraph(scope, epic, gates));
      }

      case 'tasks/timeline': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        if (!epic) return okReady({ tasks: [] });
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        return okReady({
          tasks: graph.tasks.map((t) => ({
            taskRef: t.ref,
            events: [
              {
                at: epic.updatedAt,
                phase: t.effectivePhase,
                disposition: t.disposition,
              },
            ],
          })),
        });
      }

      case 'tasks/requeue': {
        const triple = asRec(input.taskRef ?? input.task);
        const gid = asStr(triple.goalId);
        const tid = asStr(triple.taskId);
        if (this.rolesEpic && gid && tid) {
          this.rolesEpic.updateNodeStatus(gid, tid, 'pending');
          this.emitChange(scope.projectId, ['tasks', 'executions']);
        }
        return okCommitted({ requeued: true });
      }

      case 'tasks/hold/release': {
        const triple = asRec(input.taskRef);
        const gid = asStr(triple.goalId);
        const tid = asStr(triple.taskId);
        if (this.rolesEpic && gid && tid) {
          const epic = this.rolesEpic.getEpic(gid);
          const node = epic?.nodes.find((n) => n.id === tid);
          if (node && node.status === 'blocked') {
            this.rolesEpic.updateNodeStatus(gid, tid, 'pending');
            this.emitChange(scope.projectId, ['tasks']);
          }
        }
        return okCommitted({ released: true });
      }

      case 'graph/detail': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const nodeSpec = asRec(input.node);
        const taskId = asStr(asRec(nodeSpec.ref).taskId);
        const section = asStr(input.section) || 'summary';
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        const row = graph?.tasks.find((t) => t.definition.taskId === taskId) ?? null;

        if (section === 'participants') {
          const epicNode = epic?.nodes.find((n) => n.id === taskId);
          const duty = epicNode ? dutyForRoleName(epicNode.assigneeRole) : 'reviewer';
          const sid = epicNode?.sessionId || epicNode?.lineRef || presetSessionId(duty);
          return okReady({
            items: [
              {
                key: { projectId: scope.projectId, sessionId: sid },
                name: { source: 'duty_only', primary: duty, extraCount: 0, ordinal: null, tasks: [], goalRef: null, complete: true },
                status: { own: row?.effectivePhase === 'running' ? 'working' : 'standby', bucket: 'working' },
                via: 'claimed',
                duty,
              },
            ],
            nextCursor: null,
          });
        }
        if (section === 'risks') {
          const overlaps = epic && this.rolesEpic ? this.rolesEpic.detectClaimOverlaps(epic.nodes) : [];
          const items = overlaps
            .filter((o) => o.nodeA === taskId || o.nodeB === taskId)
            .map((o) => {
              const otherId = o.nodeA === taskId ? o.nodeB : o.nodeA;
              const other = epic?.nodes.find((n) => n.id === otherId);
              return {
                task: { projectId: scope.projectId, goalId: gid, taskId: otherId },
                title: other?.title ?? otherId,
                phase: other ? mapNodeStatusToPhase(other.status) : 'pending',
                shared: { kind: 'file', path: o.target, certainty: 'planned' },
              };
            });
          return okReady({ items, nextCursor: null });
        }
        const epicNode = epic?.nodes.find((n) => n.id === taskId);
        if (section === 'executions') {
          const items = (epicNode?.attempts ?? []).map((att, idx) => ({
            runRef: {
              aggregateType: 'Run' as const,
              projectId: scope.projectId,
              goalId: gid,
              runId: att.runId || `run-${gid}-${taskId}-${idx + 1}`,
            },
            revision: idx + 1,
            problem: att.status === 'failed' ? (att.summary || '执行失败') : null,
          }));
          return okReady({ items, nextCursor: null });
        }
        if (section === 'anomalies') {
          const isAnomalous =
            epicNode &&
            (epicNode.status === 'failed' ||
              epicNode.status === 'blocked' ||
              epicNode.status === 'awaiting_decision') &&
            (Boolean(epicNode.statusReason) || (epicNode.attempts ?? []).some((a) => a.status === 'failed'));
          if (!isAnomalous || !epicNode) {
            return okReady({ items: [], nextCursor: null });
          }
          const lastFailed = [...(epicNode.attempts ?? [])].reverse().find((a) => a.status === 'failed');
          const recordedAt = lastFailed?.finishedAt ?? lastFailed?.startedAt ?? epic!.updatedAt;
          const sid = epicNode.sessionId || epicNode.lineRef || presetSessionId(dutyForRoleName(epicNode.assigneeRole));
          const claimPaths = epicNode.claimPaths ?? [];
          return okReady({
            items: [
              {
                anchor: {
                  cause: 'archive_interrupted',
                  archivedBy: { kind: 'platform' },
                  recordedAt,
                  changedFiles:
                    claimPaths.length > 0
                      ? { status: 'partial', confirmed: [], possible: claimPaths, omitted: 0, source: 'worktree' }
                      : { status: 'not_entered' },
                },
                line: {
                  key: { projectId: scope.projectId, sessionId: sid },
                  name: { primary: epicNode.statusReason || lastFailed?.summary || '异常中断' },
                },
                problem: epicNode.statusReason || lastFailed?.summary || null,
                pickedUpBy: null,
              },
            ],
            nextCursor: null,
          });
        }

        const planned = row?.definition.plannedFiles ?? [];
        const executedFiles = planned.map((p) => ({
          runRef: row?.execution ?? { aggregateType: 'Run', projectId: scope.projectId, goalId: gid, runId: `run-${gid}-${taskId}` },
          path: p,
          workspaceId: scope.workspaceId,
          certainty: epicNode?.status === 'done' ? ('definite' as const) : ('possible' as const),
        }));
        const duty = epicNode ? dutyForRoleName(epicNode.assigneeRole) : 'executor';
        const sid = epicNode?.sessionId || epicNode?.lineRef || presetSessionId(duty);
        const noteQuery = epicNode?.moduleId || taskId;
        let nodeNotes: Record<string, unknown> = { status: 'not_available', reason: 'no_note_anchor' };
        if (this.workbenchGraph && epicNode) {
          try {
            const foundNotes = await this.workbenchGraph.find(ws.root, noteQuery, { kind: 'note', limit: 6 });
            if (foundNotes.hits.length > 0) {
              const items = [];
              for (const h of foundNotes.hits) {
                const decoded = await this.readDecodedNoteSafe(ws.root, h.path);
                const isFresh = h.verifyState !== 'needs_verification';
                items.push({
                  noteId: h.id,
                  version: 1,
                  storedState: 'accepted',
                  kind: decoded?.kind === 'link' || decoded?.kind === 'flow' || decoded?.kind === 'understanding' || decoded?.kind === 'decision' ? decoded.kind : 'understanding',
                  label: `${h.title}${h.verifyState ? ` · ${h.verifyState}` : ''}`,
                  topic: decoded?.topic ?? h.title,
                  topicKey: decoded?.topic ?? h.title,
                  conclusion: decoded?.conclusion ?? (h.snippet || h.subtitle || ''),
                  anchor: decoded?.anchor ?? (epicNode.moduleId ? { kind: 'module', moduleId: epicNode.moduleId } : { kind: 'file', path: (epicNode.claimPaths ?? [])[0] ?? '' }),
                  extraAnchors: decoded?.extraAnchors ?? [],
                  source: { kind: 'platform' },
                  goalId: gid,
                  confirmedByUser: false,
                  freshness: isFresh ? 'fresh' : 'stale',
                  changedFiles: [],
                  staleReasons: [],
                  sourceUnavailable: false,
                  invalid: false,
                  conflicting: false,
                  overQuota: false,
                  currentEligible: isFresh,
                  crossGoal: false,
                  anchorStatus: 'live',
                  anchorRetiredReasons: [],
                  retiredExtraAnchors: [],
                });
              }
              nodeNotes = {
                status: 'available',
                understanding: null,
                items,
                next: null,
                complete: !foundNotes.hasMore,
              };
            }
          } catch {
            // 读取任务关联注记失败时回退为 no_note_anchor，避免阻塞详情面板。
          }
        }
        return okReady({
          section: 'summary',
          task: row
            ? {
                task: row.definition,
                disposition: row.disposition,
                workspaceId: scope.workspaceId,
                responsibleNow: [
                  {
                    key: { projectId: scope.projectId, sessionId: sid },
                    duty,
                    name: {
                      source: 'duty_only',
                      primary: duty,
                      extraCount: 0,
                      ordinal: null,
                      tasks: [],
                      goalRef: makeGoalRef(scope.projectId, gid),
                      complete: true,
                    },
                  },
                ],
                owners: [],
                responsibility: 'has_responsibility',
                actualFiles: {
                  availability: 'available',
                  value: executedFiles,
                  possiblyIncomplete: false,
                  sourceCursor: null,
                },
                participation: {
                  complete: true,
                  executions: (epicNode?.attempts ?? []).length,
                  checks: gates.length,
                  consultations: 0,
                },
                holds: [],
                holdRelease: null,
                dispatch: null,
                stop: null,
                notes: nodeNotes,
              }
            : null,
          notes: nodeNotes,
          workspaceId: scope.workspaceId,
          mainWorkspaceId: scope.workspaceId,
        });
      }

      case 'graph/hover': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        const loaded = await this.loadCatalogSafe(ws);
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        return okReady({
          goalRef: makeGoalRef(scope.projectId, gid),
          groups: [],
          tasks: (graph?.tasks ?? []).map((t) => ({
            task: t.ref,
            planRef: graph!.plan.ref,
            title: t.definition.title,
            phase: t.effectivePhase,
            phaseCause: t.phaseCause ?? null,
            disposition: t.disposition,
            display: { neverRanTerminal: null, anomaly: null, attention: null },
            module: t.definition.scope.kind === 'module'
              ? { projectId: scope.projectId, moduleId: t.definition.scope.moduleRef }
              : null,
            owners: [],
            participatedLines: { status: 'exact', value: 1 },
          })),
          modules: (loaded?.modules ?? []).map((m) => ({
            module: { projectId: scope.projectId, moduleId: m.id },
            parent: null,
            undivided: true,
            name: m.name || m.id,
            paths: [...m.paths],
            responsibility: m.responsibility || `${m.id} 模块`,
            maintainer: { status: 'none' },
            unfinishedTasks: { status: 'exact', value: 0 },
            workingLines: { status: 'exact', value: 0 },
            lines: { status: 'exact', value: 0 },
            changedByLines: { availability: 'available', value: { status: 'exact', value: 0 }, possiblyIncomplete: false, sourceCursor: null },
            files: { availability: 'available', value: [], possiblyIncomplete: false, sourceCursor: null },
          })),
          files: { availability: 'available', value: [], possiblyIncomplete: false, sourceCursor: null },
          noteCounts: [],
          problems: [],
          sourceCursor: cursorFromIso(new Date().toISOString()),
        });
      }

      case 'nodes/commit':
      case 'nodes/rework': {
        const gid = asStr(asRec(input.goalRef ?? asRec(input.taskRef)).goalId);
        const tid = asStr(asRec(input.taskRef).taskId);
        if (this.rolesEpic && gid && tid) {
          this.rolesEpic.updateNodeStatus(gid, tid, route === 'nodes/commit' ? 'done' : 'pending');
          this.emitChange(scope.projectId, ['tasks', 'goals']);
        }
        return okCommitted({ updated: true });
      }

      // -------------------------------------------------------------------
      // Architecture & Knowledge
      // -------------------------------------------------------------------
      case 'architecture/read': {
        const loaded = await this.loadCatalogSafe(ws);
        if (!loaded) {
          return reject(404, 'not_found', '当前工作区未启用知识库图谱');
        }
        const projected = projectCatalogToAdopted(scope.projectId, loaded);
        if (!projected) {
          return reject(404, 'not_found', '当前工作区尚未建立 .workbench/architecture.json');
        }
        return okReady(projected);
      }

      case 'architecture/observation-state': {
        const cachedGraph = await this.getOrCaptureFileGraph(ws);
        const loaded = await this.loadCatalogSafe(ws);
        const projected = projectFileGraphToObserved(scope, cachedGraph, loaded);
        if (!projected) {
          return reject(404, 'not_found', '尚未采集文件依赖观测图');
        }
        return okReady(projected.observation);
      }

      case 'architecture/query': {
        const cachedGraph = await this.getOrCaptureFileGraph(ws);
        const loaded = await this.loadCatalogSafe(ws);
        const projected = projectFileGraphToObserved(scope, cachedGraph, loaded);
        if (!projected) {
          return okReady({ nodes: [], edges: [], unresolved: [], nextCursor: null });
        }
        return okReady(projected.observed);
      }

      case 'architecture/find': {
        const needle = asStr(input.needle);
        const loaded = await this.loadCatalogSafe(ws);
        const cachedGraph = await this.getOrCaptureFileGraph(ws);
        return okReady(buildArchitectureFindResult(scope, needle, loaded, cachedGraph));
      }

      case 'architecture/work-scope': {
        const epics = this.listEpicsForWorkspace(ws);
        const loaded = await this.loadCatalogSafe(ws);
        return okReady(buildArchitectureWorkScope(scope, epics, loaded));
      }

      case 'architecture/change-scope': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic } = this.getEpicAndGates(ws, gid);
        const loaded = await this.loadCatalogSafe(ws);
        const pathSet = new Set<string>();
        for (const node of epic?.nodes ?? []) {
          for (const p of node.claimPaths ?? []) {
            if (p) pathSet.add(p);
          }
        }
        const modCounts = new Map<string, number>();
        const files = [...pathSet].map((p) => {
          const matchedMod = loaded?.modules.find((m) =>
            m.paths.some((mp) => p === mp.replace(/\/+$/, '') || p.startsWith(`${mp.replace(/\/+$/, '')}/`)),
          )?.id;
          if (matchedMod) {
            modCounts.set(matchedMod, (modCounts.get(matchedMod) ?? 0) + 1);
          }
          return {
            path: p,
            moduleRef: matchedMod ? { projectId: scope.projectId, moduleId: matchedMod } : null,
            interfaceId: null,
            certainty: 'definite' as const,
          };
        });
        const modules = [...modCounts.entries()].map(([moduleId, changed]) => ({
          moduleRef: { projectId: scope.projectId, moduleId },
          changed,
          possible: 0,
        }));
        return okReady({
          goalRef: makeGoalRef(scope.projectId, gid),
          files,
          modules,
          counts: { files: files.length, changed: files.length, possible: 0 },
          complete: true,
          sourceCursor: null,
        });
      }

      case 'architecture/proposal-batch-files':
        return okReady({ files: [] });

      case 'architecture/semantic-flows': {
        if (!this.workbenchGraph) return okReady({ items: [], next: null, catalogRevision: 1 });
        const flowsRes = await this.workbenchGraph.listSemanticFlows(ws.root);
        return okReady({
          items: flowsRes.items.map(projectSemanticFlowToDto),
          next: null,
          catalogRevision: flowsRes.catalogRevision,
        });
      }

      case 'architecture/semantic-links': {
        if (!this.workbenchGraph) return okReady({ items: [], next: null, catalogRevision: 1 });
        const linksRes = await this.workbenchGraph.listSemanticLinks(ws.root);
        return okReady({
          items: linksRes.items.map(projectSemanticLinkToDto),
          next: null,
          catalogRevision: linksRes.catalogRevision,
        });
      }

      case 'architecture/semantic-links/check': {
        if (!this.workbenchGraph) return okReady({ items: [] });
        const rawItems = Array.isArray(input.items) ? input.items : [];
        const requests = rawItems
          .map((entry) => {
            const rec = asRec(entry);
            const noteId = asStr(rec.noteId);
            const version = typeof rec.version === 'number' ? rec.version : undefined;
            return noteId ? { noteId, version } : null;
          })
          .filter((x): x is { noteId: string; version: number | undefined } => x !== null);
        const results = await this.workbenchGraph.checkSemanticLinks(ws.root, requests);
        this.emitChange(scope.projectId, ['architecture']);
        return okReady({
          items: results.map((r) => ({
            noteId: r.noteId,
            version: r.version,
            verification:
              r.verification.status === 'broken' && r.verification.reason?.startsWith('未找到语义联系笔记')
                ? null
                : projectSemanticLinkVerification(r.verification),
          })),
        });
      }

      case 'notes/list': {
        if (!this.workbenchGraph) return okReady({ items: [] });
        const anchor = asRec(input.anchor);
        const target =
          asStr(anchor.kind) === 'module'
            ? `module:${asStr(anchor.moduleId)}`
            : asStr(anchor.kind) === 'file'
              ? asStr(anchor.path)
              : 'architecture';
        try {
          const found = await this.workbenchGraph.find(ws.root, target === 'architecture' ? '' : asStr(anchor.moduleId) || asStr(anchor.path), {
            kind: 'note',
            limit: 10,
          });
          const items = [];
          for (const h of found.hits) {
            const decoded = await this.readDecodedNoteSafe(ws.root, h.path);
            const conclusion = decoded?.conclusion || h.snippet || h.subtitle || '无摘要';
            const detailText = decoded?.body?.trim() ? decoded.body.trim().slice(0, 800) : conclusion;
            items.push({
              noteId: h.id,
              label: `${h.title}${h.verifyState ? ` · ${h.verifyState}` : ''}`,
              sections: {
                status: h.verifyState ?? 'verified',
                conclusion,
                detail: detailText,
              },
            });
          }
          return okReady({ items });
        } catch {
          return okReady({ items: [] });
        }
      }

      case 'knowledge/status': {
        const status = await collectKnowledgeGitStatus(ws.root, ws.knowledgeLocalOnly);
        return okReady(status);
      }

      case 'knowledge/problems': {
        const report = await this.lintSafe(ws);
        if (!report) return okReady({ problems: [] });
        const problems: Array<Record<string, unknown>> = [];
        let itemNo = 1;
        for (const cb of report.p1Drift.changedBasisNotes) {
          problems.push({
            itemNo: itemNo++,
            kind: 'other',
            files: [{ path: cb.path, source: 'committed' }],
            moduleIds: [],
            reason: `笔记「${cb.noteId}」所依据的文件已改动：${cb.changedPaths.join(', ')}`,
          });
        }
        return okReady({ problems });
      }

      case 'knowledge/recovery-items':
        return okReady({ items: [] });

      case 'knowledge/recover':
        return okReady({ recovered: true });

      case 'knowledge/commit': {
        const msg = asStr(input.message).trim() || 'chore(workbench): commit .workbench knowledge updates';
        await execGit(ws.root, ['add', '--', '.workbench']);
        const res = await execGit(ws.root, ['commit', '-m', msg]);
        const head = (await execGit(ws.root, ['rev-parse', 'HEAD'])).stdout.trim();
        const branch = (await execGit(ws.root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
        if (!res.ok && !res.stdout.includes('nothing to commit')) {
          return reject(409, 'git_error', res.stderr || '提交知识目录失败');
        }
        this.emitChange(scope.projectId, ['architecture']);
        return okReady({ commit: head || 'HEAD', branch: branch || 'main', files: 1 });
      }

      case 'workspaces/exploration/deepen': {
        if (this.workbenchGraph) {
          const nestedInput = asRec(input.input);
          const modObj = asRec(nestedInput.module);
          const moduleId = asStr(modObj.moduleId) || asStr(input.moduleId) || undefined;
          await this.workbenchGraph.deepenArchitecture(ws.root, {
            ...(moduleId ? { moduleId } : {}),
          });
          this.fileGraphCache.delete(ws.root);
          await this.getOrCaptureFileGraph(ws);
          this.emitChange(scope.projectId, ['architecture']);
        }
        return okCommitted({ explored: true, deepened: true });
      }

      case 'workspaces/exploration/continue': {
        if (this.workbenchGraph) {
          await this.workbenchGraph.bootstrapArchitecture(ws.root, {});
          this.fileGraphCache.delete(ws.root);
          await this.getOrCaptureFileGraph(ws);
          this.emitChange(scope.projectId, ['architecture']);
        }
        return okCommitted({ explored: true });
      }

      case 'workspaces/exploration/stop':
        return okCommitted({ stopped: true });

      case 'workspaces/registration':
        return okReady({
          workspace: {
            ref: { aggregateType: 'Workspace', projectId: ws.projectId, workspaceId: ws.workspaceId },
            revision: ws.revision,
            name: ws.name,
          },
        });

      // -------------------------------------------------------------------
      // Main / Requests / Plans / Queries
      // -------------------------------------------------------------------
      case 'main/read': {
        const goalIdFilter = input.goalId ? asStr(input.goalId) : null;
        const epics = this.listEpicsForWorkspace(ws);
        const filteredThreads = this.requestThreads.filter(
          (t) => goalIdFilter === null || t.goalId === null || t.goalId === goalIdFilter,
        );

        const requests = filteredThreads.map((t) => ({
          requestRoot: {
            aggregateType: 'QueryJob' as const,
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            queryJobId: t.requestId,
          },
          owner: { projectId: scope.projectId, sessionId: t.ownerSessionId },
          ownerState: 'owned',
          effectiveGoalId: t.goalId,
          goalId: t.goalId,
          candidate: null,
          rounds: t.rounds.map((r) => ({
            ref: {
              aggregateType: 'QueryJob' as const,
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
            },
            runRef: {
              aggregateType: 'QueryRun' as const,
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
              runId: r.runId,
            },
            runSteps: null,
            kind: r.kind,
            input: r.input,
            references: r.references,
            answer: r.answer,
            ideas: r.ideas,
            session: { projectId: scope.projectId, sessionId: r.sessionId },
            status: r.status,
            absorbedInto: null,
            closeCode: null,
            closeMessage: null,
            goalCardDrafts: r.goalCardDrafts,
            selectedIdea:
              r.selectedIdeaIndex !== null
                ? {
                    round: {
                      aggregateType: 'QueryJob' as const,
                      projectId: scope.projectId,
                      workspaceId: scope.workspaceId,
                      queryJobId: r.queryJobId,
                    },
                    index: r.selectedIdeaIndex,
                  }
                : null,
          })),
        }));

        const lintReport = await this.lintSafe(ws);
        const gateMap = new Map<string, GateRunRecord[]>();
        for (const e of epics) gateMap.set(e.id, this.collectGatesForEpic(e));
        const q = projectDecisionQueue({
          scope,
          epics,
          gateRunsByEpic: gateMap,
          lintReport,
          rolesEpic: this.rolesEpic,
          unknownReviews: this.qualityGate?.listUnknownCallReviews({ workspaceRoot: ws.root }) ?? [],
          answeredCards: this.answeredCards,
          seenThrough: this.seenThrough,
        });

        const nodeReceipts: Array<Record<string, unknown>> = [];
        for (const e of epics) {
          if (goalIdFilter && e.id !== goalIdFilter) continue;
          for (const n of e.nodes) {
            if (n.status === 'done') {
              const lastAttempt = (n.attempts ?? []).at(-1);
              nodeReceipts.push({
                taskRef: { taskId: n.id, title: n.title },
                decision: 'committed',
                sha: n.archSnapshotId ? n.archSnapshotId.slice(0, 7) : null,
                reviewedAt: lastAttempt?.finishedAt ?? e.updatedAt,
                files: (n.claimPaths ?? []).length,
              });
            }
          }
        }

        return okReady({
          notices: q.notices,
          requests,
          cards: q.waitingAnswer,
          pendingSourceRequests: 0,
          nodeReceipts: nodeReceipts.slice(0, 10),
          next: null,
        });
      }

      case 'requests/recipient':
        return okReady({
          recipient: { projectId: scope.projectId, sessionId: presetSessionId('secretary') },
          note: '由工作台秘书主线受理',
        });

      case 'requests/submit': {
        const text = asStr(input.text).trim();
        const goalId = input.goalId ? asStr(input.goalId) : null;
        const refs = Array.isArray(input.references) ? (input.references as UiRequestRound['references']) : [];
        const queryJobId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const runId = `qrun-${Date.now()}`;
        const nowIso = new Date().toISOString();

        let replyAnswer = `已记录请求：「${text}」。`;
        const epics = this.listEpicsForWorkspace(ws);
        if (this.rolesEpic && epics.length > 0) {
          const targetEpic = (goalId ? epics.find((e) => e.id === goalId) : epics[0]) ?? epics[0]!;
          replyAnswer = `当前焦点目标「${targetEpic.title}」（${targetEpic.status}），共 ${targetEpic.nodes.length} 个任务节点，最新进度：${targetEpic.nodes.map((n) => `${n.title}[${n.status}]`).join('、')}。`;
        } else {
          const loaded = await this.loadCatalogSafe(ws);
          if (loaded?.status === 'ready') {
            replyAnswer = `已结合当前架构目录（${loaded.modules.length} 个模块）受理请求：「${text}」。你可以在“计划”页生成或调整阶段方案。`;
          }
        }

        const reqId = `req-${Date.now()}`;
        const thread: UiRequestThread = {
          requestId: reqId,
          goalId,
          ownerSessionId: presetSessionId('secretary'),
          createdAt: nowIso,
          rounds: [
            {
              queryJobId,
              runId,
              kind: 'request',
              input: text,
              answer: replyAnswer,
              ideas: [],
              selectedIdeaIndex: null,
              goalCardDrafts: [
                {
                  index: 0,
                  draft: {
                    objective: text,
                    completion: ['完成实现与对应单元测试验证'],
                    autonomy: 'after_plan_confirmation',
                  },
                  confirmedGoalRef: null,
                },
              ],
              sessionId: presetSessionId('secretary'),
              status: 'completed',
              createdAt: nowIso,
              finishedAt: new Date().toISOString(),
              references: refs,
            },
          ],
        };
        this.requestThreads.push(thread);
        this.emitChange(scope.projectId, ['queries', 'messages']);

        const requestRoot: QueryJobRef = {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId: reqId,
        };
        return { httpStatus: 200, body: { status: 'queued', requestRoot, value: { requestRoot } } };
      }

      case 'requests/read': {
        const rootRef = asRec(input.requestRoot);
        const reqId = asStr(rootRef.queryJobId);
        const thread = this.requestThreads.find((t) => t.requestId === reqId);
        if (!thread) {
          return reject(404, 'not_found', '找不到对应的请求会话');
        }
        return okReady({
          requestRoot: {
            aggregateType: 'QueryJob',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            queryJobId: thread.requestId,
          },
          feedback: null,
          rounds: thread.rounds.map((r) => ({
            ref: {
              aggregateType: 'QueryJob',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
            },
            answer: r.answer,
            ideas: r.ideas,
            status: r.status,
          })),
        });
      }

      case 'requests/ask': {
        const text = asStr(input.text).trim();
        const roundRef = asRec(input.round);
        const targetQid = asStr(roundRef.queryJobId);
        const queryJobId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const nowIso = new Date().toISOString();
        const parentThread =
          this.requestThreads.find((t) => t.rounds.some((r) => r.queryJobId === targetQid)) ??
          this.requestThreads.at(-1);
        if (parentThread) {
          parentThread.rounds.push({
            queryJobId,
            runId: `qrun-${Date.now()}`,
            kind: 'followup',
            input: text,
            answer: `已收到补充追问：「${text}」。`,
            ideas: [],
            selectedIdeaIndex: null,
            goalCardDrafts: [],
            sessionId: presetSessionId('secretary'),
            status: 'completed',
            createdAt: nowIso,
            finishedAt: nowIso,
            references: [],
          });
        }
        const followupRound: QueryJobRef = {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId,
        };
        this.emitChange(scope.projectId, ['queries']);
        return { httpStatus: 200, body: { status: 'queued', followupRound, value: { followupRound } } };
      }

      case 'requests/select-idea':
        return { httpStatus: 200, body: { status: 'queued', value: { selected: true } } };

      case 'plans/request-candidate': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        if (!epic || (epic.status !== 'draft' && epic.status !== 'awaiting_confirm')) {
          return reject(404, 'not_found', '当前没有待审草案候选');
        }
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        return okReady({
          head: {
            ref: {
              aggregateType: 'PlanProposal',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              proposalId: `proposal-${epic.id}`,
            },
            revision: Math.max(1, epic.revision ?? 1),
            status: 'candidate',
            issues: [],
            draft: graph.plan,
          },
          status: 'candidate',
          impact: { marks: [] },
        });
      }

      case 'plans/versions': {
        const gid = asStr(input.goalId);
        const { epic } = this.getEpicAndGates(ws, gid);
        if (!epic) return okReady({ items: [] });
        const revs = epic.revisions ?? [];
        const items =
          revs.length > 0
            ? revs.map((rev) => ({
                revision: rev.revision,
                at: rev.updatedAt,
                reasonLabel: rev.reason || '计划修订',
              }))
            : [{ revision: Math.max(1, epic.revision ?? 1), at: epic.createdAt, reasonLabel: '初始采纳版本' }];
        return okReady({ items });
      }

      case 'plans/proposal': {
        const refRec = asRec(input.proposalRef ?? input.ref ?? input);
        const propId = asStr(refRec.proposalId) || `proposal-${asStr(asRec(input.goalRef).goalId)}`;
        const gid =
          asStr(asRec(input.goalRef).goalId) ||
          (propId.startsWith('proposal-') ? propId.slice('proposal-'.length) : '');
        const { epic, gates } = gid ? this.getEpicAndGates(ws, gid) : { epic: null, gates: [] };
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        return okReady({
          ref: {
            aggregateType: 'PlanProposal',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            proposalId: propId || `proposal-${gid || 'draft'}`,
          },
          revision: Math.max(1, epic?.revision ?? 1),
          status: 'candidate',
          reason: { text: epic?.objective || epic?.title || '草案候选' },
          draft: graph?.plan ?? { tasks: [] },
        });
      }

      case 'plans/propose': {
        const gid = asStr(asRec(input.goalRef).goalId);
        return okCommitted({
          ref: {
            aggregateType: 'PlanProposal',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            proposalId: `proposal-${gid || Date.now()}`,
          },
          revision: 1,
          issues: [],
        });
      }

      case 'plans/apply': {
        const propId = asStr(asRec(input.proposalRef).proposalId);
        const epicId = propId.startsWith('proposal-') ? propId.slice('proposal-'.length) : '';
        if (epicId && this.rolesEpic) {
          const epic = this.rolesEpic.getEpic(epicId);
          if (epic && (epic.status === 'draft' || epic.status === 'awaiting_confirm')) {
            this.rolesEpic.confirmEpic(epicId);
            this.emitChange(scope.projectId, ['goals', 'tasks']);
          }
        }
        return okCommitted({ applied: true });
      }

      case 'plans/abandon':
        return okCommitted({ abandoned: true });

      case 'queries/ask':
        return { httpStatus: 200, body: { status: 'queued', value: { queryJobId: `q-${Date.now()}` } } };

      case 'queries/read':
        return reject(404, 'not_found', '暂无额外 Query 运行详情');

      case 'queries/answer':
      case 'queries/cancel':
      case 'queries/resolve-unknown':
        return okReady({ settled: true });

      // -------------------------------------------------------------------
      // Decisions & Autonomy
      // -------------------------------------------------------------------
      case 'decisions/queue': {
        const epics = this.listEpicsForWorkspace(ws);
        const lintReport = await this.lintSafe(ws);
        const gateMap = new Map<string, GateRunRecord[]>();
        for (const e of epics) gateMap.set(e.id, this.collectGatesForEpic(e));
        const q = projectDecisionQueue({
          scope,
          epics,
          gateRunsByEpic: gateMap,
          lintReport,
          rolesEpic: this.rolesEpic,
          unknownReviews: this.qualityGate?.listUnknownCallReviews({ workspaceRoot: ws.root }) ?? [],
          answeredCards: this.answeredCards,
          seenThrough: this.seenThrough,
        });
        const goalFilter = input.goalRef ? asStr(asRec(input.goalRef).goalId) : null;
        const matchesGoal = (entry: Record<string, unknown>) => {
          if (!goalFilter) return true;
          const subj = asRec(entry.subject);
          return asStr(subj.kind) === 'goal' && asStr(asRec(subj.goalRef).goalId) === goalFilter;
        };
        return okReady({
          ...q,
          waitingAnswer: q.waitingAnswer.filter(matchesGoal),
          history: q.history.filter(matchesGoal),
          notices: q.notices.filter(matchesGoal),
        });
      }

      case 'decisions/candidate-card': {
        const gid = asStr(asRec(input.goalRef ?? asRec(input.subject).goalRef).goalId);
        const { epic } = this.getEpicAndGates(ws, gid);
        return okReady({
          diagnosis: epic ? [{ message: `草案包含 ${epic.nodes.length} 个阶段任务` }] : [],
          exactReview: { status: 'ready', value: { status: 'not_sent' } },
          exportRead: { status: 'unavailable' },
          standardChange: { status: 'ready', value: null },
          card: { candidateStatus: 'candidate', staleReason: null },
        });
      }

      case 'decisions/card':
        return okReady({ subject: { kind: 'project', projectRef: { projectId: scope.projectId } } });

      case 'decisions/answer': {
        const src = asRec(input.source);
        const kind = asStr(src.kind);
        const key = asStr(src.key);
        const sel = asRec(input.selection);
        const optionId = asStr(sel.optionId) || asStr(sel.kind) || 'approve';
        const text = asStr(input.text);
        const nowIso = new Date().toISOString();

        if (kind === 'candidate' && key.startsWith('candidate:') && this.rolesEpic) {
          const epicId = key.slice('candidate:'.length);
          if (optionId === 'confirm_epic' || optionId === 'approve') {
            this.rolesEpic.confirmEpic(epicId);
          } else if (optionId === 'cancel_epic' || optionId === 'reject') {
            this.rolesEpic.cancelEpic(epicId);
          }
          this.answeredCards.set(`epic-draft:${epicId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'note_review' && key.startsWith('note-review:') && this.workbenchGraph) {
          const noteId = key.slice('note-review:'.length);
          if (optionId === 'verify_note') {
            await this.workbenchGraph.verifyNote(ws.root, noteId, { updatedBy: 'human' }).catch(() => undefined);
          }
          this.answeredCards.set(`note-stale:${noteId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'goal_conflict' && key.startsWith('goal-conflict:')) {
          const epicId = key.slice('goal-conflict:'.length);
          this.answeredCards.set(`epic-overlap:${epicId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'goal_cause' && key.startsWith('unknown-review:') && this.qualityGate) {
          const runId = key.slice('unknown-review:'.length);
          if (optionId === 'hold') {
            this.qualityGate.holdUnknownCallReview(runId, {
              reason: text || '决策队列人工暂缓',
              resolvedBy: 'human',
              workspaceRoot: ws.root,
            });
          } else {
            this.qualityGate.resolveUnknownCallReview(runId, {
              decision: optionId === 'rework' ? 'rework' : 'approve',
              reason: text || (optionId === 'rework' ? '要求清理未知副作用并返工' : '人工批准通过'),
              resolvedBy: 'human',
              workspaceRoot: ws.root,
            });
          }
          this.answeredCards.set(`unknown-review:${runId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'goal_cause' && key.startsWith('goal-cause:')) {
          const [, epicId] = key.split(':');
          if (optionId === 'reverify_gate' && this.qualityGate && epicId) {
            await this.qualityGate
              .evaluatePrePrGate({
                ticketId: epicId,
                workspaceRoot: ws.root,
                runFormalDiff: false,
                runDuplicateCheck: false,
              })
              .catch(() => undefined);
          }
          for (const pin of Array.isArray(src.pins) ? src.pins : []) {
            const p = asRec(asRec(pin).ref);
            if (asStr(p.aggregateType) === 'Run' && epicId) {
              this.answeredCards.set(`gate-fail:${epicId}:${asStr(p.runId)}`, {
                optionId,
                text,
                respondedAt: nowIso,
              });
            }
          }
        }

        await this.saveLocalState(ws);
        this.emitChange(scope.projectId, ['goals', 'tasks', 'architecture', 'other']);
        return okCommitted({ state: 'applied' });
      }

      case 'decisions/notices/seen': {
        const through = asRec(input.seenThrough ?? input);
        for (const [k, v] of Object.entries(through)) {
          if (v && typeof v === 'object') {
            this.seenThrough[k as NoticeCategoryV1] = v as NoticePositionV1;
          }
        }
        await this.saveLocalState(ws);
        return okCommitted({ seenThrough: this.seenThrough });
      }

      case 'autonomy-rules':
        return okReady({ set: { revision: 1 }, rules: this.rules });

      case 'autonomy-rules/create':
      case 'autonomy-rules/update':
        return okCommitted({ rules: this.rules });

      case 'autonomy-rules/revoke': {
        const rid = asStr(asRec(input.ruleRef).ruleId);
        const rule = this.rules.find((r) => r.ruleId === rid);
        if (rule) rule.state = 'revoked';
        return okCommitted({ revoked: true });
      }

      // -------------------------------------------------------------------
      // Work Lines / Members / Sessions / Controls / Messages
      // -------------------------------------------------------------------
      case 'lines/list': {
        const epics = this.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, this.pinnedSessions, this.rolesEpic);
        return okReady(list);
      }

      case 'lines/read': {
        const key = asRec(input.key);
        const sessionId = asStr(key.sessionId);
        const epics = this.listEpicsForWorkspace(ws);
        const { detailsBySessionId } = projectWorkLinesList(scope, epics, this.pinnedSessions, this.rolesEpic);
        const found = detailsBySessionId.get(sessionId);
        if (!found) {
          return reject(404, 'not_found', `未找到工作线 ${sessionId}`);
        }
        return okReady(found);
      }

      case 'lines/page': {
        const section = asStr(input.section) || 'executions';
        const key = asRec(input.key);
        const sessionId = asStr(key.sessionId);
        const nowIso = new Date().toISOString();
        const cursor = cursorFromIso(nowIso);
        if (section === 'executions') {
          const epics = this.listEpicsForWorkspace(ws);
          const items: Array<Record<string, unknown>> = [];
          for (const e of epics) {
            for (const n of e.nodes) {
              const sid = n.sessionId || n.lineRef || presetSessionId(dutyForRoleName(n.assigneeRole));
              if (sid !== sessionId) continue;
              const attempts = n.attempts ?? [];
              const lastAttempt = attempts.at(-1);
              items.push({
                kind: 'execution',
                session: { projectId: scope.projectId, sessionId: sid },
                generation: 1,
                runRef: {
                  aggregateType: 'Run',
                  projectId: scope.projectId,
                  goalId: e.id,
                  runId: lastAttempt?.runId || `run-${e.id}-${n.id}-${Math.max(1, attempts.length)}`,
                },
                revision: 1,
                task: { projectId: scope.projectId, goalId: e.id, taskId: n.id },
                startedAt: attempts[0]?.startedAt ?? e.createdAt,
                status: n.status === 'active' ? 'running' : 'ended',
                outcome: n.status === 'done' ? 'completed' : n.status === 'failed' ? 'failed' : null,
                checks: [],
              });
            }
          }
          return okReady({ section: 'executions', segments: [], scope: 'indexed', items, nextCursor: null, sourceCursor: cursor });
        }
        return okReady({ section, items: [], nextCursor: null, sourceCursor: cursor });
      }

      case 'lines/archived':
        return okReady({
          rows: [],
          nextCursor: null,
          sourceCursor: cursorFromIso(new Date().toISOString()),
          withoutArchivedAt: { status: 'exact', value: 0 },
        });

      case 'lines/pin': {
        const add = Array.isArray(input.add) ? input.add : [];
        const remove = Array.isArray(input.remove) ? input.remove : [];
        for (const r of add) {
          const sid = asStr(asRec(r).sessionId);
          if (sid) this.pinnedSessions.add(sid);
        }
        for (const r of remove) {
          const sid = asStr(asRec(r).sessionId);
          if (sid) this.pinnedSessions.delete(sid);
        }
        this.emitChange(scope.projectId, ['sessions']);
        return okCommitted({ pinned: [...this.pinnedSessions] });
      }

      case 'role-lines/read': {
        const epics = this.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, this.pinnedSessions, this.rolesEpic);
        return okReady({
          rows: list.rows.map((row) => ({
            row,
            creator: { kind: 'platform', label: 'DSH Workbench' },
          })),
        });
      }

      case 'role-lines/allocation': {
        const epics = this.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, this.pinnedSessions, this.rolesEpic);
        const duties: Record<string, { holders: unknown[] }> = {
          secretary: { holders: [] },
          adviser: { holders: [] },
          scribe: { holders: [] },
          reviewer: { holders: [] },
          executor: { holders: [] },
        };
        for (const r of list.rows) {
          if (duties[r.duty]) duties[r.duty]!.holders.push(r.key);
        }
        return okReady({ duties });
      }

      case 'role-lines/operations':
        return okReady([]);

      case 'projects/role-limits':
        return okReady({ ...this.roleLimits });

      case 'projects/role-limits/set': {
        const open = asRec(input.open);
        for (const duty of ROLE_LINE_DUTIES) {
          if (typeof open[duty] === 'number' && Number.isFinite(open[duty])) {
            this.roleLimits.open[duty] = Math.max(1, Math.round(open[duty] as number));
          }
        }
        this.roleLimits.revision += 1;
        this.emitChange(scope.projectId, ['project']);
        return okCommitted({ ...this.roleLimits });
      }

      case 'sessions/read': {
        const sessionId = asStr(input.sessionId) || asStr(asRec(input.sessionRef).sessionId);
        return okReady({
          ref: { projectId: scope.projectId, sessionId },
          revision: 1,
          lifecycle: 'active',
        });
      }

      case 'sessions/facts':
        return okReady({ waits: [] });

      case 'sessions/history':
        return okReady({ items: [] });

      case 'sessions/archive-line':
      case 'sessions/archive-release':
      case 'sessions/archive-continue':
      case 'sessions/reactivate': {
        const sessionRef = asRec(input.sessionRef ?? input);
        return okReady({
          state: 'archived',
          message: '操作已提交',
          session: { ref: sessionRef, revision: 1, lifecycle: 'active' },
          requeueRefusals: [],
        });
      }

      case 'secretaries/handoff':
        return okCommitted({ handedOff: true });

      case 'controls/read':
        return okReady({ state: 'settled' });

      case 'controls/submit': {
        const runRef = asRec(input.runRef);
        const kind = asStr(input.kind);
        const gid = asStr(runRef.goalId);
        const runId = asStr(runRef.runId);
        const epic = this.rolesEpic && gid ? this.rolesEpic.getEpic(gid) : null;
        if (epic && this.rolesEpic) {
          const matchedNode = epic.nodes.find(
            (n) => runId.includes(n.id) || (n.attempts ?? []).some((a) => a.runId === runId),
          );
          if (matchedNode) {
            if (kind === 'cancel' || kind === 'pause') {
              this.rolesEpic.updateNodeStatus(epic.id, matchedNode.id, 'blocked');
            } else if (kind === 'resume') {
              this.rolesEpic.updateNodeStatus(epic.id, matchedNode.id, 'active');
            }
            if (matchedNode.sessionId) {
              await this.rolesEpic
                .interveneSafepoint({ agentId: matchedNode.sessionId, instruction: `用户触发控制动作：${kind}` })
                .catch(() => undefined);
            }
            this.emitChange(scope.projectId, ['executions', 'sessions', 'tasks']);
          }
        }
        return okCommitted({ accepted: true });
      }

      case 'messages/read':
        return okReady({ createdAt: new Date().toISOString() });

      case 'messages/view':
      case 'messages/body': {
        const mid = asStr(asRec(input.messageRef ?? input).messageId);
        const text = this.messageBodies.get(mid);
        if (text === undefined) return reject(404, 'not_found', '暂无该消息正文');
        return okReady({ text });
      }

      case 'messages/send': {
        const recipient = asRec(input.recipient);
        const sessionId = asStr(recipient.sessionId);
        const text = asStr(input.text).trim();
        const msgId = `msg-${Date.now()}`;
        this.messageBodies.set(msgId, text);
        if (this.rolesEpic && sessionId && text) {
          await this.rolesEpic.interveneSafepoint({ agentId: sessionId, instruction: text }).catch(() => undefined);
        }
        this.emitChange(scope.projectId, ['messages', 'sessions']);
        return {
          httpStatus: 200,
          body: { status: 'committed', sendStatus: 'sent', value: { messageId: msgId } },
        };
      }

      case 'workflow/driver-read':
        return reject(404, 'not_found', '当前目标未挂接自动驱动器');

      case 'workflow/driver-start':
        return okReady({ started: true });

      case 'workflow/waits':
        return okReady({ waits: [] });

      case 'host/reconcile-report':
        return okReady({
          sessions: [],
          runs: [],
          queries: [],
          checks: [],
          controls: [],
          reviews: [],
          fanOut: [],
          redriveGoals: [],
          interruptedGoals: [],
          problems: [],
          lease: 'owned',
          leaseRow: '当前工作台实例持有宿主租约',
          resumeOnStartup: this.settingsState.automation.resumeOnStartup,
        });

      // -------------------------------------------------------------------
      // Executions / Verification / Activity / Files / Commands
      // -------------------------------------------------------------------
      case 'executions/list': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic } = this.getEpicAndGates(ws, gid);
        const items: Array<Record<string, unknown>> = [];
        for (const n of epic?.nodes ?? []) {
          const attempts = n.attempts ?? [];
          if (attempts.length === 0 && n.status !== 'active' && n.status !== 'done') continue;
          const startedAt = attempts[0]?.startedAt ?? epic!.createdAt;
          items.push({
            run: {
              ref: {
                aggregateType: 'Run',
                projectId: scope.projectId,
                goalId: epic!.id,
                runId: attempts.at(-1)?.runId || `run-${epic!.id}-${n.id}-${Math.max(1, attempts.length)}`,
              },
              task: { projectId: scope.projectId, goalId: epic!.id, taskId: n.id },
              startedAt,
            },
          });
        }
        return okReady({ items, nextCursor: null });
      }

      case 'executions/read': {
        const runRef = asRec(input);
        const gid = asStr(runRef.goalId);
        const runId = asStr(runRef.runId);
        const { epic } = this.getEpicAndGates(ws, gid);
        const node =
          epic?.nodes.find((n) => runId.includes(n.id) || (n.attempts ?? []).some((a) => a.runId === runId)) ?? null;
        const attempts = node?.attempts ?? [];
        return okReady({
          run: {
            ref: runRef,
            task: { projectId: scope.projectId, goalId: gid, taskId: node?.id ?? 'task-1' },
            roleBinding: {
              schemaVersion: 1,
              bindingId: 'bind-worker',
              templateId: 'worker',
              templateRevision: '1',
              bindingVersion: 1,
              policyRevision: '1',
            },
            startedAt: attempts[0]?.startedAt ?? epic?.createdAt ?? new Date().toISOString(),
            endedAt: attempts.at(-1)?.finishedAt ?? null,
            outcome: node?.status === 'done' ? 'completed' : node?.status === 'failed' ? 'failed' : null,
          },
        });
      }

      case 'executions/steps': {
        const ref = asRec(input.ref);
        const runId =
          asStr(input.runId)
          || asStr(ref.runId)
          || asStr(asRec(ref.runRef).runId)
          || asStr(asRec(ref.queryRunRef).queryRunId);
        const after = typeof input.after === 'number' ? input.after : null;
        const limit = Math.min(Math.max(1, Number(input.limit ?? RUN_STEPS_PAGE_LIMIT) || RUN_STEPS_PAGE_LIMIT), RUN_STEPS_PAGE_LIMIT);
        const recorded = runId ? this.getRunStepsEntry(runId, ws.root) : null;
        const matchedAttempt = runId ? this.findAttemptByRunId(ws, runId) : null;
        if (!recorded && !matchedAttempt) {
          return okReady({ kind: 'not_entered', steps: [], next: null, runningFrom: null });
        }
        const allSteps = recorded?.steps ?? [];
        const filtered = after === null ? allSteps : allSteps.filter((s) => s.position > after);
        const page = filtered.slice(0, limit);
        const lastReturned = page.at(-1)?.position ?? null;
        const next = filtered.length > limit && lastReturned !== null ? lastReturned : null;
        const nowIso = new Date().toISOString();
        const summary: RunStepsSummaryV1 = recorded?.summary ?? {
          startedAt: matchedAttempt?.run.startedAt ?? nowIso,
          lastAt: matchedAttempt?.run.finishedAt ?? matchedAttempt?.run.startedAt ?? nowIso,
          live: matchedAttempt?.run.status === 'running',
          reads: 0,
          changedFiles: { definite: 0, possible: 0, possiblyIncomplete: false },
          commands: 0,
        };
        return okReady({
          kind: 'steps',
          summary,
          steps: page,
          next,
          runningFrom: summary.live ? lastReturned : null,
          omitted: 0,
          capacityExceeded: false,
        });
      }

      case 'executions/history': {
        const items: Array<Record<string, unknown>> = [];
        for (const epic of this.listEpicsForWorkspace(ws)) {
          for (const node of epic.nodes) {
            for (const run of node.attempts ?? []) {
              items.push({
                runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: epic.id, runId: run.runId },
                taskId: node.id,
                sessionId: run.sessionId,
                attempt: run.attempt,
                status: run.status,
                startedAt: run.startedAt,
                finishedAt: run.finishedAt,
              });
            }
          }
        }
        return okReady({ items, nextCursor: null });
      }

      case 'executions/brief': {
        const ref = asRec(input.runRef ?? input.ref);
        const runId = asStr(input.runId) || asStr(ref.runId);
        const found = runId ? this.findAttemptByRunId(ws, runId) : null;
        if (!found) {
          return reject(404, 'not_found', '暂无交接简报');
        }
        const recorded = this.getRunStepsEntry(found.run.runId, ws.root);
        const ticketId = found.node.ticketId ?? `${found.epic.id.slice(0, 12)}-${found.node.id}`;
        const chain = this.qualityGate?.listVerificationChain({
          ticketId,
          repoKey: found.epic.repoKey,
          epicId: found.epic.id,
          nodeId: found.node.id,
          workspaceRoot: ws.root,
        })?.rounds ?? [];
        const latestRound = chain.at(-1) ?? null;
        const unknownReview = found.run.gateRunId
          ? this.qualityGate?.getUnknownCallReview(found.run.gateRunId, ws.root) ?? null
          : null;
        const brief = {
          version: 1,
          goalId: found.epic.id,
          goalTitle: found.epic.title,
          taskId: found.node.id,
          taskTitle: found.node.title,
          runId: found.run.runId,
          attempt: found.run.attempt,
          sessionId: found.run.sessionId,
          status: found.run.status,
          summary: found.run.summary ?? found.node.statusReason ?? `${found.node.title} (${found.run.status})`,
          startTreeOid: found.run.startTreeOid ?? null,
          endTreeOid: found.run.endTreeOid ?? null,
          archSnapshotId: found.run.archSnapshotId ?? null,
          stepsCount: recorded?.steps.length ?? 0,
          latestVerification: latestRound,
          unknownCallReview: unknownReview,
          startedAt: found.run.startedAt,
          finishedAt: found.run.finishedAt,
        };
        return okReady({
          brief,
          digest: sha256Hex(JSON.stringify(brief)),
        });
      }

      case 'executions/running-commands': {
        const running = [...this.commands.values()]
          .filter((c) => c.state === 'running' || c.state === 'stopping')
          .map((c) => ({
            commandId: c.commandId,
            commandPreview: c.command,
            workspaceId: ws.workspaceId,
            startedAt: c.startedAt,
            stopping: c.state === 'stopping',
            run: {
              kind: 'run',
              runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: 'default', runId: c.commandId },
              taskId: 'default',
            },
            sessionRef: { projectId: scope.projectId, sessionId: presetSessionId('executor') },
          }));
        return okReady({ items: running });
      }

      case 'unknown-call-reviews/read': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const review = runId && this.qualityGate ? this.qualityGate.getUnknownCallReview(runId, ws.root) : null;
        if (!review) return reject(404, 'not_found', '找不到对应的未知副作用复核单');
        return okReady({ review });
      }

      case 'unknown-call-reviews/list': {
        const statusFilter = asStr(input.status) as 'open' | 'held' | 'resolved' | '';
        const reviews = this.qualityGate
          ? this.qualityGate.listUnknownCallReviews({
              workspaceRoot: ws.root,
              ...(asStr(input.ticketId) ? { ticketId: asStr(input.ticketId) } : {}),
              ...(asStr(input.epicId) ? { epicId: asStr(input.epicId) } : {}),
              ...(statusFilter ? { status: statusFilter } : {}),
            })
          : [];
        return okReady({ reviews });
      }

      case 'executions/resolve-unknown': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId) || asStr(asRec(input.runRef).runId);
        const decisionRaw = asStr(input.decision || asRec(input.disposition).choice);
        const decision = decisionRaw === 'rework' ? 'rework' : 'approve';
        const reason = asStr(input.reason || input.attestation || input.note);
        const resolved =
          runId && this.qualityGate
            ? this.qualityGate.resolveUnknownCallReview(runId, {
                decision,
                ...(reason ? { reason } : {}),
                resolvedBy: asStr(input.resolvedBy) || 'human',
                workspaceRoot: ws.root,
              })
            : null;
        this.emitChange(scope.projectId, ['other', 'executions', 'goals']);
        return okCommitted({ resolved: Boolean(resolved), ...(resolved ? { review: resolved } : {}) });
      }

      case 'unknown-call-reviews/hold': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const held =
          runId && this.qualityGate
            ? this.qualityGate.holdUnknownCallReview(runId, {
                reason: asStr(input.reason),
                workspaceRoot: ws.root,
              })
            : null;
        this.emitChange(scope.projectId, ['other', 'executions']);
        return okCommitted({ held: Boolean(held), ...(held ? { review: held } : {}) });
      }

      case 'unknown-call-reviews/release-hold': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const released =
          runId && this.qualityGate
            ? this.qualityGate.releaseHoldUnknownCallReview(runId, {
                reason: asStr(input.reason),
                workspaceRoot: ws.root,
              })
            : null;
        this.emitChange(scope.projectId, ['other', 'executions']);
        return okCommitted({ released: Boolean(released), ...(released ? { review: released } : {}) });
      }

      case 'completion-policies/read':
        return okReady({
          policy: {
            content: {
              requirementKinds: ['command', 'invariant'],
              minimumRequiredRequirementsPerObligation: 1,
            },
          },
        });

      case 'verification/installed-checks':
        return okReady({
          checks: ws.checks.map((c) => ({
            checkId: c.checkId,
            command: c.command,
            cwd: '.',
            timeoutMs: 120_000,
          })),
        });

      case 'verification/round': {
        const roundRefInput = asRec(input.roundRef);
        const taskRefInput = asRec(input.taskRef);
        const gid = asStr(asRec(input.goalRef).goalId) || asStr(taskRefInput.goalId) || asStr(roundRefInput.goalId);
        const taskIdFilter = asStr(taskRefInput.taskId) || asStr(roundRefInput.taskId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        if (!epic) return reject(404, 'not_found', '找不到对应目标的验证轮次');

        const chainFromGate = this.qualityGate?.listVerificationChain({
          ticketId: epic.id,
          repoKey: epic.repoKey,
          epicId: epic.id,
          ...(taskIdFilter && taskIdFilter !== '__epic_gate__' ? { nodeId: taskIdFilter } : {}),
          workspaceRoot: ws.root,
        })?.rounds ?? [];

        const effectiveRounds =
          chainFromGate.length > 0
            ? chainFromGate
            : gates.map((g, idx) => ({
                runId: g.id,
                ticketId: g.ticketId,
                attempt: g.attempt,
                ordinal: idx + 1,
                predecessorRunId: idx > 0 ? gates[idx - 1]!.id : null,
                verdict: g.verdict,
                k3Effects: g.k3Effects,
                stopReason: g.evidence['stopReason'] === 'auto_rework_cap_reached' ? 'auto_rework_cap_reached' : null,
                escalated: g.verdict === 'escalated',
                createdAt: g.createdAt,
                outcomes: [],
                feedback: gateFeedbackText(g),
                review: null,
              }));

        const latestGate = gates.at(-1) ?? null;
        const latestRound = effectiveRounds.at(-1) ?? null;
        const reqState =
          latestRound === null
            ? epic.status === 'done'
              ? 'pass'
              : 'pending'
            : latestRound.verdict === 'pass'
              ? 'pass'
              : 'fail';
        const effectiveTaskId = taskIdFilter || '__epic_gate__';
        const headRoundRef = {
          aggregateType: 'VerificationRound' as const,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          goalId: epic.id,
          taskId: effectiveTaskId,
          runId: latestRound?.runId ?? `round-${epic.id}`,
        };

        return okReady({
          roundRef: headRoundRef,
          displayStatus: latestRound ? 'completed' : 'incomplete',
          outcome: reqState === 'pending' ? null : reqState,
          checks: latestRound
            ? [
                {
                  checkId: latestRound.runId,
                  phase: 'after',
                  outcome: latestRound.verdict === 'pass' ? 'pass' : 'fail',
                  incompleteCause: null,
                  command: 'Pre-PR QualityGate',
                  reason: latestRound.feedback ?? null,
                },
              ]
            : [],
          gaps: latestRound?.stopReason === 'auto_rework_cap_reached' ? [{ code: 'auto_rework_cap_reached' }] : [],
          chain: {
            ordinal: latestRound?.ordinal ?? 0,
            autoCount: effectiveRounds.length,
            reverify: null,
            rounds: effectiveRounds.map((r) => ({
              ordinal: r.ordinal,
              runId: r.runId,
              predecessorRunId: r.predecessorRunId,
              verdict: r.verdict,
              stopReason: r.stopReason,
              escalated: r.escalated,
              roundRef: {
                aggregateType: 'VerificationRound' as const,
                projectId: scope.projectId,
                workspaceId: scope.workspaceId,
                goalId: epic.id,
                taskId: effectiveTaskId,
                runId: r.runId,
              },
              status: 'finalized' as const,
              outcome: r.verdict === 'pass' ? 'pass' : 'fail',
              counts: {
                total: Math.max(1, r.outcomes.length),
                pass: r.verdict === 'pass' ? Math.max(1, r.outcomes.length) : r.outcomes.filter((o) => o.status === 'passed').length,
                fail: r.verdict === 'pass' ? 0 : Math.max(1, r.outcomes.filter((o) => o.status === 'failed').length),
              },
            })),
          },
          delivery: {
            obligations: [
              {
                obligationId: `obl-${epic.id}`,
                title: `${epic.title} · 构建与单元测试门禁`,
                requirementLevel: 'required',
                taskIds: epic.nodes.map((n) => n.id),
              },
            ],
            requirements: [
              {
                obligationId: `obl-${epic.id}`,
                obligationTitle: `${epic.title} · 质量检查`,
                requirementId: `req-${epic.id}-1`,
                requirementLevel: 'required',
                kind: 'command',
                description: latestGate ? gateFeedbackText(latestGate) : '待执行 Pre-PR 确定性质量门禁',
                state: reqState,
                checks: latestGate
                  ? [
                      {
                        roundOrdinal: latestRound?.ordinal ?? latestGate.attempt,
                        checkId: latestGate.id,
                        outcome: latestGate.verdict === 'pass' ? 'pass' : 'fail',
                        incompleteCause: null,
                        reportRef: null,
                        executor: 'system',
                        command: 'Pre-PR QualityGate',
                      },
                    ]
                  : [],
              },
            ],
            summary: {
              obligations: 1,
              requirements: 1,
              pass: reqState === 'pass' ? 1 : 0,
              fail: reqState === 'fail' ? 1 : 0,
              inconclusive: 0,
              pending: reqState === 'pending' ? 1 : 0,
              missing: 0,
              rounds: effectiveRounds.length,
            },
          },
        });
      }

      case 'verification/reverify': {
        const gid = asStr(asRec(input.goalRef ?? input.taskRef).goalId);
        if (this.qualityGate && gid) {
          await this.qualityGate
            .evaluatePrePrGate({
              ticketId: gid,
              workspaceRoot: ws.root,
              runFormalDiff: false,
              runDuplicateCheck: false,
            })
            .catch(() => undefined);
          this.emitChange(scope.projectId, ['tasks', 'goals']);
        }
        return okCommitted({ reverified: true });
      }

      case 'activity/track': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = this.getEpicAndGates(ws, gid);
        if (!epic) {
          return okReady({
            bars: [],
            hostRestarts: [],
            queriesIncluded: true,
            from: asStr(input.from),
            to: asStr(input.to),
            next: null,
            unplaced: { runs: 0, rounds: 0, gateRounds: 0 },
          });
        }
        const from = asStr(input.from) || epic.createdAt;
        const to = asStr(input.to) || new Date().toISOString();
        return okReady(
          projectActivityForEpic({
            scope,
            epic,
            gateRuns: gates,
            requests: this.requestThreads,
            from,
            to,
          }).track,
        );
      }

      case 'activity/calendar': {
        const scopeIn = asRec(input.scope);
        const gid = asStr(asRec(scopeIn.goalRef).goalId);
        const from = asStr(input.from) || new Date(Date.now() - 86_400_000).toISOString();
        const to = asStr(input.to) || new Date().toISOString();
        const gran = input.granularity === 'day' ? 'day' : 'hour';
        const { epic, gates } = gid ? this.getEpicAndGates(ws, gid) : { epic: null, gates: [] };
        if (!epic) {
          return okReady({ granularity: gran, cells: [], windows: [{ granularity: gran, from, to }] });
        }
        return okReady(
          projectActivityForEpic({
            scope,
            epic,
            gateRuns: gates,
            requests: this.requestThreads,
            from,
            to,
            granularity: gran,
          }).calendar,
        );
      }

      case 'activity/runs': {
        const refs = Array.isArray(input.runRefs) ? input.runRefs : [];
        return okReady({
          runs: refs.map((r) => ({
            runRef: r,
            status: 'counted',
            readings: { usage: { tokens: 1200, complete: true } },
          })),
        });
      }

      case 'activity/backfill':
        return okReady({ backfilled: true });

      case 'files/list': {
        const listed = await listWorkspaceFilesSafe(ws.root);
        return okReady(listed);
      }

      case 'files/read': {
        const rel = asStr(input.path);
        if (!rel) return reject(400, 'invalid', '缺少文件路径参数');
        try {
          const data = await readWorkspaceFileSafe(ws.root, rel);
          return okReady(data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('越界') || msg.includes('非法')) {
            return reject(403, 'forbidden', msg);
          }
          return reject(404, 'not_found', msg);
        }
      }

      case 'files/save': {
        if (!ws.writeAllowed) {
          return reject(403, 'forbidden', '当前工作区已关闭写权限');
        }
        const rel = asStr(input.path);
        const content = typeof input.content === 'string' ? input.content : null;
        if (!rel || content === null) {
          return reject(400, 'invalid', '缺少 path 或 content');
        }
        try {
          const expectedDigest = asStr(input.expectedDigest) || null;
          const saved = await saveWorkspaceFileSafe(ws.root, rel, content, expectedDigest);
          this.emitChange(scope.projectId, ['architecture', 'tasks']);
          return okReady(saved);
        } catch (err) {
          const code = (err as Error & { code?: string }).code;
          if (code === 'revision_conflict') {
            return reject(409, 'revision_conflict', (err as Error).message);
          }
          return reject(403, 'forbidden', err instanceof Error ? err.message : String(err));
        }
      }

      case 'files/uncommitted': {
        const requestedPaths = Array.isArray(input.paths)
          ? input.paths.filter((p): p is string => typeof p === 'string')
          : undefined;
        const result = await collectGitUncommitted(ws.root, requestedPaths);
        return okReady(result);
      }

      case 'files/external-symbols': {
        const relPath = asStr(input.path).trim();
        if (!relPath) {
          return okReady({
            status: 'not_found',
            path: '',
            language: 'unknown',
            totalExports: 0,
            importerCount: 0,
            unreferencedExportCount: 0,
            symbols: [],
          });
        }
        if (!this.codeAnalysis) {
          return okReady({
            status: 'unsupported',
            path: relPath,
            language: 'unknown',
            totalExports: 0,
            importerCount: 0,
            unreferencedExportCount: 0,
            symbols: [],
          });
        }
        const cached = await this.getOrCaptureFileGraph(ws);
        const result = await this.codeAnalysis.listFileExternalSymbols(ws.root, relPath, {
          ...(cached ? { fileGraph: cached.graph } : {}),
        });
        return okReady(result);
      }

      case 'traces/export': {
        const gid = asStr(asRec(input.goalRef).goalId) || asStr(input.epicId) || this.listEpicsForWorkspace(ws)[0]?.id || '';
        if (!gid) return reject(404, 'not_found', '找不到可供导出轨迹的 Epic 目标');
        const bundle = await exportEpicEvalBundle(
          {
            rolesEpic: this.rolesEpic,
            qualityGate: this.qualityGate,
            codeAnalysis: this.codeAnalysis,
            workbenchGraph: this.workbenchGraph,
            getRunSteps: (runId, root) => this.getRunStepsEntry(runId, root ?? ws.root)?.steps ?? [],
          },
          {
            epicId: gid,
            workspaceRoot: ws.root,
            projectId: scope.projectId,
            redactSecrets: input.redactSecrets !== false,
          },
        );
        const fmt = asStr(input.format).toLowerCase();
        if (fmt === 'jsonl') {
          return okReady({
            format: 'jsonl',
            content: formatEvalBundleJsonl(bundle),
            bundle,
          });
        }
        return okReady(bundle);
      }

      case 'commands/read': {
        const cmdId = asStr(input.commandId);
        const found = cmdId ? this.commands.get(cmdId) : [...this.commands.values()].at(-1);
        if (!found) {
          return okReady({
            state: 'settled',
            stdout: '',
            stderr: '',
            outputTruncated: false,
            exitCode: null,
            signal: null,
            timedOut: false,
            cancelled: false,
            error: null,
            executionMs: null,
          });
        }
        return okReady({
          state: found.state,
          stdout: found.stdout,
          stderr: found.stderr,
          outputTruncated: false,
          exitCode: found.exitCode,
          signal: null,
          timedOut: false,
          cancelled: false,
          error: null,
          executionMs: found.executionMs,
        });
      }

      case 'commands/start': {
        if (!ws.commandsAllowed) {
          return reject(403, 'forbidden', '工作区已禁用命令执行');
        }
        const checkId = asStr(input.checkId);
        const spec = ws.checks.find((c) => c.checkId === checkId);
        if (!spec) {
          return reject(404, 'not_found', `未安装检查项 ${checkId}`);
        }
        const commandId = `cmd-${randomUUID().slice(0, 8)}`;
        const startedAt = new Date().toISOString();
        const startMs = Date.now();
        const entry: UiCommandRun = {
          commandId,
          checkId,
          command: spec.command,
          cwd: '.',
          state: 'running',
          stdout: '',
          stderr: '',
          exitCode: null,
          startedAt,
          executionMs: null,
        };
        this.commands.set(commandId, entry);
        this.emitChange(scope.projectId, ['command']);

        execFile(
          '/bin/sh',
          ['-c', spec.command],
          { cwd: ws.root, timeout: 60_000, maxBuffer: 1024 * 1024 },
          (err, stdout, stderr) => {
            entry.state = 'settled';
            entry.stdout = typeof stdout === 'string' ? stdout : String(stdout ?? '');
            entry.stderr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
            entry.exitCode = err && typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code)
              : err
                ? 1
                : 0;
            entry.executionMs = Date.now() - startMs;
            this.emitChange(scope.projectId, ['command']);
          },
        );
        return okReady({ commandId, handle: { commandId } });
      }

      case 'commands/stop': {
        const cmdId = asStr(input.commandId);
        const entry = this.commands.get(cmdId);
        if (entry && entry.state === 'running') {
          entry.state = 'settled';
        }
        return okReady({ stopped: true });
      }

      case 'materials/open':
        return okReady({ body: '' });

      case 'network/read':
        return okReady({ entries: [] });

      default:
        return reject(404, 'not_found', `未实现的核心路由 ${route}`);
    }
  }

  /** 记录一次执行步骤（写入 RunStepStore 内存与可选 `.workbench/local/run-steps/` JSONL）。 */
  recordRunStep(input: {
    runId?: string;
    sessionId?: string;
    step: DistributiveOmit<RunStepV1, 'position'> & { position?: number };
    workspaceRoot?: string;
    projectId?: string;
    live?: boolean;
  }): RunStepV1 | null {
    const resolvedRunId =
      input.runId
      || (input.sessionId ? this.runIdBySession.get(input.sessionId) : undefined)
      || (input.sessionId && this.rolesEpic
        ? this.rolesEpic.findNodeBySession(input.sessionId)?.node.attempts?.at(-1)?.runId
        : undefined)
      || (input.sessionId ? `session:${input.sessionId}` : undefined);
    if (!resolvedRunId) return null;
    if (input.runId && input.sessionId) {
      this.runIdBySession.set(input.sessionId, input.runId);
    }

    const wsRoot = input.workspaceRoot;
    const nowIso = new Date().toISOString();
    const existing = this.getRunStepsEntry(resolvedRunId, wsRoot);
    const activeBucket: { steps: RunStepV1[]; summary: RunStepsSummaryV1 } = existing ?? {
      steps: [],
      summary: {
        startedAt: nowIso,
        lastAt: nowIso,
        live: input.live ?? true,
        reads: 0,
        changedFiles: { definite: 0, possible: 0, possiblyIncomplete: false },
        commands: 0,
      },
    };
    if (!existing) {
      this.runSteps.set(resolvedRunId, activeBucket);
    }

    const position = input.step.position ?? activeBucket.steps.length + 1;
    const step = { ...input.step, position } as RunStepV1;
    activeBucket.steps.push(step);
    activeBucket.summary.lastAt = 'startedAt' in step ? step.startedAt : step.at;
    if (input.live !== undefined) activeBucket.summary.live = input.live;
    if (step.kind === 'read' && step.status === 'done') activeBucket.summary.reads += 1;
    if (step.kind === 'edit' && step.status === 'done') {
      activeBucket.summary.changedFiles.definite += 1;
    }
    if (step.kind === 'command') activeBucket.summary.commands += 1;

    if (this.persistUiState && wsRoot) {
      try {
        const safe = resolvedRunId.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const dir = path.join(path.resolve(wsRoot), '.workbench', 'local', 'run-steps');
        mkdirSync(dir, { recursive: true });
        appendFileSync(path.join(dir, `${safe}.jsonl`), JSON.stringify(step) + '\n', 'utf8');
      } catch {
        // 忽略只读环境持久化失败。
      }
    }

    this.emitChange(input.projectId ?? 'default', ['executions']);
    return step;
  }

  private getRunStepsEntry(
    runId: string,
    workspaceRoot?: string,
  ): { steps: RunStepV1[]; summary: RunStepsSummaryV1 } | null {
    const cached = this.runSteps.get(runId);
    if (cached) return cached;
    if (!workspaceRoot) return null;
    try {
      const safe = runId.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const file = path.join(path.resolve(workspaceRoot), '.workbench', 'local', 'run-steps', `${safe}.jsonl`);
      if (!existsSync(file)) return null;
      const raw = readFileSync(file, 'utf8');
      const steps: RunStepV1[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        steps.push(JSON.parse(line) as RunStepV1);
      }
      if (steps.length === 0) return null;
      const firstTs = 'startedAt' in steps[0]! ? steps[0]!.startedAt : steps[0]!.at;
      const lastStep = steps[steps.length - 1]!;
      const lastTs = 'startedAt' in lastStep ? lastStep.startedAt : lastStep.at;
      const summary: RunStepsSummaryV1 = {
        startedAt: firstTs,
        lastAt: lastTs,
        live: false,
        reads: steps.filter((s) => s.kind === 'read' && s.status === 'done').length,
        changedFiles: {
          definite: steps.filter((s) => s.kind === 'edit' && s.status === 'done').length,
          possible: 0,
          possiblyIncomplete: false,
        },
        commands: steps.filter((s) => s.kind === 'command').length,
      };
      const hydrated = { steps, summary };
      this.runSteps.set(runId, hydrated);
      return hydrated;
    } catch {
      return null;
    }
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
}
