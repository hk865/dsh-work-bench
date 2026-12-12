/**
 * The Member page's own reads (Member spec §3; rulings 4 and 7: one query per route, reads that do not depend on each
 * other in parallel). The line itself — `lines/read`, its pages, the messages and their bodies, the Runs, their steps
 * and the copies — is the shared line view's read (`useLineRead`); the centre and the right panel call it with the
 * same keys, so the Host is asked once and a message body is read once. This file adds what only this page draws:
 *
 * - `role-lines/read`: the rail cards' 建它的 (a failure leaves that row out, B2);
 * - `host/reconcile-report`: the 启动核对 section (a failure is that section's only, R36);
 * - `executions/read` of the current Run (the line view's cached read) and its `executions/brief` when that Run was
 *   requeued: the continuation brief (P08-3);
 * - `sessions/facts`: what a waiting line waits for (S7; a failure leaves the card's rows out);
 * - `queries/read` of the attest-unknown QueryRun: why its result is unknown (S6);
 * - `sessions/history` while 轨迹 is open, `files/list` + `files/uncommitted` while 改动 is open, `network/read`
 *   while a Run's record detail is open (a closed one is not read again).
 *
 * Not read: `graph/hover` (ruling 7: the old page read it and drew nothing from it).
 */
import { useEffect, useMemo } from 'react';
import type { ContinuationBriefV1 } from '@dsh-workbench/workbench-contracts/continuation-brief';
import type { CreatorContactV1 } from '@dsh-workbench/workbench-contracts/role-lines';
import type { SessionHistoryEntry } from '@dsh-workbench/workbench-contracts/session-activity';
import type { RunRef } from '@dsh-workbench/workbench-contracts/dispatch';
import type { TaskExecutionRecord } from '@dsh-workbench/workbench-contracts/execution-read';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryExecutionRecord } from '@dsh-workbench/workbench-contracts/query-job';
import type { RunNetworkSnapshotV1 } from '@dsh-workbench/workbench-contracts/run-network';
import { logReadError, pageTextOf } from '../../api/error-text.js';
import { useCoreQuery } from '../../api/hooks.js';
import { useWorkspaceChanges } from '../../components/AuxPanel/index.js';
import type { LineRead } from '../../components/LineView/index.js';
import { runHostsTextOf } from '../../view-model/chain.js';
import type { LineReadValue } from '../../view-model/line-shared.js';
import {
  briefRowsOf, changesOf, queryUnknownTextOf, seededNameOf, startupReportOf, startupViewOf, traceOf, waitRowsOf,
  type MemberChanges, type MemberStartup, type MemberTraceRow, type MemberWait,
} from '../../view-model/member.js';
import type { LineKey, NavData } from '../../view-model/nav.js';

/** A read whose failure the page does not draw is still written to the console (boot `logReadError`). */
function useLogged(error: unknown) {
  useEffect(() => { if (error !== null && error !== undefined) logReadError(error); }, [error]);
}

/** B2: each line's creator, keyed by the rail's line id; `null` before the read or after a failure. */
export function useCreators(scope: CoreScope | null): ReadonlyMap<string, CreatorContactV1> | null {
  const q = useCoreQuery<{ rows: Array<{ row: { key: LineKey }; creator: CreatorContactV1 }> }>(scope, 'role-lines/read', { workspace: scope });
  useLogged(q.error);
  return useMemo(() => (q.data === undefined ? null
    : new Map(q.data.rows.map((entry) => [entry.row.key.projectId + '/' + entry.row.key.sessionId, entry.creator]))), [q.data]);
}

/** §2.4: the Host's start-up report for the 启动核对 section; its failure and 重试 stay in that section. */
export function useStartup(scope: CoreScope, nav: NavData): { view: MemberStartup; retry(): void } {
  const q = useCoreQuery<unknown>(scope, 'host/reconcile-report', {});
  const error = q.error !== null && q.data === undefined ? pageTextOf(q.error) : null;
  return { view: startupViewOf(q.data === undefined ? null : startupReportOf(q.data), error, nav), retry: () => { void q.refetch(); } };
}

export type MemberExtras = {
  /** The continuation brief's rows, or `null` when the current Run was not requeued. */
  brief: Array<{ k: string; v: string }> | null;
  waits: MemberWait[];
  /** S6: why the QueryRun's result is unknown; '' for a Run (its head already says so). */
  attestWhy: string;
};

export function useMemberExtras(scope: CoreScope, nav: NavData, key: LineKey, read: LineRead): MemberExtras {
  const runs = [...read.runs.values()];
  const current = runs.filter((run) => !run.ended).at(-1) ?? runs.filter((run) => run.ended).at(-1) ?? null;
  const execution = useCoreQuery<TaskExecutionRecord>(scope, 'executions/read', current?.ref ?? null, { enabled: current !== null }).data ?? null;
  const requeued = execution !== null && execution.run.requeueRef !== undefined;
  const brief = useCoreQuery<{ brief: ContinuationBriefV1; digest: string } | null>(scope, 'executions/brief',
    { runRef: execution?.run.ref ?? null }, { enabled: requeued }).data ?? null;
  const detail = useCoreQuery<LineReadValue>(scope, 'lines/read', { workspace: scope, key }).data;
  const facts = useCoreQuery<{ waits?: unknown }>(scope, 'sessions/facts', key, { enabled: read.line !== null });
  useLogged(facts.error);
  const queryRun = read.line?.attest?.target.queryRunRef;
  const attest = useCoreQuery<QueryExecutionRecord>(scope, 'queries/read', queryRun === undefined ? null
    : { aggregateType: 'QueryJob', projectId: queryRun.projectId, workspaceId: queryRun.workspaceId, queryJobId: queryRun.queryJobId },
  { enabled: queryRun !== undefined });
  useLogged(attest.error);
  const chain = detail?.kind === 'line' ? detail.row.chainSessions : [];
  return {
    brief: !requeued || brief === null ? null
      : briefRowsOf(brief.brief, seededNameOf(brief.brief, chain, [...nav.lines, ...nav.archived])),
    waits: facts.data === undefined ? [] : waitRowsOf(facts.data.waits, nav),
    attestWhy: queryRun === undefined || attest.data === undefined ? '' : queryUnknownTextOf(attest.data.run.run.executionState?.unknown),
  };
}

/** 轨迹 (`readSessionTrace`): the line's latest 100 raw records, read only while the tab is open. */
export function useTrace(scope: CoreScope, key: LineKey, open: boolean): { rows: MemberTraceRow[]; error: string | null } {
  const q = useCoreQuery<{ items: SessionHistoryEntry[] }>(scope, 'sessions/history',
    { sessionRef: key, afterCursor: null, throughCursor: null, limit: 100 }, { enabled: open });
  return { rows: traceOf(q.data?.items ?? null), error: q.error !== null && q.data === undefined ? pageTextOf(q.error) : null };
}

/** 改动: the workspace's uncommitted files (the right panel's shared read), only while the tab is open; 只列了部分 is
 * `files/list`'s own `partial` (T-B14b). */
export function useChanges(scope: CoreScope, open: boolean): { changes: MemberChanges; error: string | null } {
  const shown = open ? scope : null;
  const read = useWorkspaceChanges(shown);
  const list = useCoreQuery<{ partial: boolean }>(shown, 'files/list', { prefix: '' });
  return { changes: changesOf(read.diff?.files ?? null, list.data?.partial === true), error: read.error };
}

/** B6: the hosts the open Run detail's Run reached; `null` while nothing is open or the read has not answered. */
export function useRunHosts(scope: CoreScope, runRef: RunRef | null): string | null {
  const q = useCoreQuery<RunNetworkSnapshotV1 | null>(scope, 'network/read', { subject: runRef }, { enabled: runRef !== null });
  useLogged(q.error);
  if (runRef === null) return null;
  if (q.error !== null && q.data === undefined) return '暂时读不到';
  if (q.data === undefined) return null;
  return q.data === null ? '这次执行没有连过外网' : runHostsTextOf(q.data);
}
