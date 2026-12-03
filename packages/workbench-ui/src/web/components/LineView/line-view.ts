/**
 * The line view's pure rules (shared components §5; Main `lvView` Main:8768 and its data-mode overrides Main:3858-3980,
 * the newest copy, = Plan). Everything here comes from the rail's row of the line, the line's read (`MemberLine`) and
 * its record (`LvRecord`); the board's local simulation (`lvCtl`, `lvLog`, the clock) is not carried over (spec §0.2).
 */
import type { LvAct, LvEntry, LvRecord, MainRunSteps } from '../../view-model/main.js';
import type { MemberLine } from '../../view-model/member.js';
import type { NavLine } from '../../view-model/nav.js';
import type { TextPart } from '../../view-model/text.js';

export type TipKind = 'pause' | 'resume' | 'cancel' | 'requeue' | 'arrive' | 'ask' | 'act';
export type TipCard = { name: string; word: string; rows: Array<{ k: string; v: string }>; hint: string };

/** What the line is doing as the view reads it: a live Run, a live check, waiting for your decision, or nothing. */
type LineState = 'working' | 'checking' | 'decide' | 'idle';

/** The record row kinds the line's record can hold (Main:1170-1305). */
export type RecordItem =
  | { kind: 'day'; key: string; text: string }
  | { kind: 'sep'; key: string; text: string }
  | { kind: 'mark'; key: string; sq: string; text: string; t: string }
  | { kind: 'run'; key: string; entry: LvEntry; pre: string; pausedLater: boolean }
  /** `parts` and `title`: a platform message's words with their hovers, and the whole message as written. */
  | { kind: 'row'; key: string; ic: 'check' | 'query' | 'talk'; head: string; word: string; wordCls: string; wake: string; time: string;
      parts?: readonly TextPart[]; title?: string }
  /** An agent's message to the line: whose it is with its two flags, then its Markdown. */
  | { kind: 'say'; key: string; from: string; text: string; t: string }
  | { kind: 'act'; key: string; text: string; t: string; track: Array<{ word: string; on: boolean }>; rejected: boolean;
      label: string; note: string; reply: string };

export type LineViewModel = {
  name: string;
  sub: string;
  dot: string;
  /** Which whole page 整页查看 opens: Chain for a line with a task, else Member (Main:3862). */
  page: 'member' | 'chain';
  status: { isLive: boolean; isAdv: boolean; isStill: boolean; word: string; advText: string };
  task: { name: string; sq: string } | null;
  duty: string;
  facts: Array<{ k: string; v: string }>;
  why: { k: string; v: string } | null;
  banner: string;
  controls: { pause: boolean; resume: boolean; cancel: boolean; requeue: boolean; handle: boolean; resumeReview: boolean };
  /** An archived line, or a task line whose work is done: only 问一问（只读）. */
  ended: boolean;
  actOff: boolean;
  items: RecordItem[];
  state: LineState;
  attempt: number;
};

export type LineViewInput = {
  /** The rail's row of the open line (`lines/list`): what the view shows before the line's read lands. */
  row: NavLine;
  /** Ruling 16: the row sits in the rail's archived bucket. */
  archivedBucket: boolean;
  /** The line's read; `null` before it lands, for a branched line and after a failed read (SPEC-6). */
  line: MemberLine | null;
  branched: boolean;
  record: LvRecord | null;
};

const EMPTY_RECORD: LvRecord = { entries: [], acts: [], segs: [], attempt: null, sessions: 1, first: '', last: '' };

/** 'MM-DD HH:MM'–'HH:MM' on one day, else both stamps whole. */
function spanOf(a: string, b: string): string {
  return a.slice(0, 5) === b.slice(0, 5) ? a + '–' + b.slice(6) : a + '–' + b;
}

const counts = (entry: LvEntry) => '步骤 ' + String(entry.steps) + ' · 编辑 ' + String(entry.edits);

/** `sqAt`: the task square's state class; a task not started yet is hollow. */
const squareOf = (st: string) => 'sq z8 s-' + (st === 'pending' ? 'notyet' : st);

/** The 直接干预 way's 何时 (Main `intWhen`), for the states the line's read can put it in. */
const INT_WHEN: Record<LineState, string> = {
  working: '下一个安全点交给它：当前这一步结束后',
  checking: '正式检查进行中：检查结束后交给它',
  idle: '它现在没有在做的事：送达后开始一次新的执行',
  decide: '它在等你决定：你在「需要你决定」里处理后交给它',
};

/** The safe point the view names: no step is known to it, so “the step now” (Main `lvSafe(null)`). */
const SAFE_WHEN = '当前这一步结束后';

export function lineViewOf({ row, archivedBucket, line, branched, record }: LineViewInput): LineViewModel {
  const R = record ?? EMPTY_RECORD;
  const task = line !== null ? line.taskRef?.taskId ?? null : row.task;
  const isExec = task !== null && task !== '';
  const short = line?.task ? line.task.name : row.short || row.name;
  const archived = line !== null ? line.readOnly || row.st === 'archived' : row.st === 'archived';
  const ended = archived || (isExec && row.word === '已做完');
  const liveRun = R.entries.some((e) => e.kind === 'run' && e.live);
  const liveCheck = R.entries.some((e) => e.kind === 'check' && e.live);
  const state: LineState = liveRun ? 'working' : liveCheck ? 'checking' : row.attention === 'decide' ? 'decide' : 'idle';
  const attempt = R.attempt || 1;
  const last = row.recent || '没有记录';
  const why = ended ? { k: '最近一步', v: last }
    : { k: row.word === '已暂停' && row.why !== '你暂停了目标' ? '原因' : '正在做', v: row.why };
  const facts = isExec ? [{ k: '尝试', v: line === null ? '—' : line.attempt.text }] : [];
  facts.push({ k: '工作记录', v: (R.sessions > 1 ? String(R.sessions) + ' 段，' : '') + (ended ? spanOf(R.first, R.last) : R.first + ' 起') });
  /* Ruling 16: only a line of the archived bucket says 已归档…超过一天; an ended line elsewhere is read-only. */
  const banner = !ended ? '' : !archivedBucket ? '只读：这条线已结束'
    : archived ? '已归档：任务“' + short + '”在 ' + R.last + ' 已满足，超过一天。只能问一问（只读）：副本从它保存的工作记录回答，不会重新打开它。'
      : '工作已结束：任务“' + short + '”在 ' + R.last + ' 已满足。只能问一问（只读）；要改它做完的东西，在主对话里交给秘书。';
  const localLive = state === 'working' || state === 'checking';
  return {
    name: row.name,
    sub: line !== null ? line.sub : branched ? '这条工作线分成了几条，请从左栏选一条' : '',
    dot: line !== null ? line.status.dot : row.dot,
    page: (line !== null ? line.task !== null : row.task !== null) ? 'chain' : 'member',
    /* SPEC-4: the head's state is the read's projection; before it lands, the rail's row. */
    status: line !== null
      ? { isLive: line.status.live, isAdv: line.status.advancing, isStill: line.status.still, word: line.status.word, advText: line.status.advText }
      : { isLive: localLive && row.st === 'doing', isAdv: false, isStill: !(localLive && row.st === 'doing'), word: row.word, advText: '已请求暂停，等安全点' },
    task: isExec ? { name: short, sq: squareOf(line?.task ? line.task.st : 'pending') } : null,
    duty: isExec ? '' : row.task ? '任务：' + row.task : row.duty === 'secretary' ? '秘书' : '',
    facts,
    why: why.v === '' ? null : why,
    banner,
    /* SPEC-6: before the read lands, for a branched line and after a failed read, no control. */
    controls: line === null
      ? { pause: false, resume: false, cancel: false, requeue: false, handle: false, resumeReview: false }
      : { pause: line.canPause, resume: line.canResume, cancel: line.canCancel, requeue: line.canRequeue,
          handle: line.review?.canHandle === true, resumeReview: line.review?.canResumeReview === true },
    ended,
    /* A37: an ended line, or one whose read refuses 直接干预, draws that way off. */
    actOff: ended || (line !== null && !line.canIntervene),
    items: recordItemsOf(R, isExec),
    state,
    attempt,
  };
}

/** SPEC-5: the cancel card's sentence follows the read's own state. */
export function confirmLineOf(line: MemberLine): string {
  return (line.status.word === '已暂停' ? '它已停在安全点，取消立即生效' : '它会在下一个安全点停下，然后取消生效')
    + '：任务记为“已取消”，之后只有你能重新入队；改动和工作记录保留。';
}

/** The composer's foot when nothing was sent or failed (Main `foot`). */
export function footOf(view: LineViewModel, ask: boolean): string {
  if (!ask) return INT_WHEN[view.state];
  return view.ended ? '从它保存的工作记录复制一份来回答，不会重新打开它' : '复制一份上下文来回答，不改文件，也不打扰它';
}

/** The hover / focus cards of the controls and of the two ways of sending (Main `lvTipCard`): what each really does. */
export function tipCardOf(kind: TipKind, view: LineViewModel, ask: boolean): TipCard {
  const att = view.attempt;
  const card = (name: string, word: string, rows: Array<[string, string]>, hint: string): TipCard =>
    ({ name, word, rows: rows.map(([k, v]) => ({ k, v })), hint });
  switch (kind) {
    case 'pause':
      return card('暂停', '到下一个安全点停下', [['何时', SAFE_WHEN + '生效；在那之前它还在做'],
        ['保留', '改动和工作记录都保留；任务显示“已暂停，可继续”'], ['之后', '只有你能继续，系统不会自动继续']], '点一下请求暂停');
    case 'resume':
      return card('继续', '从停下的安全点接着做', [['尝试', '仍是第 ' + String(att) + ' 次尝试，接着用这份工作记录'],
        ['重启', 'Host 重启过时，开一次新的执行，带上接续说明'], ['消息', '排队中的直接干预在第一个安全点送达']], '点一下继续');
    case 'cancel':
      return card('取消', '停下这次执行', [['何时', '下一个安全点生效：' + SAFE_WHEN],
        ['任务', '记为“已取消”，失败类别：已取消'], ['之后', '只有你能重新入队；改动和工作记录保留']], '点一下会先问你确认');
    case 'requeue':
      return card('重新入队', '开第 ' + String(att + 1) + ' 次尝试 · 接续', [['带上', '接续说明：上次停在哪里、为什么停，只用已保存的事实组装'],
        ['记录', '还在这条工作线上，接着用这份工作记录，原来的历史保留'], ['计数', '自动返工计数从 0 开始']], '点一下重新入队');
    case 'arrive':
      return card('已请求暂停', '等安全点', [['何时', SAFE_WHEN + '生效'], ['现在', '它还在做；你可以接着发消息，会排队']],
        '点一下，看到达安全点后的样子');
    case 'ask':
      return card('问一问（只读）', '不打扰它', view.ended
        ? [['做法', '从它保存的工作记录复制一份只读副本来回答，不改文件、不运行命令'], ['何时', '马上开始；它已经不再工作，不会被重新打开'], ['回答', '在这里；不写回它的工作记录']]
        : [['做法', '从它当前的上下文复制一份只读副本来回答，不改文件、不运行命令'], ['何时', '马上开始，和它正在做的事并行'], ['回答', '在这里，挂在它的工作记录下；不写回它']],
      ask ? '正在用这种方式' : '点一下改用这种方式');
    case 'act':
      return view.ended
        ? card('直接干预', '这条工作线已结束', [['为何', '它的任务已满足，不再接新的工作'], ['要改', '在主对话里交给秘书：开新的任务或返工']], '只能问一问（只读）')
        : card('直接干预', '交给它本人，可能改变它接下来的做法', [['何时', INT_WHEN[view.state]], ['状态', '已排队 → 已送达 → 已生效 / 被拒绝'],
          ['为何', '它能改负责范围里的文件、运行命令；中途插话会打断正在写的东西，所以等安全点']], ask ? '点一下改用这种方式' : '正在用这种方式');
  }
}

/** A direct intervention you sent the line (Main `recAct`): your bubble, its track 已排队 → 已送达 → 已生效 / 被拒绝,
 * the reason or closed fact, the message's two flags and the line's reply. */
function actItemOf(a: LvAct): Extract<RecordItem, { kind: 'act' }> {
  const S = a.stage;
  const rejected = a.res === 'rejected';
  const words = ['已排队', '已送达', rejected ? '被拒绝' : '已生效'];
  const note = a.closed ? a.closed
    : S === 0 ? '等下一个安全点送达' : S === 1 ? '已送达，等它处理'
      : rejected ? (a.why ? '原因：' + a.why : '被拒绝') : a.why || '已生效：它按你说的调整了接下来的做法';
  const flags = [a.replyWord, a.wakeWord].filter(Boolean).join(' · ');
  return {
    kind: 'act', key: 'a:' + a.id, text: a.text, t: a.time,
    track: words.slice(0, S + 1).map((word, j) => ({ word, on: j === S })),
    rejected: S === 2 && rejected, label: '消息状态：' + (words[S] ?? ''),
    note: note + (flags ? ' · ' + flags : ''), reply: S === 2 ? a.reply : '',
  };
}

/** The record as the conversation's rows, in time order: day rows, an attempt change, the Runs, the checks,
 * consultations and turns, and your direct interventions before the first entry that started after them. */
export function recordItemsOf(R: LvRecord, isExec: boolean): RecordItem[] {
  const items: RecordItem[] = [];
  const acts = R.acts.slice();
  let day = '';
  let lastAtt: number | null = null;
  const dayRow = (d: string, weekday: string) => {
    if (d === day) return;
    day = d;
    items.push({ kind: 'day', key: 'd:' + d, text: d + ' ' + weekday });
  };
  /* Q13: by the real instants, not the shown 'MM-DD HH:mm'; `undefined` is the end (every act left). */
  const actsBefore = (ms: number | null | undefined) => {
    while (acts.length > 0 && (ms === undefined || (ms !== null && (acts[0]?.ms ?? -Infinity) < ms))) {
      const a = acts.shift() as LvAct;
      dayRow(a.day, a.weekday);
      items.push(actItemOf(a));
    }
  };
  R.entries.forEach((e, i) => {
    actsBefore(e.ms);
    dayRow(e.day, e.weekday);
    const work = e.kind === 'run' || e.kind === 'check';
    if (work && isExec && e.att !== null && lastAtt !== null && e.att !== lastAtt) {
      items.push({ kind: 'sep', key: 's:' + e.id, text: '第 ' + String(e.att) + ' 次尝试' });
    }
    if (work && e.att !== null) lastAtt = e.att;
    const pre = !isExec && e.taskName ? e.taskName + '：' : '';
    const flat = (ic: 'check' | 'query' | 'talk', head: string, words: { parts?: readonly TextPart[]; title?: string } = {}): RecordItem => ({
      kind: 'row', key: ic + ':' + e.id, ic, head, word: e.word, wordCls: 'lv-w ' + (e.tx || 'tx-plain'), wake: e.wakeWord ?? '', time: e.time, ...words,
    });
    switch (e.kind) {
      case 'mark':
        items.push({ kind: 'mark', key: 'm:' + e.id, sq: 'sq z8 s-' + (e.res === 'decide' ? 'decide' : e.res === 'defer' ? 'deferred' : 'waiting'),
          text: pre + e.label, t: e.time });
        return;
      case 'run':
        items.push({ kind: 'run', key: 'r:' + e.id, entry: e, pre,
          pausedLater: R.entries.slice(i + 1).some((w) => w.kind === 'run' || w.kind === 'check') });
        return;
      case 'check':
        items.push(flat('check', pre + '正式检查第 ' + String(e.round) + ' 轮'
          + (e.live ? '，已完成 ' + String(e.checks) + ' 项' : e.label ? '：' + e.label : '，' + String(e.checks) + ' 项')));
        return;
      case 'query':
        items.push(flat('query', e.label || '咨询（只读副本）'));
        return;
      case 'talk':
        if (e.voice?.kind === 'agent') {
          items.push({ kind: 'say', key: 'say:' + e.id, from: [e.voice.from, e.word, e.wakeWord].filter(Boolean).join(' · '), text: e.voice.text, t: e.time });
          return;
        }
        items.push(flat('talk', e.label || '对话回合', e.voice?.kind === 'platform' ? { parts: e.voice.parts, title: e.voice.text } : {}));
    }
  });
  actsBefore(undefined);
  return items;
}

/** One Run row's head, word and time (Main lvView's run branch): from the Run's own steps read when there is one,
 * else from the record's counts. */
export function runHeadOf(item: Extract<RecordItem, { kind: 'run' }>, steps: MainRunSteps | null):
  { head: string; word: string; tx: string; time: string; note: string; sentenceOnly: boolean } {
  const e = item.entry;
  const [word, tx] = e.res === 'paused' ? [item.pausedLater ? '已暂停' : '已暂停，可继续', 'tx-waiting'] : [e.word, e.tx];
  const result = { word: e.live ? '' : word, tx };
  if (steps !== null) {
    const body = steps.sentence || steps.head;
    return { ...result, head: (e.live ? '正在执行：' : '') + item.pre + body, time: steps.time, note: '', sentenceOnly: steps.sentence !== '' };
  }
  const head = e.live ? '正在执行：' + item.pre + (e.label || '第 ' + (e.att === null ? '—' : String(e.att)) + ' 次尝试')
    : item.pre + '用时 ' + e.dur + (e.label ? '：' + e.label : '，' + counts(e));
  return { ...result, head, time: e.time, note: counts(e) + '；每一步在整页查看', sentenceOnly: false };
}
