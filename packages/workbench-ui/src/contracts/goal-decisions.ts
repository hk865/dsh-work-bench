// Shared pure types for orchestration slice 5 (goal settings and decisions).
//
// This file lives in the shared `contracts/` layer (spec §0.2 T08) so that both
// `state/` and the WorkGraph model can depend on the SAME shapes without a
// model import. It declares only pure data (string unions, literal snapshots
// and the canonical source key); ports stay in `model/decision-contracts.ts`.
import type { ActionRequestRef } from './action-request.js';
import type { CommitCursor } from './command-event.js';
import type { ModuleRef, SessionRef, VersionPin, WorkspaceScope } from './core/identity.js';
import type { RunRef, TaskTriple } from './dispatch.js';
import type { SessionMessageRef } from './core/session-message.js';
import type { DispatchBasisV1, GoalRef, WorkspaceRef } from './ledger.js';
import type { InitializationBindingRef } from './initialization-binding.js';
import type { PlanRevisionRef } from './plan.js';
import type { QueryJobAnswerRef, QueryJobRef } from './query-job.js';
import type { UnknownCallReviewRef } from './unknown-call-review.js';
import type { CommandRerunRequestRef } from './command-rerun-request.js';
import type { OperationRef } from './core/operations.js';
import type { ReworkRequestRef } from './rework-request.js';
import type { TaskRequeueRef } from './task-requeue.js';
import type { VerificationRoundRef } from './verification.js';
import type { ArchitectureProposalBatchRef } from './architecture-proposal.js';
import type { RoleLineDutyV1 } from './role-lines.js'; // type-only: the runtime edge stays role-lines → goal-decisions
import { defineShape, f, type InferShape } from './data-format.js';
import { GoalRefShape, ProjectScopeShape } from './data-format-refs.js';
import { canonicalJson, canonicalKey } from './fingerprint.js';

// ------------------------------------------------------------------------ //
// Goal / Workspace settings (spec §2.2)                                     //
// ------------------------------------------------------------------------ //

export type GoalAutonomyV1 = 'every_step' | 'after_plan_confirmation';

export type GoalParallelRiskV1 = {
  otherGoalRef: GoalRef;
  selfPlanRef: PlanRevisionRef | null;
  otherPlanRef: PlanRevisionRef | null;
};

export type GoalSettingsV1 = {
  schemaVersion: 1;
  autonomy: GoalAutonomyV1;
  order: number;
  waitForGoalRef: GoalRef | null;
  parallelRisks: GoalParallelRiskV1[];
  /**
   * When the Goal last switched to `every_step` (121-173): only a node whose TaskReduction was written after it goes
   * before the person. Absent on a Goal born `every_step` or never switched: every completed node is reviewed.
   */
  nodeReviewSince?: string;
};

/**
 * The settings `goals/create` gives a new Goal at birth (spec §2.2). Every Goal carries its own `settings`; this is
 * a birth value, never a default for a Goal without the field (a record without it is refused).
 */
export const DEFAULT_GOAL_SETTINGS_V1: GoalSettingsV1 = {
  schemaVersion: 1,
  autonomy: 'after_plan_confirmation',
  order: 0,
  waitForGoalRef: null,
  parallelRisks: [],
};

export type NoticeCategoryV1 =
  | 'member_notice' | 'second_expiry' | 'handoff' | 'note_review'
  | 'undelivered_reply' | 'automatic_rework' | 'continuation' | 'disconnect'
  | 'member_created' | 'project_notice' | 'plan_adoption' | 'plan_notice';

export type NoticePositionV1 = { kind: 'commit'; cursor: CommitCursor; itemKey: string };

export type WorkspaceDecisionSettingsV1 = {
  schemaVersion: 1;
  noticeSeen: Partial<Record<NoticeCategoryV1, NoticePositionV1>>;
};

/** The exact settings a Workspace without `decisionSettings` reads as (spec §2.2). */
export const DEFAULT_WORKSPACE_DECISION_SETTINGS_V1: WorkspaceDecisionSettingsV1 = {
  schemaVersion: 1,
  noticeSeen: {},
};

// ------------------------------------------------------------------------ //
// Decision objects, options, sources and the user response body (spec §2.3) //
// ------------------------------------------------------------------------ //

export type DecisionObjectV1 =
  | { kind: 'aggregate'; pin: VersionPin; label: string }
  | { kind: 'file'; workspace: WorkspaceScope; path: string;
      digest: string | null; label: string };

export type DecisionAnnotationV1 = { objectKey: string; text: string };

export type DecisionOptionV1 = {
  id: string; label: string; effect: 'apply' | 'reject' | 'defer';
};

/**
 * The one authority on the subject of a decision source, card or notice: either a Goal or a project, and nothing
 * else — a second `goalRef` field beside it could disagree with it. The read side groups and orders by the tagged
 * key `decisionSubjectKey`, never by a field of its own.
 */
export const DecisionSubjectShape = defineShape({ name: 'DecisionSubjectV1', fields: {
  subject: f.union('kind', {
    goal: { kind: f.literal('goal'), goalRef: f.ref(GoalRefShape) },
    project: { kind: f.literal('project'), projectRef: f.ref(ProjectScopeShape) },
  }),
} });
export type DecisionSubjectV1 = InferShape<(typeof DecisionSubjectShape)['fields']>['subject'];
// = { kind: 'goal'; goalRef: GoalRef } | { kind: 'project'; projectRef: ProjectScope }
export function decisionSubjectKey(subject: DecisionSubjectV1): string { return canonicalKey(subject); }

export type DecisionSourceV1 = {
  kind: 'message' | 'goal_cause' | 'candidate' | 'note_review'
    | 'planning_question' | 'goal_conflict' | 'action_release'
    | 'unknown_call_review' | 'command_rerun_request'
    | 'member_creation' | 'rework_request' | 'handoff_approval' | 'adviser_creation'
    | 'module_maintainer_assignment' | 'repair_approval' | 'structural_proposal' | 'role_capacity' | 'role_line_change'
    | 'node_review' | 'skill_candidate';
  key: string; subject: DecisionSubjectV1; pins: VersionPin[];
  goalBases?: GoalDecisionBasisV1[];
  /** `note_review` 复核卡绑定的笔记文件 SHA，防止卡签发后内容发生并发改写。 */
  expectedBlobSha?: string;
  /** `note_review` 复核卡签发时观测到的 `basisFiles` 内容 SHA 快照，防止批准核验已漂移的新内容。 */
  observedBasisHashes?: Readonly<Record<string, string>>;
  /** 服务端对 `note_review` 完整核验快照（projectId/noteId/writeRev/blobSha/observedBasisHashes）的 HMAC 签名令牌。 */
  reviewToken?: string;
};

/** The one narrowing read for a decision source, card or notice whose subject is already checked: a goal subject
 * gives its `goalRef`; a project or absent subject gives `null`. It narrows and does not replace the check of an
 * input's shape. */
export function decisionSubjectGoalRef(holder: { subject: DecisionSubjectV1 }): GoalRef | null {
  const subject = (holder as { subject?: DecisionSubjectV1 } | undefined)?.subject;
  return subject?.kind === 'goal' && subject.goalRef !== undefined && subject.goalRef !== null
    ? subject.goalRef : null;
}

export type DecisionSelectionV1 =
  | { kind: 'option'; optionId: string }
  | { kind: 'other' }
  | { kind: 'conflict_wait'; earlier: GoalRef; later: GoalRef }
  | { kind: 'conflict_order'; goalOrder: GoalRef[] }
  | { kind: 'conflict_parallel'; earlier: GoalRef; later: GoalRef };

export type UserDecisionBodyV1 = {
  schemaVersion: 1; kind: 'user_decision_response';
  selection: DecisionSelectionV1; text: string;
  annotations: DecisionAnnotationV1[];
};

/**
 * The formal decision body of a message response whose metadata carries the person's decision; `null` for a plain
 * reply. `text` is the stored body's own free text, so the body is exactly the saved selection, words and notes, never
 * a re-derived guess. The line's busy-point input and the secretary reply round both build it here.
 */
export function userDecisionBodyOf(response: unknown, text: string): UserDecisionBodyV1 | null {
  if (response === null || typeof response !== 'object' || !('decision' in response)) return null;
  const { selection, annotations } = (response as { decision: Pick<UserDecisionBodyV1, 'selection' | 'annotations'> }).decision;
  return { schemaVersion: 1, kind: 'user_decision_response', selection, text, annotations };
}

/** The shared autonomy table's action vocabulary (spec §3.2). */
export type DecisionActionV1 =
  | 'confirm_goal' | 'adopt_first_plan' | 'remember_user_preference'
  | 'refine_future' | 'system_requeue' | 'agent_requeue' | 'auto_reverify' | 'minor_semantic_patch'
  | 'structural_patch' | 'change_goal' | 'exceed_budget' | 'escalate'
  | 'short_handoff' | 'secretary_too_long' | 'long_handoff' | 'change_duty' | 'role_line_split' | 'role_line_reuse'
  | 'create_member' | 'role_line_add' | 'module_maintainer' | 'goal_queue_assign' | 'short_change_duty'
  // 问答轮的派活、叫停请求（通信与权限拆开）：每步确认出卡，否则自动；已收进规则可放的闭集（`RULE_ACTIONS`）。
  | 'agent_dispatch' | 'agent_stop';

// ------------------------------------------------------------------------ //
// Exact content bases, control rebases, footprints and change proofs (§2.8) //
// ------------------------------------------------------------------------ //

export type GoalDecisionBasisV1 = {
  goalRef: GoalRef; workspaceRef: WorkspaceRef; objective: string;
  activePlanRef: PlanRevisionRef | null; settings: GoalSettingsV1;
};

export type GoalControlRebaseV1 = {
  captured: VersionPin; actualBefore: VersionPin; basis: GoalDecisionBasisV1;
};

export type DecisionChangeProofV1 = {
  acknowledgementRef: SessionMessageRef;
  capturedPins: VersionPin[];
  changes: { before: VersionPin; after: VersionPin }[];
  basisRebases: GoalControlRebaseV1[];
};

export const ACTION_RELEASE_OPTIONS = { approve: 'approve', deny: 'deny' } as const;

/**
 * `p2-frozen.md:255` / `design-frozen.md:306-312`: the release card's item, one arm per action the request carries.
 * Its source is the `ActionRequest` record (dispatch or stop), never a message; the item holds only what the card
 * reads, while the derived blockers stay in the read projection.
 */
type ActionReleaseCardCommonV1 = {
  requestRef: ActionRequestRef;
  /** The request revision at which it became `pending`; the card's stable identity, not its CAS revision. */
  creationRevision: number;
  requestRoot: QueryJobRef | null;
  task: TaskTriple;
  /** The line that asked (`ActionRequest.requester.session`). */
  requester: SessionRef;
  reason: string;
  requestedAt: string;
};
export type ActionReleaseCardItemV1 =
  | (ActionReleaseCardCommonV1 & {
      kind: 'dispatch';
      /** The three versions read at acceptance (`design-frozen.md:307`). */
      expected: DispatchBasisV1;
      preferredLine: SessionRef | null;
    })
  | (ActionReleaseCardCommonV1 & {
      kind: 'stop';
      /** The Run this stop was accepted against (`design-frozen.md:308`). */
      run: RunRef;
    });


export type GoalFootprintV1 = {
  goalRef: GoalRef; planRef: PlanRevisionRef | null;
  /** Module claims: the modules of the work tasks that list no planned files (decision 121-10). */
  plannedModules: ModuleRef[];
  /** The planned files of the work tasks that list them, each with that task's own module (`null` without a module
   *  scope), so the other Goal's module claim meets them without a catalog (decision 121-10). */
  plannedFiles: { path: string; taskModule: ModuleRef | null }[];
  executedFiles: { path: string; moduleRef: ModuleRef | null;
    certainty: 'definite' | 'possible' }[];
  executedFilesAvailable: boolean; possiblyIncomplete: boolean;
};

export type GoalConflictFactsV1 = {
  overlaps: boolean; moduleRefs: ModuleRef[]; filePaths: string[];
  possiblyIncomplete: boolean;
};

/** A saved planning question; a binding source carries its binding selector so two bindings of one answer keep distinct Goals, while a `prepared_goal` key stays pre-binding. */
export type PlanningQuestionIdentityV1 = {
  kind: 'planning_question';
  answerRef: QueryJobAnswerRef;
  questionIndex: number;
  /** Present only for a binding source; a prepared_goal card's key stays byte-identical. */
  binding?: InitializationBindingRef;
};

/**
 * The natural, immutable identity of one decision source (spec §3.3 line 629),
 * per kind. It never contains CAS pins, Goal bases, Goal revisions or order:
 * those are guards (`source.pins` / `source.goalBases`), not identity.
 * [lead decision S5-T3-D1, 2026-10-08, frozen at the part-1 test freeze.]
 */
export type DecisionSourceIdentityV1 =
  | { kind: 'message'; messageRef: SessionMessageRef }
  | { kind: 'candidate'; goalRef: GoalRef; requestRef: QueryJobRef }
  | { kind: 'candidate'; goalRef: GoalRef; proposalRef: {
      aggregateType: 'PlanProposal'; projectId: string; workspaceId: string; proposalId: string } }
  | { kind: 'goal_cause'; goalRef: GoalRef; code: string; affected: VersionPin[] }
  | PlanningQuestionIdentityV1
  | { kind: 'note_review'; note: VersionPin }
  | { kind: 'action_release'; requestRef: ActionRequestRef; revision: number }
  | { kind: 'goal_conflict'; pair: [
      { goalRef: GoalRef; activePlanRef: PlanRevisionRef | null },
      { goalRef: GoalRef; activePlanRef: PlanRevisionRef | null },
    ] }
  | { kind: 'unknown_call_review'; reviewRef: UnknownCallReviewRef; revision: number }
  | { kind: 'command_rerun_request'; requestRef: CommandRerunRequestRef; revision: number }
  | { kind: 'member_creation'; operationRef: OperationRef }
  | { kind: 'rework_request'; requestRef: ReworkRequestRef }
  | { kind: 'handoff_approval'; operationRef: OperationRef }
  | { kind: 'module_maintainer_assignment'; operationRef: OperationRef }
  | { kind: 'adviser_creation'; trigger:
      { kind: 'requeue'; ref: TaskRequeueRef } | { kind: 'round'; ref: VerificationRoundRef } }
  | { kind: 'repair_approval'; note: VersionPin }
  | { kind: 'structural_proposal'; batch: ArchitectureProposalBatchRef }
  | { kind: 'role_capacity'; duty: RoleLineDutyV1; capValue: number; episode: number }
  | { kind: 'role_line_change'; operationRef: OperationRef }
  | { kind: 'node_review'; goalRef: GoalRef };

const goalKey = (goalRef: GoalRef): string => canonicalJson(goalRef as never);
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `source.key` (spec §3.3 line 629): the canonical JSON of the natural
 * identity only. message = full messageRef; candidate = goalRef + requestRef
 * (no request: proposalRef); goal_cause = goalRef + cause code + affected
 * refs/versions (sorted by canonical ref, de-duplicated); planning_question =
 * answerRef + question index (+ the binding selector on a binding source);
 * note_review = note ref/revision;
 * action_release = requestRef + revision; goal_conflict = the UNORDERED
 * Goal pair sorted by ascending Goal key, each with its active Plan pointer. Goal
 * revisions, order and CAS pins never enter the key, so a reorder never makes
 * another card for the same plan pair, and both entries (main conversation and
 * queue) derive the same key. Pure and total; the input is never a previous key.
 * [lead S5-T3-D1: implemented by the lead at the part-1 freeze; tests, fixtures
 * and part-2 readers must build every `source.key` through this function.]
 */
export function decisionSourceKey(identity: DecisionSourceIdentityV1): string {
  switch (identity.kind) {
    case 'message':
      return canonicalJson({ kind: 'message', messageRef: identity.messageRef } as never);
    case 'candidate':
      return 'requestRef' in identity
        ? canonicalJson({ kind: 'candidate', goalRef: identity.goalRef, requestRef: identity.requestRef } as never)
        : canonicalJson({ kind: 'candidate', goalRef: identity.goalRef, proposalRef: identity.proposalRef } as never);
    case 'goal_cause': {
      const byKey = new Map(identity.affected.map((pin) => [canonicalJson(pin as never), pin] as const));
      const affected = [...byKey.keys()].sort(compareText).map((key) => byKey.get(key)!);
      return canonicalJson({ kind: 'goal_cause', goalRef: identity.goalRef, code: identity.code, affected } as never);
    }
    case 'planning_question':
      return canonicalJson({
        kind: 'planning_question', answerRef: identity.answerRef, questionIndex: identity.questionIndex,
        ...(identity.binding === undefined ? {} : { binding: identity.binding }),
      } as never);
    case 'note_review':
      return canonicalJson({ kind: 'note_review', note: identity.note } as never);
    case 'action_release':
      return canonicalJson({ kind: 'action_release', requestRef: identity.requestRef, revision: identity.revision } as never);
    case 'goal_conflict': {
      const pair = [...identity.pair].sort((a, b) => compareText(goalKey(a.goalRef), goalKey(b.goalRef)));
      return canonicalJson({ kind: 'goal_conflict', pair } as never);
    }
    case 'unknown_call_review':
      return canonicalJson({
        kind: 'unknown_call_review', reviewRef: identity.reviewRef, revision: identity.revision,
      } as never);
    case 'command_rerun_request':
      return canonicalJson({
        kind: 'command_rerun_request', requestRef: identity.requestRef, revision: identity.revision,
      } as never);
    case 'member_creation':
      return canonicalJson({ kind: 'member_creation', operationRef: identity.operationRef } as never);
    case 'rework_request':
      return canonicalJson({ kind: 'rework_request', requestRef: identity.requestRef } as never);
    case 'handoff_approval':
      return canonicalJson({ kind: 'handoff_approval', operationRef: identity.operationRef } as never);
    case 'module_maintainer_assignment':
      return canonicalJson({ kind: 'module_maintainer_assignment', operationRef: identity.operationRef } as never);
    case 'adviser_creation':
      // No adviser-operation ref exists: its key is the triggering requeue/round arm's canonical JSON (§3.9 item 3).
      return canonicalJson(identity.trigger as never);
    case 'repair_approval':
      return canonicalJson({ kind: 'repair_approval', note: identity.note } as never);
    case 'structural_proposal':
      return canonicalJson({ kind: 'structural_proposal', batch: identity.batch } as never);
    case 'role_capacity':
      return canonicalJson({ kind: 'role_capacity', duty: identity.duty, capValue: identity.capValue,
        episode: identity.episode } as never);
    case 'role_line_change':
      return canonicalJson({ kind: 'role_line_change', operationRef: identity.operationRef } as never);
    case 'node_review':
      return canonicalJson({ kind: 'node_review', goalRef: identity.goalRef } as never);
    default: {
      const unknownKind: never = identity;
      throw new Error(`unknown decision source identity ${JSON.stringify(unknownKind)}`);
    }
  }
}

// ------------------------------------------------------------------------ //
// The autonomy table's own closed set (7D2)                                  //
// ------------------------------------------------------------------------ //

/**
 * The autonomy table's own closed set: the nine always-you names are excluded, leaving the 16
 * rule-coverable actions (including `secretary_too_long` and `module_maintainer`).
 */
export type RuleActionV1 = Exclude<DecisionActionV1,
  | 'confirm_goal' | 'adopt_first_plan' | 'remember_user_preference'
  | 'structural_patch' | 'change_goal' | 'exceed_budget' | 'escalate' | 'long_handoff' | 'change_duty'>;
export const RULE_ACTIONS = ['refine_future', 'system_requeue', 'agent_requeue', 'auto_reverify',
  'minor_semantic_patch', 'agent_dispatch', 'agent_stop', 'short_handoff', 'secretary_too_long',
  'create_member', 'role_line_add', 'module_maintainer', 'role_line_split', 'role_line_reuse', 'goal_queue_assign',
  'short_change_duty'] as const satisfies readonly RuleActionV1[];
