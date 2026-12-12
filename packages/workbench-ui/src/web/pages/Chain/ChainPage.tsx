/**
 * The Chain page, `/workbench/chain?goal=&lineProject=&lineSession=` (Chain spec; rulings 1–23): one work line's
 * execution chain. The centre is 对话 (each attempt: its facts, process group and check rounds) or 轨迹 (the raw
 * records; a selected one opens on the right), with the task bar at the bottom. The rail is the shared one; a line
 * clicked there replaces the centre and goes into the address (ruling 4, replace). The line the page opened on is
 * its own line: while another line is shown, 回到 <它> brings it back (spec Q2). The line view the board drew under
 * the chain is not carried over (ruling 13); its 整页查看 and archive banner are kept in the head and the chain.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import { AppShell, ReadColumn, useDensity, usePanel } from '../../components/AppShell/index.js';
import { CenterHead } from '../../components/CenterHead/index.js';
import { useConfirmFocus } from '../../components/ConfirmCard/index.js';
import { ConvTabs } from '../../components/ConvTabs/index.js';
import { DensityMenu } from '../../components/DensityMenu/index.js';
import { FullPageLink } from '../../components/FullPageLink/index.js';
import { Icon } from '../../components/Icon/index.js';
import { RailContainer } from '../../components/Rail/index.js';
import type { Density } from '../../components/RunBlock/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import { linePageHref } from '../../hrefs.js';
import type { ChainData } from '../../view-model/chain.js';
import type { NavLine } from '../../view-model/nav.js';
import { goalLabelOf } from '../../view-model/text.js';
import { ChainDock } from './ChainDock.js';
import { ChainAttempts, type ThreadOn, type ThreadUi } from './ChainThread.js';
import { ChainTrace, RawRecord, type TraceFilter } from './ChainTrace.js';
import { useChainRead, type ChainRead } from './queries.js';
import './chain.css';

const HINTS: Record<Density, string> = { '简洁': '每次尝试一行', '标准': '每段过程一行', '详细': '过程和检查展开', '完全展开': '每个步骤一行' };

type Ui = ThreadUi & { pane: 'chat' | 'trace'; filter: TraceFilter; rsel: string | null; confirm: boolean };
const START: Ui = { pane: 'chat', filter: 'all', rsel: null, confirm: false, gopen: {}, sopen: {}, crest: {} };

const sameKey = (a: SessionRef | null, b: SessionRef | null) => a !== null && b !== null && a.projectId === b.projectId && a.sessionId === b.sessionId;

/** §7 / DC4: the three empty sentences. */
function emptyTextOf(read: ChainRead, data: ChainData | null): string {
  if (data === null || data.goal === null) return '还没有目标';
  const goalId = data.goal.id;
  if (!(read.nav?.lines ?? []).some((line) => line.goalId !== '' && line.goalId === goalId)) return '这个目标还没有工作线';
  return data.attempts.length === 0 ? '这条线还没有执行记录' : '';
}

export function ChainPage() {
  const [params, setParams] = useSearchParams();
  const goalParam = params.get('goal');
  const lineProject = params.get('lineProject');
  const lineSession = params.get('lineSession');
  /* The two line values count only as a pair (boot.ts:858-862). */
  const requested = useMemo(() => (lineProject && lineSession ? { projectId: lineProject, sessionId: lineSession } : null), [lineProject, lineSession]);
  const [own, setOwn] = useState<{ goal: string | null; key: SessionRef } | null>(null);
  const ownKey = own !== null && own.goal === goalParam ? own.key : null;
  const [ui, setUi] = useState<Ui>(START);
  const set = useCallback((patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)) =>
    setUi((was) => ({ ...was, ...(typeof patch === 'function' ? patch(was) : patch) })), []);
  const [density, setDensity] = useDensity();
  const read = useChainRead(goalParam, requested, ownKey, ui.rsel);
  const goal = read.nav?.selectedGoalId ?? null;

  /* Ruling 4: a Goal the read chose goes into the address; the page's own line is the one it opened on. */
  useEffect(() => {
    if (goalParam === null && goal !== null) setParams((was) => { const next = new URLSearchParams(was); next.set('goal', goal); return next; }, { replace: true });
  }, [goalParam, goal, setParams]);
  useEffect(() => {
    if (ownKey === null && read.key !== null) setOwn({ goal: goalParam, key: read.key });
  }, [ownKey, read.key, goalParam]);

  const openLine = useCallback((key: SessionRef) => {
    setParams((was) => {
      const next = new URLSearchParams(was);
      next.set('lineProject', key.projectId);
      next.set('lineSession', key.sessionId);
      return next;
    }, { replace: true });
    set({ rsel: null, confirm: false });
  }, [setParams, set]);
  const pickLine = useCallback((line: NavLine) => openLine(line.key), [openLine]);

  const data = read.data;
  const record = data === null || ui.rsel === null ? null : data.trace.find((row) => row.recordId === ui.rsel) ?? null;
  const inspect = record !== null && ui.pane === 'trace';
  const shown = read.key;
  return (
    <AppShell page="chain" className={'cx' + (inspect ? '' : ' no-panel')} panelLabel="原始记录"
      rail={<RailContainer page="chain" goalId={goalParam} currentLineId={shown === null ? null : shown.projectId + '/' + shown.sessionId}
        pickLine={pickLine} lineHint={(line) => (line.synth || line.duty === 'secretary' ? '点一下回到主对话' : '点一下把中间换成这条工作线的执行链')} />}
      centre={<ChainCentre read={read} ui={ui} set={set} density={density} ownKey={ownKey}
        onDensity={(level) => { setDensity(level); set({ gopen: {}, sopen: {}, crest: {} }); }} openLine={openLine} />}
      panel={inspect && data !== null ? <RawRecord data={data} record={record} onClose={() => set({ rsel: null })} /> : null} />
  );
}

function ChainCentre({ read, ui, set, density, ownKey, onDensity, openLine }: {
  read: ChainRead; ui: Ui; set(patch: Partial<Ui> | ((was: Ui) => Partial<Ui>)): void; density: Density; ownKey: SessionRef | null;
  onDensity(level: Density): void; openLine(key: SessionRef): void;
}) {
  const panel = usePanel();
  const focus = useConfirmFocus();
  const data = read.data;
  const select = (recordId: string | null) => {
    if (recordId !== null && !panel.shown) panel.show();
    set({ rsel: recordId });
  };
  const flip = (field: 'gopen' | 'sopen' | 'crest') => (id: string, open: boolean) => set((was) => ({ [field]: { ...was[field], [id]: !open } }));
  const on: ThreadOn = {
    group: flip('gopen'), step: flip('sopen'), rest: flip('crest'),
    /* A step's raw record shows its row under 全部; a cut thought's 看原始记录 only switches to 轨迹 (Chain:2153, :2228). */
    trace: (recordId) => {
      set(recordId === null ? { pane: 'trace' } : { pane: 'trace', filter: 'all' });
      if (recordId !== null) select(recordId);
    },
    stop: (opener) => { focus.opened({ currentTarget: opener }); set({ confirm: true }); },
  };

  const title = data === null ? '执行链' : data.task !== null ? data.task.title : data.line === null ? '执行链' : data.line.name;
  const sub = data === null || data.line === null || data.line.name === title ? '' : data.line.name;
  const goalLine = data?.goal == null ? '' : goalLabelOf(data.goal);
  /* Spec Q2: back to the page's own line only while another line is shown. */
  const back = data !== null && ownKey !== null && read.key !== null && !sameKey(ownKey, read.key) ? ownKey : null;
  const row = read.nav?.lines.find((line) => sameKey(line.key, read.key)) ?? null;
  const memberTo = read.key !== null && row?.duty === 'executor' ? linePageHref('member', read.lineGoalId, read.key) : null;
  const empty = read.state === 'ready' || read.state === 'none' ? emptyTextOf(read, data) : '';
  return (
    <>
      <ConnectionNote />
      <CenterHead title={title} gives="subs" subs={[{ text: sub, title: sub }, { text: goalLine, title: goalLine + ' · 所在的目标和阶段' }]}>
        <span className="sp"></span>
        {back !== null ? (
          <button className="btn-text lv-back" type="button" title="回到本页自己的工作记录" onClick={() => openLine(back)}>
            <Icon name="chevLeft" size="sm" />{data?.ownName ? '回到 ' + data.ownName : '回到本页自己的工作记录'}
          </button>
        ) : null}
        {memberTo !== null ? <FullPageLink to={memberTo} title="这条工作线的整页：问一问（只读）或直接干预，暂停、继续、取消，它的工作记录和改动" /> : null}
        <ConvTabs label="工作记录视图" value={ui.pane} onChange={(pane) => set({ pane })} />
        {ui.pane === 'chat' ? <DensityMenu value={density} onChange={onDensity} hints={HINTS} /> : null}
      </CenterHead>
      {ui.pane === 'trace' && data !== null ? (
        <ChainTrace data={data} filter={ui.filter} selected={ui.rsel} onFilter={(filter) => set({ filter })} onSelect={select} />
      ) : (
        <div className="thread">
          <ReadColumn>
            {read.state === 'loading' ? <PageLoading /> : null}
            {read.state === 'error' ? <PageReadError error={read.error} onRetry={read.retry} /> : null}
            {empty !== '' ? <p className="empty">{empty}</p> : null}
            {data !== null ? <ChainAttempts data={data} runs={read.runs} pageScope={read.scope} density={density} ui={ui} on={on} /> : null}
          </ReadColumn>
        </div>
      )}
      {data !== null && read.scope !== null ? (
        <ChainDock scope={read.scope} data={data} lineGoalId={read.lineGoalId} basis={read.basis} confirm={ui.confirm} focus={focus}
          onConfirm={(confirm) => set({ confirm })} />
      ) : <div className="dock"><div className="dock-col"></div></div>}
    </>
  );
}
