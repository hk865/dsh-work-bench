/**
 * The open line's reads (boot `readLineFacts` + `readOpenLine` + `readClosedByMessage`, read the same way for Main,
 * Plan, Decide and Member). One query per route call (ruling 7), reads that do not depend on each other in parallel:
 *
 * 1. `lines/read`; then the line's `executions`, `messages` and `copies` pages.
 * 2. Each message's `messages/view`, each drawn Run's `executions/read` (its workspace; the newest one's control
 *    intent), each copy's Query, and the line Goal's own `tasks/query` when the line serves another Goal.
 * 3. Each message's bodies (read once: `final`), the closed messages' other line, the copies' answers, the current
 *    Run's `controls/read`, and each Run's first steps page (`useRunSteps` reads on from there).
 *
 * The view is drawn once every read it needs has answered; until then, for a branched line and after a failed read
 * it shows the rail's row only (SPEC-6). A read that changes later keeps the last whole view until it is answered.
 * Not read here, because the line view draws none of it: the participation page, the continuation brief, the
 * attest-unknown Query, `sessions/facts` (Member's head reads those itself).
 */
import { useEffect, useRef, useState } from 'react';
import { canonicalJson } from '@dsh-workbench/workbench-contracts/canonical-json';
import type { ControlIntentSnapshotV1 } from '@dsh-workbench/workbench-contracts/control-intent';
import type { SessionMessageRef } from '@dsh-workbench/workbench-contracts/core/session-message';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { TaskExecutionRecord } from '@dsh-workbench/workbench-contracts/execution-read';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { MessageBody, SessionMessageReadV1 } from '@dsh-workbench/workbench-contracts/mailbox';
import type { QueryExecutionRecord, QueryJobAnswerSnapshot } from '@dsh-workbench/workbench-contracts/query-job';
import type { RunStepsReadV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import type { TaskGraph } from '@dsh-workbench/workbench-contracts/task-graph';
import type { WorkLineSectionPageV1 } from '@dsh-workbench/workbench-contracts/work-line';
import { useCoreQueries, useCoreQuery } from '../../api/hooks.js';
import { pageTextOf } from '../../api/error-text.js';
import { requeueVisible, type LineReadValue } from '../../view-model/line-shared.js';
import { failedRunStepsOf, lvRecordOf, mainRunStepsOf, type LvRecord, type MainRunSteps } from '../../view-model/main.js';
import {
  adaptMemberLine, messageBodyKey, taskOfLine, type MemberCopySource, type MemberLine, type MemberWriteBasis,
} from '../../view-model/member.js';
import { lineNameOfSession, sessionRefAtEdge, type LineKey, type NavData } from '../../view-model/nav.js';
import { idNamesOf } from '../../view-model/text.js';
import { runStepsInput } from '../RunBlock/index.js';

export type LineRun = { ref: RunRef; scope: CoreScope | null; ended: boolean };

export type LineRead = {
  state: 'loading' | 'ready' | 'branched' | 'failed';
  /** The failure that keeps the view on the rail's row (or, after a whole view, a later read's failure). */
  error: unknown;
  line: MemberLine | null;
  record: LvRecord | null;
  /** The pins of 重新入队 (boot `writeBasisOf`); `null` when the read gives none. */
  write: MemberWriteBasis | null;
  /** Each drawn Run's ref and own workspace (`null` when its `executions/read` failed: no steps block). */
  runs: ReadonlyMap<string, LineRun>;
};

const NO_RUNS: ReadonlyMap<string, LineRun> = new Map();
const pending = (query: { status: string }) => query.status === 'pending';
/** A read that failed with nothing shown before: the line view cannot be drawn from it. */
const failed = (query: { error: unknown; data: unknown }) => query.error !== null && query.data === undefined;

/** The consultation's Query id (boot `consultationQueryRefsForUi`): `consultation-` + SHA-256 of the message ref's
 * canonical JSON, the id the Host gives it. */
async function consultationIdOf(ref: SessionMessageRef): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(ref));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return 'consultation-' + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** WebCrypto answers asynchronously, so the copies' Query ids are worked out once per message, outside the render. */
function useConsultationIds(refs: readonly SessionMessageRef[]): ReadonlyMap<string, string> {
  const [ids, setIds] = useState<ReadonlyMap<string, string>>(new Map());
  const missing = refs.filter((ref) => !ids.has(ref.messageId));
  const wanted = missing.map((ref) => ref.messageId).join('\n');
  useEffect(() => {
    if (missing.length === 0) return undefined;
    let current = true;
    void Promise.all(missing.map(async (ref) => [ref.messageId, await consultationIdOf(ref)] as const)).then((pairs) => {
      if (current) setIds((was) => new Map([...was, ...pairs]));
    });
    return () => { current = false; };
  }, [wanted]);
  return ids;
}

/** boot `writeBasisOf`: the Task row and its Goal's revision behind one 重新入队, from the read the view shows. */
function writeBasisOf(nav: NavData, line: MemberLine, execution: TaskExecutionRecord | null, graph: TaskGraph | null): MemberWriteBasis | null {
  const taskRef = line.taskRef;
  const run = execution?.run;
  if (!run || taskRef === null) return null;
  const taskRow = graph?.tasks.find((row) => row.ref.projectId === taskRef.projectId && row.ref.goalId === taskRef.goalId
    && row.ref.taskId === taskRef.taskId) ?? null;
  const goalRow = taskRow === null ? null : nav.goals.find((goal) => goal.goalId === taskRow.ref.goalId) ?? null;
  if (taskRow === null || goalRow === null || !requeueVisible(taskRow)) return null;
  return {
    taskRef: taskRow.ref, afterRunRef: run.ref, runRevision: run.revision,
    goalRef: { aggregateType: 'Goal', projectId: taskRow.ref.projectId, goalId: goalRow.goalId }, goalRevision: goalRow.revision,
  };
}

export function useLineRead(scope: CoreScope, nav: NavData, key: LineKey, rawTo: string | null): LineRead {
  const lineQ = useCoreQuery<LineReadValue>(scope, 'lines/read', { workspace: scope, key });
  const detail = lineQ.data?.kind === 'line' ? lineQ.data : null;
  const at = (reads: readonly unknown[]) => (detail === null ? [] : reads.map((input) => ({ scope, input })));
  const pagesQ = useCoreQueries<WorkLineSectionPageV1>('lines/page',
    at((['executions', 'messages', 'copies'] as const).map((section) => ({ workspace: scope, key, section, page: { limit: 100 } }))));
  const [execPage, messagePage, copyPage] = pagesQ.map((query) => query.data);
  const executions = execPage?.section === 'executions' ? execPage.items : [];
  const messages = messagePage?.section === 'messages' ? messagePage.items : [];
  const copyItems = copyPage?.section === 'copies' ? copyPage.items : [];

  /* Stage 2. */
  const viewsQ = useCoreQueries<SessionMessageReadV1>('messages/view', at(messages.map((item) => item.messageRef)));
  const runItems = executions.filter((item) => item.kind === 'execution');
  const recordsQ = useCoreQueries<TaskExecutionRecord>('executions/read', at(runItems.map((item) => item.runRef)));
  const ids = useConsultationIds(copyItems.map((item) => item.messageRef));
  const queryRefOf = (ref: SessionMessageRef) => ({ aggregateType: 'QueryJob' as const, projectId: ref.projectId,
    workspaceId: ref.workspaceId, queryJobId: ids.get(ref.messageId) ?? '' });
  const copiesQ = useCoreQueries<QueryExecutionRecord | null>('queries/read',
    at(copyItems.filter((item) => ids.has(item.messageRef.messageId)).map((item) => queryRefOf(item.messageRef))), { orNull: true });
  const lineTask = detail === null ? null : taskOfLine(detail.row);
  const otherGoal = lineTask !== null && lineTask.goalId !== (nav.selectedGoalId ?? '') ? lineTask.goalId : null;
  const graphQ = useCoreQueries<TaskGraph | null>('tasks/query',
    at(otherGoal === null ? [] : [{ goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: otherGoal } }]), { orNull: true });

  /* Stage 3. */
  const bodyParts = messages.flatMap((item, index) => {
    const view = viewsQ[index]?.data;
    if (view === undefined) return [];
    return (view.message.response === null ? ['message'] as const : ['message', 'response'] as const)
      .map((part) => ({ ref: item.messageRef, part }));
  });
  const bodiesQ = useCoreQueries<MessageBody | null>('messages/body',
    detail === null ? [] : bodyParts.map(({ ref, part }) => ({ scope, input: { messageRef: ref, part }, final: true })), { orNull: true });
  const views = viewsQ.flatMap((query) => (query.data === undefined ? [] : [query.data]));
  /* L2/D100-1/D107-2: a transferred or copied message names its other line through that message's own view. */
  const closedRefs = views.flatMap((view) => {
    const message = view.message;
    if (message.withdrawnAt !== null) return [];
    if (message.transferredTo !== null) return [{ id: message.ref.messageId, to: true, ref: message.transferredTo }];
    if (message.originalRef !== null) return [{ id: message.ref.messageId, to: false, ref: message.originalRef }];
    return [];
  });
  const closedQ = useCoreQueries<SessionMessageReadV1>('messages/view', at(closedRefs.map((closed) => closed.ref)));
  const answerRefs = copiesQ.map((query) => query.data?.job.job.answerRefs.at(-1) ?? null);
  const answersQ = useCoreQueries<QueryJobAnswerSnapshot | null>('queries/answer',
    at(answerRefs.filter((ref) => ref !== null)), { orNull: true });
  const live = runItems.filter((item) => item.status !== 'ended');
  const current = live.at(-1) ?? runItems.filter((item) => item.status === 'ended').at(-1) ?? null;
  const currentQ = current === null ? null : recordsQ[runItems.indexOf(current)] ?? null;
  const execution = currentQ?.data?.run ? currentQ.data : null;
  const intentRef = execution?.run?.controlState?.intentRef ?? null;
  const controlQ = useCoreQuery<ControlIntentSnapshotV1>(scope, 'controls/read', intentRef, { enabled: detail !== null && intentRef !== null });
  const runs = new Map(runItems.map((item, index): [string, LineRun] => {
    const workspaceId = recordsQ[index]?.data?.run?.workspaceSnapshot?.workspaceId ?? scope.workspaceId;
    return [item.runRef.runId, { ref: item.runRef, ended: item.status === 'ended',
      scope: recordsQ[index]?.data == null ? null : { projectId: item.runRef.projectId, workspaceId } }];
  }));
  const steppedRuns = [...runs.values()].flatMap((run) => (run.scope === null ? [] : [{ ...run, scope: run.scope }]));
  const stepsQ = useCoreQueries<RunStepsReadV1>('executions/steps',
    steppedRuns.map((run) => ({ scope: run.scope, input: runStepsInput(run.ref, null), final: run.ended })));

  const last = useRef<LineRead | null>(null);
  if (lineQ.data?.kind === 'branched') {
    return { state: 'branched', error: null, line: null, record: null, write: null, runs: NO_RUNS };
  }
  const all = [lineQ, ...pagesQ, ...viewsQ, ...recordsQ, ...copiesQ, ...graphQ, ...bodiesQ, ...closedQ, ...answersQ, ...stepsQ];
  const fatal = [lineQ, ...pagesQ, ...viewsQ, ...copiesQ, ...graphQ, ...bodiesQ, ...answersQ,
    ...(currentQ === null ? [] : [currentQ]), ...(intentRef === null ? [] : [controlQ])].find(failed);
  const waiting = detail === null || all.some(pending) || (intentRef !== null && pending(controlQ))
    || copyItems.some((item) => !ids.has(item.messageRef.messageId));
  if (fatal !== undefined || waiting) {
    const error = fatal?.error ?? null;
    if (last.current !== null) return { ...last.current, error };
    return { state: fatal === undefined ? 'loading' : 'failed', error, line: null, record: null, write: null, runs: NO_RUNS };
  }

  const bodies: Record<string, MessageBody> = {};
  bodyParts.forEach(({ ref, part }, index) => {
    const body = bodiesQ[index]?.data;
    if (body) bodies[messageBodyKey(ref, part)] = body;
  });
  const closedByMessage: Record<string, string> = {};
  for (const view of views) if (view.message.withdrawnAt !== null) closedByMessage[view.message.ref.messageId] = '消息已撤回';
  closedRefs.forEach((closed, index) => {
    const other = closedQ[index]?.data;
    const name = other === undefined ? '' : lineNameOfSession(nav.lines, sessionRefAtEdge(other.message.recipient));
    const line = name === '' ? '另一条线' : name;
    closedByMessage[closed.id] = closed.to ? '已转交给 ' + line : '转自 ' + line + ' 的一条消息';
  });
  let answerIndex = 0;
  const copies: MemberCopySource[] = copyItems.map((item, index) => {
    const query = copiesQ[index]?.data ?? null;
    const answer = answerRefs[index] === null ? null : answersQ[answerIndex++]?.data ?? null;
    return { item, query, answer };
  });
  const runStepsByRun = new Map<string, MainRunSteps>();
  steppedRuns.forEach((run, index) => {
    const query = stepsQ[index];
    const view = query?.data === undefined ? failedRunStepsOf(pageTextOf(query?.error)) : mainRunStepsOf(query.data);
    runStepsByRun.set(run.ref.runId, { ...view, ref: run.ref, key: run.scope.projectId + '/' + run.scope.workspaceId + '/' + run.ref.runId,
      rawHref: view.thinkTruncated ? rawTo : null });
  });
  const taskGraph = otherGoal === null ? nav.tasks : graphQ[0]?.data ?? null;
  const line = adaptMemberLine({
    scope, nav: { ...nav, tasks: taskGraph }, line: detail, ownKey: key, executions, messages, messageViews: views,
    messageBodies: bodies, copies, controls: intentRef === null ? null : controlQ.data ?? null, brief: null, history: null,
    files: null, hover: null, execution, taskGraph, write: null, startup: null, startupError: null, creators: null,
    runStepsByRun, runHosts: null, waits: [], attestWhy: null,
  }, detail);
  const record = lvRecordOf({ executions, messages, messageViews: views, bodies, copies, line, runStepsByRun, closedByMessage, names: idNamesOf(nav) });
  last.current = { state: 'ready', error: null, line, record, write: writeBasisOf(nav, line, execution, taskGraph), runs };
  return last.current;
}

