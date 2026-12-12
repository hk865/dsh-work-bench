/**
 * The decision queue read Main's card slot and the Decide page both draw (boot.ts `readDecisionQueue`; lead 12-01:
 * one copy). The queue's pages are one query (every page of 100; 待处理 is waiting + notices, 已处理 is pending
 * application + history; a chosen Goal filters it); every read that follows from them is its own cached read, all in
 * parallel (ruling 7): each other Goal's `tasks/query` (the shown Goal's graph is the navigation read's), a waiting
 * candidate's proposal and facts, a structural card's batch files, a knowledge notice's places and recovery items,
 * and the Workspace revision 标为已读 pins (R14). A detail read that fails is that card's "暂时读不到" (logged); the
 * queue, the revision (when the page waits for it) and the Task graphs are the page's own reads, and the page says
 * what their failure means (Decide: the page's read failure; Main: no cards).
 */
import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, type RouteError } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useBootstrap, useCoreQueries, useCoreQuery, usePageQuery } from '../../api/hooks.js';
import {
  noticeMessageRefOf, pinsFor, taskTripleOf, type CandidateDetail, type CandidateFactsRead, type DecideSource, type DecisionCardV1,
  type DecisionQueueReadV1, type KnowledgeNoticeRead, type KnowledgeProblemsRead, type KnowledgeRecoveryRead,
} from '../../view-model/decide.js';
import type { NavData } from '../../view-model/nav.js';
import { candidateReadOf } from '../../view-model/plan.js';
import type { MessageBody } from '@dsh-workbench/workbench-contracts/mailbox';

export type DecisionQueueTab = 'open' | 'done';

/** `adaptDecide`'s queue side; the page adds `nav`, `scope`, `selectedGoalId` and its own extra reads. */
export type DecisionQueueSource = Required<Pick<DecideSource, 'queue' | 'tasks' | 'candidates' | 'workspaceRevision'
  | 'noticeFacts' | 'noticeBodies' | 'workspaceNames'>> & Pick<DecideSource, 'proposalFiles'>;

export type DecisionQueue = {
  /** The queue's pages, `[]` before the first answer; `cards` is every card of every section. */
  pages: readonly DecisionQueueReadV1[];
  cards: readonly DecisionCardV1[];
  /** 已答复、待落实的卡：不能静默混进“完全已处理”，消费方应明确区分展示。 */
  pendingApplication: readonly DecisionCardV1[];
  /** 真正完全处理完的历史卡（`history` 段）。 */
  processed: readonly DecisionCardV1[];
  /** Null until the queue, the revision and the Task graphs have answered. */
  source: DecisionQueueSource | null;
  /** Nothing to show yet from the page's own reads (never drawn as "nothing to decide", ruling 10). */
  loading: boolean;
  /** The first of the page's own reads that failed with nothing to keep. */
  error: RouteError | null;
  /** The queue read is on its way (Decide waits for a fresh 已处理 read). */
  fetching: boolean;
  retry(): void;
};

const goalRefOf = (scope: CoreScope, goalId: string) => ({ aggregateType: 'Goal' as const, projectId: scope.projectId, goalId });
const KNOWLEDGE_KINDS: ReadonlySet<string> = new Set(['knowledge_reverted', 'knowledge_write_unconfirmed', 'knowledge_conflict']);
const NOTICE_PREFIX = 'project_notice:';
type BatchFiles = NonNullable<NonNullable<DecideSource['proposalFiles']>[string]>;
type Listed<T> = Exclude<T, 'not_found' | null>;

/** A read that failed for this card only: logged, then the card's own "暂时读不到". */
function valueOr<T>(read: { data: T | undefined; error: unknown }, failed: T): T | undefined {
  if (read.error !== null && read.data === undefined) {
    logReadError(read.error);
    return failed;
  }
  return read.data;
}

/**
 * `revision`: `page` reads the Workspace revision always and its failure is the page's (Decide); `notices` reads it
 * only while a notice is in the queue and a failure pins revision 0, logged (Main, boot:4869-4875).
 */
export function useDecisionQueue(nav: NavData | null, scope: CoreScope | null, options: {
  tab: DecisionQueueTab; goalFilter: string | null; revision: 'page' | 'notices';
}): DecisionQueue {
  const { tab, goalFilter } = options;
  const boot = useBootstrap();
  const at = scope ?? { projectId: '', workspaceId: '' };
  const queue = usePageQuery('Decide', {
    part: 'queue', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null, tab, goal: goalFilter,
  }, async (client, signal) => {
    if (scope === null) return [] as DecisionQueueReadV1[];
    const sections = tab === 'done' ? ['answered_pending_application', 'history'] : ['waiting_answer', 'notices'];
    const pages: DecisionQueueReadV1[] = [];
    let cursor: string | null = null;
    do {
      const input: Record<string, unknown> = { workspace: scope, sections, page: { limit: 100, ...(cursor === null ? {} : { cursor }) } };
      if (goalFilter !== null) input.goalRef = goalRefOf(scope, goalFilter);
      const page: DecisionQueueReadV1 = readyValue(await client.post('decisions/queue', scope, input, signal), 'decisions/queue');
      pages.push(page);
      cursor = page.nextCursor ?? null;
    } while (cursor !== null);
    return pages;
  });
  const pages = useMemo(() => queue.data ?? [], [queue.data]);
  const pendingApplication = useMemo(() => pages.flatMap((page) => page.answeredPendingApplication ?? []), [pages]);
  const processed = useMemo(() => pages.flatMap((page) => page.history ?? []), [pages]);
  const cards = useMemo(() => pages.flatMap((page) => [...(page.waitingAnswer ?? []), ...(page.answeredPendingApplication ?? []),
    ...(page.history ?? [])]), [pages]);
  const waiting = useMemo(() => pages.flatMap((page) => page.waitingAnswer ?? []), [pages]);

  const hasNotices = pages.some((page) => (page.notices ?? []).length > 0);
  const revisionOwn = options.revision === 'page';
  const registration = useCoreQuery<{ workspace: { revision: number } }>(scope, 'workspaces/registration', scope,
    { enabled: revisionOwn || hasNotices });

  /* Each Goal with a Task card reads its graph once; the shown Goal's is the navigation read's (nav.tasks). */
  const taskGoals = useMemo(() => [...new Set(cards.map((card) => taskTripleOf(card)?.goalId ?? '').filter((id) => id !== ''))]
    .filter((id) => id !== nav?.selectedGoalId), [cards, nav?.selectedGoalId]);
  const graphs = useCoreQueries<unknown>('tasks/query', taskGoals.map((id) => ({ scope: at, input: { goalRef: goalRefOf(at, id) } })), { orNull: true });

  const candidateCards = useMemo(() => waiting.filter((card) => card.source.kind === 'candidate'), [waiting]);
  const proposals = useCoreQueries<CandidateDetail['proposal']>('plans/proposal',
    candidateCards.map((card) => ({ scope: at, input: pinsFor(card, 'PlanProposal')[0]?.ref })));
  const candidateFacts = useCoreQueries<CandidateFactsRead>('decisions/candidate-card', candidateCards.map((card) => ({
    scope: at, input: { goalRef: pinsFor(card, 'Goal')[0]?.ref, proposalRef: pinsFor(card, 'PlanProposal')[0]?.ref },
  })));
  /* 3a-6: what a candidate asked for by a request changes in the current plan (the Plan page's read of its delta) */
  const asked = useMemo(() => candidateCards.filter((card) => card.requestRef !== null), [candidateCards]);
  const impacts = useCoreQueries<unknown>('plans/request-candidate', asked.map((card) => ({
    scope: at, input: { goalRef: pinsFor(card, 'Goal')[0]?.ref, requestRef: card.requestRef },
  })), { orNull: true });

  const structural = useMemo(() => waiting.filter((card) => card.source.kind === 'structural_proposal'
    && pinsFor(card, 'ArchitectureProposalBatch').length > 0), [waiting]);
  const batchFiles = useCoreQueries<{ files?: BatchFiles }>('architecture/proposal-batch-files',
    structural.map((card) => ({ scope: at, input: { batchRef: pinsFor(card, 'ArchitectureProposalBatch')[0]!.ref } })));

  const knowledge = useMemo(() => pages.flatMap((page) => page.notices ?? []).filter((notice) => KNOWLEDGE_KINDS.has(notice.noticeKind ?? '')
    && notice.itemKey.startsWith(NOTICE_PREFIX)), [pages]);
  const noticeId = (key: string) => key.slice(NOTICE_PREFIX.length);
  const conflicts = useMemo(() => knowledge.filter((notice) => notice.noticeKind === 'knowledge_conflict'), [knowledge]);
  const problems = useCoreQueries<{ problems: Listed<KnowledgeProblemsRead> } | null>('knowledge/problems',
    conflicts.map((notice) => ({ scope: at, input: { noticeId: noticeId(notice.itemKey) } })), { orNull: true });
  const recovery = useCoreQueries<{ items: Listed<KnowledgeRecoveryRead> } | null>('knowledge/recovery-items',
    knowledge.map((notice) => ({ scope: at, input: { noticeId: noticeId(notice.itemKey) } })), { orNull: true });
  /* 3a-4: a member notice is its message's text (the line view's `messages/body`, read once), in the message's workspace */
  const members = useMemo(() => pages.flatMap((page) => page.notices ?? []).flatMap((notice) => {
    const ref = noticeMessageRefOf(notice);
    return ref === null ? [] : [{ key: notice.itemKey, ref }];
  }), [pages]);
  const bodies = useCoreQueries<MessageBody | null>('messages/body', members.map(({ ref }) => ({
    scope: { projectId: ref.projectId, workspaceId: ref.workspaceId }, input: { messageRef: ref, part: 'message' }, final: true })), { orNull: true });

  const firstReads = [queue, ...(revisionOwn ? [registration] : []), ...graphs];
  const loading = nav !== null && firstReads.some((read) => read.isPending && read.fetchStatus !== 'idle');
  const error = firstReads.find((read) => read.error !== null && read.data === undefined)?.error ?? null;
  const revisionWaits = (revisionOwn || hasNotices) && registration.data === undefined
    && (revisionOwn || registration.error === null);

  const source = useMemo((): DecisionQueueSource | null => {
    if (nav === null || scope === null || queue.data === undefined || revisionWaits) return null;
    if (!revisionOwn && registration.error !== null && registration.data === undefined) logReadError(registration.error);
    const tasks: Record<string, unknown | null> = {};
    for (const id of new Set(cards.map((card) => taskTripleOf(card)?.goalId ?? '').filter((id) => id !== ''))) {
      const index = taskGoals.indexOf(id);
      if (index >= 0 && graphs[index]!.data === undefined) return null;
      tasks[id] = index < 0 ? nav.tasks : graphs[index]!.data ?? null;
    }
    const candidates: Record<string, CandidateDetail> = {};
    candidateCards.forEach((card, index) => {
      candidates[card.cardKey] = { proposal: valueOr(proposals[index]!, null) ?? null, facts: valueOr(candidateFacts[index]!, null) ?? null };
      const ask = asked.indexOf(card);
      const impact = ask < 0 ? undefined : valueOr(impacts[ask]!, 'failed');
      if (impact === 'failed') candidates[card.cardKey]!.marks = null;
      else if (impact !== undefined) {
        candidates[card.cardKey]!.marks = impact === null ? [] : candidateReadOf(impact).impact.marks
          .map((mark) => ({ change: mark.change, title: mark.after.task.title }));
      }
    });
    const proposalFiles: Record<string, BatchFiles | null> = {};
    structural.forEach((card, index) => {
      const read = batchFiles[index]!;
      if (read.data !== undefined || read.error !== null) proposalFiles[card.cardKey] = read.data?.files ?? (read.data === undefined ? null : []);
    });
    const workspaceNames: Record<string, string> = {};
    for (const entry of boot.data?.workspaces ?? []) {
      if (entry.scope.projectId === scope.projectId) workspaceNames[entry.scope.workspaceId] = entry.name;
    }
    const noticeFacts: Record<string, KnowledgeNoticeRead> = {};
    knowledge.forEach((notice, index) => {
      const conflictAt = conflicts.indexOf(notice);
      const problemRead = conflictAt < 0 ? undefined : problems[conflictAt]!;
      const problemValue = problemRead === undefined ? 'not_found' as const
        : problemRead.error !== null && problemRead.data === undefined ? null
          : problemRead.data === undefined ? undefined : problemRead.data === null ? 'not_found' as const : problemRead.data.problems;
      const read = recovery[index]!;
      if (problemValue === undefined || (read.data === undefined && read.error === null)) return;
      const items = problemValue === null || (read.error !== null && read.data === undefined) ? null
        : read.data === null || read.data === undefined ? 'not_found' as const : read.data.items;
      noticeFacts[notice.itemKey] = conflictAt < 0 ? { recovery: items } : { recovery: items, problems: problemValue };
    });
    const noticeBodies: Record<string, string | null> = {};
    members.forEach((member, index) => {
      const body = valueOr(bodies[index]!, null);
      if (body !== undefined) noticeBodies[member.key] = body?.text ?? null;
    });
    return {
      queue: queue.data, tasks, candidates, noticeFacts, noticeBodies, workspaceNames,
      workspaceRevision: registration.data?.workspace.revision ?? 0,
      ...(structural.length > 0 ? { proposalFiles } : {}),
    };
  }, [nav, scope, queue.data, revisionWaits, revisionOwn, registration.data, registration.error, cards, taskGoals, graphs,
    candidateCards, proposals, candidateFacts, asked, impacts, structural, batchFiles, boot.data, knowledge, conflicts, problems, recovery,
    members, bodies]);

  const retry = () => {
    for (const read of firstReads) if (read.error !== null) void read.refetch();
  };
  return { pages, cards, pendingApplication, processed, source, loading, error, fetching: queue.isFetching, retry };
}
