import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type UnknownCallReviewStatus = 'open' | 'held' | 'resolved';
export type UnknownCallReviewDecision = 'approve' | 'rework' | 'hold';

export interface UnknownCallReviewObservation {
  kind: string;
  toolName?: string;
  target?: string;
  summary: string;
}

export interface UnknownCallReviewRecord {
  runId: string;
  ticketId: string;
  repoKey?: string;
  epicId?: string;
  nodeId?: string;
  workspaceRoot?: string;
  status: UnknownCallReviewStatus;
  decision?: UnknownCallReviewDecision;
  reason?: string;
  resolvedBy?: string;
  observations: UnknownCallReviewObservation[];
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
}

export interface OpenUnknownCallReviewInput {
  runId: string;
  ticketId: string;
  repoKey?: string;
  epicId?: string;
  nodeId?: string;
  workspaceRoot?: string;
  reason?: string;
  observations?: readonly UnknownCallReviewObservation[];
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function reviewDirFor(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), '.workbench', 'local', 'unknown-call-reviews');
}

function reviewPathFor(workspaceRoot: string, runId: string): string {
  return join(reviewDirFor(workspaceRoot), `${sanitizeFileSegment(runId)}.json`);
}

function tryReadReviewFile(filePath: string): UnknownCallReviewRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<UnknownCallReviewRecord>;
    if (!parsed || typeof parsed.runId !== 'string' || typeof parsed.ticketId !== 'string') {
      return null;
    }
    return {
      runId: parsed.runId,
      ticketId: parsed.ticketId,
      ...(typeof parsed.repoKey === 'string' ? { repoKey: parsed.repoKey } : {}),
      ...(typeof parsed.epicId === 'string' ? { epicId: parsed.epicId } : {}),
      ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
      ...(typeof parsed.workspaceRoot === 'string' ? { workspaceRoot: parsed.workspaceRoot } : {}),
      status: parsed.status === 'held' || parsed.status === 'resolved' ? parsed.status : 'open',
      ...(parsed.decision ? { decision: parsed.decision } : {}),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(typeof parsed.resolvedBy === 'string' ? { resolvedBy: parsed.resolvedBy } : {}),
      observations: Array.isArray(parsed.observations) ? parsed.observations : [],
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      ...(parsed.resolvedAt !== undefined ? { resolvedAt: parsed.resolvedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 未知副作用复核持久化存储：
 * - 运行时保留内存索引并同步写入 `<workspaceRoot>/.workbench/local/unknown-call-reviews/<runId>.json`；
 * - 严格不新增 SQLite 表，保持 `workbench_gate_runs` schema v3 兼容。
 */
export class UnknownCallReviewStore {
  private readonly records = new Map<string, UnknownCallReviewRecord>();

  private persist(record: UnknownCallReviewRecord): void {
    this.records.set(record.runId, record);
    if (!record.workspaceRoot) return;
    try {
      const dir = reviewDirFor(record.workspaceRoot);
      mkdirSync(dir, { recursive: true });
      writeFileSync(reviewPathFor(record.workspaceRoot, record.runId), JSON.stringify(record, null, 2), 'utf8');
    } catch {
      // 只读沙箱或瞬时 IO 故障时退化为内存保存，不阻塞门禁落库。
    }
  }

  private loadFromDisk(workspaceRoot?: string): void {
    if (!workspaceRoot) return;
    const dir = reviewDirFor(workspaceRoot);
    if (!existsSync(dir)) return;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = tryReadReviewFile(join(dir, name));
      if (!rec) continue;
      const existing = this.records.get(rec.runId);
      if (!existing || rec.updatedAt > existing.updatedAt) {
        this.records.set(rec.runId, rec);
      }
    }
  }

  openOrUpdate(input: OpenUnknownCallReviewInput): UnknownCallReviewRecord {
    const now = new Date().toISOString();
    const existing = this.get(input.runId, input.workspaceRoot);
    const observations = [...(input.observations ?? existing?.observations ?? [])];
    const next: UnknownCallReviewRecord = {
      runId: input.runId,
      ticketId: input.ticketId,
      ...(input.repoKey ?? existing?.repoKey ? { repoKey: input.repoKey ?? existing?.repoKey } : {}),
      ...(input.epicId ?? existing?.epicId ? { epicId: input.epicId ?? existing?.epicId } : {}),
      ...(input.nodeId ?? existing?.nodeId ? { nodeId: input.nodeId ?? existing?.nodeId } : {}),
      ...(input.workspaceRoot ?? existing?.workspaceRoot ? { workspaceRoot: input.workspaceRoot ?? existing?.workspaceRoot } : {}),
      status: 'open',
      ...(input.reason ?? existing?.reason ? { reason: input.reason ?? existing?.reason } : {}),
      observations,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      resolvedAt: null,
    };
    this.persist(next);
    return next;
  }

  get(runId: string, workspaceRoot?: string): UnknownCallReviewRecord | null {
    const cached = this.records.get(runId);
    if (cached) return cached;
    if (workspaceRoot) {
      const fromDisk = tryReadReviewFile(reviewPathFor(workspaceRoot, runId));
      if (fromDisk) {
        this.records.set(runId, fromDisk);
        return fromDisk;
      }
    }
    return null;
  }

  list(filter: {
    status?: UnknownCallReviewStatus;
    ticketId?: string;
    epicId?: string;
    nodeId?: string;
    workspaceRoot?: string;
  } = {}): UnknownCallReviewRecord[] {
    this.loadFromDisk(filter.workspaceRoot);
    return [...this.records.values()]
      .filter(rec => {
        if (filter.status && rec.status !== filter.status) return false;
        if (filter.ticketId && rec.ticketId !== filter.ticketId) return false;
        if (filter.epicId && rec.epicId !== filter.epicId) return false;
        if (filter.nodeId && rec.nodeId !== filter.nodeId) return false;
        return true;
      })
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  hold(runId: string, opts: { reason?: string; resolvedBy?: string; workspaceRoot?: string } = {}): UnknownCallReviewRecord | null {
    const existing = this.get(runId, opts.workspaceRoot);
    if (!existing) return null;
    const now = new Date().toISOString();
    const next: UnknownCallReviewRecord = {
      ...existing,
      status: 'held',
      decision: 'hold',
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      ...(opts.resolvedBy !== undefined ? { resolvedBy: opts.resolvedBy } : {}),
      updatedAt: now,
      resolvedAt: null,
    };
    this.persist(next);
    return next;
  }

  releaseHold(runId: string, opts: { reason?: string; workspaceRoot?: string } = {}): UnknownCallReviewRecord | null {
    const existing = this.get(runId, opts.workspaceRoot);
    if (!existing) return null;
    const now = new Date().toISOString();
    const next: UnknownCallReviewRecord = {
      ...existing,
      status: existing.status === 'held' ? 'open' : existing.status,
      ...(existing.status === 'held' ? { decision: undefined } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      updatedAt: now,
    };
    if (next.decision === undefined) {
      delete next.decision;
    }
    this.persist(next);
    return next;
  }

  resolve(
    runId: string,
    opts: { decision: 'approve' | 'rework'; reason?: string; resolvedBy?: string; workspaceRoot?: string },
  ): UnknownCallReviewRecord | null {
    const existing = this.get(runId, opts.workspaceRoot);
    if (!existing) return null;
    const now = new Date().toISOString();
    const next: UnknownCallReviewRecord = {
      ...existing,
      status: 'resolved',
      decision: opts.decision,
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      ...(opts.resolvedBy !== undefined ? { resolvedBy: opts.resolvedBy } : {}),
      updatedAt: now,
      resolvedAt: now,
    };
    this.persist(next);
    return next;
  }

  hasBlockingReview(filter: { ticketId?: string; workspaceRoot?: string } = {}): boolean {
    return this.list(filter).some(r => r.status === 'open' || r.status === 'held');
  }
}
