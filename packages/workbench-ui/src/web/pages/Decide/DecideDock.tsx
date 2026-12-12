import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { WriteResult } from '../../api/hooks.js';
import { usePanel } from '../../components/AppShell/index.js';
import { Composer } from '../../components/Composer/index.js';
import {
  DecisionCard, useAnswerCard, useAskCard, useAttestCard, useCandidateWrite, useRecoverKnowledge, useSaveRule,
  type AnswerPending, type DecisionAct, type DecisionCardProps,
} from '../../components/DecisionCard/index.js';
import type { StateKey } from '../../components/StateSquare/index.js';
import { TextParts } from '../../components/Text/index.js';
import type { DecideAct, DecideData, DecideRow } from '../../view-model/decide.js';
import { CONTINUE_TEXT, useStepWrites } from './actions.js';
import { CardStep } from './CardStep.js';
import { stepViewOf, type StepForm, type StepKey } from './step-view.js';
import { editOf, withBusy, withEdit, withFail, withoutEdit, type MapUi, type OpenStep, type UiStore } from './useDecideUi.js';

const REPROPOSE_HOW = '写一句哪里不对。参谋会带着这句话再提一次；这张卡会关掉。新的提案按设置可能直接采用（请知悉里会说一声），也可能出一张新卡。';
const STALE_HOW = '计划已经变了，这个请求是按旧计划提的。拒绝后对方会收到回答，可以按新计划再提一次。';
const NO_TASK_TIP = '这一条在图上没有对应的任务';

/** A row's square: a not-started item is hollow (decision 27). */
export const squareOf = (state: string): StateKey => (state === 'pending' ? 'notyet' : state) as StateKey;

/** 3a-9: the open card takes the focus. */
export const focusOpenCard = () => document.querySelector<HTMLElement>('[data-page="decide"] .dock section.decision')?.focus();

export type DockProps = {
  data: DecideData;
  scope: CoreScope;
  /** Every row of the shown tab, in order (下一条 cycles through them). */
  list: readonly DecideRow[];
  cur: DecideRow | null;
  tab: 'open' | 'done';
  store: UiStore;
  ordOf(goalId: string | null): string;
  nameOf(goalId: string | null): string;
  /** `focus`: the card that opens takes the focus (下一条, 3a-9). */
  openRow(row: DecideRow, focus?: boolean): void;
  closeCard(): void;
  /** The card switched to 已处理 (an answer waiting for its application, or for the rule offer). */
  toDone(cardKey: string): void;
  showOpenTab(): void;
  /** The right panel follows a click on the card: show it and point the map. */
  showMap(tab: 'task' | 'arch', patch: Partial<MapUi>): void;
  mainHref: string;
  /** A line is open in the centre: an answer's hand-over to 已处理 does not take the page away from it. */
  lineOpen: boolean;
  /** The card is the one shown now (a write may end after the person moved on). */
  isCurrent(key: string): boolean;
  /** polish 121-178 第 4 包: the 详情 is the pane's tab (the card keeps none of its own), else the card opens it in place,
   * closed by the card's Goal's whole text; `reopen`: the tab was closed, the card's quiet 详情 opens it again (wave-2 W5). */
  detail: { inPane: boolean; goal: string; reopen: (() => void) | null };
  /** 3a-9: the next card to show takes the focus (set by Enter on a row, 下一条, a write that moves the card on). */
  focus: { current: boolean };
};

/**
 * The dock under the queue (Decide:309-519): the open row's decision card (or the notice), its step form, the
 * 问秘书 composer that takes the card's place, and the hint when nothing is open. The card's inputs, its write in
 * flight and its failure belong to the card (`cardEdits`, `cardBusy`, `cardFail`, HANDOFF 4124-4131).
 */
export function DecideDock(props: DockProps) {
  const { data, scope, list, cur, store, ordOf, nameOf } = props;
  const { ui, ref, set } = store;
  const navigate = useNavigate();
  const panel = usePanel();
  const showMap = (tab: 'task' | 'arch', patch: Partial<MapUi>) => { panel.show(); props.showMap(tab, patch); };
  const answer = useAnswerCard();
  const candidate = useCandidateWrite();
  const ask = useAskCard();
  const saveRule = useSaveRule();
  const attest = useAttestCard();
  const recover = useRecoverKnowledge();
  const step = useStepWrites();
  const asking = ui.ask !== null && list.some((row) => row.key === ui.ask) ? list.find((row) => row.key === ui.ask)! : null;
  /* 3a-9: the card shown after Enter on its row, 下一条 or a write that moved the last one on takes the focus */
  useEffect(() => {
    if (!props.focus.current) return;
    props.focus.current = false;
    focusOpenCard();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per card: the dock is keyed by it

  /** One card write: the card's own busy and failure; an answer may hand the card to 已处理. */
  const cardRun = async (key: string, work: () => Promise<WriteResult<unknown>>, consumes = false) => {
    if (ref.current.busy[key]) return;
    set((u) => ({ ...withFail(u, key, ''), ...withBusy(u, key, true) }));
    const result = await work();
    if (!result.ok) {
      set((u) => ({ ...withBusy(u, key, false), ...withFail(u, key, result.error.message), ...(u.ruleAsk === key ? { ruleAsk: null } : {}) }));
      return;
    }
    const was = ref.current;
    /* An answered card leaves the queue; a conflict it lit goes with it (the map reads 当前工作 again). */
    const lit = consumes && was.map.conf?.for === key;
    set((u) => ({ ...withBusy(u, key, false), ...(consumes ? withoutEdit(u, key) : {}), ...(lit ? { map: { ...u.map, conf: null } } : {}) }));
    if (props.isCurrent(key)) props.focus.current = true;
    const pending = (result.value ?? null) as AnswerPending;
    if (pending !== null || was.ruleAsk === key) {
      if (props.isCurrent(key) && !was.cardClosed && !props.lineOpen) {
        set({ retry: pending === null ? null : { cardKey: key, ...pending }, step: null, facts: false });
        props.toDone(key);
      }
      return;
    }
    if (was.retry?.cardKey === key) set({ retry: null });
  };

  const sendAsk = async () => {
    const text = ref.current.draft.trim();
    if (text === '' || asking === null || ref.current.askBusy || asking.card === null) return;
    set({ askBusy: true, askFail: null });
    const result = await ask.run({ scope, card: asking.card, text, goalId: data.nav.selectedGoalId });
    if (!result.ok) { set({ askBusy: false, askFail: { key: asking.key, text: result.error.message } }); return; }
    set((u) => ({
      askBusy: false, ask: null, draft: '', cardClosed: false,
      ...(asking.view?.noteBox ? withEdit(u, asking.key, { note: '' }) : {}),
      talk: { ...u.talk, [asking.key]: [...(u.talk[asking.key] ?? []), { who: 'you', text: result.value.input },
        { who: 'sec', text: result.value.answer ?? '还在等答复。' }] },
    }));
  };

  if (asking !== null) {
    return (
      <Composer id="ask-input" label="问秘书" placeholder="问秘书关于这一条。回答会出现在这一条下面" draft={ui.draft}
        onDraft={(draft) => set({ draft })}
        reference={{ square: 'sq z8 s-' + squareOf(asking.state), text: '引用：' + nameOf(asking.goalId) + ' / ' + asking.label,
          clearLabel: '不问了，回到决定卡', onClear: () => set({ ask: null, draft: '', askFail: null, askBusy: false }) }}
        notes={[ui.askFail !== null && ui.askFail.key === asking.key ? ui.askFail.text
          : '发给：秘书（主对话），也记在目标 ' + ordOf(asking.goalId) + ' 的对话里']}
        send={{ off: ui.draft.trim() === '' || ui.askBusy, onSend: () => { void sendAsk(); } }} />
    );
  }
  if (cur === null) {
    /* Decide spec Q1: the hint only while no card is open and the queue has something to pick. */
    return list.length > 0 ? <p className="dock-hint">选一条，决定卡会出现在这里；每张卡都可以先问秘书。</p> : null;
  }

  const peers = list.filter((row) => row.level === cur.level);
  const index = list.indexOf(cur);
  const nextRow = list.length > 0 ? list[(index + 1) % list.length]! : null;
  const isBusy = ui.busy[cur.key] === true;
  const failText = ui.fail[cur.key] ?? '';
  const edit = editOf(ui, cur.key);
  const head: DecisionCardProps['head'] = {
    square: 'waiting', level: '请知悉', path: '', pos: String(peers.indexOf(cur) + 1) + ' / ' + String(peers.length),
    locate: { off: true, tip: NO_TASK_TIP, onLocate: () => undefined },
    hasNext: list.length > 1, onNext: () => { if (nextRow !== null) props.openRow(nextRow, true); }, onClose: props.closeCard,
  };
  const openAsk = (draft: string) => set({ ask: cur.key, draft, step: null });
  const openStep = (key: StepKey, form: StepForm, recoverItem: OpenStep['recover'] = null) =>
    set({ step: { key, for: cur.key, form, recover: recoverItem }, facts: false });
  const openStepFor = (act: DecideAct) => {
    const view = cur.view;
    if (act.step === null || view === null) return;
    const form: StepForm = act.step === 'requeue' ? { reason: '', budget: view.budget?.def ?? '' }
      : act.step === 'fix' ? { name: view.fixName, checks: view.checks.map(() => true) }
        : act.step === 'saveRule' ? { ruleScope: view.saveRule?.goalId === null ? 'project' : 'goal' } : {};
    const words = edit.note ?? '';
    if (view.noteBox && act.wordsField !== null && words.trim() !== '') form[act.wordsField] = words;
    openStep(act.step, form);
  };
  const stepOpen = ui.step !== null && ui.step.for === cur.key ? ui.step : null;
  const setForm = (patch: Partial<StepForm>) => set((u) => (u.step === null ? {} : { step: { ...u.step, form: { ...u.step.form, ...patch } } }));
  const noticeRows = cur.card === null ? data.noticeFacts[cur.key] ?? [] : [];
  const { inPane, goal, reopen } = props.detail;
  /** The card's own 详情 toggle: only with the panes away, and only with something to show. */
  const ownFacts = (rows: number) => !inPane && (rows > 0 || goal !== '');

  let card: Omit<DecisionCardProps, 'placement'>;
  let stepActs: ReadonlyArray<DecideAct | null> = [];
  const view = cur.view;
  if (cur.card === null || view === null) {
    /* 请知悉: its own 详情 (X9 rows with 恢复). A notice is marked read only with the others shown, by 全部标为已读 on
       the 请知悉 head (polish 121-178: the Host marks up to a position, never one notice). */
    card = {
      head: { ...head, path: nameOf(cur.goalId) }, title: cur.parts === undefined ? cur.label : <TextParts parts={cur.parts} />, line: cur.sub,
      facts: ownFacts(noticeRows.length) ? {
        rows: noticeRows, goal, open: ui.facts, onToggle: () => set((u) => ({ facts: !u.facts })),
        onRecover: (item) => openStep('recover', {}, { itemNo: item.itemNo, path: item.path, source: item.source }),
      } : null,
      reopenDetail: reopen,
      failed: failText || null,
      foot: { ask: { onAsk: () => openAsk('') }, primary: null },
    };
  } else {
    const retry = ui.retry !== null && ui.retry.cardKey === cur.key ? ui.retry : null;
    /* The answer's receipt comes before the reread: the card's options can no longer be sent. */
    const pending = view.state === 'answered_pending_application' || (retry !== null && cur.level !== 'done');
    const isDone = cur.level === 'done' || pending;
    const isChoice = view.options.length > 0 && !view.readOnly && !isDone;
    const isBox = view.answerBox && !isDone;
    const noteBox = view.noteBox && !isDone;
    const primary = view.primary;
    const omitted = noteBox ? [primary, ...view.acts].filter((act) => act !== null && act.wordsField === null).map((act) => '‘' + act!.label + '’') : [];
    const picks = edit.pick ?? null;
    const text = edit.note ?? '';
    const mustPick = view.needsOption && !view.askOnly;
    const repropose = picks === 'repropose';
    const askOnlyOff = view.askOnly && view.requestRef === null && picks === null;
    const staleApprove = view.stale && picks === 'approve';
    const canSubmit = isBusy || staleApprove ? false : isBox
      ? (repropose ? text.trim() !== '' : mustPick ? picks !== null : (picks !== null || text.trim() !== '')) && !askOnlyOff
      : isChoice ? picks !== null : primary !== null && primary.off !== 'true';
    const annotations = () => Object.entries(edit.annotations ?? {}).map(([objectKey, words]) => ({ objectKey, text: words }))
      .filter((entry) => entry.text.trim() !== '');
    const answerRun = (optionId: string | null) => cardRun(cur.key, () => answer.run({
      scope, card: cur.card!, optionId, text, annotations: annotations(), goals: data.nav.goals,
    }), true);
    const submit = () => {
      if (!canSubmit) return;
      if (repropose) { void answerRun('repropose'); return; }
      if (isBox && view.askOnly && picks === null) {
        void cardRun(cur.key, async () => {
          const reply = await ask.run({ scope, card: cur.card!, text: text.trim(), goalId: data.nav.selectedGoalId });
          if (reply.ok) {
            set((u) => ({ ...withEdit(u, cur.key, { note: '' }), talk: { ...u.talk, [cur.key]: [...(u.talk[cur.key] ?? []),
              { who: 'you', text: reply.value.input }, { who: 'sec', text: reply.value.answer ?? '还在等答复。' }] } }));
            return { ok: true, value: null };
          }
          return reply;
        });
        return;
      }
      const optionId = isBox ? (picks !== null && picks !== 'repropose' ? picks : null) : picks;
      const release = cur.card!.actionRelease?.action;
      if (optionId === 'approve' && cur.card!.source.kind === 'action_release' && (release === 'dispatch' || release === 'stop')) {
        set({ ruleAsk: cur.key });
      }
      void answerRun(optionId);
    };
    const actGo = (act: DecideAct) => {
      if (act.off === 'true' || isBusy) return;
      if (act.key === 'locate') {
        const overlap = view.facts.find((fact) => fact.k === '重叠文件');
        showMap('arch', { goal: cur.goalId ?? (view.goalId || null), asel: null, aq: '', scope: 'work',
          conf: { for: cur.key, files: (overlap?.files ?? []).map((file) => file.path) } });
        return;
      }
      if (act.key === 'speak') { navigate(props.mainHref); return; }
      if (act.key === 'answer') { if (picks !== null) void answerRun(picks); return; }
      if (act.step !== null) { openStepFor(act); return; }
      if (act.key === 'adopt') void cardRun(cur.key, () => candidate.run({ scope, card: cur.card!, action: 'adopt' }));
      else if (act.key === 'continue') {
        void cardRun(cur.key, () => step.requeue.run({ scope, card: cur.card!, reason: CONTINUE_TEXT, budget: null,
          note: act.wordsField === 'note' ? text : null, rework: taskRework(data, cur) }), true);
      } else if (act.key === 'defer' || act.key === 'cancel' || act.key === 'restore') {
        void cardRun(cur.key, () => dispositionRun(act.key as 'defer', ''));
      } else if (act.key === 'withdraw') void cardRun(cur.key, () => step.withdraw.run({ scope, view, note: null, rework: taskRework(data, cur) }));
    };
    const taskRef = view.taskRef;
    const conflictFiles = (view.facts.find((fact) => fact.k === '重叠文件')?.files ?? []).map((file) => file.path);
    const cardGoal = cur.goalId ?? (view.goalId || null);
    const locate = taskRef !== null
      ? { tip: '在任务图里看', onLocate: () => showMap('task', { goal: taskRef.goalId, sel: taskRef.taskId, conf: null }) }
      : conflictFiles.length > 0
        ? { tip: '在任务图里看目标 ' + ordOf(cardGoal) + ' 里要改这些文件的任务', onLocate: () => showMap('task', { goal: cardGoal, sel: null, conf: null }) }
        : { off: true, tip: NO_TASK_TIP, onLocate: () => undefined };
    const acts: DecisionAct[] = (pending && cur.level !== 'done' ? [] : view.acts).map((act) => ({
      label: act.label, tip: act.tip, off: act.off === 'true' || isBusy, onClick: () => actGo(act),
    }));
    if (view.answer?.bodyRef) {
      acts.push({ label: '看答复', onClick: () => set((u) => ({ answers: u.answers.includes(cur.key) ? u.answers : [...u.answers, cur.key] })) });
    }
    if (pending && retry !== null) acts.push({ label: '重试落实', off: isBusy, onClick: () => { void cardRun(cur.key, () => answer.run(retry.replay)); } });
    stepActs = [primary, ...view.acts];
    card = {
      head: { ...head, square: squareOf(cur.state), path: view.path, locate,
        level: props.tab === 'done' ? (cur.card.state === 'answered_pending_application' ? '待落实' : '已处理') : cur.level === 'decide' ? '要决定' : '请知悉' },
      title: view.title, line: view.line,
      options: isChoice ? {
        items: view.options.map((option) => ({ id: option.id, title: option.label,
          how: option.id === 'repropose' ? REPROPOSE_HOW : option.id === 'approve' && view.stale ? STALE_HOW : option.how })),
        picked: picks, onPick: (id) => set((u) => withEdit(u, cur.key, { pick: id })), conflict: view.source.kind === 'goal_conflict',
      } : null,
      answer: isBox || noteBox ? {
        label: '你的话（可选）', value: text, onChange: (note) => set((u) => withEdit(u, cur.key, { note })),
        placeholder: noteBox ? '写一句说明（可选），跟着你点的那一步发出' : repropose ? '例如：这两块不该分开' : '写一句你的答复（可选）',
        hint: noteBox ? '这段话跟着你点的那一步发出' + (omitted.length > 0 ? '；' + omitted.join('、') + '不带它' : '') + '。只想说话，点‘问秘书’。' : null,
        annotations: isBox && view.objects.length > 0 ? {
          items: view.objects.map((object) => ({ ...object, text: edit.annotations?.[object.objectKey] ?? '' })),
          onText: (objectKey, words) => set((u) => withEdit(u, cur.key, { annotations: { ...editOf(u, cur.key).annotations, [objectKey]: words } })),
          fold: { open: edit.annotOpen === true, onToggle: () => set((u) => withEdit(u, cur.key, { annotOpen: !editOf(u, cur.key).annotOpen })) },
        } : null,
      } : null,
      facts: ownFacts(view.facts.length + (view.answer === null ? 0 : 1))
        ? { rows: view.facts, goal, open: ui.facts, onToggle: () => set((u) => ({ facts: !u.facts })) } : null,
      reopenDetail: reopen,
      application: !pending ? null : retry?.state === 'awaiting_resume' ? '已答复。目标暂停中，继续目标后再点‘重试落实’。' : '已答复，落实没记上。',
      failed: failText || null,
      foot: {
        ask: { off: isBusy, onAsk: () => openAsk(noteBox ? text : '') },
        acts,
        primary: isDone || (primary === null && !isChoice && !isBox) ? null : {
          label: isBox || isChoice ? '确定' : primary!.label, off: !canSubmit,
          tip: askOnlyOff ? '这张卡没有请求号；点‘问秘书’' : repropose ? REPROPOSE_HOW : staleApprove ? STALE_HOW : (isBox || isChoice ? '' : primary?.tip ?? ''),
          onClick: () => { if (!canSubmit) return; if (isBox || isChoice) submit(); else if (primary !== null) actGo(primary); },
        },
      },
    };
  }

  function dispositionRun(key: 'defer' | 'cancel' | 'restore', note: string) {
    const goalId = cur!.view?.taskRef?.goalId ?? '';
    return step.disposition.run({ scope, card: cur!.card!, plan: data.plans[goalId], goalRevision: goalRevisionOf(data, goalId),
      disposition: key === 'defer' ? 'deferred' : key === 'cancel' ? 'cancelled' : 'active', note });
  }

  /* The one step block both branches share: the card's own step act, or the notice's 恢复. */
  if (stepOpen !== null) {
    const key = stepOpen.key;
    const act = key === 'recover' ? null : stepActs.find((entry) => entry !== null && entry.step === key) ?? null;
    if (act !== null || key === 'recover') {
      const form = stepOpen.form;
      const stepView = stepViewOf(key, view, form, { recover: stepOpen.recover, hasWords: (edit.note ?? '').trim() !== '',
        wordsAsReason: act?.wordsField === 'reason' });
      const sameStep = () => ref.current.step?.for === cur.key && ref.current.step.key === key;
      const go = async () => {
        if (stepView.off || form.busy === true || ref.current.busy[cur.key]) return;
        set((u) => ({ ...withBusy(u, cur.key, true), ...withFail(u, cur.key, '') }));
        setForm({ busy: true, failed: '' });
        const result = await runStep(key, form);
        set((u) => withBusy(u, cur.key, false));
        if (!result.ok) {
          const message = (key === 'saveRule' ? '没存上：' : '') + result.error.message;
          if (sameStep()) setForm({ busy: false, failed: message }); else set((u) => withFail(u, cur.key, message));
          return;
        }
        if (key === 'saveRule') { if (sameStep()) set({ step: null, facts: false }); return; }
        if (key === 'recover') { set({ step: null, facts: false }); return; }
        if (view?.noteBox) set((u) => withoutEdit(u, cur.key));
        if (sameStep()) set({ step: null, facts: false, cardClosed: true });
      };
      /* 不用 / × of the rule offer: an offer opened by an approval goes back to 待处理, else to the next card. */
      const dismiss = () => {
        if (ref.current.step?.form.busy) return;
        if (form.fromAnswer) props.showOpenTab();
        else if (nextRow !== null && nextRow.key !== cur.key) props.openRow(nextRow);
        else props.closeCard();
      };
      const rule = key === 'saveRule';
      card = {
        ...card,
        head: rule ? { ...card.head, level: '待落实', pos: '', hasNext: false, onClose: dismiss } : card.head,
        options: null, answer: null, facts: null, reopenDetail: null,
        children: <CardStep view={stepView} form={form} onForm={setForm} />,
        foot: { ...card.foot, acts: [], primary: null, step: {
          back: { label: stepView.backLabel, off: form.busy === true, onBack: rule ? dismiss : () => { if (!ref.current.step?.form.busy) set({ step: null }); } },
          confirm: { label: stepView.confirm, off: stepView.off, onConfirm: () => { void go(); } },
        } },
      };
    }
  }

  async function runStep(key: StepKey, form: StepForm): Promise<WriteResult<unknown>> {
    const row = cur!;
    const v = row.view;
    const rework = taskRework(data, row);
    if (key === 'saveRule') return saveRule.run({ scope, card: row.card!, ruleScope: form.ruleScope ?? 'goal' });
    if (key === 'recover') return ui.step?.recover ? recover.run({ scope, noticeKey: row.key, itemNo: ui.step.recover.itemNo }) : { ok: true, value: null };
    if (v === null) return { ok: true, value: null };
    if (key === 'requeue') {
      return step.requeue.run({ scope, card: row.card!, reason: form.reason ?? '', note: form.note ?? '', rework,
        budget: v.budget === null ? null : form.budget ?? v.budget.def });
    }
    if (key === 'note' || key === 'reverify') return step.reverify.run({ scope, view: v, note: form.note ?? '', rework });
    if (key === 'fix') {
      const goalId = v.taskRef?.goalId ?? '';
      const ticks = form.checks ?? v.checks.map(() => true);
      return step.repair.run({ scope, card: row.card!, plan: data.plans[goalId], goalRevision: goalRevisionOf(data, goalId), view: v,
        name: form.name ?? v.fixName, checkIds: v.checks.filter((_, i) => ticks[i] !== false).map((check) => check.checkId), note: form.reason });
    }
    if (key === 'attest') return attest.run({ scope, card: row.card!, reason: form.reason ?? '' });
    if (key === 'withdraw') return step.withdraw.run({ scope, view: v, note: null, rework });
    if (key === 'abandon') return candidate.run({ scope, card: row.card!, action: 'abandon' });
    return dispositionRun(key as 'defer', form.reason ?? '');
  }

  return <DecisionCard placement="page" {...card} />;
}

/** The card's Task row's `rework` history (the refusal sentence names the earlier requeue). */
function taskRework(data: DecideData, row: DecideRow): unknown {
  const ref = row.view?.taskRef ?? null;
  if (ref === null) return null;
  const tasks = (data.plans[ref.goalId] as { tasks?: unknown } | undefined)?.tasks;
  if (!Array.isArray(tasks)) return null;
  const hit = tasks.find((entry) => (entry as { ref?: { taskId?: string } }).ref?.taskId === ref.taskId) as { rework?: unknown } | undefined;
  return hit?.rework ?? null;
}

/** The Goal revision the plan writes pin (the navigation's Goal row); a Goal not listed has no plan to change. */
function goalRevisionOf(data: DecideData, goalId: string): number {
  return data.nav.goals.find((goal) => goal.goalId === goalId)?.revision ?? 0;
}
