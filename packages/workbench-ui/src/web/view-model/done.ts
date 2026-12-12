/**
 * E3-DONE §2.2: the Done board's one read adapter. Its input is the route values
 * `readDone` read in order (task graph, completion policy, verification round,
 * change scope, the per-Task actual files, uncommitted file states, Runs,
 * continuation briefs and activity); its output is `DoneData`, the five
 * delivery sections plus the card and the composer's data. It touches no DOM,
 * no network and no `src/app`; words and formats reuse the TaskMap/Member
 * tables instead of a second copy.
 *
 * `deliveryState` is chosen by the read order (`no_plan`/`no_gate`/`no_round`/
 * `many_gates`/`ready`), never guessed from `delivery === null` (§2.2).
 */
import type { ArchitectureChangeScopeV1 } from '@dsh-workbench/workbench-contracts/architecture-search';
import type { ArtifactRef } from '@dsh-workbench/workbench-contracts/artifact';
import type { ContinuationBriefV1 } from '@dsh-workbench/workbench-contracts/continuation-brief';
import type { EvidenceOutcome } from '@dsh-workbench/workbench-contracts/evidence';
import type { GoalDeliveryAcceptanceV1 } from '@dsh-workbench/workbench-contracts/goal-delivery';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { GoalRef } from '@dsh-workbench/workbench-contracts/ledger';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { TaskExecutionRecord } from '@dsh-workbench/workbench-contracts/execution-read';
import type { TaskRow } from '@dsh-workbench/workbench-contracts/task-graph';
import type { UncommittedFileListV1, UncommittedFileV1 } from '@dsh-workbench/workbench-contracts/workspace-files';
import type { CheckHostActor, RoundCheckIncompleteCause } from '@dsh-workbench/workbench-contracts/verification';
import { asText } from './values.js';
import { goalHref, type NavData } from './nav.js';
import { AUTONOMY_TEXT, autonomyChoicesOf, FOLLOW_UP_RECEIPT, goalTaskIdsOf, taskProgressOf } from './goals.js';
import type { AuxPanelData } from './aux-panel.js';
import { splitWorkspacePath } from '@dsh-workbench/workbench-contracts/workspace-path';
import { briefRowsOf } from './member.js';
import { INCOMPLETE_CAUSE_WORD, WITNESS_CHECK_WORD } from './chain.js';
import { fmtCount, goalTitleOf, idNamesOf, shortIdOf, type TextPart } from './text.js';
import {
  CHECK_RESULT_WORD, requirementWordOf, FAILURE_CLASS_WORD, goalDisplayState, localShortAt, reworkLines, taskStateOfRow,
} from './task-map.js';

/** The `verification/round` projection this page reads (§2.3): the delivery's
 * requirements/obligations/summary and each check's report/executor. The route
 * value's other fields stay at the boundary. */
export type DoneRequirementState = 'pass' | 'fail' | 'inconclusive' | 'pending' | 'missing';
export type DoneRoundRead = {
  delivery: {
    obligations: { obligationId: string; title: string; requirementLevel: string; taskIds: string[] }[];
    requirements: {
      obligationId: string; obligationTitle: string; requirementId: string; requirementLevel: string;
      kind: string; description: string; state: DoneRequirementState;
      checks: {
        roundOrdinal: number; checkId: string; outcome: EvidenceOutcome | null;
        incompleteCause: string | null; reportRef: ArtifactRef | null;
        /** Null for the platform witness check (B06). */
        executor: CheckHostActor; command: string | null;
      }[];
    }[];
    summary: {
      obligations: number; requirements: number; pass: number; fail: number;
      inconclusive: number; pending: number; missing: number; rounds: number;
    };
  };
};
/** `completion-policies/read`'s one note field (§2.5). */
export type DonePolicyRead = {
  policy: { content: { requirementKinds: string[]; minimumRequiredRequirementsPerObligation: number } };
};
/** `activity/runs`'s one reading this page sums (§2.9). */
export type DoneRunActivity = {
  runRef: RunRef;
  status: 'counted' | 'not_entered' | 'in_progress' | 'unknown';
  readings: { usage: { tokens: number | null; complete: boolean } };
};

/** `goals/delivery`'s fields this page reads (K2). The route's value is
 * `GoalDeliveryReadV1`; `src/ui` declares only what it draws. */
export type DoneDeliveryRead = {
  goal: {
    revision: number;
    workspaceRef: { projectId: string; workspaceId: string };
    settings: { autonomy: string };
    objective: string;
  };
  phaseRevision: number | null;
  acceptance: GoalDeliveryAcceptanceV1 | null;
  /** Each row's `review` is the `TaskNodeCommitV1` record; its own `review.kind` is the fact. */
  nodes: { review: { review: { kind: 'committed' | 'acknowledged' } } | null }[];
  secretary: SessionRef | null;
};

/** The card's three writes' facts, all from the one `goals/delivery` read; the
 * scope is the Goal's own workspace (K2/K3, ruling 9). `null` when the read
 * failed, so a stale revision never becomes the next write's pin. */
export type DoneDeliveryWrite = {
  goalRef: GoalRef;
  goalRevision: number;
  phaseRevision: number;
  secretary: SessionRef | null;
  scope: CoreScope;
  goalOrdinal: number | null;
  goalName: string;
};

export type DoneBlank = 'no_goal' | 'no_completed_goal' | null;
export type DoneDeliveryState = 'no_plan' | 'no_gate' | 'no_round' | 'many_gates' | 'ready';

/** Who ran a check; the person is 你, as everywhere on the pages. */
const CHECK_ACTOR_WORD: Record<string, string> = { human: '你', system: '系统' };

export type DoneRequirement = {
  key: string;
  req: string;
  gate: string;
  check: string;
  who: string;
  report: string;
  reportRef: ArtifactRef | null;
  /** The command of the check whose report `reportRef` is (the report names only the check id); null for the witness. */
  reportCommand: string | null;
  state: DoneRequirementState;
  /** §2.5's word, square and text classes; the state word table lives here, not in the page. */
  word: string;
  sq: string;
  tx: string;
  /** Each check once (first seen first), its command and its result in every round it ran. */
  checks: DoneCheck[];
  /** The rounds' results, each distinct line once. */
  rounds: DoneRoundResult[];
  taskIds: string[];
};
export type DoneRoundResult = { n: number; outcome: EvidenceOutcome | null; word: string; why: string; tx: string };
/** One check of a requirement: its command (`code`: a real command, mono) and its results by round. */
export type DoneCheck = { checkId: string; command: string; code: boolean; results: DoneRoundResult[] };

export type DoneFileRow = {
  key: string;
  /** The canonical path `architecture/change-scope` gave (a non-main workspace's is prefixed). */
  path: string;
  /** The main workspace's plain path when this file has a module (`file.moduleRef`), so
   * the architecture map can select it; `null` for another workspace or no module. */
  archPath: string | null;
  rel: string;
  certainty: 'definite' | 'possible';
  state: 'uncommitted' | 'clean' | 'unknown';
  add: number | null;
  del: number | null;
  /** §2.6: the Tasks that changed this path, with the TaskMap state code the
   * page's own `sqAt` turns into a square. */
  tasks: { taskId: string; name: string; state: string }[];
};

export type DoneFilesSection = {
  n: number;
  countText: string;
  add: number | null;
  del: number | null;
  groups: {
    name: string; path: string; hasPath: boolean; add: number | null; del: number | null; files: DoneFileRow[];
  }[];
  partial: boolean;
  note: string;
};

export type DoneTodoSection = {
  sum: string;
  later: { taskId: string; name: string; phase: string }[];
  /** K8: what the platform did with commits and pushes, from `goals/delivery`. */
  commit: string;
};

export type DoneReworkSection = {
  sum: string;
  rows: {
    key: string; taskId: string; name: string; kind: 'rework' | 'cont'; state: string;
    failureClass: string; lines: TextPart[][]; sum: string;
  }[];
  autoNote: string;
};

export type DoneUsageSection = {
  sum: string;
  rows: { who: string; tokens: number; complete: boolean }[];
  totalTokens: number;
  note: string;
  /** The new page's head and note (ruling 9): only the connected token sum, without the unconnected requests and time. */
  wired: { sum: string; note: string };
};

export type DoneDelivery = {
  goalId: string;
  title: string;
  acc: { sum: string; reqs: DoneRequirement[]; note: string };
  files: DoneFilesSection;
  todo: DoneTodoSection;
  rework: DoneReworkSection;
  usage: DoneUsageSection;
};

export type DoneDeliveryCard = {
  key: 'delivery';
  level: '请知悉' | '已确认';
  title: string;
  line: string;
  path: string;
  facts: { k: string; v: string }[];
  hasFacts: boolean;
  /** §2.10/N43: the composer's prefill, built here so the page never parses `path`. */
  askRef: string;
  /** K1: the current completion already has its acceptance record. */
  acked: boolean;
  /** K1/K2: `off` and `tip` are the read's own answer, never the page's guess. */
  actions: { key: 'review' | 'problem'; label: string; off: boolean; tip: string }[];
  primary: { key: 'ack'; label: '知道了' | '已确认'; off: boolean };
  primaryTip: string;
};

export type DoneData = {
  nav: NavData;
  autonomy: string;
  autonomyTip: string;
  problemReceipt: string;
  /** C1: the right panel's current tab read (`readPageAux`), `null` when closed. */
  aux: AuxPanelData | null;
  /** C3: the main workspace's paths this Goal changed, for the architecture map's 当前工作. */
  archChanged: string[];
  /** C2: the Tasks the task map draws (`goalTaskIdsOf`). */
  mapTaskIds: string[];
  inboxRows: { href: string; title: string; sq: string; name: string; n: string }[];
  blank: DoneBlank;
  delivery: DoneDelivery | null;
  deliveryState: DoneDeliveryState;
  card: DoneDeliveryCard | null;
  /** K2: the three card writes' facts; null when the delivery read failed. */
  deliveryWrite: DoneDeliveryWrite | null;
  reports: Record<string, string>;
  reportError: string | null;
  /** §2.7 A07 (F5): the one `taskProgressOf` rule Goals and Main draw. The
   * board's inline logic cannot call a TS function, so the result rides here. */
  progress: { done: number; total: number };
};

/** The route values `readDone` read, in §2.2's order. */
export type DoneSource = {
  nav: NavData;
  /** C1: the right panel's current tab read; `null` when the panel is closed. */
  aux: AuxPanelData | null;
  deliveryState: DoneDeliveryState;
  round: DoneRoundRead | null;
  policy: DonePolicyRead | null;
  changeScope: ArchitectureChangeScopeV1;
  /** A Task's actual files (`graph/detail.summary.task.actualFiles`), by taskId. */
  taskFiles: Record<string, string[]>;
  taskFilesIncomplete: boolean;
  /** `files/uncommitted` for the shown paths; `null` is the ruled "numbers only". */
  files: UncommittedFileListV1 | null;
  runs: TaskExecutionRecord[];
  /** A continuing Run's brief; `null` is "no continuation brief". */
  briefs: Record<string, ContinuationBriefV1 | null>;
  activity: DoneRunActivity[];
  /** K2: the one `goals/delivery` read of a completed Goal; `null` is "not read
   * or failed", with `deliveryError` naming a failure. */
  delivery: DoneDeliveryRead | null;
  deliveryError: string | null;
  reports: Record<string, string>;
  reportError: string | null;
};

const NO_CHECK = '—';
const NO_REPORT = '—';

/** §2.5's state words, squares and text classes. The three result words are
 * `CHECK_RESULT_WORD`'s; only `pending` and `missing` are new here (§2.3). */
const REQUIREMENT_VIEW: Record<DoneRequirementState, [string, string, string]> = {
  pass: [requirementWordOf('pass'), 'sq z10 s-satisfied', 'tx-satisfied'],
  fail: [requirementWordOf('fail'), 'sq z10 s-failed', 'tx-failed'],
  inconclusive: [requirementWordOf('inconclusive'), 'sq z10 s-blocked', 'tx-blocked'],
  pending: [requirementWordOf('pending'), 'sq z10 s-pending', ''],
  missing: [requirementWordOf('missing'), 'sq z10 s-idle', ''],
};

function digestShort(ref: ArtifactRef | null): string {
  return ref === null ? NO_REPORT : shortIdOf(ref.digest);
}

function doneTaskTitle(row: TaskRow): string {
  return asText(row.definition.title);
}

function requirementsOf(round: DoneRoundRead): DoneRequirement[] {
  const taskIdsOf = new Map<string, string[]>();
  for (const obligation of round.delivery.obligations) taskIdsOf.set(obligation.obligationId, obligation.taskIds);
  return round.delivery.requirements.map((requirement) => {
    const first = requirement.checks[0] ?? null;
    const reported = requirement.checks.find((check) => check.reportRef !== null) ?? null;
    const firstReport = reported?.reportRef ?? null;
    const view = REQUIREMENT_VIEW[requirement.state];
    const resultOf = (check: (typeof requirement.checks)[number]): DoneRoundResult => ({
      n: check.roundOrdinal,
      outcome: check.outcome,
      word: check.outcome === null ? '' : CHECK_RESULT_WORD[check.outcome] ?? check.outcome,
      why: check.incompleteCause === null ? '' : '：' + (INCOMPLETE_CAUSE_WORD[check.incompleteCause as RoundCheckIncompleteCause] ?? check.incompleteCause),
      tx: check.outcome === 'PASS' ? 'tx-satisfied' : check.outcome === 'FAIL' ? 'tx-failed'
        : check.outcome === null ? '' : 'tx-blocked',
    });
    const checks = new Map<string, DoneCheck>();
    for (const check of requirement.checks) {
      const seen = checks.get(check.checkId)
        ?? { checkId: check.checkId, command: check.command ?? WITNESS_CHECK_WORD, code: check.command !== null, results: [] };
      seen.results.push(resultOf(check));
      checks.set(check.checkId, seen);
    }
    const lines = new Map(requirement.checks.map(resultOf).map((result) => [String(result.n) + result.word + result.why, result]));
    return {
      key: requirement.obligationId + '/' + requirement.requirementId,
      req: requirement.description,
      gate: requirement.obligationTitle,
      /* one check: its command; several: how many (each writes its own under 检查) */
      check: first === null ? NO_CHECK : checks.size > 1 ? String(checks.size) + ' 条检查' : first.command ?? WITNESS_CHECK_WORD,
      who: first === null ? NO_CHECK : CHECK_ACTOR_WORD[first.executor.kind] ?? first.executor.kind,
      report: digestShort(firstReport),
      reportRef: firstReport,
      reportCommand: reported?.command ?? null,
      state: requirement.state,
      word: view[0],
      sq: view[1],
      tx: view[2],
      checks: [...checks.values()],
      rounds: [...lines.values()],
      taskIds: taskIdsOf.get(requirement.obligationId) ?? [],
    };
  });
}

function accSumOf(state: DoneDeliveryState, round: DoneRoundRead | null): string {
  /* §0.4: the blank sentence already says there is no plan; the section head stays empty. */
  if (state === 'no_plan') return '';
  if (state === 'many_gates') return '有多个验收关口，还没接通';
  if (state === 'no_gate' || state === 'no_round' || round === null) return '还没有验收轮次';
  const summary = round.delivery.summary;
  if (summary.requirements === 0) return '还没有验收要求';
  return String(summary.pass) + '/' + String(summary.requirements) + ' 通过 · 验收检查 ' + String(summary.rounds) + ' 轮';
}

function policyNote(policy: DonePolicyRead | null): string {
  if (policy === null) return '';
  const content = policy.policy.content;
  return '这份策略认 ' + String(content.requirementKinds.length) + ' 类要求；每个必需义务至少 '
    + String(content.minimumRequiredRequirementsPerObligation) + ' 个必需检查';
}

function uncommittedAt(files: UncommittedFileListV1 | null, path: string): UncommittedFileV1 | null {
  if (files === null || files.repository !== 'git') return null;
  return files.files.find((row) => row.path === path) ?? null;
}

function filesSectionOf(source: DoneSource): DoneFilesSection {
  const scopePath = source.nav.scope === null ? '' : source.nav.scope.workspaceId;
  const taskRowsOfPath = new Map<string, TaskRow[]>();
  for (const row of source.nav.tasks?.tasks ?? []) {
    for (const path of source.taskFiles[row.ref.taskId] ?? []) {
      const list = taskRowsOfPath.get(path) ?? [];
      list.push(row);
      taskRowsOfPath.set(path, list);
    }
  }
  const groups = new Map<string, { name: string; path: string; files: DoneFileRow[] }>();
  let addTotal: number | null = 0;
  let delTotal: number | null = 0;
  for (const file of source.changeScope.files) {
    const found = uncommittedAt(source.files, file.path);
    const state: DoneFileRow['state'] = found === null ? 'unknown'
      : found.state === 'uncommitted' ? 'uncommitted' : found.state;
    const lines = found !== null && found.state === 'uncommitted' ? found.lines : null;
    const add = lines === null ? null : lines.added;
    const del = lines === null ? null : lines.deleted;
    addTotal = addTotal === null || add === null ? null : addTotal + add;
    delTotal = delTotal === null || del === null ? null : delTotal + del;
    const row: DoneFileRow = {
      key: scopePath + '/' + file.path,
      path: file.path,
      archPath: file.moduleRef !== null && splitWorkspacePath(file.path).workspaceId === null ? file.path : null,
      rel: file.path + (file.certainty === 'possible' ? '（可能）' : ''),
      certainty: file.certainty,
      state,
      add,
      del,
      tasks: (taskRowsOfPath.get(file.path) ?? []).map((row) => ({
        taskId: row.ref.taskId, name: doneTaskTitle(row), state: taskStateOfRow(row) ?? 'cancelled',
      })),
    };
    const moduleId = file.moduleRef === null ? null : file.moduleRef.moduleId;
    const name = moduleId === null ? '未归属模块' : moduleId;
    const group = groups.get(name) ?? { name, path: '', files: [] };
    group.files.push(row);
    groups.set(name, group);
  }
  const groupRows = [...groups.values()].map((group) => {
    const add = group.files.every((file) => file.add !== null) ? group.files.reduce((sum, file) => sum + (file.add ?? 0), 0) : null;
    const del = group.files.every((file) => file.del !== null) ? group.files.reduce((sum, file) => sum + (file.del ?? 0), 0) : null;
    return { name: group.name, path: group.path, hasPath: false, add, del, files: group.files };
  });
  const empty = source.changeScope.files.length === 0;
  const note = empty ? '没有改动的文件'
    : '对照工作区，不是交付基线' + (source.taskFilesIncomplete ? '；可能不全' : '');
  return {
    n: source.changeScope.counts.files,
    countText: (source.changeScope.complete ? '' : '至少 ') + String(source.changeScope.counts.files) + ' 个文件',
    add: empty ? null : addTotal,
    del: empty ? null : delTotal,
    groups: groupRows,
    partial: true,
    note,
  };
}

function todoSectionOf(source: DoneSource, tasks: readonly TaskRow[]): DoneTodoSection {
  const later = tasks.filter((row) => row.definition.taskKind === 'work').map((row) => {
    const state = taskStateOfRow(row);
    if (state !== 'future' && state !== 'deferred') return null;
    return { taskId: row.ref.taskId, name: doneTaskTitle(row) + (state === 'deferred' ? '（已延后）' : ''), phase: state };
  }).filter((row): row is { taskId: string; name: string; phase: string } => row !== null);
  return { sum: '以后再做 ' + String(later.length) + ' 项', later, commit: commitTextOf(source) };
}

/** K8/ruling 10: the delivery's own node rows say what was committed. A cancelled
 * Goal says so; a completed Goal whose delivery read failed says so. */
function commitTextOf(source: DoneSource): string {
  const phase = source.nav.selectedDisplay?.phase;
  if (phase === 'CANCELLED') return '目标已取消';
  if (phase !== 'COMPLETED') return '目标还没完成';
  const delivery = source.delivery;
  if (delivery === null) return '交付暂时读不到';
  const committed = delivery.nodes.filter((node) => node.review?.review.kind === 'committed').length;
  if (committed > 0) return '平台已为 ' + String(committed) + ' 个任务提交，没有推送';
  if (delivery.goal.settings.autonomy === 'after_plan_confirmation') return '方案确认后自动的目标，平台不替你提交；没有推送';
  return '没有节点需要提交；没有推送';
}

function reworkSectionOf(source: DoneSource, tasks: readonly TaskRow[]): DoneReworkSection {
  const rows: DoneReworkSection['rows'] = [];
  let entries = 0;
  let automatic = 0;
  const taskIds: string[] = [];
  const names = idNamesOf(source.nav);
  for (const row of tasks) {
    const state = taskStateOfRow(row);
    const reworks = row.rework?.entries ?? [];
    if (reworks.length > 0) {
      taskIds.push(row.ref.taskId);
      entries += reworks.length;
      const lines = reworkLines(row.rework, names);
      reworks.forEach((entry, index) => {
        if (entry.automatic) automatic += 1;
        rows.push({
          key: row.ref.taskId + ':rework:' + String(index),
          taskId: row.ref.taskId,
          name: doneTaskTitle(row),
          kind: 'rework',
          state: state ?? 'cancelled',
          failureClass: FAILURE_CLASS_WORD[entry.failureClass] ?? entry.failureClass,
          lines: [lines[index] ?? []],
          sum: '第 ' + String(row.attemptOrdinal ?? '—') + ' 次尝试' + (state === 'satisfied' ? '通过' : ''),
        });
      });
    }
    const run = row.execution;
    const brief = run === null ? null : source.briefs[run.runId] ?? null;
    if (run !== null && brief !== null && brief.mode === 'resume_after_interruption') {
      rows.push({
        key: row.ref.taskId + ':cont',
        taskId: row.ref.taskId,
        name: doneTaskTitle(row),
        kind: 'cont',
        state: state ?? 'cancelled',
        failureClass: FAILURE_CLASS_WORD[brief.failureClass] ?? brief.failureClass,
        lines: briefRowsOf(brief).map((entry) => [{ text: entry.k + '：' + entry.v }]),
        sum: '接续 1 次',
      });
    }
  }
  const cont = rows.filter((row) => row.kind === 'cont').length;
  return {
    sum: '返工 ' + String(taskIds.length) + ' 个任务，共 ' + String(entries) + ' 次 · 接续 ' + String(cont) + ' 次',
    rows,
    autoNote: automatic === 0 ? '没有自动返工' : '另有 ' + String(automatic) + ' 次自动返工',
  };
}

export function usageSectionOf(source: Pick<DoneSource, 'activity' | 'runs'>): DoneUsageSection {
  const roleOfRun = new Map<string, string>();
  for (const record of source.runs) roleOfRun.set(record.run.ref.runId, record.run.roleBinding.templateId);
  const byRole = new Map<string, { tokens: number; complete: boolean }>();
  let counted = 0;
  let uncounted = 0;
  const seen = new Set<string>();
  for (const view of source.activity) {
    if (seen.has(view.runRef.runId)) continue;
    seen.add(view.runRef.runId);
    if (view.status !== 'counted' || view.readings.usage.tokens === null) { uncounted += 1; continue; }
    counted += 1;
    const role = roleOfRun.get(view.runRef.runId);
    const who = role === 'worker' ? '执行者' : role ?? '未知角色';
    const tokens = view.readings.usage.tokens;
    const previous = byRole.get(who) ?? { tokens: 0, complete: true };
    byRole.set(who, {
      tokens: previous.tokens + (tokens ?? 0),
      complete: previous.complete && tokens !== null && view.readings.usage.complete,
    });
  }
  const rows = [...byRole.entries()].map(([who, reading]) => ({
    who, tokens: reading.tokens, complete: reading.complete,
  }));
  const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
  const counts = [counted === 0 ? '暂无执行用量数据' : '', uncounted > 0 ? String(uncounted) + ' 次执行未上报用量' : ''].filter((part) => part !== '');
  const note = [...counts, '请求数和工作时长没有读口，还没接通'].join('；');
  const tokens = !counted ? '未上报' : fmtCount(totalTokens) + ' token' + (uncounted || rows.some((r) => !r.complete) ? '（部分上报）' : '');
  return { sum: '模型请求 — · ' + tokens, rows, totalTokens, note, wired: { sum: tokens, note: counts.join('；') } };
}

function doneDelivery(source: DoneSource): DoneDelivery | null {
  const nav = source.nav;
  const goal = nav.goals.find((row) => row.goalId === nav.selectedGoalId) ?? null;
  if (goal === null) return null;
  const ordinal = goal.ordinal;
  const title = '交付' + (ordinal === null ? '' : ' · 目标 ' + String(ordinal));
  const round = source.round;
  const reqs = round === null ? [] : requirementsOf(round);
  return {
    goalId: goal.goalId,
    title,
    acc: { sum: accSumOf(source.deliveryState, round), reqs, note: policyNote(source.policy) },
    files: filesSectionOf(source),
    todo: todoSectionOf(source, nav.tasks?.tasks ?? []),
    rework: reworkSectionOf(source, nav.tasks?.tasks ?? []),
    usage: usageSectionOf(source),
  };
}

/** K2: the write facts come from the one `goals/delivery` read and the Goal
 * row the page shows; a failed read leaves `null` so no stale pin is reused. */
function deliveryWriteOf(source: DoneSource, goalId: string | null, ordinal: number | null): DoneDeliveryWrite | null {
  const delivery = source.delivery;
  const scope = source.nav.scope;
  if (delivery === null || delivery.phaseRevision === null || scope === null || goalId === null) return null;
  return {
    goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId },
    goalRevision: delivery.goal.revision,
    phaseRevision: delivery.phaseRevision,
    secretary: delivery.secretary,
    scope: { projectId: delivery.goal.workspaceRef.projectId, workspaceId: delivery.goal.workspaceRef.workspaceId },
    goalOrdinal: ordinal,
    goalName: goalTitleOf(delivery.goal.objective),
  };
}

/** K1: the card is 请知悉 (nothing waits on it), its three actions come from
 * the delivery read, and "知道了" is not a review (121-45). */
function doneCard(source: DoneSource, delivery: DoneDelivery | null, ordinal: number | null): DoneDeliveryCard | null {
  const phase = source.nav.selectedDisplay?.phase ?? '';
  if (phase !== 'COMPLETED' || delivery === null) return null;
  const number = ordinal === null ? '' : ' ' + String(ordinal);
  const acceptance = source.delivery?.acceptance ?? null;
  const errorTip = source.deliveryError ?? '';
  const secretaryTip = source.delivery?.secretary === null ? '这个工作区还没有秘书，发不出去' : '';
  const facts = [{ k: '现在', v: goalDisplayState('COMPLETED').word }];
  if (acceptance !== null) {
    facts.push({ k: '确认', v: localShortAt(acceptance.acceptedAt) + ' 你点了“知道了”，这不等于审查过' });
  }
  const lines = [
    acceptance ? '这次交付已经确认过。' : '知道了：记下你看过这次交付，这不等于审查过。',
    '我要审查：请秘书审查实现、改动和规格是否一致，回答在秘书的工作线里。',
    '有问题：说说哪里不对。目标已经完成，秘书会先请你确认一个接续的新目标。',
  ];
  if (errorTip !== '') lines.push('现在点不了：交付暂时读不到。');
  else if (secretaryTip !== '') lines.push('现在发不出去：这个工作区还没有秘书。');
  return {
    key: 'delivery',
    level: acceptance ? '已确认' : '请知悉',
    title: '交付：目标' + number,
    line: lines.join('\n'),
    path: '目标' + number + ' / 交付',
    facts,
    hasFacts: true,
    askRef: ordinal === null ? '交付' : '目标 ' + String(ordinal) + ' 的交付',
    acked: acceptance !== null,
    actions: [
      { key: 'review', label: '我要审查', off: errorTip !== '' || secretaryTip !== '', tip: errorTip || secretaryTip },
      { key: 'problem', label: '有问题', off: errorTip !== '' || secretaryTip !== '', tip: errorTip || secretaryTip },
    ],
    primary: { key: 'ack', label: acceptance ? '已确认' : '知道了', off: errorTip !== '' || acceptance !== null },
    primaryTip: errorTip || (acceptance !== null ? '已经确认过这次交付' : ''),
  };
}

/** The inbox's two rows are links into the main conversation, never a second
 * queue read (§2.12/M4). The counts are written even at 0. */
function inboxRowsOf(nav: NavData): DoneData['inboxRows'] {
  const href = goalHref('Main.dc.html', nav.selectedGoalId);
  return [
    { href, title: '在主对话里处理', sq: 'sq z10 s-decide', name: '需要你决定', n: nav.inbox.decideText },
    { href, title: '在主对话里查看', sq: 'sq z10 s-waiting', name: '请知悉', n: nav.inbox.noticeText },
  ];
}

/** The one conversion of this package. `nav` is `readNav`'s chrome read; every
 * other field is a route value or a fold over one (§2.2). */
export function adaptDone(source: DoneSource): DoneData {
  const nav = source.nav;
  const delivery = nav.selectedGoalId === null ? null : doneDelivery(source);
  const goal = nav.goals.find((row) => row.goalId === nav.selectedGoalId) ?? null;
  const blank: DoneBlank = nav.selectedGoalId !== null ? null
    : nav.goals.length === 0 ? 'no_goal' : 'no_completed_goal';
  return {
    nav,
    autonomy: goal ? AUTONOMY_TEXT[goal.autonomy] : '',
    autonomyTip: goal ? autonomyChoicesOf(goal.autonomy).find((choice) => choice.on)?.desc ?? '' : '',
    problemReceipt: FOLLOW_UP_RECEIPT,
    aux: source.aux,
    archChanged: source.changeScope.files
      .map((file) => splitWorkspacePath(file.path))
      .filter((file) => file.workspaceId === null)
      .map((file) => file.path),
    mapTaskIds: goalTaskIdsOf(nav.tasks),
    inboxRows: inboxRowsOf(nav),
    blank,
    delivery,
    deliveryState: source.deliveryState,
    card: doneCard(source, delivery, goal === null ? null : goal.ordinal),
    deliveryWrite: deliveryWriteOf(source, nav.selectedGoalId, goal === null ? null : goal.ordinal),
    reports: source.reports,
    reportError: source.reportError,
    progress: taskProgressOf(nav.tasks),
  };
}
