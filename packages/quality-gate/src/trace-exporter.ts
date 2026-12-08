/**
 * `@dsh-workbench/quality-gate` 零冗余双轨轨迹重建与评测包导出器（Online Eval + Skill 沉淀）。
 *
 * 将控制面数据（Epic DAG、Node Attempt 的 `startTreeOid`/`endTreeOid`、Overlap Gate）
 * 与运行时数据（执行步骤、CodeAnalysis 读写轨迹、`git diff --numstat`、
 * QualityGate 验证链与未知副作用复核、ArchitectureDiff）按时间轴统一重组并脱敏，
 * 输出结构化 Eval 指标与可读可写规则衍生 Skill 候选。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { getWorkspaceProbeGitEnv, type CodeAnalysisService, type FileAccessEvent } from '@dsh-workbench/code-analysis';
import type { EpicRecord, OverlapGateRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import type { WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import type { QualityGateService, VerificationChainRound } from './gate-service.js';
import type { UnknownCallReviewRecord } from './unknown-call-review.js';

const execFileAsync = promisify(execFile);

/** 供在线 Eval 轨迹聚合消费的最小运行步骤结构（与 UI `RunStepV1` 结构兼容，避免反向依赖 UI）。 */
export type EvalRunStepLike =
  | { readonly kind: string; readonly startedAt: string; readonly position?: number }
  | { readonly kind: string; readonly at: string; readonly position?: number };

export interface EvalDiffFileStat {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface EvalAttemptTrajectory<TStep extends EvalRunStepLike = EvalRunStepLike> {
  nodeId: string;
  nodeTitle: string;
  moduleId?: string;
  runId: string;
  attempt: number;
  sessionId: string | null;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  startTreeOid: string | null;
  endTreeOid: string | null;
  diffFiles: EvalDiffFileStat[];
  steps: TStep[];
  verificationRounds: VerificationChainRound[];
  unknownReviews: UnknownCallReviewRecord[];
  summary?: string;
}

export interface EvalTrajectoryEvent {
  seq: number;
  ts: string;
  track: 'control' | 'runtime' | 'env_diff';
  kind: string;
  nodeId?: string;
  runId?: string;
  detail: Record<string, unknown>;
}

export interface EvalSkillCandidate {
  id: string;
  kind: 'rework_pattern' | 'unknown_side_effect' | 'concurrency_overlap';
  roleKind: 'worker' | 'advisor' | 'reviewer' | 'scribe';
  title: string;
  reason: string;
  suggestedRule: string;
  evidenceNodeIds: string[];
}

export interface EpicEvalMetrics {
  totalNodes: number;
  doneNodes: number;
  blockedNodes: number;
  totalAttempts: number;
  firstPassRate: number;
  avgReworkRounds: number;
  readEvents: number;
  writeEvents: number;
  shellDiffEvents: number;
  readToWriteRatio: number;
  unknownCallCount: number;
  overlapGateCount: number;
  autoReworkCapHitCount: number;
  changedFileCount: number;
  totalAddedLines: number;
  totalDeletedLines: number;
}

export interface EpicEvalBundle<TStep extends EvalRunStepLike = EvalRunStepLike> {
  version: 1;
  exportedAt: string;
  projectId: string;
  workspaceRoot: string;
  epic: {
    id: string;
    title: string;
    status: string;
    mode: string;
    baseCommitOid: string | null;
    baseArchSnapshotId: string | null;
  };
  metrics: EpicEvalMetrics;
  attempts: EvalAttemptTrajectory<TStep>[];
  overlapGates: OverlapGateRecord[];
  accessTrace: FileAccessEvent[];
  architectureDiff: unknown | null;
  timeline: EvalTrajectoryEvent[];
  skillCandidates: EvalSkillCandidate[];
}

export interface ExportEpicEvalDeps<TStep extends EvalRunStepLike = EvalRunStepLike> {
  rolesEpic?: RolesEpicService;
  qualityGate?: QualityGateService;
  codeAnalysis?: CodeAnalysisService;
  workbenchGraph?: WorkbenchGraphService;
  getRunSteps?: (runId: string, workspaceRoot?: string, sessionId?: string) => TStep[];
}

export interface SkillCandidateEvidenceInput {
  readonly epicId: string;
  readonly multiAttemptNodeIds: readonly string[];
  readonly autoReworkCapHitCount: number;
  readonly unknownCallCount: number;
  readonly activeOrAttemptedNodeIds: readonly string[];
  readonly overlapGateNodeIds: readonly string[];
  readonly overlapGateCount: number;
  readonly redact?: boolean;
}

/** 从双轨统计或轻量 Epic 状态提取可人工审批落盘的 Eval-to-Skill 候选列表（供导出器与 Decide 队列共用）。 */
export function extractSkillCandidatesFromEvidence(input: SkillCandidateEvidenceInput): EvalSkillCandidate[] {
  const epicDigest = createHash('sha256').update(input.epicId).digest('hex').slice(0, 16);
  const candidates: EvalSkillCandidate[] = [];
  if (input.multiAttemptNodeIds.length > 0 || input.autoReworkCapHitCount > 0) {
    candidates.push({
      id: `cand-rework-${epicDigest}`,
      kind: 'rework_pattern',
      roleKind: 'worker',
      title: '先核对前置单测契约与符号引用再落盘修改',
      reason: `发现 ${input.multiAttemptNodeIds.length} 个任务节点经历多次尝试或验证打回（触发返工封顶 ${input.autoReworkCapHitCount} 次）。`,
      suggestedRule: '在编辑跨模块导出符号或测试文件前，先通过 `code_symbols` 与最近一次验证链失败输出核对全部引用方。',
      evidenceNodeIds: [...input.multiAttemptNodeIds],
    });
  }
  if (input.unknownCallCount > 0) {
    candidates.push({
      id: `cand-unknown-${epicDigest}`,
      kind: 'unknown_side_effect',
      roleKind: 'worker',
      title: '收敛未知副作用的外部 Shell 调用范围',
      reason: `任务运行过程中触发 ${input.unknownCallCount} 次 K3 未知副作用人工复核。`,
      suggestedRule: '优先使用结构化文件工具并在结束回合前显式验证受影响文件，避免悬空或模糊工作区副作用。',
      evidenceNodeIds: [...input.activeOrAttemptedNodeIds],
    });
  }
  if (input.overlapGateCount > 0) {
    candidates.push({
      id: `cand-overlap-${epicDigest}`,
      kind: 'concurrency_overlap',
      roleKind: 'advisor',
      title: '同模块并发节点拆分或启用独立 worktree 隔离',
      reason: `调度期间产生 ${input.overlapGateCount} 次同模块/同路径声明冲突阻塞。`,
      suggestedRule: '拆解 Epic DAG 时为共享同一模块的任务显式标注 `dependsOn` 或启用 `worktree` 隔离模式。',
      evidenceNodeIds: [...new Set(input.overlapGateNodeIds)],
    });
  }
  return redactUnknown(candidates, input.redact !== false);
}

export interface ExportEpicEvalInput {
  epicId: string;
  workspaceRoot: string;
  projectId?: string;
  redactSecrets?: boolean;
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_TOKEN]'],
  [/(\b(?:api[_-]?key|access[_-]?token|secret|password|passwd|auth[_-]?token)\b["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\])*\2/gi, '$1$2[REDACTED]$2'],
  [/(\b(?:api[_-]?key|access[_-]?token|secret|password|passwd|auth[_-]?token)\b["']?\s*[:=]\s*)[^"'\s,;}\]]+/gi, '$1[REDACTED]'],
];

/** 对导出字符串中的凭据与密钥执行确定性脱敏。 */
export function redactSecretText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function redactUnknown<T>(val: T, enabled: boolean): T {
  if (!enabled) return val;
  if (typeof val === 'string') return redactSecretText(val) as unknown as T;
  if (Array.isArray(val)) return val.map(v => redactUnknown(v, true)) as unknown as T;
  if (val && typeof val === 'object') {
    const rec: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      rec[k] = redactUnknown(v, true);
    }
    return rec as unknown as T;
  }
  return val;
}

async function computeGitNumstat(
  workspaceRoot: string,
  startTreeOid: string | null | undefined,
  endTreeOid: string | null | undefined,
): Promise<EvalDiffFileStat[]> {
  if (!startTreeOid || !endTreeOid || startTreeOid === endTreeOid) return [];
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspaceRoot, 'diff', '--numstat', '-z', startTreeOid, endTreeOid],
      { timeout: 10_000, encoding: 'utf8', env: getWorkspaceProbeGitEnv(workspaceRoot) },
    );
    const out: EvalDiffFileStat[] = [];
    for (const entry of stdout.split('\0')) {
      if (!entry) continue;
      const parts = entry.split('\t');
      if (parts.length < 3) continue;
      const addedRaw = parts[0]!;
      const deletedRaw = parts[1]!;
      const filePath = parts.slice(2).join('\t').trim();
      if (!filePath) continue;
      const binary = addedRaw === '-' || deletedRaw === '-';
      out.push({
        path: filePath,
        added: binary ? 0 : Math.max(0, Number(addedRaw) || 0),
        deleted: binary ? 0 : Math.max(0, Number(deletedRaw) || 0),
        binary,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 重建指定 Epic 的双轨全量轨迹与 Eval 评测包。
 */
export async function exportEpicEvalBundle<TStep extends EvalRunStepLike = EvalRunStepLike>(
  deps: ExportEpicEvalDeps<TStep>,
  input: ExportEpicEvalInput,
): Promise<EpicEvalBundle<TStep>> {
  const epic: EpicRecord | null = deps.rolesEpic?.getEpic(input.epicId) ?? null;
  if (!epic) {
    throw new Error(`Epic not found: ${input.epicId}`);
  }
  const redact = input.redactSecrets !== false;
  const projectId = input.projectId ?? 'default';

  const overlapGates = deps.rolesEpic?.listOverlapGates?.(epic.id, input.workspaceRoot) ?? [];
  const rawWorkspaceTrace = deps.codeAnalysis?.getAccessTrace(input.workspaceRoot) ?? [];

  const attempts: EvalAttemptTrajectory<TStep>[] = [];
  const timelineRaw: Array<Omit<EvalTrajectoryEvent, 'seq'>> = [];
  const seenFiles = new Set<string>();
  const countedRoundIds = new Set<string>();
  const countedReviewIds = new Set<string>();
  let totalAddedLines = 0;
  let totalDeletedLines = 0;
  let autoReworkCapHitCount = 0;
  let unknownCallCount = 0;

  let nodesWithAttempts = 0;
  let nodesFirstPass = 0;
  let totalRoundsCount = 0;
  let minAttemptStartMs = Infinity;
  let maxAttemptEndMs = -Infinity;

  for (const node of epic.nodes) {
    const nodeAttempts = node.attempts ?? [];
    if (nodeAttempts.length > 0) {
      nodesWithAttempts += 1;
      if (node.status === 'done' && nodeAttempts.length === 1 && nodeAttempts[0]?.status === 'passed') {
        nodesFirstPass += 1;
      }
    }

    // 每个节点仅查询并计数一次验证链与未知副作用复核，避免多 attempt 重复统计与重复进入时间线。
    const ticketId = node.ticketId ?? `${epic.id.slice(0, 12)}-${node.id}`;
    const nodeChainAll = deps.qualityGate?.listVerificationChain({
      ticketId,
      repoKey: epic.repoKey,
      epicId: epic.id,
      nodeId: node.id,
      workspaceRoot: input.workspaceRoot,
    })?.rounds ?? [];
    const nodeChain = nodeChainAll.filter(r => {
      if (countedRoundIds.has(r.runId)) return false;
      countedRoundIds.add(r.runId);
      return true;
    });

    const nodeUnknownAll = deps.qualityGate?.listUnknownCallReviews({
      ticketId,
      workspaceRoot: input.workspaceRoot,
    }) ?? [];
    const nodeUnknown = nodeUnknownAll.filter(r => {
      if (countedReviewIds.has(r.runId)) return false;
      countedReviewIds.add(r.runId);
      return true;
    });

    totalRoundsCount += nodeChain.length;
    unknownCallCount += nodeUnknown.length;

    for (const round of nodeChain) {
      if (round.stopReason === 'auto_rework_cap_reached') {
        autoReworkCapHitCount += 1;
      }
      timelineRaw.push({
        ts: round.createdAt,
        track: 'control',
        kind: 'verification_round',
        nodeId: node.id,
        runId: round.runId,
        detail: redactUnknown(
          {
            ordinal: round.ordinal,
            verdict: round.verdict,
            k3Effects: round.k3Effects,
            stopReason: round.stopReason,
          },
          redact,
        ),
      });
    }

    const linkedGateRunIds = new Set(nodeAttempts.map(a => a.gateRunId).filter((id): id is string => Boolean(id)));
    const unlinkedChain = nodeChain.filter(r => !linkedGateRunIds.has(r.runId));
    const unlinkedReviews = nodeUnknown.filter(r => !linkedGateRunIds.has(r.runId));

    for (let idx = 0; idx < nodeAttempts.length; idx += 1) {
      const run = nodeAttempts[idx]!;
      const startMs = Date.parse(run.startedAt);
      if (Number.isFinite(startMs)) minAttemptStartMs = Math.min(minAttemptStartMs, startMs);
      const endMs = run.finishedAt ? Date.parse(run.finishedAt) : startMs;
      if (Number.isFinite(endMs)) maxAttemptEndMs = Math.max(maxAttemptEndMs, endMs);

      const startOid = run.startTreeOid ?? null;
      const endOid = run.endTreeOid ?? null;
      const runRoot = node.workspaceRoot ?? input.workspaceRoot;
      const diffFiles = redactUnknown(await computeGitNumstat(runRoot, startOid, endOid), redact);
      for (const df of diffFiles) {
        seenFiles.add(df.path);
        totalAddedLines += df.added;
        totalDeletedLines += df.deleted;
      }

      const rawSteps = deps.getRunSteps?.(run.runId, runRoot, run.sessionId ?? undefined) ?? [];
      const steps = redactUnknown(rawSteps, redact);

      const isLastAttempt = idx === nodeAttempts.length - 1;
      const attemptRounds = [
        ...nodeChain.filter(r => run.gateRunId && r.runId === run.gateRunId),
        ...(isLastAttempt ? unlinkedChain : []),
      ];
      const attemptReviews = [
        ...nodeUnknown.filter(r => run.gateRunId && r.runId === run.gateRunId),
        ...(isLastAttempt ? unlinkedReviews : []),
      ];

      timelineRaw.push({
        ts: run.startedAt,
        track: 'control',
        kind: 'attempt_started',
        nodeId: node.id,
        runId: run.runId,
        detail: { attempt: run.attempt, sessionId: run.sessionId, startTreeOid: startOid },
      });
      for (const step of steps) {
        const stepTs = 'startedAt' in step ? step.startedAt : step.at;
        timelineRaw.push({
          ts: stepTs,
          track: 'runtime',
          kind: `step_${step.kind}`,
          nodeId: node.id,
          runId: run.runId,
          detail: step as unknown as Record<string, unknown>,
        });
      }
      if (run.finishedAt) {
        timelineRaw.push({
          ts: run.finishedAt,
          track: 'env_diff',
          kind: 'attempt_settled',
          nodeId: node.id,
          runId: run.runId,
          detail: {
            status: run.status,
            endTreeOid: endOid,
            diffFileCount: diffFiles.length,
          },
        });
      }

      attempts.push({
        nodeId: node.id,
        nodeTitle: redact ? redactSecretText(node.title) : node.title,
        ...(node.moduleId ? { moduleId: node.moduleId } : {}),
        runId: run.runId,
        attempt: run.attempt,
        sessionId: run.sessionId,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        startTreeOid: startOid,
        endTreeOid: endOid,
        diffFiles,
        steps,
        verificationRounds: redactUnknown(attemptRounds, redact),
        unknownReviews: redactUnknown(attemptReviews, redact),
        ...(run.summary !== undefined ? { summary: redact ? redactSecretText(run.summary) : run.summary } : {}),
      });
    }
  }

  // 当 Epic 存在明确执行窗口时按时间窗过滤读写轨迹，避免同一工作区内其他 Epic 的历史活动混入导出。
  const windowedTrace =
    Number.isFinite(minAttemptStartMs) && Number.isFinite(maxAttemptEndMs)
      ? rawWorkspaceTrace.filter(ev => {
          const evMs = Date.parse(ev.ts);
          if (!Number.isFinite(evMs)) return true;
          return evMs >= minAttemptStartMs - 1000 && evMs <= maxAttemptEndMs + 1000;
        })
      : rawWorkspaceTrace;
  const accessTrace = redactUnknown(windowedTrace, redact);

  for (const ev of accessTrace) {
    timelineRaw.push({
      ts: ev.ts,
      track: ev.kind === 'shell_diff' ? 'env_diff' : 'runtime',
      kind: `file_${ev.kind}`,
      detail: { path: ev.path, toolName: ev.toolName },
    });
  }

  for (const gate of overlapGates) {
    timelineRaw.push({
      ts: gate.createdAt,
      track: 'control',
      kind: 'overlap_gate_opened',
      nodeId: gate.candidateNodeId,
      detail: { gateId: gate.gateId, conflictingNodeIds: gate.conflictingNodeIds, status: gate.status },
    });
  }

  timelineRaw.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const timeline: EvalTrajectoryEvent[] = timelineRaw.map((ev, idx) => ({
    seq: idx + 1,
    ...ev,
  }));

  let architectureDiff: unknown | null = null;
  if (deps.workbenchGraph && epic.baseArchSnapshotId) {
    try {
      architectureDiff = await deps.workbenchGraph.compareArchitecture(input.workspaceRoot, {
        persistSnapshot: false,
      });
    } catch {
      architectureDiff = null;
    }
  }

  const readEvents = accessTrace.filter(e => e.kind === 'read').length;
  const writeEvents = accessTrace.filter(e => e.kind === 'write').length;
  const shellDiffEvents = accessTrace.filter(e => e.kind === 'shell_diff').length;

  const metrics: EpicEvalMetrics = {
    totalNodes: epic.nodes.length,
    doneNodes: epic.nodes.filter(n => n.status === 'done').length,
    blockedNodes: epic.nodes.filter(n => n.status === 'blocked' || n.status === 'awaiting_decision').length,
    totalAttempts: attempts.length,
    firstPassRate: nodesWithAttempts > 0 ? Number((nodesFirstPass / nodesWithAttempts).toFixed(4)) : 0,
    avgReworkRounds: attempts.length > 0 ? Number((totalRoundsCount / attempts.length).toFixed(2)) : 0,
    readEvents,
    writeEvents,
    shellDiffEvents,
    readToWriteRatio: writeEvents > 0 ? Number((readEvents / writeEvents).toFixed(2)) : readEvents,
    unknownCallCount,
    overlapGateCount: overlapGates.length,
    autoReworkCapHitCount,
    changedFileCount: seenFiles.size,
    totalAddedLines,
    totalDeletedLines,
  };

  const multiAttemptNodes = [
    ...new Set(attempts.filter(a => a.attempt > 1 || a.verificationRounds.some(r => r.verdict !== 'pass')).map(a => a.nodeId)),
  ];
  const skillCandidates = extractSkillCandidatesFromEvidence({
    epicId: epic.id,
    multiAttemptNodeIds: multiAttemptNodes,
    autoReworkCapHitCount,
    unknownCallCount,
    activeOrAttemptedNodeIds: epic.nodes.filter(n => (n.attempts ?? []).length > 0).map(n => n.id),
    overlapGateNodeIds: overlapGates.map(g => g.candidateNodeId),
    overlapGateCount: overlapGates.length,
    redact,
  });

  const safeWorkspaceRoot = redact
    ? (path.basename(path.resolve(input.workspaceRoot)) || '<workspace>')
    : input.workspaceRoot;

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    projectId,
    workspaceRoot: safeWorkspaceRoot,
    epic: {
      id: epic.id,
      title: redact ? redactSecretText(epic.title) : epic.title,
      status: epic.status,
      mode: epic.mode,
      baseCommitOid: epic.baseCommitOid ?? null,
      baseArchSnapshotId: epic.baseArchSnapshotId ?? null,
    },
    metrics,
    attempts,
    overlapGates: redactUnknown(overlapGates, redact),
    accessTrace,
    architectureDiff: redactUnknown(architectureDiff, redact),
    timeline,
    skillCandidates,
  };
}

/** 将 Eval Bundle 序列化为标准 JSONL（逐条输出元信息、时间线事件、指标与技能候选）。 */
export function formatEvalBundleJsonl<TStep extends EvalRunStepLike = EvalRunStepLike>(
  bundle: EpicEvalBundle<TStep>,
): string {
  const lines: string[] = [];
  lines.push(JSON.stringify({ recordType: 'header', version: bundle.version, exportedAt: bundle.exportedAt, projectId: bundle.projectId, epic: bundle.epic }));
  for (const ev of bundle.timeline) {
    lines.push(JSON.stringify({ recordType: 'event', ...ev }));
  }
  for (const cand of bundle.skillCandidates) {
    lines.push(JSON.stringify({ recordType: 'skill_candidate', ...cand }));
  }
  lines.push(JSON.stringify({ recordType: 'metrics', metrics: bundle.metrics }));
  return lines.join('\n') + '\n';
}
