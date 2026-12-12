/**
 * `@dsh-workbench/workbench-server` 路由子模块共享上下文接口。
 */
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, QualityGateService } from '@dsh-workbench/quality-gate';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import type { KnowledgeDriftReport, LoadedArchitectureCatalog, NoteFileV1, WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import type { NoticeCategoryV1, NoticePositionV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import type { BootstrapResponse, ChangeKind, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { ArchivedSessionsSource } from './archived-sessions.js';
import type { NoteReviewSourceRead } from './project-decisions.js';
import type { RunStepStore } from './run-step-store.js';
import type {
  buildDefaultRoleLimits,
  CachedFileGraph,
  UiCommandRun,
  UiControlRecord,
  UiQueryJobRecord,
  UiRequestThread,
  UiRuleRecord,
  UiWorkflowDriverRecord,
  WorkspaceRegistration,
} from './shared.js';

export interface SettingsState {
  structuralApproval: { proposals: 'auto' | 'ask'; repairs: 'auto' | 'ask' };
  commandReviewLine: number | null;
  automation: { autoReworkLimit: number; resumeOnStartup: 'auto' | 'ask' | 'off' };
  workRunTokenBudget: number | null;
  resourceCaps: { memoryMaxMiB: number | null; tasksMax: number | null };
}

export interface SessionState {
  lifecycle: 'active' | 'archived';
  revision: number;
  updatedAt: string;
  handedOffTo?: string;
  handoffs: Array<{ to: string; at: string }>;
}

export interface AdapterRouteContext {
  readonly exploration?: { current?: { cancelled: boolean } };
  readonly sessionStates: Map<string, SessionState>;
  listWorkspaces(): readonly WorkspaceRegistration[];
  readonly fileGraphCache: Map<string, CachedFileGraph>;
  readonly requestThreads: UiRequestThread[];
  readonly answeredCards: Map<string, { optionId: string; text: string; respondedAt: string }>;
  readonly seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
  readonly goalOrderOverride: Map<string, number>;
  readonly goalAutonomy: Map<string, 'every_step' | 'after_plan_confirmation'>;
  readonly pinnedSessions: Set<string>;
  readonly commands: Map<string, UiCommandRun>;
  readonly queryJobs: Map<string, UiQueryJobRecord>;
  readonly workflowDrivers: Map<string, UiWorkflowDriverRecord>;
  readonly controlRecords: Map<string, UiControlRecord>;
  readonly messageBodies: Map<string, string>;
  /** `nodes/commit` 成功结算后记录的真实提交/认可回执，按 (projectId, workspaceId, goalId, taskId) 隔离。 */
  readonly nodeCommitReceipts: Map<string, import('./shared.js').NodeCommitReceipt>;
  /** 同一 `(epicId, nodeId)` 的提交串行化锁，防止并发覆盖。 */
  readonly nodeCommitLocks: Map<string, Promise<void>>;
  readonly roleLimits: { revision: number } & ReturnType<typeof buildDefaultRoleLimits>;
  readonly rules: UiRuleRecord[];
  readonly settingsState: SettingsState;
  readonly codeAnalysis?: CodeAnalysisService;
  readonly workbenchGraph?: WorkbenchGraphService;
  readonly rolesEpic?: RolesEpicService;
  readonly qualityGate?: QualityGateService;
  readonly archivedSessionsSource?: ArchivedSessionsSource;
  readonly runStepStore: RunStepStore;
  findWorkspace(scope: CoreScope): WorkspaceRegistration | null;
  emitChange(projectId: string, kinds: readonly ChangeKind[]): void;
  listEpicsForWorkspace(ws: WorkspaceRegistration): EpicRecord[];
  getEpicAndGates(ws: WorkspaceRegistration, goalId: string): { epic: EpicRecord | null; gates: GateRunRecord[] };
  collectGatesForEpic(epic: EpicRecord): GateRunRecord[];
  getOrCaptureFileGraph(ws: WorkspaceRegistration): Promise<CachedFileGraph | null>;
  loadCatalogSafe(ws: WorkspaceRegistration): Promise<LoadedArchitectureCatalog | null>;
  lintSafe(ws: WorkspaceRegistration): Promise<KnowledgeDriftReport | null>;
  saveLocalState(ws: WorkspaceRegistration): Promise<void>;
  readDecodedNoteSafe(root: string, relPath?: string): Promise<NoteFileV1 | null>;
  /** D01：读取复核卡所需的笔记文件、单一一致性快照数据及安全校验后的文件存储时间。 */
  readNoteReviewSourceSafe(root: string, relPath?: string, noteIdHint?: string): Promise<NoteReviewSourceRead | null>;
  /** 签发 `note_review` 卡的不可伪造 HMAC 快照令牌。 */
  signNoteReviewSnapshot?(input: {
    projectId: string;
    noteId: string;
    writeRev: number;
    blobSha: string;
    observedBasisHashes: Readonly<Record<string, string>>;
  }): string;
  /** 使用常时间比对校验前端回传的 `note_review` 快照令牌。 */
  verifyNoteReviewToken?(input: {
    projectId: string;
    noteId: string;
    writeRev: number;
    blobSha: string;
    observedBasisHashes: Readonly<Record<string, string>>;
    token: string;
  }): boolean;
  findAttemptByRunId(
    ws: WorkspaceRegistration,
    runId: string,
  ): { epic: EpicRecord; node: EpicRecord['nodes'][number]; run: NonNullable<EpicRecord['nodes'][number]['attempts']>[number] } | null;
  handleBootstrap(includeChangesHead?: boolean): BootstrapResponse;
  buildSettingsSnapshot(): Record<string, unknown>;
}
