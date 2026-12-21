/**
 * `@dsh-workbench/workbench-server` Main / Requests / Plans / Queries / Decisions / Autonomy 路由处理器。
 */
import {
  candidateSlugOf,
  deriveWorkspaceSkillCandidates,
  renderSkillOverrideMarkdown,
  writeWorkspaceSkillOverrideSafe,
  type GateRunRecord,
} from '@dsh-workbench/quality-gate';
import type { NoticeCategoryV1, NoticePositionV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef } from '@dsh-workbench/workbench-contracts/query-job';
import { loadNoteReviewMeta, projectDecisionQueue } from './project-decisions.js';
import { projectEpicToTaskGraph } from './project-tasks.js';
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  mapEpicToDisplayPhase,
  okCommitted,
  okReady,
  presetSessionId,
  realCommitOid,
  reject,
  resolveReverifyTarget,
  reverifyGateInput,
  scopedRecordKey,
  sha256Hex,
  type AdapterResponse,
  type UiQueryJobRecord,
  type UiRequestRound,
  type UiRequestThread,
  type UiWorkflowDriverRecord,
  type WorkspaceRegistration,
} from './shared.js';

export async function handleRequestsDecisionsRoute(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  ws: WorkspaceRegistration,
  route: string,
  input: Record<string, unknown>,
  _meta: Record<string, unknown> = {},
): Promise<AdapterResponse | null> {
  switch (route) {
      // Main / Requests / Plans / Queries
      // -------------------------------------------------------------------
      case 'main/read': {
        const goalIdFilter = input.goalId ? asStr(input.goalId) : null;
        const epics = ctx.listEpicsForWorkspace(ws);
        const filteredThreads = ctx.requestThreads.filter(
          (t) => goalIdFilter === null || t.goalId === null || t.goalId === goalIdFilter,
        );

        const requests = filteredThreads.map((t) => ({
          requestRoot: {
            aggregateType: 'QueryJob' as const,
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            queryJobId: t.requestId,
          },
          owner: { projectId: scope.projectId, sessionId: t.ownerSessionId },
          ownerState: 'owned',
          effectiveGoalId: t.goalId,
          goalId: t.goalId,
          candidate: null,
          rounds: t.rounds.map((r) => ({
            ref: {
              aggregateType: 'QueryJob' as const,
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
            },
            runRef: {
              aggregateType: 'QueryRun' as const,
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
              runId: r.runId,
            },
            runSteps: null,
            createdAt: r.createdAt,
            finishedAt: r.finishedAt,
            kind: r.kind,
            input: r.input,
            references: r.references,
            answer: r.answer,
            ideas: r.ideas,
            session: { projectId: scope.projectId, sessionId: r.sessionId },
            status: r.status,
            absorbedInto: null,
            closeCode: null,
            closeMessage: null,
            goalCardDrafts: r.goalCardDrafts,
            selectedIdea:
              r.selectedIdeaIndex !== null
                ? {
                    round: {
                      aggregateType: 'QueryJob' as const,
                      projectId: scope.projectId,
                      workspaceId: scope.workspaceId,
                      queryJobId: r.queryJobId,
                    },
                    index: r.selectedIdeaIndex,
                  }
                : null,
          })),
        }));

        const lintReport = await ctx.lintSafe(ws);
        const gateMap = new Map<string, GateRunRecord[]>();
        for (const e of epics) gateMap.set(e.id, ctx.collectGatesForEpic(e));
        const q = projectDecisionQueue({
          scope,
          epics,
          gateRunsByEpic: gateMap,
          lintReport,
          noteMeta: await loadNoteReviewMeta(lintReport, (relPath, noteIdHint) => ctx.readNoteReviewSourceSafe(ws.root, relPath, noteIdHint)),
          ...(ctx.signNoteReviewSnapshot ? { signNoteReviewSnapshot: ctx.signNoteReviewSnapshot } : {}),
          rolesEpic: ctx.rolesEpic,
          unknownReviews: ctx.qualityGate?.listUnknownCallReviews({ workspaceRoot: ws.root }) ?? [],
          answeredCards: ctx.answeredCards,
          seenThrough: ctx.seenThrough,
        });

        const nodeReceipts: Array<Record<string, unknown>> = [];
        for (const e of epics) {
          if (goalIdFilter && e.id !== goalIdFilter) continue;
          for (const n of e.nodes) {
            if (n.status !== 'done') continue;
            const saved = ctx.nodeCommitReceipts.get(scopedRecordKey(scope.projectId, scope.workspaceId, `${e.id}:${n.id}`));
            if (saved) {
              // `main/read` 仅投影已确认合入的真实 committed 回执，绝不把 acknowledged 当成提交回执。
              if (saved.decision === 'committed' && saved.commitOid) {
                nodeReceipts.push({
                  taskRef: { taskId: n.id, title: saved.title || n.title },
                  decision: 'committed',
                  sha: saved.commitOid.slice(0, 7),
                  reviewedAt: saved.decisionAt,
                  files: saved.files,
                });
              }
              continue;
            }
            // 只认最新一次 attempt 的真实回执：必须已合入且带真实 commit OID。
            const latest = (n.attempts ?? []).at(-1);
            if (!latest || latest.status !== 'passed') continue;
            if (latest.worktreeMerged !== true) continue;
            const commitOid = realCommitOid(latest.commitOid);
            if (!commitOid) continue;
            nodeReceipts.push({
              taskRef: { taskId: n.id, title: n.title },
              decision: 'committed',
              sha: commitOid.slice(0, 7),
              reviewedAt: latest.finishedAt ?? e.updatedAt,
              files: (n.claimPaths ?? []).length,
            });
          }
        }
        nodeReceipts.sort((a, b) => asStr(a.reviewedAt).localeCompare(asStr(b.reviewedAt)));

        return okReady({
          notices: q.notices,
          requests,
          cards: q.waitingAnswer,
          pendingSourceRequests: 0,
          nodeReceipts: nodeReceipts.slice(-10),
          next: null,
        });
      }

      case 'requests/recipient':
        return okReady({
          recipient: { projectId: scope.projectId, sessionId: presetSessionId('secretary') },
          note: '由工作台秘书主线受理',
        });

      case 'requests/submit': {
        const text = asStr(input.text).trim();
        const goalId = input.goalId ? asStr(input.goalId) : null;
        const refs = Array.isArray(input.references) ? (input.references as UiRequestRound['references']) : [];
        const queryJobId = 'q-' + globalThis.crypto.randomUUID();
        const runId = 'qrun-' + globalThis.crypto.randomUUID();
        const nowIso = new Date().toISOString();

        let replyAnswer = `已记录请求：「${text}」。`;
        const epics = ctx.listEpicsForWorkspace(ws);
        if (ctx.rolesEpic && epics.length > 0) {
          const targetEpic = (goalId ? epics.find((e) => e.id === goalId) : epics[0]) ?? epics[0]!;
          const epicGates = ctx.collectGatesForEpic(targetEpic);
          const graph = projectEpicToTaskGraph(scope, targetEpic, epicGates);
          const gates = graph.tasks.filter((task) => task.definition.taskKind === 'gate').length;
          const displayPhase = mapEpicToDisplayPhase(targetEpic, epicGates);
          const goalPhaseWords: Record<string, string> = {
            PLANNING: '规划中', RUNNING: '进行中', BLOCKED: '受阻', FAILED: '失败', COMPLETED: '已完成', CANCELLED: '已取消',
          };
          const words: Record<string, string> = {
            active: '进行中', done: '已完成', pending: '待执行', blocked: '受阻', failed: '失败',
            verifying: '验证中', awaiting_decision: '待决定', draft: '草稿', ready: '就绪', awaiting_confirm: '待确认', cancelled: '已取消', paused: '已暂停',
          };
          const progress = targetEpic.nodes.map((n) => `${n.title}（${words[n.status] ?? '状态待确认'}）`).join('、');
          replyAnswer = `当前目标「${targetEpic.title}」（${goalPhaseWords[displayPhase] ?? words[targetEpic.status] ?? '状态待确认'}），共 ${graph.tasks.length - gates} 个执行任务、${gates} 个质量门禁。` + (progress ? `最新进度：${progress}。` : '');
        } else {
          const loaded = await ctx.loadCatalogSafe(ws);
          if (loaded?.status === 'ready') {
            replyAnswer = `已结合当前架构目录（${loaded.modules.length} 个模块）受理请求：「${text}」。你可以在“计划”页生成或调整阶段方案。`;
          }
        }

        const reqId = 'req-' + globalThis.crypto.randomUUID();
        const thread: UiRequestThread = {
          requestId: reqId,
          goalId,
          ownerSessionId: presetSessionId('secretary'),
          createdAt: nowIso,
          rounds: [
            {
              queryJobId,
              runId,
              kind: 'request',
              input: text,
              answer: replyAnswer,
              ideas: [],
              selectedIdeaIndex: null,
              goalCardDrafts: [
                {
                  index: 0,
                  draft: {
                    objective: text,
                    completion: ['完成实现与对应单元测试验证'],
                    autonomy: 'after_plan_confirmation',
                  },
                  confirmedGoalRef: null,
                },
              ],
              sessionId: presetSessionId('secretary'),
              status: 'completed',
              createdAt: nowIso,
              finishedAt: new Date().toISOString(),
              references: refs,
            },
          ],
        };
        ctx.requestThreads.push(thread);
        ctx.emitChange(scope.projectId, ['queries', 'messages']);

        const requestRoot: QueryJobRef = {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId: reqId,
        };
        return { httpStatus: 200, body: { status: 'queued', requestRoot, value: { requestRoot } } };
      }

      case 'requests/read': {
        const thread = requestThreadOf(ctx, input);
        if (!thread) {
          return reject(404, 'not_found', '找不到对应的请求会话');
        }
        return okReady({
          requestRoot: {
            aggregateType: 'QueryJob',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            queryJobId: thread.requestId,
          },
          feedback: null,
          selectedIdeaId: thread.selectedIdeaId ?? null,
          rounds: thread.rounds.map((r) => ({
            ref: {
              aggregateType: 'QueryJob',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              queryJobId: r.queryJobId,
            },
            answer: r.answer,
            ideas: r.ideas,
            status: r.status,
          })),
        });
      }

      case 'requests/ask': {
        const text = asStr(input.text).trim();
        const queryJobId = 'q-' + globalThis.crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const specified = input.requestRoot !== undefined || input.threadId !== undefined || input.round !== undefined;
        const parentThread = specified ? requestThreadOf(ctx, input) : ctx.requestThreads.at(-1);
        if (!parentThread) return reject(404, 'not_found', '找不到对应的请求会话');
        if (!text) return reject(400, 'invalid', '追问内容不能为空');
        if (input.references !== undefined && !Array.isArray(input.references)) {
          return reject(400, 'invalid', '追问引用格式无效');
        }
        parentThread.rounds.push({
          queryJobId,
          runId: 'qrun-' + globalThis.crypto.randomUUID(),
          kind: 'followup',
          input: text,
          answer: `已收到补充追问：「${text}」。`,
          ideas: [],
          selectedIdeaIndex: null,
          goalCardDrafts: [],
          sessionId: presetSessionId('secretary'),
          status: 'completed',
          createdAt: nowIso,
          finishedAt: nowIso,
          references: Array.isArray(input.references) ? input.references as UiRequestRound['references'] : [],
        });
        const followupRound: QueryJobRef = {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId,
        };
        ctx.emitChange(scope.projectId, ['queries']);
        return { httpStatus: 200, body: { status: 'queued', followupRound, value: { followupRound } } };
      }

      case 'requests/select-idea': {
        const thread = requestThreadOf(ctx, input);
        if (!thread) return reject(404, 'not_found', '找不到对应的请求会话');
        const qid = asStr(asRec(input.round).queryJobId);
        const round = qid ? thread.rounds.find(r => r.queryJobId === qid) : thread.rounds.at(-1);
        if (!round) return reject(404, 'not_found', '找不到对应的请求轮次');
        const index = input.index;
        const ideaId = asStr(input.ideaId).trim() || asStr(input.selectedIdeaId).trim();
        if (input.ideaId !== undefined && input.selectedIdeaId !== undefined
          && asStr(input.ideaId).trim() !== asStr(input.selectedIdeaId).trim()) {
          return reject(400, 'invalid', '方案标识不一致');
        }
        if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index)
          || index < 0 || index >= round.ideas.length || round.ideas[index] == null)) {
          return reject(400, 'invalid', '方案序号无效');
        }
        if (!ideaId && typeof index !== 'number') return reject(400, 'invalid', '缺少方案标识');
        const knownIds = round.ideas.map(idea => {
          const record = asRec(idea);
          return asStr(record.ideaId).trim() || asStr(record.id).trim();
        });
        const selected = typeof index === 'number' ? index : knownIds.findIndex((id, i) =>
          id === ideaId || round.queryJobId + ':' + String(i) === ideaId);
        if (ideaId && selected >= 0 && knownIds[selected] && knownIds[selected] !== ideaId
          && round.queryJobId + ':' + String(selected) !== ideaId) {
          return reject(400, 'invalid', '方案标识与序号不一致');
        }
        if (selected < 0 && knownIds.length && knownIds.every(Boolean)) {
          return reject(404, 'not_found', '找不到对应的方案');
        }
        round.selectedIdeaIndex = selected >= 0 ? selected : null;
        thread.selectedIdeaId = ideaId || knownIds[selected] || round.queryJobId + ':' + String(selected);
        ctx.emitChange(scope.projectId, ['queries']);
        return { httpStatus: 200, body: { status: 'queued', value: { selected: true, selectedIdeaId: thread.selectedIdeaId } } };
      }

      case 'plans/request-candidate': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic, gates } = ctx.getEpicAndGates(ws, gid);
        if (!epic || (epic.status !== 'draft' && epic.status !== 'awaiting_confirm')) {
          return reject(404, 'not_found', '当前没有待审草案候选');
        }
        const graph = projectEpicToTaskGraph(scope, epic, gates);
        return okReady({
          head: {
            ref: {
              aggregateType: 'PlanProposal',
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              proposalId: `proposal-${epic.id}`,
            },
            revision: Math.max(1, epic.revision ?? 1),
            status: 'candidate',
            issues: [],
            draft: graph.plan,
          },
          status: 'candidate',
          impact: { marks: [] },
        });
      }

      case 'plans/versions': {
        const gid = asStr(input.goalId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        if (!epic) return okReady({ items: [] });
        const revs = epic.revisions ?? [];
        const items =
          revs.length > 0
            ? revs.map((rev) => ({
                revision: rev.revision,
                at: rev.updatedAt,
                reasonLabel: rev.reason || '计划修订',
              }))
            : [{ revision: Math.max(1, epic.revision ?? 1), at: epic.createdAt, reasonLabel: '初始采纳版本' }];
        return okReady({ items });
      }

      case 'plans/proposal': {
        const refRec = asRec(input.proposalRef ?? input.ref ?? input);
        const propId = asStr(refRec.proposalId) || `proposal-${asStr(asRec(input.goalRef).goalId)}`;
        const gid =
          asStr(asRec(input.goalRef).goalId) ||
          (propId.startsWith('proposal-') ? propId.slice('proposal-'.length) : '');
        const { epic, gates } = gid ? ctx.getEpicAndGates(ws, gid) : { epic: null, gates: [] };
        const graph = epic ? projectEpicToTaskGraph(scope, epic, gates) : null;
        return okReady({
          ref: {
            aggregateType: 'PlanProposal',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            proposalId: propId || `proposal-${gid || 'draft'}`,
          },
          revision: Math.max(1, epic?.revision ?? 1),
          status: 'candidate',
          reason: { text: epic?.objective || epic?.title || '草案候选' },
          draft: graph?.plan ?? { tasks: [] },
        });
      }

      case 'plans/propose': {
        const gid = asStr(asRec(input.goalRef).goalId);
        return okCommitted({
          ref: {
            aggregateType: 'PlanProposal',
            projectId: scope.projectId,
            workspaceId: scope.workspaceId,
            proposalId: `proposal-${gid || Date.now()}`,
          },
          revision: 1,
          issues: [],
        });
      }

      case 'plans/apply':
      case 'plans/abandon': {
        const roles = ctx.rolesEpic;
        if (!roles) return reject(503, 'unavailable', '目标服务不可用');
        const proposal = asStr(asRec(input.proposalRef).proposalId).trim();
        const referencedGoal = asStr(asRec(input.goalRef).goalId).trim();
        const directGoal = asStr(input.goalId).trim();
        if ((input.goalRef !== undefined && !referencedGoal) || (input.goalId !== undefined && !directGoal)
          || (referencedGoal && directGoal && referencedGoal !== directGoal)) {
          return reject(400, 'invalid', '目标引用无效或不一致');
        }
        if (input.proposalRef !== undefined && (!proposal.startsWith('proposal-') || proposal === 'proposal-')) {
          return reject(404, 'not_found', '找不到对应的目标提案');
        }
        const goal = referencedGoal || directGoal;
        const goalId = input.proposalRef === undefined ? goal : proposal.slice('proposal-'.length);
        if (!goalId || (goal && goal !== goalId)) return reject(404, 'not_found', '找不到对应的目标提案');
        const { epic } = ctx.getEpicAndGates(ws, goalId);
        if (!epic) return reject(404, 'not_found', '找不到对应的目标提案');
        if (route === 'plans/apply' && (epic.status === 'active' || epic.status === 'done')) {
          return okCommitted({ applied: true });
        }
        if (epic.status !== 'draft' && epic.status !== 'awaiting_confirm') {
          return reject(409, 'conflict', '目标已不处于草案阶段');
        }
        if (route === 'plans/abandon') {
          roles.cancelEpic(goalId);
          ctx.emitChange(scope.projectId, ['goals', 'tasks']);
          return okCommitted({ abandoned: true, goalId });
        }
        roles.confirmEpic(goalId);
        ctx.emitChange(scope.projectId, ['goals', 'tasks']);
        return okCommitted({ applied: true });
      }

      case 'queries/ask': {
        const nowIso = new Date().toISOString();
        const queryId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const runId = `qrun-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const sessionRef = asRec(input.sessionRef);
        const record: UiQueryJobRecord = {
          queryId,
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          runId,
          sessionRef: Object.keys(sessionRef).length > 0 ? sessionRef : null,
          question: asStr(input.question) || asStr(input.text),
          status: 'queued',
          createdAt: nowIso,
          updatedAt: nowIso,
          answer: null,
        };
        ctx.queryJobs.set(scopedRecordKey(scope.projectId, scope.workspaceId, queryId), record);
        ctx.emitChange(scope.projectId, ['queries']);
        return {
          httpStatus: 200,
          body: { status: 'queued', value: { queryJobId: queryId, ...record } },
        };
      }

      case 'queries/read': {
        const queryId = queryIdFromInput(input);
        if (!queryId) return reject(400, 'invalid', '缺少 queryId');
        const record = lookupQueryJob(ctx, scope, queryId);
        if (!record) return reject(404, 'not_found', `未找到查询 ${queryId}`);
        return okReady(queryExecutionValue(record));
      }

      case 'queries/answer': {
        // 只读答案快照：完整解析 ref.queryJobId / ref.answerId，带 scope 校验，绝不写入状态。
        const refObj = asRec(input.ref);
        const queryId = queryIdFromInput(input) || asStr(refObj.queryJobId);
        if (!queryId) return reject(400, 'invalid', '缺少 queryId');
        const record = lookupQueryJob(ctx, scope, queryId);
        if (!record) return reject(404, 'not_found', `未找到查询 ${queryId}`);
        const snapshot = record.answer !== null ? queryAnswerSnapshotOf(record) : null;
        const requestedAnswerId = asStr(input.answerId) || asStr(refObj.answerId);
        if (!snapshot || (requestedAnswerId !== '' && snapshot.ref.answerId !== requestedAnswerId)) {
          return reject(404, 'not_found', `查询 ${queryId} 暂无答案快照`);
        }
        return okReady(snapshot);
      }

      case 'queries/cancel': {
        const queryId = queryIdFromInput(input);
        if (!queryId) return reject(400, 'invalid', '缺少 queryId');
        const record = lookupQueryJob(ctx, scope, queryId);
        if (!record) return reject(404, 'not_found', `未找到查询 ${queryId}`);
        if (record.status === 'resolved') {
          return reject(409, 'conflict', `查询 ${queryId} 已结算，不能再取消`);
        }
        record.status = 'cancelled';
        record.result = input;
        record.updatedAt = new Date().toISOString();
        ctx.emitChange(scope.projectId, ['queries']);
        return okReady(record);
      }

      case 'queries/resolve-unknown': {
        const queryId = queryIdFromInput(input);
        if (!queryId) return reject(400, 'invalid', '缺少 queryId');
        const record = lookupQueryJob(ctx, scope, queryId);
        if (!record) return reject(404, 'not_found', `未找到查询 ${queryId}`);
        if (record.status === 'resolved') {
          return reject(409, 'conflict', `查询 ${queryId} 已结算，不能重复认定`);
        }
        if (record.status === 'cancelled') {
          return reject(409, 'conflict', `查询 ${queryId} 已取消，不能认定`);
        }
        record.status = 'resolved';
        record.result = input;
        record.updatedAt = new Date().toISOString();
        ctx.emitChange(scope.projectId, ['queries']);
        return okReady(record);
      }

      // -------------------------------------------------------------------
      // Decisions & Autonomy
      // -------------------------------------------------------------------
      case 'decisions/queue': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const lintReport = await ctx.lintSafe(ws);
        const gateMap = new Map<string, GateRunRecord[]>();
        for (const e of epics) gateMap.set(e.id, ctx.collectGatesForEpic(e));
        const unknownReviews = ctx.qualityGate?.listUnknownCallReviews({ workspaceRoot: ws.root }) ?? [];
        const evalSkillCandidates = deriveWorkspaceSkillCandidates({
          epics,
          gateRunsByEpic: gateMap,
          rolesEpic: ctx.rolesEpic,
          qualityGate: ctx.qualityGate,
          unknownReviews,
          workspaceRoot: ws.root,
        });
        const q = projectDecisionQueue({
          scope,
          epics,
          gateRunsByEpic: gateMap,
          lintReport,
          noteMeta: await loadNoteReviewMeta(lintReport, (relPath, noteIdHint) => ctx.readNoteReviewSourceSafe(ws.root, relPath, noteIdHint)),
          ...(ctx.signNoteReviewSnapshot ? { signNoteReviewSnapshot: ctx.signNoteReviewSnapshot } : {}),
          rolesEpic: ctx.rolesEpic,
          unknownReviews,
          evalSkillCandidates,
          answeredCards: ctx.answeredCards,
          seenThrough: ctx.seenThrough,
        });
        const goalFilter = input.goalRef ? asStr(asRec(input.goalRef).goalId) : null;
        const matchesGoal = (entry: Record<string, unknown>) => {
          if (!goalFilter) return true;
          const subj = asRec(entry.subject);
          return asStr(subj.kind) === 'goal' && asStr(asRec(subj.goalRef).goalId) === goalFilter;
        };
        return okReady({
          ...q,
          waitingAnswer: q.waitingAnswer.filter(matchesGoal),
          history: q.history.filter(matchesGoal),
          notices: q.notices.filter(matchesGoal),
        });
      }

      case 'decisions/candidate-card': {
        const gid = asStr(asRec(input.goalRef ?? asRec(input.subject).goalRef).goalId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        return okReady({
          diagnosis: epic ? [{ message: `草案包含 ${epic.nodes.length} 个阶段任务` }] : [],
          exactReview: { status: 'ready', value: { status: 'not_sent' } },
          exportRead: { status: 'unavailable' },
          standardChange: { status: 'ready', value: null },
          card: { candidateStatus: 'candidate', staleReason: null },
        });
      }

      case 'decisions/card':
        return okReady({ subject: { kind: 'project', projectRef: { projectId: scope.projectId } } });

      case 'decisions/answer': {
        const src = asRec(input.source);
        const kind = asStr(src.kind);
        const key = asStr(src.key);
        const sel = asRec(input.selection);
        const optionId = asStr(sel.optionId) || asStr(sel.kind) || 'approve';
        const text = asStr(input.text);
        const nowIso = new Date().toISOString();

        if (kind === 'candidate' && key.startsWith('candidate:') && ctx.rolesEpic) {
          const epicId = key.slice('candidate:'.length);
          if (optionId === 'confirm_epic' || optionId === 'approve') {
            ctx.rolesEpic.confirmEpic(epicId);
          } else if (optionId === 'cancel_epic' || optionId === 'reject') {
            ctx.rolesEpic.cancelEpic(epicId);
          }
          ctx.answeredCards.set(`epic-draft:${epicId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'note_review') {
          if (!key.startsWith('note-review:')) return reject(400, 'invalid', '笔记卡标识无效');
          const graph = ctx.workbenchGraph;
          if (!graph) return reject(503, 'unavailable', '知识库服务不可用');
          const noteId = key.slice('note-review:'.length).trim();
          if (!noteId) return reject(400, 'invalid', '缺少笔记标识');
          if (optionId === 'archive_note') {
            if (!ws.writeAllowed) return reject(403, 'forbidden', '当前工作区不允许归档笔记');
            try {
              const result = await graph.archiveNote(ws.root, noteId);
              if (result.status !== 'archived') {
                const status = result.status === 'not_found' ? 404 : result.status === 'conflict' ? 409 : 400;
                return reject(status, result.status, result.reason ?? '归档笔记失败');
              }
              ctx.emitChange(scope.projectId, ['architecture']);
            } catch (error) {
              return reject(500, 'archive_failed', error instanceof Error ? error.message : '归档笔记失败');
            }
          } else if (optionId === 'verify_note') {
            const pins = Array.isArray(src.pins) ? src.pins : [];
            const matchingPin = pins.find((p) => {
              const ref = asRec(asRec(p).ref);
              return (
                asStr(ref.aggregateType) === 'NoteHead'
                && asStr(ref.noteId) === noteId
                && asStr(ref.projectId) === scope.projectId
              );
            });
            const pinRev = matchingPin ? asRec(matchingPin).revision : undefined;
            if (typeof pinRev !== 'number' || !Number.isSafeInteger(pinRev) || pinRev < 1) {
              return reject(
                400,
                'invalid_revision',
                `verify_note 缺少匹配的 NoteHead pin 正整数 revision（projectId=${scope.projectId}, noteId=${noteId}）`,
              );
            }
            for (const overrideRaw of [src.expectedWriteRev, sel.expectedWriteRev]) {
              if (overrideRaw !== undefined) {
                if (typeof overrideRaw !== 'number' || !Number.isSafeInteger(overrideRaw) || overrideRaw < 1) {
                  return reject(400, 'invalid_revision', `verify_note expectedWriteRev 非法（noteId=${noteId}）`);
                }
                if (overrideRaw !== pinRev) {
                  return reject(
                    400,
                    'conflicting_revision',
                    `verify_note expectedWriteRev(${overrideRaw}) 与 NoteHead pin revision(${pinRev}) 冲突`,
                  );
                }
              }
            }
            if (typeof src.expectedBlobSha !== 'string' || !/^[0-9a-f]{40}$/i.test(src.expectedBlobSha)) {
              return reject(400, 'missing_snapshot_binding', `verify_note 缺少合法 expectedBlobSha 快照绑定（noteId=${noteId}）`);
            }
            const expectedBlobSha = src.expectedBlobSha;

            if (!src.observedBasisHashes || typeof src.observedBasisHashes !== 'object' || Array.isArray(src.observedBasisHashes)) {
              return reject(400, 'missing_snapshot_binding', `verify_note 缺少合法 observedBasisHashes 快照绑定（noteId=${noteId}）`);
            }
            const expectedBasisHashes: Record<string, string> = {};
            for (const [k, v] of Object.entries(src.observedBasisHashes as Record<string, unknown>)) {
              if (typeof v !== 'string' || !/^[0-9a-f]{40}$/i.test(v)) {
                return reject(400, 'missing_snapshot_binding', `verify_note observedBasisHashes[${k}] 必须为合法 SHA1`);
              }
              Object.defineProperty(expectedBasisHashes, k, {
                value: v,
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }

            if (
              typeof src.reviewToken !== 'string'
              || ctx.verifyNoteReviewToken?.({
                projectId: scope.projectId,
                noteId,
                writeRev: pinRev,
                blobSha: expectedBlobSha,
                observedBasisHashes: expectedBasisHashes,
                token: src.reviewToken,
              }) !== true
            ) {
              return reject(
                400,
                'invalid_snapshot_token',
                `verify_note 快照签名校验失败或已失效（noteId=${noteId}）`,
              );
            }

            const expectedWriteRev = pinRev;
            let verifyRes;
            try {
              verifyRes = await graph.verifyNote(ws.root, noteId, {
                actorRole: 'human',
                updatedBy: 'human',
                expectedWriteRev,
                expectedBlobSha,
                expectedBasisHashes,
              });
            } catch (err) {
              return reject(
                500,
                'invalid',
                err instanceof Error ? err.message : `核验笔记 ${noteId} 失败`,
              );
            }
            if (verifyRes.status !== 'verified') {
              const httpStatus =
                verifyRes.status === 'conflict' ? 409 : verifyRes.status === 'not_found' ? 404 : 400;
              const code =
                verifyRes.status === 'conflict'
                  ? 'conflict'
                  : verifyRes.status === 'not_found'
                    ? 'not_found'
                    : 'invalid';
              return reject(httpStatus, code, verifyRes.reason ?? `核验笔记 ${noteId} 失败`);
            }
          }
          ctx.answeredCards.set(`note-stale:${noteId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'goal_conflict' && key.startsWith('goal-conflict:')) {
          const epicId = key.slice('goal-conflict:'.length);
          ctx.answeredCards.set(`epic-overlap:${epicId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'goal_cause' && key.startsWith('unknown-review:') && ctx.qualityGate) {
          const runId = key.slice('unknown-review:'.length);
          if (optionId === 'hold') {
            ctx.qualityGate.holdUnknownCallReview(runId, {
              reason: text || '决策队列人工暂缓',
              resolvedBy: 'human',
              workspaceRoot: ws.root,
            });
          } else {
            ctx.qualityGate.resolveUnknownCallReview(runId, {
              decision: optionId === 'rework' ? 'rework' : 'approve',
              reason: text || (optionId === 'rework' ? '要求清理未知副作用并返工' : '人工批准通过'),
              resolvedBy: 'human',
              workspaceRoot: ws.root,
            });
          }
          ctx.answeredCards.set(`unknown-review:${runId}`, { optionId, text, respondedAt: nowIso });
        } else if (kind === 'skill_candidate' && key.startsWith('skill-candidate:')) {
          // 严禁信任客户端自定义文件名或正文：必须由服务端依据当前工作区 Epic 重新检索候选并校验边界后写入 `.workbench/skills/`。
          const epics = ctx.listEpicsForWorkspace(ws);
          const gateMap = new Map<string, GateRunRecord[]>();
          for (const e of epics) gateMap.set(e.id, ctx.collectGatesForEpic(e));
          const unknownReviews = ctx.qualityGate?.listUnknownCallReviews({ workspaceRoot: ws.root }) ?? [];
          const candidates = deriveWorkspaceSkillCandidates({
            epics,
            gateRunsByEpic: gateMap,
            rolesEpic: ctx.rolesEpic,
            qualityGate: ctx.qualityGate,
            unknownReviews,
            workspaceRoot: ws.root,
          });
          const matched = candidates.find(c => `skill-candidate:${c.epicId}:${c.candidate.id}` === key);
          if (!matched) {
            return reject(404, 'not_found', `未找到对应的 Eval-to-Skill 候选：${key}`);
          }
          let extraResult: Record<string, unknown> = {};
          if (optionId === 'approve_skill' || optionId === 'approve') {
            const slug = candidateSlugOf(matched.epicId, matched.candidate);
            const md = renderSkillOverrideMarkdown(matched.candidate, slug, {
              epicId: matched.epicId,
              epicTitle: matched.epicTitle,
              humanNote: text,
            });
            try {
              const written = await writeWorkspaceSkillOverrideSafe(ws.root, slug, md);
              extraResult = { skillSlug: slug, skillPath: written.relPath };
            } catch (err) {
              return reject(
                400,
                'invalid',
                err instanceof Error ? err.message : '写入工作区 .workbench/skills/ 失败',
              );
            }
          }
          ctx.answeredCards.set(key, { optionId, text, respondedAt: nowIso });
          await ctx.saveLocalState(ws);
          ctx.emitChange(scope.projectId, ['goals', 'tasks', 'architecture', 'other']);
          return okCommitted({ state: 'applied', ...extraResult });
        } else if (kind === 'goal_cause' && key.startsWith('goal-cause:')) {
          const [, epicId] = key.split(':');
          const sourcePins = Array.isArray(src.pins) ? src.pins : [];
          if (optionId === 'reverify_gate') {
            if (!epicId) return reject(400, 'invalid', '缺少目标标识');
            const runPin = sourcePins
              .map((pin) => asRec(asRec(pin).ref))
              .find((ref) => asStr(ref.aggregateType) === 'Run');
            const resolution = resolveReverifyTarget(ctx.qualityGate, ws, {
              goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: epicId },
              ...(runPin ? { predecessorRoundRef: { ...runPin, goalId: epicId } } : {}),
            });
            if (!resolution.target) {
              return resolution.error ?? reject(400, 'invalid', '无法定位原验证轮次');
            }
            try {
              await ctx.qualityGate!.evaluatePrePrGate(reverifyGateInput(resolution.target));
            } catch (err) {
              // 复验失败必须让待处理卡保留，不能记录为已答。
              return reject(
                500,
                'gate_error',
                err instanceof Error ? err.message : String(err),
              );
            }
          }
          for (const pin of sourcePins) {
            const p = asRec(asRec(pin).ref);
            if (asStr(p.aggregateType) === 'Run' && epicId) {
              ctx.answeredCards.set(`gate-fail:${epicId}:${asStr(p.runId)}`, {
                optionId,
                text,
                respondedAt: nowIso,
              });
            }
          }
        }

        await ctx.saveLocalState(ws);
        ctx.emitChange(scope.projectId, ['goals', 'tasks', 'architecture', 'other']);
        return okCommitted({ state: 'applied' });
      }

      case 'decisions/notices/seen': {
        const through = asRec(input.seenThrough ?? input);
        for (const [k, v] of Object.entries(through)) {
          if (v && typeof v === 'object') {
            ctx.seenThrough[k as NoticeCategoryV1] = v as NoticePositionV1;
          }
        }
        await ctx.saveLocalState(ws);
        return okCommitted({ seenThrough: ctx.seenThrough });
      }

      case 'autonomy-rules':
      case 'autonomy-rules/create':
      case 'autonomy-rules/update':
      case 'autonomy-rules/revoke': {
        const setRevision = () => 1 + ctx.rules.reduce((sum, rule) => sum + rule.revision, 0);
        const view = () => ({
          set: { revision: setRevision() },
          rules: ctx.rules.map(rule => ({
            ...rule, status: rule.state,
            ref: { aggregateType: 'AutonomyRule', projectId: scope.projectId, ruleId: rule.ruleId },
          })),
        });
        if (route === 'autonomy-rules') return okReady(view());
        const create = route === 'autonomy-rules/create';
        const revoke = route === 'autonomy-rules/revoke';
        const directId = asStr(input.ruleId).trim();
        const referencedId = asStr(asRec(input.ruleRef).ruleId).trim();
        if ((input.ruleId !== undefined && !directId) || (input.ruleRef !== undefined && !referencedId)
          || (directId && referencedId && directId !== referencedId)) {
          return reject(400, 'invalid', '自治规则引用无效或不一致');
        }
        const ruleId = directId || referencedId || (create ? 'rule-' + globalThis.crypto.randomUUID() : '');
        const previous = ctx.rules.find(rule => rule.ruleId === ruleId);
        if (!create && !previous) return reject(404, 'not_found', '自治规则不存在');
        if (create && previous) return reject(409, 'conflict', '自治规则标识已存在');
        if ((input.expectedSetRevision !== undefined && input.expectedSetRevision !== setRevision())
          || (input.expectedRevision !== undefined && previous?.revision !== input.expectedRevision)) {
          return reject(409, 'revision_conflict', '自治规则版本已变化');
        }
        if (previous?.state === 'revoked') {
          if (revoke) return okCommitted({ ...view(), ruleId, revoked: true });
          return reject(409, 'conflict', '已撤销的自治规则不能修改');
        }
        if (create && input.actions === undefined) return reject(400, 'invalid', '缺少规则动作');
        const next: AdapterRouteContext['rules'][number] = {
          ruleId, actions: [], scope: [{ kind: 'project' }], limits: null, expiresAt: null,
          approvedFrom: null, state: 'active', ...previous, revision: (previous?.revision ?? 0) + 1,
        };
        if (revoke) next.state = 'revoked';
        else {
          if (input.actions !== undefined) {
            if (!Array.isArray(input.actions) || !input.actions.length
              || !input.actions.every(a => typeof a === 'string' && a.trim().length > 0)) {
              return reject(400, 'invalid', '规则动作无效');
            }
            next.actions = [...new Set(input.actions.map(action => action.trim()))];
          }
          if (input.scope !== undefined) {
            if (!Array.isArray(input.scope) || !input.scope.length) return reject(400, 'invalid', '规则范围无效');
            const targets: Array<(typeof next.scope)[number]> = [];
            for (const value of input.scope) {
              const target = asRec(value);
              const goal = asRec(target.goalRef);
              if (target.kind === 'project' && (target.projectId === undefined || target.projectId === scope.projectId)) {
                targets.push({ kind: 'project' });
              } else if (target.kind === 'goal' && asStr(goal.goalId).trim() && goal.projectId === scope.projectId
                && (goal.workspaceId === undefined || goal.workspaceId === scope.workspaceId)) {
                targets.push({ kind: 'goal', goalRef: { projectId: scope.projectId, goalId: asStr(goal.goalId) } });
              } else return reject(400, 'invalid', '规则范围无效');
            }
            next.scope = targets;
          }
          if (input.limits !== undefined) {
            if (input.limits === null) next.limits = null;
            else {
              const rawLimits = asRec(input.limits);
              if (typeof input.limits !== 'object' || Array.isArray(input.limits)
                || rawLimits.open === null || typeof rawLimits.open !== 'object' || Array.isArray(rawLimits.open)) {
                return reject(400, 'invalid', '规则限额格式无效');
              }
              const open: Record<string, number> = {};
              for (const [duty, limit] of Object.entries(asRec(rawLimits.open))) {
                if (!Object.hasOwn(ctx.roleLimits.open, duty) || typeof limit !== 'number'
                  || !Number.isSafeInteger(limit) || limit < 1) return reject(400, 'invalid', '规则限额无效');
                open[duty] = limit;
              }
              next.limits = { open };
            }
          }
          if (input.expiresAt !== undefined) {
            if (input.expiresAt !== null && (typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt)))) {
              return reject(400, 'invalid', '规则有效期无效');
            }
            next.expiresAt = input.expiresAt;
          }
          if (create && input.approvedFrom != null) {
            const source = asRec(input.approvedFrom);
            if (!asStr(source.cardKey) || !source.answerMessageRef) return reject(400, 'invalid', '规则来源无效');
            next.approvedFrom = { cardKey: asStr(source.cardKey), answerMessageRef: source.answerMessageRef };
          }
        }
        if (previous) ctx.rules[ctx.rules.indexOf(previous)] = next;
        else ctx.rules.push(next);
        await ctx.saveLocalState(ws);
        await Promise.all(ctx.listWorkspaces().filter(peer => peer !== ws && peer.projectId === ws.projectId)
          .map(peer => ctx.saveLocalState(peer)));
        ctx.emitChange(scope.projectId, ['project']);
        return okCommitted({ ...view(), ruleId, ...(revoke ? { revoked: true } : {}) });
      }

      // -------------------------------------------------------------------
    default:
      return null;
  }
}

function requestThreadOf(ctx: AdapterRouteContext, input: Record<string, unknown>): UiRequestThread | undefined {
  const root = asStr(input.requestRoot) || asStr(asRec(input.requestRoot).queryJobId);
  const id = asStr(input.threadId);
  const round = asStr(asRec(input.round).queryJobId);
  if (!root && !id && !round) return undefined;
  return ctx.requestThreads.find(thread =>
    (input.requestRoot === undefined || thread.requestId === root)
    && (input.threadId === undefined || thread.requestId === id)
    && (input.round === undefined || thread.rounds.some(r => r.queryJobId === round)));
}

/** 按当前工作区读取查询记录，禁止跨工作区越权。 */
function lookupQueryJob(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  queryId: string,
): UiQueryJobRecord | undefined {
  const record = ctx.queryJobs.get(scopedRecordKey(scope.projectId, scope.workspaceId, queryId));
  return record && record.projectId === scope.projectId && record.workspaceId === scope.workspaceId
    ? record
    : undefined;
}

/** `queries/read` 需要的嵌套 `QueryExecutionRecord` 形状（前端读 `job.job` / `run.run` / `answer`）。 */
function queryExecutionValue(record: UiQueryJobRecord): Record<string, unknown> {
  const queryJobRef = {
    aggregateType: 'QueryJob' as const,
    projectId: record.projectId,
    workspaceId: record.workspaceId,
    queryJobId: record.queryId,
  };
  const queryRunRef = {
    aggregateType: 'QueryRun' as const,
    projectId: record.projectId,
    workspaceId: record.workspaceId,
    queryJobId: record.queryId,
    runId: record.runId,
  };
  const answer = record.answer !== null ? queryAnswerSnapshotOf(record) : null;
  const status =
    record.status === 'queued'
      ? 'pending'
      : record.status === 'answered'
        ? 'answered'
        : 'closed';
  return {
    job: {
      ref: queryJobRef,
      revision: 1,
      schemaVersion: 1,
      job: {
        schemaVersion: 1,
        queryJobId: record.queryId,
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        goalId: null,
        intent: {
          schemaVersion: 1,
          intentId: `intent-${record.queryId}`,
          projectId: record.projectId,
          workspaceId: record.workspaceId,
          goalId: null,
          question: record.question,
          focusTaskRefs: [],
          budget: { maxTokens: null, deadline: null },
          multiTurn: { maxRounds: 1 },
          correlationId: record.queryId,
          execution: {
            kind: 'semantic_query',
            roleBinding: {
              schemaVersion: 1,
              bindingId: 'bind-adviser',
              templateId: 'adviser',
              templateRevision: '1',
              bindingVersion: 1,
              policyRevision: '1',
            },
            runtimeBudget: { maxSteps: 16, maxTokens: null },
          },
        },
        status,
        runRef: queryRunRef,
        answerRefs: answer ? [answer.ref] : [],
        closeReason: null,
        submittedAt: record.createdAt,
        updatedAt: record.updatedAt,
        requestRoot: null,
        roundKind: null,
        requestGoalId: null,
        assignedSession: record.sessionRef,
        routing: null,
        relatedMessageRef: null,
        absorbedInto: null,
        absorbedRounds: [],
        selectedIdea: null,
        goalAttribution: null,
        relatedCardRefs: [],
        enteredSession: null,
        intakeSession: null,
        receipt: null,
        understanding: null,
      },
      submission: {
        schemaVersion: 1,
        identityKey: `id-${record.queryId}`,
        fingerprint: `fp-${record.queryId}`,
        eventId: `evt-${record.queryId}`,
      },
      since: { kind: 'timestamp', value: record.createdAt },
    },
    run: {
      ref: queryRunRef,
      revision: 1,
      schemaVersion: 1,
      run: {
        schemaVersion: 1,
        queryJobRef,
        runId: record.runId,
        status,
        startedAt: record.createdAt,
        endedAt: record.status === 'queued' ? null : record.updatedAt,
        outcome:
          record.status === 'answered'
            ? 'answered'
            : record.status === 'cancelled'
              ? 'cancelled'
              : null,
      },
    },
    session: {
      ref: record.sessionRef ?? { projectId: record.projectId, sessionId: presetSessionId('adviser') },
      revision: 1,
      schemaVersion: 1,
      lifecycle: 'active',
      health: 'available',
      workspaceId: record.workspaceId,
      createdAt: record.createdAt,
    },
    answer,
  };
}

/** 只读答案快照 `QueryJobAnswerSnapshot`。 */
function queryAnswerSnapshotOf(record: UiQueryJobRecord): {
  ref: { aggregateType: 'QueryJobAnswer'; projectId: string; workspaceId: string; queryJobId: string; answerId: string };
  revision: 1;
  schemaVersion: 1;
  answer: Record<string, unknown>;
} {
  const answerId = record.answerId ?? `ans-${record.queryId}`;
  const answerText = record.answer ?? '';
  return {
    ref: {
      aggregateType: 'QueryJobAnswer',
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      queryJobId: record.queryId,
      answerId,
    },
    revision: 1,
    schemaVersion: 1,
    answer: {
      schemaVersion: 1,
      answerId,
      queryJobRef: {
        aggregateType: 'QueryJob',
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        queryJobId: record.queryId,
      },
      runRef: {
        aggregateType: 'QueryRun',
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        queryJobId: record.queryId,
        runId: record.runId,
      },
      roundIndex: 1,
      answer: answerText,
      sources: [],
      followsAnswerRef: null,
      stale: false,
      staleReason: null,
      answeredAt: record.updatedAt,
      bodyRef: {
        kind: 'artifact',
        contentType: 'text/plain',
        digest: sha256Hex(answerText),
        sizeBytes: Buffer.byteLength(answerText, 'utf8'),
        source: { kind: 'platform' },
      },
      ideas: [],
      goalCardDrafts: [],
      planDraftIndex: null,
    },
  };
}

/** 从多种既有请求形状中提取真实 queryJobId。 */
function queryIdFromInput(input: Record<string, unknown>): string {
  return (
    asStr(input.queryId)
    || asStr(input.queryJobId)
    || asStr(asRec(input.queryRef).queryId)
    || asStr(asRec(input.queryRef).queryJobId)
    || asStr(asRec(input.queryRunRef).queryId)
    || asStr(asRec(input.queryRunRef).queryJobId)
    || (asStr(input.aggregateType) === 'QueryJob' || asStr(input.aggregateType) === 'QueryJobAnswer' || asStr(input.aggregateType) === 'QueryRun'
      ? asStr(input.queryJobId)
      : '')
  );
}
