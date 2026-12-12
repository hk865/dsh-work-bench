/**
 * The Decide page's reads (Decide spec §3; rulings 6, 7). The navigation read is the rail's own (`useNav`, shared
 * with `RailContainer`); the queue body is the shared `useDecisionQueue` (DecisionCard/queue.ts, the same read Main's
 * card slot draws: the queue's pages, each Goal's `tasks/query`, a candidate's proposal and facts, a structural card's
 * files, a knowledge notice's places, the Workspace revision). This page adds, each its own cached read: the settings
 * snapshot's checks, the stored rules, an answer body asked for. A detail read that fails is that card's "暂时读不到",
 * never the page's failure; the queue, the registration and the Task graphs fail the page as before.
 */
import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useCoreQueries, usePageQuery } from '../../api/hooks.js';
import { useDecisionQueue, type DecisionQueueTab } from '../../components/DecisionCard/index.js';
import {
  adaptDecide, saveRuleActionOf, storedRuleOf, taskTripleOf, type DecideCheckRow, type DecideData, type DecisionCardV1,
} from '../../view-model/decide.js';
import type { NavData } from '../../view-model/nav.js';
import { adaptSettings, type SettingsRuleView, type SettingsSnapshot } from '../../view-model/settings.js';
import { asRecord, asText } from '../../view-model/values.js';

export type DecideTab = DecisionQueueTab;

/** The settings snapshot's checks by checkId with their structured task lists (boot `readSnapshotCheckRows`), read
 * only while a waiting stop card has a Task; a failed read is `null` (logged). */
async function readCheckRows(client: HostClient, projectId: string): Promise<Record<string, DecideCheckRow> | null> {
  try {
    const snapshot = readyValue<SettingsSnapshot>(await client.settings('snapshot', {}), 'settings/snapshot');
    const raw = snapshot.workspaces.flatMap((workspace) => workspace.checks ?? []);
    const rows: Record<string, DecideCheckRow> = {};
    for (const workspace of adaptSettings(snapshot, '', projectId).workspaces) {
      for (const check of workspace.checks) {
        const own = raw.find((entry) => entry.checkId === check.checkId);
        rows[check.checkId] = { ...check, ...(own === undefined ? {} : { taskIds: own.taskIds }) };
      }
    }
    return rows;
  } catch (error) {
    if (!(error instanceof RouteError)) throw error;
    logReadError(error);
    return null;
  }
}

/** 已处理: the stored autonomy rules and, for each approved release card a rule names, when its answer was written
 * (boot `readDecisionRules`); the rules' failed read is `null` (the card still offers 以后这类都这样). */
async function readRules(client: HostClient, scope: CoreScope, cards: readonly DecisionCardV1[]) {
  let rules: SettingsRuleView | null;
  try {
    rules = readyValue<SettingsRuleView>(await client.post('autonomy-rules', scope, { projectRef: { projectId: scope.projectId } }), 'autonomy-rules');
  } catch (error) {
    logReadError(error);
    return { rules: null };
  }
  const saveRuleAnswerAt: Record<string, string | null> = {};
  await Promise.all(cards.map(async (card) => {
    const from = storedRuleOf(card.cardKey, rules)?.approvedFrom;
    if (!from) return;
    const ref = asRecord(from.answerMessageRef);
    try {
      const message = readyValue<{ createdAt?: unknown }>(await client.post('messages/read',
        { projectId: asText(ref.projectId), workspaceId: asText(ref.workspaceId) }, ref), 'messages/read');
      saveRuleAnswerAt[card.cardKey] = asText(message.createdAt) || null;
    } catch (error) {
      logReadError(error);
      saveRuleAnswerAt[card.cardKey] = null;
    }
  }));
  return { rules, saveRuleAnswerAt };
}

export type DecideRead = {
  data: DecideData | null;
  /** Nothing to show yet: never drawn as "nothing to decide" (ruling 10). */
  loading: boolean;
  /** The queue read is not on its way (an effect waiting for a fresh 已处理 read checks it). */
  settled: boolean;
  /** The first read failed (no data to keep); the page shows it with 重试. */
  error: unknown;
  retry(): void;
};

/**
 * The page's data: `adaptDecide` over the reads above. `nav` is the rail's navigation read; `answers` are the cards
 * whose 看答复 was clicked (their `materials/open` is read once and never again, ruling 7).
 */
export function useDecideRead(nav: NavData | null, scope: CoreScope | null, tab: DecideTab, goalFilter: string | null,
  answers: readonly string[]): DecideRead {
  const queue = useDecisionQueue(nav, scope, { tab, goalFilter, revision: 'page' });
  const { pages, cards, source } = queue;
  const waiting = useMemo(() => pages.flatMap((page) => page.waitingAnswer ?? []), [pages]);

  const needChecks = waiting.some((card) => card.source.kind === 'goal_cause' && taskTripleOf(card) !== null);
  const checks = usePageQuery('Decide', { part: 'checks', project: scope?.projectId ?? null, need: needChecks ? '1' : '0' },
    async (client) => ({ rows: needChecks && scope !== null ? await readCheckRows(client, scope.projectId) : undefined }));

  const approved = useMemo(() => cards.filter((card) => card.state !== 'waiting_answer' && saveRuleActionOf(card) !== null), [cards]);
  const rules = usePageQuery('Decide', { part: 'rules', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null,
    cards: tab === 'done' ? approved.map((card) => card.cardKey).join('\n') : '' },
  async (client) => (tab === 'done' && approved.length > 0 && scope !== null ? readRules(client, scope, approved) : {}));

  const at = scope ?? { projectId: '', workspaceId: '' };
  const bodies = useMemo(() => answers.map((key) => ({ key, ref: cards.find((card) => card.cardKey === key)?.answer?.bodyRef ?? null }))
    .filter((entry) => entry.ref !== null), [answers, cards]);
  const bodyReads = useCoreQueries<{ body?: unknown }>('materials/open',
    bodies.map((entry) => ({ scope: at, input: { ref: entry.ref, usage: 'historical_explanation' }, final: true })));

  const data = useMemo((): DecideData | null => {
    if (nav === null || scope === null || source === null) return null;
    const answerBodies: Record<string, string> = {};
    bodies.forEach((entry, index) => {
      const body = bodyReads[index]?.data;
      if (body !== undefined) answerBodies[entry.key] = asText(body.body);
    });
    const checkRows = checks.data?.rows;
    return adaptDecide({
      ...source, nav, scope, selectedGoalId: nav.selectedGoalId, answerBodies,
      ...(checkRows === undefined ? {} : { checkRows }),
      ...(rules.data ?? {}),
    }, { tab, goalFilter, selectedCardKey: null, factsOpen: false, step: null, form: {}, lineKey: null });
  }, [nav, scope, source, bodies, bodyReads, checks.data, rules.data, tab, goalFilter]);

  return {
    data, loading: queue.loading || (nav !== null && data === null && queue.error === null),
    settled: !queue.fetching && !rules.isFetching, error: queue.error, retry: queue.retry,
  };
}
