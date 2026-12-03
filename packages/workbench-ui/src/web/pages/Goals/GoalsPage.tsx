/**
 * The Goals page (`/workbench/goals?goal=`, Goals spec; Goals.dc.html): every Goal of the project in order (上移 /
 * 下移), the first conflict card between two of them (three answers), this page's record and the box that asks the
 * secretary; the right panel is the shared one with 任务图 / 架构图 drawn from the conflict. No rail: the shell's
 * `.gx` variant. `?goal=` only names the current row and the links; the reads are the Goal's workspace.
 */
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { AppShell, ReadColumn, usePaneArea, usePanel, wideAreaOf } from '../../components/AppShell/index.js';
import { useSize, useUiScale } from '../../components/AppShell/prefs.js';
import {
  AuxPanelContainer, useAuxState, type AuxQuotes, type AuxState, type AuxTabContent, type AuxTabKey, type FileQuote,
} from '../../components/AuxPanel/index.js';
import { Composer } from '../../components/Composer/index.js';
import { AgentProse, SysLine, UserBubble } from '../../components/Conversation/index.js';
import { PageBar } from '../../components/PageBar/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import { ThemeToggle } from '../../components/ThemeToggle/index.js';
import { hrefOf } from '../../hrefs.js';
import { sqClassOf } from '../../maps/state.js';
import { localShortAt } from '../../view-model/task-map.js';
import { plainOf } from '../../view-model/text.js';
import { movedOrder, useGoalsWrites } from './actions.js';
import { ConflictSection } from './ConflictSection.js';
import { GoalOrder } from './GoalOrder.js';
import { GoalsDetail, GoalsMapPane, MAP_START, type DetailOpen, type MapUi, type Models } from './GoalsMap.js';
import { archModel, pairCtxOf, taskModel } from './pair.js';
import { useGoalsRead, type GoalsRead } from './queries.js';
import './goals.css';

type Quote = FileQuote & { id: string };
/** This page's own state (GB:642-646): all local, nothing in the address or in storage. */
type Ui = {
  open: string | null; pick: string | null; facts: boolean;
  /** An action's failure, with the `goals/list` answer it was made against (GB:659: a new read clears it). */
  err: { text: string; at: number } | null;
  /** This page's record (ruling 17: stays in the page). */
  log: Array<{ user: boolean; text: string }>;
  composer: boolean; ask: { ref: string; sq: string; id: string } | null; draft: string; sending: boolean; sendError: string; quotes: Quote[];
  map: MapUi;
};
const START: Ui = { open: null, pick: null, facts: false, err: null, log: [], composer: false, ask: null, draft: '', sending: false, sendError: '', quotes: [], map: MAP_START };
type Set = (p: Partial<Ui> | ((was: Ui) => Partial<Ui>)) => void;

const quoteLines = (q: FileQuote) => (q.a === null ? '整个文件' : q.a === q.b ? '第 ' + String(q.a) + ' 行' : '第 ' + String(q.a) + '–' + String(q.b) + ' 行');

export function GoalsPage() {
  const [params] = useSearchParams();
  const goalParam = params.get('goal') || null;
  const read = useGoalsRead(goalParam);
  const aux = useAuxState('arch');
  const [ui, setUi] = useState<Ui>(START);
  const set: Set = (p) => setUi((was) => ({ ...was, ...(typeof p === 'function' ? p(was) : p) }));
  const data = read.data;
  const md = useMemo((): Models | null => (data === null ? null
    : { arch: archModel(data), tm: taskModel(data), ctx: pairCtxOf(data), conflict: data.conflict !== null }), [data]);
  const current = data?.goals.find((g) => g.id === data.selectedGoalId) ?? data?.goals.find((g) => g.current) ?? null;
  /* the links keep the URL Goal while the read has not named one (G45) */
  const goal = current?.id ?? goalParam;
  return (
    <AppShell className="gx" page="goals" panelLabel="辅助区" panes={{ recent: aux.panes.recent }}
      centre={<GoalsCentre read={read} ui={ui} set={set} md={md} aux={aux} goal={goal} />}
      panel={<GoalsPanel read={read} ui={ui} set={set} md={md} aux={aux} goal={goal} />} />
  );
}

type PartProps = { read: GoalsRead; ui: Ui; set: Set; md: Models | null; aux: AuxState; goal: string | null };

function GoalsCentre({ read, ui, set, md, aux, goal }: PartProps) {
  const panel = usePanel();
  const writes = useGoalsWrites();
  const data = read.data;
  const conflict = data?.conflict ?? null;
  const err = ui.err !== null && ui.err.at === read.stamp ? ui.err.text : '';
  const fail = (text: string) => set({ err: { text, at: read.stamp } });
  const current = data?.goals.find((g) => g.id === data.selectedGoalId) ?? data?.goals.find((g) => g.current) ?? null;
  const headSub = [data?.projectName ?? '', data === null ? '' : String(data.goals.length) + ' 个目标', current === null ? '' : plainOf(current.name)].filter(Boolean).join(' · ')
    + (err !== '' ? ' · ' + err : '');

  const move = (goalId: string, direction: 'up' | 'down') => {
    const order = data === null ? null : movedOrder(data.goals, goalId, direction);
    if (order === null || read.scope === null) return;
    void writes.reorder.run({ scope: read.scope, order }).then((r) => { if (!r.ok) fail(r.error.message); });
  };
  const answer = () => {
    if (ui.pick === null || read.card === null || read.scope === null || data === null) return;
    void writes.answer.run({ scope: read.scope, card: read.card, optionId: ui.pick, goals: data.goals.map((g) => ({ goalId: g.id, order: g.order })) })
      .then((r) => { if (r.ok) set({ pick: null, err: null }); else fail(r.error.message); });
  };
  /* GB:1772-1779: 问秘书 opens the box about the card, nothing is written */
  const askConflict = () => {
    if (conflict === null) { set({ composer: true, ask: null }); return; }
    set({ composer: true, err: null, ask: { id: 'conflict', sq: 'sq z8 s-decide',
      ref: conflict.title + '：都要改 ' + conflict.files.map((f) => f.path).join('、') } });
  };
  /* GB:1841-1863: the typed words for the current Goal with the draft's quotes; the box closes when nothing is left */
  const send = async () => {
    const text = ui.draft.trim();
    if (ui.sending || text === '' || read.scope === null) return;
    const sent = ui.quotes;
    const draft = ui.draft;
    set({ sending: true, sendError: '' });
    const r = await writes.ask.run({ scope: read.scope, goalId: data?.selectedGoalId ?? null, text, continues: null,
      references: sent.map((q) => ({ path: q.path, startLine: q.a, endLine: q.b, snapshot: q.snapText ?? null })) });
    if (!r.ok) { set({ sending: false, sendError: r.error.message }); return; }
    set((was) => {
      const quotes = was.quotes.filter((q) => !sent.includes(q));
      const left = was.draft === draft ? '' : was.draft;
      return { sending: false, log: [...was.log, { user: true, text: r.value.input }, ...(r.value.answer !== null ? [{ user: false, text: r.value.answer }] : [])],
        draft: left, quotes, composer: left !== '' || quotes.length > 0, ask: null, err: null };
    });
  };
  const askNode = (ui.ask !== null && ui.ask.id !== 'conflict') || (ui.ask === null && ui.quotes.length > 0);

  return (
    <>
      <ConnectionNote />
      <PageBar variant="gx" back={hrefOf('main', { goal })} title="目标顺序" sub={headSub}>
        <span className="sp"></span>
        <ThemeToggle />
        <PanelToggle />
      </PageBar>
      <div className="thread">
        <ReadColumn>
          {read.state === 'loading' ? <PageLoading /> : read.state === 'error' ? <PageReadError error={read.error} onRetry={read.retry} /> : (
            <>
              <GoalOrder goals={data?.goals ?? []} open={ui.open} onToggle={(id) => set((was) => ({ open: was.open === id ? null : id }))} onMove={move} />
              <ConflictSection conflict={conflict} err={err} picked={ui.pick} facts={ui.facts}
                fileSq={(path) => (md?.arch.tree.byId.has(path) ? sqClassOf(md.arch.tree.byId.get(path)!.st) : 's-none')}
                on={{
                  pick: (id) => set({ pick: id, err: null }), facts: () => set((was) => ({ facts: !was.facts })), ask: askConflict, go: answer,
                  locate: (path) => { set((was) => ({ map: { ...was.map, sel: path, tsel: null, hover: null } })); aux.pick('arch'); panel.show(); },
                }} />
              <section className="gx-sec" aria-label="记录">
                <div className="rail-label gx-label"><span>记录</span></div>
                <div className="gx-log" role="log" aria-label="这一页的记录">
                  {conflict !== null ? (
                    <SysLine icon="checklist" text={'检测到冲突：' + conflict.title + '，都要改 ' + conflict.files.map((f) => f.path).join('、')}
                      time={conflict.openedAt ? localShortAt(conflict.openedAt) : '—'} />
                  ) : null}
                  {ui.log.map((l, i) => (l.user ? <UserBubble key={i} text={l.text} time="" /> : <AgentProse key={i} text={l.text} from="秘书（主对话）" />))}
                </div>
              </section>
            </>
          )}
        </ReadColumn>
      </div>
      {ui.composer ? (
        <div className="dock">
          <div className="dock-col">
            <Composer id="goals-composer" label="发给秘书" placeholder={askNode ? '问秘书，比如：它和这次冲突有关吗？' : '问秘书，比如：这个冲突会耽误什么？'}
              draft={ui.draft} onDraft={(value) => set({ draft: value, sendError: '', err: null })}
              to={{ text: '发给：秘书（主对话）· 记在当前目标的对话里', clearLabel: '收起输入框', onClear: () => set({ composer: false, ask: null }) }}
              reference={ui.ask !== null ? { square: ui.ask.sq, text: '引用：' + ui.ask.ref, clearLabel: '移除引用', onClear: () => set({ ask: null }) } : null}
              quotes={ui.quotes.map((q) => ({ key: q.id, path: q.path, lines: quoteLines(q), snap: q.snap, snip: q.snip === '' ? null : q.snip,
                onRemove: () => set((was) => ({ quotes: was.quotes.filter((x) => x.id !== q.id) })) }))}
              notes={ui.quotes.length > 0 ? ['已引用到草稿，还没有发送'] : []} alert={ui.sendError || undefined}
              send={{ off: ui.sending || ui.draft.trim() === '', onSend: () => { void send(); } }} />
          </div>
        </div>
      ) : null}
    </>
  );
}

/** The panel's text width (GB:1929): the panel, or the whole page while 放大, less its padding; in the 13px design's
 * px (the window divided by the 字号 scale; the ≤ 1240 rule reads the window itself, like the CSS). */
function useAvail(max: boolean): number {
  const [width] = useSize('panel');
  const scale = useUiScale();
  const { min, wide } = usePaneArea();
  const total = typeof window === 'undefined' ? 1440 : window.innerWidth;
  const room = total / scale;
  /* as the shell draws it: a width set by hand at least the panes' smallest, two or three panes from the shell's clamp */
  const drawn = width === null ? (wide === null ? null : wideAreaOf(room, false, wide)) : Math.max(min, width);
  return (max ? room : Math.min(drawn ?? (total <= 1240 ? 420 : 480), room - 360)) - 40;
}

function GoalsPanel({ read, ui, set, md, aux, goal }: PartProps) {
  const panel = usePanel();
  const avail = useAvail(panel.max);
  const quotes: AuxQuotes = {
    total: ui.quotes.length,
    ofFile: (path) => ui.quotes.filter((q) => q.path === path).length,
    add: (q) => set((was) => ({ quotes: [...was.quotes, { ...q, id: globalThis.crypto.randomUUID() }], composer: true })),
  };
  const patch = (p: Partial<MapUi>) => set((was) => ({ map: { ...was.map, ...p } }));
  const tab = (kind: 'task' | 'arch', id: string, name: string) => aux.openNodePage({ key: 'n:' + kind + ':' + id, name });
  const open: DetailOpen = {
    go: (map, id) => { patch(map === 'task' ? { tsel: id, hover: null } : { sel: id, hover: null }); aux.pick(map); panel.show(); },
    file: (path) => { aux.openFile(path); panel.show(); patch({ hover: null }); },
    dir: (path) => { aux.revealDir(path); panel.show(); },
    diff: (path) => { aux.openDiff(path); panel.show(); },
    ask: (path) => set({ composer: true, ask: null, err: null, quotes: [{ id: 'node:' + path, path, a: null, b: null, snip: '', snap: false }] }),
    tab,
    close: (kind) => patch(kind === 'task' ? { tsel: null } : { sel: null }),
  };
  /* each pane's map with its detail, or a node page; a map lays its rows out to its pane's width (layout 121-176) */
  const content = md === null ? undefined : (key: AuxTabKey, pane: { share: number }): AuxTabContent => {
    if (key === 'task' || key === 'arch') {
      const id = key === 'task' ? ui.map.tsel : ui.map.sel;
      return {
        map: <GoalsMapPane kind={key} md={md} m={ui.map} patch={patch} avail={(avail + 40) * pane.share - 40} tab={tab}
          links={{ tasks: hrefOf('tasks', { goal }), arch: hrefOf('architecture', { goal }) }} />,
        detail: id !== null ? <GoalsDetail kind={key} id={id} md={md} page={false} open={open} /> : null,
      };
    }
    const [, kind, ...rest] = key.split(':');
    return { detail: <GoalsDetail kind={kind === 'task' ? 'task' : 'arch'} id={rest.join(':')} md={md} page open={open} /> };
  };
  return <AuxPanelContainer aux={aux} scope={read.scope} panel={panel} quotes={quotes} content={content} />;
}
