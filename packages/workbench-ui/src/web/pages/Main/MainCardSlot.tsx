import { useEffect, useRef, useState } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import {
  DecisionCard, nodeReviewFactsOf, SeenAllConfirm, useAnswerCard, useCandidateWrite, useNodeReviewWrite, useSeenAll,
  type CardWriteError, type DecisionCardProps, type NodeWriteInput,
} from '../../components/DecisionCard/index.js';
import { usePanesBeside } from '../../components/AppShell/index.js';
import { TextParts } from '../../components/Text/index.js';
import { decideHrefOf } from '../../hrefs.js';
import { rowDetailOf, type DecideData, type DecideRow } from '../../view-model/decide.js';
import type { MainData } from '../../view-model/main.js';
import type { GoalLocal, GoalLocalPatch } from './local.js';

/** The queue rows the card slot steps through: 要决定, then 请知悉 (Main `mainDecisionRows`). */
export const cardRowsOf = (decisions: DecideData | null): DecideRow[] => (decisions?.sections ?? [])
  .filter((section) => section.level === 'decide' || section.level === 'notice').flatMap((section) => section.rows);
/** The row the slot shows: the card it holds (always a row's own key, wave-2 B3), unless a Goal card holds the slot. */
export const slotRowOf = (rows: readonly DecideRow[], local: Pick<GoalLocal, 'card' | 'goalCard'>): DecideRow | null =>
  (local.goalCard ? null : rows.find((row) => row.key === local.card) ?? null);

const REPROPOSE_GUIDE = '要写一句哪里不对：在上面的框里写原因，写完再点确定。';
const ASK_CHECK_TIP = '在下面的输入框里预填一句，你补上要查什么再发；秘书会起草带新检查的计划，采用后生效。';
export const cardSquareOf = (row: DecideRow) => 'sq z8 ' + (row.level === 'decide' ? 's-decide' : 's-waiting');

/** What the slot asks of the page: the composer, the conversation's receipt lines, the right panel. */
export type CardSlotPage = {
  /** 让秘书补检查: the sentence goes into an empty composer, which takes the focus. */
  prefill(text: string): void;
  /** 截图审裁定乙 5: this Goal's rework receipts and 已经审过了 lines (page state only, ruling 17). */
  report: { add(goalId: string, text: string): void; drop(goalId: string, text: string): void };
  openDiff(path: string): void;
  diffOnly(paths: readonly string[] | null): void;
  locateTask(taskId: string): void;
  locateFiles(paths: string[], cardKey: string): void;
  /** The Goal whose node review card is open: its body is read only then (规则 15). */
  onNodeGoal(goalId: string | null): void;
};

export type MainCardSlotProps = {
  data: MainData;
  scope: CoreScope;
  local: GoalLocal;
  patch(change: GoalLocalPatch): void;
  page: CardSlotPage;
  nodeGoalRevision: number | null;
  retryNode(): void;
  /** The pane's 详情 tab was closed: the card's quiet 详情 opens it again (`useCardDetailTab`, wave-2 W5). */
  reopenDetail: (() => void) | null;
};

type Edit = { pick?: string | undefined; note?: string | undefined; annotations?: Record<string, string> | undefined };
type NodeFail = { taskId: string; text: string; detail: string };
type NodeRetry = { taskId: string; input: NodeWriteInput; report: string | null };

/**
 * The card slot above the composer (Main:870-990, A23–A30, 121-45): one card of the queue at a time, from the queue's
 * own complete card. A card's pick, words and annotations follow its key, so a reread never carries them to another
 * card (Z1). The node review card reads its body while it is open and turns the right panel to its step's Diff.
 * Controls the board only drew greyed as 还没接通 (the card's secondary acts, a step primary, 问秘书 on a notice) are
 * not drawn (ruling 9).
 */
export function MainCardSlot({ data, scope, local, patch, page, nodeGoalRevision, retryNode, reopenDetail }: MainCardSlotProps) {
  const answer = useAnswerCard();
  const candidate = useCandidateWrite();
  const node = useNodeReviewWrite();
  const beside = usePanesBeside();
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [nrNote, setNrNote] = useState<{ taskId: string; text: string } | null>(null);
  const [rework, setRework] = useState<{ key: string; reason: string } | null>(null);
  const [nrFail, setNrFail] = useState<Record<string, NodeFail | null>>({});
  const [nrRetry, setNrRetry] = useState<Record<string, NodeRetry | null>>({});
  const [nrSent, setNrSent] = useState<{ taskId: string; files: Array<{ path: string; blob: string | null }> } | null>(null);

  const rows = cardRowsOf(data.decisions);
  const row = slotRowOf(rows, local);
  const v = row?.view ?? null;
  /* 全部标为已读 on a notice: the card closes after the write, and a failure is the composer's footnote */
  const seenAll = useSeenAll(data.decisions, scope, (failed) => patch((was) => ({
    ...(was.card === row?.key ? { card: null, facts: false } : {}), ...(failed === null ? {} : { note: failed }) })));
  const nodeCard = row !== null && v?.nodeReview !== undefined ? row : null;
  const nodeRow = nodeCard?.view?.nodeReview?.row ?? null;
  const nrKey = nodeCard !== null && nodeRow !== null ? nodeCard.key + ':' + nodeRow.task.taskId : '';

  /* Another card in the slot ends the question 全部标为已读 asked (a card that leaves ends its confirm, ConfirmCard). */
  const rowKey = row?.key ?? null;
  useEffect(() => { seenAll?.keep(); }, [rowKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /* A card the queue no longer has leaves the slot (answered, committed, or reviewed elsewhere). */
  const gone = local.card !== null && data.decisions !== null && rows.every((row) => row.key !== local.card);
  useEffect(() => { if (gone) patch({ card: null, facts: false }); }, [gone, patch]);
  const nodeGoal = nodeCard?.goalId ?? null;
  const { onNodeGoal, diffOnly } = page;
  useEffect(() => {
    onNodeGoal(nodeGoal);
    return () => onNodeGoal(null);
  }, [nodeGoal, onNodeGoal]);
  /* 截图审裁定乙 7: a node row turns the right panel to its step's Diff; the card leaving lifts the filter. */
  const shown = useRef('');
  const paths = nodeRow?.files.map((file) => file.path).join('\n') ?? '';
  const open = nodeCard !== null;
  useEffect(() => {
    if (nrKey !== '' && nrKey !== shown.current) {
      shown.current = nrKey;
      diffOnly(paths.split('\n'));
    } else if (!open && shown.current !== '') {
      shown.current = '';
      diffOnly(null);
    }
  }, [nrKey, paths, open, diffOnly]);
  useEffect(() => () => { if (shown.current !== '') diffOnly(null); }, [diffOnly]);

  if (row === null) return null;
  const key = row.key;
  const same = rows.filter((entry) => entry.level === row.level);
  const close = () => patch((was) => (was.card === key ? { card: null, facts: false } : {}));
  const retried = nrRetry[key] ?? null;
  const nrRetryHere = retried !== null && nodeRow !== null && retried.taskId === nodeRow.task.taskId ? retried : null;
  const nodeBusy = node.busy || nrRetryHere !== null;
  const cardBusy = busy[key] === true;
  const locate = v?.taskRef ? { tip: '在任务图里看', onLocate: () => page.locateTask(v.taskRef!.taskId) } : (() => {
    const files = (v?.facts.find((fact) => fact.k === '重叠文件')?.files ?? []).map((file) => file.path);
    return files.length > 0 ? { tip: '在架构图里看重叠的文件', onLocate: () => page.locateFiles(files, key) }
      : { tip: '这一条在图上没有对应的任务', off: true, onLocate: () => undefined };
  })();
  const head: DecisionCardProps['head'] = {
    square: row.level === 'decide' ? 'decide' : 'waiting', level: row.level === 'decide' ? '要决定' : '请知悉',
    path: v?.path ?? '', locate, pos: same.length > 1 ? String(same.indexOf(row) + 1) + ' / ' + String(same.length) : '',
    allTo: decideHrefOf(data.selectedGoalId, true), hasNext: rows.length > 1, busy: nodeBusy,
    onNext: () => { if (!nodeBusy) patch({ card: rows[(rows.indexOf(row) + 1) % rows.length]!.key, facts: false }); },
    onClose: () => { if (!nodeBusy) close(); },
  };
  const ask = () => patch({ ask: { cardKey: key, label: row.label, square: cardSquareOf(row) }, card: null, facts: false, editingRound: null });

  if (nodeCard !== null && v !== null) {
    const goals = data.goals.map((goal) => ({ goalId: goal.goalId, name: goal.name, ordinal: goal.ordinal }));
    const taskId = nodeRow?.task.taskId ?? '';
    const facts = nodeReviewFactsOf(v, goals, scope.projectId, nrSent !== null && nrSent.taskId === taskId ? nrSent.files : null);
    const note = nrNote !== null && nrNote.taskId === taskId ? nrNote.text : facts.draft;
    const reason = rework?.key === key ? rework.reason : '';
    const fail = nrFail[key] && nrFail[key]!.taskId === taskId ? nrFail[key]! : null;
    const name = nodeRow === null ? '' : nodeRow.task.title || nodeRow.task.taskId;
    const pins = facts.taskRef === null || nodeGoalRevision === null || nodeRow?.reduction == null ? null
      : { scope, taskRef: facts.taskRef, goalRevision: nodeGoalRevision, reductionRevision: nodeRow.reduction.revision };
    const write = async (input: NodeWriteInput, report: string | null) => {
      const goalId = input.taskRef.goalId;
      if (report !== null) page.report.add(goalId, report);
      setNrFail((was) => ({ ...was, [key]: null }));
      const done = await node.run(input);
      if (done.ok) {
        setNrNote(null); setRework(null); setNrSent(null); setNrRetry((was) => ({ ...was, [key]: null }));
        return;
      }
      const error = done.error as CardWriteError;
      if (report !== null) page.report.drop(goalId, report);
      if (error.reviewedElsewhere) {
        /* 截图审裁定乙 4: the reread moved the card on; the sentence goes into the conversation, not on the card. */
        setNrRetry((was) => ({ ...was, [key]: null }));
        page.report.add(goalId, '「' + name + '」已经审过了。');
      } else {
        setNrFail((was) => ({ ...was, [key]: { taskId, text: error.message, detail: error.detail } }));
        /* no answer at all: the words stay locked and 再点一次 replays the very same request */
        setNrRetry((was) => ({ ...was, [key]: error.code === '' ? { taskId, input, report } : null }));
      }
    };
    return (
      <DecisionCard placement="dock" head={{ ...head, path: facts.path || row.label,
        locate: facts.readFailed || taskId === '' ? head.locate : { tip: '在任务图里看这一步', onLocate: () => page.locateTask(taskId) } }}
      nodeReview={{
        facts, note, busy: nodeBusy, retry: nrRetryHere === null ? null : nrRetryHere.input.kind,
        rework: { open: rework?.key === key, reason }, error: fail?.text ?? '', errorDetail: fail?.detail ?? '',
        receiptsUnreadable: data.receiptsUnreadable,
        onNote: (text) => setNrNote({ taskId, text }), onReason: (text) => setRework({ key, reason: text }),
        onOpenFile: page.openDiff, onAsk: () => { if (!nodeBusy) ask(); }, onReadRetry: retryNode,
        onReworkStart: () => { if (!nodeBusy && !facts.readFailed) setRework({ key, reason: '' }); },
        onReworkBack: () => setRework(null),
        onReworkGo: () => {
          if (pins === null) return;
          if (nrRetryHere?.input.kind === 'rework') { void write(nrRetryHere.input, nrRetryHere.report); return; }
          if (nodeBusy || reason.trim() === '') return;
          /* the person's own full stop is dropped so the receipt has one, not two */
          void write({ ...pins, kind: 'rework', reason },
            '已退回「' + name + '」重做：' + reason.trim().replace(/[。.]+$/, '') + '。这次的改动留在工作区。');
        },
        onPrimary: () => {
          if (pins === null) return;
          if (nrRetryHere?.input.kind === 'commit') { void write(nrRetryHere.input, null); return; }
          if (nodeBusy || (!facts.allClean && note.trim() === '')) return;
          setNrSent({ taskId, files: facts.reviewed });
          void write({ ...pins, kind: 'commit', decision: facts.allClean ? 'acknowledge' : 'commit',
            message: facts.allClean ? null : note, reviewed: facts.reviewed }, null);
        },
      }} />
    );
  }

  /* A23–A30, M9: an answerable card's words, the conflict card's options, the candidate's 采用; on a notice
     全部标为已读（n 条）, every notice the slot steps through at once (polish 121-178: the Host marks up to a position),
     first asking in the card's place while files can still be recovered (W3, the Decide head's card and words). */
  const reply = data.cardReply[key] ?? null;
  const edit = edits[key] ?? {};
  const putEdit = (change: Edit) => setEdits((was) => ({ ...was, [key]: { ...was[key], ...change } }));
  const isChoice = v !== null && !v.readOnly && v.options.length > 0;
  const picked = edit.pick ?? null;
  const repropose = picked === 'repropose';
  const note = edit.note ?? reply?.note ?? '';
  const hasBox = reply !== null && reply.hasAnswerBox && v !== null;
  /* Y7: outside a card that needs an option, the words alone answer it as 其他 */
  const wordsOnly = hasBox && !reply.needsOption && note.trim() !== '';
  const primaryKey = v?.primary?.key ?? null;
  const adopt = primaryKey === 'adopt';
  const speak = primaryKey === 'speak';
  const stepPrimary = primaryKey !== null && primaryKey !== 'answer' && !adopt && !speak;
  const annotations = (reply?.annotations ?? []).map((item) => ({ ...item, text: edit.annotations?.[item.objectKey] ?? item.text }));
  const writeCard = async (send: () => Promise<{ ok: boolean; error?: Error }>) => {
    if (busy[key]) return;
    setBusy((was) => ({ ...was, [key]: true }));
    setErrs((was) => ({ ...was, [key]: '' }));
    const done = await send();
    setBusy((was) => ({ ...was, [key]: false }));
    if (done.ok) { setEdits((was) => ({ ...was, [key]: {} })); close(); } else setErrs((was) => ({ ...was, [key]: done.error?.message ?? '' }));
  };
  const submit = (optionId: string | null) => void writeCard(() => answer.run({ scope, card: row.card!, optionId, text: note.trim(),
    annotations: annotations.filter((item) => item.text.trim() !== '').map(({ objectKey, text }) => ({ objectKey, text })),
    goals: data.goals.map((goal) => ({ goalId: goal.goalId, order: goal.order })) }));
  const primaryOff = cardBusy || (adopt && v?.primary?.off === 'true') || (isChoice && picked === null && !wordsOnly)
    || (repropose && note.trim() === '') || (hasBox && !isChoice && !wordsOnly);
  const primary = v === null ? (seenAll === null ? null : { label: seenAll.label, ref: seenAll.focus.openerRef, onClick: () => seenAll.start() })
    : speak ? { label: '让秘书补检查', tip: ASK_CHECK_TIP, onClick: () => page.prefill(v?.primary?.draft ?? '') }
    : stepPrimary || (v.primary === null && !isChoice && !hasBox) ? null
    : {
      label: hasBox && !isChoice ? '确定' : v.primary?.label ?? '确定', off: primaryOff,
      tip: adopt ? v.primary!.tip : repropose ? REPROPOSE_GUIDE : hasBox && !isChoice && note.trim() === '' ? '写一句再点确定' : '',
      onClick: () => {
        if (primaryOff) return;
        if (adopt) void writeCard(() => candidate.run({ scope, card: row.card!, action: 'adopt' }));
        else submit(hasBox && !isChoice ? null : picked);
      },
    };
  /* X9/X7.3: a knowledge notice whose file can still be recovered says where the recovery lives */
  const recovery = v === null && (data.decisions?.noticeFacts?.[key] ?? []).some((fact) => fact.recover !== undefined)
    ? (row.sub === '' ? '' : /[。！？；.!?;]$/.test(row.sub) ? ' ' : '。') + '要恢复文件，到“需要你决定”页。' : '';
  /* polish 121-178 第 4 包: the 详情 is the pane's tab while the panes are beside the page (MainPage), else the card's own,
     the same rows and sections as Decide's (decision 37) */
  const detail = data.decisions === null ? null : rowDetailOf(row, data.decisions);
  if (v === null && seenAll?.asking === true) return <SeenAllConfirm model={seenAll} />;
  return (
    <DecisionCard placement="dock" head={head} title={row.parts === undefined ? row.label : <TextParts parts={row.parts} />} line={v !== null ? v.line : row.sub + recovery}
      answer={hasBox ? {
        label: repropose || !isChoice ? '你的话（写一句才能确定）' : '你的话（可选；要说明就写在这里）',
        placeholder: repropose ? '写一句哪里不对' : '可以写一句你的话（可选）', value: note, onChange: (text) => putEdit({ note: text }),
        annotations: annotations.length === 0 ? null : {
          items: annotations, onText: (objectKey, text) => putEdit({ annotations: { ...edit.annotations, [objectKey]: text } }),
        },
      } : null}
      replyFailed={errs[key] || null}
      options={isChoice ? {
        items: v.options.map((option) => ({ id: option.id, title: option.label, how: option.id === 'repropose' ? REPROPOSE_GUIDE : option.how })),
        picked, onPick: (id) => putEdit({ pick: id }), conflict: v.source.kind === 'goal_conflict',
      } : null}
      facts={detail !== null && !beside ? {
        rows: detail.rows, goal: detail.goal, open: local.facts, onToggle: () => patch((was) => ({ facts: !was.facts })),
      } : null}
      reopenDetail={reopenDetail}
      foot={{
        ask: v === null ? undefined : { off: cardBusy, onAsk: () => { if (!cardBusy) ask(); } },
        primary,
      }} />
  );
}
