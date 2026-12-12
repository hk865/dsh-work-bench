/**
 * `@dsh-workbench/workbench-server` Lines / Sessions / Executions / Reviews / Verification / Files / Traces / Commands 路由处理器。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { exportEpicEvalBundle, formatEvalBundleJsonl } from '@dsh-workbench/quality-gate';
import type { EpicRecord } from '@dsh-workbench/roles-epic';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { ROLE_LINE_DUTIES } from '@dsh-workbench/workbench-contracts/role-line-duties';
import { RUN_STEPS_PAGE_LIMIT, type RunStepsSummaryV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import type { ArchivedLinePageV1 } from '@dsh-workbench/workbench-contracts/work-line';
import { projectArchivedSessionToLineRow } from './archived-sessions.js';
import { projectActivityForEpic } from './project-activity.js';
import { projectWorkLinesList } from './project-tasks.js';
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  cursorFromIso,
  dutyForRoleName,
  gateFeedbackText,
  okCommitted,
  okReady,
  presetSessionId,
  reject,
  resolveReverifyTarget,
  reverifyGateInput,
  scopedRecordKey,
  sha256Hex,
  type AdapterResponse,
  type UiCommandRun,
  type UiControlRecord,
  type UiWorkflowDriverRecord,
  type WorkspaceRegistration,
} from './shared.js';
import {
  collectGitUncommitted,
  listWorkspaceFilesSafe,
  readWorkspaceFileSafe,
  readWorkspaceGitFileSafe,
  saveWorkspaceFileSafe,
} from './workspace-io.js';

export async function handleExecutionsRoute(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  ws: WorkspaceRegistration,
  route: string,
  input: Record<string, unknown>,
  _meta: Record<string, unknown> = {},
): Promise<AdapterResponse | null> {
  const recordedTotals = (id: string, root: string) => {
    const entry = ctx.runStepStore.getEntry(id, root || ws.root);
    return entry ? { steps: entry.steps.length, edits: entry.summary.changedFiles.definite } : null;
  };
  switch (route) {
      // Work Lines / Members / Sessions / Controls / Messages
      // -------------------------------------------------------------------
      case 'lines/list': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, ctx.pinnedSessions, ctx.rolesEpic);
        return okReady(list);
      }

      case 'lines/read': {
        const key = asRec(input.key);
        const sessionId = asStr(key.sessionId);
        const epics = ctx.listEpicsForWorkspace(ws);
        const { detailsBySessionId } = projectWorkLinesList(scope, epics, ctx.pinnedSessions, ctx.rolesEpic);
        const found = detailsBySessionId.get(sessionId);
        if (!found) {
          return reject(404, 'not_found', `未找到工作线 ${sessionId}`);
        }
        return okReady(found);
      }

      case 'lines/page': {
        const section = asStr(input.section) || 'executions';
        const key = asRec(input.key);
        const sessionId = asStr(key.sessionId);
        const nowIso = new Date().toISOString();
        const cursor = cursorFromIso(nowIso);
        if (section === 'executions') {
          const epics = ctx.listEpicsForWorkspace(ws);
          const items: Array<Record<string, unknown>> = [];
          for (const e of epics) {
            for (const n of e.nodes) {
              const sid = n.sessionId || n.lineRef || presetSessionId(dutyForRoleName(n.assigneeRole));
              if (sid !== sessionId) continue;
              const attempts = n.attempts ?? [];
              const lastAttempt = attempts.at(-1);
              items.push({
                kind: 'execution',
                session: { projectId: scope.projectId, sessionId: sid },
                generation: 1,
                runRef: {
                  aggregateType: 'Run',
                  projectId: scope.projectId,
                  goalId: e.id,
                  runId: lastAttempt?.runId || `run-${e.id}-${n.id}-${Math.max(1, attempts.length)}`,
                },
                revision: 1,
                task: { projectId: scope.projectId, goalId: e.id, taskId: n.id },
                startedAt: attempts[0]?.startedAt ?? e.createdAt,
                status: n.status === 'active' ? 'running' : 'ended',
                outcome: n.status === 'done' ? 'completed' : n.status === 'failed' ? 'failed' : null,
                checks: [],
              });
            }
          }
          return okReady({ section: 'executions', segments: [], scope: 'indexed', items, nextCursor: null, sourceCursor: cursor });
        }
        return okReady({ section, items: [], nextCursor: null, sourceCursor: cursor });
      }

      case 'lines/archived': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const { archivedRows } = projectWorkLinesList(scope, epics, ctx.pinnedSessions, ctx.rolesEpic);
        const archivedRes = ctx.archivedSessionsSource
          ? await ctx.archivedSessionsSource.listArchivedSessions(ws.root)
          : null;

        const mergedBySid = new Map<string, typeof archivedRows[number]>();
        for (const r of archivedRows) {
          const sid = (r.key as { sessionId?: string }).sessionId ?? '';
          if (sid) mergedBySid.set(sid, r);
        }
        if (archivedRes?.status === 'ready') {
          for (const sess of archivedRes.sessions) {
            if (!mergedBySid.has(sess.sessionId)) {
              mergedBySid.set(sess.sessionId, projectArchivedSessionToLineRow(scope.projectId, sess));
            }
          }
        }
        const combinedRows = [...mergedBySid.values()].sort((a, b) => {
          const tA = Date.parse(a.lastActivityAt);
          const tB = Date.parse(b.lastActivityAt);
          if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tB - tA;
          const sidA = (a.key as { sessionId?: string }).sessionId ?? '';
          const sidB = (b.key as { sessionId?: string }).sessionId ?? '';
          return sidA.localeCompare(sidB);
        });

        const pageInput = asRec(input.page);
        // 每页条数默认 100，钳制在 1..200 之间
        const rawLimit =
          typeof pageInput.limit === 'number' && Number.isFinite(pageInput.limit)
            ? Math.trunc(pageInput.limit)
            : 100;
        const limit = Math.min(Math.max(1, rawLimit), 200);
        // 游标采用非负整数偏移字符串，非法游标按 0 容错处理
        const rawCursor = asStr(pageInput.cursor);
        const parsedOffset = /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0;
        const offset = Number.isSafeInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
        const rows = combinedRows.slice(offset, offset + limit);
        const nextOffset = offset + rows.length;
        const nextCursor = nextOffset < combinedRows.length ? String(nextOffset) : null;
        const archivedPage: ArchivedLinePageV1 = {
          rows,
          nextCursor,
          sourceCursor: cursorFromIso(new Date().toISOString()) as unknown as ArchivedLinePageV1['sourceCursor'],
          withoutArchivedAt:
            archivedRes?.status === 'ready'
              ? archivedRes.incomplete
                ? {
                    status: 'partial',
                    // 未读/损坏的同名会话副本可能提供有效 archivedAt，使完整去重后的缺失数降为 0；
                    // 因此部分扫描唯一无条件成立的下界是 0，不能把已见缺失数冒充下界。
                    atLeast: 0,
                    reason: archivedRes.incompleteReason ?? '历史会话目录扫描未完全覆盖，仅反映已扫描部分',
                  }
                : { status: 'exact', value: archivedRes.withoutArchivedAtCount }
              : archivedRes?.status === 'unavailable'
                ? { status: 'unavailable', reason: archivedRes.reason }
                : { status: 'unavailable', reason: '仅投影当前仓库任务图已归档工作线，历史会话归档源尚未接入' },
        };
        return okReady(archivedPage);
      }

      case 'lines/pin': {
        const add = Array.isArray(input.add) ? input.add : [];
        const remove = Array.isArray(input.remove) ? input.remove : [];
        for (const r of add) {
          const sid = asStr(asRec(r).sessionId);
          if (sid) ctx.pinnedSessions.add(sid);
        }
        for (const r of remove) {
          const sid = asStr(asRec(r).sessionId);
          if (sid) ctx.pinnedSessions.delete(sid);
        }
        ctx.emitChange(scope.projectId, ['sessions']);
        return okCommitted({ pinned: [...ctx.pinnedSessions] });
      }

      case 'role-lines/read': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, ctx.pinnedSessions, ctx.rolesEpic);
        return okReady({
          rows: list.rows.map((row) => ({
            row,
            creator: { kind: 'platform', label: 'DSH Workbench' },
          })),
        });
      }

      case 'role-lines/allocation': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const { list } = projectWorkLinesList(scope, epics, ctx.pinnedSessions, ctx.rolesEpic);
        const duties: Record<string, { holders: unknown[] }> = {
          secretary: { holders: [] },
          adviser: { holders: [] },
          scribe: { holders: [] },
          reviewer: { holders: [] },
          executor: { holders: [] },
        };
        for (const r of list.rows) {
          if (duties[r.duty]) duties[r.duty]!.holders.push(r.key);
        }
        return okReady({ duties });
      }

      case 'role-lines/operations':
        return okReady([]);

      case 'projects/role-limits':
        return okReady({ ...ctx.roleLimits });

      case 'projects/role-limits/set': {
        for (const field of ['running', 'open'] as const) {
          const values = asRec(input[field]);
          for (const duty of ROLE_LINE_DUTIES) {
            const value = values[duty];
            if (typeof value === 'number' && Number.isFinite(value)) {
              ctx.roleLimits[field][duty] = Math.max(1, Math.round(value));
            }
          }
        }
        ctx.roleLimits.revision += 1;
        await ctx.saveLocalState(ws);
        await Promise.all(ctx.listWorkspaces().filter(peer => peer !== ws && peer.projectId === ws.projectId)
          .map(peer => ctx.saveLocalState(peer)));
        ctx.emitChange(scope.projectId, ['project']);
        return okCommitted({ ...ctx.roleLimits });
      }

      case 'sessions/facts':
      case 'sessions/history':
      case 'sessions/read':
      case 'sessions/archive-line':
      case 'sessions/archive-release':
      case 'sessions/archive-continue':
      case 'sessions/reactivate':
      case 'secretaries/handoff': {
        const rawSource = input.sessionRef ?? input.session ?? input.fromSessionRef ?? input;
        const sourceRecord = asRec(rawSource);
        const source = sourceRecord.ref === undefined ? sourceRecord : asRec(sourceRecord.ref);
        const sessionId = (asStr(source.sessionId) || asStr(rawSource) || asStr(input.fromSessionId)).trim();
        if (!sessionId && route === 'sessions/facts' && input.sessionRef === undefined
          && input.session === undefined && input.fromSessionRef === undefined) {
          return okReady({ waits: [], wait: null });
        }
        if (!sessionId) return reject(400, 'invalid', '缺少会话标识');
        for (const candidate of [input.sessionId, input.fromSessionId, asRec(input.sessionRef).sessionId,
          asRec(input.session).sessionId, asRec(input.fromSessionRef).sessionId]) {
          if (candidate !== undefined && asStr(candidate).trim() !== sessionId) {
            return reject(400, 'invalid', '来源会话标识不一致');
          }
        }
        if ((source.projectId !== undefined && source.projectId !== scope.projectId)
          || (source.workspaceId !== undefined && source.workspaceId !== scope.workspaceId)) {
          return reject(404, 'not_found', '会话不属于当前工作区');
        }
        const ref = { aggregateType: 'Session', ...scope, sessionId };
        const key = scopedRecordKey(scope.projectId, scope.workspaceId, sessionId);
        const now = new Date().toISOString();
        const current = ctx.sessionStates.get(key) ?? { revision: 1, lifecycle: 'active' as const, updatedAt: now, handoffs: [] };
        if (route === 'sessions/read') {
          const record = { ref, ...current };
          return okReady({ ...record, record, links: [] });
        }
        if (route === 'sessions/facts') return okReady({ waits: [], wait: null, lifecycle: current.lifecycle, revision: current.revision });
        if (route === 'sessions/history') return okReady({ items: current.handoffs });
        if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
          return reject(409, 'revision_conflict', '会话版本已变化');
        }
        const next = { ...current, revision: current.revision + 1, updatedAt: now };
        if (route === 'secretaries/handoff') {
          const target = input.targetSessionRef ?? input.toSessionRef ?? input.targetSessionId ?? input.handedOffTo ?? input.toSessionId ?? input.to ?? input.target;
          const targetRecord = asRec(target);
          const targetRef = targetRecord.ref === undefined ? targetRecord : asRec(targetRecord.ref);
          for (const candidate of [input.targetSessionRef, input.toSessionRef, input.target, input.to]) {
            const candidateRef = asRec(candidate);
            if ((candidateRef.projectId !== undefined && candidateRef.projectId !== scope.projectId)
              || (candidateRef.workspaceId !== undefined && candidateRef.workspaceId !== scope.workspaceId)) {
              return reject(400, 'invalid', '交接目标不属于当前工作区');
            }
          }
          const generate = target === undefined && input.session !== undefined;
          const to = generate ? 'secretary-' + randomUUID() : (asStr(target) || asStr(targetRef.sessionId)).trim();
          if (!to || to === sessionId || (targetRef.projectId !== undefined && targetRef.projectId !== scope.projectId)
            || (targetRef.workspaceId !== undefined && targetRef.workspaceId !== scope.workspaceId)) {
            return reject(400, 'invalid', '需要当前工作区内不同的交接目标');
          }
          for (const candidate of [input.targetSessionId, input.toSessionId, input.handedOffTo,
            asRec(input.targetSessionRef).sessionId, asRec(input.toSessionRef).sessionId]) {
            if (candidate !== undefined && asStr(candidate).trim() !== to) {
              return reject(400, 'invalid', '交接目标标识不一致');
            }
          }
          const successorKey = scopedRecordKey(scope.projectId, scope.workspaceId, to);
          const successor = ctx.sessionStates.get(successorKey);
          if (successor?.lifecycle === 'archived') return reject(409, 'conflict', '交接目标已归档');
          if (current.lifecycle === 'archived') return reject(409, 'conflict', '来源会话已归档');
          if (!successor) ctx.sessionStates.set(successorKey, { lifecycle: 'active', revision: 1, updatedAt: now, handoffs: [] });
          next.handedOffTo = to;
          next.handoffs = [...current.handoffs, { to, at: now }];
          next.lifecycle = 'archived';
        } else {
          next.lifecycle = route === 'sessions/reactivate' || route === 'sessions/archive-release' ? 'active' : 'archived';
          if (next.lifecycle === 'active') delete next.handedOffTo;
        }
        ctx.sessionStates.set(key, next);
        await ctx.saveLocalState(ws);
        ctx.emitChange(scope.projectId, ['sessions']);
        const session = { ref, ...next };
        if (route === 'secretaries/handoff') {
          const value = { handedOff: true, stage: 'finished', successor: { ...scope, sessionId: next.handedOffTo }, archived: true, session };
          return input.session !== undefined ? okReady(value) : okCommitted(value);
        }
        const value = { state: next.lifecycle, message: '操作已提交', session, requeueRefusals: [] };
        return route === 'sessions/reactivate' || route === 'sessions/archive-release' ? okCommitted(value) : okReady(value);
      }

      case 'controls/read': {
        const intentId =
          asStr(input.intentId)
          || asStr(asRec(input.intentRef).intentId)
          || asStr(asRec(input.ref).intentId);
        const runId = asStr(input.runId) || asStr(asRec(input.runRef).runId);
        const goalId = asStr(input.goalId) || asStr(asRec(input.runRef).goalId);
        const taskId = asStr(input.taskId) || asStr(asRec(input.runRef).taskId);
        let record = intentId ? lookupControlRecord(ctx, scope, intentId) : undefined;
        if (!record && !intentId && runId) {
          record = latestControlForRun(ctx, scope, runId, goalId || undefined, taskId || undefined);
        }
        if (!record && !intentId && !runId) record = latestControlInScope(ctx, scope);
        if (!record) {
          if (intentId || runId) return reject(404, 'not_found', '未找到对应的执行控制记录');
          return okReady({ state: 'settled' });
        }
        return okReady(controlSnapshotOf(record));
      }

      case 'controls/submit': {
        const runRef = Object.keys(asRec(input.runRef)).length > 0 ? asRec(input.runRef) : asRec(input);
        const kind = asStr(input.kind);
        const gid = asStr(runRef.goalId);
        const runId = asStr(runRef.runId);
        const taskId = asStr(runRef.taskId);
        if (!ctx.rolesEpic) return reject(503, 'unavailable', 'rolesEpic 服务不可用');
        if (!gid) return reject(400, 'invalid', '缺少 goalId');
        if (kind !== 'pause' && kind !== 'resume' && kind !== 'cancel' && kind !== 'steer') {
          return reject(400, 'invalid', `不支持的控制动作 ${kind}`);
        }
        const epic = ctx.getEpicAndGates(ws, gid).epic;
        if (!epic) return reject(404, 'not_found', `未找到目标 ${gid}`);
        // 严格一致匹配：若显式给出 taskId 且不存在，绝不回退到 runId；两者同给时必须指向同一节点的同一 attempt。
        let matchedNode = taskId !== '' ? epic.nodes.find((n) => n.id === taskId) : undefined;
        if (taskId !== '' && !matchedNode) {
          return reject(404, 'not_found', `未找到目标 ${gid} 中的节点 ${taskId}`);
        }
        if (!matchedNode && runId !== '') {
          matchedNode = epic.nodes.find((n) => (n.attempts ?? []).some((a) => a.runId === runId));
        }
        if (!matchedNode) {
          return reject(404, 'not_found', `未找到目标 ${gid} 中与运行 ${runId || taskId} 精确匹配的节点`);
        }
        if (runId !== '' && !(matchedNode.attempts ?? []).some((a) => a.runId === runId)) {
          return reject(404, 'not_found', `节点 ${matchedNode.id} 未找到精确运行 ${runId}`);
        }
        const instruction =
          kind === 'steer'
            ? asStr(input.reason) || asStr(input.instruction) || '人工 steer'
            : `用户触发控制动作：${kind}`;
        try {
          if (matchedNode.sessionId) {
            const delivered = await ctx.rolesEpic.interveneSafepoint({
              agentId: matchedNode.sessionId,
              instruction,
            });
            if (delivered.status === 'unavailable') {
              return reject(503, 'unavailable', delivered.supervisorNotifyError ?? '控制干预不可用');
            }
          }
        } catch (err) {
          return reject(
            500,
            'intervention_error',
            err instanceof Error ? err.message : String(err),
          );
        }
        // 按 action 正确派发：resume 恢复，不先取消；steer 保持执行；pause/cancel 阻止执行。
        if (kind === 'pause' || kind === 'cancel') {
          ctx.rolesEpic.updateNodeStatus(epic.id, matchedNode.id, 'blocked');
        } else {
          ctx.rolesEpic.updateNodeStatus(epic.id, matchedNode.id, 'active');
        }
        const record: UiControlRecord = {
          intentId: `intent-${randomUUID().slice(0, 8)}`,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          goalId: gid,
          taskId: matchedNode.id,
          runId: runId || null,
          kind,
          status: 'queued',
          requestedAt: new Date().toISOString(),
          reason: asStr(input.reason) || null,
        };
        ctx.controlRecords.set(scopedRecordKey(scope.projectId, scope.workspaceId, record.intentId), record);
        ctx.emitChange(scope.projectId, ['executions', 'sessions', 'tasks']);
        return okCommitted({ accepted: true, intent: controlSnapshotOf(record), runRevision: 1 });
      }

      case 'messages/read':
        return okReady({ createdAt: new Date().toISOString() });

      case 'messages/view':
      case 'messages/body': {
        const mid = asStr(asRec(input.messageRef ?? input).messageId);
        const text = ctx.messageBodies.get(mid);
        if (text === undefined) return reject(404, 'not_found', '暂无该消息正文');
        return okReady({ text });
      }

      case 'messages/send': {
        const recipient = asRec(input.recipient);
        const sessionId = asStr(recipient.sessionId);
        const text = asStr(input.text).trim();
        const msgId = `msg-${Date.now()}`;
        ctx.messageBodies.set(msgId, text);
        if (ctx.rolesEpic && sessionId && text) {
          await ctx.rolesEpic.interveneSafepoint({ agentId: sessionId, instruction: text }).catch(() => undefined);
        }
        ctx.emitChange(scope.projectId, ['messages', 'sessions']);
        return {
          httpStatus: 200,
          body: { status: 'committed', sendStatus: 'sent', value: { messageId: msgId } },
        };
      }

      case 'workflow/driver-read': {
        const driverId = asStr(input.driverId);
        const goalId = asStr(asRec(input.goalRef).goalId);
        const record =
          (driverId ? lookupWorkflowDriver(ctx, scope, driverId) : undefined)
          ?? (driverId === '' && goalId ? latestDriverForGoal(ctx, scope, goalId) : undefined);
        if (!record) {
          return reject(404, 'not_found', '当前目标未挂接自动驱动器');
        }
        // 从当前实时 Epic 刷新驱动状态与等待项，避免返回冻结的启动期快照。
        const liveEpic = record.goalId ? ctx.getEpicAndGates(ws, record.goalId).epic : null;
        if (liveEpic) {
          const live = deriveDriverWaits(liveEpic);
          const completed = liveEpic.status === 'done';
          const waiting = live.waits.length > 0;
          record.status = completed ? 'completed' : 'running';
          record.state = completed ? 'completed' : waiting ? 'waiting_for_reply' : 'running';
          record.waits = live.waits;
          record.last = {
            status: 'ready',
            value: {
              state: completed ? 'done' : waiting ? 'waiting' : 'running',
              waitBasis: { reasons: live.waits.map((w) => asStr(asRec(w).reason)).filter((r) => r !== '') },
            },
          };
          record.goalBlocked = live.goalBlocked;
        }
        return okReady(record);
      }

      case 'workflow/driver-start': {
        const advance = asRec(input.advance);
        const goalId =
          asStr(asRec(advance.goalRef).goalId)
          || asStr(asRec(input.goalRef).goalId)
          || null;
        if (!ctx.rolesEpic) {
          return reject(503, 'unavailable', 'rolesEpic 调度服务不可用，无法启动自动驱动');
        }
        if (!goalId) {
          return reject(400, 'invalid', '缺少 goalId，无法启动自动驱动');
        }
        const nowIso = new Date().toISOString();

        // 仅允许驱动当前工作区归属的 Epic；调度抛错时诚实返回失败，绝不假称 started: true。
        let epic = ctx.getEpicAndGates(ws, goalId).epic;
        if (!epic) {
          return reject(404, 'not_found', `当前工作区未找到目标 ${goalId}`);
        }
        let advanced = false;
        try {
          if (epic.status === 'draft' || epic.status === 'awaiting_confirm') {
            await ctx.rolesEpic.confirmAndDispatch(goalId, { workspaceRoot: ws.root });
            advanced = true;
          } else if (epic.status === 'active') {
            await ctx.rolesEpic.dispatcher.dispatchRunnable(goalId, { workspaceRoot: ws.root });
            advanced = true;
          }
          epic = ctx.getEpicAndGates(ws, goalId).epic ?? epic;
        } catch (err) {
          return reject(500, 'driver_error', err instanceof Error ? err.message : String(err));
        }

        const derived = deriveDriverWaits(epic);
        const waits = derived.waits;
        const goalBlocked = derived.goalBlocked;
        const completed = epic.status === 'done';
        const waiting = waits.length > 0;
        const state: NonNullable<UiWorkflowDriverRecord['state']> = completed
          ? 'completed'
          : waiting
            ? 'waiting_for_reply'
            : 'running';

        const existing = latestDriverForGoal(ctx, scope, goalId);
        const record: UiWorkflowDriverRecord = {
          driverId: existing?.driverId ?? `driver-${randomUUID().slice(0, 8)}`,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          goalId,
          status: completed ? 'completed' : 'running',
          state,
          last: {
            status: 'ready',
            value: {
              state: completed ? 'done' : waiting ? 'waiting' : 'running',
              waitBasis: { reasons: waits.map((w) => asStr(asRec(w).reason)).filter((r) => r !== '') },
            },
          },
          startedAt: existing?.startedAt ?? nowIso,
          updatedAt: nowIso,
          waits,
          goalBlocked,
        };
        ctx.workflowDrivers.set(scopedRecordKey(scope.projectId, scope.workspaceId, record.driverId), record);
        ctx.emitChange(scope.projectId, ['driver', 'goals']);
        return okReady({ started: true, advanced, driverId: record.driverId, driver: record });
      }

      case 'workflow/waits': {
        const driverId = asStr(input.driverId);
        const goalId = asStr(asRec(input.goalRef).goalId);
        const record =
          (driverId ? lookupWorkflowDriver(ctx, scope, driverId) : undefined)
          ?? (driverId === '' && goalId ? latestDriverForGoal(ctx, scope, goalId) : undefined);
        const targetGoalId = record?.goalId ?? (goalId || null);
        const liveEpic = targetGoalId ? ctx.getEpicAndGates(ws, targetGoalId).epic : null;
        if (liveEpic) {
          const live = deriveDriverWaits(liveEpic);
          if (record) {
            record.waits = live.waits;
            record.goalBlocked = live.goalBlocked;
          }
          return okReady({ waits: live.waits, goalBlocked: live.goalBlocked });
        }
        return okReady({ waits: record?.waits ?? [], goalBlocked: record?.goalBlocked ?? {} });
      }

      case 'host/reconcile-report':
        return okReady({
          sessions: [],
          runs: [],
          queries: [],
          checks: [],
          controls: [],
          reviews: [],
          fanOut: [],
          redriveGoals: [],
          interruptedGoals: [],
          problems: [],
          lease: 'owned',
          leaseRow: '当前工作台实例持有宿主租约',
          resumeOnStartup: ctx.settingsState.automation.resumeOnStartup,
        });

      // -------------------------------------------------------------------
      // Executions / Verification / Activity / Files / Commands
      // -------------------------------------------------------------------
      case 'executions/list': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        const items: Array<Record<string, unknown>> = [];
        for (const n of epic?.nodes ?? []) {
          const attempts = n.attempts ?? [];
          if (attempts.length === 0 && n.status !== 'active' && n.status !== 'done') continue;
          const startedAt = attempts[0]?.startedAt ?? epic!.createdAt;
          items.push({
            run: {
              ref: {
                aggregateType: 'Run',
                projectId: scope.projectId,
                goalId: epic!.id,
                runId: attempts.at(-1)?.runId || `run-${epic!.id}-${n.id}-${Math.max(1, attempts.length)}`,
              },
              task: { projectId: scope.projectId, goalId: epic!.id, taskId: n.id },
              startedAt,
            },
          });
        }
        return okReady({ items, nextCursor: null });
      }

      case 'executions/read': {
        const runRef = Object.keys(asRec(input.runRef)).length > 0 ? asRec(input.runRef) : asRec(input);
        const gid = asStr(runRef.goalId);
        const runId = asStr(runRef.runId);
        const taskId = asStr(runRef.taskId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        // 精确匹配：只按 runId 全等或 taskId 全等定位节点，禁止子串/宽松匹配。
        // 旧引用 `run-<goalId>-<taskId>-<attempt>` 仅按完整结构精确解析（不是任意子串匹配）。
        const legacy = runId !== '' && epic ? legacyRunReference(epic, gid, runId) : null;
        const node =
          (runId !== '' ? epic?.nodes.find((n) => (n.attempts ?? []).some((a) => a.runId === runId)) : undefined)
          ?? (taskId !== '' ? epic?.nodes.find((n) => n.id === taskId) : undefined)
          ?? legacy?.node;
        if (!node) {
          return reject(404, 'not_found', `未找到目标 ${gid} 中运行 ${runId || taskId} 对应的节点`);
        }
        const attempts = node.attempts ?? [];
        const attempt = runId !== ''
          ? attempts.find((a) => a.runId === runId)
            ?? (legacy?.attempt !== undefined ? attempts.find((a) => a.attempt === legacy.attempt) : undefined)
            ?? (legacy ? attempts.at(-1) : undefined)
          : attempts.at(-1);
        if (runId !== '' && !attempt) {
          return reject(404, 'not_found', `未找到节点 ${node.id} 的精确运行 ${runId}`);
        }
        const attemptOutcomes = {
          running: null,
          passed: 'completed',
          retry: 'failed',
          failed: 'failed',
          escalated: 'failed',
          cancelled: 'cancelled',
        } as const;
        const outcome = attempt ? attemptOutcomes[attempt.status]
          : node.status === 'done' ? 'completed' : node.status === 'failed' ? 'failed' : null;
        const startedAt = attempt?.startedAt ?? epic?.createdAt ?? new Date().toISOString();
        const endedAt = attempt?.finishedAt ?? null;
        const plan = { planId: `plan-${gid || 'default'}`, planRevision: Math.max(1, epic?.revision ?? 1) };
        const control = runId !== '' ? latestControlForRun(ctx, scope, runId, gid, node.id) : undefined;
        return okReady({
          attempt: { startedAt, endedAt },
          plan,
          run: {
            ref: { ...runRef, aggregateType: 'Run' },
            task: { projectId: scope.projectId, goalId: gid, taskId: node.id },
            workspaceSnapshot: { workspaceId: scope.workspaceId },
            plan,
            controlState: control
              ? {
                  intentRef: {
                    aggregateType: 'ControlIntent',
                    projectId: control.projectId,
                    workspaceId: control.workspaceId,
                    intentId: control.intentId,
                  },
                  desiredState: desiredStateOf(control.kind),
                }
              : null,
            roleBinding: {
              schemaVersion: 1,
              bindingId: 'bind-worker',
              templateId: 'worker',
              templateRevision: '1',
              bindingVersion: 1,
              policyRevision: '1',
            },
            startedAt,
            endedAt,
            status: (attempt ? attempt.status === 'running' : node.status === 'active') ? 'running' : 'ended',
            outcome,
          },
        });
      }

      case 'executions/steps': {
        const ref = asRec(input.ref);
        const runId =
          asStr(input.runId)
          || asStr(ref.runId)
          || asStr(asRec(ref.runRef).runId)
          || asStr(asRec(ref.queryRunRef).queryRunId);
        const after = typeof input.after === 'number' ? input.after : null;
        const limit = Math.min(Math.max(1, Number(input.limit ?? RUN_STEPS_PAGE_LIMIT) || RUN_STEPS_PAGE_LIMIT), RUN_STEPS_PAGE_LIMIT);
        const matchedAttempt = runId ? ctx.findAttemptByRunId(ws, runId) : null;
        const stepRoot = matchedAttempt?.node.workspaceRoot ?? ws.root;
        const recorded = runId
          ? ctx.runStepStore.getEntry(runId, stepRoot, matchedAttempt?.run.sessionId ?? undefined)
          : null;
        if (!recorded && !matchedAttempt) {
          return okReady({ kind: 'not_entered', steps: [], next: null, runningFrom: null });
        }
        const allSteps = recorded?.steps ?? [];
        const filtered = after === null ? allSteps : allSteps.filter((s) => s.position > after);
        const page = filtered.slice(0, limit);
        const lastReturned = page.at(-1)?.position ?? null;
        const next = filtered.length > limit && lastReturned !== null ? lastReturned : null;
        const nowIso = new Date().toISOString();
        const summary: RunStepsSummaryV1 = recorded && matchedAttempt ? {
          ...recorded.summary,
          startedAt: matchedAttempt.run.startedAt,
          lastAt: matchedAttempt.run.finishedAt ?? recorded.summary.lastAt,
          live: matchedAttempt.run.status === 'running',
        } : recorded?.summary ?? {
          startedAt: matchedAttempt?.run.startedAt ?? nowIso,
          lastAt: matchedAttempt?.run.finishedAt ?? matchedAttempt?.run.startedAt ?? nowIso,
          live: matchedAttempt?.run.status === 'running',
          reads: 0,
          changedFiles: { definite: 0, possible: 0, possiblyIncomplete: false },
          commands: 0,
        };
        return okReady({
          kind: 'steps',
          summary,
          steps: page,
          next,
          runningFrom: summary.live ? lastReturned : null,
          omitted: 0,
          capacityExceeded: false,
        });
      }

      case 'executions/history': {
        const runId = asRec(input.runRef).runId ?? input.runId;
        const items: Array<Record<string, unknown>> = [];
        for (const epic of ctx.listEpicsForWorkspace(ws)) {
          for (const node of epic.nodes) {
            for (const run of node.attempts ?? []) {
              if (runId != null && run.runId !== runId) continue;
              items.push({
                recordId: `rec-${run.runId}-${run.attempt}`,
                recordedAt: run.finishedAt ?? run.startedAt,
                kind: run.status === 'passed' ? 'run_finished' : run.status === 'failed' ? 'run_failed' : 'run_started',
                source: { position: run.attempt },
                body: { encoding: 'utf8', text: run.summary || `${node.title} (${run.status})` },
                runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: epic.id, runId: run.runId },
                taskId: node.id,
                sessionId: run.sessionId,
                attempt: run.attempt,
                status: run.status,
                startedAt: run.startedAt,
                finishedAt: run.finishedAt,
              });
            }
          }
        }
        return okReady({ items, nextCursor: null });
      }

      case 'executions/brief': {
        const ref = asRec(input.runRef ?? input.ref);
        const runId = asStr(input.runId) || asStr(ref.runId);
        const found = runId ? ctx.findAttemptByRunId(ws, runId) : null;
        if (!found) {
          return reject(404, 'not_found', '暂无交接简报');
        }
        const stepRoot = found.node.workspaceRoot ?? ws.root;
        const recorded = ctx.runStepStore.getEntry(found.run.runId, stepRoot, found.run.sessionId ?? undefined);
        const ticketId = found.node.ticketId ?? `${found.epic.id.slice(0, 12)}-${found.node.id}`;
        const chain = ctx.qualityGate?.listVerificationChain({
          ticketId,
          repoKey: found.epic.repoKey,
          epicId: found.epic.id,
          nodeId: found.node.id,
          workspaceRoot: ws.root,
        })?.rounds ?? [];
        const latestRound = chain.at(-1) ?? null;
        const unknownReview = found.run.gateRunId
          ? ctx.qualityGate?.getUnknownCallReview(found.run.gateRunId, ws.root) ?? null
          : null;
        const brief = {
          version: 1,
          goalId: found.epic.id,
          goalTitle: found.epic.title,
          taskId: found.node.id,
          taskTitle: found.node.title,
          runId: found.run.runId,
          attempt: found.run.attempt,
          sessionId: found.run.sessionId,
          status: found.run.status,
          summary: found.run.summary ?? found.node.statusReason ?? `${found.node.title} (${found.run.status})`,
          startTreeOid: found.run.startTreeOid ?? null,
          endTreeOid: found.run.endTreeOid ?? null,
          archSnapshotId: found.run.archSnapshotId ?? null,
          stepsCount: recorded?.steps.length ?? 0,
          latestVerification: latestRound,
          unknownCallReview: unknownReview,
          startedAt: found.run.startedAt,
          finishedAt: found.run.finishedAt,
        };
        return okReady({
          brief,
          digest: sha256Hex(JSON.stringify(brief)),
        });
      }

      case 'executions/running-commands': {
        const running = [...ctx.commands.values()]
          .filter((c) =>
            c.projectId === scope.projectId
            && c.workspaceId === scope.workspaceId
            && (c.state === 'running' || c.state === 'stopping'))
          .map((c) => ({
            commandId: c.commandId,
            commandPreview: c.command,
            workspaceId: ws.workspaceId,
            startedAt: c.startedAt,
            stopping: c.state === 'stopping',
            run: {
              kind: 'run',
              runRef: { aggregateType: 'Run', projectId: scope.projectId, goalId: 'default', runId: c.commandId },
              taskId: 'default',
            },
            sessionRef: { projectId: scope.projectId, sessionId: presetSessionId('executor') },
          }));
        return okReady({ items: running });
      }

      case 'unknown-call-reviews/read': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const review = runId && ctx.qualityGate ? ctx.qualityGate.getUnknownCallReview(runId, ws.root) : null;
        if (!review) return reject(404, 'not_found', '找不到对应的未知副作用复核单');
        return okReady({ review });
      }

      case 'unknown-call-reviews/list': {
        const statusFilter = asStr(input.status) as 'open' | 'held' | 'resolved' | '';
        const reviews = ctx.qualityGate
          ? ctx.qualityGate.listUnknownCallReviews({
              workspaceRoot: ws.root,
              ...(asStr(input.ticketId) ? { ticketId: asStr(input.ticketId) } : {}),
              ...(asStr(input.epicId) ? { epicId: asStr(input.epicId) } : {}),
              ...(statusFilter ? { status: statusFilter } : {}),
            })
          : [];
        return okReady({ reviews });
      }

      case 'executions/resolve-unknown': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId) || asStr(asRec(input.runRef).runId);
        if (!runId) {
          return reject(400, 'invalid', '缺少必填参数 runId');
        }
        const decisionRaw = asStr(input.decision || asRec(input.disposition).choice);
        if (decisionRaw !== 'approve' && decisionRaw !== 'rework') {
          return reject(400, 'invalid', 'decision 必须显式指定为 approve 或 rework');
        }
        const existing = ctx.qualityGate?.getUnknownCallReview(runId, ws.root) ?? null;
        if (!existing) {
          return reject(404, 'not_found', `未找到当前工作区下的未知副作用复核单 ${runId}`);
        }
        if (existing.status === 'resolved') {
          return reject(409, 'conflict', `复核单 ${runId} 已处于已裁决状态，不可重复提交`);
        }
        const reason = asStr(input.reason || input.attestation || input.note);
        const resolved = ctx.qualityGate!.resolveUnknownCallReview(runId, {
          decision: decisionRaw,
          ...(reason ? { reason } : {}),
          resolvedBy: asStr(input.resolvedBy) || 'human',
          workspaceRoot: ws.root,
        });
        if (!resolved) {
          return reject(404, 'not_found', `未找到当前工作区下的未知副作用复核单 ${runId}`);
        }
        ctx.emitChange(scope.projectId, ['other', 'executions', 'goals']);
        return okCommitted({ resolved: true, review: resolved });
      }

      case 'unknown-call-reviews/hold': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const held =
          runId && ctx.qualityGate
            ? ctx.qualityGate.holdUnknownCallReview(runId, {
                reason: asStr(input.reason),
                workspaceRoot: ws.root,
              })
            : null;
        ctx.emitChange(scope.projectId, ['other', 'executions']);
        return okCommitted({ held: Boolean(held), ...(held ? { review: held } : {}) });
      }

      case 'unknown-call-reviews/release-hold': {
        const revRef = asRec(input.reviewRef);
        const runId = asStr(input.runId) || asStr(revRef.runId);
        const released =
          runId && ctx.qualityGate
            ? ctx.qualityGate.releaseHoldUnknownCallReview(runId, {
                reason: asStr(input.reason),
                workspaceRoot: ws.root,
              })
            : null;
        ctx.emitChange(scope.projectId, ['other', 'executions']);
        return okCommitted({ released: Boolean(released), ...(released ? { review: released } : {}) });
      }

      case 'completion-policies/read':
        return okReady({
          policy: {
            content: {
              requirementKinds: ['command', 'invariant'],
              minimumRequiredRequirementsPerObligation: 1,
            },
          },
        });

      case 'verification/installed-checks':
        return okReady({
          checks: ws.checks.map((c) => ({
            checkId: c.checkId,
            command: c.command,
            cwd: '.',
            timeoutMs: 120_000,
          })),
        });

      case 'verification/round': {
        const roundRefInput = asRec(input.roundRef);
        const taskRefInput = asRec(input.taskRef);
        const gid = asStr(asRec(input.goalRef).goalId) || asStr(taskRefInput.goalId) || asStr(roundRefInput.goalId);
        const taskIdFilter = asStr(taskRefInput.taskId) || asStr(roundRefInput.taskId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        if (!epic) return reject(404, 'not_found', '找不到对应目标的验证轮次');

        const chainFromGate = ctx.qualityGate?.listVerificationChain({
          ticketId: epic.id,
          repoKey: epic.repoKey,
          epicId: epic.id,
          ...(taskIdFilter && taskIdFilter !== '__epic_gate__' ? { nodeId: taskIdFilter } : {}),
          workspaceRoot: ws.root,
        })?.rounds ?? [];

        const effectiveRounds =
          chainFromGate.length > 0
            ? chainFromGate
            : gates.map((g, idx) => ({
                runId: g.id,
                ticketId: g.ticketId,
                attempt: g.attempt,
                ordinal: idx + 1,
                predecessorRunId: idx > 0 ? gates[idx - 1]!.id : null,
                verdict: g.verdict,
                k3Effects: g.k3Effects,
                stopReason: g.evidence['stopReason'] === 'auto_rework_cap_reached' ? 'auto_rework_cap_reached' : null,
                escalated: g.verdict === 'escalated',
                createdAt: g.createdAt,
                outcomes: [],
                feedback: gateFeedbackText(g),
                review: null,
              }));

        const latestGate = gates.at(-1) ?? null;
        const latestRound = effectiveRounds.at(-1) ?? null;
        const reqState =
          latestRound === null
            ? epic.status === 'done'
              ? 'pass'
              : 'pending'
            : latestRound.verdict === 'pass'
              ? 'pass'
              : 'fail';
        const effectiveTaskId = taskIdFilter || '__epic_gate__';
        const headRoundRef = {
          aggregateType: 'VerificationRound' as const,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          goalId: epic.id,
          taskId: effectiveTaskId,
          runId: latestRound?.runId ?? `round-${epic.id}`,
        };

        return okReady({
          roundRef: headRoundRef,
          displayStatus: latestRound ? 'completed' : 'incomplete',
          outcome: reqState === 'pending' ? null : reqState,
          checks: latestRound
            ? [
                {
                  checkId: latestRound.runId,
                  phase: 'after',
                  outcome: latestRound.verdict === 'pass' ? 'pass' : 'fail',
                  incompleteCause: null,
                  command: 'Pre-PR QualityGate',
                  reason: latestRound.feedback ?? null,
                },
              ]
            : [],
          gaps: latestRound?.stopReason === 'auto_rework_cap_reached' ? [{ code: 'auto_rework_cap_reached' }] : [],
          chain: {
            ordinal: latestRound?.ordinal ?? 0,
            autoCount: effectiveRounds.length,
            reverify: null,
            rounds: effectiveRounds.map((r) => ({
              ordinal: r.ordinal,
              runId: r.runId,
              predecessorRunId: r.predecessorRunId,
              verdict: r.verdict,
              stopReason: r.stopReason,
              escalated: r.escalated,
              roundRef: {
                aggregateType: 'VerificationRound' as const,
                projectId: scope.projectId,
                workspaceId: scope.workspaceId,
                goalId: epic.id,
                taskId: effectiveTaskId,
                runId: r.runId,
              },
              status: 'finalized' as const,
              outcome: r.verdict === 'pass' ? 'pass' : 'fail',
              counts: {
                total: Math.max(1, r.outcomes.length),
                pass: r.verdict === 'pass' ? Math.max(1, r.outcomes.length) : r.outcomes.filter((o) => o.status === 'passed').length,
                fail: r.verdict === 'pass' ? 0 : Math.max(1, r.outcomes.filter((o) => o.status === 'failed').length),
              },
            })),
          },
          delivery: {
            obligations: [
              {
                obligationId: `obl-${epic.id}`,
                title: `${epic.title} · 构建与单元测试门禁`,
                requirementLevel: 'required',
                taskIds: epic.nodes.map((n) => n.id),
              },
            ],
            requirements: [
              {
                obligationId: `obl-${epic.id}`,
                obligationTitle: `${epic.title} · 质量检查`,
                requirementId: `req-${epic.id}-1`,
                requirementLevel: 'required',
                kind: 'command',
                description: latestGate ? gateFeedbackText(latestGate) : '待执行 Pre-PR 确定性质量门禁',
                state: reqState,
                checks: latestGate
                  ? [
                      {
                        roundOrdinal: latestRound?.ordinal ?? latestGate.attempt,
                        checkId: latestGate.id,
                        outcome: latestGate.verdict === 'pass' ? 'pass' : 'fail',
                        incompleteCause: null,
                        reportRef: null,
                        executor: 'system',
                        command: 'Pre-PR QualityGate',
                      },
                    ]
                  : [],
              },
            ],
            summary: {
              obligations: 1,
              requirements: 1,
              pass: reqState === 'pass' ? 1 : 0,
              fail: reqState === 'fail' ? 1 : 0,
              inconclusive: 0,
              pending: reqState === 'pending' ? 1 : 0,
              missing: 0,
              rounds: effectiveRounds.length,
            },
          },
        });
      }

      case 'verification/reverify': {
        // 支持前端真实 `predecessorRoundRef`，并向后兼容 `goalRef` / `taskRef`。
        const resolution = resolveReverifyTarget(ctx.qualityGate, ws, input);
        if (!resolution.target) {
          return resolution.error ?? reject(400, 'invalid', '无法定位原验证轮次');
        }
        try {
          await ctx.qualityGate!.evaluatePrePrGate(reverifyGateInput(resolution.target));
        } catch (err) {
          return reject(
            500,
            'gate_error',
            err instanceof Error ? err.message : String(err),
          );
        }
        ctx.emitChange(scope.projectId, ['tasks', 'goals']);
        return okCommitted({
          reverified: true,
          ticketId: resolution.target.ticketId,
          predecessorRunId: resolution.target.predecessorRunId,
        });
      }

      case 'activity/track': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        if (!epic) {
          return okReady({
            bars: [],
            hostRestarts: [],
            queriesIncluded: true,
            from: asStr(input.from),
            to: asStr(input.to),
            next: null,
            unplaced: { runs: 0, rounds: 0, gateRounds: 0 },
          });
        }
        const from = asStr(input.from) || epic.createdAt;
        const to = asStr(input.to) || new Date().toISOString();
        return okReady(
          projectActivityForEpic({
            scope,
            epic,
            gateRuns: gates,
            requests: ctx.requestThreads,
            recordedTotals,
            from,
            to,
          }).track,
        );
      }

      case 'activity/calendar': {
        const scopeIn = asRec(input.scope);
        const gid = asStr(asRec(scopeIn.goalRef).goalId);
        const from = asStr(input.from) || new Date(Date.now() - 86_400_000).toISOString();
        const to = asStr(input.to) || new Date().toISOString();
        const gran = input.granularity === 'day' ? 'day' : 'hour';
        const { epic, gates } = gid ? ctx.getEpicAndGates(ws, gid) : { epic: null, gates: [] };
        if (!epic) {
          return okReady({ granularity: gran, cells: [], windows: [{ granularity: gran, from, to }] });
        }
        return okReady(
          projectActivityForEpic({
            scope,
            epic,
            gateRuns: gates,
            requests: ctx.requestThreads,
            recordedTotals,
            from,
            to,
            granularity: gran,
          }).calendar,
        );
      }

      case 'activity/runs': {
        const refs = Array.isArray(input.runRefs) ? input.runRefs : [];
        return okReady({
          runs: refs.map((r) => {
            const ref = asRec(r);
            const found = ctx.findAttemptByRunId(ws, asStr(ref.runId));
            const metrics = found && found.epic.id === ref.goalId && ref.projectId === scope.projectId
              ? found.run.metrics : undefined;
            const usage = attemptUsage(metrics);
            const reason = usage.tokens === null ? 'no_history_locator' : null;
            return {
              runRef: r, status: reason ? 'unknown' : 'counted', reason,
              readings: { usage: { ...usage, growth: { tokens: null, complete: false }, reason } },
            };
          }),
        });
      }

      case 'activity/backfill':
        return okReady({ backfilled: true });

      case 'files/list': {
        const listed = await listWorkspaceFilesSafe(ws.root);
        return okReady(listed);
      }

      case 'files/read': {
        const rel = asStr(input.path);
        if (!rel) return reject(400, 'invalid', '缺少文件路径参数');
        const version = asRec(input.version);
        try {
          const data = asStr(version.kind) === 'git'
            ? await readWorkspaceGitFileSafe(ws.root, rel, asStr(version.commit) || 'HEAD')
            : await readWorkspaceFileSafe(ws.root, rel);
          return okReady(data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === '文件超过大小上限' || msg === '不支持二进制文件' || msg.startsWith('文件过大（')) {
            return reject(400, 'unsupported', msg);
          }
          if (msg.includes('越界') || msg.includes('非法') || msg === '路径超出工作区根目录') {
            return reject(403, 'forbidden', msg);
          }
          return reject(404, 'not_found', msg);
        }
      }

      case 'files/save': {
        if (!ws.writeAllowed) {
          return reject(403, 'forbidden', '当前工作区已关闭写权限');
        }
        const rel = asStr(input.path);
        const content = typeof input.content === 'string' ? input.content : null;
        if (!rel || content === null) {
          return reject(400, 'invalid', '缺少 path 或 content');
        }
        try {
          const expectedDigest = asStr(input.expectedDigest) || null;
          const saved = await saveWorkspaceFileSafe(ws.root, rel, content, expectedDigest);
          ctx.emitChange(scope.projectId, ['architecture', 'tasks']);
          return okReady(saved);
        } catch (err) {
          const code = (err as Error & { code?: string }).code;
          if (code === 'revision_conflict') {
            return reject(409, 'revision_conflict', (err as Error).message);
          }
          return reject(403, 'forbidden', err instanceof Error ? err.message : String(err));
        }
      }

      case 'files/uncommitted': {
        const requestedPaths = Array.isArray(input.paths)
          ? input.paths.filter((p): p is string => typeof p === 'string')
          : undefined;
        const result = await collectGitUncommitted(ws.root, requestedPaths);
        return okReady(result);
      }

      case 'files/external-symbols': {
        const relPath = asStr(input.path).trim();
        if (!relPath) {
          return okReady({
            status: 'not_found',
            path: '',
            language: 'unknown',
            totalExports: 0,
            importerCount: 0,
            unreferencedExportCount: 0,
            symbols: [],
          });
        }
        if (!ctx.codeAnalysis) {
          return okReady({
            status: 'unsupported',
            path: relPath,
            language: 'unknown',
            totalExports: 0,
            importerCount: 0,
            unreferencedExportCount: 0,
            symbols: [],
          });
        }
        const cached = await ctx.getOrCaptureFileGraph(ws);
        const result = await ctx.codeAnalysis.listFileExternalSymbols(ws.root, relPath, {
          ...(cached ? { fileGraph: cached.graph } : {}),
        });
        return okReady(result);
      }

      case 'traces/export': {
        const workspaceEpics = ctx.listEpicsForWorkspace(ws);
        const requestedGid = asStr(asRec(input.goalRef).goalId) || asStr(input.epicId);
        const targetEpic = requestedGid
          ? workspaceEpics.find((e) => e.id === requestedGid)
          : workspaceEpics[0];
        if (!targetEpic) {
          return reject(404, 'not_found', '当前工作区找不到可供导出轨迹的 Epic 目标');
        }
        const bundle = await exportEpicEvalBundle(
          {
            rolesEpic: ctx.rolesEpic,
            qualityGate: ctx.qualityGate,
            codeAnalysis: ctx.codeAnalysis,
            workbenchGraph: ctx.workbenchGraph,
            getRunSteps: (runId, root, sessionId) =>
              ctx.runStepStore.getEntry(runId, root ?? ws.root, sessionId)?.steps ?? [],
          },
          {
            epicId: targetEpic.id,
            workspaceRoot: ws.root,
            projectId: scope.projectId,
            // 经 HTTP 路由导出时强制开启密钥脱敏，禁止调用方绕过脱敏。
            redactSecrets: true,
          },
        );
        const fmt = asStr(input.format).toLowerCase();
        if (fmt === 'jsonl') {
          return okReady({
            format: 'jsonl',
            content: formatEvalBundleJsonl(bundle),
            bundle,
          });
        }
        return okReady(bundle);
      }

      case 'commands/read': {
        const cmdId = asStr(input.commandId);
        const found = cmdId ? lookupCommand(ctx, scope, cmdId) : latestCommandInScope(ctx, scope);
        if (!found) {
          return okReady({
            state: 'settled',
            stdout: '',
            stderr: '',
            outputTruncated: false,
            exitCode: null,
            signal: null,
            timedOut: false,
            cancelled: false,
            error: null,
            executionMs: null,
          });
        }
        return okReady({
          state: found.state,
          stdout: found.stdout,
          stderr: found.stderr,
          outputTruncated: false,
          exitCode: found.exitCode,
          signal: found.signal ?? null,
          timedOut: found.timedOut === true,
          cancelled: found.cancelled ?? false,
          error: found.error ?? null,
          executionMs: found.executionMs,
        });
      }

      case 'commands/start': {
        if (!ws.commandsAllowed) {
          return reject(403, 'forbidden', '工作区已禁用命令执行');
        }
        const checkId = asStr(input.checkId);
        const spec = ws.checks.find((c) => c.checkId === checkId);
        if (!spec) {
          return reject(404, 'not_found', `未安装检查项 ${checkId}`);
        }
        const commandId = `cmd-${randomUUID().slice(0, 8)}`;
        const startedAt = new Date().toISOString();
        const entry: UiCommandRun = {
          commandId,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          checkId,
          command: spec.command,
          cwd: '.',
          state: 'running',
          stdout: '',
          stderr: '',
          exitCode: null,
          startedAt,
          executionMs: null,
          cancelled: false,
          timedOut: false,
          signal: null,
          error: null,
        };
        ctx.commands.set(scopedRecordKey(scope.projectId, scope.workspaceId, commandId), entry);
        ctx.emitChange(scope.projectId, ['command']);

        // detached 让 `sh` 成为独立进程组组长，stop 时可整组终止后台子进程。
        const child = spawn('/bin/sh', ['-c', spec.command], {
          cwd: ws.root,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const maxBytes = 1024 * 1024;
        child.stdout?.on('data', (chunk: Buffer) => {
          entry.stdout = (entry.stdout + chunk.toString('utf8')).slice(0, maxBytes);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          entry.stderr = (entry.stderr + chunk.toString('utf8')).slice(0, maxBytes);
        });
        child.on('error', (err: Error) => {
          // 启动/执行错误必须记录真实 error 与非零退出，不能误记为 exitCode: 0。
          entry.error = err.message;
          entry.stderr = (entry.stderr + err.message).slice(0, maxBytes);
          entry.exitCode = entry.exitCode === null ? 1 : entry.exitCode;
          finalizeCommand(ctx, scope, entry);
        });
        const timeoutTimer = setTimeout(() => {
          if (entry.state !== 'running') return;
          void terminateCommandGroup(ctx, scope, entry, 'timeout');
        }, 60_000);
        child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
          clearTimeout(timeoutTimer);
          entry.exitCode = typeof code === 'number' ? code : signal ? 1 : (entry.error ? 1 : entry.exitCode);
          entry.signal = signal ?? entry.signal ?? null;
          // 若正在进行进程组终止，留给 terminateCommandGroup 在确认整组退出后统一结算。
          if (!entry.termination) {
            finalizeCommand(ctx, scope, entry);
          }
        });
        entry.child = child;
        entry.pid = child.pid ?? undefined;
        return okReady({ commandId, handle: { commandId }, pid: child.pid ?? null });
      }

      case 'commands/stop': {
        const cmdId = asStr(input.commandId);
        if (!cmdId) return reject(400, 'invalid', '缺少 commandId');
        const entry = lookupCommand(ctx, scope, cmdId);
        if (!entry) return reject(404, 'not_found', `未找到命令 ${cmdId}`);
        if (entry.state === 'settled') {
          return okReady({
            stopped: false,
            alreadySettled: true,
            cancelled: entry.cancelled ?? false,
            signal: entry.signal ?? null,
          });
        }
        // 与超时共用同一个可重入的进程组终止 promise，保证只结算一次；整组未退出时诚实报错。
        await terminateCommandGroup(ctx, scope, entry, 'stop');
        if (commandGroupAlive(entry.pid ?? entry.child?.pid)) {
          return reject(500, 'stop_failed', `命令 ${cmdId} 的进程组在超时后仍未完全退出`);
        }
        return okReady({ stopped: true, cancelled: entry.cancelled === true, signal: entry.signal ?? null });
      }

      case 'materials/open':
        return okReady({ body: '' });

      case 'network/read':
        return okReady({ entries: [] });

    default:
      return null;
  }
}

/** 精确解析旧引用 `run-<goalId>-<taskId>-<attempt>`（完整结构，非任意子串）。 */
function legacyRunReference(
  epic: EpicRecord,
  goalId: string,
  runId: string,
): { node: EpicRecord['nodes'][number]; attempt?: number } | null {
  const prefix = `run-${goalId}-`;
  if (!runId.startsWith(prefix)) return null;
  const match = /^(.*)-(\d+)$/.exec(runId.slice(prefix.length));
  if (!match) return null;
  const taskId = match[1]!;
  const attempt = Number.parseInt(match[2]!, 10);
  const node = epic.nodes.find((n) => n.id === taskId);
  return node ? { node, ...(Number.isSafeInteger(attempt) ? { attempt } : {}) } : null;
}

function desiredStateOf(kind: string): 'paused' | 'running' | 'cancelled' | 'steered' {
  return kind === 'pause' ? 'paused' : kind === 'resume' ? 'running' : kind === 'steer' ? 'steered' : 'cancelled';
}

function lookupControlRecord(ctx: AdapterRouteContext, scope: CoreScope, intentId: string): UiControlRecord | undefined {
  const record = ctx.controlRecords.get(scopedRecordKey(scope.projectId, scope.workspaceId, intentId));
  return record && record.projectId === scope.projectId && record.workspaceId === scope.workspaceId
    ? record
    : undefined;
}

function latestControlForRun(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  runId: string,
  goalId?: string,
  taskId?: string,
): UiControlRecord | undefined {
  return [...ctx.controlRecords.values()]
    .filter((r) =>
      r.projectId === scope.projectId
      && r.workspaceId === scope.workspaceId
      && r.runId === runId
      && (goalId === undefined || r.goalId === goalId)
      && (taskId === undefined || r.taskId === taskId))
    .at(-1);
}

function latestControlInScope(ctx: AdapterRouteContext, scope: CoreScope): UiControlRecord | undefined {
  return [...ctx.controlRecords.values()]
    .filter((r) => r.projectId === scope.projectId && r.workspaceId === scope.workspaceId)
    .at(-1);
}

function lookupWorkflowDriver(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  driverId: string,
): UiWorkflowDriverRecord | undefined {
  const record = ctx.workflowDrivers.get(scopedRecordKey(scope.projectId, scope.workspaceId, driverId));
  return record && record.projectId === scope.projectId && record.workspaceId === scope.workspaceId
    ? record
    : undefined;
}

function latestDriverForGoal(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  goalId: string,
): UiWorkflowDriverRecord | undefined {
  return [...ctx.workflowDrivers.values()]
    .filter((d) => d.projectId === scope.projectId && d.workspaceId === scope.workspaceId && d.goalId === goalId)
    .at(-1);
}

/** 从真实 Epic/节点与未决等待派生驱动器状态与等待列表。 */
function deriveDriverWaits(epic: EpicRecord | null): {
  waits: Array<Record<string, unknown>>;
  goalBlocked: Record<string, string>;
} {
  const waits: Array<Record<string, unknown>> = [];
  const goalBlocked: Record<string, string> = {};
  for (const node of epic?.nodes ?? []) {
    const latest = (node.attempts ?? []).at(-1);
    const unmergedKeep =
      latest?.status === 'passed'
      && (latest.mergePolicy ?? node.mergePolicy) === 'keep_branch'
      && latest.worktreeMerged !== true;
    let reason = '';
    if (node.status === 'awaiting_decision' || unmergedKeep) reason = `node_review_pending:${node.id}`;
    else if (node.status === 'blocked') reason = node.statusReason?.trim() || 'dispatch';
    else if (node.status === 'paused') reason = 'human_continue';
    else if (node.status === 'failed') reason = 'rework_blocked';
    if (reason !== '') {
      waits.push({ taskId: node.id, reason });
      goalBlocked[node.id] = reason.split(':')[0]!;
    }
  }
  return { waits, goalBlocked };
}

function lookupCommand(ctx: AdapterRouteContext, scope: CoreScope, commandId: string): UiCommandRun | undefined {
  const entry = ctx.commands.get(scopedRecordKey(scope.projectId, scope.workspaceId, commandId));
  return entry && entry.projectId === scope.projectId && entry.workspaceId === scope.workspaceId
    ? entry
    : undefined;
}

function latestCommandInScope(ctx: AdapterRouteContext, scope: CoreScope): UiCommandRun | undefined {
  return [...ctx.commands.values()]
    .filter((c) => c.projectId === scope.projectId && c.workspaceId === scope.workspaceId)
    .at(-1);
}

function commandGroupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killCommandGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function waitForCommandGroupExit(
  child: UiCommandRun['child'],
  pid: number | undefined,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const started = Date.now();
    let closed = child === undefined || child.exitCode !== null || child.signalCode !== null;
    const onClose = (): void => {
      closed = true;
    };
    child?.once('close', onClose);
    const cleanup = (): void => {
      child?.off('close', onClose);
    };
    const tick = (): void => {
      if (closed && !commandGroupAlive(pid)) {
        cleanup();
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        cleanup();
        resolve();
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

function finalizeCommand(ctx: AdapterRouteContext, scope: CoreScope, entry: UiCommandRun): void {
  if (entry.state === 'settled') return;
  entry.state = 'settled';
  entry.executionMs = entry.executionMs ?? Math.max(0, Date.now() - Date.parse(entry.startedAt));
  ctx.emitChange(scope.projectId, ['command']);
}

/** 超时与手动 stop 共用同一个可重入的进程组终止 promise，只结算一次。 */
function terminateCommandGroup(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  entry: UiCommandRun,
  reason: 'timeout' | 'stop',
): Promise<void> {
  if (entry.termination) return entry.termination;
  const child = entry.child;
  const pid = entry.pid ?? child?.pid ?? undefined;
  const promise = (async (): Promise<void> => {
    if (entry.state === 'settled') return;
    entry.state = 'stopping';
    if (reason === 'stop') entry.cancelled = true;
    else entry.timedOut = true;

    if (!killCommandGroup(pid, 'SIGTERM')) {
      try {
        child?.kill('SIGTERM');
      } catch {
        // 进程已退出时忽略。
      }
    }
    await waitForCommandGroupExit(child, pid, 2000);

    if (commandGroupAlive(pid) || (child !== undefined && child.exitCode === null && child.signalCode === null)) {
      if (!killCommandGroup(pid, 'SIGKILL')) {
        try {
          child?.kill('SIGKILL');
        } catch {
          // 进程已退出时忽略。
        }
      }
      await waitForCommandGroupExit(child, pid, 2000);
    }
    finalizeCommand(ctx, scope, entry);
  })();
  entry.termination = promise;
  return promise;
}

/** 将控制记录投影为 `ControlIntentSnapshotV1` 兼容的回读结构。 */
function controlSnapshotOf(record: UiControlRecord): Record<string, unknown> {
  return {
    schemaVersion: 1,
    ref: {
      aggregateType: 'ControlIntent',
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      intentId: record.intentId,
    },
    runRef: {
      aggregateType: 'Run',
      projectId: record.projectId,
      goalId: record.goalId,
      taskId: record.taskId,
      runId: record.runId,
    },
    kind: record.kind,
    desiredState: desiredStateOf(record.kind),
    reason: record.reason,
    requestedAt: record.requestedAt,
    requestedBy: { kind: 'human' },
    revision: 1,
    status: record.status,
  };
}

/** 优先使用总量。缓存命中已计入输入，不再相加。 */
export function attemptUsage(metrics?: Record<string, number>) {
  const read = (...keys: string[]) => keys.map((key) => metrics?.[key])
    .find((n): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0);
  const total = read('totalTokens', 'total_tokens', 'tokens');
  const input = read('inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens');
  const output = read('outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens');
  return {
    tokens: total ?? (input === undefined && output === undefined ? null : (input ?? 0) + (output ?? 0)),
    complete: total !== undefined || (input !== undefined && output !== undefined),
  };
}
