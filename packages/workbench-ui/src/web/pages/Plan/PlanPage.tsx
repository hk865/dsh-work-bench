/**
 * The Plan page, `/workbench/plan?goal=` (Plan spec; rulings 1–23): one Goal from the person's request to the adopted
 * plan. The centre is the secretary's conversation with the conflict card, the goal card, the plan card, the version
 * lines, the notices and the gap rows, or a work line opened from the rail (in the address, ruling 4); the dock is the
 * Goal bar, the Goal's first card and the composer; the right panel draws the adopted plan and the architecture.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { CoreScope } from '../../../contracts/host-http.js';
import type { QueryRunRef } from '../../../contracts/query-job.js';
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
import { DecisionCard, useAnswerCard, useAskCard } from '../../components/DecisionCard/index.js';
import { DensityMenu, densityMoreGroup } from '../../components/DensityMenu/index.js';
import { Dock } from '../../components/Dock/index.js';
import { GoalBarContainer } from '../../components/GoalBar/index.js';
import { LineViewContainer } from '../../components/LineView/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { RailContainer } from '../../components/Rail/index.js';
import type { Density } from '../../components/RunBlock/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading } from '../../components/status/PageStates.js';
import type { DecideRow } from '../../view-model/decide.js';
import { AUTONOMY_TEXT } from '../../view-model/goals.js';
import type { NavData, NavLine } from '../../view-model/nav.js';
import { adoptedPlanDoc, type PlanData, type PlanDoc, type PlanProposalShape } from '../../view-model/plan.js';
import { PlanWriteError, usePlanWrites, type SentBubble } from './actions.js';
import { ConflictCard, GoalDraftCard, PlanCard } from './PlanCards.js';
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
  dc: boolean; dcAt: number; picked: string | null; facts: boolean; confirmOpen: boolean;
  stopFail: Record<string, string>; map: MapPick;
};
const START: Ui = {
  pane: 'chat', dens: '标准', runs: {}, accOpen: false, sec: {}, menu: false, pick: null, cfPick: null,
  draft: '', iterKey: null, ask: null, quotes: [], held: [], sending: false, err: '', errKeep: false, pending: [],
  dc: false, dcAt: 0, picked: null, facts: false, confirmOpen: false, stopFail: {}, map: MAP_START,
};

const quoteLines = (q: FileQuote) => (q.a === null ? '整个文件' : q.a === q.b ? '第 ' + String(q.a) + ' 行' : '第 ' + String(q.a) + '–' + String(q.b) + ' 行');

/** Plan:4886 `planPh`. */
function placeholderOf(iterKey: string | null, phase: string): string {
  if (iterKey !== null) return iterKey === 'G' ? '说要怎么改目标卡，比如加一条验收或约束' : '说要怎么改方案 ' + iterKey + '，比如去掉一个任务、加一个检查';
  return phase === 'conflict' ? '问秘书，或先在上面选怎么处理冲突'
    : phase === 'goal' ? '问秘书。要改目标卡，点它下面的“在对话里修改”'
      : phase === 'plan' ? '问秘书。要改方案，选中它点“在对话里修改”' : '问秘书，或说出你要做的事';
}

/** boot `adoptNoteOf` (P2): the plan card's one “采用中…” sentence while the re-adoption waits. */
function adoptNoteOf(data: PlanData): string {
  const running = (data.plan?.delta ?? []).filter((row) =>
    data.tasks?.tasks.find((task) => task.definition.taskId === row.ref)?.effectivePhase === 'running');
  if (running.length === 0) return '采用中：受影响的执行已经停下，正在再采用一次。';
  return '采用中：等' + running.map((row) => '「' + row.text + '」').join('') + '停下，停下后自动再采用一次。';
}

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

  /* Ruling 4: what the page shows is in the address; a Goal the read chose goes there too (replace). */
  useEffect(() => {
    if (goalParam === null && goal !== null) setSearch((was) => { const next = new URLSearchParams(was); next.set('goal', goal); return next; }, { replace: true });
  }, [goalParam, goal, setSearch]);

  /* P2 (DPS-1): a stopping adoption waits per Goal in this page's state; leaving the page drops it (spec Q7). */
  const [waits, setWaits] = useState<Record<string, PlanProposalShape>>({});
  const adopted = useRef({ pending: new Map<string, PlanProposalShape>(), cards: new Map<string, { revision: number; doc: PlanDoc }>() });
  const readopting = useRef(false);
  const errHold = useRef(0);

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
    const wait = waits[goal];
    return { ...d, plan, adoptNote: wait !== undefined && sameProposal(plan, wait) ? adoptNoteOf(d) : '' };
  }, [read.data, goal, waits]);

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

  /* The automatic re-adoption (boot `reapplyAdoption`): once no affected Task runs, adopt again with a new request. */
  useEffect(() => {
    if (data === null || goal === null || scope === null) return;
    const wait = waits[goal];
    if (wait === undefined || readopting.current) return;
    const drop = () => setWaits((was) => { const next = { ...was }; delete next[goal]; return next; });
    if (!sameProposal(data.plan, wait)) { drop(); return; }
    if (data.adoptNote !== '采用中：受影响的执行已经停下，正在再采用一次。' || data.selectedGoalRevision === null) return;
    readopting.current = true;
    void writes.adopt.run({ scope, goalId: goal, goalRevision: data.selectedGoalRevision, proposal: wait }).then((result) => {
      readopting.current = false;
      if (result.ok && result.value === 'stopping') return;
      drop();
      if (result.ok) adopted.current.pending.set(goal, wait);
      else set({ err: result.error.message, errKeep: result.error instanceof PlanWriteError && result.error.keep });
    });
  }, [data, goal, scope, waits, writes.adopt, set]);

  const lines = nav?.lines ?? [];
  const openLine: NavLine | null = lineProject !== null && lineSession !== null
    ? lines.find((line) => line.key.projectId === lineProject && line.key.sessionId === lineSession && !line.synth) ?? null : null;
  const setLine = useCallback((line: NavLine | null) => setSearch((was) => {
    const next = new URLSearchParams(was);
    if (line === null) { next.delete('lineProject'); next.delete('lineSession'); }
    else { next.set('lineProject', line.key.projectId); next.set('lineSession', line.key.sessionId); }
    return next;
  }, { replace: true }), [setSearch]);
  const decideRows: DecideRow[] = data?.decisions?.sections.flatMap((section) => section.rows)
    .filter((row) => row.level === 'decide' && row.goalId === goal) ?? [];
  const openFirst = () => { if (decideRows.length > 0) set({ dc: true, dcAt: 0, picked: null, facts: false }); };

  return (
    <AppShell page="plan" panelLabel="辅助区" panes={{ recent: aux.panes.recent }}
        rail={<RailContainer page="plan" goalId={goalParam ?? goal} currentLineId={openLine?.id ?? null}
          pickLine={(line) => { if (line.synth) setLine(null); else { set({ dc: false }); setLine(line); } }}
          openInbox={data?.inbox.local ? { decide: openFirst } : undefined}
          decideCount={data === null ? undefined : { n: data.inbox.decideN, text: data.inbox.decideText }}
          ownGoal={{ onBack: openLine !== null ? () => setLine(null) : null }} />}
        centre={<PlanCentre ui={ui} set={set} read={read} data={data} nav={nav} scope={scope} goal={goal} aux={aux} openLine={openLine}
          closeLine={() => setLine(null)} decideRows={decideRows} openFirst={openFirst} writes={writes} answer={answer} askCard={askCard}
          onAdopted={(wait) => adopted.current.pending.set(goal ?? '', wait)}
          onStopping={(wait) => { if (goal !== null) setWaits((was) => ({ ...was, [goal]: wait })); }}
          holdErr={() => { errHold.current = 1; }} reread={() => { if (scope !== null) hub.refetchProject(scope.projectId); }} />}
        panel={<PlanPanel ui={ui} set={set} nav={nav} scope={scope} aux={aux} data={data} readText={read.state === 'error' ? pageTextOf(read.error) : ''} />} />
  );
}

type CentreProps = {
  ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void;
  read: ReturnType<typeof usePlanRead>; data: PlanData | null; nav: NavData | null; scope: CoreScope | null; goal: string | null;
  aux: AuxState; openLine: NavLine | null; closeLine(): void; decideRows: DecideRow[]; openFirst(): void;
  writes: ReturnType<typeof usePlanWrites>; answer: ReturnType<typeof useAnswerCard>; askCard: ReturnType<typeof useAskCard>;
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
          backLabel="回到主对话" backTip="回到 秘书（主对话）" task={{ kind: 'plain', tip: '' }} density={ui.dens}
          onTogglePanel={panel.toggle} onOpenPath={openPath} />
      </>
    );
  }
  const shown = nav?.goals.find((entry) => entry.goalId === goal) ?? null;
  const cfRow = p.decideRows.find((row) => row.card !== null && row.card.source.kind === 'goal_conflict') ?? null;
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
  const askAbout = (row: DecideRow, ref: string) => set({ ask: { key: row.key, ref, sq: 'sq z8 s-decide' }, dc: false, picked: null, facts: false,
    pane: 'chat', iterKey: null });
  const goals = nav?.goals.map((entry) => ({ goalId: entry.goalId, order: entry.order })) ?? [];
  const answerRow = async (row: DecideRow, optionId: string, closeCard: boolean) => {
    if (scope === null || row.card === null) return;
    const result = await p.answer.run({ scope, card: row.card, optionId, goals });
    if (closeCard) set({ dc: false, picked: null, facts: false });
    if (!result.ok) set({ err: result.error.message, errKeep: false });
  };
  const askCheck = (draft: string) => {
    set((was) => ({ dc: false, picked: null, facts: false, pane: 'chat', iterKey: null, ask: null, draft: was.draft.trim() === '' ? draft : was.draft }));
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
      const row = p.decideRows.find((entry) => entry.key === sent.ask?.key)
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
    const proposal = doc.proposal;
    set({ err: '', errKeep: false });
    const result = await writes.adopt.run({ scope, goalId: goal, goalRevision: data.selectedGoalRevision, proposal });
    if (result.ok) { if (result.value === 'stopping') p.onStopping(proposal); else p.onAdopted(proposal); return; }
    const keep = result.error instanceof PlanWriteError && result.error.keep;
    if (!keep) p.holdErr();
    set({ err: result.error.message, errKeep: keep });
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
  const row = ui.dc && !ui.confirmOpen && p.decideRows.length > 0 ? p.decideRows[ui.dcAt % p.decideRows.length]! : null;
  const view = row?.view ?? null;
  const armed = ui.iterKey !== null && (ui.iterKey === 'G' ? gc.draft !== null : doc !== null && doc.ideas.some((_, i) => String.fromCharCode(65 + i) === ui.iterKey));
  const armText = armed ? (ui.iterKey === 'G' ? '改目标卡：发出后交给秘书处理' : '改方案 ' + String(ui.iterKey) + '：发出后交给秘书处理') : '';
  const heldNote = ui.quotes.some((q) => ui.held.includes(q.id)) ? '引用没有随这次发出（这一种发送不带引用），还在草稿里。' : '已引用到草稿，还没有发送';
  const note = ui.err !== '' ? ui.err : ui.quotes.length > 0 ? heldNote : '';
  const readError = p.read.state === 'error' ? { text: pageTextOf(p.read.error), onRetry: p.read.retry } : null;
  const iterate = (key: string) => set({ iterKey: key, draft: '', ask: null, menu: false, pane: 'chat', dc: false });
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
              onLocate={() => locateConflict(cfRow)} onGo={() => { if (ui.cfPick !== null) void answerRow(cfRow, ui.cfPick, false); }} />
          ) : null}
          {gc.confirmed.map((line, index) => <PlanLine key={'gc' + String(index)} text={line.text} />)}
          {gc.draft !== null ? (
            <GoalDraftCard draft={gc.draft} accOpen={ui.accOpen} onAcc={() => set((was) => ({ accOpen: !was.accOpen }))} menuOpen={ui.menu}
              onMenu={(menu) => set({ menu })} onIterate={() => iterate('G')}
              onConfirm={() => { const d = gc.draft; if (d && scope) void writes.confirmDraft.run({ scope, round: d.round, index: d.index }).then(fail); }} />
          ) : null}
          {doc !== null && doc.ideas.length > 0 ? (
            <PlanCard doc={doc} pick={ui.pick} sections={ui.sec} mapTaskIds={data?.mapTaskIds ?? []} adoptNote={data?.adoptNote ?? ''}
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
          <DecisionDock row={row} view={view} count={p.decideRows.length} ui={ui} set={set} busy={p.answer.busy}
            onAsk={() => askAbout(row, row.label)} onAnswer={(id) => { void answerRow(row, id, true); }}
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
  row: DecideRow; view: NonNullable<DecideRow['view']>; count: number; ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void;
  busy: boolean; mapTaskIds: readonly string[];
  onAsk(): void; onAnswer(optionId: string): void; onAskCheck(draft: string): void; onTask(id: string): void; onConflict(): void;
};

/** §2.10: the Goal's first queue card above the composer; only 确定 (answer) and 让秘书补检查 (speak) are wired (ruling 9). */
function DecisionDock({ row, view, count, ui, set, busy, mapTaskIds, onAsk, onAnswer, onAskCheck, onTask, onConflict }: DockProps) {
  const speak = view.primary !== null && view.primary.key === 'speak';
  const step = view.primary !== null && view.primary.key !== 'answer' && !speak;
  const choice = view.options.length > 0;
  const taskId = view.taskRef?.taskId ?? null;
  const onMap = taskId !== null && mapTaskIds.includes(taskId);
  const conflict = view.source.kind === 'goal_conflict';
  const locateTip = onMap ? '在任务图里看' : conflict ? view.acts.find((act) => act.key === 'locate')?.tip ?? '' : '这一条在图上没有对应的任务';
  return (
    <DecisionCard placement="dock"
      head={{ square: 'decide', level: '要决定', path: view.path, pos: count > 1 ? String(ui.dcAt % count + 1) + ' / ' + String(count) : '',
        locate: { tip: locateTip, off: !onMap && !conflict, onLocate: () => { if (onMap && taskId !== null) onTask(taskId); else if (conflict) onConflict(); } },
        hasNext: count > 1, onNext: () => set((was) => ({ dcAt: (was.dcAt + 1) % count, picked: null, facts: false })),
        onClose: () => set({ dc: false, picked: null, facts: false }), busy }}
      title={row.label} line={view.line}
      options={choice ? { items: view.options.map((o) => ({ id: o.id, title: o.label, how: '' })), picked: ui.picked, onPick: (id) => set({ picked: id }), conflict } : null}
      facts={{ rows: view.facts, open: ui.facts && view.facts.length > 0, onToggle: () => set((was) => ({ facts: !was.facts })) }}
      foot={{
        ask: { onAsk },
        primary: speak ? { label: '让秘书补检查', tip: ASK_CHECK_TIP, onClick: () => onAskCheck(view.primary?.draft ?? '') }
          : step || (view.primary === null && !choice) ? null
            : { label: view.primary !== null ? view.primary.label : '确定', off: choice && ui.picked === null,
              onClick: () => { if (ui.picked !== null) onAnswer(ui.picked); } },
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
