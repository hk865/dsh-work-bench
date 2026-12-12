import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { useBootstrap } from '../../api/hooks.js';
import { auxDiffHunksOf, type AuxFilePage } from '../../view-model/aux-panel.js';
import { DEFAULT_SPLITS, PANE_TOP_RIGHT, paneCellOf, paneShareOf, usePaneArea, usePaneFolds, usePaneSplits, useUiScale } from '../AppShell/index.js';
import type { IconName } from '../Icon/index.js';
import { LayoutMenu, Pane, PaneGrid, PaneStrip } from '../Panes/index.js';
import { AuxPanel } from './AuxPanel.js';
import { tabIconOf, type AuxTabStripProps } from './AuxTabStrip.js';
import { CommandRow, CommandsTab } from './CommandsTab.js';
import { DiffTab } from './DiffTab.js';
import { FilePage, type FileQuote } from './FilePage.js';
import { FilesTab } from './FilesTab.js';
import { useCommandWrites, useSaveFile } from './actions.js';
import {
  changesNoteOf, checkedNoteOf, emptyDiffNoteOf, useCommandRun, useDiffView, useFilePageRead, useInstalledChecks, useWorkspaceChanges,
  type InstalledCheck,
} from './queries.js';
import type { AuxState } from './useAuxState.js';
import {
  auxTabsOf, commandNoteOf, commandRowViewOf, diffRowsOf, isCommandTab, newTabItemsOf, type AuxTabKey, type AuxTabView, type CommandRowLocal,
} from './views.js';

/** The page's draft quotes: how many wait in the composer (all, and of one file) and how a new one joins them. */
export type AuxQuotes = { total: number; ofFile(path: string): number; add(q: FileQuote): void };

/** What a map tab or a node page shows in its pane: the map and the node detail under it, or the node page's detail. */
export type AuxTabContent = { map?: ReactNode; detail?: ReactNode };

export type AuxPanelContainerProps = {
  aux: AuxState;
  /** The page's workspace; null keeps every read off. */
  scope: CoreScope | null;
  /** 放大 and 隐藏右栏 (the shell's `usePanel`). */
  panel: { max: boolean; toggleMax(): void; hide(): void };
  /** Null: the page has no draft to quote into (Decide); its file pages draw no quote button. */
  quotes: AuxQuotes | null;
  /** A 任务图 / 架构图 tab's or a node page's content, laid out by the page for that tab, in whichever pane shows it;
   * `share` is the pane's part of the area's width. */
  content?: ((key: AuxTabKey, pane: { share: number }) => AuxTabContent) | undefined;
  /** The map the big pane beside the conversation shows (Main): a pane whose open tab it is shows its next tab instead,
   * until the person picks that map's tab there; once the big pane closes the map is back (polish 121-178 package 3). */
  yieldTo?: AuxTabKey | null | undefined;
};

const NO_LINE_DIFF = '这个文件没有逐行内容：二进制或不是 UTF-8 文本、超过 1 MiB，或改动超过 1000 行';

const paneName = (slot: number) => '窗格 ' + String(slot + 1);

/** A folded pane's icon on the right strip: its open tab's (the tab's own icon on the strip). */
const iconOf = (key: AuxTabKey | null): IconName => (key === null ? 'panel' : tabIconOf(key));

/**
 * The pane area with its reads and writes (layout 121-176): the panes on screen in the layout's grid (as many as the
 * shell has room for), each with its own tab strip and open tab (only the open tabs read, §2.4 step 7), and the others,
 * folded or without room, on the right strip with what their open tab has waiting, from reads already made.
 */
export function AuxPanelContainer({ aux, scope, panel, quotes, content, yieldTo = null }: AuxPanelContainerProps) {
  const scale = useUiScale();
  const [splitsOf, setSplits] = usePaneSplits();
  const dragged = useRef<AuxTabKey | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const { panes } = aux;
  const { layout, slots, roomless } = usePaneArea();
  const off = Array.from({ length: panes.cells }, (_, slot) => slot).filter((slot) => !slots.includes(slot));
  const multi = slots.length > 1;
  const splits = layout === null ? [] : splitsOf(layout);
  const tabsOf = (current: AuxTabKey | null): AuxTabView[] =>
    auxTabsOf({ current: current ?? '', tools: aux.tools, pages: aux.pages, extra: aux.extra, dirty: (p) => aux.drafts[p] !== undefined });
  /* the right strip's Diff count: the changed files already read, the node review's filter applied */
  const peek = useWorkspaceChanges(off.some((slot) => panes.currentIn(slot) === 'diff') ? scope : null, { peek: true });
  const changed = (peek.diff?.rows ?? []).filter((row) => aux.only === null || aux.only.includes(row.path)).length;
  /* Lead 12-02: a fold, a pane back or 关闭窗格 takes away the control that did it; the focus goes to the new state's
     own: the folded pane's icon on the right strip, the pane back's open tab, after 关闭窗格 the first pane's (never the
     body, nor the centre's divider left with nothing to move). */
  const [folds] = usePaneFolds();
  const was = useRef({ folds, slots, cells: panes.cells });
  useEffect(() => {
    const before = was.current;
    was.current = { folds, slots, cells: panes.cells };
    const at = document.activeElement;
    if (at !== document.body && at?.getAttribute('aria-hidden') !== 'true') return;
    const folded = folds.find((slot) => !before.folds.includes(slot));
    const tabIn = (slot: number | undefined) =>
      document.querySelectorAll('.panes > .pane')[slots.indexOf(slot ?? -1)]?.querySelector('[aria-selected="true"]');
    const to = panes.cells !== before.cells ? tabIn(slots[0])
      : folded !== undefined ? document.querySelectorAll('.pane-strip button')[off.indexOf(folded)]
      : before.slots.includes(panes.focus) ? null : tabIn(panes.focus);
    if (to instanceof HTMLElement) to.focus();
  }, [folds, slots, panes.cells, panes.focus]);

  /* the big pane's map gives way in its pane until the person picks it there (a new big pane asks again) */
  const [kept, setKept] = useState<{ to: AuxTabKey | null; picked: boolean }>({ to: yieldTo, picked: false });
  if (kept.to !== yieldTo) setKept({ to: yieldTo, picked: false });
  const shownIn = (slot: number): AuxTabKey | null => {
    const cur = panes.currentIn(slot);
    return cur === null || cur !== yieldTo || kept.picked ? cur : panes.tabsIn(slot).find((key) => key !== yieldTo) ?? cur;
  };
  const pick = (key: AuxTabKey) => { if (key === yieldTo) setKept({ to: yieldTo, picked: true }); aux.pick(key); };

  const cells = layout === null ? null : slots.map((slot, cell) => {
    const cur = shownIn(slot);
    const tabs = tabsOf(cur).filter((tab) => panes.slotOf(tab.key) === slot);
    const curName = tabs.find((tab) => tab.on)?.name ?? '';
    return (
      <Pane key={slot} cell={paneCellOf(layout, cell)} label={multi ? paneName(slot) : null} focused={multi && slot === panes.focus}
        dropping={dropAt === slot}
        on={{
          focus: () => aux.focusPane(slot),
          dragOver: (event) => {
            const key = dragged.current;
            if (key === null || panes.slotOf(key) === slot) return;
            event.preventDefault();
            setDropAt(slot);
          },
          dragLeave: () => setDropAt((at) => (at === slot ? null : at)),
          drop: (event) => {
            const key = dragged.current;
            event.preventDefault();
            dragged.current = null;
            setDropAt(null);
            if (key !== null && panes.slotOf(key) !== slot) aux.move(key, slot);
          },
        }}>
        <PaneBody aux={aux} scope={scope} quotes={quotes} cur={cur} content={content} share={paneShareOf(layout, splits, cell)} strip={{
          tabs, newItems: newTabItemsOf(aux.tools), maxed: panel.max, quotesWhileMax: quotes?.total ?? 0,
          area: slot === slots[PANE_TOP_RIGHT[layout]] ? { layout: <LayoutMenu value={panes.layout} onPick={aux.chooseLayout} /> } : null,
          moves: multi && cur !== null
            ? slots.filter((other) => other !== slot).map((other) => ({ label: '把「' + curName + '」移到' + paneName(other), go: () => aux.move(cur, other) }))
            : undefined,
          drag: multi ? { start: (key) => { dragged.current = key; }, end: () => { dragged.current = null; setDropAt(null); } } : undefined,
          closePane: multi ? {
            label: '关闭' + paneName(slot), title: '关闭' + paneName(slot) + '：它的页签并进剩下的第一个窗格', go: () => aux.closePane(slot),
          } : undefined,
          on: {
            pick, close: aux.close, open: (key) => aux.openTool(key, slot),
            toggleMax: panel.toggleMax, hide: panel.hide, restoreFromMax: panel.toggleMax,
          },
        }} />
      </Pane>
    );
  });

  const all = tabsOf(null);
  return (
    <>
      {layout === null ? null : (
        <PaneGrid layout={layout} splits={splits} names={slots.map(paneName)} scale={scale} multi={multi}
          /* a line set back goes to its default alone; 三个并排's two lines bound each other, so they go back together */
          onSplit={(split, value) => setSplits(layout, value === null && layout === 'cols3' ? null
            : DEFAULT_SPLITS[layout].map((base, i) => (i === split ? value ?? base : splits[i] ?? base)))}
          onFold={(cell) => { const slot = slots[cell]; if (slot !== undefined) aux.fold([slot, ...roomless]); }}>
          {cells}
        </PaneGrid>
      )}
      {off.length > 0 ? (
        <PaneStrip items={off.map((slot) => {
          /* what the pane shows: the big pane's map has given way in it, so it comes back as the tab it showed */
          const cur = shownIn(slot);
          const name = all.find((tab) => tab.key === cur)?.name ?? '没有页签';
          const n = cur === 'diff' ? changed : cur !== null && isCommandTab(cur) ? aux.runningIn(cur) : 0;
          const names = panes.tabsIn(slot).map((key) => all.find((tab) => tab.key === key)?.name ?? key);
          return {
            slot, name: paneName(slot) + '：' + name, icon: iconOf(cur), count: n > 0 ? { text: String(n), warm: false } : null,
            tip: paneName(slot) + '：' + (names.length === 0 ? '没有页签' : names.join('、'))
              + (roomless.includes(slot) ? '。窗口放不下，点一下换进来' : '。已收起，点一下恢复'),
            restore: () => aux.unfold(slot),
          };
        })} />
      ) : null}
    </>
  );
}

/** One pane's strip and open tab: a map or a node page from the page, or 文件, a file page, 命令, Diff. */
function PaneBody({ aux, scope, quotes, cur, content, share, strip }: {
  aux: AuxState; scope: CoreScope | null; quotes: AuxQuotes | null; cur: AuxTabKey | null;
  content: AuxPanelContainerProps['content']; share: number; strip: AuxTabStripProps;
}) {
  const isMap = cur === 'task' || cur === 'arch';
  const isNode = cur !== null && aux.extra.some((x) => x.key === cur);
  const own = cur !== null && (isMap || isNode) ? content?.(cur, { share }) : undefined;
  return (
    <AuxPanel strip={strip} detail={own?.detail ?? null}>
      {isMap ? own?.map : null}
      {cur === 'files' ? <FilesBody aux={aux} scope={scope} /> : null}
      {cur !== null && cur.startsWith('f:') ? <FileBody key={cur} aux={aux} scope={scope} path={cur.slice(2)} quotes={quotes} /> : null}
      {cur !== null && isCommandTab(cur) ? <CommandsBody key={cur} tab={cur} aux={aux} scope={scope} /> : null}
      {cur === 'diff' ? <DiffBody aux={aux} scope={scope} /> : null}
      {cur === null ? <p className="pnote pane-empty">这个窗格没有页签：从 + 打开，或把别的窗格的页签拖到这里。</p> : null}
    </AuxPanel>
  );
}

function FilesBody({ aux, scope }: { aux: AuxState; scope: CoreScope | null }) {
  const changes = useWorkspaceChanges(scope);
  return (
    <FilesTab note={changesNoteOf(changes)} tree={changes.list?.tree ?? []} changed={changes.diff?.rows ?? []} dirs={aux.dirs}
      current={aux.current} on={{ toggleDir: aux.toggleDir, openFile: aux.openFile }} />
  );
}

function FileBody({ aux, scope, path, quotes }: { aux: AuxState; scope: CoreScope | null; path: string; quotes: AuxQuotes | null }) {
  const read = useFilePageRead(scope, path);
  const saveFile = useSaveFile(scope);
  const write = aux.writes[path] ?? {};
  /* Plan.dc.html saveEditedFile: the expected revision is the draft's base, or the disk's new digest for 仍然保存 */
  const save = async (file: AuxFilePage | null, overwrite: boolean) => {
    const draft = aux.drafts[path];
    if (file === null || draft === undefined || write.busy || (write.conflict && !overwrite)) return;
    aux.markWrite(path, { busy: true, conflict: write.conflict === true });
    const content = file.eol && !draft.endsWith('\n') ? draft + '\n' : draft;
    const outcome = await saveFile(path, content, overwrite ? file.digest : aux.versions[path] ?? file.digest);
    if (outcome.ok) { aux.saved(path, draft); aux.markWrite(path, {}); }
    else if (outcome.conflict) aux.markWrite(path, { conflict: true });
    else aux.markWrite(path, { conflict: write.conflict === true, error: outcome.text });
  };
  return (
    <FilePage path={path} file={read.file} readNote={read.note} draft={aux.drafts[path]} after={aux.after[path] ?? null} write={write}
      quoted={quotes?.ofFile(path) ?? 0}
      on={{
        edit: (text) => { if (read.file !== null) aux.edit(path, text, read.file.digest); },
        save: () => { void save(read.file, false); }, overwrite: () => { void save(read.file, true); },
        reload: () => { aux.reloaded(path); read.reread(); }, compare: () => aux.compare(path),
        dismiss: () => aux.markWrite(path, {}), quote: quotes?.add,
      }} />
  );
}

function CommandsBody({ tab, aux, scope }: { tab: AuxTabKey; aux: AuxState; scope: CoreScope | null }) {
  const boot = useBootstrap();
  const checks = useInstalledChecks(scope);
  /* this page's own handles, by check (121-147 Q6): only a start writes one; kept with the panes' state */
  const runs = aux.runsOf(tab);
  const allowed = scope !== null && (boot.data?.workspaces ?? []).some((w) => w.scope.projectId === scope.projectId
    && w.scope.workspaceId === scope.workspaceId && w.commandsAllowed === true);
  return (
    <CommandsTab note={commandNoteOf({ error: checks.error, rows: checks.rows === null ? null : checks.rows.length, allowed })}>
      {(checks.rows ?? []).map((row) => (
        <CommandBody key={row.checkId} row={row} scope={scope} allowed={allowed} commandId={runs[row.checkId] ?? null}
          started={(id) => aux.started(tab, row.checkId, id)} noted={aux.notePhase} />
      ))}
    </CommandsTab>
  );
}

function CommandBody({ row, scope, allowed, commandId, started, noted }: {
  row: InstalledCheck; scope: CoreScope | null; allowed: boolean; commandId: string | null; started(id: string): void;
  noted(commandId: string, phase: ReturnType<typeof useCommandRun>['view']['phase']): void;
}) {
  const run = useCommandRun(scope, commandId);
  const writes = useCommandWrites(scope);
  const [local, setLocal] = useState<CommandRowLocal>({ shown: false, starting: false, stopping: false, error: '' });
  const patch = (p: Partial<CommandRowLocal>) => setLocal((l) => ({ ...l, ...p }));
  const view = commandRowViewOf(row, run.view, { ...local, error: local.error || run.error }, allowed);
  const phase = run.view.phase;
  useEffect(() => { if (commandId !== null) noted(commandId, phase); }, [commandId, phase, noted]);
  return (
    <CommandRow row={view} on={{
      run: () => {
        if (local.starting) return;
        patch({ starting: true, error: '' });
        void writes.start(row).then((r) => {
          if (r.ok) { started(r.commandId); patch({ starting: false, shown: true }); } else patch({ starting: false, error: r.text });
        });
      },
      cancel: () => {
        if (commandId === null || local.stopping) return;
        patch({ stopping: true, error: '' });
        void writes.stop(commandId).then((r) => patch({ stopping: false, error: r.ok ? '' : r.text }));
      },
      toggle: () => patch({ shown: !local.shown }),
    }} />
  );
}

function DiffBody({ aux, scope }: { aux: AuxState; scope: CoreScope | null }) {
  const changes = useWorkspaceChanges(scope);
  const only = aux.only;
  /* a node review card's step: the filter is on the one `files/uncommitted` answer, not a second read (boot:4659-4664) */
  const rows = (changes.diff?.rows ?? []).filter((r) => only === null || only.includes(r.path));
  const row = rows.find((r) => r.path === aux.diffPath) ?? rows[0] ?? null;
  const view = useDiffView(scope, aux.cmp === null ? row : null, changes.diff?.files ?? null);
  const cmpRead = useFilePageRead(scope, aux.cmp);
  const on = { pick: aux.pickDiff, backToGit: aux.backToGit, openFile: aux.openFile };
  const name = (path: string) => path.split('/').pop();
  if (aux.cmp !== null) {
    /* 比较: the disk's latest read ↔ the draft (a draft keeps the file's final newline when it is saved) */
    const file = cmpRead.file;
    const draft = file === null ? '' : aux.drafts[aux.cmp] ?? file.content;
    const hunks = file === null ? [] : auxDiffHunksOf(file.content, file.eol && !draft.endsWith('\n') ? draft + '\n' : draft);
    const note = file === null ? '' : hunks === null ? NO_LINE_DIFF : hunks.length === 0 ? '逐行看没有差别（可能只差文件开头的 BOM，或文件刚又改回去了）' : '';
    return <DiffTab files={rows} picked={null} head={'磁盘上的版本 ↔ 你的草稿 · ' + aux.cmp} comparing openPath={null}
      rows={hunks === null ? [] : diffRowsOf(hunks, true)} note={note} on={on} />;
  }
  const head = row === null ? '' : 'Git（HEAD）↔ 工作区 · ' + name(row.path) + (row.added === null ? '' : ' · +' + row.added + ' −' + row.deleted);
  const checked = checkedNoteOf(changes);
  /* READS-3: a failed read writes its text here; a row whose read is on its way shows no old rows or note */
  let note = '';
  let lines = view !== null && view.path === row?.path && view.hunks !== null ? diffRowsOf(view.hunks, false) : [];
  if (changes.error !== null || row === null) note = emptyDiffNoteOf(changes);
  else if (view !== null && view.hunks !== null) note = view.note === '' ? checked.replace(/^ · /, '') : checked === '' ? view.note : view.note + checked;
  else if (view !== null) note = view.note + checked;
  if (changes.error !== null) lines = [];
  return <DiffTab files={rows} picked={aux.diffPath} head={head} comparing={false} openPath={row?.path ?? null} rows={lines} note={note} on={on} />;
}
