/**
 * The 成员 page (`/workbench/member?goal=&lineProject=&lineSession=`, Member spec; lead rulings 1-23): one work line's
 * whole page. The rail; the line in the centre, drawn by the one shared line view with this page's own slots
 * (ruling 13, `MemberCentre`); its work records and changes in the right panel (`MemberPanel`). The address names
 * the line (ruling 4, written with replace): a rail click opens another line there. Without one, or when it is no
 * longer listed, the page shows the first open line, as the old page did (boot.ts:4132-4139). An archived line in the
 * address is looked up in the archived list (the rail's own cached read).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { AppShell } from '../../components/AppShell/index.js';
import type { ConvView } from '../../components/ConvTabs/index.js';
import { RailContainer, useNav } from '../../components/Rail/index.js';
import { useArchivedLines } from '../../components/Rail/queries.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import { creatorRowsOf } from '../../view-model/member.js';
import { adaptNav, type LineKey, type NavLine } from '../../view-model/nav.js';
import { MemberCentre } from './MemberCentre.js';
import { MemberPanel, type PanelTab } from './MemberPanel.js';
import { useCreators } from './queries.js';
import './member.css';

/** What the page keeps for the line it shows, back to the start when another line opens (spec §6: switching lines
 * clears the panel's pick): the picked record, the record viewed in the middle, the picked raw record of 轨迹. */
export type MemberUi = { psel: string | null; cview: string | null; trow: number | null };
const START: MemberUi = { psel: null, cview: null, trow: null };

const same = (a: LineKey, b: LineKey) => a.projectId === b.projectId && a.sessionId === b.sessionId;

/** A rail row names the role, then its module (UI-WORKBENCH §5, Member:2866-2868); the main conversation keeps its own. */
function railNameOf(line: NavLine): string {
  if (line.synth) return line.name;
  const named = line.duty === 'executor' && !line.name.startsWith('执行者') ? '执行者 · ' + line.name : line.name;
  return line.scope === '' ? named : named + ' · ' + line.scope;
}

/** Mounted only while the address names a line the open list does not have: the archived lines, every page. */
function ArchivedReader({ scope, onRows }: { scope: CoreScope; onRows(rows: unknown[]): void }) {
  const rows = useArchivedLines('member', scope).data?.rows;
  useEffect(() => { if (rows !== undefined) onRows(rows); }, [rows, onRows]);
  return null;
}

export function MemberPage() {
  const [params, setParams] = useSearchParams();
  const goal = params.get('goal') || null;
  const project = params.get('lineProject') ?? '';
  const session = params.get('lineSession') ?? '';
  const addressed = useMemo(() => (project !== '' && session !== '' ? { projectId: project, sessionId: session } : null), [project, session]);
  const navQuery = useNav('member', goal);
  const navRead = navQuery.data ?? null;
  const scope = navRead?.scope ?? null;
  const [archivedRows, setArchivedRows] = useState<unknown[] | null>(null);
  const open = useMemo(() => (navRead === null ? null : adaptNav(navRead.reads, navRead.selectedGoalId, navRead.scope)), [navRead]);
  const needArchived = open !== null && addressed !== null && !open.lines.some((line) => same(line.key, addressed));
  const nav = useMemo(() => (navRead === null || open === null || !needArchived || archivedRows === null ? open
    : adaptNav({ ...navRead.reads, archived: { rows: archivedRows } }, navRead.selectedGoalId, navRead.scope)), [navRead, open, needArchived, archivedRows]);

  /* The line shown: the address's while listed; while the archived list is read, the one shown before (a line just
     archived stays put); else the first open line. */
  const last = useRef<NavLine | null>(null);
  const listed = nav === null || addressed === null ? null : [...nav.lines, ...nav.archived].find((line) => same(line.key, addressed)) ?? null;
  const reading = needArchived && archivedRows === null;
  const kept = reading && last.current !== null && addressed !== null && same(last.current.key, addressed) ? last.current : null;
  const row = listed ?? kept ?? (nav === null || reading ? null : nav.lines.find((line) => !line.synth && !line.archived) ?? null);
  last.current = row;
  const lineId = row?.id ?? '';

  const [pane, setPane] = useState<ConvView>('chat');
  const [tab, setTab] = useState<PanelTab>('sess');
  const [uiState, setUiState] = useState<MemberUi & { lineId: string }>({ ...START, lineId });
  const ui = uiState.lineId === lineId ? uiState : { ...START, lineId };
  const setUi = (patch: Partial<MemberUi>) => setUiState((was) => ({ ...(was.lineId === lineId ? was : { ...START, lineId }), ...patch }));
  const creators = useCreators(scope);
  const pickLine = (line: NavLine) => setParams((was) => {
    const next = new URLSearchParams(was);
    next.set('lineProject', line.key.projectId);
    next.set('lineSession', line.key.sessionId);
    return next;
  }, { replace: true });

  const centre = navQuery.error !== null && navRead === null
    ? <PageReadError error={navQuery.error} onRetry={() => { void navQuery.refetch(); }} />
    : navQuery.isPending || (nav !== null && row === null && reading) ? <PageLoading />
      : nav === null || scope === null || row === null
        ? <header className="head"><span className="head-title">工作线</span></header>
        : <MemberCentre key={lineId} scope={scope} nav={nav} row={row} pane={pane} onPane={setPane} ui={ui} setUi={setUi} />;
  return (
    <>
      <AppShell page="member" panelLabel="工作记录与改动"
        rail={<RailContainer page="member" goalId={goal} currentLineId={row?.id ?? null} pickLine={pickLine}
          lineHint={() => '点一下在中间打开这条工作线'} lineName={railNameOf}
          cardRows={(line) => creatorRowsOf(creators?.get(line.id), nav?.lines ?? [], nav?.archived ?? [])} />}
        centre={<><ConnectionNote />{centre}</>}
        panel={nav === null || scope === null || row === null ? null
          : <MemberPanel key={lineId} scope={scope} nav={nav} row={row} tab={tab} onTab={setTab} ui={ui} setUi={setUi} onChat={() => setPane('chat')} />} />
      {needArchived && scope !== null ? <ArchivedReader scope={scope} onRows={setArchivedRows} /> : null}
    </>
  );
}
