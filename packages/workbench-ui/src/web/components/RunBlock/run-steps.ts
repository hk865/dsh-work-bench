/**
 * The Run block's pure rules (shared components §6; Main `lvSteps`, Main:8681 = Plan:4465, the newest of the three
 * copies): which steps a density shows, each step's meta / path link / 停止, how a later page merges into what was
 * read, and A8's running-command facts on the live command steps.
 */
import type { QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { RunStepsReadV1, RunStepV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import type { MainRunStep, MainRunStepStop, MainRunSteps } from '../../view-model/main.js';
import { runningMinutesText, type RunningCommandItemV1 } from '../../view-model/run-steps.js';

/** The board's 显示 menu (简洁 / 标准 / 详细 / 完全展开). */
export type Density = '简洁' | '标准' | '详细' | '完全展开';

/** 简洁 draws no 思考 step, 完全展开 draws each step's detail, 详细 and 完全展开 open every Run block (Main:3879-3880). */
export function densityFlags(density: Density): { showThink: boolean; full: boolean; autoOpen: boolean } {
  return { showThink: density !== '简洁', full: density === '完全展开', autoOpen: density === '详细' || density === '完全展开' };
}

/** One drawn step row (`div.step`). */
export type StepRow = {
  key: string;
  cls: string;
  ic: MainRunStep['ic'];
  verb: string;
  obj: string;
  objCls: string;
  /** A1: only a read step's path opens the file in the auxiliary panel; an edit's path stays a plain span. */
  link: boolean;
  meta: string;
  /** An edit's `+a −d`, drawn as two coloured numbers instead of a plain meta. */
  diff: { add: string; del: string } | null;
  stop: MainRunStepStop | null;
  /** Run key + NUL + callId (Main:8692): where a failed Query stop's words stay. */
  failKey: string;
  stopFail: string;
  detail: string;
  detCls: string;
  /** Words an agent wrote (a thought, a message): the detail is Markdown, not literal text. */
  prose: boolean;
};

const DIFF_META = /^\+\d+ −\d+$/;

/**
 * A step's object (`.step-obj`): a path and a command are in the mono face, kit `.mono` (polish.md “文字件”: 命令、检查、
 * 路径用等宽字); a path keeps one line in the line view (`is-path`). The Run block, the chain's steps and the member
 * page's changed files all take it from here; the chain's 轨迹 puts a command's part of its summary in `.mono` too.
 */
export const stepObjClassOf = (step: { path: boolean; ic?: string | undefined }): string =>
  'step-obj' + (step.path ? ' is-path mono' : step.ic === 'cmd' ? ' mono' : '');

/**
 * `lvSteps`: the rows of one block. A live step without its own meta says 进行中 while the Run is live and 停在安全点
 * once it is not; the running command's own meta (A8, 正在跑，已 N 分钟) wins over both.
 */
export function stepRowsOf(view: MainRunSteps, live: boolean, showThink: boolean, full: boolean,
  stopFailures: Readonly<Record<string, string>>): StepRow[] {
  const rows: StepRow[] = [];
  view.steps.forEach((step, index) => {
    if (!showThink && step.ic === 'think') return;
    const meta = step.live ? step.meta || (live ? '进行中' : '停在安全点') : step.meta;
    const diff = DIFF_META.test(meta) ? meta.split(' ') : null;
    const callId = view.callIds[index] ?? '';
    const failKey = view.key !== '' && callId !== '' ? view.key + '\u0000' + callId : '';
    const stop = step.stop ?? null;
    rows.push({
      key: String(view.positions[index] ?? index),
      cls: 'step' + (step.fail ? ' is-fail' : ''),
      ic: step.ic, verb: step.verb, obj: step.obj,
      objCls: stepObjClassOf(step),
      link: step.path && step.ic === 'file' && step.verb === '读取',
      meta: diff === null ? meta : '',
      diff: diff === null ? null : { add: diff[0] ?? '', del: diff[1] ?? '' },
      stop, failKey, stopFail: stop === null ? '' : stopFailures[failKey] ?? '',
      detail: full ? step.detail : '',
      detCls: 'step-detail' + (step.prose ? ' is-prose' : ''),
      prose: step.prose,
    });
  });
  return rows;
}

/** A6 (boot `mergeRunStepPages`): a later page overwrites the same positions and keeps the rest, in position order. */
function mergeSteps(old: readonly RunStepV1[], fresh: readonly RunStepV1[]): RunStepV1[] {
  const byPosition = new Map<number, RunStepV1>();
  for (const step of old) byPosition.set(step.position, step);
  for (const step of fresh) byPosition.set(step.position, step);
  return [...byPosition.values()].sort((a, b) => a.position - b.position);
}

/**
 * A6 (boot `readRunStepsPage`): what the block holds after one more answer. Steps merge by position into the steps
 * already held, so a reread of the first page, the live tail or a 再看 50 步 page never takes a shown step away; the
 * summary and `runningFrom` are the newest answer's. An answer without steps (`not_started`, `not_entered`,
 * `unknown`) is the block's whole answer.
 */
export function accumulateSteps(held: RunStepsReadV1 | null, read: RunStepsReadV1): RunStepsReadV1 {
  if (read.kind !== 'steps') return read;
  const steps = held !== null && held.kind === 'steps' ? mergeSteps(held.steps, read.steps) : read.steps;
  return { kind: 'steps', summary: read.summary, steps, next: read.next, runningFrom: read.runningFrom };
}

/**
 * A8 (boot `readRunningCommandSteps`): each running-commands item that names this Run and one of its live command
 * steps (same callId) gives that step the Host's own minute count and its 停止 — the Work line's cancel card, or the
 * Query round's own cancel. Without an answer the steps stay as projected (a running command's own meta is empty, so
 * A1's 进行中 shows and there is no 停止).
 */
export function withRunningCommands(view: MainRunSteps, ref: RunRef | QueryRunRef,
  items: readonly RunningCommandItemV1[] | null): MainRunSteps {
  if (items === null || !view.live) return view;
  const steps = view.steps.slice();
  const isRun = 'goalId' in ref;
  for (const item of items) {
    const same = item.run.kind === 'run'
      ? isRun && item.run.runRef.projectId === ref.projectId && item.run.runRef.runId === ref.runId
      : !isRun && item.run.queryRunRef.projectId === ref.projectId && item.run.queryRunRef.runId === ref.runId;
    if (!same) continue;
    const index = view.callIds.indexOf(item.callId);
    const step = steps[index];
    if (step === undefined || step.ic !== 'cmd' || !step.live) continue;
    const stop: MainRunStepStop = item.run.kind === 'query' ? { kind: 'query', queryRunRef: item.run.queryRunRef } : { kind: 'run' };
    steps[index] = { ...step, meta: '正在跑，' + runningMinutesText(item), stop };
  }
  return { ...view, steps };
}
