/** 内置 SQLite 记忆检索：常规/空查询 SQL 分页，短词有界游标扫描，真实 FTS 故障直接传播。 */
import { createHash } from 'node:crypto';
import type { KnowledgeMemoryItem, KnowledgeMemoryQueryRequest, KnowledgeMemoryQueryResult, KnowledgeMemorySource, RoleKind } from './context-projection.js';
import { compareAscii, hasDecodeError, normalizeForFtsTrigram, parseMetaJson, unicodeCaseFold, unicodeFtsRequiresExactScan } from './note-helpers.js';
import type { WorkbenchSqlStore } from './schema.js';
import { ensureSqliteScopeHash, inSqliteReadSnapshot } from './sqlite-hash.js';
import type { VerifyState } from './service-types.js';

export const BUILTIN_FTS_MEMORY_SOURCE_ID = 'builtin:fts_notes_memory';
export const DEFAULT_RRF_K = 60;
const NON_REVIEWER_ROLES: readonly RoleKind[] = ['secretary', 'advisor', 'scribe', 'worker'];
const SCAN_CHUNK_SIZE = 128;

export interface BuiltinFtsMemorySourceOptions { readonly id?: string; readonly slice?: 'project_memory' | 'domain_knowledge'; readonly defaultLimit?: number; }
export interface HybridRrfMemorySourceOptions { readonly id?: string; readonly slice?: 'project_memory' | 'domain_knowledge'; readonly rrfK?: number; readonly weights?: Readonly<Record<string, number>>; readonly defaultLimit?: number; }

interface JoinedNoteRow {
  path: string; blob_sha: string; verify_state: VerifyState; updated_at: string;
  entity_id: string | null; meta_json: string; note_id: string | null;
  topic: string | null; conclusion: string | null; body?: string | null; anchor?: string | null; priority_rank?: number;
}
interface ScanCursor { offset: number; priority: number; updatedAt: string; path: string; version: string; query: string; repoKey: string; lineRef: string }
interface OffsetCursor { offset: number; version: string; query: string; repoKey: string; lineRef: string }

function hashSourceVersion(parts: readonly string[]): string { return createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 16); }
function parseOffsetCursor(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return 0;
  const n = Number.parseInt(raw.trim(), 10); return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
function encodeOffsetCursor(cursor: OffsetCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}
function parseVersionedOffsetCursor(raw: string | undefined, version: string, query: string, repoKey: string, lineRef: string): number | null {
  if (raw === undefined) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<OffsetCursor>;
    if (typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0
      && parsed.version === version && parsed.query === query && parsed.repoKey === repoKey && parsed.lineRef === lineRef) return parsed.offset;
  } catch { /* 非法游标按 stale 处理。 */ }
  return null;
}
type MemoryQueryPlan =
  | { readonly kind: 'empty' }
  | { readonly kind: 'fts'; readonly ftsMatch: string; readonly foldedQuery: string }
  | { readonly kind: 'exact_scan'; readonly needles: readonly string[]; readonly foldedQuery: string };

/** 显式词元保持 OR 语义；不能安全交给 trigram 的组合序列使用有界精确扫描。 */
function planMemoryQuery(rawQuery: string): MemoryQueryPlan {
  if (rawQuery.length === 0) return { kind: 'empty' };
  const foldedQuery = unicodeCaseFold(rawQuery);
  if (rawQuery.includes('\0')) return { kind: 'exact_scan', needles: [foldedQuery], foldedQuery };
  const tokens = rawQuery.split(/\s+/).filter(Boolean);
  const longTokens = tokens
    .map(t => normalizeForFtsTrigram(t))
    .filter(t => [...t].length >= 3);
  if (longTokens.length === 0) return { kind: 'exact_scan', needles: [foldedQuery], foldedQuery };
  if (tokens.some(t => unicodeFtsRequiresExactScan(t)) || longTokens.some(t => unicodeFtsRequiresExactScan(t))) {
    return { kind: 'exact_scan', needles: [...new Set(tokens.map(t => unicodeCaseFold(t)))], foldedQuery };
  }
  return { kind: 'fts', ftsMatch: longTokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR '), foldedQuery };
}
function rowToMemoryItem(row: JoinedNoteRow): KnowledgeMemoryItem | null {
  const meta = parseMetaJson(row.meta_json); if (hasDecodeError(meta)) return null;
  const noteId = row.note_id || row.entity_id || row.path;
  const topic = row.topic || (typeof meta['topic'] === 'string' ? meta['topic'] : noteId);
  const conclusion = row.conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
  const noteKind = meta['noteKind'] ?? meta['kind'];
  return { id: noteId, title: `${noteKind === 'reflection' ? '[反思] ' : ''}${topic}`, summary: conclusion, path: row.path, anomaly: row.verify_state === 'needs_verification' };
}
const VALID_META_SQL = `json_valid(kf.meta_json) AND wb_has_decode_error(kf.meta_json) = 0`;
const PROJECTION_COLUMNS = `kf.path, kf.blob_sha, kf.verify_state, kf.updated_at, kf.entity_id, kf.meta_json, f.note_id, f.topic, f.conclusion`;
const NOTE_KIND_SQL = `COALESCE(json_extract(kf.meta_json,'$.noteKind'),json_extract(kf.meta_json,'$.kind'))`;
const PRIORITY_SQL = `CASE WHEN ${NOTE_KIND_SQL}='reflection' THEN 0 WHEN ${NOTE_KIND_SQL}='decision' AND kf.verify_state IS NOT 'needs_verification' THEN 1 WHEN kf.verify_state IS NOT 'needs_verification' THEN 2 ELSE 3 END`;
/** 版本只读取本作用域元数据与 FTS 摘要列；规范写入会同步更新 blob_sha/write_rev/updated_at。 */
function scopeVersion(store: WorkbenchSqlStore, repoKey: string, lineRef: string, query: string): string {
  ensureSqliteScopeHash(store.db);
  const scoped = store.db.prepare(`SELECT wb_scope_hash(?, ?, ?, 's', kf.doc_id, kf.line_ref, kf.path, kf.kind, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json, kf.updated_at, kf.entity_id, kf.write_rev, f.rowid, f.repo_key, f.note_id, f.anchor, f.topic, f.conclusion) AS sig
    FROM workbench_knowledge_files kf LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
    WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note' ORDER BY kf.path`).get(repoKey, lineRef, query, repoKey, lineRef) as { sig: string };
  return hashSourceVersion([query, scoped.sig]);
}
interface MemoryPageRequest {
  readonly store: WorkbenchSqlStore;
  readonly req: KnowledgeMemoryQueryRequest;
  readonly rawQuery: string;
  readonly plan: MemoryQueryPlan;
  readonly sourceVersion: string;
  readonly maxItems: number;
}

/** 三条 SQL 路径共用有界分页：多取一项判断是否有后续，游标只落在本页最后一条匹配项。 */
function listMemoriesPaged(page: MemoryPageRequest): Pick<KnowledgeMemoryQueryResult, 'status' | 'items' | 'nextCursor'> {
  const { store, req, rawQuery, plan, sourceVersion, maxItems } = page;
  const foldedQuery = plan.kind === 'empty' ? '' : plan.foldedQuery;
  const items: KnowledgeMemoryItem[] = [];
  if (plan.kind === 'exact_scan') {
    let cursor: ScanCursor | null = null;
    if (req.cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(req.cursor, 'base64url').toString('utf8')) as Partial<ScanCursor>;
        if (typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0
          && typeof parsed.priority === 'number' && Number.isSafeInteger(parsed.priority) && parsed.priority >= 0 && parsed.priority <= 3
          && typeof parsed.updatedAt === 'string' && typeof parsed.path === 'string' && parsed.version === sourceVersion && parsed.query === rawQuery
          && parsed.repoKey === req.repoKey && parsed.lineRef === req.lineRef) cursor = parsed as ScanCursor;
        else return { status: 'stale', items: [] };
      } catch { return { status: 'stale', items: [] }; }
    }
    let offset = cursor?.offset ?? 0;
    let hasMore = false;
    let pageEndCursor: ScanCursor | null = null;
    const where = cursor ? `AND ((${PRIORITY_SQL}) > ? OR ((${PRIORITY_SQL}) = ? AND kf.updated_at < ?) OR ((${PRIORITY_SQL}) = ? AND kf.updated_at = ? AND kf.path > ?))` : '';
    const args = cursor ? [req.repoKey, req.lineRef, cursor.priority, cursor.priority, cursor.updatedAt, cursor.priority, cursor.updatedAt, cursor.path] : [req.repoKey, req.lineRef];
    const stmt = store.db.prepare(`SELECT ${PROJECTION_COLUMNS}, f.body, f.anchor, ${PRIORITY_SQL} AS priority_rank FROM workbench_knowledge_files kf LEFT JOIN workbench_notes_fts f ON f.rowid=kf.doc_id WHERE kf.repo_key=? AND kf.line_ref=? AND kf.kind='note' AND ${VALID_META_SQL} ${where} ORDER BY priority_rank ASC, kf.updated_at DESC, kf.path ASC`);
    for (const rawRow of stmt.iterate(...args)) {
      const row = rawRow as unknown as JoinedNoteRow;
      offset += 1;
      const item = rowToMemoryItem(row);
      const hay = unicodeCaseFold(`${row.entity_id ?? ''}\0${row.anchor ?? ''}\0${row.path}\0${row.topic ?? ''}\0${row.conclusion ?? ''}\0${row.body ?? ''}`);
      if (item && plan.needles.some(needle => hay.includes(needle))) {
        if (items.length < maxItems) {
          items.push(item);
          if (items.length === maxItems) pageEndCursor = { offset, priority: row.priority_rank!, updatedAt: row.updated_at, path: row.path, version: sourceVersion, query: rawQuery, repoKey: req.repoKey, lineRef: req.lineRef };
        } else {
          hasMore = true;
          break;
        }
      }
    }
    const nextCursor = hasMore && pageEndCursor ? Buffer.from(JSON.stringify(pageEndCursor), 'utf8').toString('base64url') : undefined;
    return { status: items.length > 0 ? 'ready' : 'empty', items, ...(nextCursor ? { nextCursor } : {}) };
  }

  // 路径 A/B：只读取有界窗口，用一条前瞻项区分末页与后续匹配页。
  const ftsMatch = plan.kind === 'fts' ? plan.ftsMatch : undefined;
  const order = ftsMatch
    ? `ORDER BY ${PRIORITY_SQL} ASC, CASE WHEN instr(wb_unicode_lower(COALESCE(f.topic,'')), ?) > 0 THEN 0 WHEN instr(wb_unicode_lower(COALESCE(f.conclusion,'')), ?) > 0 THEN 1 ELSE 2 END ASC, kf.updated_at DESC, kf.path ASC, f.rowid ASC`
    : `ORDER BY ${PRIORITY_SQL} ASC, kf.updated_at DESC, kf.path ASC`;
  const from = ftsMatch
    ? `FROM workbench_notes_fts f JOIN workbench_knowledge_files kf ON kf.doc_id=f.rowid WHERE workbench_notes_fts MATCH ? AND kf.repo_key=? AND kf.line_ref=? AND kf.kind='note' AND ${VALID_META_SQL}`
    : `FROM workbench_knowledge_files kf LEFT JOIN workbench_notes_fts f ON f.rowid=kf.doc_id WHERE kf.repo_key=? AND kf.line_ref=? AND kf.kind='note' AND ${VALID_META_SQL}`;
  const offset = parseVersionedOffsetCursor(req.cursor, sourceVersion, rawQuery, req.repoKey, req.lineRef);
  if (offset === null) return { status: 'stale', items: [] };
  let scanned = offset;
  let pageEndOffset: number | null = null;
  let hasMore = false;
  while (items.length <= maxItems) {
    const batchSize = Math.min(SCAN_CHUNK_SIZE, maxItems + 1 - items.length);
    const args = ftsMatch ? [ftsMatch, req.repoKey, req.lineRef, foldedQuery, foldedQuery] : [req.repoKey, req.lineRef];
    const rows = store.db.prepare(`SELECT ${PROJECTION_COLUMNS} ${from} ${order} LIMIT ? OFFSET ?`).all(...args, batchSize, scanned) as unknown as JoinedNoteRow[];
    for (const row of rows) {
      scanned += 1;
      const item = rowToMemoryItem(row); if (!item) continue;
      if (items.length < maxItems) {
        items.push(item);
        if (items.length === maxItems) pageEndOffset = scanned;
      } else {
        hasMore = true;
        break;
      }
    }
    if (hasMore || rows.length < batchSize) break;
  }
  const nextCursor = hasMore && pageEndOffset !== null
    ? encodeOffsetCursor({ offset: pageEndOffset, version: sourceVersion, query: rawQuery, repoKey: req.repoKey, lineRef: req.lineRef }) : undefined;
  return { status: items.length > 0 ? 'ready' : 'empty', items, ...(nextCursor ? { nextCursor } : {}) };
}

/** 创建严格只读的内置 FTS 记忆源，禁止 Reviewer 读取。 */
export function createFtsKnowledgeMemorySource(store: WorkbenchSqlStore, opts: BuiltinFtsMemorySourceOptions = {}): KnowledgeMemorySource {
  const id = opts.id?.trim() || BUILTIN_FTS_MEMORY_SOURCE_ID;
  const slice = opts.slice ?? 'project_memory';
  const defaultLimit = Math.max(1, Math.min(opts.defaultLimit ?? 20, 100));
  return {
    id, slice, containsKnowledgeAssumptions: true, allowedRoles: [...NON_REVIEWER_ROLES],
    async query(req, signal) {
      signal?.throwIfAborted();
      return inSqliteReadSnapshot(store.db, () => {
      const rawQuery = req.query?.trim() ?? '';
      const maxItems = Math.max(1, Math.min(req.maxItems ?? defaultLimit, 100));
      const plan = planMemoryQuery(rawQuery);
      const sourceVersion = scopeVersion(store, req.repoKey, req.lineRef, rawQuery);
      const result = listMemoriesPaged({ store, req, rawQuery, plan, sourceVersion, maxItems });
      if (result.status === 'stale') return { status: 'stale', sourceVersion, items: [] };
      if (result.items.length === 0) return { status: 'empty', sourceVersion, items: [] };
      const items = result.items.slice(0, maxItems);
      const { nextCursor } = result;
      return { status: 'ready', sourceVersion, items, ...(nextCursor ? { nextCursor } : {}) };
      });
    },
  };
}

/**
 * 组合多路记忆检索源（如内置 SQLite FTS + 外部向量记忆源）并采用 RRF（Reciprocal Rank Fusion）重排：
 * - 单一外部源异常或 `unavailable` 时自动降级保留可用源结果；
 * - 权限收敛取全部子源交集：只要任意子源含知识假设或未显式放行 `reviewer`，聚合源即对 Reviewer 完全封禁。
 */
export function createHybridRrfMemorySource(
  sources: readonly KnowledgeMemorySource[],
  opts: HybridRrfMemorySourceOptions = {},
): KnowledgeMemorySource {
  const id = opts.id?.trim() || 'hybrid:rrf_memory';
  const slice = opts.slice ?? 'project_memory';
  const rrfK = typeof opts.rrfK === 'number' && opts.rrfK > 0 ? opts.rrfK : DEFAULT_RRF_K;
  const defaultLimit = Math.max(1, Math.min(opts.defaultLimit ?? 20, 100));

  const containsKnowledgeAssumptions =
    sources.length === 0
      ? true
      : sources.some(s => s.containsKnowledgeAssumptions !== false);

  let allowedRoles: RoleKind[];
  if (sources.length === 0) {
    allowedRoles = [...NON_REVIEWER_ROLES];
  } else {
    const sets = sources.map(s => {
      const allowed = new Set<RoleKind>();
      for (const r of NON_REVIEWER_ROLES) {
        if (!Array.isArray(s.allowedRoles) || s.allowedRoles.includes(r)) {
          allowed.add(r);
        }
      }
      // 严守双显式白名单：必须同时显式声明 `containsKnowledgeAssumptions === false` 与 `allowedRoles` 含 `'reviewer'`。
      if (
        s.containsKnowledgeAssumptions === false
        && Array.isArray(s.allowedRoles)
        && s.allowedRoles.includes('reviewer')
      ) {
        allowed.add('reviewer');
      }
      return allowed;
    });
    const allRoles: readonly RoleKind[] = [...NON_REVIEWER_ROLES, 'reviewer'];
    allowedRoles = allRoles.filter(r => sets.every(set => set.has(r)));
  }

  return {
    id,
    slice,
    containsKnowledgeAssumptions,
    allowedRoles,
    async query(req: KnowledgeMemoryQueryRequest, signal?: AbortSignal): Promise<KnowledgeMemoryQueryResult> {
      signal?.throwIfAborted();
      if (sources.length === 0) {
        return { status: 'empty', sourceVersion: 'empty', items: [] };
      }

      const offset = parseOffsetCursor(req.cursor);
      const maxItems = Math.max(1, Math.min(req.maxItems ?? defaultLimit, 100));
      const MAX_PAGES_PER_SOURCE = 200;

      // 拉取每个子源分页（受 seenCursors 与 200 页安全上限保护；若触达硬上限仍带游标则 fail-closed 返回 unavailable）。
      const fetchAllFromSource = async (
        src: KnowledgeMemorySource,
      ): Promise<{ status: KnowledgeMemoryQueryResult['status']; sourceVersion: string; items: KnowledgeMemoryItem[] }> => {
        const allItems: KnowledgeMemoryItem[] = [];
        const pageVerParts: string[] = [];
        const seenCursors = new Set<string>();
        let pageCursor: string | undefined;
        let lastStatus: KnowledgeMemoryQueryResult['status'] = 'empty';
        let capped = false;
        for (let page = 0; page < MAX_PAGES_PER_SOURCE; page += 1) {
          signal?.throwIfAborted();
          const res = await src.query(
            {
              ...req,
              cursor: pageCursor,
              maxItems: Math.max(maxItems, 50),
            },
            signal,
          );
          lastStatus = res.status;
          pageVerParts.push(res.sourceVersion);
          if (res.status === 'unavailable' || res.status === 'stale') {
            if (res.status === 'unavailable' || allItems.length > 0 || Boolean(res.nextCursor)) {
              capped = true;
            }
            break;
          }
          if (res.items.length > 0) {
            allItems.push(...res.items);
          }
          if (!res.nextCursor) {
            break;
          }
          if (seenCursors.has(res.nextCursor) || res.items.length === 0 || page + 1 >= MAX_PAGES_PER_SOURCE) {
            capped = true;
            break;
          }
          seenCursors.add(res.nextCursor);
          pageCursor = res.nextCursor;
        }
        return {
          status: capped ? 'unavailable' : (allItems.length > 0 ? 'ready' : lastStatus),
          sourceVersion: pageVerParts.length <= 1 ? (pageVerParts[0] ?? 'empty') : hashSourceVersion(pageVerParts),
          items: capped ? [] : allItems,
        };
      };

      const settled = await Promise.allSettled(sources.map(src => fetchAllFromSource(src)));

      let availableSources = 0;
      let anyReady = false;
      const versionParts: string[] = [];
      const fused = new Map<string, { item: KnowledgeMemoryItem; rrfScore: number }>();

      for (let sIdx = 0; sIdx < sources.length; sIdx += 1) {
        const src = sources[sIdx]!;
        const outcome = settled[sIdx]!;
        if (outcome.status !== 'fulfilled') {
          versionParts.push(`${src.id}:error`);
          continue;
        }
        const res = outcome.value;
        versionParts.push(`${src.id}:${res.sourceVersion}`);
        if (res.status === 'unavailable') {
          continue;
        }
        availableSources += 1;
        if (res.items.length === 0) {
          continue;
        }
        anyReady = true;
        const rawWeight = opts.weights?.[src.id];
        const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1;

        for (let rank = 0; rank < res.items.length; rank += 1) {
          const item = res.items[rank]!;
          const delta = weight / (rrfK + rank + 1);
          const existing = fused.get(item.id);
          if (!existing) {
            fused.set(item.id, { item, rrfScore: delta });
          } else {
            existing.rrfScore += delta;
            existing.item = {
              ...existing.item,
              summary: existing.item.summary || item.summary,
              path: existing.item.path || item.path,
              anomaly: Boolean(existing.item.anomaly || item.anomaly),
            };
          }
        }
      }

      const sourceVersion = hashSourceVersion(versionParts);
      if (availableSources === 0) {
        return { status: 'unavailable', sourceVersion, items: [] };
      }
      if (!anyReady || fused.size === 0) {
        return { status: 'empty', sourceVersion, items: [] };
      }

      const ranked = [...fused.values()]
        .map(entry => ({
          ...entry.item,
          score: Number(entry.rrfScore.toFixed(8)),
        }))
        .sort((a, b) => (b.score! - a.score!) || compareAscii(a.id, b.id));

      const sliceItems = ranked.slice(offset, offset + maxItems);
      const nextOffset = offset + sliceItems.length;
      return {
        status: 'ready',
        sourceVersion,
        items: sliceItems,
        ...(nextOffset < ranked.length ? { nextCursor: String(nextOffset) } : {}),
      };
    },
  };
}
