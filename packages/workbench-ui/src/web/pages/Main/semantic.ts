/**
 * The architecture map's semantic layer read (boot `readSemanticPages` :5314-5354): every page of the project's
 * semantic links (100 a page) and flows (50 a page), at most 100 pages each. One route failing is that block's text;
 * running past 100 pages is the cap. Only read while 语义联系 is on.
 */
import type { CoreRouteSuffix, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, RouteError, type HostClient } from '../../api/client.js';
import { logReadError, pageTextOf } from '../../api/error-text.js';
import type { ArchFlowRow, ArchSemanticEnd, ArchSemanticRead } from '../../view-model/arch-overview.js';
import { relPath, type NodePos } from '../../maps/positions.js';
import type { MapRow } from '../../maps/rows.js';

/** The words when the read failed without a Host answer (arch-overview's `SEMANTIC_CHECK_FAIL_WORD.network`). */
const NETWORK = '连不上平台（网络断了，或平台没在运行）';

async function everyPage<T>(client: HostClient, scope: CoreScope, route: CoreRouteSuffix, limit: number, signal: AbortSignal): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page: { items: T[]; next?: string | null } = readyValue(await client.post(route, scope, { scope: { kind: 'project' }, cursor, limit }, signal), route);
    items.push(...page.items);
    cursor = page.next ?? null;
    if (cursor === null) return items;
  }
  throw new RouteError(route, 'pagination_limit', 'over 100 pages');
}

export async function readSemanticPages(client: HostClient, scope: CoreScope, signal: AbortSignal): Promise<ArchSemanticRead> {
  const out: ArchSemanticRead = { links: null, flows: null, linkError: '', flowError: '', linkCap: false, flowCap: false };
  const textOf = (error: unknown) => (error instanceof RouteError ? pageTextOf(error) : NETWORK);
  const [links, flows] = await Promise.allSettled([
    everyPage<NonNullable<ArchSemanticRead['links']>[number]>(client, scope, 'architecture/semantic-links', 100, signal),
    everyPage<NonNullable<ArchSemanticRead['flows']>[number]>(client, scope, 'architecture/semantic-flows', 50, signal),
  ]);
  if (links.status === 'fulfilled') out.links = links.value;
  else {
    logReadError(links.reason);
    if (links.reason instanceof RouteError && links.reason.code === 'pagination_limit') out.linkCap = true;
    else out.linkError = textOf(links.reason);
  }
  if (flows.status === 'fulfilled') out.flows = flows.value;
  else {
    logReadError(flows.reason);
    if (flows.reason instanceof RouteError && flows.reason.code === 'pagination_limit') out.flowCap = true;
    else out.flowError = textOf(flows.reason);
  }
  return out;
}

export type FlowMarks = {
  /** The rows to draw: a row a step ends on is lit and carries its 第 n 步; every other row is dimmed. */
  rows: MapRow[];
  /** `semOf`: each lit row's 第 n 步 marks. */
  marks: ReadonlyMap<string, string>;
  arcs: Array<{ d: string; head: string; cls: string }>;
  /** The steps that are drawn without a line (Main `semMarkRows`' notes). */
  notes: string[];
};

const endName = (end: ArchSemanticEnd | null) => (end === null ? '?' : end.moduleName || end.moduleId || end.path.split('/').pop() || '?');

/**
 * The chosen flow on the architecture map (B9-M3, Main `semMarkRows`): each step's two ends find their row (the
 * receipt's module first, then the deepest drawn folder of its path); a step between two rows is an arc, a step inside
 * one row says so on it, a step with an end in a compact square or no longer current is a note.
 */
export function flowMarks(rows: readonly MapRow[], flow: ArchFlowRow, pos: ReadonlyMap<string, NodePos>, outline: boolean): FlowMarks {
  const rowOf = new Map<string, MapRow>();
  for (const row of rows) {
    if (row.kind === 'fold') continue;
    const path = (row.node.source as { path?: string }).path;
    if (path) rowOf.set(path, row);
    rowOf.set(row.node.id, row);
  }
  const rowFor = (end: ArchSemanticEnd | null): MapRow | null => {
    if (end === null) return null;
    if (end.moduleId) { const byId = rowOf.get(end.moduleId); if (byId !== undefined) return byId; }
    for (let at = end.path; at !== ''; at = at.includes('/') ? at.slice(0, at.lastIndexOf('/')) : '') {
      const found = rowOf.get(at);
      if (found !== undefined) return found;
    }
    return null;
  };
  const marks = new Map<string, string[]>();
  const mark = (row: MapRow | null, text: string) => { if (row !== null) marks.set(row.id, [...(marks.get(row.id) ?? []), text]); };
  const arcs: FlowMarks['arcs'] = [];
  const notes: string[] = [];
  for (const step of flow.steps) {
    const n = String(step.n);
    if (step.problem === 'not_current') { notes.push('第 ' + n + ' 步不在了'); continue; }
    const from = rowFor(step.from);
    const to = rowFor(step.to);
    if (from === null || to === null) {
      notes.push('第 ' + n + ' 步有一头收在小格子里（' + endName(from === null ? step.from : step.to) + '），没画线');
      mark(from, '第 ' + n + ' 步');
      mark(to, '第 ' + n + ' 步');
      continue;
    }
    if (from.id === to.id) { mark(from, '第 ' + n + ' 步（在模块内部）'); continue; }
    mark(from, '第 ' + n + ' 步');
    mark(to, '第 ' + n + ' 步');
    const a = pos.get(from.id);
    const b = pos.get(to.id);
    if (a === undefined || b === undefined) continue;
    arcs.push({ ...relPath(a, b, outline), cls: ' lit' + (step.item?.standing === 'ineligible' ? ' is-inelig' : '') });
  }
  return {
    rows: rows.map((row) => ({ ...row, cls: marks.has(row.id) ? row.cls.replace(/ dim\b/g, '') : / dim\b/.test(row.cls) ? row.cls : row.cls + ' dim' })),
    marks: new Map([...marks].map(([id, list]) => [id, list.join(' · ')])), arcs, notes,
  };
}
