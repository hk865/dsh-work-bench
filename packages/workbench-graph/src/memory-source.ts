/**
 * `@dsh-workbench/workbench-graph` 混合记忆检索适配器：
 * 1. 基于 SQLite FTS5 (`workbench_notes_fts` + `workbench_knowledge_files`) 构建只读内置记忆源；
 * 2. 支持将内置 FTS 源与外部向量/语义检索适配器通过 Reciprocal Rank Fusion (RRF) 融合重排；
 * 3. 严格延续 Reviewer 双重白名单隔离红线，禁止向 Reviewer 泄露任何记忆假设。
 */
import { createHash } from 'node:crypto';
import type {
  KnowledgeMemoryItem,
  KnowledgeMemoryQueryRequest,
  KnowledgeMemoryQueryResult,
  KnowledgeMemorySource,
  RoleKind,
} from './context-projection.js';
import { compareAscii, hasDecodeError, parseMetaJson } from './note-helpers.js';
import type { WorkbenchSqlStore } from './schema.js';
import type { VerifyState } from './service-types.js';

export const BUILTIN_FTS_MEMORY_SOURCE_ID = 'builtin:fts_notes_memory';
export const DEFAULT_RRF_K = 60;
const NON_REVIEWER_ROLES: readonly RoleKind[] = ['secretary', 'advisor', 'scribe', 'worker'];

export interface BuiltinFtsMemorySourceOptions {
  readonly id?: string;
  readonly slice?: 'project_memory' | 'domain_knowledge';
  readonly defaultLimit?: number;
}

export interface HybridRrfMemorySourceOptions {
  readonly id?: string;
  readonly slice?: 'project_memory' | 'domain_knowledge';
  readonly rrfK?: number;
  readonly weights?: Readonly<Record<string, number>>;
  readonly defaultLimit?: number;
}

interface JoinedNoteRow {
  path: string;
  blob_sha: string;
  verify_state: VerifyState;
  updated_at: string;
  entity_id: string | null;
  meta_json: string;
  note_id: string | null;
  topic: string | null;
  conclusion: string | null;
  body: string | null;
  rank_score?: number;
}

function hashSourceVersion(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 16);
}

function parseOffsetCursor(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return 0;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** 构造安全的 FTS5 trigram MATCH 查询串；若所有词元均不足 3 字符则回退为空（交由子串扫表处理）。 */
function buildTrigramFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => [...t].length >= 3);
  if (tokens.length === 0) return null;
  return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

function rowToMemoryItem(row: JoinedNoteRow, score?: number): KnowledgeMemoryItem | null {
  const meta = parseMetaJson(row.meta_json);
  if (hasDecodeError(meta)) return null;
  const noteId = row.note_id || row.entity_id || row.path;
  const topic = row.topic || (typeof meta['topic'] === 'string' ? meta['topic'] : noteId);
  const conclusion = row.conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
  const kind = typeof meta['kind'] === 'string' ? meta['kind'] : '';
  const prefix = kind === 'reflection' ? '[反思] ' : '';
  return {
    id: noteId,
    title: `${prefix}${topic}`,
    summary: conclusion,
    path: row.path,
    anomaly: row.verify_state === 'needs_verification',
    ...(score !== undefined && Number.isFinite(score) ? { score } : {}),
  };
}

/**
 * 创建基于已有 6 张表（`workbench_notes_fts` + `workbench_knowledge_files`）的内置 FTS 记忆源。
 * 默认显式声明 `containsKnowledgeAssumptions: true` 且仅允许非 Reviewer 角色读取。
 */
export function createFtsKnowledgeMemorySource(
  store: WorkbenchSqlStore,
  opts: BuiltinFtsMemorySourceOptions = {},
): KnowledgeMemorySource {
  const id = opts.id?.trim() || BUILTIN_FTS_MEMORY_SOURCE_ID;
  const slice = opts.slice ?? 'project_memory';
  const defaultLimit = Math.max(1, Math.min(opts.defaultLimit ?? 20, 100));

  return {
    id,
    slice,
    containsKnowledgeAssumptions: true,
    allowedRoles: [...NON_REVIEWER_ROLES],
    async query(req: KnowledgeMemoryQueryRequest, signal?: AbortSignal): Promise<KnowledgeMemoryQueryResult> {
      signal?.throwIfAborted();
      const rawQuery = req.query?.trim() ?? '';
      const ftsMatch = rawQuery.length > 0 ? buildTrigramFtsQuery(rawQuery) : null;
      const maxItems = Math.max(1, Math.min(req.maxItems ?? defaultLimit, 100));
      const offset = parseOffsetCursor(req.cursor);

      let matchedRows: JoinedNoteRow[] = [];
      let usedFts = false;

      if (ftsMatch) {
        try {
          matchedRows = store.db
            .prepare(
              `SELECT kf.path, kf.blob_sha, kf.verify_state, kf.updated_at, kf.entity_id, kf.meta_json,
                      f.note_id, f.topic, f.conclusion, f.body,
                      bm25(workbench_notes_fts) AS rank_score
               FROM workbench_notes_fts AS f
               JOIN workbench_knowledge_files AS kf
                 ON kf.doc_id = f.rowid
               WHERE workbench_notes_fts MATCH ?
                 AND kf.repo_key = ?
                 AND kf.line_ref = ?
                 AND kf.kind = 'note'
               ORDER BY rank_score ASC, kf.updated_at DESC, kf.path ASC`,
            )
            .all(ftsMatch, req.repoKey, req.lineRef) as unknown as JoinedNoteRow[];
          usedFts = true;
        } catch {
          usedFts = false;
        }
      }

      if (!usedFts) {
        const allRows = store.db
          .prepare(
            `SELECT kf.path, kf.blob_sha, kf.verify_state, kf.updated_at, kf.entity_id, kf.meta_json,
                    f.note_id, f.topic, f.conclusion, f.body
             FROM workbench_knowledge_files AS kf
             LEFT JOIN workbench_notes_fts AS f
               ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ?
               AND kf.line_ref = ?
               AND kf.kind = 'note'
             ORDER BY kf.updated_at DESC, kf.path ASC`,
          )
          .all(req.repoKey, req.lineRef) as unknown as JoinedNoteRow[];

        const needle = rawQuery.toLowerCase();
        const filtered = needle
          ? allRows.filter(r => {
              const hay = `${r.entity_id ?? ''}\0${r.path}\0${r.topic ?? ''}\0${r.conclusion ?? ''}\0${r.body ?? ''}`.toLowerCase();
              return hay.includes(needle);
            })
          : allRows;

        // 空查询或短词降级时优先置顶周期反思（reflection）与已核实核心决策，再按更新时间降序。
        matchedRows = [...filtered].sort((a, b) => {
          const metaA = parseMetaJson(a.meta_json);
          const metaB = parseMetaJson(b.meta_json);
          const weightOf = (r: JoinedNoteRow, meta: Record<string, unknown>): number => {
            if (meta['kind'] === 'reflection') return 0;
            if (meta['kind'] === 'decision' && r.verify_state !== 'needs_verification') return 1;
            if (r.verify_state !== 'needs_verification') return 2;
            return 3;
          };
          const diff = weightOf(a, metaA) - weightOf(b, metaB);
          if (diff !== 0) return diff;
          return compareAscii(b.updated_at, a.updated_at) || compareAscii(a.path, b.path);
        });
      }

      const rankedItems: Array<{ item: KnowledgeMemoryItem; verPart: string }> = [];
      for (const row of matchedRows) {
        // SQLite FTS5 bm25() 通常返回负值（越负越相关），转换为严格正单调递增分值（分值越高越相关）。
        const score =
          typeof row.rank_score === 'number' && Number.isFinite(row.rank_score)
            ? Number((row.rank_score <= 0 ? 1 + Math.abs(row.rank_score) : 1 / (1 + row.rank_score)).toFixed(6))
            : undefined;
        const item = rowToMemoryItem(row, score);
        if (!item) continue;
        rankedItems.push({ item, verPart: `${item.id}:${row.blob_sha}:${row.updated_at}` });
      }

      if (rankedItems.length === 0) {
        return {
          status: 'empty',
          sourceVersion: 'empty',
          items: [],
        };
      }

      const sourceVersion = hashSourceVersion(rankedItems.map(r => r.verPart));
      const sliceItems = rankedItems.slice(offset, offset + maxItems).map(r => r.item);
      const nextOffset = offset + sliceItems.length;
      return {
        status: 'ready',
        sourceVersion,
        items: sliceItems,
        ...(nextOffset < rankedItems.length ? { nextCursor: String(nextOffset) } : {}),
      };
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
      const MAX_PAGES_PER_SOURCE = 1_000;

      // 拉取每个子源全部分页（仅受 seenCursors 防死循环与 1000 页安全上限保护；若触达硬上限则标记 unavailable，绝不静默截断充完整）。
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
