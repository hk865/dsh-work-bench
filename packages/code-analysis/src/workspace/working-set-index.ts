import {
  DEFAULT_MAX_RECORD_BYTES,
  type CodeFileIndexRecord,
  type CodeIndexLanguage,
} from './code-index-store.js';

export interface WorkingSetCodeIndexOptions {
  maxBytes?: number;
  maxEntries?: number;
  maxRecordBytes?: number;
}

type CacheEntry = {
  record: CodeFileIndexRecord;
  accountedBytes: number;
};

const ENTRY_OVERHEAD_BYTES = 256;

function cacheKey(repoKey: string, scopeId: string, path: string): string {
  return `${repoKey}\0${scopeId}\0${path}`;
}

/**
 * Bounded per-process Working-Set LRU cache of verified single-file code skeletons.
 * Never evicts into unbounded heap or fails queries on budget overflow (`over_budget` skips caching cleanly).
 */
export class WorkingSetCodeIndex {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly maxRecordBytes: number;

  private readonly entries = new Map<string, CacheEntry>();
  private accountedBytes = 0;
  private evictions = 0;

  constructor(options: WorkingSetCodeIndexOptions = {}) {
    this.maxBytes = Math.max(0, options.maxBytes ?? 16 * 1024 * 1024);
    this.maxEntries = Math.max(0, options.maxEntries ?? 10_000);
    this.maxRecordBytes = Math.max(0, options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES);
  }

  getMatching(
    repoKey: string,
    scopeId: string,
    path: string,
    match: {
      language: CodeIndexLanguage;
      blobAlgo: 'raw-sha256';
      blobSha: string;
      parserKey: string;
    },
  ): CodeFileIndexRecord | null {
    if (this.maxBytes === 0 || this.maxEntries === 0) return null;
    const key = cacheKey(repoKey, scopeId, path);
    const hit = this.entries.get(key);
    if (!hit) return null;

    const r = hit.record;
    if (
      r.language !== match.language
      || r.blobAlgo !== match.blobAlgo
      || r.blobSha !== match.blobSha
      || r.parserKey !== match.parserKey
    ) {
      return null;
    }

    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return r;
  }

  put(record: CodeFileIndexRecord, precomputedPayloadBytes?: number): { stored: boolean; evicted: number; reason?: string } {
    if (this.maxBytes === 0 || this.maxEntries === 0) {
      return { stored: false, evicted: 0, reason: 'disabled' };
    }
    const payloadBytes = precomputedPayloadBytes ?? Buffer.byteLength(JSON.stringify(record.facts), 'utf8');
    if (payloadBytes > this.maxRecordBytes) {
      return { stored: false, evicted: 0, reason: 'over_budget' };
    }
    const entryBytes = payloadBytes + ENTRY_OVERHEAD_BYTES + Buffer.byteLength(record.path, 'utf8');
    if (entryBytes > this.maxBytes) {
      return { stored: false, evicted: 0, reason: 'over_budget' };
    }

    const key = cacheKey(record.repoKey, record.scopeId, record.path);
    const existing = this.entries.get(key);
    if (existing) {
      this.accountedBytes -= existing.accountedBytes;
      this.entries.delete(key);
    }

    let evicted = 0;
    while (
      this.entries.size > 0
      && (this.accountedBytes + entryBytes > this.maxBytes || this.entries.size >= this.maxEntries)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.accountedBytes -= oldest.accountedBytes;
      }
      this.evictions += 1;
      evicted += 1;
    }

    this.entries.set(key, { record, accountedBytes: entryBytes });
    this.accountedBytes += entryBytes;
    return { stored: true, evicted };
  }

  invalidatePath(repoKey: string, scopeId: string, path: string): boolean {
    const key = cacheKey(repoKey, scopeId, path);
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.accountedBytes -= existing.accountedBytes;
    return this.entries.delete(key);
  }

  /** 按工作区清除内存缓存条目，避免 bash 修改波及其他已缓存仓库。 */
  invalidateRepo(repoKey: string): number {
    const prefix = `${repoKey}\0`;
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (key.startsWith(prefix)) {
        this.accountedBytes -= entry.accountedBytes;
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.accountedBytes = 0;
  }

  stats(): { entries: number; accountedBytes: number; maxBytes: number; evictions: number } {
    return {
      entries: this.entries.size,
      accountedBytes: this.accountedBytes,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
    };
  }
}
