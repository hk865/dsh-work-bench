/**
 * 完整架构图 (`/workbench/architecture?goal=&sem=&level=&node=`; ArchOverview spec, UI-WORKBENCH §0 item 8): the
 * project's explored architecture level by level, the semantic layer, initialization controls and the knowledge
 * commit. Port of ArchOverview.dc.html: the same DOM, classes and words. The page state is this page's own (the
 * board's `state`); the level and the selected node go into the address (replace, ruling 4, lead Q3), `?sem=` only
 * opens the semantic layer on that link, on arrival or when a new one comes while the page stays open (a link from the
 * pane beside the big pane), and is never written back (B9-02); `#flow=` opens that flow the same way. A `node` put in
 * the address from outside (a jump from the conversation beside the big pane) is shown. The search reads on its own once typing
 * pauses (lead Q2). Reads are `queries.ts`, writes `actions.ts`, the drawing `view.ts` over `maps/arch-layout.ts`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { useRootFontSize, useTheme } from '../../components/AppShell/index.js';
import { MapLegend } from '../../components/MapLegend/index.js';
import { MoreMenu } from '../../components/MoreMenu/index.js';
import { useConfirmFocus } from '../../components/ConfirmCard/index.js';
import { Crumbs } from '../../components/Crumbs/index.js';
import { MapSearch } from '../../components/MapSearch/index.js';
import { PageBar } from '../../components/PageBar/index.js';
import { pageTextOf } from '../../api/error-text.js';
import { hrefOf, lineQueryOf } from '../../hrefs.js';
import type { ArchMap } from '../../maps/arch-layout.js';
import type { ArchDeepenRow, ArchExploreRow } from '../../view-model/arch-overview.js';
import { goalLabelOf } from '../../view-model/text.js';
import { useArchActions } from './actions.js';
import { ArchCanvas, type CaptionRow } from './ArchCanvas.js';
import { ArchSide, type CommitBox } from './ArchSide.js';
import { archLegendOf } from './legend.js';
import type { ArchUi, Nav } from './facts.js';
import { useArchReads } from './queries.js';
import { buildView, showHit, showOf, type ArchView } from './view.js';
import './archoverview.css';

type Patch = Partial<ArchUi> | ((s: ArchUi) => Partial<ArchUi>);
const SEARCH_PAUSE_MS = 300;

function initState(params: URLSearchParams): ArchUi {
  return {
    aroot: params.get('level') || 'SYS', asel: params.get('node') || null, hover: null, hoverE: null, q: '', workOnly: false, legend: false, view: 'sem',
    exploreBusy: {}, exploreFailed: {}, deepenBusy: {}, deepenFailed: {}, commitOpen: null, commitDraft: null, commitBusy: false, commitError: '',
    semOn: (params.get('sem') ?? '') !== '', semPick: undefined, semPair: null, semFlow: null, semHover: null,
    semBusy: null, semError: '', semErrorFor: null, semRemoved: false, semStale: false,
  };
}
const keyed = (m: Readonly<Record<string, boolean>>, key: string, on: boolean) => { const n = { ...m }; if (on) n[key] = true; else delete n[key]; return n; };
const without = (m: Readonly<Record<string, string>>, key: string) => { const n = { ...m }; delete n[key]; return n; };
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** What the side shows for the person's last move (the commit box, a selection, a semantic pair or flow, the semantic
 * list, the search's hits), or null: a new one opens a folded side (polish 121-178 package 3). */
function sidePickOf(s: ArchUi): string | null {
  const key = [s.commitOpen, s.asel, s.semPair, s.semFlow, s.semOn ? '语义联系' : null, s.q.trim() || null]
    .filter((part) => part !== null).join('|');
  return key === '' ? null : key;
}

/** The note a selection reads (`noteAnchorOf`, AO:547-558): a file by its path, a module or group by its module. */
function anchorOf(map: ArchMap, id: string | null): string | null {
  if (!id || id.startsWith('E|')) return null;
  const n = map.node(id);
  if (!n) return null;
  if (n.kind === 'file') return 'file:' + n.path;
  if (n.kind === 'module' || n.kind === 'group') return 'module:' + String(n.id).split('#')[0];
  return null;
}

export function ArchOverviewPage() {
  const [params, setParams] = useSearchParams();
  const goalId = params.get('goal');
  const semParam = params.get('sem') || null;
  const [semPickParam, setSemPickParam] = useState(semParam);
  const [s, setS] = useState<ArchUi>(() => initState(params));
  if (semParam !== null && semParam !== semPickParam) {
    setSemPickParam(semParam);
    setS((p) => ({ ...p, semOn: true, semPick: undefined, semPair: null, semFlow: null, semError: '' }));
  }
  /* `#flow=<noteId>` (B9-M3) opens the layer on that flow on each arrival, as on Main: the jump to a flow while this
     page is the big pane beside the conversation */
  const { hash, key: arrival } = useLocation();
  const flow = new URLSearchParams(hash.replace(/^#/, '')).get('flow') || null;
  const [flowSeen, setFlowSeen] = useState<string | null>(null);
  if (flow !== null && arrival !== flowSeen) {
    setFlowSeen(arrival);
    setS((p) => ({ ...p, semOn: true, semFlow: flow, semPick: null, semPair: null, semError: '' }));
  }
  const set = useCallback((p: Patch) => setS((prev) => ({ ...prev, ...(typeof p === 'function' ? p(prev) : p) })), []);
  const [needle, setNeedle] = useState('');
  const [anchor, setAnchor] = useState<string | null>(null);
  /* `.ov-canvas` 的可用宽度（设计 px，SSR/未挂载前为 null = 默认舞台）；变化时重算布局。 */
  const [canvasWidth, setCanvasWidth] = useState<number | null>(null);
  /* 16px 档位防抖：分隔条拖动时不必每像素重算一次布局；宽度不变则不重渲染。
     向下取整到 16px 档，档位宽度绝不超过量到的 `clientWidth`（四舍五入会多出最多 15px，触发横向滚动条，
     滚动条再挤占宽度形成纵/横互相触发的抖动）；低于 240px 的极端窄画布保留真实宽度。 */
  const onCanvasWidth = useCallback((width: number) => {
    if (!Number.isFinite(width) || width <= 0) return;
    const snapped = width < 240 ? Math.max(1, Math.floor(width)) : Math.max(240, Math.floor(width / 16) * 16);
    setCanvasWidth((prev) => (prev === snapped ? prev : snapped));
  }, []);
  const reads = useArchReads(goalId, { needle, workOnly: s.workOnly, anchor, semantic: s.semOn, semPick: semPickParam });
  const actions = useArchActions(reads.scope?.scope ?? null);
  const { theme } = useTheme();
  useRootFontSize();
  const commitFocus = useConfirmFocus();
  const enterAsked = useRef(false);
  const ready = reads.status === 'ready' ? reads : null;
  /* back to the conversation with the line it had open (lead ruling 12-01) */
  const mainHref = hrefOf('main', { goal: goalId, ...lineQueryOf(params) });

  /* the search reads after a pause in typing; clearing it withdraws the read at once (E3A-04) */
  useEffect(() => {
    const words = s.q.trim();
    if (words === '') { setNeedle(''); return undefined; }
    const timer = setTimeout(() => setNeedle(words), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [s.q]);
  /* the selected file or module reads its note */
  const nextAnchor = ready ? anchorOf(ready.map, s.asel) : null;
  useEffect(() => { setAnchor(nextAnchor); }, [nextAnchor]);

  const deepen = useCallback((row: ArchDeepenRow) => {
    const key = row.moduleId;
    set((p) => (p.deepenBusy[key] ? {} : { deepenBusy: keyed(p.deepenBusy, key, true), deepenFailed: without(p.deepenFailed, key) }));
    actions.deepen(row).then(
      () => set((p) => ({ deepenBusy: keyed(p.deepenBusy, key, false), deepenFailed: without(p.deepenFailed, key) })),
      (e: unknown) => set((p) => ({ deepenBusy: keyed(p.deepenBusy, key, false), deepenFailed: { ...p.deepenFailed, [key]: messageOf(e) } })));
  }, [actions, set]);
  const semReload = useCallback(() => {
    set({ semPick: null, semPair: null, semFlow: null, semError: '' });
    ready?.reloadSemantic();
  }, [ready, set]);
  const check = useCallback((items: Array<{ noteId: string; version: number }>, key: string) => {
    if (s.semBusy || items.length === 0) return;
    set({ semBusy: key, semError: '', semErrorFor: key, semRemoved: false, semStale: false });
    actions.check(items).then(
      (r) => set({ semBusy: null, semRemoved: r.removed }),
      (e: unknown) => set({ semBusy: null, semStale: (e as { code?: string }).code === 'not_found', semError: messageOf(e) }));
  }, [actions, s.semBusy, set]);

  const map = ready?.map ?? null; const data = ready?.data ?? null;
  const ctx = useMemo(() => (map && data ? { map, data } : null), [map, data]);
  const nav = useMemo((): Nav | null => (ctx ? { set, show: (id) => showOf(ctx, set)(id), deepen } : null), [ctx, set, deepen]);
  /* ruling 4: the level and the selection go into the address (replace); `sem` is left as it came. When the address
     itself turns to another node (a jump from the conversation beside the big pane, P3b ①), that node is shown instead,
     on its level, once the map is read. One effect decides which way: two would undo each other's writes. */
  const seen = useRef(params);
  useEffect(() => {
    if (ctx === null) return;
    const node = params.get('node');
    const level = params.get('level');
    const shown = s.aroot === 'SYS' ? null : s.aroot;
    const moved = params !== seen.current;
    seen.current = params;
    if (moved && (node !== s.asel || level !== shown)) {
      if (node === null) set({ asel: null, aroot: level ?? 'SYS' });
      else showOf(ctx, set)(node)();
      return;
    }
    if (level === shown && node === s.asel) return;
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (shown === null) next.delete('level'); else next.set('level', shown);
      if (s.asel === null) next.delete('node'); else next.set('node', s.asel);
      return next;
    }, { replace: true });
  }, [s.aroot, s.asel, params, setParams, ctx, set]);
  const view: ArchView | null = useMemo(() => (ctx && nav
    ? buildView(ctx, s, { nav, sem: { set, check, reload: semReload, mainHref } }, canvasWidth ?? undefined)
    : null),
    [ctx, nav, s, set, check, semReload, mainHref, canvasWidth]);

  /* Enter while the search is still pausing: read now and open the first hit when it lands */
  const openFirst = () => {
    if (!ctx || !nav || !view) return;
    if (s.q.trim() !== needle) { enterAsked.current = true; setNeedle(s.q.trim()); return; }
    if (view.firstHit) showHit(ctx, nav, view.firstHit);
  };
  useEffect(() => {
    if (!enterAsked.current || !ctx || !nav || !view || needle !== s.q.trim() || ctx.data.qlist.length === 0) return;
    enterAsked.current = false;
    if (view.firstHit) showHit(ctx, nav, view.firstHit);
  });

  const explore: CaptionRow[] = (data?.explore ?? []).map((r: ArchExploreRow) => {
    const key = r.projectId + '/' + r.workspaceId + '/' + r.kind;
    return { key, text: r.text, label: r.actionLabel, busy: !!s.exploreBusy[key], error: s.exploreFailed[key] || '',
      go: () => {
        if (s.exploreBusy[key]) return;
        set((p) => ({ exploreBusy: keyed(p.exploreBusy, key, true), exploreFailed: without(p.exploreFailed, key) }));
        actions.explore(r).then(
          () => set((p) => ({ exploreBusy: keyed(p.exploreBusy, key, false), exploreFailed: without(p.exploreFailed, key) })),
          (e: unknown) => set((p) => ({ exploreBusy: keyed(p.exploreBusy, key, false), exploreFailed: { ...p.exploreFailed, [key]: messageOf(e) } })));
      } };
  });
  const bars = data?.commitBars ?? [];
  const commits: CaptionRow[] = bars.map((r) => {
    const key = r.projectId + '/' + r.workspaceId;
    return { key, text: (r.workspaceName ? r.workspaceName + '：' : '') + '架构图和注记有 ' + r.dirty + ' 处改动还没提交', label: '提交架构图和注记',
      busy: false, error: '', go: () => {
        if (s.commitBusy || s.commitOpen === key) return;
        set({ commitOpen: key, commitDraft: null, commitBusy: false, commitError: '' });
      } };
  });
  /* the commit box: an untouched message follows the files the read names and is sent as null (ruling 5, E3A-10c) */
  const openBar = bars.find((r) => r.projectId + '/' + r.workspaceId === s.commitOpen) ?? null;
  const prefill = (files: number) => '更新架构图和注记（' + files + ' 个文件）';
  const commit: CommitBox | null = openBar === null ? null : {
    line: '只提交 .workbench/ 里的 ' + openBar.files + ' 个文件，提交到当前分支 ' + openBar.branch + '，不碰代码。',
    draft: s.commitDraft ?? prefill(openBar.files), busy: s.commitBusy, error: s.commitError, focus: commitFocus,
    onDraft: (value) => set({ commitDraft: value === prefill(openBar.files) ? null : value }),
    keep: () => { if (!s.commitBusy) set({ commitOpen: null, commitDraft: null, commitBusy: false, commitError: '' }); },
    go: () => {
      if (s.commitBusy) return;
      const message = s.commitDraft === null || s.commitDraft.trim() === '' ? null : s.commitDraft;
      set({ commitBusy: true, commitError: '' });
      actions.commit(openBar, message).then(
        () => set({ commitOpen: null, commitDraft: null, commitBusy: false, commitError: '' }),
        (e: unknown) => set({ commitBusy: false, commitError: messageOf(e) }));
    },
  };

  const goal = reads.scope?.goal ?? null;
  const goalText = goal === null ? '' : goalLabelOf(goal);
  const blank = reads.status === 'ready' ? null
    : reads.status === 'loading' ? { text: '正在读取…', retry: null }
      : reads.status === 'error' ? { text: pageTextOf(reads.error), retry: reads.retry } : { text: '还没有采用的架构图', retry: null };
  /* the bar's three switches; a narrow bar shows them under … (archoverview.css, polish 121-178 rule 4) */
  const switches = [
    { label: '只看当前工作', on: s.workOnly, title: '只保留正在处理的文件所在的路径，其余变淡',
      go: () => set((p) => ({ workOnly: !p.workOnly, hover: null, hoverE: null })) },
    { label: '语义联系', on: s.semOn, title: 'Agent 写下的联系和流程，不是代码依赖',
      go: () => set((p) => ({ semOn: !p.semOn, semPick: null, semPair: null, semFlow: null, semHover: null, semError: '', semBusy: null })) },
    { label: '图例', on: s.legend, title: undefined, go: () => set((p) => ({ legend: !p.legend })) },
  ];
  const openArchFile = useCallback((filePath: string) => {
    if (!ctx || !nav) return;
    const hit = Object.values(ctx.map.repo.byId).find((node) => node.kind === 'file' && node.path === filePath);
    if (hit) nav.show(hit.id)();
  }, [ctx, nav]);

  return (
    <div className={'kit ov' + (theme === 'light' ? ' t-light' : '')} data-page="architecture">
      <PageBar variant="ov" back={mainHref} title="完整架构图" sub={goalText}>
        <Crumbs className="ov-crumbs" items={(view?.crumbs ?? []).map((c) => ({ label: c.name, aria: c.aria, current: c.current, onGo: c.go }))} />
        <span className="sp"></span>
        <MapSearch className="ov-search" placeholder="查找模块、分组或文件" value={s.q} note={view?.qNote || null} clearable={s.q.trim() !== ''}
          onChange={(q) => set({ q, hover: null, hoverE: null })} onClear={() => set({ q: '', hover: null, hoverE: null })} onEnter={openFirst} />
        <div className="ov-2nd">
          {switches.map((x) => (
            <button key={x.label} className={'seg-btn' + (x.on ? ' is-on' : '')} type="button" aria-pressed={x.on} title={x.title} onClick={x.go}>{x.label}</button>
          ))}
        </div>
        <MoreMenu className="head-more" groups={[{ rows: switches.map((x) => ({ label: x.label, checked: x.on, toggle: true, title: x.title, onSelect: x.go })) }]} />
        {s.legend && view !== null ? <MapLegend body={archLegendOf(view.legend)} within="[data-page]" under=".ov-cap" onClose={() => set({ legend: false })} /> : null}
      </PageBar>
      <div className="ov-body">
        <ArchCanvas view={view} blank={blank} explore={explore} commits={commits} unhover={() => set({ hover: null })} unhoverE={() => set({ hoverE: null })}
          onWidth={onCanvasWidth}
          onView={(v) => set((p) => (v === 'sem' ? { view: 'sem', hover: null, hoverE: null, asel: p.asel && ready?.map.repo.dirById[p.asel] ? null : p.asel }
            : { view: 'dir', hover: null, hoverE: null }))} />
        <ArchSide view={view} commit={commit} mainHref={mainHref} semReload={semReload} scope={reads.scope?.scope ?? null} onOpenFile={openArchFile} pick={sidePickOf(s)} />
      </div>
    </div>
  );
}
