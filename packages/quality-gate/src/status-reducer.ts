import {
  evaluateAnchorFreshness,
  type AnchorFreshness,
  type WorkspaceAnchor,
} from '@dsh-workbench/workbench-graph';
import type { GateCheckStatus, GateVerdict } from './gate-service.js';
import type { K3Effects } from './k3-effects.js';

/** 三层验证层级：确定性命令/结构校验、可插拔不变量校验、独立模型裁判。 */
export type GraderTier = 'deterministic' | 'invariants' | 'model_judge';

/** 单个 Grader 的结构化结果，用于双轴状态归约与持久化。 */
export interface GraderOutcome {
  readonly key: string;
  readonly tier: GraderTier;
  readonly status: GateCheckStatus;
  readonly count: number;
  readonly reason?: string;
  readonly metrics?: Readonly<Record<string, number | string | boolean>>;
}

/** 从最近一次门禁持久化记录与在途状态构建的统一 CheckRun 视图。 */
export interface CheckRunView {
  readonly runId?: string | null;
  readonly ticketId?: string;
  readonly attempt?: number;
  readonly inFlight: boolean;
  readonly verdict?: GateVerdict | null;
  readonly k3Effects: K3Effects;
  readonly anchor: WorkspaceAnchor | null;
  readonly outcomes: readonly GraderOutcome[];
  readonly createdAt?: string | null;
}

/** 验证归约策略：显式声明必填确定性检查与不变量键，避免空集误判通过。 */
export interface VerificationPolicy {
  /** 所有必须产出且不可为 disabled 的确定性检查键（例如 `cmd:checks`、`arch:formal_diff`）。 */
  readonly requiredDeterministicKeys: readonly string[];
  /** 可选的必填自定义不变量键。 */
  readonly requiredInvariantKeys?: readonly string[];
  /** 是否要求独立模型裁判结果（注意：裁判通过永不可覆盖确定性/不变量失败）。 */
  readonly requireModelJudge?: boolean;
  /** 是否允许必填项标记为 `not_applicable`（默认 true，例如尚未初始化 .workbench/ 的仓库）。 */
  readonly allowNotApplicable?: boolean;
  /** 是否允许携带同一 currentAnchor 签名的 `humanApproval` 人工放行（默认 true）。 */
  readonly allowHumanApproval?: boolean;
}

/** 与工作区锚点强绑定的开发者人工审批记录（避免跨分支/改代码后沿用旧批准）。 */
export interface HumanApprovalRecord {
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly anchor: WorkspaceAnchor | null;
  readonly reason?: string;
}

/** 验证结论轴：表示当前锚点下验证结果的可信结论。 */
export type VerificationConclusion =
  | 'verified_pass'
  | 'verified_fail'
  | 'in_flight'
  | 'stale'
  | 'unverified';

/** 验证覆盖轴：表示必需的确定性检查与不变量是否全部齐备且有效。 */
export type VerificationCoverage = 'complete' | 'partial' | 'none';

/** 纯函数 `reduceVerification` 输出的双轴状态摘要。 */
export interface VerificationSummary {
  readonly conclusion: VerificationConclusion;
  readonly coverage: VerificationCoverage;
  readonly anchorFreshness: AnchorFreshness;
  readonly missingRequiredKeys: readonly string[];
  readonly duplicateKeys: readonly string[];
  readonly disabledKeys: readonly string[];
  readonly failedKeys: readonly string[];
  readonly deterministicOrInvariantFailed: boolean;
  readonly judgePassed: boolean;
  readonly judgeFailed: boolean;
  readonly k3Effects: K3Effects;
  readonly blockers: readonly string[];
}

/** 发布/放行判定结果。 */
export interface ReleaseDecision {
  readonly allowed: boolean;
  readonly via: 'verified_pass' | 'human_approval' | 'blocked';
  readonly summary: VerificationSummary;
  readonly blockers: readonly string[];
}

/** 任务树/架构节点输入（结构兼容 EpicDagNode，避免与 roles-epic 形成反向依赖）。 */
export type NodeSummaryStatus = 'pending' | 'ready' | 'active' | 'done' | 'failed' | 'blocked';

export interface NodeSummaryInput {
  readonly id: string;
  readonly title?: string;
  readonly status: NodeSummaryStatus;
  readonly verification?: VerificationSummary | null;
}

/** 节点状态聚合结果：在任何折叠/分页之前全量扫描计数并选出最高严重度节点。 */
export interface SubtreeStateSummary {
  readonly total: number;
  readonly counts: Readonly<Record<NodeSummaryStatus, number>>;
  readonly verificationCounts: Readonly<Record<VerificationConclusion, number>>;
  readonly topSeverityNodeId: string | null;
  readonly topSeverityStatus: NodeSummaryStatus | null;
  readonly topSeverityReason: string | null;
  readonly attentionNodeIds: readonly string[];
  readonly visibleNodes: readonly NodeSummaryInput[];
  readonly foldedCount: number;
}

/**
 * 纯函数双轴归约器：严格枚举 policy 要求的每项检查，禁止对在途/残缺/过时运行回退到旧绿灯。
 */
export function reduceVerification(
  latestRun: CheckRunView | null | undefined,
  currentAnchor: WorkspaceAnchor | null | undefined,
  policy: VerificationPolicy,
): VerificationSummary {
  const requiredKeys = [
    ...policy.requiredDeterministicKeys,
    ...(policy.requiredInvariantKeys ?? []),
  ];
  const allowNotApplicable = policy.allowNotApplicable ?? true;

  if (!latestRun) {
    return {
      conclusion: 'unverified',
      coverage: 'none',
      anchorFreshness: 'unknown',
      missingRequiredKeys: [...requiredKeys],
      duplicateKeys: [],
      disabledKeys: [],
      failedKeys: [],
      deterministicOrInvariantFailed: false,
      judgePassed: false,
      judgeFailed: false,
      k3Effects: 'unknown',
      blockers: ['no_check_run'],
    };
  }

  const anchorFreshness = evaluateAnchorFreshness(latestRun.anchor, currentAnchor);
  const blockers: string[] = [];

  if (latestRun.inFlight) {
    blockers.push('evaluation_in_flight');
  }
  if (anchorFreshness === 'stale') {
    blockers.push('anchor_stale');
  } else if (anchorFreshness === 'unknown') {
    blockers.push('anchor_unknown');
  }

  // 先全量扫描所有结果键以识别重复键与裁判/确定性失败。
  const byKey = new Map<string, GraderOutcome>();
  const duplicateKeys: string[] = [];
  const failedKeys: string[] = [];
  let deterministicOrInvariantFailed = false;
  let judgeOutcomesCount = 0;
  let judgeDisabledCount = 0;
  let judgePassed = false;
  let judgeFailed = false;

  for (const outcome of latestRun.outcomes) {
    if (byKey.has(outcome.key)) {
      if (!duplicateKeys.includes(outcome.key)) {
        duplicateKeys.push(outcome.key);
      }
    } else {
      byKey.set(outcome.key, outcome);
    }

    if (outcome.tier === 'model_judge') {
      judgeOutcomesCount += 1;
      if (outcome.status === 'disabled') {
        judgeDisabledCount += 1;
      } else if (outcome.status === 'passed') {
        judgePassed = true;
      } else if (outcome.status === 'failed') {
        judgeFailed = true;
      }
    }

    // Advisory outcomes are indexed above, so they provide coverage without recording a failure.
    if (outcome.status !== 'failed') continue;
    if (!failedKeys.includes(outcome.key)) {
      failedKeys.push(outcome.key);
    }
    if (outcome.tier === 'deterministic' || outcome.tier === 'invariants') {
      deterministicOrInvariantFailed = true;
    }
  }

  const missingRequiredKeys: string[] = [];
  const disabledKeys: string[] = [];
  const disallowedNotApplicableKeys: string[] = [];

  for (const key of requiredKeys) {
    const found = byKey.get(key);
    if (!found) {
      missingRequiredKeys.push(key);
      continue;
    }
    if (found.status === 'disabled') {
      disabledKeys.push(key);
      continue;
    }
    if (found.status === 'not_applicable' && !allowNotApplicable) {
      disallowedNotApplicableKeys.push(key);
    }
  }

  if (policy.requireModelJudge) {
    if (judgeOutcomesCount === 0) {
      missingRequiredKeys.push('judge:reviewer');
    } else if (judgeDisabledCount === judgeOutcomesCount) {
      disabledKeys.push('judge:reviewer');
    }
  }

  for (const key of duplicateKeys) blockers.push(`duplicate_outcome_key:${key}`);
  for (const key of missingRequiredKeys) blockers.push(`missing_required_key:${key}`);
  for (const key of disabledKeys) blockers.push(`disabled_required_key:${key}`);
  for (const key of disallowedNotApplicableKeys) blockers.push(`not_applicable_required_key:${key}`);
  for (const key of failedKeys) blockers.push(`failed_check:${key}`);

  if (latestRun.k3Effects !== 'none') {
    blockers.push(`k3_effects_${latestRun.k3Effects}`);
  }
  if (latestRun.verdict !== undefined && latestRun.verdict !== null && latestRun.verdict !== 'pass') {
    blockers.push(`gate_verdict_${latestRun.verdict}`);
  }

  let coverage: VerificationCoverage;
  if (latestRun.outcomes.length === 0) {
    coverage = 'none';
  } else if (
    missingRequiredKeys.length > 0
    || duplicateKeys.length > 0
    || disabledKeys.length > 0
    || disallowedNotApplicableKeys.length > 0
    || latestRun.inFlight
  ) {
    coverage = 'partial';
  } else {
    coverage = 'complete';
  }

  let conclusion: VerificationConclusion;
  if (latestRun.inFlight) {
    conclusion = 'in_flight';
  } else if (anchorFreshness === 'stale') {
    conclusion = 'stale';
  } else if (failedKeys.length > 0 || deterministicOrInvariantFailed) {
    conclusion = 'verified_fail';
  } else if (
    anchorFreshness !== 'current'
    || coverage !== 'complete'
    || latestRun.k3Effects !== 'none'
    || latestRun.verdict !== 'pass'
  ) {
    conclusion = 'unverified';
  } else {
    // 注意：此处只有当所有必需确定性检查与不变量未失败、K3 为 none 且锚点最新时才可能到达 verified_pass；
    // 模型裁判通过无法绕过上述任意一条阻断条件。
    conclusion = 'verified_pass';
  }

  return {
    conclusion,
    coverage,
    anchorFreshness,
    missingRequiredKeys,
    duplicateKeys,
    disabledKeys,
    failedKeys,
    deterministicOrInvariantFailed,
    judgePassed,
    judgeFailed,
    k3Effects: latestRun.k3Effects,
    blockers,
  };
}

/**
 * 判定当前工作区锚点是否允许放行：
 * 1. `verified_pass` 且无遗留阻断项直接放行；
 * 2. 若需人工放行，`inFlight` 仍强阻断，且 `humanApproval.anchor` 必须严格匹配 `currentAnchor`。
 */
export function canRelease(
  latestRun: CheckRunView | null | undefined,
  currentAnchor: WorkspaceAnchor | null | undefined,
  policy: VerificationPolicy,
  humanApproval?: HumanApprovalRecord | null,
  extra: { hasOpenUnknownCallReview?: boolean; stopReason?: string | null } = {},
): ReleaseDecision {
  const summary = reduceVerification(latestRun, currentAnchor, policy);

  if (extra.hasOpenUnknownCallReview) {
    return {
      allowed: false,
      via: 'blocked',
      summary,
      blockers: [...summary.blockers, 'unknown_call_review_pending'],
    };
  }

  if (summary.conclusion === 'verified_pass' && summary.blockers.length === 0 && extra.stopReason !== 'auto_rework_cap_reached') {
    return {
      allowed: true,
      via: 'verified_pass',
      summary,
      blockers: [],
    };
  }

  const blockers = [...summary.blockers];
  if (extra.stopReason === 'auto_rework_cap_reached') {
    blockers.push('auto_rework_cap_reached');
  }
  if (humanApproval) {
    if (policy.allowHumanApproval === false) {
      blockers.push('human_approval_disallowed_by_policy');
    } else if (summary.conclusion === 'in_flight') {
      blockers.push('human_approval_blocked_while_in_flight');
    } else if (!humanApproval.approvedBy || humanApproval.approvedBy.trim().length === 0) {
      blockers.push('human_approval_missing_approver');
    } else {
      const approvalFreshness = evaluateAnchorFreshness(humanApproval.anchor, currentAnchor);
      if (approvalFreshness !== 'current') {
        blockers.push('human_approval_anchor_mismatch');
      } else {
        return {
          allowed: true,
          via: 'human_approval',
          summary,
          blockers: [],
        };
      }
    }
  }

  return {
    allowed: false,
    via: 'blocked',
    summary,
    blockers,
  };
}

function severityOfNode(node: NodeSummaryInput): { rank: number; reason: string | null } {
  const conclusion = node.verification?.conclusion;
  if (node.status === 'failed' || conclusion === 'verified_fail') {
    return {
      rank: 100,
      reason: conclusion === 'verified_fail' ? 'node verification failed' : 'node execution failed',
    };
  }
  if (conclusion === 'stale') {
    return { rank: 85, reason: 'verification anchor stale' };
  }
  if (node.status === 'blocked') {
    return { rank: 80, reason: 'node blocked' };
  }
  if (conclusion === 'in_flight') {
    return { rank: 60, reason: 'verification in flight' };
  }
  if (node.status === 'active') {
    return { rank: 40, reason: 'node active' };
  }
  if (conclusion === 'unverified') {
    return { rank: 30, reason: 'node unverified' };
  }
  if (node.status === 'ready') {
    return { rank: 20, reason: null };
  }
  if (node.status === 'pending') {
    return { rank: 10, reason: null };
  }
  return { rank: 0, reason: null };
}

/**
 * 在对节点列表做分页或折叠前，先完成全量状态计数与最高严重度节点提升，防止“第 #13 号失败节点被折叠隐藏”。
 */
export function summarizeNodeStates(
  nodes: readonly NodeSummaryInput[],
  options: { limit?: number } = {},
): SubtreeStateSummary {
  const counts: Record<NodeSummaryStatus, number> = {
    pending: 0,
    ready: 0,
    active: 0,
    done: 0,
    failed: 0,
    blocked: 0,
  };
  const verificationCounts: Record<VerificationConclusion, number> = {
    verified_pass: 0,
    verified_fail: 0,
    in_flight: 0,
    stale: 0,
    unverified: 0,
  };

  let topSeverityNodeId: string | null = null;
  let topSeverityStatus: NodeSummaryStatus | null = null;
  let topSeverityReason: string | null = null;
  let topRank = -1;
  const attentionNodeIds: string[] = [];

  for (const node of nodes) {
    counts[node.status] += 1;
    if (node.verification) {
      verificationCounts[node.verification.conclusion] += 1;
    }

    const sev = severityOfNode(node);
    if (sev.rank >= 60) {
      attentionNodeIds.push(node.id);
    }
    if (sev.rank > topRank) {
      topRank = sev.rank;
      topSeverityNodeId = node.id;
      topSeverityStatus = node.status;
      topSeverityReason = sev.reason;
    }
  }

  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit >= 0
      ? Math.floor(options.limit)
      : nodes.length;
  const visibleNodes = nodes.slice(0, limit);
  const foldedCount = Math.max(0, nodes.length - visibleNodes.length);

  return {
    total: nodes.length,
    counts,
    verificationCounts,
    topSeverityNodeId,
    topSeverityStatus,
    topSeverityReason,
    attentionNodeIds,
    visibleNodes,
    foldedCount,
  };
}
