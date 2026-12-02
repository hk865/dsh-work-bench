import { randomUUID } from 'node:crypto';
import {
  createStandaloneSqlStore,
  ensureWorkbenchSchema,
  type WorkbenchSqlStore,
} from '@dsh-workbench/workbench-graph';

export type EpicStatus = 'draft' | 'awaiting_confirm' | 'active' | 'done' | 'cancelled';
export type EpicMode = 'plan_only' | 'execute';
export type EpicNodeStatus = 'pending' | 'ready' | 'active' | 'done' | 'failed' | 'blocked';

export interface EpicNodeInput {
  id: string;
  title: string;
  description?: string;
  moduleId?: string;
  dependsOn?: readonly string[];
  status?: EpicNodeStatus;
  ticketId?: string | null;
}

export interface EpicDagNode {
  id: string;
  title: string;
  description?: string;
  moduleId?: string;
  dependsOn: string[];
  status: EpicNodeStatus;
  ticketId: string | null;
}

export interface EpicContract {
  id: string;
  moduleId: string;
  summary: string;
  paths?: string[];
}

export interface CreateEpicInput {
  repoKey: string;
  title: string;
  rootTicketId?: string | null;
  nodes: readonly EpicNodeInput[];
  contracts?: readonly EpicContract[];
  mode?: EpicMode;
}

export interface EpicRecord {
  id: string;
  repoKey: string;
  rootTicketId: string | null;
  title: string;
  status: EpicStatus;
  mode: EpicMode;
  nodes: EpicDagNode[];
  contracts: EpicContract[];
  createdAt: string;
  updatedAt: string;
}

interface RawEpicRow {
  id: string;
  repo_key: string;
  root_ticket_id: string | null;
  title: string;
  status: EpicStatus;
  mode: EpicMode;
  dag_json: string;
  contracts_json: string;
  created_at: string;
  updated_at: string;
}

const VALID_NODE_STATUSES = new Set<EpicNodeStatus>([
  'pending',
  'ready',
  'active',
  'done',
  'failed',
  'blocked',
]);

function validateDag(rawNodes: readonly EpicNodeInput[]): EpicDagNode[] {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    throw new Error('Epic DAG must include at least one node');
  }

  const normalized: EpicDagNode[] = [];
  const idSet = new Set<string>();

  for (const raw of rawNodes) {
    const id = raw.id?.trim();
    const title = raw.title?.trim();
    if (!id) throw new Error('Epic node id must be a non-empty string');
    if (!title) throw new Error(`Epic node "${id}" must have a non-empty title`);
    if (idSet.has(id)) throw new Error(`Duplicate epic node id: ${id}`);
    idSet.add(id);

    const status: EpicNodeStatus = raw.status ?? 'pending';
    if (!VALID_NODE_STATUSES.has(status)) {
      throw new Error(`Invalid node status "${String(status)}" for node "${id}"`);
    }

    normalized.push({
      id,
      title,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
      ...(raw.moduleId !== undefined ? { moduleId: raw.moduleId } : {}),
      dependsOn: [...new Set<string>(raw.dependsOn ?? [])],
      status,
      ticketId: raw.ticketId ?? null,
    });
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of normalized) {
    indegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of normalized) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        throw new Error(`Epic DAG contains a self-dependency on node "${node.id}"`);
      }
      if (!idSet.has(dep)) {
        throw new Error(`Epic node "${node.id}" depends on missing node "${dep}"`);
      }
      indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
      dependents.get(dep)!.push(node.id);
    }
  }

  // Kahn topological sort to reject any cycle deterministically.
  const queue: string[] = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const nextId of dependents.get(current) ?? []) {
      const nextDeg = (indegree.get(nextId) ?? 0) - 1;
      indegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }

  if (visited !== normalized.length) {
    throw new Error('Epic DAG contains a dependency cycle');
  }

  return normalized;
}

function hydrateRow(row: RawEpicRow): EpicRecord {
  return {
    id: row.id,
    repoKey: row.repo_key,
    rootTicketId: row.root_ticket_id,
    title: row.title,
    status: row.status,
    mode: row.mode,
    nodes: JSON.parse(row.dag_json) as EpicDagNode[],
    contracts: JSON.parse(row.contracts_json) as EpicContract[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * M3 Epic DAG decomposition & `plan_only` -> `execute` lifecycle service backed by `workbench_epics`.
 */
export class EpicDagService {
  private readonly store: WorkbenchSqlStore;
  private readonly closeOwnedStore: (() => void) | null;

  constructor(store?: WorkbenchSqlStore) {
    if (store) {
      this.store = store;
      this.closeOwnedStore = null;
      ensureWorkbenchSchema(this.store);
    } else {
      const standalone = createStandaloneSqlStore(':memory:');
      this.store = standalone;
      this.closeOwnedStore = () => standalone.close();
    }
  }

  createEpic(input: CreateEpicInput): EpicRecord {
    const repoKey = input.repoKey.trim();
    const title = input.title.trim();
    if (!repoKey) throw new Error('repoKey must be a non-empty string');
    if (!title) throw new Error('title must be a non-empty string');

    const nodes = validateDag(input.nodes);
    const contracts = [...(input.contracts ?? [])];
    const mode: EpicMode = input.mode ?? 'plan_only';
    const status: EpicStatus = mode === 'execute' ? 'active' : 'awaiting_confirm';
    const id = `epic_${randomUUID()}`;
    const now = new Date().toISOString();

    this.store.atomic(() => {
      this.store.db
        .prepare(
          `INSERT INTO workbench_epics (id, repo_key, root_ticket_id, title, status, mode, dag_json, contracts_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          repoKey,
          input.rootTicketId ?? null,
          title,
          status,
          mode,
          JSON.stringify(nodes),
          JSON.stringify(contracts),
          now,
          now,
        );
    });

    return {
      id,
      repoKey,
      rootTicketId: input.rootTicketId ?? null,
      title,
      status,
      mode,
      nodes,
      contracts,
      createdAt: now,
      updatedAt: now,
    };
  }

  confirmEpic(epicId: string): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled' || existing.status === 'done') {
        throw new Error(`Cannot confirm epic "${epicId}" in status "${existing.status}"`);
      }
      if (existing.status === 'active' && existing.mode === 'execute') {
        return existing;
      }
      const now = new Date().toISOString();
      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, mode = ?, updated_at = ? WHERE id = ?')
        .run('active', 'execute', now, epicId);
      return {
        ...existing,
        status: 'active',
        mode: 'execute',
        updatedAt: now,
      };
    });
  }

  updateNodeStatus(
    epicId: string,
    nodeId: string,
    status: EpicNodeStatus,
    ticketId?: string | null,
  ): EpicRecord {
    if (!VALID_NODE_STATUSES.has(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') {
        throw new Error(`Cannot update cancelled epic: ${epicId}`);
      }

      let found = false;
      const updatedNodes = existing.nodes.map(node => {
        if (node.id !== nodeId) return node;
        found = true;
        return {
          ...node,
          status,
          ...(ticketId !== undefined ? { ticketId } : {}),
        };
      });
      if (!found) {
        throw new Error(`Node "${nodeId}" not found in epic "${epicId}"`);
      }

      const allDone = updatedNodes.every(node => node.status === 'done');
      const nextEpicStatus: EpicStatus = allDone
        ? 'done'
        : existing.status === 'done'
          ? 'active'
          : existing.status;
      const now = new Date().toISOString();

      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, dag_json = ?, updated_at = ? WHERE id = ?')
        .run(nextEpicStatus, JSON.stringify(updatedNodes), now, epicId);

      return {
        ...existing,
        status: nextEpicStatus,
        nodes: updatedNodes,
        updatedAt: now,
      };
    });
  }

  /** 返回上游依赖已全部 `done`、可以启动的 `pending` 节点（区别于 Worker 自报交付态 `ready`）。 */
  getRunnableNodes(epicId: string): EpicDagNode[] {
    const epic = this.getEpic(epicId);
    if (!epic) throw new Error(`Epic not found: ${epicId}`);
    if (epic.status === 'cancelled') return [];
    const byId = new Map(epic.nodes.map(node => [node.id, node]));
    return epic.nodes.filter(
      node =>
        node.status === 'pending'
        && node.dependsOn.every(depId => byId.get(depId)?.status === 'done'),
    );
  }

  /** 向后兼容保留方法，内部转发到 {@link getRunnableNodes}。 */
  getReadyNodes(epicId: string): EpicDagNode[] {
    return this.getRunnableNodes(epicId);
  }

  getEpic(epicId: string): EpicRecord | null {
    const row = this.store.db
      .prepare('SELECT * FROM workbench_epics WHERE id = ?')
      .get(epicId) as RawEpicRow | undefined;
    return row ? hydrateRow(row) : null;
  }

  listEpics(repoKey?: string): EpicRecord[] {
    const rows = (
      repoKey
        ? this.store.db
            .prepare('SELECT * FROM workbench_epics WHERE repo_key = ? ORDER BY updated_at DESC, id ASC')
            .all(repoKey)
        : this.store.db.prepare('SELECT * FROM workbench_epics ORDER BY updated_at DESC, id ASC').all()
    ) as unknown as RawEpicRow[];
    return rows.map(hydrateRow);
  }

  cancelEpic(epicId: string): EpicRecord {
    return this.store.atomic(() => {
      const existing = this.getEpic(epicId);
      if (!existing) throw new Error(`Epic not found: ${epicId}`);
      if (existing.status === 'cancelled') return existing;
      const now = new Date().toISOString();
      this.store.db
        .prepare('UPDATE workbench_epics SET status = ?, updated_at = ? WHERE id = ?')
        .run('cancelled', now, epicId);
      return {
        ...existing,
        status: 'cancelled',
        updatedAt: now,
      };
    });
  }

  close(): void {
    this.closeOwnedStore?.();
  }
}
