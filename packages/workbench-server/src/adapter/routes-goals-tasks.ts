/**
 * `@dsh-workbench/workbench-server` Goals / Tasks / Graph 路由处理器。
 */
import * as path from 'node:path';
import type { EpicRecord } from '@dsh-workbench/roles-epic';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import {
  buildOverlayConflictCards,
  collectAggregatedOverlayCollisions,
} from './project-architecture.js';
import {
  projectEpicToGoalDisplay,
  projectEpicToGoalRow,
  projectEpicToTaskGraph,
} from './project-tasks.js';
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  cursorFromIso,
  dutyForRoleName,
  makeGoalRef,
  mapNodeStatusToPhase,
  okCommitted,
  okReady,
  presetSessionId,
  realCommitOid,
  reject,
  scopedRecordKey,
  type AdapterResponse,
  type NodeCommitReceipt,
  type WorkspaceRegistration,
} from './shared.js';

/** 从请求 `meta.expected` 中读取某个 ref 的预期版本；缺失返回 null。 */
function expectedRevisionOf(
  meta: Record<string, unknown>,
  match: (ref: Record<string, unknown>) => boolean,
): number | null {
  const expected = Array.isArray(meta.expected) ? meta.expected : [];
  for (const entry of expected) {
    const ref = asRec(asRec(entry).ref);
    const revision = asRec(entry).revision;
    if (match(ref) && typeof revision === 'number' && Number.isSafeInteger(revision)) {
      return revision;
    }
  }
  return null;
}

/** 合入失败时把节点退回“待审”，绝不标 done。 */
function markAwaitingReview(rolesEpic: Exclude<AdapterRouteContext['rolesEpic'], undefined>, epicId: string, nodeId: string): void {
  rolesEpic.updateNodeStatus(epicId, nodeId, 'awaiting_decision');
}

const ANOMALY_CODE_LABELS: Record<string, string> = {
  failed_redline: '触发红线失败',
  compile_or_crash: '编译或运行崩溃',
  test_failure: '测试未通过',
  timeout: '执行超时',
  gate_failed: '质量门禁未通过',
  discarded: '结果未采纳',
  watchdog_timeout: '巡检超时',
  redline: '触发红线',
};

const REUSE_VERDICT_LABELS: Record<string, string> = {
  discard: '结果未复用',
  discarded: '结果未复用',
  reusable: '可复用',
  salvageable: '部分可复用',
};

function capSummaryText(text: string, maxLen = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen - 1).trimEnd() + '…';
}

function replaceAnomalyCodes(text: string): string {
  let out = text;
  for (const [code, label] of Object.entries(ANOMALY_CODE_LABELS)) {
    out = out.replace(new RegExp(`\\b${code}\\b`, 'g'), label);
  }
  return out;
}

/** 将原始异常状态码与嵌入 JSON 摘要整理为简短、可读的中文说明。 */
export function summarizeAnomalyReason(raw: string | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '异常中断';

  const parts: string[] = [];
  const pushPart = (value: string) => {
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (cleaned && !parts.includes(cleaned)) parts.push(cleaned);
  };

  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    const prefix = text.slice(0, jsonStart).trim();
    if (prefix) pushPart(replaceAnomalyCodes(prefix));

    const jsonSlice = text.slice(jsonStart, jsonEnd + 1);
    try {
      const parsed = asRec(JSON.parse(jsonSlice));
      const category = asStr(parsed.failureCategory).trim();
      if (category) {
        pushPart(ANOMALY_CODE_LABELS[category] ?? category);
      }
      const reuse = asStr(parsed.reuseVerdict).trim();
      if (reuse) {
        pushPart(REUSE_VERDICT_LABELS[reuse] ?? `复用判定：${reuse}`);
      }
      for (const field of ['reason', 'summary', 'message'] as const) {
        const msg = asStr(parsed[field]).trim();
        if (msg) pushPart(replaceAnomalyCodes(msg));
      }
      if (Array.isArray(parsed.watchdogActions) && parsed.watchdogActions.length > 0) {
        pushPart(`巡检动作 ${parsed.watchdogActions.length} 项`);
      }
      const suffix = text.slice(jsonEnd + 1).trim();
      if (suffix) pushPart(replaceAnomalyCodes(suffix));
      if (parts.length > 0) return capSummaryText(parts.join('；'));
    } catch {
      // JSON 非法或被截断时回退到纯文本码替换。
    }
  }

  const fallback = replaceAnomalyCodes(text);
  return capSummaryText(fallback || '异常中断');
}

/** 同一 `(epicId, nodeId)` 串行化提交/返工，防止并发覆盖。 */
async function withNodeCommitLock<T>(
  ctx: AdapterRouteContext,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = ctx.nodeCommitLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const settled = run.then(() => undefined, () => undefined);
  ctx.nodeCommitLocks.set(key, settled);
  try {
    return await run;
  } finally {
    if (ctx.nodeCommitLocks.get(key) === settled) ctx.nodeCommitLocks.delete(key);
  }
}

export async function handleGoalsTasksRoute(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  ws: WorkspaceRegistration,
  route: string,
  input: Record<string, unknown>,
  meta: Record<string, unknown> = {},
): Promise<AdapterResponse | null> {
  switch (route) {
      // Goals & Epics
      // -------------------------------------------------------------------
      case 'goals/list': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const goals = epics.map((epic, i) =>
          projectEpicToGoalRow(scope, epic, i + 1, ctx.collectGatesForEpic(epic), i),
        );
        return okReady({
          goals,
          sourceCursor: cursorFromIso(new Date().toISOString()),
        });
      }

      case 'goals/read': {
        const goalId = asStr(input.goalId) || asStr(asRec(input.goalRef).goalId);
        const epics = ctx.listEpicsForWorkspace(ws);
        const idx = epics.findIndex((e) => e.id === goalId);
        if (idx < 0) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        const epic = epics[idx]!;
        const autonomy = ctx.goalAutonomy.get(epic.id) ?? 'after_plan_confirmation';
        return okReady({
          goal: {
            ref: makeGoalRef(scope.projectId, epic.id),
            objective: epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title,
            revision: Math.max(1, epic.revision ?? 1),
            workspaceRef: {
              aggregateType: 'Workspace',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
            },
            settings: {
              schemaVersion: 1,
              autonomy,
              order: idx,
              waitForGoalRef: null,
              parallelRisks: [],
            },
          },
          ordinal: idx + 1,
        });
      }

      case 'goals/display': {
        const goalRef = asRec(input.goalRef);
        const goalId = asStr(goalRef.goalId) || asStr(input.goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, goalId);
        if (!epic) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        return okReady(projectEpicToGoalDisplay(scope, epic, gates));
      }

      case 'goals/delivery': {
        const goalRef = asRec(input.goalRef);
        const goalId = asStr(goalRef.goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, goalId);
        if (!epic) return reject(404, 'not_found', `目标 ${goalId} 不存在`);
        const secretary = { projectId: scope.projectId, sessionId: presetSessionId('secretary') };
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        const nodes = graph.tasks.map((t) => ({
          task: {
            taskId: t.definition.taskId,
            title: t.definition.title,
            taskKind: t.definition.taskKind,
            requirementLevel: t.definition.requirementLevel,
            disposition: t.disposition,
            phase: t.effectivePhase,
          },
          reduction:
            t.effectivePhase === 'satisfied'
              ? { revision: 1, phase: 'satisfied', reducedAt: epic.updatedAt }
              : null,
          runs: t.execution ? [t.execution] : [],
          files: (t.definition.plannedFiles ?? []).map((p) => ({
            path: p,
            blob: null,
            sharedWithGoalRefs: [],
          })),
          review: epic.status === 'done' ? { review: { kind: 'committed' as const } } : null,
          pending: false,
          draft: null,
        }));
        const accepted = ctx.answeredCards.get(`delivery-accepted:${epic.id}`);
        return okReady({
          goal: {
            revision: Math.max(1, epic.revision ?? 1),
            workspaceRef: { projectId: scope.projectId, workspaceId: scope.workspaceId },
            settings: { autonomy: ctx.goalAutonomy.get(epic.id) ?? 'after_plan_confirmation' },
            objective: epic.objective ? `${epic.title}\n\n${epic.objective}` : epic.title,
          },
          phaseRevision: 1,
          acceptance: accepted ? { kind: 'accepted', acceptedAt: accepted.respondedAt } : null,
          nodes,
          secretary,
        });
      }

      case 'goals/conflicts': {
        const epics = ctx.listEpicsForWorkspace(ws);
        // 聚合来自图谱雷达与 Epic 派发器的活跃碰撞，仅在存在真实碰撞时生成冲突卡。
        const aggregated = await collectAggregatedOverlayCollisions(
          ctx.workbenchGraph,
          ctx.rolesEpic,
          ws.root,
          { epics },
        );
        const cards = buildOverlayConflictCards(scope, epics, aggregated.overlayCollisions, {
          detectedAt: aggregated.detectedAt,
          epicIdsByCollisionKey: aggregated.epicIdsByCollisionKey,
        });
        return okReady({
          cards,
          footprintCompleteness: epics.map((e) => ({
            goalRef: makeGoalRef(scope.projectId, e.id),
            complete: true,
          })),
          overlayCollisions: aggregated.overlayCollisions,
          overlayAvailability: aggregated.overlayAvailability,
        });
      }

      case 'goals/overlap-gates': {
        const goalFilter = asStr(asRec(input.goalRef).goalId) || asStr(input.goalId);
        const epics = ctx.listEpicsForWorkspace(ws).filter((e) => !goalFilter || e.id === goalFilter);
        const gates: Array<Record<string, unknown>> = [];
        for (const epic of epics) {
          const rawGates = ctx.rolesEpic?.listOverlapGates?.(epic.id, ws.root) ?? [];
          for (const g of rawGates) {
            const candidateNode = epic.nodes.find((n) => n.id === g.candidateNodeId);
            const moduleId = candidateNode?.moduleId ?? 'root';
            gates.push({
              gateId: g.gateId,
              epicId: g.epicId,
              candidateNodeId: g.candidateNodeId,
              conflictingNodeIds: g.conflictingNodeIds,
              status: g.status,
              createdAt: g.createdAt,
              releasedAt: g.releasedAt ?? null,
              ref: {
                aggregateType: 'ModuleOverlapGate',
                projectId: scope.projectId,
                goalId: epic.id,
                taskId: g.candidateNodeId,
                moduleId,
              },
              revision: 1,
              waiting: { projectId: scope.projectId, goalId: epic.id, taskId: g.candidateNodeId },
              moduleId,
              running: g.conflictingNodeIds.map((tid) => ({
                task: { projectId: scope.projectId, goalId: epic.id, taskId: tid },
              })),
              noteRequest: null,
              release:
                g.status === 'released'
                  ? {
                      releasedAt: g.releasedAt ?? null,
                      releasedBy: g.releasedBy ?? 'human',
                      reason: g.resolution ?? '',
                    }
                  : null,
            });
          }
        }
        // 附带聚合后的 Worktree Overlay 碰撞列表与可用性，保持原有 gates 字段完全向后兼容。
        const aggregated = await collectAggregatedOverlayCollisions(
          ctx.workbenchGraph,
          ctx.rolesEpic,
          ws.root,
          { ...(goalFilter ? { epicId: goalFilter } : {}), epics },
        );
        return okReady({
          gates,
          overlayCollisions: aggregated.overlayCollisions,
          overlayAvailability: aggregated.overlayAvailability,
        });
      }

      case 'goals/overlap-release': {
        const ref = asRec(input.ref ?? input.gateRef);
        const epicId = asStr(input.goalId ?? input.epicId ?? ref.goalId);
        let gateId = asStr(input.gateId);
        const candidateTaskId = asStr(input.taskId ?? ref.taskId);
        if (!gateId && epicId && candidateTaskId && ctx.rolesEpic) {
          const matched = ctx.rolesEpic
            .listOverlapGates(epicId, ws.root)
            .find((g) => g.candidateNodeId === candidateTaskId && g.status === 'open');
          gateId = matched?.gateId ?? '';
        }
        const released =
          ctx.rolesEpic && epicId && gateId
            ? ctx.rolesEpic.releaseOverlapGate(epicId, gateId, {
                releasedBy: asStr(input.releasedBy) || 'human',
                resolution: asStr(input.reason ?? input.resolution),
                workspaceRoot: ws.root,
              })
            : null;
        if (released) {
          ctx.emitChange(scope.projectId, ['goals', 'tasks']);
        }
        return {
          httpStatus: 200,
          body: {
            status: 'released',
            value: {
              released: Boolean(released),
              ...(released ? { gate: released } : {}),
            },
          },
        };
      }

      case 'goals/adviser-queue':
        return okReady({
          ref: {
            aggregateType: 'GoalAdviserQueue',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
          },
          revision: 1,
          schemaVersion: 1,
          entries: [],
        });

      case 'goals/reorder': {
        const goalOrder = Array.isArray(input.goalOrder) ? input.goalOrder : [];
        goalOrder.forEach((ref, idx) => {
          const gid = asStr(asRec(ref).goalId);
          if (gid) ctx.goalOrderOverride.set(gid, idx);
        });
        await ctx.saveLocalState(ws);
        ctx.emitChange(scope.projectId, ['goals']);
        return okCommitted({ reordered: true });
      }

      case 'goals/settings/set': {
        const goalRef = asRec(input.goalRef);
        const gid = asStr(goalRef.goalId);
        const autonomy = asStr(asRec(input.settings).autonomy);
        if (gid && (autonomy === 'every_step' || autonomy === 'after_plan_confirmation')) {
          ctx.goalAutonomy.set(gid, autonomy);
        }
        await ctx.saveLocalState(ws);
        ctx.emitChange(scope.projectId, ['goals']);
        return okCommitted({ updated: true });
      }

      case 'goals/control': {
        const goalRef = asRec(input.goalRef);
        const gid = asStr(goalRef.goalId);
        const kind = asStr(input.kind);
        if (ctx.rolesEpic && gid && kind === 'cancel') {
          ctx.rolesEpic.cancelEpic(gid);
          ctx.emitChange(scope.projectId, ['goals', 'tasks', 'executions']);
        }
        return okCommitted({
          fanOut: { problem: null, runs: [], continuations: [] },
        });
      }

      case 'goals/confirm-draft': {
        const roles = ctx.rolesEpic;
        if (!roles) return reject(503, 'unavailable', '目标服务不可用');
        const index = input.index ?? 0;
        if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
          return reject(400, 'invalid', '草稿序号无效');
        }
        const referencedGoal = asStr(asRec(input.goalRef).goalId).trim();
        const directGoal = asStr(input.goalId).trim();
        if ((input.goalRef !== undefined && !referencedGoal) || (input.goalId !== undefined && !directGoal)
          || (referencedGoal && directGoal && referencedGoal !== directGoal)) {
          return reject(400, 'invalid', '目标引用无效或不一致');
        }
        const goalId = referencedGoal || directGoal;
        const qid = asStr(asRec(input.round).queryJobId).trim();
        if (input.round !== undefined && goalId) return reject(400, 'invalid', '不能同时指定轮次草稿与已有目标');
        if (input.index !== undefined && input.round === undefined) return reject(400, 'invalid', '草稿序号需要对应轮次');
        const round = qid ? ctx.requestThreads.flatMap(t => t.rounds).find(r => r.queryJobId === qid) : undefined;
        const item = round?.goalCardDrafts[index];
        if (input.round !== undefined && !item) return reject(404, 'not_found', '找不到指定轮次的草稿');
        if (item?.confirmedGoalRef) {
          const existing = ctx.getEpicAndGates(ws, item.confirmedGoalRef.goalId).epic;
          if (!existing) return reject(404, 'not_found', '已确认的目标不存在');
          return okCommitted({ confirmed: true, goalRef: item.confirmedGoalRef });
        }
        if (item && !item.draft.objective.trim()) return reject(400, 'invalid', '草稿目标不能为空');
        const objective = item?.draft.objective.trim() || asStr(input.objective).trim();
        const title = item?.draft.objective.trim() || asStr(input.title).trim() || objective;
        let epic: EpicRecord;
        if (!goalId && title) {
          epic = roles.createEpic({
            repoKey: path.resolve(ws.root), title,
            objective: item ? item.draft.completion.join('\n') : objective || title,
            nodes: [{ id: 'task-1', title, assigneeRole: 'worker', dependsOn: [] }],
          });
        } else {
          const candidates = goalId ? [ctx.getEpicAndGates(ws, goalId).epic] : ctx.listEpicsForWorkspace(ws);
          const drafts = candidates.filter(e => e !== null && (e.status === 'draft' || e.status === 'awaiting_confirm'));
          if (!drafts.length) return reject(404, 'not_found', '没有可确认的目标草稿');
          if (drafts.length > 1) return reject(400, 'invalid', '请指定要确认的目标');
          epic = roles.confirmEpic(drafts[0]!.id);
        }
        const goalRef = makeGoalRef(scope.projectId, epic.id);
        if (item) item.confirmedGoalRef = goalRef;
        ctx.emitChange(scope.projectId, ['goals', 'tasks']);
        return okCommitted({ confirmed: true, goalRef });
      }

      case 'goals/accept-delivery': {
        const gid = asStr(asRec(input.goalRef).goalId) || asStr(input.goalId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        if (!epic) return reject(404, 'not_found', `目标 ${gid} 不存在`);
        const acceptKey = `delivery-accepted:${epic.id}`;
        if (ctx.answeredCards.has(acceptKey)) {
          return reject(400, 'invalid', 'the delivery was already accepted');
        }
        const acceptedAt = new Date().toISOString();
        ctx.answeredCards.set(acceptKey, { optionId: 'accept_delivery', text: '', respondedAt: acceptedAt });
        await ctx.saveLocalState(ws);
        ctx.emitChange(scope.projectId, ['goals', 'tasks']);
        return okCommitted({ accepted: true, acceptedAt });
      }

      case 'goals/accept-partial': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const epic = ctx.rolesEpic?.getEpic(gid);
        if (epic && ctx.rolesEpic) {
          for (const n of epic.nodes) {
            if (n.status !== 'done') {
              ctx.rolesEpic.updateNodeStatus(epic.id, n.id, 'done');
            }
          }
          ctx.emitChange(scope.projectId, ['goals', 'tasks']);
        }
        return okCommitted({ accepted: true });
      }

      case 'goals/copy-draft':
        return okReady({
          draft: { objective: '继续完善交付成果', completion: [], autonomy: 'after_plan_confirmation' },
        });

      case 'goals/copy-confirm':
        return okCommitted({ copied: true });

      // -------------------------------------------------------------------
      // Tasks & Graph
      // -------------------------------------------------------------------
      case 'tasks/query': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        if (!epic) return reject(404, 'not_found', '该目标尚未制定执行计划');
        return okReady(projectEpicToTaskGraph(scope, epic, gates));
      }

      case 'tasks/timeline': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        if (!epic) return okReady({ tasks: [] });
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        return okReady({
          tasks: graph.tasks.map((t) => ({
            taskRef: t.ref,
            events: [
              {
                at: epic.updatedAt,
                phase: t.effectivePhase,
                disposition: t.disposition,
              },
            ],
          })),
        });
      }

      case 'tasks/requeue': {
        const triple = asRec(input.taskRef ?? input.task);
        const gid = asStr(triple.goalId);
        const tid = asStr(triple.taskId);
        if (ctx.rolesEpic && gid && tid) {
          ctx.rolesEpic.updateNodeStatus(gid, tid, 'pending');
          ctx.emitChange(scope.projectId, ['tasks', 'executions']);
        }
        return okCommitted({ requeued: true });
      }

      case 'tasks/hold/release': {
        const triple = asRec(input.taskRef);
        const gid = asStr(triple.goalId);
        const tid = asStr(triple.taskId);
        if (ctx.rolesEpic && gid && tid) {
          const epic = ctx.rolesEpic.getEpic(gid);
          const node = epic?.nodes.find((n) => n.id === tid);
          if (node && node.status === 'blocked') {
            ctx.rolesEpic.updateNodeStatus(gid, tid, 'pending');
            ctx.emitChange(scope.projectId, ['tasks']);
          }
        }
        return okCommitted({ released: true });
      }

      case 'graph/detail': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const nodeSpec = asRec(input.node);
        const taskId = asStr(asRec(nodeSpec.ref).taskId);
        const section = asStr(input.section) || 'summary';
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        const row = graph?.tasks.find((t) => t.definition.taskId === taskId) ?? null;

        if (section === 'participants') {
          const epicNode = epic?.nodes.find((n) => n.id === taskId);
          const duty = epicNode ? dutyForRoleName(epicNode.assigneeRole) : 'reviewer';
          const sid = epicNode?.sessionId || epicNode?.lineRef || presetSessionId(duty);
          return okReady({
            items: [
              {
                key: { projectId: scope.projectId, sessionId: sid },
                name: { source: 'duty_only', primary: duty, extraCount: 0, ordinal: null, tasks: [], goalRef: null, complete: true },
                status: { own: row?.effectivePhase === 'running' ? 'working' : 'standby', bucket: 'working' },
                via: 'claimed',
                duty,
              },
            ],
            nextCursor: null,
          });
        }
        if (section === 'risks') {
          const overlaps = epic && ctx.rolesEpic ? ctx.rolesEpic.detectClaimOverlaps(epic.nodes) : [];
          const items = overlaps
            .filter((o) => o.nodeA === taskId || o.nodeB === taskId)
            .map((o) => {
              const otherId = o.nodeA === taskId ? o.nodeB : o.nodeA;
              const other = epic?.nodes.find((n) => n.id === otherId);
              return {
                task: { projectId: scope.projectId, goalId: gid, taskId: otherId },
                title: other?.title ?? otherId,
                phase: other ? mapNodeStatusToPhase(other.status) : 'pending',
                shared: { kind: 'file', path: o.target, certainty: 'planned' },
              };
            });
          return okReady({ items, nextCursor: null });
        }
        const epicNode = epic?.nodes.find((n) => n.id === taskId);
        if (section === 'executions') {
          const items = (epicNode?.attempts ?? []).map((att, idx) => ({
            runRef: {
              aggregateType: 'Run' as const,
              projectId: scope.projectId,
              goalId: gid,
              runId: att.runId || `run-${gid}-${taskId}-${idx + 1}`,
            },
            revision: idx + 1,
            problem: att.status === 'failed' ? (att.summary || '执行失败') : null,
          }));
          return okReady({ items, nextCursor: null });
        }
        if (section === 'anomalies') {
          const isAnomalous =
            epicNode &&
            (epicNode.status === 'failed' ||
              epicNode.status === 'blocked' ||
              epicNode.status === 'awaiting_decision') &&
            (Boolean(epicNode.statusReason) || (epicNode.attempts ?? []).some((a) => a.status === 'failed'));
          if (!isAnomalous || !epicNode) {
            return okReady({ items: [], nextCursor: null });
          }
          const lastFailed = [...(epicNode.attempts ?? [])].reverse().find((a) => a.status === 'failed');
          const recordedAt = lastFailed?.finishedAt ?? lastFailed?.startedAt ?? epic!.updatedAt;
          const sid = epicNode.sessionId || epicNode.lineRef || presetSessionId(dutyForRoleName(epicNode.assigneeRole));
          const claimPaths = epicNode.claimPaths ?? [];
          const summary = summarizeAnomalyReason(epicNode.statusReason || lastFailed?.summary);
          const lineTitle = epicNode.title.endsWith('）')
            ? `${epicNode.title} · ${summary}`
            : `${epicNode.title}（${summary}）`;
          return okReady({
            items: [
              {
                anchor: {
                  cause: 'archive_interrupted',
                  archivedBy: { kind: 'platform' },
                  recordedAt,
                  changedFiles:
                    claimPaths.length > 0
                      ? { status: 'partial', confirmed: [], possible: claimPaths, omitted: 0, source: 'worktree' }
                      : { status: 'not_entered' },
                },
                line: {
                  key: { projectId: scope.projectId, sessionId: sid },
                  name: { primary: lineTitle },
                },
                problem: summary,
                pickedUpBy: null,
              },
            ],
            nextCursor: null,
          });
        }

        const planned = row?.definition.plannedFiles ?? [];
        const executedFiles = planned.map((p) => ({
          runRef: row?.execution ?? { aggregateType: 'Run', projectId: scope.projectId, goalId: gid, runId: `run-${gid}-${taskId}` },
          path: p,
          workspaceId: scope.workspaceId,
          certainty: epicNode?.status === 'done' ? ('definite' as const) : ('possible' as const),
        }));
        const duty = epicNode ? dutyForRoleName(epicNode.assigneeRole) : 'executor';
        const sid = epicNode?.sessionId || epicNode?.lineRef || presetSessionId(duty);
        const noteQuery = epicNode?.moduleId || taskId;
        let nodeNotes: Record<string, unknown> = { status: 'not_available', reason: 'no_note_anchor' };
        if (ctx.workbenchGraph && epicNode) {
          try {
            const foundNotes = await ctx.workbenchGraph.find(ws.root, noteQuery, { kind: 'note', limit: 6 });
            if (foundNotes.hits.length > 0) {
              const items = [];
              for (const h of foundNotes.hits) {
                const decoded = await ctx.readDecodedNoteSafe(ws.root, h.path);
                const isFresh = h.verifyState !== 'needs_verification';
                items.push({
                  noteId: h.id,
                  version: 1,
                  storedState: 'accepted',
                  kind: decoded?.kind === 'link' || decoded?.kind === 'flow' || decoded?.kind === 'understanding' || decoded?.kind === 'decision' ? decoded.kind : 'understanding',
                  label: `${h.title}${h.verifyState ? ` · ${h.verifyState}` : ''}`,
                  topic: decoded?.topic ?? h.title,
                  topicKey: decoded?.topic ?? h.title,
                  conclusion: decoded?.conclusion ?? (h.snippet || h.subtitle || ''),
                  anchor: decoded?.anchor ?? (epicNode.moduleId ? { kind: 'module', moduleId: epicNode.moduleId } : { kind: 'file', path: (epicNode.claimPaths ?? [])[0] ?? '' }),
                  extraAnchors: decoded?.extraAnchors ?? [],
                  source: { kind: 'platform' },
                  goalId: gid,
                  confirmedByUser: false,
                  freshness: isFresh ? 'fresh' : 'stale',
                  changedFiles: [],
                  staleReasons: [],
                  sourceUnavailable: false,
                  invalid: false,
                  conflicting: false,
                  overQuota: false,
                  currentEligible: isFresh,
                  crossGoal: false,
                  anchorStatus: 'live',
                  anchorRetiredReasons: [],
                  retiredExtraAnchors: [],
                });
              }
              nodeNotes = {
                status: 'available',
                understanding: null,
                items,
                next: null,
                complete: !foundNotes.hasMore,
              };
            }
          } catch {
            // 读取任务关联注记失败时回退为 no_note_anchor，避免阻塞详情面板。
          }
        }
        return okReady({
          section: 'summary',
          task: row
            ? {
                task: row.definition,
                disposition: row.disposition,
                workspaceId: scope.workspaceId,
                responsibleNow: [
                  {
                    key: { projectId: scope.projectId, sessionId: sid },
                    duty,
                    name: {
                      source: 'duty_only',
                      primary: duty,
                      extraCount: 0,
                      ordinal: null,
                      tasks: [],
                      goalRef: makeGoalRef(scope.projectId, gid),
                      complete: true,
                    },
                  },
                ],
                owners: [],
                responsibility: 'has_responsibility',
                actualFiles: {
                  availability: 'available',
                  value: executedFiles,
                  possiblyIncomplete: false,
                  sourceCursor: null,
                },
                participation: {
                  complete: true,
                  executions: (epicNode?.attempts ?? []).length,
                  checks: gates.length,
                  consultations: 0,
                },
                holds: [],
                holdRelease: null,
                dispatch: null,
                stop: null,
                notes: nodeNotes,
              }
            : null,
          notes: nodeNotes,
          workspaceId: scope.workspaceId,
          mainWorkspaceId: scope.workspaceId,
        });
      }

      case 'graph/hover': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        const loaded = await ctx.loadCatalogSafe(ws);
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        return okReady({
          goalRef: makeGoalRef(scope.projectId, gid),
          groups: [],
          tasks: (graph?.tasks ?? []).map((t) => {
            const epicNode = epic?.nodes.find((n) => n.id === t.definition.taskId);
            const duty = t.definition.taskKind === 'gate' ? 'reviewer' : dutyForRoleName(epicNode?.assigneeRole);
            const sid = epicNode?.sessionId || epicNode?.lineRef || presetSessionId(duty);
            return {
              task: t.ref,
              planRef: graph!.plan.ref,
              title: t.definition.title,
              phase: t.effectivePhase,
              phaseCause: t.phaseCause ?? null,
              disposition: t.disposition,
              display: { neverRanTerminal: null, anomaly: null, attention: null },
              module: t.definition.scope.kind === 'module'
                ? { projectId: scope.projectId, moduleId: t.definition.scope.moduleRef }
                : null,
              owners: [
                {
                  key: { projectId: scope.projectId, sessionId: sid },
                  duty,
                  name: {
                    source: 'duty_only',
                    primary: duty,
                    extraCount: 0,
                    ordinal: null,
                    tasks: [],
                    goalRef: makeGoalRef(scope.projectId, gid),
                    complete: true,
                  },
                },
              ],
              participatedLines: { status: 'exact', value: 1 },
            };
          }),
          modules: (loaded?.modules ?? []).map((m) => ({
            module: { projectId: scope.projectId, moduleId: m.id },
            parent: null,
            undivided: true,
            name: m.name || m.id,
            paths: [...m.paths],
            responsibility: m.responsibility || `${m.id} 模块`,
            maintainer: { status: 'none' },
            unfinishedTasks: { status: 'exact', value: 0 },
            workingLines: { status: 'exact', value: 0 },
            lines: { status: 'exact', value: 0 },
            changedByLines: { availability: 'available', value: { status: 'exact', value: 0 }, possiblyIncomplete: false, sourceCursor: null },
            files: { availability: 'available', value: [], possiblyIncomplete: false, sourceCursor: null },
          })),
          files: { availability: 'available', value: [], possiblyIncomplete: false, sourceCursor: null },
          noteCounts: [],
          problems: [],
          sourceCursor: cursorFromIso(new Date().toISOString()),
        });
      }

      case 'nodes/commit':
      case 'nodes/rework': {
        if (!ctx.rolesEpic) {
          return reject(503, 'unavailable', 'rolesEpic 服务不可用');
        }
        const gid = asStr(asRec(input.goalRef ?? asRec(input.taskRef)).goalId);
        const tid = asStr(asRec(input.taskRef).taskId);
        if (!gid || !tid) {
          return reject(400, 'invalid', '缺少 goalId 或 taskId');
        }

        const decision = asStr(input.decision) === 'acknowledge' ? 'acknowledge' : 'commit';
        // 统一以目标 + 节点作为串行锁键，并在锁内校验当前工作区归属，防止跨 scope 与并发返工竞态。
        const lockKey = JSON.stringify(['node-review', gid, tid]);
        const receiptKey = scopedRecordKey(scope.projectId, scope.workspaceId, `${gid}:${tid}`);
        return withNodeCommitLock(ctx, lockKey, async (): Promise<AdapterResponse> => {
          const rolesEpic = ctx.rolesEpic!;
          // 锁内按当前工作区重读 Epic，严禁绕过工作区归属校验。
          const latestEpic = ctx.getEpicAndGates(ws, gid).epic;
          if (!latestEpic) return reject(404, 'not_found', `未找到目标 ${gid}`);
          const latestNode = latestEpic.nodes.find((n) => n.id === tid);
          if (!latestNode) return reject(404, 'not_found', `未找到节点 ${tid}`);

          // 校验前端传入的预期版本（来自 request.meta.expected）。
          const expectedGoalRev = expectedRevisionOf(meta, (ref) => asStr(ref.aggregateType) === 'Goal' && asStr(ref.goalId) === gid);
          const currentGoalRev = Math.max(1, latestEpic.revision ?? 1);
          if (expectedGoalRev !== null && expectedGoalRev !== currentGoalRev) {
            return reject(409, 'revision_conflict', `目标 ${gid} 版本已变（期望 ${expectedGoalRev}，当前 ${currentGoalRev}）`);
          }

          if (route === 'nodes/rework') {
            // 返工在锁内执行：解除旧回执与当前审核的关联，切回 pending 并保留工作树现场。
            ctx.nodeCommitReceipts.delete(receiptKey);
            rolesEpic.updateNodeStatus(gid, tid, 'pending');
            ctx.emitChange(scope.projectId, ['tasks', 'goals', 'messages']);
            return okCommitted({ updated: true, taskId: tid, status: 'pending' });
          }

          const expectedReductionRev = expectedRevisionOf(meta, (ref) =>
            asStr(ref.aggregateType) === 'TaskReduction' && asStr(ref.goalId) === gid && asStr(ref.taskId) === tid);
          const currentReductionRev = latestNode.status === 'done' ? 1 : null;
          if (expectedReductionRev !== null && expectedReductionRev !== currentReductionRev) {
            return reject(409, 'revision_conflict', `节点 ${tid} 的待审版本已变（期望 ${expectedReductionRev}，当前 ${currentReductionRev ?? '无'}）`);
          }

          const attempts = latestNode.attempts ?? [];
          const latestAttempt = attempts.at(-1) ?? null;
          // 仅允许审核最新 attempt；显式传入历史 runId 时拒绝覆盖当前节点状态。
          const explicitRunId = asStr(input.runId) || asStr(asRec(input.attemptRef).runId);
          const target = explicitRunId
            ? attempts.find((a) => a.runId === explicitRunId) ?? null
            : latestAttempt;
          if (explicitRunId && target === null) {
            return reject(404, 'not_found', `未找到节点 ${tid} 的运行 ${explicitRunId}`);
          }
          if (target !== null && latestAttempt !== null && target.runId !== latestAttempt.runId) {
            return reject(409, 'revision_conflict', `运行 ${target.runId} 已不是节点 ${tid} 的最新 attempt，不能覆盖当前审核`);
          }
          if (target === null || target.isLaunchFailureAudit === true) {
            return reject(409, 'revision_conflict', `节点 ${tid} 没有可审核的最新 attempt`);
          }
          if (target.status !== 'passed') {
            return reject(409, 'revision_conflict', `节点 ${tid} 最新 attempt 尚未通过，不能审核`);
          }

          const keepBranch =
            (target.mergePolicy ?? latestNode.mergePolicy) === 'keep_branch'
            && target.worktreeMerged !== true;
          const files = (latestNode.claimPaths ?? []).length;

          if (decision === 'acknowledge') {
            if (keepBranch) {
              // 存在未合入的隔离分支时，认可不能跳过合入直接标 done。
              markAwaitingReview(rolesEpic, gid, tid);
              ctx.emitChange(scope.projectId, ['tasks', 'goals']);
              return reject(409, 'conflict', `节点 ${tid} 存在未合入的隔离分支，须先提交合入`);
            }
            rolesEpic.updateNodeStatus(gid, tid, 'done');
            const receipt: NodeCommitReceipt = {
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              goalId: gid,
              taskId: tid,
              title: latestNode.title,
              decision: 'acknowledged',
              commitOid: null,
              decisionAt: new Date().toISOString(),
              files,
            };
            ctx.nodeCommitReceipts.set(receiptKey, receipt);
            ctx.emitChange(scope.projectId, ['tasks', 'goals', 'messages']);
            return okCommitted({ updated: true, taskId: tid, decision: 'acknowledged', commitOid: null });
          }

          let commitOid: string | null = null;
          if (keepBranch) {
            const dispatcher = rolesEpic.dispatcher;
            if (!dispatcher || typeof dispatcher.promoteNodeWorktree !== 'function') {
              // 严禁在缺少合入能力时跳过合并直接标 done。
              markAwaitingReview(rolesEpic, gid, tid);
              ctx.emitChange(scope.projectId, ['tasks', 'goals']);
              return reject(503, 'unavailable', `节点 ${tid} 存在未合入的 keep_branch 分支，但工作树合入服务不可用`);
            }
            try {
              const promoted = await dispatcher.promoteNodeWorktree(gid, tid, {
                workspaceRoot: ws.root,
                runId: target.runId,
                ...(asStr(input.message) ? { commitMessage: asStr(input.message) } : {}),
              });
              if (promoted.status === 'conflict') {
                // 保持工作树与节点原待审状态，绝不静默改脏或标 done。
                markAwaitingReview(rolesEpic, gid, tid);
                ctx.emitChange(scope.projectId, ['tasks', 'goals']);
                return reject(409, 'conflict', promoted.reason ?? '工作树合入冲突，节点保持未完成', {
                  conflictingPaths: promoted.conflictingPaths ?? [],
                });
              }
              if (promoted.status === 'error') {
                markAwaitingReview(rolesEpic, gid, tid);
                ctx.emitChange(scope.projectId, ['tasks', 'goals']);
                return reject(500, 'worktree_error', promoted.reason ?? '工作树合入失败，节点保持未完成');
              }
              const promotedOid = realCommitOid(promoted.commitOid);
              if (!promotedOid) {
                markAwaitingReview(rolesEpic, gid, tid);
                ctx.emitChange(scope.projectId, ['tasks', 'goals']);
                return reject(500, 'worktree_error', '工作树合入未返回真实 commit OID，节点保持未完成');
              }
              commitOid = promotedOid;
            } catch (err) {
              markAwaitingReview(rolesEpic, gid, tid);
              ctx.emitChange(scope.projectId, ['tasks', 'goals']);
              return reject(500, 'worktree_error', err instanceof Error ? err.message : String(err));
            }
          } else {
            // 非 keep_branch 或已合入：只接受最新 attempt 的真实 commit OID。
            commitOid = realCommitOid(target.commitOid);
            if (!commitOid) {
              return reject(409, 'revision_conflict', `节点 ${tid} 最新 attempt 没有真实 commit OID，不能结算为已提交`);
            }
          }

          rolesEpic.updateNodeStatus(gid, tid, 'done');
          const receipt: NodeCommitReceipt = {
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            goalId: gid,
            taskId: tid,
            title: latestNode.title,
            decision: 'committed',
            commitOid,
            decisionAt: new Date().toISOString(),
            files,
          };
          ctx.nodeCommitReceipts.set(receiptKey, receipt);
          ctx.emitChange(scope.projectId, ['tasks', 'goals', 'messages']);
          return okCommitted({ updated: true, taskId: tid, decision: 'committed', commitOid });
        });
      }

      // -------------------------------------------------------------------
    default:
      return null;
  }
}
