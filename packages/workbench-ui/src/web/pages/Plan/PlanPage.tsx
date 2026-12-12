/**
 * The Plan page, `/workbench/plan?goal=` (Plan spec; rulings 1–23): one Goal from the person's request to the adopted
 * plan. The centre is the secretary's conversation with the conflict card, the goal card, the plan card, the version
 * lines, the notices and the gap rows, or a work line opened from the rail (in the address, ruling 4); the dock is the
 * Goal bar, the Goal's first card and the composer; the right panel draws the adopted plan and the architecture.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import { pageTextOf } from '../../api/error-text.js';
import { useApi } from '../../api/hooks.js';
import { AppShell, usePaneArea, usePanel } from '../../components/AppShell/index.js';
import {
  AuxPanelContainer, useAuxState, type AuxQuotes, type AuxState, type AuxTabContent, type AuxTabKey, type FileQuote,
} from '../../components/AuxPanel/index.js';
import { CenterHead } from '../../components/CenterHead/index.js';
import { InlineText } from '../../components/Text/index.js';
import { goalNameOf } from '../../view-model/text.js';
import { Composer } from '../../components/Composer/index.js';
import { ConvTabs, convMoreGroup, type ConvView } from '../../components/ConvTabs/index.js';
import { DecisionCard, answerOutcomeOf, useAnswerCard, useAskCard, useDecisionQueue, type AnswerOutcome, type AnswerReplay } from '../../components/DecisionCard/index.js';
import { DensityMenu, densityMoreGroup } from '../../components/DensityMenu/index.js';
import { Dock } from '../../components/Dock/index.js';
import { GoalBarContainer } from '../../components/GoalBar/index.js';
import { LineViewContainer } from '../../components/LineView/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { RailContainer } from '../../components/Rail/index.js';
import type { Density } from '../../components/RunBlock/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading } from '../../components/status/PageStates.js';
import { adaptDecide, type DecideRow } from '../../view-model/decide.js';
import { AUTONOMY_TEXT } from '../../view-model/goals.js';
import type { NavData, NavLine } from '../../view-model/nav.js';
import { adoptedPlanDoc, type PlanData, type PlanDoc, type PlanProposalShape } from '../../view-model/plan.js';
import { PlanWriteError, usePlanWrites, type SentBubble } from './actions.js';
import { ConflictCard, GoalDraftCard, PlanCard } from './PlanCards.js';
import { adoptStateOf, autoReadoptFingerprintOf, createAdoptLock, evaluateAutoReadopt, type AdoptState } from './readopt.js';
import {
  cardRuntimeOf, EMPTY_CARD_RUNTIME, mergeQueueRows, patchCardRuntime, rowOfKey, type CardRuntime,
} from './selection.js';
import {
  ArchDetail, ArchMapPane, MAP_START, PlanMapTools, TaskDetail, TaskMapPane, useArchTree, useTaskTree, type MapPick,
} from './PlanMap.js';
import { ASK_CHECK_TIP, PlanLine, PlanSysRow, PlanThread, TraceLedger, type ThreadRow } from './PlanThread.js';
import { usePlanRead } from './queries.js';
import './plan.css';

type Quote = FileQuote & { id: string };
type Ask = { key: string; ref: string; sq: string };
/** The page's own state (Plan spec §5): the centre, the composer, the card slot, the stop failures and the maps. */
type Ui = {
  pane: 'chat' | 'trace'; dens: Density; runs: Record<string, boolean>; accOpen: boolean; sec: Record<string, boolean>;
  menu: boolean; pick: string | null; cfPick: string | null;
  draft: string; iterKey: string | null; ask: Ask | null; quotes: Quote[]; held: string[]; sending: boolean;
  err: string; errKeep: boolean; pending: SentBubble[];
  /** 当前打开的答卡：按稳定 `cardKey` 选，重读移动卡片也不漂移。 */
  selectedCardKey: string | null; picked: string | null; facts: boolean; confirmOpen: boolean;
  /** 每张答卡的失败 / 在途 / 待落实态，按 `cardKey` 绑定，直接画在卡内。 */
  cards: Record<string, CardRuntime>;
  stopFail: Record<string, string>; map: MapPick;
};
const START: Ui = {
  pane: 'chat', dens: '标准', runs: {}, accOpen: false, sec: {}, menu: false, pick: null, cfPick: null,
  draft: '', iterKey: null, ask: null, quotes: [], held: [], sending: false, err: '', errKeep: false, pending: [],
  selectedCardKey: null, picked: null, facts: false, confirmOpen: false, cards: {}, stopFail: {}, map: MAP_START,
};

const quoteLines = (q: FileQuote) => (q.a === null ? '整个文件' : q.a === q.b ? '第 ' + String(q.a) + ' 行' : '第 ' + String(q.a) + '–' + String(q.b) + ' 行');

/** Plan:4886 `planPh`. */
function placeholderOf(iterKey: string | null, phase: string): string {
  if (iterKey !== null) return iterKey === 'G' ? '说要怎么改目标卡，比如加一条验收或约束' : '说要怎么改方案 ' + iterKey + '，比如去掉一个任务、加一个检查';
  return phase === 'conflict' ? '问秘书，或先在上面选怎么处理冲突'
    : phase === 'goal' ? '问秘书。要改目标卡，点它下面的“在对话里修改”'
      : phase === 'plan' ? '问秘书。要改方案，选中它点“在对话里修改”' : '问秘书，或说出你要做的事';
}

/** boot `adoptNoteOf` (P2) now lives in `readopt.ts`; the page only wires it. */
const sameProposal = (doc: PlanDoc | null, wait: PlanProposalShape) =>
  doc?.proposal?.ref.proposalId === wait.ref.proposalId && doc.proposal.revision === wait.revision;

export function PlanPage() {
  const [search, setSearch] = useSearchParams();
  const goalParam = search.get('goal');
  const lineProject = search.get('lineProject');
  const lineSession = search.get('lineSession');
  const [ui, setUi] = useState<Ui>(START);
  /* A patch that changes nothing keeps the state object, so an effect that reports a value never loops. */
  const set = useCallback((patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)) => setUi((was) => {
    const next = typeof patch === 'function' ? patch(was) : patch;
    return (Object.keys(next) as (keyof Ui)[]).every((key) => Object.is(was[key], next[key])) ? was : { ...was, ...next };
  }), []);
  const read = usePlanRead(goalParam, ui.pane === 'trace');
  const { nav } = read;
  const goal = nav?.selectedGoalId ?? null;
  const scope = nav?.scope ?? null;
  const aux = useAuxState('task');
  const writes = usePlanWrites();
  const answer = useAnswerCard();
  const askCard = useAskCard();
  const { hub } = useApi();
  /* 已答复、待落实的卡不在 Plan 自己的“要决定”段里；共用队列读进来，按本 Goal 过滤后并入卡片槽。 */
  const doneQueue = useDecisionQueue(read.nav, scope, { tab: 'done', goalFilter: goal, revision: 'notices' });

  /* Ruling 4: what the page shows is in the address; a Goal the read chose goes there too (replace). */
  useEffect(() => {
    if (goalParam === null && goal !== null) setSearch((was) => { const next = new URLSearchParams(was); next.set('goal', goal); return next; }, { replace: true });
  }, [goalParam, goal, setSearch]);

  /* P2 (DPS-1): a stopping adoption waits per Goal in this page's state; leaving the page drops it (spec Q7). Each
     `(Goal, proposal, revision, task-state)` fingerprint is stored in a Set and auto-tried at most once, so a state
     swing `A → B → A` never auto-fires A again. The manual retry shares the same in-flight lock. */
  const [waits, setWaits] = useState<Record<string, { proposal: PlanProposalShape; attempted: Set<string> }>>({});
  const [adoptBusy, setAdoptBusy] = useState(false);
  const [adoptLock] = useState(createAdoptLock);
  const adopted = useRef({ pending: new Map<string, PlanProposalShape>(), cards: new Map<string, { revision: number; doc: PlanDoc }>() });
  const errHold = useRef(0);
  const beginAdopt = useCallback(() => {
    if (!adoptLock.tryBegin()) return false;
    setAdoptBusy(true);
    return true;
  }, [adoptLock]);
  const endAdopt = useCallback(() => { adoptLock.end(); setAdoptBusy(false); }, [adoptLock]);
  const markStopping = useCallback((g: string, proposal: PlanProposalShape, fingerprint: string | null) => {
    setWaits((was) => {
      const previous = was[g];
      const attempted = new Set(previous?.attempted ?? []);
      if (fingerprint !== null && fingerprint !== '') attempted.add(fingerprint);
      return { ...was, [g]: { proposal, attempted } };
    });
  }, []);

  /* What the plan card's foot says and whether its button may be pressed: a Set of tried fingerprints plus the shared
     in-flight flag, never "any non-empty note disables". */
  const adoptState = useMemo<AdoptState>(() => {
    const d = read.data;
    if (d === null || goal === null) return { status: 'idle', note: '' };
    const wait = waits[goal];
    if (wait !== undefined && sameProposal(d.plan, wait.proposal)) {
      return adoptStateOf({ goalId: goal, proposal: wait.proposal, delta: d.plan?.delta ?? [], tasks: d.tasks, attempted: wait.attempted, inFlight: adoptBusy });
    }
    /* 没有等待、但普通“采用”在途时也禁用按钮，避免重复发 `plans/apply`。 */
    return adoptBusy ? { status: 'readopting', note: '采用中：正在提交采用。' } : { status: 'idle', note: '' };
  }, [read.data, goal, waits, adoptBusy]);

  /* The adopted card (Plan:4506): after 采用 the candidate closes, so the adopted proposal is drawn read-only. */
  const data = useMemo<PlanData | null>(() => {
    const d = read.data;
    if (d === null || goal === null) return d;
    const newest = d.versions[0]?.revision ?? null;
    const store = adopted.current;
    let plan = d.plan;
    const pending = store.pending.get(goal);
    if (pending !== undefined) {
      if (newest !== null && plan !== null && plan.proposal === null) {
        plan = adoptedPlanDoc(plan, pending);
        store.cards.set(goal, { revision: newest, doc: plan });
        store.pending.delete(goal);
      } else if (plan?.proposal?.ref.proposalId !== pending.ref.proposalId) store.pending.delete(goal);
    } else {
      const card = store.cards.get(goal);
      if (card !== undefined && newest === card.revision && plan !== null && plan.proposal === null) plan = card.doc;
      else if (card !== undefined) store.cards.delete(goal);
    }
    return { ...d, plan, adoptNote: adoptState.note };
  }, [read.data, goal, waits, adoptState]);

  /* A successful reread is the new state: an action's words go (a busy adoption's stay), local bubbles the read now
     carries are not drawn twice (Plan:1543-1548). */
  useEffect(() => {
    if (data === null) return;
    const roots = new Set(data.conversation.map((row) => row.root));
    set((was) => {
      const pending = was.pending.filter((p) => !roots.has(p.root));
      const keepErr = was.errKeep || errHold.current > 0;
      if (errHold.current > 0) errHold.current -= 1;
      return { pending: pending.length === was.pending.length ? was.pending : pending, err: keepErr ? was.err : '' };
    });
  }, [data, set]);

  /* The automatic re-adoption (boot `reapplyAdoption`): once the task list is loaded and no affected Task runs, adopt
     again with a new request; each fingerprint in the Set is auto-tried at most once. `A → B → A` stays blocked because
     A's fingerprint is still in the Set. */
  useEffect(() => {
    if (data === null || goal === null || scope === null) return;
    const wait = waits[goal];
    if (wait === undefined) return;
    const drop = () => setWaits((was) => { const next = { ...was }; delete next[goal]; return next; });
    if (!sameProposal(data.plan, wait.proposal)) { drop(); return; }
    if (data.selectedGoalRevision === null) return;
    const decision = evaluateAutoReadopt({
      goalId: goal, proposal: wait.proposal, affected: data.plan?.delta ?? [], tasks: data.tasks,
      attempted: wait.attempted, inFlight: adoptLock.busy,
    });
    if (decision.kind !== 'readopt') return;
    if (!adoptLock.tryBegin()) return;
    setAdoptBusy(true);
    void writes.adopt.run({ scope, goalId: goal, goalRevision: data.selectedGoalRevision, proposal: wait.proposal }).then((result) => {
      adoptLock.end();
      setAdoptBusy(false);
      if (result.ok && result.value === 'stopping') {
        /* 同一任务状态指纹只自动试一次：记进集合，下一次判定直接 skip 并展示手动提示。 */
        markStopping(goal, wait.proposal, decision.fingerprint);
        return;
      }
      drop();
      if (result.ok) adopted.current.pending.set(goal, wait.proposal);
      else set({ err: result.error.message, errKeep: result.error instanceof PlanWriteError && result.error.keep });
    });
  }, [data, goal, scope, waits, writes.adopt, set, adoptLock, markStopping]);

  const lines = nav?.lines ?? [];
  const openLine: NavLine | null = lineProject !== null && lineSession !== null
    ? lines.find((line) => line.key.projectId === lineProject && line.key.sessionId === lineSession && !line.synth) ?? null : null;
  const setLine = useCallback((line: NavLine | null) => setSearch((was) => {
    const next = new URLSearchParams(was);
    if (line === null) { next.delete('lineProject'); next.delete('lineSession'); }
    else { next.set('lineProject', line.key.projectId); next.set('lineSession', line.key.sessionId); }
    return next;
  }, { replace: true }), [setSearch]);
  const decideRows = useMemo<DecideRow[]>(() => data?.decisions?.sections.flatMap((section) => section.rows)
    .filter((row) => row.level === 'decide' && row.goalId === goal) ?? [], [data, goal]);
  /* 合并共享队列读到的 `pendingApplication` 段：答完的卡从等待段移到这里，key 不变，选中的卡不会跳到下一张。 */
  const pendingRows = useMemo<DecideRow[]>(() => {
    const source = doneQueue.source;
    const pending = doneQueue.pendingApplication;
    if (source === null || read.nav === null || scope === null || goal === null || pending.length === 0) return [];
    const pendingKeys = new Set(pending.map((card) => card.cardKey));
    const decided = adaptDecide({ ...source, nav: read.nav, scope, selectedGoalId: goal },
      { tab: 'done', goalFilter: goal, selectedCardKey: null, factsOpen: false, step: null, form: {}, lineKey: null });
    return decided.history.filter((row) => pendingKeys.has(row.key) && row.goalId === goal);
  }, [doneQueue.source, doneQueue.pendingApplication, read.nav, scope, goal]);
  const queueRows = useMemo(() => mergeQueueRows(decideRows, pendingRows), [decideRows, pendingRows]);
  const openFirst = () => {
    const first = queueRows.find((row) => row.level === 'decide') ?? queueRows[0];
    if (first !== undefined) set({ selectedCardKey: first.key, picked: null, facts: false });
  };

  return (
    <AppShell page="plan" panelLabel="辅助区" panes={{ recent: aux.panes.recent }}
        rail={<RailContainer page="plan" goalId={goalParam ?? goal} currentLineId={openLine?.id ?? null}
          pickLine={(line) => { if (line.synth) setLine(null); else { set({ selectedCardKey: null }); setLine(line); } }}
          openInbox={data?.inbox.local ? { decide: openFirst } : undefined}
          decideCount={data === null ? undefined : { n: data.inbox.decideN, text: data.inbox.decideText }}
          ownGoal={{ onBack: openLine !== null ? () => setLine(null) : null }} />}
        centre={<PlanCentre ui={ui} set={set} read={read} data={data} nav={nav} scope={scope} goal={goal} aux={aux} openLine={openLine}
          closeLine={() => setLine(null)} queueRows={queueRows} openFirst={openFirst} writes={writes} answer={answer} askCard={askCard}
          adoptStatus={adoptState.status} beginAdopt={beginAdopt} endAdopt={endAdopt}
          onAdopted={(wait) => {
            adopted.current.pending.set(goal ?? '', wait);
            if (goal !== null) setWaits((was) => { const next = { ...was }; delete next[goal]; return next; });
          }}
          onStopping={(wait) => {
            /* 首次手动采用返回 stopping 时只登记等待对象，不提前消耗自动重试配额。 */
            if (goal !== null) markStopping(goal, wait, null);
          }}
          holdErr={() => { errHold.current = 1; }} reread={() => { if (scope !== null) hub.refetchProject(scope.projectId); }} />}
        panel={<PlanPanel ui={ui} set={set} nav={nav} scope={scope} aux={aux} data={data} readText={read.state === 'error' ? pageTextOf(read.error) : ''} />} />
  );
}

type CentreProps = {
  ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void;
  read: ReturnType<typeof usePlanRead>; data: PlanData | null; nav: NavData | null; scope: CoreScope | null; goal: string | null;
  aux: AuxState; openLine: NavLine | null; closeLine(): void; queueRows: DecideRow[]; openFirst(): void;
  writes: ReturnType<typeof usePlanWrites>; answer: ReturnType<typeof useAnswerCard>; askCard: ReturnType<typeof useAskCard>;
  adoptStatus: AdoptState['status']; beginAdopt(): boolean; endAdopt(): void;
  onAdopted(wait: PlanProposalShape): void; onStopping(wait: PlanProposalShape): void; holdErr(): void; reread(): void;
};

function PlanCentre(p: CentreProps) {
  const { ui, set, data, nav, scope, goal, aux, writes } = p;
  const panel = usePanel();
  const openPath = (path: string) => { aux.openFile(path); panel.show(); };
  if (p.openLine !== null && nav !== null && scope !== null) {
    return (
      <>
        <ConnectionNote />
        <LineViewContainer scope={scope} nav={nav} lineKey={p.openLine.key} back={{ kind: 'button', onBack: p.closeLine }}
          backLabel="回到计划" backTip="回到计划" task={{ kind: 'plain', tip: '' }} density={ui.dens}
          onTogglePanel={panel.toggle} onOpenPath={openPath} />
      </>
    );
  }
  const shown = nav?.goals.find((entry) => entry.goalId === goal) ?? null;
  const decideRows = p.queueRows.filter((row) => row.level === 'decide');
  const cfRow = decideRows.find((row) => row.card !== null && row.card.source.kind === 'goal_conflict') ?? null;
  const cfRuntime = cfRow === null ? EMPTY_CARD_RUNTIME : cardRuntimeOf(ui.cards, cfRow.key);
  const cfApplication = cfRuntime.application
    ?? (cfRow?.card?.state === 'answered_pending_application' ? '已答复，等待系统落实。' : null);
  const gc = data?.goalCard ?? { draft: null, confirmed: [] };
  const doc = data?.plan ?? null;
  const phase = cfRow !== null ? 'conflict' : gc.draft !== null ? 'goal' : doc !== null && doc.ideas.length > 0 ? 'plan' : '';
  const toTask = (id: string) => { set((was) => ({ map: { ...was.map, sel: id, hl: null, hover: null, relHover: null } })); aux.pick('task'); panel.show(); };
  const hoverTask = (id: string | null) => set((was) => ({ map: { ...was.map, hl: id, hover: id } }));
  const locateConflict = (row: DecideRow) => {
    const files = (row.card?.objects ?? []).filter((o) => (o as { kind?: string }).kind === 'file').map((o) => String((o as { path?: string }).path));
    set((was) => ({ map: { ...was.map, conf: files, asel: null, hover: null, ascope: 'all' } }));
    aux.pick('arch');
    panel.show();
  };
  const askAbout = (row: DecideRow, ref: string) => set({ ask: { key: row.key, ref, sq: 'sq z8 s-decide' }, selectedCardKey: null, picked: null, facts: false,
    pane: 'chat', iterKey: null });
  const goals = nav?.goals.map((entry) => ({ goalId: entry.goalId, order: entry.order })) ?? [];
  /* 失败 / 在途 / 待落实都绑到 `cardKey` 上，画在卡内，并允许用 `replay` 重试落实。 */
  const patchCard = (key: string, patch: Partial<CardRuntime>) =>
    set((was) => ({ cards: patchCardRuntime(was.cards, key, patch) }));
  const applyOutcome = (key: string, outcome: AnswerOutcome) => {
    if (outcome.kind === 'failed') {
      patchCard(key, { busy: false, error: outcome.message });
      return;
    }
    if (outcome.kind === 'pending') {
      patchCard(key, { busy: false, error: null, application: outcome.message, replay: outcome.replay });
      return;
    }
    patchCard(key, { busy: false, error: null, application: null, replay: null });
    if (outcome.close) {
      set((was) => (was.selectedCardKey === key ? { selectedCardKey: null, picked: null, facts: false } : {}));
    }
  };
  const answerRow = async (row: DecideRow, optionId: string, closeCard: boolean) => {
    if (scope === null || row.card === null) return;
    patchCard(row.key, { busy: true, error: null });
    const result = await p.answer.run({ scope, card: row.card, optionId, goals });
    applyOutcome(row.key, answerOutcomeOf(result, { closeCard }));
  };
  const replayRow = async (row: DecideRow, replay: AnswerReplay) => {
    if (scope === null || row.card === null) return;
    patchCard(row.key, { busy: true, error: null });
    const result = await p.answer.run(replay);
    applyOutcome(row.key, answerOutcomeOf(result, { closeCard: true }));
  };
  const askCheck = (draft: string) => {
    set((was) => ({ selectedCardKey: null, picked: null, facts: false, pane: 'chat', iterKey: null, ask: null, draft: was.draft.trim() === '' ? draft : was.draft }));
    setTimeout(() => document.getElementById('plan-input')?.focus(), 0);
  };
  const send = async () => {
    const text = ui.draft.trim();
    if (text === '' || ui.sending || scope === null || data === null) return;
    const goalDraft = ui.iterKey === 'G' ? gc.draft : null;
    const change = ui.iterKey !== null && ui.iterKey !== 'G' && doc?.proposal ? doc : null;
    const withFiles = goalDraft !== null || (change === null && ui.ask === null);
    const sent = { draft: ui.draft, iterKey: ui.iterKey, ask: ui.ask, quotes: ui.quotes };
    set({ sending: true, err: '', errKeep: false });
    let result;
    if (withFiles) {
      result = await writes.askSecretary.run({ scope, goalId: goal, text, continues: goalDraft?.requestRoot ?? null,
        references: sent.quotes.map((q) => ({ path: q.path, startLine: q.a, endLine: q.b, snapshot: q.snapText ?? null })) });
    } else if (change !== null && change.proposal !== null) {
      result = await writes.askPlanChange.run({ scope, text, round: change.askRound, requestRoot: change.requestRoot,
        proposalRef: change.proposal.ref, revision: change.proposal.revision });
    } else {
      const row = p.queueRows.find((entry) => entry.key === sent.ask?.key)
        ?? data.decisions?.sections.flatMap((section) => section.rows).find((entry) => entry.key === sent.ask?.key);
      result = row?.card ? await p.askCard.run({ scope, card: row.card, text, goalId: goal }) : { ok: false as const, error: new Error('写入失败。') };
      if (result.ok) p.reread();
    }
    if (!result.ok) { set({ sending: false, err: result.error.message }); return; }
    const bubble = result.value;
    set((was) => ({
      sending: false,
      pending: bubble === null ? was.pending : [...was.pending, bubble],
      held: withFiles ? [] : sent.quotes.map((q) => q.id),
      quotes: withFiles ? was.quotes.filter((q) => !sent.quotes.includes(q)) : was.quotes,
      ...(was.draft === sent.draft && was.iterKey === sent.iterKey && was.ask === sent.ask ? { draft: '', iterKey: null, ask: null } : {}),
    }));
  };
  const adopt = async () => {
    if (doc === null || doc.proposal === null || scope === null || goal === null || data?.selectedGoalRevision == null) return;
    /* 手动重试与自动重试共用同一把在途锁：自动在途时手动不发，反之亦然。 */
    if (!p.beginAdopt()) return;
    const proposal = doc.proposal;
    set({ err: '', errKeep: false });
    try {
      const result = await writes.adopt.run({ scope, goalId: goal, goalRevision: data.selectedGoalRevision, proposal });
      if (result.ok) { if (result.value === 'stopping') p.onStopping(proposal); else p.onAdopted(proposal); return; }
      const keep = result.error instanceof PlanWriteError && result.error.keep;
      if (!keep) p.holdErr();
      set({ err: result.error.message, errKeep: keep });
    } finally {
      p.endAdopt();
    }
  };
  const fail = (result: { ok: boolean; error?: Error }) => { if (!result.ok && result.error) set({ err: result.error.message }); };
  const rows: ThreadRow[] = [];
  for (const [index, row] of (data?.conversation ?? []).entries()) {
    const key = row.root + ':' + (row.round?.queryJobId ?? '') + ':' + String(index);
    if (row.isUser) rows.push({ kind: 'user', key, text: row.text });
    else if (row.isAgent) rows.push({ kind: 'agent', key, text: row.text });
    else if (row.isSys) rows.push({ kind: 'sys', key, text: row.text });
    else if (row.isRun && row.round !== null) {
      const run = p.read.runs.get(row.round.queryJobId);
      if (run !== undefined) rows.push({ kind: 'run', key: 'run:' + row.root + ':' + row.round.queryJobId, run });
    }
  }
  const roots = new Set((data?.conversation ?? []).map((row) => row.root));
  for (const [index, bubble] of ui.pending.entries()) {
    if (roots.has(bubble.root)) continue;
    rows.push({ kind: 'user', key: 'pending:' + String(index), text: bubble.input });
    if (bubble.answer !== null) rows.push({ kind: 'agent', key: 'pending-a:' + String(index), text: bubble.answer });
  }
  const row = ui.confirmOpen ? null : rowOfKey(p.queueRows, ui.selectedCardKey);
  const view = row?.view ?? null;
  const runtime = row === null ? EMPTY_CARD_RUNTIME : cardRuntimeOf(ui.cards, row.key);
  /* 已答、待落实的卡：保留在槽里；刷新后没有 replay 时也给一句明确提示，绝不静默隐藏。 */
  const application = runtime.application
    ?? (row?.card?.state === 'answered_pending_application' ? '已答复，等待系统落实。' : null);
  const position = row === null ? 0 : p.queueRows.findIndex((entry) => entry.key === row.key);
  const next = row === null || p.queueRows.length <= 1 ? null : p.queueRows[(position + 1) % p.queueRows.length] ?? null;
  const armed = ui.iterKey !== null && (ui.iterKey === 'G' ? gc.draft !== null : doc !== null && doc.ideas.some((_, i) => String.fromCharCode(65 + i) === ui.iterKey));
  const armText = armed ? (ui.iterKey === 'G' ? '改目标卡：发出后交给秘书处理' : '改方案 ' + String(ui.iterKey) + '：发出后交给秘书处理') : '';
  const heldNote = ui.quotes.some((q) => ui.held.includes(q.id)) ? '引用没有随这次发出（这一种发送不带引用），还在草稿里。' : '已引用到草稿，还没有发送';
  const note = ui.err !== '' ? ui.err : ui.quotes.length > 0 ? heldNote : '';
  const readError = p.read.state === 'error' ? { text: pageTextOf(p.read.error), onRetry: p.read.retry } : null;
  const iterate = (key: string) => set({ iterKey: key, draft: '', ask: null, menu: false, pane: 'chat', selectedCardKey: null });
  const toPane = (pane: ConvView) => set({ pane });
  const toDensity = (dens: Density) => set({ dens, runs: {}, accOpen: false, sec: {} });

  return (
    <>
      <ConnectionNote />
      <CenterHead title={shown ? goalNameOf(shown.objective) : ''} titleNode={shown ? <InlineText text={shown.title} /> : undefined} subs={[{ text: '秘书（主对话）' }, { text: shown ? AUTONOMY_TEXT[shown.autonomy] : '', title: '' }]}
        secondary={<>
          <span className="sp"></span>
          <ConvTabs label="对话视图" value={ui.pane} onChange={toPane} />
          {ui.pane === 'chat' ? <DensityMenu value={ui.dens} onChange={toDensity} /> : null}
        </>}
        more={[convMoreGroup('对话视图', ui.pane, toPane), ...(ui.pane === 'chat' ? [densityMoreGroup(ui.dens, toDensity)] : [])]}>
        <PanelToggle />
      </CenterHead>
      {ui.pane === 'trace' ? <TraceLedger rows={data?.track ?? []} /> : (
        <PlanThread rows={rows} pageScope={scope} goalId={goal} density={ui.dens} runs={ui.runs} readError={readError}
          onRun={(key, open) => set((was) => ({ runs: { ...was.runs, [key]: open } }))} onOpenPath={openPath} stopFailures={ui.stopFail}
          onStopQuery={(stop, failKey) => {
            const ref: QueryRunRef = stop.queryRunRef;
            set((was) => { const next = { ...was.stopFail }; delete next[failKey]; return { stopFail: next }; });
            void writes.stopQuery.run({ scope: { projectId: ref.projectId, workspaceId: ref.workspaceId }, ref }).then((result) => {
              if (!result.ok) set((was) => ({ stopFail: { ...was.stopFail, [failKey]: result.error.message } }));
            });
          }}>
          {p.read.state === 'loading' ? <PageLoading /> : null}
          {cfRow !== null ? (
            <ConflictCard row={cfRow} picked={ui.cfPick} onPick={(id) => set({ cfPick: id })} onAsk={() => askAbout(cfRow, cfRow.label)}
              onLocate={() => locateConflict(cfRow)}
              onGo={() => { if (ui.cfPick !== null && cfApplication === null && !cfRuntime.busy) void answerRow(cfRow, ui.cfPick, false); }}
              error={cfRuntime.error} application={cfApplication} busy={cfRuntime.busy} />
          ) : null}
          {gc.confirmed.map((line, index) => <PlanLine key={'gc' + String(index)} text={line.text} />)}
          {gc.draft !== null ? (
            <GoalDraftCard draft={gc.draft} accOpen={ui.accOpen} onAcc={() => set((was) => ({ accOpen: !was.accOpen }))} menuOpen={ui.menu}
              onMenu={(menu) => set({ menu })} onIterate={() => iterate('G')}
              onConfirm={() => { const d = gc.draft; if (d && scope) void writes.confirmDraft.run({ scope, round: d.round, index: d.index }).then(fail); }} />
          ) : null}
          {doc !== null && doc.ideas.length > 0 ? (
            <PlanCard doc={doc} pick={ui.pick} sections={ui.sec} mapTaskIds={data?.mapTaskIds ?? []} adoptNote={data?.adoptNote ?? ''}
              adoptStatus={p.adoptStatus}
              onSection={(key) => set((was) => ({ sec: { ...was.sec, ['p:' + key]: was.sec['p:' + key] !== true } }))}
              onPick={(index, key) => { set({ pick: key }); if (scope) void writes.selectIdea.run({ scope, round: doc.round, index }).then(fail); }}
              onIterate={iterate} onAdopt={() => { void adopt(); }} onTask={toTask} onHover={hoverTask} />
          ) : null}
          {(data?.versions ?? []).map((version) => <PlanLine key={'v' + String(version.revision)} text={'第 ' + String(version.revision) + ' 版 · ' + version.reasonLabel} />)}
          {(data?.planNotices ?? []).map((text, index) => <PlanSysRow key={'n' + String(index)} text={text} />)}
          {(data?.gaps ?? []).map((gap) => <PlanSysRow key={'g' + gap.taskId} text={gap.text} onAskCheck={() => askCheck(gap.draft)} />)}
        </PlanThread>
      )}
      <Dock limit={row !== null && view !== null}>
        <GoalBarContainer page="plan" goalId={goal} onReport={() => {}} onCardChange={(open) => set({ confirmOpen: open })}
          decide={data?.inbox.local ? { count: data.inbox.decideText, target: { onOpen: p.openFirst } } : null} />
        {row !== null && view !== null ? (
          <DecisionDock row={row} view={view} count={p.queueRows.length} pos={position} ui={ui} set={set}
            busy={runtime.busy || p.answer.busy} application={application} replay={runtime.replay} failed={runtime.error}
            onAsk={() => askAbout(row, row.label)} onAnswer={(id) => { void answerRow(row, id, true); }}
            onReplay={runtime.replay === null ? null : () => { const payload = runtime.replay; if (payload !== null) void replayRow(row, payload); }}
            onNext={() => { if (next !== null) set({ selectedCardKey: next.key, picked: null, facts: false }); }}
            onClose={() => set({ selectedCardKey: null, picked: null, facts: false })}
            onAskCheck={askCheck} onTask={toTask} onConflict={() => locateConflict(row)} mapTaskIds={data?.mapTaskIds ?? []} />
        ) : null}
        {row === null && !ui.confirmOpen ? (
          <Composer id="plan-input" label={armed ? armText : '发给秘书'} placeholder={placeholderOf(armed ? ui.iterKey : null, phase)}
            draft={ui.draft} onDraft={(value) => set(value === '' ? { draft: '', iterKey: null } : { draft: value })}
            to={armed ? { text: armText, clearLabel: '不改了，作为普通消息发', onClear: () => set({ iterKey: null }) } : null}
            reference={ui.ask !== null ? { square: ui.ask.sq, text: '引用：' + ui.ask.ref, clearLabel: '移除引用', onClear: () => set({ ask: null }) } : null}
            quotes={ui.quotes.map((q) => ({ key: q.id, path: q.path, lines: quoteLines(q), snap: q.snap, snip: q.snip === '' ? null : q.snip,
              onRemove: () => set((was) => ({ quotes: was.quotes.filter((x) => x.id !== q.id) })) }))}
            notes={note === '' ? [] : [note]} send={{ off: ui.sending || ui.draft.trim() === '', onSend: () => { void send(); } }} />
        ) : null}
      </Dock>
    </>
  );
}

type DockProps = {
  row: DecideRow; view: NonNullable<DecideRow['view']>; count: number; pos: number; ui: Ui;
  set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void;
  busy: boolean; mapTaskIds: readonly string[]; application: string | null; replay: AnswerReplay | null; failed: string | null;
  onAsk(): void; onAnswer(optionId: string): void; onReplay: (() => void) | null; onNext(): void; onClose(): void;
  onAskCheck(draft: string): void; onTask(id: string): void; onConflict(): void;
};

/** §2.10: the Goal's first queue card above the composer; only 确定 (answer) and 让秘书补检查 (speak) are wired (ruling 9). */
function DecisionDock({ row, view, count, pos, ui, set, busy, mapTaskIds, application, replay, failed, onAsk, onAnswer, onReplay, onNext, onClose, onAskCheck, onTask, onConflict }: DockProps) {
  const speak = view.primary !== null && view.primary.key === 'speak';
  const step = view.primary !== null && view.primary.key !== 'answer' && !speak;
  const choice = view.options.length > 0;
  const taskId = view.taskRef?.taskId ?? null;
  const onMap = taskId !== null && mapTaskIds.includes(taskId);
  const conflict = view.source.kind === 'goal_conflict';
  const pending = application !== null;
  const locateTip = onMap ? '在任务图里看' : conflict ? view.acts.find((act) => act.key === 'locate')?.tip ?? '' : '这一条在图上没有对应的任务';
  const primary = speak ? { label: '让秘书补检查', tip: ASK_CHECK_TIP, onClick: () => onAskCheck(view.primary?.draft ?? '') }
    : step || (view.primary === null && !choice) ? null
      : pending
        ? onReplay !== null
          ? { label: '重试落实', tip: '把这次答案再提交一次，等待系统落实', off: busy, onClick: onReplay }
          : { label: '等待落实', tip: '答案已经提交，等系统落实；重读后会更新状态', off: true, onClick: () => undefined }
        : { label: view.primary !== null ? view.primary.label : '确定', off: busy || (choice && ui.picked === null),
          onClick: () => { if (!busy && ui.picked !== null) onAnswer(ui.picked); } };
  return (
    <DecisionCard placement="dock"
      head={{ square: 'decide', level: '要决定', path: view.path, pos: count > 1 ? String(pos + 1) + ' / ' + String(count) : '',
        locate: { tip: locateTip, off: !onMap && !conflict, onLocate: () => { if (onMap && taskId !== null) onTask(taskId); else if (conflict) onConflict(); } },
        hasNext: count > 1, onNext,
        onClose, busy }}
      title={row.label} line={view.line}
      application={application}
      failed={failed}
      options={choice ? { items: view.options.map((o) => ({ id: o.id, title: o.label, how: '' })), picked: ui.picked, onPick: (id) => set({ picked: id }), conflict } : null}
      facts={{ rows: view.facts, open: ui.facts && view.facts.length > 0, onToggle: () => set((was) => ({ facts: !was.facts })) }}
      foot={{
        ask: { onAsk },
        primary,
      }} />
  );
}

type PanelProps = { ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void; nav: NavData | null; scope: CoreScope | null;
  aux: AuxState; data: PlanData | null; readText: string };

/** The right panel: the strip, 任务图 / 架构图 and their detail or a node page, 文件 / 命令 / Diff (AuxPanel). */
function PlanPanel({ ui, set, nav, scope, aux, data, readText }: PanelProps) {
  const panel = usePanel();
  const quotes: AuxQuotes = {
    total: ui.quotes.length,
    ofFile: (path) => ui.quotes.filter((q) => q.path === path).length,
    add: (q) => set((was) => ({ quotes: [...was.quotes, { ...q, id: globalThis.crypto.randomUUID() }] })),
  };
  const m = ui.map;
  const patch = (next: Partial<MapPick>) => set((was) => ({ map: { ...was.map, ...next } }));
  const taskTree = useTaskTree(nav ?? EMPTY_NAV);
  /* read the architecture only while a pane on screen shows it */
  const archShown = usePaneArea().slots.map(aux.panes.currentIn).some((key) => key === 'arch' || key?.startsWith('n:arch:') === true);
  const archTree = useArchTree(scope ?? { projectId: '', workspaceId: '' }, nav ?? EMPTY_NAV, panel.shown && scope !== null && archShown);
  if (!panel.shown) return null;
  const goalLook = { st: nav?.selectedDisplay?.st ?? 'pending', word: nav?.selectedDisplay?.word ?? '状态未读' };
  const open = {
    file: (path: string) => { aux.openFile(path); },
    tab: (kind: 'task' | 'arch', id: string, name: string) => aux.openNodePage({ key: 'n:' + kind + ':' + id, name }),
  };
  const newest = data?.versions[0]?.revision ?? null;
  const meta = newest === null ? '' : '已采用的计划 · 第 ' + String(newest) + ' 版';
  let content: ((key: AuxTabKey) => AuxTabContent) | undefined;
  if (nav !== null && scope !== null) {
    const pane = { m, patch, scope, nav, goal: goalLook, open, readText };
    /* each pane's map with its detail, or a node page (layout 121-176: both maps can be open side by side) */
    content = (key) => {
      if (key === 'task' || key === 'arch') {
        const isArch = key === 'arch';
        const map = (
          <>
            <PlanMapTools arch={isArch} m={m} patch={patch} meta={meta} goalId={nav.selectedGoalId} />
            {isArch ? <ArchMapPane {...pane} taskTree={taskTree} /> : <TaskMapPane {...pane} />}
          </>
        );
        if (isArch) return { map, detail: m.asel !== null && archTree !== null ? <ArchDetail id={m.asel} tree={archTree} taskTree={taskTree} patch={patch} open={open} page={false} /> : null };
        return { map, detail: m.sel !== null && taskTree?.byId.has(m.sel) ? <TaskDetail {...pane} id={m.sel} page={false} /> : null };
      }
      const [, kind, ...rest] = key.split(':');
      const id = rest.join(':');
      return {
        detail: kind === 'task' ? <TaskDetail {...pane} id={id} page />
          : archTree !== null ? <ArchDetail id={id} tree={archTree} taskTree={taskTree} patch={patch} open={open} page /> : null,
      };
    };
  }
  return <AuxPanelContainer aux={aux} scope={scope} panel={panel} quotes={quotes} content={content} />;
}

const EMPTY_NAV = { goals: [], selectedGoalId: null, tasks: null } as unknown as NavData;
