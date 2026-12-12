/**
 * The Done page, `/workbench/done?goal=` (Done spec; rulings 1–23): a finished Goal's delivery. The centre is the
 * delivery's five folded sections and the lines this page added (a question and its answer, the card's receipts and
 * failures, ruling 17: page state only); the dock is the Goal bar, the 请知悉 delivery card (知道了, 我要审查, 有问题,
 * 问秘书) and the composer; the right panel is the task map, the architecture map (当前工作 = what the Goal changed),
 * 文件, 命令 and Diff. A Goal that is not finished draws the sections with the composer and no card. The rail's lines
 * go to their member page (ruling 13); the 轨迹 tab is not drawn (ruling 9).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { writeTextOf } from '../../api/error-text.js';
import { AppShell, ReadColumn, useDensity, usePanel } from '../../components/AppShell/index.js';
import {
  AuxPanelContainer, useAuxState, type AuxQuotes, type AuxState, type AuxTabContent, type AuxTabKey, type FileQuote,
} from '../../components/AuxPanel/index.js';
import { CenterHead } from '../../components/CenterHead/index.js';
import { InlineText } from '../../components/Text/index.js';
import { goalNameOf } from '../../view-model/text.js';
import { Composer } from '../../components/Composer/index.js';
import { AgentProse, SysLine, UserBubble, useStickToBottom } from '../../components/Conversation/index.js';
import { DecisionCard } from '../../components/DecisionCard/index.js';
import { DensityMenu, densityMoreGroup } from '../../components/DensityMenu/index.js';
import { Dock } from '../../components/Dock/index.js';
import { GoalBarContainer } from '../../components/GoalBar/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { RailContainer } from '../../components/Rail/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import { Tabs } from '../../components/Tabs/index.js';
import { hrefOf } from '../../hrefs.js';
import { useDoneWrites } from './actions.js';
import { DeliveryCard } from './DeliveryCard.js';
import { problemContinuationGoalId, problemReceiptOf, type ProblemSendStatus } from './receipt.js';
import { DoneArchMap, DoneNodePage, DoneTaskMap, MAP_START, type DoneMapProps, type MapUi } from './DoneMap.js';
import { useDoneRead, type DoneRead } from './queries.js';
import './done.css';

type Quote = FileQuote & { id: string };
/** “有问题”回执在渲染期从最新读模型解析接续目标所需的最小元数据（提交前已存在的目标集合）。 */
type ProblemReceiptMeta = { status: ProblemSendStatus; existingGoalIds: readonly string[] };
/** A line this page added (Done:547-568): kept per Goal until the page is left (ruling 17). */
type LogLine = { goal: string | null; kind: 'sys' | 'user' | 'agent'; text: string; icon: boolean; to?: string; tip?: string; receipt?: ProblemReceiptMeta };
/** The page's own state (Done spec §5); a new Goal clears the draft, the card's reference and 稍后处理 (Done:1535-1537). */
type Ui = {
  draft: string; ask: string | null; problem: boolean; quotes: Quote[]; held: string[]; sendError: string;
  cardClosed: boolean; facts: boolean; confirmOpen: boolean; log: LogLine[];
};
const START: Ui = { draft: '', ask: null, problem: false, quotes: [], held: [], sendError: '', cardClosed: false, facts: false, confirmOpen: false, log: [] };
const BLANK = { no_goal: '还没有目标', no_completed_goal: '选一个已完成的目标查看交付' } as const;
const CHAT_ONLY = [{ value: 'chat' as const, label: '对话' }];
const quoteLines = (q: FileQuote) => (q.a === null ? '整个文件' : q.a === q.b ? '第 ' + String(q.a) + ' 行' : '第 ' + String(q.a) + '–' + String(q.b) + ' 行');

export function DonePage() {
  const [search, setSearch] = useSearchParams();
  const goalParam = search.get('goal');
  const [report, setReport] = useState<string | null>(null);
  const read = useDoneRead(goalParam, report);
  const goal = read.nav?.selectedGoalId ?? null;
  const [ui, setUi] = useState<Ui>(START);
  /* a patch that changes nothing keeps the state, so a callback run on every render (the Goal bar's card report) settles */
  const set = useCallback((patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)) => setUi((was) => {
    const next = typeof patch === 'function' ? patch(was) : patch;
    return (Object.keys(next) as (keyof Ui)[]).every((key) => Object.is(was[key], next[key])) ? was : { ...was, ...next };
  }), []);
  const [map, setMap] = useState<MapUi>(MAP_START);
  const patchMap = useCallback((next: Partial<MapUi> | ((was: MapUi) => Partial<MapUi>)) =>
    setMap((was) => ({ ...was, ...(typeof next === 'function' ? next(was) : next) })), []);
  const aux = useAuxState('task');

  /* Ruling 4: the Goal shown is in the address; one the read chose goes there too (replace). */
  useEffect(() => {
    if (goalParam === null && goal !== null) setSearch((was) => { const next = new URLSearchParams(was); next.set('goal', goal); return next; }, { replace: true });
  }, [goalParam, goal, setSearch]);
  /* another Goal: its own draft, card and report (the log stays, filtered by Goal) */
  const [shownGoal, setShownGoal] = useState(goal);
  if (shownGoal !== goal) {
    setShownGoal(goal);
    setUi((was) => ({ ...START, quotes: was.quotes, log: was.log }));
    setReport(null);
  }
  const pickGoal = (id: string) => setSearch((was) => { const next = new URLSearchParams(was); next.set('goal', id); return next; }, { replace: true });

  return (
    <AppShell page="done" panelLabel="辅助区：任务图、架构图、文件、命令与 Diff" panes={{ recent: aux.panes.recent }}
      rail={<RailContainer page="done" goalId={goalParam ?? goal} currentLineId={null} pickGoal={pickGoal} />}
      centre={<DoneCentre read={read} ui={ui} set={set} report={report} onReport={setReport} aux={aux} patchMap={patchMap} />}
      panel={<DonePanel read={read} ui={ui} set={set} aux={aux} map={map} patchMap={patchMap} />} />
  );
}

type CentreProps = {
  read: DoneRead; ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void; report: string | null; onReport(digest: string): void;
  aux: AuxState; patchMap: DoneMapProps['patch'];
};

function DoneCentre({ read, ui, set, report, onReport, aux, patchMap }: CentreProps) {
  const { nav, data } = read;
  const panel = usePanel();
  const [density, setDensity] = useDensity();
  const writes = useDoneWrites();
  /* D15⑦: a second click while the first write is in flight writes nothing */
  const inFlight = useRef(new Set<string>());
  const hold = async <T,>(key: string, run: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight.current.has(key)) return undefined;
    inFlight.current.add(key);
    try { return await run(); } finally { inFlight.current.delete(key); }
  };
  const goal = nav?.selectedGoalId ?? null;
  const scope = nav?.scope ?? null;
  const goalRows = nav?.goals ?? [];
  const shown = nav?.goals.find((g) => g.goalId === goal) ?? null;
  const toTask = (id: string) => { patchMap({ sel: id, hover: null, relHover: null, drill: null }); aux.pick('task'); panel.show(); };
  const toArch = (path: string) => { patchMap({ asel: path, aroot: null, hover: null }); aux.pick('arch'); panel.show(); };
  const push = (...lines: LogLine[]) => set((was) => ({ log: [...was.log, ...lines] }));
  const failed = (label: string, message: string) => push({ goal, kind: 'sys', icon: false, text: '「' + label + '」没有成功：' + message });
  const stick = useStickToBottom<HTMLDivElement>([data, ui.log.length], goal);
  /* the Goal bar reports its card in an effect keyed on this callback: it stays the same function */
  const onCardChange = useCallback((open: boolean) => set({ confirmOpen: open }), [set]);

  const card = data?.card ?? null;
  const write = data?.deliveryWrite ?? null;
  const cardOpen = card !== null && !ui.cardClosed;
  const ack = () => {
    if (card === null || card.primary.off) return;
    void hold('ack', async () => {
      const result = write === null ? { ok: false as const, error: new Error(writeTextOf(new Error('no delivery'))) } : await writes.ack.run({ scope: write.scope, write });
      if (!result.ok) failed('知道了', result.error.message);
    });
  };
  const review = () => void hold('review', async () => {
    const result = write === null ? { ok: false as const, error: new Error(writeTextOf(new Error('no secretary'))) } : await writes.review.run({ scope: write.scope, write });
    if (result.ok) push({ goal, kind: 'sys', icon: true, text: '已请秘书审查，回答在秘书的工作线里', to: result.value, tip: '打开秘书的工作线' });
    else failed('我要审查', result.error.message);
  });
  const send = () => void hold('send', async () => {
    const text = ui.draft.trim();
    if (text === '' || scope === null) return;
    const sent = ui;
    set({ sendError: '' });
    let lines: LogLine[];
    let after: Partial<Ui>;
    if (sent.problem) {
      /* 提交前记下已存在的目标集合；接续目标在渲染期从最新导航读解析，绝不误链旧目标，也不会漏掉新目标。 */
      const existingGoalIds = (nav?.goals ?? []).map((entry) => entry.goalId);
      const result = write === null ? { ok: false as const, error: new Error(writeTextOf(new Error('no secretary'))) }
        : await writes.problem.run({ scope: write.scope, write, text });
      if (!result.ok) { failed('有问题', result.error.message); return; }
      const status: ProblemSendStatus = result.value;
      const receipt = problemReceiptOf(status, null);
      lines = [
        { goal, kind: 'user', icon: false, text: '有问题：' + text },
        { goal, kind: 'sys', icon: status === 'sent', text: receipt.text, tip: receipt.tip,
          receipt: { status, existingGoalIds } },
      ];
      after = { held: sent.quotes.map((q) => q.id) };
    } else {
      const result = await writes.ask.run({ scope, goalId: goal, text,
        references: sent.quotes.map((q) => ({ path: q.path, startLine: q.a, endLine: q.b, snapshot: q.snapText ?? null })) });
      if (!result.ok) { set({ sendError: result.error.message }); return; }
      if (result.value === null) return;
      lines = [{ goal, kind: 'user', icon: false, text: result.value.input },
        ...(result.value.answer !== null ? [{ goal, kind: 'agent' as const, icon: false, text: result.value.answer }] : [])];
      after = { held: [] };
    }
    set((was) => ({
      ...after, log: [...was.log, ...lines],
      ...(sent.problem ? {} : { quotes: was.quotes.filter((q) => !sent.quotes.includes(q)) }),
      ...(was.problem === sent.problem && was.ask === sent.ask && was.draft === sent.draft ? { draft: '', ask: null, problem: false } : {}),
    }));
  });

  const blankText = read.state === 'error' || read.state === 'loading' ? ''
    : data === null ? '还没有目标' : data.blank !== null ? BLANK[data.blank] : data.deliveryState === 'no_plan' ? '这个目标还没有采用的计划。' : '';
  const heldNote = ui.quotes.some((q) => ui.held.includes(q.id)) ? '引用没有随这次发出（这一种发送不带引用），还在草稿里。' : '已引用到草稿，还没有发送';
  const note = ui.sendError !== '' ? ui.sendError : ui.quotes.length > 0 ? heldNote : '';
  const composerOpen = (ui.ask !== null || ui.quotes.length > 0 || !cardOpen) && !ui.confirmOpen;
  const busy = writes.ask.busy || writes.problem.busy;
  return (
    <>
      <ConnectionNote />
      <CenterHead title={shown ? goalNameOf(shown.objective) : '交付'} titleNode={shown ? <InlineText text={shown.title} /> : undefined}
        subs={[{ text: '秘书（主对话）' }, ...(data?.autonomy ? [{ text: data.autonomy, title: data.autonomyTip }] : [])]}
        secondary={<>
          <span className="sp"></span>
          <Tabs label="对话视图" value="chat" options={CHAT_ONLY} onChange={() => undefined} />
          <DensityMenu value={density} onChange={setDensity} />
        </>}
        more={[densityMoreGroup(density, setDensity)]}>
        <PanelToggle />
      </CenterHead>
      <div className="thread" ref={stick}>
        <ReadColumn>
          {read.state === 'loading' ? <PageLoading /> : null}
          {read.state === 'error' ? <PageReadError error={read.error} onRetry={read.retry} /> : null}
          {blankText !== '' ? <p className="empty">{blankText}</p> : null}
          <DeliveryCard key={goal ?? ''} delivery={data?.delivery ?? null} density={density} mapTaskIds={data?.mapTaskIds ?? []} rootId={goal}
            reports={data?.reports ?? {}} reportError={data?.reportError ?? null} report={report} onReport={onReport} onTask={toTask} onArch={toArch} />
          {ui.log.filter((line) => line.goal === goal).map((line, index) => {
            /* “有问题”的链接在渲染期用最新读模型解析：旧目标被排除，新接续目标一到就出现。 */
            const to = line.receipt === undefined ? line.to : (() => {
              const goalId = problemContinuationGoalId({
                status: line.receipt.status, goalId: line.goal,
                existingGoalIds: new Set(line.receipt.existingGoalIds), goals: goalRows,
              });
              return goalId === null ? undefined : hrefOf('plan', { goal: goalId });
            })();
            return line.kind === 'user' ? <UserBubble key={index} text={line.text} time="" />
              : line.kind === 'agent' ? <AgentProse key={index} text={line.text} />
                : <SysLine key={index} icon={line.icon ? 'check' : undefined} time=""
                  text={to !== undefined ? <Link className="ref" to={to} title={line.tip}>{line.text}</Link> : line.text} />;
          })}
        </ReadColumn>
      </div>
      <Dock limit={cardOpen && !ui.confirmOpen}>
        <GoalBarContainer page="done" goalId={goal} onCardChange={onCardChange}
          onReport={(lines) => push(...lines.map((line) => ({ goal, kind: 'sys' as const, icon: line.tick, text: line.text })))}
          view={nav?.selectedDisplay?.phase === 'COMPLETED' ? { to: '#delivery', title: '滚到交付' } : null}
          decide={nav?.inbox.hasDecide ? { count: nav.inbox.decideText, target: { to: hrefOf('decide', { goal }) } } : null} />
        {cardOpen && !ui.confirmOpen ? (
          <DecisionCard placement="dock"
            head={{ square: 'waiting', level: card.level, path: card.path, pos: '', hasNext: false, onNext: () => undefined,
              locate: { tip: '在任务图里看', onLocate: () => { if (goal !== null) toTask(goal); } }, onClose: () => set({ cardClosed: true }) }}
            title={card.title} line={card.line} lineClass="dc-line dv-choices"
            facts={card.hasFacts ? { rows: card.facts, open: ui.facts, onToggle: () => set((was) => ({ facts: !was.facts })) } : null}
            foot={{
              ask: { onAsk: () => set({ problem: false, ask: card.askRef }) },
              acts: card.actions.map((act) => ({ label: act.label, tip: act.tip, off: act.off || (act.key === 'review' && writes.review.busy),
                onClick: () => { if (act.off) return; if (act.key === 'review') review(); else set({ problem: true, ask: card.askRef, draft: '' }); } })),
              primary: card.acked ? null : { label: card.primary.label, tip: card.primaryTip, off: card.primary.off || writes.ack.busy, onClick: ack },
            }} />
        ) : null}
        {composerOpen ? (
          <Composer id="composer-input" label={ui.problem ? '说说哪里有问题' : '发给秘书'} draft={ui.draft} onDraft={(draft) => set({ draft })}
            placeholder={ui.problem ? '说说哪里不对。目标已经完成，秘书会先请你确认一个接续的新目标' : '问秘书，或说出你要做的事'}
            reference={ui.ask !== null ? { square: 'sq z8 s-waiting', text: (ui.problem ? '有问题' : '引用') + '：' + ui.ask,
              clearLabel: ui.problem ? '不说了' : '移除引用', onClear: () => set({ problem: false, ask: null }) } : null}
            quotes={ui.quotes.map((q) => ({ key: q.id, path: q.path, lines: quoteLines(q), snap: q.snap, snip: q.snip === '' ? null : q.snip,
              onRemove: () => set((was) => ({ quotes: was.quotes.filter((x) => x.id !== q.id) })) }))}
            notes={note === '' ? [] : [note]} send={{ off: busy || ui.draft.trim() === '', onSend: send }} />
        ) : null}
      </Dock>
    </>
  );
}

type PanelProps = { read: DoneRead; ui: Ui; set: CentreProps['set']; aux: AuxState; map: MapUi; patchMap: CentreProps['patchMap'] };

/** The right panel: 任务图 / 架构图 (this page's maps), 文件 / 文件页 / 命令 / Diff (AuxPanel). */
function DonePanel({ read, ui, set, aux, map, patchMap }: PanelProps) {
  const panel = usePanel();
  if (!panel.shown) return null;
  const { nav } = read;
  const scope = nav?.scope ?? null;
  const quotes: AuxQuotes = {
    total: ui.quotes.length,
    ofFile: (path) => ui.quotes.filter((q) => q.path === path).length,
    add: (q) => set((was) => ({ quotes: [...was.quotes, { ...q, id: globalThis.crypto.randomUUID() }] })),
  };
  const props = nav === null || scope === null ? null
    : { m: map, patch: patchMap, nav, scope, archChanged: read.data?.archChanged ?? [], open: {
      file: (path: string) => aux.openFile(path),
      task: (id: string) => { patchMap({ sel: id, hover: null, relHover: null, drill: null }); aux.pick('task'); },
      arch: (id: string) => { patchMap({ asel: id, aroot: null, hover: null }); aux.pick('arch'); },
      tab: (kind: 'task' | 'arch', id: string, name: string) => aux.openNodePage({ key: 'n:' + kind + ':' + id, name }),
    } };
  /* each pane's map, or a node page (右键新标签打开): `n:<kind>:<id>` (layout 121-176: both maps can be open side by side) */
  const content = props === null ? undefined : (key: AuxTabKey): AuxTabContent => {
    if (key === 'task' || key === 'arch') return { map: key === 'arch' ? <DoneArchMap {...props} /> : <DoneTaskMap {...props} /> };
    const node = key.split(':');
    return { detail: <DoneNodePage {...props} kind={node[1] === 'arch' ? 'arch' : 'task'} id={node.slice(2).join(':')} /> };
  };
  return <AuxPanelContainer aux={aux} scope={scope} panel={panel} quotes={quotes} content={content} />;
}
