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

function normalizeScopeKey(workspaceRoot?: string): string {
  return workspaceRoot ? resolve(workspaceRoot) : '';
}

function recordKey(workspaceRoot: string | undefined, runId: string): string {
  return `${normalizeScopeKey(workspaceRoot)}\0${runId}`;
}

function reviewDirFor(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), '.workbench', 'local', 'unknown-call-reviews');
}

function reviewPathFor(workspaceRoot: string, runId: string): string {
  return join(reviewDirFor(workspaceRoot), `${sanitizeFileSegment(runId)}.json`);
}

function tryReadReviewFile(filePath: string, expectedWorkspaceRoot: string): UnknownCallReviewRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<UnknownCallReviewRecord>;
    if (!parsed || typeof parsed.runId !== 'string' || typeof parsed.ticketId !== 'string') {
      return null;
    }
    const canonicalRoot = resolve(expectedWorkspaceRoot);
    return {
      runId: parsed.runId,
      ticketId: parsed.ticketId,
      ...(typeof parsed.repoKey === 'string' ? { repoKey: parsed.repoKey } : {}),
      ...(typeof parsed.epicId === 'string' ? { epicId: parsed.epicId } : {}),
      ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
      // 始终以真实扫描目录作为 workspaceRoot，不采信磁盘文件里可伪造的声明值。
      workspaceRoot: canonicalRoot,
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
 * - 运行期缓存严格按 `(workspaceRoot, runId)` 隔离，防止多工作区串号；
 * - 磁盘 `.workbench/local/unknown-call-reviews/<runId>.json` 作为工作区派生视图，与 `workbench_gate_runs.evidence_json` 权威状态同步。
 */
export class UnknownCallReviewStore {
  private readonly records = new Map<string, UnknownCallReviewRecord>();

  /** 将权威记录同步写入内存索引与工作区派生 JSON 文件。 */
  syncRecord(record: UnknownCallReviewRecord): void {
    const canonicalRoot = record.workspaceRoot ? resolve(record.workspaceRoot) : undefined;
    const normalized: UnknownCallReviewRecord = canonicalRoot
      ? { ...record, workspaceRoot: canonicalRoot }
      : { ...record };
    this.records.set(recordKey(canonicalRoot, normalized.runId), normalized);
    if (!canonicalRoot) return;
    try {
      const dir = reviewDirFor(canonicalRoot);
      mkdirSync(dir, { recursive: true });
      writeFileSync(reviewPathFor(canonicalRoot, normalized.runId), JSON.stringify(normalized, null, 2), 'utf8');
    } catch {
      // 只读沙箱或瞬时 IO 故障时仅更新内存，权威状态由 SQLite evidence_json 保障。
    }
  }

  private persist(record: UnknownCallReviewRecord): void {
    this.syncRecord(record);
  }

  private loadFromDisk(workspaceRoot?: string): void {
    if (!workspaceRoot) return;
    const canonicalRoot = resolve(workspaceRoot);
    const dir = reviewDirFor(canonicalRoot);
    if (!existsSync(dir)) return;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = tryReadReviewFile(join(dir, name), canonicalRoot);
      if (!rec) continue;
      const key = recordKey(canonicalRoot, rec.runId);
      const existing = this.records.get(key);
      if (!existing || rec.updatedAt > existing.updatedAt) {
        this.records.set(key, rec);
      }
    }
  }

  openOrUpdate(input: OpenUnknownCallReviewInput): UnknownCallReviewRecord {
    const now = new Date().toISOString();
    const canonicalRoot = input.workspaceRoot ? resolve(input.workspaceRoot) : undefined;
    const existing = this.get(input.runId, canonicalRoot);
    const observations = [...(input.observations ?? existing?.observations ?? [])];
    const effRoot = canonicalRoot ?? existing?.workspaceRoot;
    const next: UnknownCallReviewRecord = {
      runId: input.runId,
      ticketId: input.ticketId,
      ...(input.repoKey ?? existing?.repoKey ? { repoKey: input.repoKey ?? existing?.repoKey } : {}),
      ...(input.epicId ?? existing?.epicId ? { epicId: input.epicId ?? existing?.epicId } : {}),
      ...(input.nodeId ?? existing?.nodeId ? { nodeId: input.nodeId ?? existing?.nodeId } : {}),
      ...(effRoot ? { workspaceRoot: effRoot } : {}),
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
    const canonicalRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
    if (canonicalRoot) {
      const scoped = this.records.get(recordKey(canonicalRoot, runId));
      if (scoped) return scoped;
      const fromDisk = tryReadReviewFile(reviewPathFor(canonicalRoot, runId), canonicalRoot);
      if (fromDisk) {
        this.records.set(recordKey(canonicalRoot, runId), fromDisk);
        return fromDisk;
      }
      return null;
    }
    const globalHit = this.records.get(recordKey(undefined, runId));
    if (globalHit) return globalHit;
    for (const rec of this.records.values()) {
      if (rec.runId === runId) return rec;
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
    const canonicalRoot = filter.workspaceRoot ? resolve(filter.workspaceRoot) : undefined;
    this.loadFromDisk(canonicalRoot);
    return [...this.records.values()]
      .filter(rec => {
        if (canonicalRoot && (!rec.workspaceRoot || resolve(rec.workspaceRoot) !== canonicalRoot)) return false;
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
