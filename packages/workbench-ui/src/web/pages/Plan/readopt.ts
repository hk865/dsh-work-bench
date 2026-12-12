/**
 * Plan 页自动再采用的纯判定逻辑（P0 反馈死循环修复）。
 *
 * 只有「结构化任务列表已经加载、且受影响任务都不在 running」时才允许自动再采用；
 * 同一个 `(goalId, proposalId, proposalRevision, taskStateSignature)` 指纹最多自动重试
 * 一次。这里维护的是「已尝试过的指纹集合」而不是单个字符串：任务状态 `A → B → A`
 * 回摆时，回到 A 不会因为上一次只记了 B 而再次自动触发。集合用尽后页面进入
 * `manual_retry`，此时「采用 / 手动重试」按钮必须重新开放。
 *
 * 自动重试与手动重试共用同一个在途守卫（`createAdoptLock`），避免两边并发写入。
 * 这里不依赖 DOM 或网络，便于单测。
 */
import type { TaskGraph } from '@dsh-workbench/workbench-contracts/task-graph';
import type { PlanProposalShape } from '../../view-model/plan.js';

export type AffectedRow = { ref: string };
export type TaskStateRead = TaskGraph | null | undefined;

/** 计划卡底部的结构化等待状态：只有 `waiting` / `readopting`（以及在途）禁用按钮。 */
export type AdoptStatus = 'idle' | 'waiting' | 'readopting' | 'manual_retry';

export type AutoReadoptInput = {
  goalId: string | null;
  proposal: PlanProposalShape | null;
  /** 受影响的任务行（`PlanDoc.delta`）。 */
  affected: readonly AffectedRow[];
  tasks: TaskStateRead;
  /** 已经自动尝试过的指纹集合；空集表示还没试过。 */
  attempted: ReadonlySet<string>;
  inFlight: boolean;
};

export type AutoReadoptDecision =
  | { kind: 'readopt'; fingerprint: string }
  | { kind: 'skip'; reason: 'missing-context' | 'in-flight' | 'tasks-unloaded' | 'affected-running' | 'already-attempted' };

/** 受影响任务中仍在 running 的行；任务列表未加载时返回空（加载态由调用方先判断）。 */
export function affectedRunningRows(tasks: TaskStateRead, affected: readonly AffectedRow[]): AffectedRow[] {
  if (tasks === null || tasks === undefined) return [];
  return affected.filter((row) =>
    tasks.tasks.find((task) => task.definition.taskId === row.ref)?.effectivePhase === 'running');
}

/** 受影响任务的状态签名：任务 id + effectivePhase（缺行记为 absent），排序后稳定。 */
export function taskStateSignatureOf(tasks: TaskStateRead, affected: readonly AffectedRow[]): string {
  if (tasks === null || tasks === undefined) return '';
  return affected.map((row) => {
    const task = tasks.tasks.find((entry) => entry.definition.taskId === row.ref);
    return row.ref + ':' + (task?.effectivePhase ?? 'absent');
  }).sort().join(',');
}

/** 自动再采用的指纹：Goal、提案身份、版本和任务状态签名。 */
export function autoReadoptFingerprintOf(
  goalId: string, proposal: PlanProposalShape, tasks: TaskStateRead, affected: readonly AffectedRow[],
): string {
  return [goalId, proposal.ref.proposalId, String(proposal.revision), taskStateSignatureOf(tasks, affected)].join('|');
}

/** 是否该自动再采用：任务未加载、仍受影响任务在跑、或同一指纹已试过都返回 skip。 */
export function evaluateAutoReadopt(input: AutoReadoptInput): AutoReadoptDecision {
  const { goalId, proposal, affected, tasks, attempted, inFlight } = input;
  if (goalId === null || proposal === null) return { kind: 'skip', reason: 'missing-context' };
  if (inFlight) return { kind: 'skip', reason: 'in-flight' };
  if (tasks === null || tasks === undefined) return { kind: 'skip', reason: 'tasks-unloaded' };
  if (affectedRunningRows(tasks, affected).length > 0) return { kind: 'skip', reason: 'affected-running' };
  const fingerprint = autoReadoptFingerprintOf(goalId, proposal, tasks, affected);
  if (attempted.has(fingerprint)) return { kind: 'skip', reason: 'already-attempted' };
  return { kind: 'readopt', fingerprint };
}

export type AdoptStateInput = {
  goalId: string | null;
  proposal: PlanProposalShape;
  delta: readonly { ref: string; text: string }[];
  tasks: TaskStateRead;
  attempted: ReadonlySet<string>;
  /** 自动或手动再采用是否在途（共用同一把锁）。 */
  inFlight: boolean;
};

export type AdoptState = { status: AdoptStatus; note: string };

/**
 * 计划卡“采用中…”文案 + 结构化状态：
 * - 任务还没读到时 `waiting`；
 * - 受影响任务仍在跑时 `waiting`；
 * - 同一任务状态指纹已经自动试过时 `manual_retry`（按钮重新开放）；
 * - 其余情况 `readopting`（等待自动再采用 / 正在再采用）。
 */
export function adoptStateOf(input: AdoptStateInput): AdoptState {
  const { goalId, proposal, delta, tasks, attempted, inFlight } = input;
  if (inFlight) return { status: 'readopting', note: '采用中：正在再采用一次。' };
  if (tasks === null || tasks === undefined) return { status: 'waiting', note: '采用中：正在读取受影响的执行状态。' };
  const running = affectedRunningRows(tasks, delta);
  if (running.length > 0) {
    return { status: 'waiting', note: '采用中：等' + running.map((row) => '「' + deltaTextOf(delta, row.ref) + '」').join('') + '停下，停下后自动再采用一次。' };
  }
  const fingerprint = goalId === null ? '' : autoReadoptFingerprintOf(goalId, proposal, tasks, delta);
  if (fingerprint !== '' && attempted.has(fingerprint)) {
    return {
      status: 'manual_retry',
      note: '自动再采用没有成功：受影响的执行可能仍在进行。等任务状态变化后会自动重试，也可以手动再试一次采用。',
    };
  }
  return { status: 'readopting', note: '采用中：受影响的执行已经停下，正在再采用一次。' };
}

/** 只有 `idle`（没有等待）和 `manual_retry`（自动重试已耗尽）可以让按钮保持可点。 */
export function adoptEnabled(status: AdoptStatus): boolean {
  return status === 'idle' || status === 'manual_retry';
}

export type AdoptNoteInput = Omit<AdoptStateInput, 'inFlight'>;

/** 计划卡“采用中…”文案（保留旧签名，供不关心状态的调用方使用）。 */
export function adoptNoteOf(input: AdoptNoteInput): string {
  return adoptStateOf({ ...input, inFlight: false }).note;
}

/** 自动与手动再采用共用的在途守卫：先 `tryBegin` 成功才发请求，结束时 `end`。 */
export type AdoptLock = { readonly busy: boolean; tryBegin(): boolean; end(): void };

export function createAdoptLock(): AdoptLock {
  let busy = false;
  return {
    get busy() { return busy; },
    tryBegin() { if (busy) return false; busy = true; return true; },
    end() { busy = false; },
  };
}

function deltaTextOf(delta: readonly { ref: string; text: string }[], ref: string): string {
  return delta.find((row) => row.ref === ref)?.text ?? ref;
}
