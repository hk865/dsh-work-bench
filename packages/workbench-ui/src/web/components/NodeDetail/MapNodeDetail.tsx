import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { UncommittedFilesV1 } from '@dsh-workbench/workbench-contracts/workspace-files';
import { useCoreQuery } from '../../api/hooks.js';
import type { WorkbenchPageName } from '../../api/query-keys.js';
import { archSquare, taskSquare } from '../../maps/squares.js';
import { sqClassOf } from '../../maps/state.js';
import { crumbsOf, type MapTree } from '../../maps/tree.js';
import { auxChangedRowsOf, auxFileListOf, auxTaskDetailOf, type GoalsTaskNode } from '../../view-model/aux-panel.js';
import type { MapLook, MapPin } from '../MapThumb/map-card.js';
import { detailFileOf, NodeDetail, type NodeDetailAct, type NodeDetailProps } from './NodeDetail.js';
import { FileExternalSymbolsBody, useFileExternalSymbols } from './FileExternalSymbols.js';
import { archTreeDetail, taskTreeDetail, withReadDetail, type DetailBase, type DetailOn } from './node-views.js';
import { useNodeDetail } from './read.js';

type Kind = MapPin['kind'];

export type MapNodeDetailProps = {
  /** The page whose read this is (the query key's page). */
  page: WorkbenchPageName;
  scope: CoreScope | null;
  kind: Kind;
  id: string;
  /** The task tree: a task's detail, and the names of an architecture node's tasks. */
  tasks: MapTree | null;
  arch?: MapTree | null | undefined;
  /** The Goal of the task tree: its display (the root's square and word), its `tasks/query` graph for the read, and its
   * whole objective (the root's 目标原文). */
  goal: { id: string; look: MapLook; graph: unknown; objective?: string | undefined } | null;
  /** Under a map: the node drawn at the top (进入这一层 is offered below it), the pins, and whether this is the
   * selection (only a selected task is read, READS-11; a pinned one shows its tree detail). Null: a node page. */
  map: { root: string; pins: readonly MapPin[]; selected: boolean } | null;
  /** The page's own first actions for this detail (Main: 在对话里问; Decide: 打开决定卡). */
  lead?: ((det: DetailBase) => readonly NodeDetailAct[]) | undefined;
  /** Folds the detail to its head line (Main's map, polish 121-178 package 3). */
  fold?: NodeDetailProps['fold'];

  on: {
    select(kind: Kind, id: string): void; relOver(id: string | null): void;
    openFile(path: string): void; openDir(path: string): void; openDiff(path: string): void;
    enter(kind: Kind, id: string): void; tab(kind: Kind, id: string, name: string): void;
    pin(kind: Kind, id: string): void; unpin(kind: Kind, id: string): void; close(): void;
  };
};

/** The file listing and the changed files the 文件 and Diff tabs already read; nothing is read for the detail. */
function useKnownFiles(scope: CoreScope | null) {
  const list = useCoreQuery<{ paths: string[] }>(scope, 'files/list', { prefix: '' }, { enabled: false });
  const first = list.data?.paths.slice(0, 100) ?? [];
  const workspace = scope === null ? null : { aggregateType: 'Workspace', projectId: scope.projectId, workspaceId: scope.workspaceId };
  const changed = useCoreQuery<UncommittedFilesV1>(scope, 'files/uncommitted', { workspace, paths: first }, { enabled: false });
  return useMemo(() => {
    const known = list.data === undefined ? null : auxFileListOf(list.data.paths);
    return {
      listing: known === null ? null : { files: new Set(known.paths), dirs: new Set(known.dirs) },
      changed: new Set(auxChangedRowsOf(changed.data ?? null).map((row) => row.path)),
    };
  }, [list.data, changed.data]);
}

/**
 * The node detail of the right panel's maps (Main = Decide, `auxRenderVals`'s `detVals`): the tree's detail, a selected
 * task's `graph/detail` read laid over it, then the actions — the page's own, 打开文件 (a listed architecture file),
 * 进入这一层 (a group below the drawn root), 新标签打开 and 固定 under a map — and the other pins of this map.
 */
export function MapNodeDetail(p: MapNodeDetailProps) {
  const files = useKnownFiles(p.scope);
  const tree = p.kind === 'task' ? p.tasks : p.arch ?? null;
  const n = tree?.byId.get(p.id);
  const reads = p.kind === 'task' && p.map?.selected === true && n?.kind === 'task' && p.goal !== null;
  const read = useNodeDetail(p.page, p.scope, p.goal?.id ?? null, reads ? p.goal?.graph : null, reads ? p.id : null, n?.st ?? '');
  const path = ((n?.source as { path?: string } | undefined)?.path ?? '').trim();
  const isArchFile = p.kind === 'arch' && n?.kind === 'file' && path !== '';
  const extSymQ = useFileExternalSymbols(isArchFile ? p.scope : null, isArchFile ? path : null);
  if (tree === null || tree === undefined || n === undefined) return null;
  const look = p.goal?.look ?? { st: 'pending', word: '状态未读' };
  const on: DetailOn = {
    select: p.on.select, relOver: p.on.relOver,
    file: (filePath) => detailFileOf(filePath, files.listing, files.changed.has(filePath), { file: p.on.openFile, dir: p.on.openDir, diff: p.on.openDiff }),
  };
  let base = p.kind === 'task' ? taskTreeDetail(tree, p.id, look, on) : archTreeDetail(tree, p.tasks, p.id, on);
  if (base === null) return null;
  const tasks = p.tasks;
  if (read !== null && tasks !== null) {
    base = withReadDetail(base, auxTaskDetailOf(read, tasks.root.source as GoalsTaskNode,
      (tid) => crumbsOf(tasks, tid).map((c) => ({ id: c.id, name: c.name }))), on);
  }
  const { group, ...det } = base;
  const map = p.map;
  const pinned = map !== null && map.pins.some((x) => x.kind === p.kind && x.id === p.id);
  const acts: NodeDetailAct[] = [...(p.lead?.(base) ?? [])];
  if (isArchFile && files.listing?.files.has(path)) acts.push({ label: '打开文件', onGo: () => p.on.openFile(path) });
  if (map !== null) {
    if (group && p.id !== map.root) acts.push({ label: '进入这一层', onGo: () => p.on.enter(p.kind, p.id) });
    acts.push({ label: '新标签打开', onGo: () => p.on.tab(p.kind, p.id, n.name) });
    acts.push(pinned ? { label: '取消固定', onGo: () => p.on.unpin(p.kind, p.id) } : { label: '固定', onGo: () => p.on.pin(p.kind, p.id) });
  }
  const pins = map === null ? [] : map.pins.filter((x) => x.kind === p.kind && x.id !== p.id && tree.byId.has(x.id)).map((x) => {
    const m = tree.byId.get(x.id)!;
    const sq = m.kids.length > 0 ? (p.kind === 'task' ? taskSquare(m, 'collapsed', look.st) : archSquare(m, 'collapsed')) : sqClassOf(m.st);
    return { name: m.name, sq: 'sq z8 ' + sq, onGo: () => p.on.select(p.kind, x.id) };
  });
  const extSections = isArchFile
    ? [
        {
          title: '被外部引用的符号',
          count: extSymQ.data?.symbols.length ?? 0,
          body: (
            <FileExternalSymbolsBody
              data={extSymQ.data}
              loading={extSymQ.isLoading}
              error={extSymQ.error}
              onOpenFile={p.on.openFile}
            />
          ),
        },
      ]
    : undefined;
  return <NodeDetail {...det} sections={extSections} acts={acts} pins={pins} pinned={pinned} page={map === null} onClose={map === null ? undefined : p.on.close} fold={p.fold}
    goalText={n.kind === 'goal' ? p.goal?.objective : undefined} />;
}
