/**
 * `@dsh-workbench/workbench-ui` 人工待决策卡队列与知识告警投影函数。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, UnknownCallReviewRecord } from '@dsh-workbench/quality-gate';
import type {
  EpicDagNode,
  EpicNodeDisposition,
  EpicNodeRun,
  EpicNodeStatus,
  EpicRecord,
  EpicStatus,
  RolesEpicService,
} from '@dsh-workbench/roles-epic';
import type {
  KnowledgeDriftReport,
  LoadedArchitectureCatalog,
  ModuleFileV1,
  NoteFileV1,
  SemanticFlowRecord,
  SemanticLinkRecord,
} from '@dsh-workbench/workbench-graph';
import type {
  AdoptedArchitecture,
  ModuleDefinition,
} from '../contracts/architecture-catalog.js';
import type {
  CodeGraphEdge,
  CodeGraphNode,
  ObservedCaptureRef,
} from '../contracts/architecture-inspection.js';
import type { ArchitectureObservationStateV1 } from '../contracts/architecture-observation.js';
import type {
  ArchitectureFileHitV1,
  ArchitectureFindResultV1,
  ArchitectureGroupV1,
  ArchitectureModuleHitV1,
  ArchitectureWorkScopeV1,
} from '../contracts/architecture-search.js';
import type { VersionPin } from '../contracts/core/identity.js';
import type {
  DecisionOptionV1,
  DecisionSourceV1,
  DecisionSubjectV1,
  NoticeCategoryV1,
  NoticePositionV1,
} from '../contracts/goal-decisions.js';
import type { CoreScope } from '../contracts/host-http.js';
import type { KnowledgeCommitStatus } from '../contracts/knowledge.js';
import { candidateSlugOf, type EpicSkillCandidateEntry } from '@dsh-workbench/quality-gate';
import {
  isSemanticRelation,
  type LinkEndRequestV1,
  type LinkEvidenceStoredV1,
  type LinkVerificationV1,
  type NoteAnchorV1,
  type SemanticRelationV1,
} from '../contracts/note.js';
import type {
  AcceptanceObligation,
  Disposition,
  Phase,
  PlanRevisionSnapshot,
  PlanStage,
  PlanTaskAssignment,
  RuntimeTask,
  TaskDispositionChangeV1,
} from '../contracts/plan.js';
import type { PlatformDutyV1 } from '../contracts/platform-duty.js';
import type { QueryJobRef, QueryRoundKind } from '../contracts/query-job.js';
import type { RoleLineDutyV1 } from '../contracts/role-line-duties.js';
import { ROLE_LINE_DEFAULT_LIMITS, ROLE_LINE_DUTIES } from '../contracts/role-line-duties.js';
import type { SemanticEndV1, SemanticFlowStepV1, SemanticFlowV1, SemanticLinkV1 } from '../contracts/semantic-layer.js';
import type { TaskGraph, TaskRow } from '../contracts/task-graph.js';
import type {
  LineControlV1,
  LineNameV1,
  LineOwnStateV1,
  LineRowV1,
  LineStatusV1,
  WorkLineDetailV1,
  WorkLineListV1,
} from '../contracts/work-line.js';
import type { UncommittedFileV1 } from '../contracts/workspace-files.js';

import {
  buildDefaultRoleLimits,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  gateFeedbackText,
  makeGoalRef,
  mapEpicToDisplayPhase,
  mapNodeStatusToPhase,
  MAX_LIST_FILES,
  MAX_READ_FILE_BYTES,
  nodeSummaryText,
  presetSessionId,
  sha256Hex,
  SKIP_WALK_DIRS,
  type CachedFileGraph,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
} from './shared.js';

/**
 * 路由层按 noteId 读取到的笔记文件与经过安全路径校验的存储时间。
 * `fileMtimeAt` / `fileCreatedAt` 来自 `lstat`，用于旧笔记缺少 `updatedAt` 时的稳定回退，
 * 避免复核卡的 `openedAt` 退化成每次轮询都会变化的请求时刻。
 */
export interface NoteReviewSourceRead {
  note: NoteFileV1;
  /** SQLite 索引记录的当前乐观锁版本号，供前端复核卡携带 CAS 校验。 */
  writeRev?: number;
  /** 与 `writeRev` 同快照读取到的笔记文件 blob SHA。 */
  blobSha?: string;
  /** 笔记声明的依据文件路径列表，用于校验 `observedBasisHashes` 完整性。 */
  basisFiles?: readonly string[];
  /** 与 `writeRev` 同快照观测到的 `basisFiles` 实时 SHA 映射。 */
  observedBasisHashes?: Readonly<Record<string, string>>;
  /** 文件系统不提供有效 mtime 时省略。 */
  fileMtimeAt?: string;
  fileCreatedAt: string | null;
}

/**
 * 知识库笔记复核卡需要的稳定展示元数据：由路由层按 noteId 读取笔记文件后透传。
 * 所有时间字段都是真实存储事实，缺失时才由调用方回退到当前时间；不保留永远填不上的字段。
 */
export interface NoteReviewMeta {
  noteId: string;
  path: string;
  kind: string;
  topic: string;
  conclusion: string;
  writeRev?: number;
  blobSha?: string;
  basisFiles?: readonly string[];
  observedBasisHashes?: Readonly<Record<string, string>>;
  /** `NoteFileV1.updatedAt`：笔记头部记录的最近写入/核验时间。 */
  updatedAt?: string;
  /** 安全路径校验后笔记文件的 `lstat().mtime`（ISO）；旧笔记缺 `updatedAt` 时的第一回退。 */
  fileMtimeAt?: string;
  /** 安全路径校验后笔记文件的 `lstat().birthtime`（ISO）；文件系统不提供时为 `null`。 */
  fileCreatedAt?: string | null;
}

/** 复核卡标题里的笔记摘要：取 conclusion 首行并截断，缺摘要时退回 topic / 文件名。 */
export function noteReviewSummaryOf(meta: NoteReviewMeta | null, notePath: string): string {
  const firstLine = (text: string): string => (text.split('\n')[0] ?? '').trim();
  const shorten = (text: string): string => (text.length > 24 ? text.slice(0, 24) + '…' : text);
  const conclusion = shorten(firstLine(meta?.conclusion ?? ''));
  if (conclusion !== '') return conclusion;
  const topic = shorten(firstLine(meta?.topic ?? ''));
  if (topic !== '') return topic;
  return notePath.split('/').at(-1) ?? notePath;
}

/**
 * 复核卡的稳定开启时间：优先笔记头的 `updatedAt`，其次安全校验后的文件 mtime / birthtime，
 * 全部缺失才回退当前时间。时间戳必须是笔记自身的存储事实，不能用“这次读队列”的墙上时间（否则每次轮询都跳变）。
 */
export function noteReviewOpenedAtOf(meta: NoteReviewMeta | null, fallbackIso: string): string {
  const pick = [meta?.updatedAt, meta?.fileMtimeAt, meta?.fileCreatedAt]
    .find((value) => typeof value === 'string' && value.trim() !== '');
  return pick ?? fallbackIso;
}

/**
 * 按漂移报告里的 noteId 读取笔记文件元数据（updatedAt / conclusion / topic / 文件存储时间），供复核卡透传。
 * 只读 `.workbench/notes/**` 内已由报告给出的路径；路径与符号链接边界由路由层安全读取实现校验；
 * 读失败按“无元数据”处理，不阻断队列。
 */
export async function loadNoteReviewMeta(
  lintReport: KnowledgeDriftReport | null,
  readSource: (relPath: string, noteId?: string) => Promise<NoteReviewSourceRead | null>,
): Promise<Map<string, NoteReviewMeta>> {
  const meta = new Map<string, NoteReviewMeta>();
  const seen = new Set<string>();
  for (const issue of lintReport?.p1Drift.changedBasisNotes ?? []) {
    if (seen.has(issue.noteId)) continue;
    seen.add(issue.noteId);
    const source = await readSource(issue.path, issue.noteId);
    const file = source?.note ?? null;
    meta.set(issue.noteId, {
      noteId: issue.noteId,
      path: issue.path,
      kind: file?.kind ?? issue.kind,
      topic: file?.topic ?? '',
      conclusion: file?.conclusion ?? '',
      ...(source?.writeRev === undefined ? {} : { writeRev: source.writeRev }),
      ...(source?.blobSha === undefined ? {} : { blobSha: source.blobSha }),
      ...(source?.basisFiles === undefined && file?.basisFiles === undefined
        ? {}
        : { basisFiles: source?.basisFiles ?? file?.basisFiles }),
      ...(source?.observedBasisHashes === undefined ? {} : { observedBasisHashes: source.observedBasisHashes }),
      ...(file?.updatedAt === undefined ? {} : { updatedAt: file.updatedAt }),
      ...(source?.fileMtimeAt === undefined ? {} : { fileMtimeAt: source.fileMtimeAt }),
      ...(source?.fileCreatedAt === undefined ? {} : { fileCreatedAt: source.fileCreatedAt }),
    });
  }
  return meta;
}

/**
 * 构建真实待决策卡队列与知识通知列表（涵盖草案确认、声明重叠、Gate 失败与知识漂移笔记）。
 */
export function projectDecisionQueue(params: {
  scope: CoreScope;
  epics: readonly EpicRecord[];
  gateRunsByEpic: ReadonlyMap<string, readonly GateRunRecord[]>;
  lintReport: KnowledgeDriftReport | null;
  /** 知识库笔记复核卡的稳定元数据（按 noteId）；缺省时回退当前时间。 */
  noteMeta?: ReadonlyMap<string, NoteReviewMeta>;
  /** 服务端对 `note_review` 快照绑定的 HMAC 签名回调。 */
  signNoteReviewSnapshot?: (input: {
    projectId: string;
    noteId: string;
    writeRev: number;
    blobSha: string;
    observedBasisHashes: Readonly<Record<string, string>>;
  }) => string;
  rolesEpic?: RolesEpicService;
  unknownReviews?: readonly UnknownCallReviewRecord[];
  evalSkillCandidates?: readonly EpicSkillCandidateEntry[];
  answeredCards: ReadonlyMap<string, { optionId: string; text: string; respondedAt: string }>;
  seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
}): {
  waitingAnswer: Array<Record<string, unknown>>;
  answeredPendingApplication: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  counts: {
    waitingAnswer: number;
    answeredPendingApplication: number;
    notices: Partial<Record<NoticeCategoryV1, number>>;
  };
  countsComplete: boolean;
  nextCursor: string | null;
  sourceCursor: unknown;
  seenThrough: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
  displayToken: string | null;
  capabilities: Array<{ source: string; availability: 'available' }>;
} {
  const { scope, epics, gateRunsByEpic, lintReport, noteMeta, signNoteReviewSnapshot, rolesEpic, unknownReviews = [], evalSkillCandidates = [], answeredCards, seenThrough } = params;
  const waitingAnswer: Array<Record<string, unknown>> = [];
  const history: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  const nowIso = new Date().toISOString();

  const buildCard = (card: {
    cardKey: string;
    source: DecisionSourceV1;
    subject: DecisionSubjectV1;
    openedAt: string;
    options: DecisionOptionV1[];
    objects: Array<Record<string, unknown>>;
    taskRef?: { projectId: string; goalId: string; taskId: string } | null;
    runRef?: { aggregateType: 'Run'; projectId: string; goalId: string; runId: string } | null;
    requestRef?: QueryJobRef | null;
    actions?: string[];
  }) => {
    const answered = answeredCards.get(card.cardKey);
    const base = {
      cardKey: card.cardKey,
      source: card.source,
      state: answered ? 'applied' : 'waiting_answer',
      subject: card.subject,
      senderSessionRef: { projectId: scope.projectId, sessionId: presetSessionId('adviser') },
      requestRef: card.requestRef ?? null,
      objects: card.objects,
      options: card.options,
      answer: answered
        ? {
            decision: {
              selection:
                answered.optionId === 'other'
                  ? { kind: 'other' }
                  : { kind: 'option', optionId: answered.optionId },
            },
            respondedAt: answered.respondedAt,
            bodyRef: null,
          }
        : null,
      answerMessageRef: null,
      application: answered ? { appliedAt: answered.respondedAt } : null,
      openedAt: card.openedAt,
      taskRef: card.taskRef ?? null,
      runRef: card.runRef ?? null,
      readOnly: false,
      actions: card.actions ?? [],
    };
    if (answered) history.push(base);
    else waitingAnswer.push(base);
  };

  for (const epic of epics) {
    const goalRef = makeGoalRef(scope.projectId, epic.id);
    const subject: DecisionSubjectV1 = { kind: 'goal', goalRef };
    const goalPin: VersionPin = { ref: goalRef, revision: Math.max(1, epic.revision ?? 1) };

    // 1. 草案 Epic 等待人确认并派工
    if (epic.status === 'draft' || epic.status === 'awaiting_confirm') {
      const proposalRef = {
        aggregateType: 'PlanProposal' as const,
        projectId: scope.projectId,
        workspaceId: scope.workspaceId,
        proposalId: `proposal-${epic.id}`,
      };
      buildCard({
        cardKey: `epic-draft:${epic.id}`,
        source: {
          kind: 'candidate',
          key: `candidate:${epic.id}`,
          subject,
          pins: [goalPin, { ref: proposalRef, revision: Math.max(1, epic.revision ?? 1) }],
        },
        subject,
        openedAt: epic.updatedAt,
        requestRef: {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId: `q-${epic.id}-plan`,
        },
        objects: [
          {
            kind: 'aggregate',
            pin: { ref: proposalRef, revision: Math.max(1, epic.revision ?? 1) },
            label: `计划草案 · ${epic.title}（${epic.nodes.length} 个任务）`,
          },
        ],
        options: [
          { id: 'confirm_epic', label: '确认草案并准备派工', effect: 'apply' },
          { id: 'cancel_epic', label: '退回/取消草案', effect: 'reject' },
        ],
      });
    }

    // 2. 同批节点声明路径重叠预警
    const overlaps = rolesEpic ? rolesEpic.detectClaimOverlaps(epic.nodes) : [];
    if (overlaps.length > 0 && epic.status !== 'cancelled' && epic.status !== 'done') {
      const overlapTargets = [...new Set(overlaps.map((o) => o.target))];
      buildCard({
        cardKey: `epic-overlap:${epic.id}`,
        source: {
          kind: 'goal_conflict',
          key: `goal-conflict:${epic.id}`,
          subject,
          pins: [goalPin],
        },
        subject,
        openedAt: epic.updatedAt,
        objects: overlapTargets.slice(0, 6).map((t) => ({
          kind: 'file',
          workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
          path: t,
          digest: null,
          label: `并发声明冲突：${t}`,
        })),
        options: [
          { id: 'serialize_batches', label: '串行化重叠批次', effect: 'apply' },
          { id: 'ack_overlap', label: '忽略并继续执行', effect: 'defer' },
        ],
      });
    }

    // 3. QualityGate 失败、自动返工封顶或升级卡
    const gates = gateRunsByEpic.get(epic.id) ?? [];
    const latestGate = gates.at(-1);
    if (latestGate && (latestGate.verdict === 'retry' || latestGate.verdict === 'escalated')) {
      const gateTask = { projectId: scope.projectId, goalId: epic.id, taskId: '__epic_gate__' };
      const runRef = {
        aggregateType: 'Run' as const,
        projectId: scope.projectId,
        goalId: epic.id,
        runId: latestGate.id,
      };
      const isReworkCap = latestGate.evidence['stopReason'] === 'auto_rework_cap_reached';
      buildCard({
        cardKey: `gate-fail:${epic.id}:${latestGate.id}`,
        source: {
          kind: 'goal_cause',
          key: `goal-cause:${epic.id}:${latestGate.attempt}`,
          subject,
          pins: [goalPin, { ref: runRef, revision: latestGate.attempt }],
        },
        subject,
        openedAt: latestGate.createdAt,
        taskRef: gateTask,
        runRef,
        actions: ['reverify', 'requeue'],
        objects: [
          {
            kind: 'aggregate',
            pin: { ref: runRef, revision: latestGate.attempt },
            label: isReworkCap
              ? `自动返工达上限（第 ${latestGate.attempt} 轮）：${gateFeedbackText(latestGate)}`
              : `质量门禁未通过（第 ${latestGate.attempt} 次）：${gateFeedbackText(latestGate)}`,
            ...(isReworkCap ? { stopReason: 'auto_rework_cap_reached' } : {}),
          },
        ],
        options: [
          { id: 'reverify_gate', label: '重新运行 Pre-PR 检查', effect: 'apply' },
          { id: 'defer_gate', label: '暂缓处理', effect: 'defer' },
        ],
      });
    }
  }

  // 3b. 未知副作用复核卡（open / held / resolved）
  for (const rev of unknownReviews) {
    const gid = rev.epicId ?? epics[0]?.id ?? 'default';
    const goalRef = makeGoalRef(scope.projectId, gid);
    const subject: DecisionSubjectV1 = { kind: 'goal', goalRef };
    const runRef = {
      aggregateType: 'Run' as const,
      projectId: scope.projectId,
      goalId: gid,
      runId: rev.runId,
    };
    const isResolvedOnStore = rev.status === 'resolved';
    const cardKey = `unknown-review:${rev.runId}`;
    if (isResolvedOnStore && !answeredCards.has(cardKey)) {
      // 持久化层已被直接裁决（如经 executions/resolve-unknown），归入历史列表避免继续滞留待答。
      history.push({
        cardKey,
        source: { kind: 'goal_cause', key: cardKey, subject, pins: [{ ref: runRef, revision: 1 }] },
        state: 'applied',
        subject,
        senderSessionRef: { projectId: scope.projectId, sessionId: presetSessionId('adviser') },
        requestRef: null,
        objects: rev.observations.map((o) => ({ kind: 'observation', label: `${o.kind}: ${o.summary}` })),
        options: [
          { id: 'approve', label: '确认无副作用并批准放行', effect: 'apply' },
          { id: 'rework', label: '打回返工清理副作用', effect: 'apply' },
          { id: 'hold', label: '暂缓处理（Hold）', effect: 'defer' },
        ],
        answer: {
          decision: { selection: { kind: 'option', optionId: rev.decision ?? 'approve' } },
          respondedAt: rev.resolvedAt ?? rev.updatedAt,
          bodyRef: null,
        },
        answerMessageRef: null,
        application: { appliedAt: rev.resolvedAt ?? rev.updatedAt },
        openedAt: rev.createdAt,
        taskRef: rev.nodeId ? { projectId: scope.projectId, goalId: gid, taskId: rev.nodeId } : null,
        runRef,
        readOnly: false,
        actions: ['resolve_unknown'],
      });
      continue;
    }

    buildCard({
      cardKey,
      source: {
        kind: 'goal_cause',
        key: cardKey,
        subject,
        pins: [{ ref: runRef, revision: 1 }],
      },
      subject,
      openedAt: rev.createdAt,
      taskRef: rev.nodeId ? { projectId: scope.projectId, goalId: gid, taskId: rev.nodeId } : null,
      runRef,
      actions: ['resolve_unknown'],
      objects: [
        ...rev.observations.map((o) => ({
          kind: 'observation',
          label: `${o.kind}: ${o.summary}`,
        })),
        {
          kind: 'status',
          label: rev.status === 'held' ? '当前已暂缓（Hold），仍阻塞最终放行' : '等待人工确认 K3 未知副作用',
        },
      ],
      options: [
        { id: 'approve', label: '确认无副作用并批准放行', effect: 'apply' },
        { id: 'rework', label: '打回返工清理副作用', effect: 'apply' },
        { id: 'hold', label: '暂缓处理（Hold）', effect: 'defer' },
      ],
    });
  }

  // 4. 知识库漂移 / 陈旧笔记复核卡与通知
  if (lintReport) {
    const projectSubject: DecisionSubjectV1 = {
      kind: 'project',
      projectRef: { projectId: scope.projectId },
    };
    const seenStaleIds = new Set<string>();
    for (const issue of lintReport.p1Drift.changedBasisNotes) {
      if (seenStaleIds.has(issue.noteId)) continue;
      seenStaleIds.add(issue.noteId);
      const meta = noteMeta?.get(issue.noteId) ?? null;
      const hasCompleteBasisHashes =
        meta !== null
        && Array.isArray(meta.basisFiles)
        && meta.observedBasisHashes !== undefined
        && meta.basisFiles.every(
          (bp) =>
            Object.hasOwn(meta.observedBasisHashes!, bp)
            && /^[0-9a-f]{40}$/i.test(meta.observedBasisHashes![bp]!),
        );
      const canBindVerify =
        typeof meta?.writeRev === 'number'
        && Number.isSafeInteger(meta.writeRev)
        && meta.writeRev >= 1
        && typeof meta?.blobSha === 'string'
        && /^[0-9a-f]{40}$/i.test(meta.blobSha)
        && hasCompleteBasisHashes
        && typeof signNoteReviewSnapshot === 'function';
      const notePin: VersionPin | null = canBindVerify
        ? {
            ref: { aggregateType: 'NoteHead' as const, projectId: scope.projectId, noteId: issue.noteId },
            revision: meta!.writeRev!,
          }
        : null;
      const reviewToken =
        canBindVerify && notePin
          ? signNoteReviewSnapshot!({
              projectId: scope.projectId,
              noteId: issue.noteId,
              writeRev: notePin.revision,
              blobSha: meta!.blobSha!,
              observedBasisHashes: meta!.observedBasisHashes!,
            })
          : undefined;
      /* D01：卡的开启时间与可见身份都来自笔记自身（updatedAt / 文件存储时间 / conclusion），
         不再用每次读队列都会变的 nowIso，也不再让三张卡只剩同一个“注记复核”。 */
      const summary = noteReviewSummaryOf(meta, issue.path);
      buildCard({
        cardKey: `note-stale:${issue.noteId}`,
        source: {
          kind: 'note_review',
          key: `note-review:${issue.noteId}`,
          subject: projectSubject,
          pins: notePin ? [notePin] : [],
          ...(notePin && meta?.blobSha ? { expectedBlobSha: meta.blobSha } : {}),
          ...(notePin && meta?.observedBasisHashes ? { observedBasisHashes: meta.observedBasisHashes } : {}),
          ...(reviewToken ? { reviewToken } : {}),
        },
        subject: projectSubject,
        openedAt: noteReviewOpenedAtOf(meta, nowIso),
        objects: [
          {
            kind: 'file',
            workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
            path: issue.path,
            digest: meta?.blobSha ?? null,
            label: `笔记「${issue.noteId}」：${summary}；依据文件变更（${issue.changedPaths.join(', ')}）`,
          },
          notePin
            ? {
                kind: 'aggregate',
                pin: notePin,
                label: summary,
              }
            : {
                kind: 'observation',
                label: summary,
              },
        ],
        options: notePin
          ? [
              { id: 'verify_note', label: '确认笔记仍有效并刷新基线', effect: 'apply' },
              { id: 'defer_note', label: '稍后交由书记员更新', effect: 'defer' },
            ]
          : [{ id: 'defer_note', label: '当前快照不可核验，稍后交由书记员更新', effect: 'defer' }],
      });
      notices.push({
        itemKey: `note_review:${issue.noteId}`,
        summary: `笔记「${issue.noteId}」所依据的源码已发生变更（${issue.changedPaths.join('、')}）`,
        subject: projectSubject,
        category: 'note_review',
        noticeKind: 'knowledge_reverted',
        actions: [{ kind: 'verify' }],
        objects: [],
        rework: null,
        memberViews: [],
      });
    }

    for (const broken of lintReport.p0Broken.brokenAnchors) {
      notices.push({
        itemKey: `note_broken:${broken.noteId}`,
        summary: `笔记「${broken.noteId}」锚点异常：${broken.reason}`,
        subject: projectSubject,
        category: 'project_notice',
        noticeKind: 'knowledge_conflict',
        actions: [],
        objects: [],
        rework: null,
        memberViews: [],
      });
    }
  }

  // 5. Scribe 阶段收口 / Pre-PR 紧凑批整理就绪通知（严格限定在当前工作区 Epics 范围内）
  const rawScribeBatches = (
    rolesEpic as
      | {
          listScribeBatches?: () => ReadonlyArray<{
            epicId: string;
            phaseId?: string;
            trigger: string;
            batch: {
              truncated?: boolean;
              totalDeltaCount?: number;
              totalSuspectCount?: number;
              totalObservedCount?: number;
              suspectNotes?: readonly unknown[];
              observedDrafts?: readonly unknown[];
              symbolSignatureDeltas?: readonly unknown[];
              totalBytes?: number;
            };
          }>;
        }
      | undefined
  )?.listScribeBatches?.();
  if (Array.isArray(rawScribeBatches) && rawScribeBatches.length > 0) {
    const wsEpicIds = new Set(epics.map((e) => e.id));
    const latestBySlot = new Map<string, (typeof rawScribeBatches)[number]>();
    for (const entry of rawScribeBatches) {
      if (!entry || !wsEpicIds.has(entry.epicId)) continue;
      const slot = `${entry.epicId}\0${entry.trigger}\0${entry.phaseId ?? ''}`;
      latestBySlot.set(slot, entry);
    }
    for (const entry of latestBySlot.values()) {
      const suspectCount = entry.batch?.totalSuspectCount ?? entry.batch?.suspectNotes?.length ?? 0;
      const observedCount = entry.batch?.totalObservedCount ?? entry.batch?.observedDrafts?.length ?? 0;
      const deltaCount = entry.batch?.totalDeltaCount ?? entry.batch?.symbolSignatureDeltas?.length ?? 0;
      const totalBytes = entry.batch?.totalBytes ?? 0;
      const truncSuffix = entry.batch?.truncated ? '（已截断）' : '';
      const scopeLabel = entry.phaseId ? `${entry.trigger}/${entry.phaseId}` : entry.trigger;
      notices.push({
        itemKey: `scribe_batch:${entry.epicId}:${entry.trigger}:${entry.phaseId ?? 'all'}`,
        summary: `Scribe 阶段批整理就绪（${scopeLabel}）：${suspectCount} 条 Suspect（${deltaCount} 个签名变更文件）、${observedCount} 条 observed 草稿，上下文 ${totalBytes} B${truncSuffix}`,
        subject: {
          kind: 'goal',
          goalRef: makeGoalRef(scope.projectId, entry.epicId),
        },
        category: 'note_review',
        noticeKind: 'knowledge_reverted',
        actions: [{ kind: 'verify' }],
        objects: [],
        rework: null,
        memberViews: [],
      });
    }
  }

  // 6. Eval-to-Skill 人工审批沉淀建议卡（确认后才落盘 `<workspaceRoot>/.workbench/skills/<slug>.md`）
  for (const entry of evalSkillCandidates) {
    const goalRef = makeGoalRef(scope.projectId, entry.epicId);
    const subject: DecisionSubjectV1 = { kind: 'goal', goalRef };
    const cardKey = `skill-candidate:${entry.epicId}:${entry.candidate.id}`;
    const slug = candidateSlugOf(entry.epicId, entry.candidate);
    buildCard({
      cardKey,
      source: {
        kind: 'skill_candidate',
        key: cardKey,
        subject,
        pins: [{ ref: goalRef, revision: 1 }],
      },
      subject,
      openedAt: nowIso,
      objects: [
        {
          kind: 'file',
          workspace: { projectId: scope.projectId, workspaceId: scope.workspaceId },
          path: `.workbench/skills/${slug}.md`,
          digest: null,
          label: `Skill 沉淀建议（${entry.candidate.roleKind}）：${entry.candidate.title}`,
        },
        {
          kind: 'observation',
          label: `${entry.candidate.reason} 建议规程：${entry.candidate.suggestedRule}`,
        },
      ],
      options: [
        { id: 'approve_skill', label: '采纳并写入 .workbench/skills/', effect: 'apply' },
        { id: 'dismiss_skill', label: '忽略该建议', effect: 'reject' },
      ],
    });
  }

  return {
    waitingAnswer,
    answeredPendingApplication: [],
    history,
    notices,
    counts: {
      waitingAnswer: waitingAnswer.length,
      answeredPendingApplication: 0,
      notices: notices.length > 0 ? { note_review: notices.length } : {},
    },
    countsComplete: true,
    nextCursor: null,
    sourceCursor: cursorFromIso(nowIso),
    seenThrough,
    displayToken: `tok-${Date.now()}`,
    capabilities: [
      { source: 'candidate', availability: 'available' },
      { source: 'goal_conflict', availability: 'available' },
      { source: 'goal_cause', availability: 'available' },
      { source: 'note_review', availability: 'available' },
      { source: 'action_release', availability: 'available' },
      { source: 'skill_candidate', availability: 'available' },
    ],
  };
}

