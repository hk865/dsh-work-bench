/**
 * The Goal bar's writes (boot.ts `controlGoal`, `retryResume`, `acceptPartial`, `setGoalAutonomy`,
 * `readCopyDraft`, `confirmCopy`). Every write pins exactly the revisions the shown navigation read carried
 * (§2.8: never a second read after the click); a revision conflict rereads the project before the person clicks
 * again. One click sends one write: each hook keeps a latch that a second click in the same turn already sees.
 */
import { useRef, useState } from 'react';
import type { ControlIntentSnapshotV1 } from '@dsh-workbench/workbench-contracts/control-intent';
import type { SessionMessageRef } from '@dsh-workbench/workbench-contracts/core/session-message';
import type { GoalAutonomyV1 } from '@dsh-workbench/workbench-contracts/goal-decisions';
import type { GoalCopyConfirmResultV1, GoalCopyDraftResultV1 } from '@dsh-workbench/workbench-contracts/goal-card';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { MessageBody } from '@dsh-workbench/workbench-contracts/mailbox';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import {
  acceptPartialTextOf, autonomyTextOf, copyConfirmTextOf, goalControlTextOf, logReadError, NO_GOAL_STATE_TEXT, PREVIOUS_GOAL_TEXT,
  writeTextOf,
} from '../../api/error-text.js';
import { useApi, useGraphWrite, usePlainWrite } from '../../api/hooks.js';
import {
  copyDraftOf, copyReportOf, goalControlReportOf, type GoalControlOutcomeReadV1, type GoalControlReportLine, type MainCopyDraft,
} from '../../view-model/main.js';
import { messageBodyKey } from '../../view-model/member.js';
import { completionRevisionOf, type NavData } from '../../view-model/nav.js';

type Pin = { ref: unknown; revision: number };
type GoalRef = { aggregateType: 'Goal'; projectId: string; goalId: string };
export type GoalPins = { scope: CoreScope; goalRef: GoalRef; goalPin: Pin; phasePin: Pin };

/** The shown Goal's two pins, or null when the read did not carry them (a control then says so and sends nothing). */
export function shownGoalPinsOf(nav: NavData | null): GoalPins | null {
  if (nav === null || nav.scope === null || nav.selectedGoalId === null || nav.selectedGoalRevision === null || nav.phaseRevision === null) return null;
  const goalRef: GoalRef = { aggregateType: 'Goal', projectId: nav.scope.projectId, goalId: nav.selectedGoalId };
  return {
    scope: nav.scope, goalRef, goalPin: { ref: goalRef, revision: nav.selectedGoalRevision },
    phasePin: { ref: { ...goalRef, aggregateType: 'GoalPhase' }, revision: nav.phaseRevision },
  };
}

/** One write at a time: `hold` refuses while one is in flight, even before React draws the busy state. */
function useLatch() {
  const held = useRef(false);
  const [busy, setBusy] = useState(false);
  const hold = async <T>(go: () => Promise<T>): Promise<T | undefined> => {
    if (held.current) return undefined;
    held.current = true;
    setBusy(true);
    try {
      return await go();
    } finally {
      held.current = false;
      setBusy(false);
    }
  };
  return { busy, hold };
}

/** 5.5-2: each submitted resume's `controls/read` observation; a failed read leaves the table's 已送去恢复. */
async function readEnteredResumes(client: HostClient, scope: CoreScope, outcome: GoalControlOutcomeReadV1) {
  const entered = new Map<string, ControlIntentSnapshotV1>();
  for (const run of outcome.fanOut.runs) {
    if ((run.outcome !== 'submitted' && run.outcome !== 'already_submitted') || run.intentRef === null) continue;
    try {
      entered.set(run.runRef.runId, readyValue<ControlIntentSnapshotV1>(await client.post('controls/read', scope, run.intentRef), 'controls/read'));
    } catch (error) {
      logReadError(error);
    }
  }
  return entered;
}

/** 5.5-2/5.6-6: the fan-out's raw reasons are English and stay in the log. */
function logFanOut(outcome: GoalControlOutcomeReadV1): void {
  const fanOut = outcome.fanOut;
  if ((fanOut.problem ?? '') !== '') logReadError(new Error(fanOut.problem!));
  for (const run of fanOut.runs) {
    if ((run.outcome === 'skipped' || run.outcome === 'failed') && (run.reason ?? '') !== '') logReadError(new Error(run.reason!));
  }
  for (const continuation of fanOut.continuations ?? []) {
    if ((continuation.outcome === 'refused' || continuation.outcome === 'failed') && (continuation.reason ?? '') !== '') {
      logReadError(new Error(continuation.reason!));
    }
  }
}

type SavedResume = { goalId: string; scope: CoreScope; goalRef: GoalRef; requestId: string; expected: Pin[] };

/**
 * 暂停 / 继续 / 取消 and 重试恢复 (one in-flight state for the four). A control's receipt goes to `onReport` (the
 * page draws it at the end of the conversation); a failure is the bar's own line. 重试恢复 resends the last resume
 * with its first request id and pins, offered while the Host still reports that resume's re-entry failure.
 */
export function useGoalControls(nav: NavData | null, onReport: (lines: GoalControlReportLine[]) => void) {
  const { client, hub } = useApi();
  const write = useGraphWrite<GoalControlOutcomeReadV1>('goals/control');
  const latch = useLatch();
  const [fail, setFail] = useState<string | null>(null);
  const [lastResume, setLastResume] = useState<SavedResume | null>(null);
  const send = (go: () => Promise<void>) => latch.hold(async () => {
    setFail(null);
    try {
      await go();
    } catch (error) {
      logReadError(error);
      if (error instanceof RouteError && error.code === 'revision_conflict' && nav?.scope) hub.refetchProject(nav.scope.projectId);
      setFail(goalControlTextOf(error));
    }
  });
  const control = (kind: 'pause' | 'resume' | 'cancel') => send(async () => {
    const pins = shownGoalPinsOf(nav);
    if (pins === null) { setFail(NO_GOAL_STATE_TEXT); return; }
    const requestId = globalThis.crypto.randomUUID();
    const expected = [pins.goalPin, pins.phasePin];
    const outcome = await write.mutateAsync({
      scope: pins.scope, input: { goalRef: pins.goalRef, control: kind, reason: null }, expected, requestId,
    });
    const entered = kind === 'resume' ? await readEnteredResumes(client, pins.scope, outcome) : new Map<string, ControlIntentSnapshotV1>();
    if (kind === 'resume') setLastResume({ goalId: pins.goalRef.goalId, scope: pins.scope, goalRef: pins.goalRef, requestId, expected });
    logFanOut(outcome);
    onReport(goalControlReportOf(outcome, kind, nav?.tasks ?? null, entered));
  });
  const retry = () => send(async () => {
    if (lastResume === null) return;
    await write.mutateAsync({
      scope: lastResume.scope, input: { goalRef: lastResume.goalRef, control: 'resume', reason: null },
      expected: lastResume.expected, requestId: lastResume.requestId,
    });
  });
  const canRetry = lastResume !== null && lastResume.goalId === nav?.selectedGoalId
    && (nav?.selectedDisplay?.facts.reentryFailures.length ?? 0) > 0;
  return { busy: latch.busy, fail, setFail, control, retry, canRetry };
}

/** 接受现有结果、结束目标 with the person's reason; resolves to the failure sentence, or null when it committed. */
export function useAcceptPartial(nav: NavData | null) {
  const { hub } = useApi();
  const write = useGraphWrite('goals/accept-partial');
  const latch = useLatch();
  const accept = (rationale: string) => latch.hold(async (): Promise<string | null> => {
    const pins = shownGoalPinsOf(nav);
    if (pins === null) return NO_GOAL_STATE_TEXT;
    try {
      await write.mutateAsync({ scope: pins.scope, input: { goalRef: pins.goalRef, rationale }, expected: [pins.goalPin, pins.phasePin] });
      return null;
    } catch (error) {
      if (error instanceof RouteError && error.code === 'revision_conflict') hub.refetchProject(pins.scope.projectId);
      return acceptPartialTextOf(error);
    }
  });
  return { busy: latch.busy, accept };
}

/** The Goal's autonomy (`goals/settings/set`). A Goal that waits for another also pins that Goal and its GoalPhase. */
export function useGoalAutonomy(nav: NavData | null) {
  const { client, hub } = useApi();
  const write = useGraphWrite('goals/settings/set');
  const latch = useLatch();
  const choose = (autonomy: GoalAutonomyV1) => latch.hold(async (): Promise<string | null> => {
    const pins = shownGoalPinsOf(nav);
    if (pins === null) return NO_GOAL_STATE_TEXT;
    const goals = nav?.goals ?? [];
    const waitForGoalRef = goals.find((goal) => goal.goalId === pins.goalRef.goalId)?.waitForGoalRef ?? null;
    const expected: Pin[] = [pins.goalPin];
    if (waitForGoalRef !== null) {
      const previous = goals.find((goal) => goal.goalId === waitForGoalRef.goalId);
      try {
        if (previous === undefined) throw new Error('predecessor is missing from goals/list');
        let graph: unknown = null;
        try {
          graph = readyValue(await client.post('tasks/query', pins.scope, { goalRef: waitForGoalRef }), 'tasks/query');
        } catch (error) {
          if (!(error instanceof RouteError) || error.code !== 'not_found') throw error;
        }
        expected.push({ ref: waitForGoalRef, revision: previous.revision },
          { ref: { ...waitForGoalRef, aggregateType: 'GoalPhase' }, revision: completionRevisionOf(graph) });
      } catch (error) {
        logReadError(error);
        return PREVIOUS_GOAL_TEXT;
      }
    }
    try {
      await write.mutateAsync({ scope: pins.scope, input: { goalRef: pins.goalRef, autonomy, waitForGoalRef }, expected });
      return null;
    } catch (error) {
      if (error instanceof RouteError && error.code === 'revision_conflict') hub.refetchProject(pins.scope.projectId);
      return autonomyTextOf(error);
    }
  });
  return { busy: latch.busy, choose };
}

/**
 * 重新入队 of a cancelled Goal (D49-13): read the copy draft (each candidate's body once; a failed one is its fixed
 * sentence), let the person tick the interventions to carry, then copy. A revision conflict rereads the draft while
 * the card stays open, keeping the ticks that still exist.
 */
export function useRequeueCopy(nav: NavData | null, onReport: (lines: GoalControlReportLine[]) => void) {
  const { client, hub } = useApi();
  const write = usePlainWrite<GoalCopyConfirmResultV1>('goals/copy-confirm', ['committed']);
  const latch = useLatch();
  const [draft, setDraft] = useState<MainCopyDraft | null>(null);
  const [picks, setPicks] = useState<string[]>([]);
  const [error, setError] = useState('');

  const readDraft = async (shown: NavData, scope: CoreScope, goalId: string): Promise<MainCopyDraft> => {
    const goalRef = { aggregateType: 'Goal' as const, projectId: scope.projectId, goalId };
    const value = readyValue<GoalCopyDraftResultV1>(await client.post('goals/copy-draft', scope, { goalRef }), 'goals/copy-draft');
    const bodies: Record<string, string> = {};
    if (value.interventions.available) {
      for (const candidate of value.interventions.candidates) {
        const key = messageBodyKey(candidate.messageRef, 'message');
        try {
          bodies[key] = readyValue<MessageBody>(
            await client.post('messages/body', scope, { messageRef: candidate.messageRef, part: 'message' }), 'messages/body').text;
        } catch (failure) {
          logReadError(failure);
          bodies[key] = '这条消息暂时读不到';
        }
      }
    }
    return copyDraftOf(value, bodies, shown);
  };

  /** Opens the card; resolves to the bar's failure sentence when the draft could not be read. */
  const open = () => latch.hold(async (): Promise<string | null> => {
    if (nav === null || nav.scope === null || nav.selectedGoalId === null) return NO_GOAL_STATE_TEXT;
    try {
      setDraft(await readDraft(nav, nav.scope, nav.selectedGoalId));
      setPicks([]);
      setError('');
      return null;
    } catch (failure) {
      logReadError(failure);
      return writeTextOf(failure);
    }
  });
  const close = () => { setDraft(null); setPicks([]); setError(''); };
  const toggle = (messageId: string) => setPicks((now) => now.includes(messageId) ? now.filter((id) => id !== messageId) : [...now, messageId]);
  const confirm = () => latch.hold(async () => {
    if (draft === null || nav === null || nav.scope === null) return;
    const shown = nav;
    const scope = nav.scope;
    const selected: SessionMessageRef[] = draft.candidates
      .filter((candidate) => candidate.selectable && picks.includes(candidate.ref.messageId)).map((candidate) => candidate.ref);
    setError('');
    try {
      const result = await write.mutateAsync({ scope, input: {
        commandId: globalThis.crypto.randomUUID(),
        sourceGoalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId: draft.goalId },
        expectedSourceRevision: draft.sourceRevision,
        selectedInterventions: selected,
      } });
      close();
      onReport(copyReportOf(result));
    } catch (failure) {
      logReadError(failure);
      if (!(failure instanceof RouteError) || failure.code !== 'revision_conflict') { setError(copyConfirmTextOf(failure)); return; }
      hub.refetchProject(scope.projectId);
      try {
        const again = await readDraft(shown, scope, draft.goalId);
        const ids = again.candidates.map((candidate) => candidate.ref.messageId);
        setDraft(again);
        setPicks((now) => now.filter((id) => ids.includes(id)));
        setError(copyConfirmTextOf(failure));
      } catch (reread) {
        setError(writeTextOf(reread));
      }
    }
  });
  return { busy: latch.busy, draft, picks, error, open, close, toggle, confirm };
}
