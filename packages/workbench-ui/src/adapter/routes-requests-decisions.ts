/**
 * `@dsh-workbench/workbench-ui` Main / Requests / Plans / Queries / Decisions / Autonomy 路由处理器。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { GateRunRecord } from '@dsh-workbench/quality-gate';
import type { EpicRecord } from '@dsh-workbench/roles-epic';
import type { LoadedArchitectureCatalog } from '@dsh-workbench/workbench-graph';
import type { NoticeCategoryV1, NoticePositionV1 } from '../contracts/goal-decisions.js';
import type { CoreScope } from '../contracts/host-http.js';
import type { QueryJobRef } from '../contracts/query-job.js';
import { ROLE_LINE_DUTIES, type RoleLineDutyV1 } from '../contracts/role-line-duties.js';
import { RUN_STEPS_PAGE_LIMIT, type RunStepsSummaryV1 } from '../contracts/run-steps.js';
import { exportEpicEvalBundle, formatEvalBundleJsonl } from '../trace-exporter.js';
import { projectCatalogToAdopted, projectFileGraphToObserved, buildArchitectureFindResult, buildArchitectureWorkScope, projectSemanticLinkVerification, projectSemanticLinkToDto, projectSemanticFlowToDto } from './project-architecture.js';
import { projectActivityForEpic } from './project-activity.js';
import { loadNoteReviewMeta, projectDecisionQueue } from './project-decisions.js';
import {
  candidateSlugOf,
  deriveWorkspaceSkillCandidates,
  renderSkillOverrideMarkdown,
  writeWorkspaceSkillOverrideSafe,
} from './skill-candidates.js';
import { projectEpicToGoalDisplay, projectEpicToGoalRow, projectEpicToTaskGraph, projectWorkLinesList } from './project-tasks.js';
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  gateFeedbackText,
  makeGoalRef,
  mapNodeStatusToPhase,
  okCommitted,
  okReady,
  presetSessionId,
  reject,
  sha256Hex,
  type AdapterResponse,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
} from './shared.js';
import { collectGitUncommitted, collectKnowledgeGitStatus, listWorkspaceFilesSafe, readWorkspaceFileSafe, saveWorkspaceFileSafe } from './workspace-io.js';

export async function handleRequestsDecisionsRoute(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  ws: WorkspaceRegistration,
  route: string,
  input: Record<string, unknown>,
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
            if (n.status === 'done') {
              const lastAttempt = (n.attempts ?? []).at(-1);
              nodeReceipts.push({
                taskRef: { taskId: n.id, title: n.title },
                decision: 'committed',
                sha: n.archSnapshotId ? n.archSnapshotId.slice(0, 7) : null,
                reviewedAt: lastAttempt?.finishedAt ?? e.updatedAt,
                files: (n.claimPaths ?? []).length,
              });
            }
          }
        }

        return okReady({
          notices: q.notices,
          requests,
          cards: q.waitingAnswer,
          pendingSourceRequests: 0,
          nodeReceipts: nodeReceipts.slice(0, 10),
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
        const queryJobId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const runId = `qrun-${Date.now()}`;
        const nowIso = new Date().toISOString();

        let replyAnswer = `已记录请求：「${text}」。`;
        const epics = ctx.listEpicsForWorkspace(ws);
        if (ctx.rolesEpic && epics.length > 0) {
          const targetEpic = (goalId ? epics.find((e) => e.id === goalId) : epics[0]) ?? epics[0]!;
          replyAnswer = `当前焦点目标「${targetEpic.title}」（${targetEpic.status}），共 ${targetEpic.nodes.length} 个任务节点，最新进度：${targetEpic.nodes.map((n) => `${n.title}[${n.status}]`).join('、')}。`;
        } else {
          const loaded = await ctx.loadCatalogSafe(ws);
          if (loaded?.status === 'ready') {
            replyAnswer = `已结合当前架构目录（${loaded.modules.length} 个模块）受理请求：「${text}」。你可以在“计划”页生成或调整阶段方案。`;
          }
        }

        const reqId = `req-${Date.now()}`;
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
        const rootRef = asRec(input.requestRoot);
        const reqId = asStr(rootRef.queryJobId);
        const thread = ctx.requestThreads.find((t) => t.requestId === reqId);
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
        const roundRef = asRec(input.round);
        const targetQid = asStr(roundRef.queryJobId);
        const queryJobId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const nowIso = new Date().toISOString();
        const parentThread =
          ctx.requestThreads.find((t) => t.rounds.some((r) => r.queryJobId === targetQid)) ??
          ctx.requestThreads.at(-1);
        if (parentThread) {
          parentThread.rounds.push({
            queryJobId,
            runId: `qrun-${Date.now()}`,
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
            references: [],
          });
        }
        const followupRound: QueryJobRef = {
          aggregateType: 'QueryJob',
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          queryJobId,
        };
        ctx.emitChange(scope.projectId, ['queries']);
        return { httpStatus: 200, body: { status: 'queued', followupRound, value: { followupRound } } };
      }

      case 'requests/select-idea':
        return { httpStatus: 200, body: { status: 'queued', value: { selected: true } } };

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

      case 'plans/apply': {
        const propId = asStr(asRec(input.proposalRef).proposalId);
        const epicId = propId.startsWith('proposal-') ? propId.slice('proposal-'.length) : '';
        if (epicId && ctx.rolesEpic) {
          const epic = ctx.rolesEpic.getEpic(epicId);
          if (epic && (epic.status === 'draft' || epic.status === 'awaiting_confirm')) {
            ctx.rolesEpic.confirmEpic(epicId);
            ctx.emitChange(scope.projectId, ['goals', 'tasks']);
          }
        }
        return okCommitted({ applied: true });
      }

      case 'plans/abandon':
        return okCommitted({ abandoned: true });

      case 'queries/ask':
        return { httpStatus: 200, body: { status: 'queued', value: { queryJobId: `q-${Date.now()}` } } };

      case 'queries/read':
        return reject(404, 'not_found', '暂无额外 Query 运行详情');

      case 'queries/answer':
      case 'queries/cancel':
      case 'queries/resolve-unknown':
        return okReady({ settled: true });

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
        } else if (kind === 'note_review' && key.startsWith('note-review:') && ctx.workbenchGraph) {
          const noteId = key.slice('note-review:'.length);
          if (optionId === 'verify_note') {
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
              verifyRes = await ctx.workbenchGraph.verifyNote(ws.root, noteId, {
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
          if (optionId === 'reverify_gate' && ctx.qualityGate && epicId) {
            await ctx.qualityGate
              .evaluatePrePrGate({
                ticketId: epicId,
                workspaceRoot: ws.root,
                runFormalDiff: false,
                runDuplicateCheck: false,
              })
              .catch(() => undefined);
          }
          for (const pin of Array.isArray(src.pins) ? src.pins : []) {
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
        return okReady({ set: { revision: 1 }, rules: ctx.rules });

      case 'autonomy-rules/create':
      case 'autonomy-rules/update':
        return okCommitted({ rules: ctx.rules });

      case 'autonomy-rules/revoke': {
        const rid = asStr(asRec(input.ruleRef).ruleId);
        const rule = ctx.rules.find((r) => r.ruleId === rid);
        if (rule) rule.state = 'revoked';
        return okCommitted({ revoked: true });
      }

      // -------------------------------------------------------------------
    default:
      return null;
  }
}
