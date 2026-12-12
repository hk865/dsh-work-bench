import { useCallback } from 'react';
import { writeTextOf } from '../../api/error-text.js';
import { useApi } from '../../api/hooks.js';
import type { FileQuote } from '../../components/AuxPanel/index.js';
import { Composer } from '../../components/Composer/index.js';
import { useAskCard } from '../../components/DecisionCard/index.js';
import { Dock } from '../../components/Dock/index.js';
import { GoalBarContainer } from '../../components/GoalBar/index.js';
import { useSubmitRequest } from '../../components/Composer/index.js';
import { cardCountOf } from '../../view-model/decide.js';
import type { GoalLocal, GoalLocalPatch, LocalSysLine } from './local.js';
import { cardRowsOf, MainCardSlot, type CardSlotPage } from './MainCardSlot.js';
import type { MainRead } from './queries.js';

/** One file quote waiting in the main draft (引用到草稿), with its own id. */
export type MainQuote = FileQuote & { id: string };

/** The main conversation's draft: it lives with the page, so a Goal switch or an open line keeps it (§5). */
export type MainDraft = {
  text: string;
  setText(text: string | ((was: string) => string)): void;
  /** The composer takes the focus once it shows (让秘书补检查). */
  focus(): void;
  /** Clear the box unless it changed since this send. */
  clearIf(sent: string): void;
  quotes: readonly MainQuote[];
  removeQuote(id: string): void;
  dropQuotes(ids: readonly string[]): void;
  /** The quotes an ask about a card left in the draft (it sends none): the footnote says so. */
  held: readonly string[];
  setHeld(ids: readonly string[]): void;
};

export type MainDockProps = {
  read: MainRead;
  local: GoalLocal;
  patch(change: GoalLocalPatch): void;
  goalParam: string | null;
  draft: MainDraft;
  page: CardSlotPage;
  reopenDetail: (() => void) | null;
};

const linesOf = (quote: FileQuote) => (quote.a === null ? '整个文件' : quote.a === quote.b ? '第 ' + String(quote.a) + ' 行'
  : '第 ' + String(quote.a) + '–' + String(quote.b) + ' 行');

/**
 * The dock under the conversation (Main:776-1025): the Goal bar with its three cards, the card slot, and the
 * composer. The composer steps aside while a card or one of the Goal bar's cards is open (Main:4882).
 */
export function MainDock({ read, local, patch, goalParam, draft, page, reopenDetail }: MainDockProps) {
  const { data, nav } = read;
  const rows = cardRowsOf(data?.decisions ?? null);
  const shown = nav?.selectedGoalId ?? null;
  /* A06: the Goal bar counts only this Goal's cards, as the Host does (a merged change_pending too, wave-2 B2); the
     queue's partial count is a lower bound (121-146/U4) */
  const goalRows = rows.filter((row) => row.level === 'decide' && row.goalId === shown);
  const partial = data?.decisions?.counts.complete === false;
  const onReport = useCallback((lines: LocalSysLine[]) => patch({ control: lines.map((line) => ({ ...line, at: Date.now() })) }), [patch]);
  const onCardChange = useCallback((open: boolean) => patch({ goalCard: open }), [patch]);
  const slotShown = !local.goalCard && local.card !== null && rows.some((row) => row.key === local.card);
  const scope = nav?.scope ?? null;
  return (
    <Dock limit={slotShown}>
      <GoalBarContainer page="main" goalId={goalParam} pendingSourceRequests={read.pendingSourceRequests}
        decide={goalRows.length === 0 ? null : {
          count: (partial ? '至少 ' : '') + String(cardCountOf(goalRows)),
          target: { onOpen: () => patch({ card: goalRows[0]!.key, facts: false }) },
        }}
        onReport={onReport} onCardChange={onCardChange} />
      {data !== null && scope !== null ? (
        <MainCardSlot data={data} scope={scope} local={local} patch={patch} page={page}
          nodeGoalRevision={read.nodeGoalRevision} retryNode={read.retryNode} reopenDetail={reopenDetail} />
      ) : null}
      {!slotShown && !local.goalCard ? <MainComposer read={read} local={local} patch={patch} draft={draft} /> : null}
    </Dock>
  );
}

/**
 * The main composer (Main:992-1023, W1/W2/W4): what it is about (the ideas being revised, or the card asked
 * about), the file quotes in the draft, and the footnote — the send's failure, the quotes' note, or who the words go
 * to (B8). No keyboard shortcut sends (ruling 16).
 */
function MainComposer({ read, local, patch, draft }: Omit<MainDockProps, 'goalParam' | 'page' | 'reopenDetail'>) {
  const { data, nav } = read;
  const { hub } = useApi();
  const submit = useSubmitRequest();
  const askCard = useAskCard();
  const conversation = data?.conversation ?? [];
  const ideaRow = [...conversation].reverse().find((row) => row.hasIdeas && row.ideas.length > 0) ?? null;
  const editing = local.editingRound !== null && local.ask === null;
  const outdated = editing && !(ideaRow !== null && ideaRow.selectable && ideaRow.round?.queryJobId === local.editingRound);
  /* the click would be lost until the navigation (its scope) is read: off until then */
  const sendOff = local.sending || outdated || draft.text.trim() === '' || (nav?.scope ?? null) === null;
  const kept = draft.quotes.some((quote) => draft.held.includes(quote.id));
  const quoteNote = kept ? '引用没有随这次发出（这一种发送不带引用），还在草稿里。' : draft.quotes.length > 0 ? '已引用到草稿，还没有发送' : '';
  const note = local.note || quoteNote || (local.ask === null ? data?.recipientNote ?? '' : '');
  const clear = () => patch({ ask: null, editingRound: null });

  const send = async () => {
    const scope = nav?.scope ?? null;
    if (sendOff || scope === null || nav === null) return;
    const text = draft.text.trim();
    const sent = { goalId: local.goalId, ask: local.ask, editing: local.editingRound, text: draft.text, quotes: draft.quotes };
    patch({ sending: true, note: '' });
    let done;
    const cardKey = sent.ask?.cardKey ?? null;
    if (cardKey !== null) {
      const card = cardRowsOf(data?.decisions ?? null).find((row) => row.key === cardKey)?.card ?? null;
      done = card === null ? { ok: false as const, error: new Error(writeTextOf(new Error('the card left the queue'))) }
        : await askCard.run({ scope, card, text, goalId: nav.selectedGoalId });
      if (done.ok) hub.refetchProject(scope.projectId);
    } else {
      done = await submit.run({
        scope, goalId: nav.selectedGoalId, text, continues: editing && ideaRow !== null ? ideaRow.requestRoot : null,
        references: sent.quotes.map((quote) => ({
          path: quote.path, startLine: quote.a, endLine: quote.b, snapshot: quote.snap ? quote.snapText ?? null : null,
        })),
      });
    }
    if (!done.ok) {
      patch((was) => (was.goalId === sent.goalId ? { sending: false, note: done.error.message } : {}));
      return;
    }
    const bubble = { ...done.value, at: Date.now() };
    patch((was) => (was.goalId !== sent.goalId ? {} : {
      sending: false, pending: [...was.pending, bubble],
      ...(was.ask === sent.ask && was.editingRound === sent.editing ? { ask: null, editingRound: null } : {}),
    }));
    draft.clearIf(sent.text);
    /* B9-4: an ask about a card sends no quote; they stay, and the footnote says so */
    draft.setHeld(cardKey !== null ? sent.quotes.map((quote) => quote.id) : []);
    if (cardKey === null && sent.quotes.length > 0) draft.dropQuotes(sent.quotes.map((quote) => quote.id));
  };

  return (
    <Composer id="composer-input" label="发给秘书" placeholder={editing ? '说说你想怎么改' : '问秘书，或说出你要做的事。输入 # 引用任务或模块'}
      draft={draft.text} onDraft={draft.setText}
      reference={editing ? {
        square: 'sq z8 s-pending', text: outdated ? '方案已有新答复，请重新选择要修改的方案' : '正在修改这组方案',
        clearLabel: '退出修改', onClear: clear,
      } : local.ask !== null ? { square: local.ask.square, text: '引用：' + local.ask.label, clearLabel: '移除引用', onClear: clear } : null}
      quotes={draft.quotes.map((quote) => ({
        key: quote.id, path: quote.path, lines: linesOf(quote), snap: quote.snap, snip: quote.snip || null,
        onRemove: () => draft.removeQuote(quote.id),
      }))}
      notes={note === '' ? [] : [note]}
      send={{ off: sendOff, onSend: () => { void send(); } }} />
  );
}
