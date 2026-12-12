/**
 * The settings page's reads (page spec §3; frontend ruling 7): the Goal's workspace, the snapshot, and the
 * project's rules, work-line limits and git judgement. Each route is its own query, the independent ones run
 * at once, and each failure stays in its own block as on the old page (boot.ts `readSettingsBoard`: a failed rule,
 * limit or git read only empties that block, whose 重试 reads it again). The page counts as read once every
 * read it draws has answered once, so it never draws a half-read page, as the old page's one read did not.
 */
import { useEffect, useRef } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { BootstrapResponse, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { RoleLineDutyV1 } from '@dsh-workbench/workbench-contracts/role-line-duties';
import { readyValue, RouteError } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import { useBootstrap, useCoreQueries, useCoreQuery, usePageQuery, useSettingsQuery, type CoreRead } from '../../api/hooks.js';
import { scopeOfGoal } from '../../components/Rail/queries.js';
import {
  adaptSettings, settingsRoleLimitsOf, settingsRulesOf, settingsScopeKeyOf,
  type SettingsData, type SettingsGoalName, type SettingsRuleAnswer, type SettingsRules, type SettingsRuleView,
  type SettingsSnapshot,
} from '../../view-model/settings.js';
import { asRecord, asText } from '../../view-model/values.js';

type GoalListRead = { goals: Array<{ ref: { goalId: string }; ordinal: number | null; objective: string }> };
type RoleLimitsRead = { revision: number; running: Record<RoleLineDutyV1, number>; open: Record<RoleLineDutyV1, number> };
type AllocationRead = { duties: Record<RoleLineDutyV1, { holders: readonly unknown[] }> };
type MessageRead = { createdAt?: unknown; decision?: { source?: unknown }; response?: { decision?: { source?: unknown } } | null };
type CardRead = { subject?: { kind?: unknown; goalRef?: { goalId?: unknown } } };
type Rule = SettingsRuleView['rules'][number];

const settled = (query: UseQueryResult<unknown, unknown>): boolean => !query.isPending;

/** An answer message lives in its Session's workspace, which its ref names. */
function scopeOfRef(ref: unknown): CoreScope {
  const record = asRecord(ref);
  return { projectId: asText(record.projectId), workspaceId: asText(record.workspaceId) };
}

/** The card a rule's answer came from: the answer's own slot, or a synthetic answer's `decision` metadata
 *  (boot.ts `settingsRuleAnswerOf`, `contracts/core/session-message.ts:79-98`). */
function cardSourceOf(message: MessageRead): unknown {
  const response = asRecord(message.response);
  return response.decision !== undefined ? asRecord(response.decision).source : asRecord(message.decision).source;
}

/** The answer's date and its card's subject; without either the rule says only “你答卡时存的”. */
function ruleAnswerOf(message: MessageRead, card: CardRead): SettingsRuleAnswer | null {
  const at = asText(message.createdAt);
  const subject = asRecord(card.subject);
  const kind = asText(subject.kind);
  if (at === '') return null;
  if (kind === 'goal') return { at, scope: 'goal', goalId: asText(asRecord(subject.goalRef).goalId) };
  return kind === 'project' ? { at, scope: 'project', goalId: null } : null;
}

/** One read per distinct workspace and input (two rules may come from one answer, two answers from one card);
 *  `at` is a read's place among them. */
function distinct(reads: readonly CoreRead[]): { reads: CoreRead[]; at(read: CoreRead): number } {
  const keyOf = (read: CoreRead) => JSON.stringify([read.scope, read.input]);
  const keys = [...new Set(reads.map(keyOf))];
  return { reads: keys.map((key) => reads.find((read) => keyOf(read) === key)!), at: (read) => keys.indexOf(keyOf(read)) };
}

/** A read failure the page does not show word for word goes to the console, once each (boot.ts `logReadError`). */
function useLogged(errors: readonly unknown[]): void {
  const seen = useRef(new WeakSet<object>());
  useEffect(() => {
    for (const error of errors) {
      if (typeof error !== 'object' || error === null || seen.current.has(error)) continue;
      seen.current.add(error);
      logReadError(error);
    }
  });
}

/**
 * Reads 4–7: `autonomy-rules`; the project's Goal names, only when a rule names a Goal (one `goals/list` per
 * workspace, merged); each live rule's answer message and then its card. A failed name or answer read only
 * leaves that name or that rule's source unread.
 */
function useRules(scope: CoreScope | null, projectId: string, workspaces: readonly { scope: CoreScope }[]) {
  const view = useCoreQuery<SettingsRuleView>(scope, 'autonomy-rules', { projectRef: { projectId } });
  const rules = view.data?.rules ?? [];
  const named = rules.some((rule) => rule.scope.some((item) => item.kind === 'goal'));
  const lists = useCoreQueries<GoalListRead>('goals/list',
    named ? workspaces.map(({ scope: at }) => ({ scope: at, input: { workspace: at } })) : []);
  const sourced = rules.filter((rule): rule is Rule & { approvedFrom: NonNullable<Rule['approvedFrom']> } =>
    rule.state === 'active' && rule.approvedFrom !== null);
  const messageReads = sourced.map((rule) => ({ scope: scopeOfRef(rule.approvedFrom.answerMessageRef), input: rule.approvedFrom.answerMessageRef }));
  const messageSet = distinct(messageReads);
  const messages = useCoreQueries<MessageRead>('messages/read', messageSet.reads);
  const messageOf = (i: number) => messages[messageSet.at(messageReads[i]!)]?.data;
  const cardReads = sourced.map((_, i): CoreRead | null => {
    const message = messageOf(i);
    return message === undefined ? null : { scope: messageReads[i]!.scope, input: { source: cardSourceOf(message) } };
  });
  const cardSet = distinct(cardReads.filter((read) => read !== null));
  const cards = useCoreQueries<CardRead>('decisions/card', cardSet.reads);
  useLogged([view.error, ...lists.map((q) => q.error), ...messages.map((q) => q.error), ...cards.map((q) => q.error)]);

  let data: SettingsRules | null = null;
  if (view.data !== undefined) {
    const goals: Record<string, SettingsGoalName> | null = named ? {} : null;
    for (const list of lists) for (const goal of list.data?.goals ?? []) {
      goals![goal.ref.goalId] = { ordinal: goal.ordinal, objective: goal.objective };
    }
    const answers: Record<string, SettingsRuleAnswer> = {};
    sourced.forEach((rule, i) => {
      const read = cardReads[i];
      const card = read === null || read === undefined ? undefined : cards[cardSet.at(read)]?.data;
      const answer = card === undefined ? null : ruleAnswerOf(messageOf(i)!, card);
      if (answer !== null) answers[rule.ref.ruleId] = answer;
    });
    data = settingsRulesOf(view.data, goals, answers);
  }
  return {
    rules: data,
    ready: settled(view) && [...lists, ...messages, ...cards].every(settled),
    retry: () => void view.refetch(),
  };
}

/** Reads 8–9: the project's limits and, beside them, the allocation for “现在” (its failure only leaves “—”). */
function useRoleLimits(scope: CoreScope | null, projectId: string) {
  const view = useCoreQuery<RoleLimitsRead>(scope, 'projects/role-limits', { projectRef: { projectId } });
  const allocation = useCoreQuery<AllocationRead>(scope, 'role-lines/allocation', {});
  useLogged([view.error, allocation.error]);
  return {
    limits: view.data === undefined ? null : settingsRoleLimitsOf(view.data, allocation.data ?? null),
    ready: settled(view) && settled(allocation),
    retry: () => { void view.refetch(); void allocation.refetch(); },
  };
}

/**
 * Read 10: one `knowledge/status` per snapshot workspace (the rows the block draws). `unsupported` is an answer,
 * not a failure (not a git repository: false), so the reads are one composite query whose failures are values:
 * as separate core reads, a checkout outside git would be read again every 2 s. Anything else is unknown (null).
 */
function useKnowledgeGit(scope: CoreScope | null, rows: readonly { scope: CoreScope }[]) {
  const keys = scope === null ? '' : rows.map((row) => settingsScopeKeyOf(row.scope)).join(' ');
  const read = usePageQuery<Record<string, boolean | null>>('Settings', { part: 'git', workspaces: keys }, async (client, signal) => {
    if (keys === '') return {};
    return Object.fromEntries(await Promise.all(rows.map(async ({ scope: at }): Promise<[string, boolean | null]> => {
      const key = settingsScopeKeyOf(at);
      try {
        readyValue(await client.post('knowledge/status', at, {}, signal), 'knowledge/status');
        return [key, true];
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof RouteError && error.code === 'unsupported') return [key, false];
        logReadError(error);
        return [key, null];
      }
    })));
  });
  return { git: read.data ?? {}, ready: settled(read), retry: () => void read.refetch() };
}

export type SettingsRead = {
  /** The whole page once every read it draws has answered; null while loading or after a first-read failure. */
  data: SettingsData | null;
  /** The first read that failed with nothing to show (the page's 读失败 and 重试). */
  error: unknown;
  retry(): void;
  /** The three blocks' own 重试 (a block whose read failed). */
  retryRules(): void;
  retryLimits(): void;
  retryGit(): void;
};

/**
 * The page's data (spec §3). The Goal decides the project and the write range (its workspace; without a Goal the
 * first workspace); no workspace open leaves the range null and reads none of the project routes. The project
 * name is the bootstrap's name of the project's first workspace.
 */
export function useSettingsData(goalId: string | null): SettingsRead {
  const workspaces: BootstrapResponse['workspaces'] = useBootstrap().data?.workspaces ?? [];
  const found = usePageQuery<CoreScope | null>('Settings',
    { part: 'scope', goal: goalId, workspaces: workspaces.map((at) => settingsScopeKeyOf(at.scope)).join(' ') },
    (client, signal) => scopeOfGoal(client, workspaces, goalId, signal));
  const scope = found.data ?? null;
  const projectId = scope?.projectId ?? '';
  const projectName = workspaces.find((at) => at.scope.projectId === projectId)?.name ?? '';
  const snapshot = useSettingsQuery<SettingsSnapshot>('snapshot', {});
  const rules = useRules(scope, projectId, workspaces.filter((at) => at.scope.projectId === projectId));
  const limits = useRoleLimits(scope, projectId);
  const base = snapshot.data === undefined ? null : adaptSettings(snapshot.data, projectName, projectId);
  const git = useKnowledgeGit(scope, base?.workspaces ?? []);

  const ready = base !== null && found.data !== undefined
    && (scope === null || (rules.ready && limits.ready && git.ready));
  const failed = [found, snapshot].find((query) => query.data === undefined && query.error !== null);
  return {
    data: !ready ? null : { ...base, scope, rules: rules.rules, roleLimits: limits.limits, knowledgeGit: git.git },
    error: failed?.error ?? null,
    retry: () => {
      for (const query of [found, snapshot]) if (query.error !== null) void query.refetch();
    },
    retryRules: rules.retry,
    retryLimits: limits.retry,
    retryGit: git.retry,
  };
}
