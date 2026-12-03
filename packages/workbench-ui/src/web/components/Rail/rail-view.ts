/**
 * The rail's rows from the navigation read (shared components §2): one pure rule for the six pages with a rail,
 * replacing the copies each board built (Main `navRenderVals`/`lvRail`, Decide, Done, Chain, Member). What a click
 * does is the page's: it passes the handlers, and a row without one is a link (or, for Member's goals, static).
 */
import { railCardOf, type NavData, type NavLine } from '../../view-model/nav.js';
import { hrefOf, linePageHref } from '../../hrefs.js';

export type RailPage = 'main' | 'plan' | 'decide' | 'done' | 'member' | 'chain';

export type RailTarget = { kind: 'button'; onClick(): void } | { kind: 'link'; to: string };

export type RailInboxRow = {
  kind: 'decide' | 'notice';
  name: string;
  /** `NavInbox.decideText` / `noticeText`: already 至少 n or 暂时读不到 when the queue is not complete. */
  count: string;
  /** The number behind `count` (the lower bound when it says 至少), for the icon strip's corner. */
  n: number;
  title: string;
  current: boolean;
  target: RailTarget;
};
export type RailInboxView = { rows: RailInboxRow[]; emptyNote: string | null };

export type RailGoalRow = {
  goalId: string;
  ord: string;
  name: string;
  /** The row's quiet line: its setting (已暂停，可继续, 排队等参谋 · 第 n 位, …). Its notices are 请知悉's, never listed here
   * (polish 121-178 第 4 包: they were the same notice a third time on the screen, ids and all). */
  subs: string[];
  /** `NavGoal.nText`; null draws no count. */
  count: string | null;
  /** It has cards known to wait for you (`NavGoal.n` above 0): only these are warm and counted on the strip; a count that
   * is only a lower bound (至少 0, 暂时读不到) is 需要你决定's to say, as n+ or ?. */
  waits: boolean;
  square: string;
  title: string | null;
  current: boolean;
  target: RailTarget | { kind: 'static' };
};
export type RailGoalsView = { rows: RailGoalRow[]; reorderTo: string | null };

export type RailLineCard = { word: string; tx: string; rows: Array<{ k: string; v: string }>; hint: string };
export type RailLineRow = {
  id: string;
  name: string;
  /** The rail's two-segment word (`NavLine.railWord`, lineStatusView §2.4). */
  word: string;
  dot: string;
  current: boolean;
  archived: boolean;
  target: RailTarget;
  card: RailLineCard;
  /** The side the card prefers: above for the last three rows and the archived names (it turns over without room). */
  defaultUp: boolean;
  /** It waits for you (`NavLine.attention` decide): the icon strip counts these (polish 121-178 第 5 包). */
  waits: boolean;
};
export type RailLinesView = {
  /** list: Main, Plan, Decide, Done (`.wl-nm`, the word beside the name); twoLine: Chain, Member (`row-sub`). */
  variant: 'list' | 'twoLine';
  head: string;
  headTip: string;
  stale: { tip: string; onResort(): void } | null;
  rows: RailLineRow[];
  archived: { label: string; sub: string; tip: string; open: boolean; onToggle(): void; rows: RailLineRow[] } | null;
};
export type RailView = { inbox: RailInboxView; goals: RailGoalsView; lines: RailLinesView };

export type RailOptions = {
  page: RailPage;
  /** The Goal the page shows. */
  goalId: string | null;
  /** The Goal the rail's links to other pages carry (秘书（主对话）, a line's member page, the inbox's link to Main);
   * defaults to `goalId`. Decide's `goalId` is its queue filter, so it gives the navigation's Goal here (boot `linksGoal`). */
  linkGoalId?: string | null | undefined;
  /** The line whose conversation is in the centre (`NavLine.id`); null when the page shows its own content. */
  currentLineId: string | null;
  archiveOpen: boolean;
  onToggleArchive(): void;
  /** Switch the Goal in the page; without it a Goal row links to that Goal's main conversation (Member: static). */
  pickGoal?: ((goalId: string) => void) | undefined;
  /** Open a line in the centre; without it a line row links to the line's member page (Done, ruling 13). */
  pickLine?: ((line: NavLine) => void) | undefined;
  /** The page's own inbox cards (Main, Decide, Plan's local cards); a kind without a handler links to Main. */
  openInbox?: Partial<Record<'decide' | 'notice', () => void>> | undefined;
  /** Decide: the 需要你决定 row is the page itself. */
  inboxCurrent?: boolean | undefined;
  /** Main: the line order moved since the rail first showed it. */
  stale?: { tip: string; onResort(): void } | null | undefined;
  /** Chain and Member say what their own click does; the default is Main's words. */
  lineHint?: ((line: NavLine, current: boolean) => string) | undefined;
  /** Member: an open line's row name (the role, then its module, Member:2866-2868); archived names stay as recorded. */
  lineName?: ((line: NavLine) => string) | undefined;
  /** Member: the card's fifth row, 建它的 (`role-lines/read`, B2), after `railCardOf`'s four. */
  cardRows?: ((line: NavLine) => Array<{ k: string; v: string }>) | undefined;
  /** Chain and Member: the archived row's second line. */
  archivedSub?: string | undefined;
  /**
   * Plan (Plan:139-180): the page does not switch Goals. Its own Goal is a static lit row (`aria-current`), or, while a
   * line is open, a button back to the conversation (`onBack`); a future Goal is static; the others link to Main. Every
   * row is titled with the Goal's own tip.
   */
  ownGoal?: { onBack: (() => void) | null } | undefined;
  /** Plan: 需要你决定 counts this Goal's own cards (`plan.ts` `inboxOf`, PA-01), not the workspace's. */
  decideCount?: { n: number; text: string } | undefined;
};

const ARCHIVED_TIP = '执行者的工作线在任务已满足超过一天后归档；点一下列出它们';

/**
 * A line's state word colour (DESIGN §4, Main `lvTx`): the dot's family, the stops in red, 等你决定 yellow. The
 * attention the word shows is read by its code (`NavLine.attention`); `st` decides the rest.
 */
export function lineTxOf(line: Pick<NavLine, 'st' | 'attention'>): string {
  if (line.st === 'doing') return 'tx-running';
  if (line.attention === 'decide') return 'tx-decide';
  if (line.st === 'waiting') return 'tx-waiting';
  if (line.attention === 'failed') return 'tx-failed';
  if (line.attention === 'blocked') return 'tx-blocked';
  return 'tx-plain';
}

/**
 * Main L05: the rail keeps the order it first showed. Lines still listed keep their place, new ones come after,
 * and `stale` says the read's own order differs (a local re-sort is offered; nothing is written).
 */
export function keptLineOrder(ids: readonly string[], shown: readonly string[] | null): { ids: string[]; stale: boolean } {
  if (shown === null) return { ids: [...ids], stale: false };
  const kept = shown.filter((id) => ids.includes(id));
  const added = ids.filter((id) => !kept.includes(id));
  return { ids: [...kept, ...added], stale: kept.join('|') !== ids.filter((id) => shown.includes(id)).join('|') };
}

const linkGoalOf = (o: RailOptions): string | null => (o.linkGoalId === undefined ? o.goalId : o.linkGoalId);

function railInboxOf(nav: NavData, o: RailOptions): RailInboxView {
  const mainLink: RailTarget = { kind: 'link', to: hrefOf('main', { goal: linkGoalOf(o) }) };
  const decideOpen = o.openInbox?.decide;
  const noticeOpen = o.openInbox?.notice;
  const decideTitle = decideOpen === undefined ? '在主对话里处理'
    : o.page === 'decide' ? '打开第一条要决定的事。只在工作台里提醒（左栏计数和这一页），默认不发浏览器通知'
      : o.page === 'plan' ? '打开这个目标里要决定的事' : '打开第一条要决定的事';
  const noticeTitle = noticeOpen !== undefined ? '不需要处理，看过后标为已读'
    : o.page === 'plan' ? '在主画面查看' : '在主对话里查看';
  const decideN = o.decideCount?.n ?? nav.inbox.decideN;
  const decide: RailInboxRow = {
    kind: 'decide', name: '需要你决定', count: o.decideCount?.text ?? nav.inbox.decideText, n: decideN,
    title: decideTitle, current: o.inboxCurrent === true,
    target: decideOpen === undefined ? mainLink : { kind: 'button', onClick: decideOpen },
  };
  const notice: RailInboxRow = {
    kind: 'notice', name: '请知悉', count: nav.inbox.noticeText, n: nav.inbox.noticeN,
    title: noticeTitle, current: false,
    target: noticeOpen === undefined ? mainLink : { kind: 'button', onClick: noticeOpen },
  };
  if (o.page !== 'main') return { rows: [decide, notice], emptyNote: null };
  /* Main draws only the rows that have something, and one quiet line when nothing waits. */
  return {
    rows: [...(nav.inbox.hasDecide ? [decide] : []), ...(nav.inbox.hasNotice ? [notice] : [])],
    emptyNote: nav.inbox.none ? '现在没有需要你处理的事。' : null,
  };
}

function railGoalsOf(nav: NavData, o: RailOptions): RailGoalsView {
  const rows = nav.goals.map((goal, index): RailGoalRow => {
    const pick = o.pickGoal;
    const own = o.ownGoal;
    const here = goal.goalId === o.goalId;
    /* Ruling 18: a completed Goal's click goes to its delivery (Done itself switches in place; a static row stays static). */
    const toDone = goal.phase === 'COMPLETED' && o.page !== 'done' && o.page !== 'member';
    const target: RailGoalRow['target'] = own !== undefined && here ? (own.onBack === null ? { kind: 'static' } : { kind: 'button', onClick: own.onBack })
      : own !== undefined && goal.future ? { kind: 'static' }
        : toDone ? { kind: 'link', to: hrefOf('done', { goal: goal.goalId }) }
          : pick !== undefined ? { kind: 'button', onClick: () => pick(goal.goalId) }
            : o.page === 'member' ? { kind: 'static' } : { kind: 'link', to: hrefOf('main', { goal: goal.goalId }) };
    return {
      goalId: goal.goalId,
      ord: String(goal.ordinal ?? index + 1),
      name: goal.title,
      subs: goal.hasSub ? [goal.sub] : [],
      count: goal.hasN ? goal.nText : null,
      waits: goal.n > 0,
      /* nav.ts: a Goal that waits for another is drawn hollow. */
      square: 'sq z10 s-' + (goal.future ? 'future' : goal.st),
      title: own !== undefined ? goal.tip + (here && own.onBack !== null ? '。点一下回到主对话' : '')
        : target.kind === 'button' ? goal.tip : target.kind === 'link' ? (toDone ? '查看这个目标的交付' : '回到这个目标的主对话') : null,
      current: goal.goalId === o.goalId,
      target,
    };
  });
  return { rows, reorderTo: o.page === 'main' ? hrefOf('goals', { goal: o.goalId }) : null };
}

function defaultHint(line: NavLine, current: boolean, target: RailTarget): string {
  if (target.kind === 'link') return line.synth ? '点一下回到主对话' : '点一下打开这条工作线的成员页';
  if (line.synth) return current ? '你正在主对话里' : '点一下回到主对话';
  return current ? '它的对话在中间' : '点一下在中间打开它的对话';
}

function lineRowOf(line: NavLine, index: number, count: number, archived: boolean, o: RailOptions): RailLineRow {
  const pick = o.pickLine;
  /* The main conversation lives on Main (and Plan's centre); elsewhere its row is a link there. Chain links every
     secretary line there too: a secretary has no execution chain (Chain:2260). */
  const toMain = line.synth || (o.page === 'chain' && line.duty === 'secretary');
  const inPage = pick !== undefined && (!toMain || o.page === 'main' || o.page === 'plan');
  const target: RailTarget = inPage ? { kind: 'button', onClick: () => pick(line) }
    : toMain ? { kind: 'link', to: hrefOf('main', { goal: linkGoalOf(o) }) }
      : { kind: 'link', to: linePageHref('member', linkGoalOf(o), line.key) };
  const current = inPage && (line.synth ? o.currentLineId === null : o.currentLineId === line.id);
  return {
    id: line.id,
    name: archived || o.lineName === undefined ? line.name : o.lineName(line),
    word: line.railWord,
    dot: line.dot,
    current,
    archived,
    target,
    card: {
      word: archived ? '已归档' : line.word,
      tx: archived ? 'tx-plain' : lineTxOf(line),
      rows: railCardOf(line, o.cardRows?.(line) ?? []).rows,
      hint: o.lineHint?.(line, current) ?? defaultHint(line, current, target),
    },
    defaultUp: archived || index >= count - 3,
    waits: !archived && line.attention === 'decide',
  };
}

export function railViewOf(nav: NavData, o: RailOptions): RailView {
  const variant = o.page === 'member' || o.page === 'chain' ? 'twoLine' : 'list';
  const hasArchived = nav.archived.length > 0 || nav.counts.archived > 0;
  return {
    inbox: railInboxOf(nav, o),
    goals: railGoalsOf(nav, o),
    lines: {
      variant,
      head: nav.head,
      headTip: nav.headTip,
      stale: o.stale ?? null,
      rows: nav.lines.map((line, index) => lineRowOf(line, index, nav.lines.length, false, o)),
      archived: !hasArchived ? null : {
        label: nav.archivedText, sub: o.archivedSub ?? '', tip: ARCHIVED_TIP, open: o.archiveOpen, onToggle: o.onToggleArchive,
        rows: nav.archived.map((line, index) => lineRowOf(line, index, nav.archived.length, true, o)),
      },
    },
  };
}
