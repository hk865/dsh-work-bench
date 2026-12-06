/** 六表 SQLite 投影后端：单读事务内完成作用域版本、窗口读取与隐藏异常统计。 */
import { createHash } from 'node:crypto';
import { noteRefFromFilePath } from './codec.js';
import { formatKnowledgeMemoryItem, sliceUtf8ByCodePoints, type BuiltinSlicePage, type IncrementalBuiltinSliceKind } from './context-projection.js';
import { hasDecodeError, parseMetaJson, unicodeCaseFold } from './note-helpers.js';
import type { WorkbenchSqlStore } from './schema.js';
import { ensureSqliteScopeHash } from './sqlite-hash.js';

const PAGE_SIZE = 128;
import type { KnowledgeMemoryItem } from './context-projection.js';

/** 逐行聚合切片实际依赖的元数据；仅返回定长摘要，所有变化与业务写处于同一事务快照。 */
export function sqlScopeRevision(store: WorkbenchSqlStore, repoKey: string, lineRef: string, slice: IncrementalBuiltinSliceKind, defaultLineRef: string = lineRef): string {
  ensureSqliteScopeHash(store.db);
  const shared = slice === 'shared_contracts';
  const knowledgeSql = shared
    ? `SELECT wb_scope_hash(?, ?, ?, 'k', kf.doc_id, kf.line_ref, kf.path, kf.kind, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json, kf.updated_at, kf.entity_id, kf.write_rev) AS sig
         FROM workbench_knowledge_files kf
        WHERE kf.repo_key=? AND kf.kind='shared_contract' AND kf.line_ref IN (?, ?)
        ORDER BY kf.line_ref, kf.path`
    : `SELECT wb_scope_hash(?, ?, ?, 'k', kf.doc_id, kf.line_ref, kf.path, kf.kind, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json, kf.updated_at, kf.entity_id, kf.write_rev) AS sig
         FROM workbench_knowledge_files kf
        WHERE kf.repo_key=? AND kf.line_ref=?
        ORDER BY kf.path`;
  const knowledgeArgs = shared ? [repoKey, lineRef, slice, repoKey, lineRef, defaultLineRef] : [repoKey, lineRef, slice, repoKey, lineRef];
  if (slice === 'notes_digest') {
    // 两个作用域摘要放在同一条 SQL 中读取，避免一次版本校验重复 prepare。
    const ftsSql = `SELECT wb_scope_hash(?, ?, ?, 'f', f.rowid, f.repo_key, f.note_id, f.anchor, f.topic, f.conclusion) AS sig
      FROM workbench_notes_fts f JOIN workbench_knowledge_files kf ON kf.doc_id=f.rowid
      WHERE kf.repo_key=? AND kf.line_ref=? ORDER BY f.rowid`;
    const hashes = store.db.prepare(`SELECT (${knowledgeSql}) AS knowledge, (${ftsSql}) AS fts`).get(...knowledgeArgs, repoKey, lineRef, slice, repoKey, lineRef) as { knowledge: string; fts: string };
    return createHash('sha256').update([slice, hashes.knowledge, hashes.fts].join('\0')).digest('hex').slice(0, 16);
  }
  const knowledge = store.db.prepare(knowledgeSql).get(...knowledgeArgs) as { sig: string };
  return createHash('sha256').update([slice, knowledge.sig].join('\0')).digest('hex').slice(0, 16);
}

function noteItems(rows: readonly Record<string, unknown>[]): KnowledgeMemoryItem[] {
  const items: KnowledgeMemoryItem[] = [];
  for (const r of rows) {
    const meta = parseMetaJson(String(r['meta_json'])); if (hasDecodeError(meta)) continue;
    const path = String(r['path']); const noteId = String(r['entity_id'] ?? noteRefFromFilePath(path)?.noteId ?? path);
    const topic = String(r['topic'] || (typeof meta['topic'] === 'string' ? meta['topic'] : '') || noteId);
    const conclusion = String(r['conclusion'] || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : ''));
    items.push({ id: noteId, title: topic, summary: conclusion, path, anomaly: r['verify_state'] === 'needs_verification' });
  }
  return items;
}

/** 在调用方开启的只读事务内同步读取一页；offset 即 itemIndex，超长条目的码元偏移由投影层维护。 */
export function loadSqlBuiltinSlicePage(store: WorkbenchSqlStore, repoKey: string, lineRef: string, defaultLineRef: string, slice: IncrementalBuiltinSliceKind, query: string | undefined, itemIndex: number, charOffset = 0, budgetBytes?: number): BuiltinSlicePage {
  const sourceVersion = sqlScopeRevision(store, repoKey, lineRef, slice, defaultLineRef);
  const sourceId = `builtin:${slice}`;
  const q = query === undefined ? '' : unicodeCaseFold(query.trim());
  let where = ''; let match = ''; let order = '';
  if (slice === 'notes_digest') {
    match = 'wb_note_digest_match(?, kf.entity_id, kf.path, f.topic, f.conclusion, kf.meta_json)';
    where = `kf.repo_key=? AND kf.line_ref=? AND kf.kind='note' AND json_valid(kf.meta_json) AND wb_has_decode_error(kf.meta_json) = 0`;
    order = 'path ASC';
  } else if (slice === 'stale_knowledge') {
    match = ''; where = `kf.repo_key=? AND kf.line_ref=? AND kf.verify_state='needs_verification'`; order = 'path ASC';
  } else {
    match = `wb_shared_contract_match(?, meta_json)`; order = 'contract_id ASC, line_ref ASC';
  }
  const filter = q && slice !== 'stale_knowledge' ? `AND ${match}=1` : '';
  const filterArgs = q && slice !== 'stale_knowledge' ? [JSON.stringify(q)] : [];
  const shared = slice === 'shared_contracts';
  const columns = shared ? 'meta_json, contract_id' : slice === 'notes_digest'
    ? `kf.path, kf.meta_json, kf.entity_id, kf.verify_state, COALESCE(f.topic,'') AS topic, COALESCE(f.conclusion,'') AS conclusion`
    : `kf.path, kf.kind, kf.meta_json, kf.entity_id, kf.verify_state, kf.verify_reason, '' AS topic, '' AS conclusion`;
  const joined = slice === 'notes_digest' ? ' LEFT JOIN workbench_notes_fts f ON f.rowid=kf.doc_id' : '';
  const selectedFrom = `FROM (SELECT meta_json, contract_id, effective_line_ref, row_number() OVER (PARTITION BY contract_id ORDER BY CASE WHEN effective_line_ref=? THEN 0 ELSE 1 END, CAST(json_extract(meta_json,'$.version') AS REAL) DESC, path ASC) AS rn FROM (SELECT meta_json, path, COALESCE(json_extract(meta_json,'$.contractId'),'') AS contract_id, COALESCE(json_extract(meta_json,'$.lineRef'),line_ref) AS effective_line_ref FROM workbench_knowledge_files WHERE repo_key=? AND kind='shared_contract' AND json_valid(meta_json) AND json_type(meta_json,'$.contractId')='text' AND json_type(meta_json,'$.lineRef')='text' AND json_type(meta_json,'$.moduleId')='text' AND json_type(meta_json,'$.summary')='text' AND wb_js_trim(json_extract(meta_json,'$.summary'))<>'' AND json_type(meta_json,'$.version') IN ('integer','real') AND (line_ref=? OR line_ref=?))) WHERE rn=1`;
  const whereSql = shared ? '1=1' : where;
  const args = shared ? [lineRef, repoKey, lineRef, defaultLineRef, ...filterArgs] : [repoKey, lineRef, ...filterArgs];
  const countSql = shared
    ? `SELECT COUNT(*) AS n FROM (SELECT meta_json, contract_id, effective_line_ref, meta_json AS haystack ${selectedFrom}) WHERE 1=1 ${filter}`
    : `SELECT COUNT(*) AS n FROM workbench_knowledge_files kf${joined} WHERE ${whereSql} ${filter}`;
  const total = Number((store.db.prepare(countSql).get(...args) as { n: number }).n);
  if (total === 0) return { status: 'empty', sourceId, sourceVersion, items: [], totalItems: 0, hiddenAnomalyCount: 0, extraAnomalies: [] };
  if (itemIndex >= total) return { status: 'ready', sourceId, sourceVersion, items: [], totalItems: total, hiddenAnomalyCount: 0, extraAnomalies: [] };

  const pageSql = shared
    ? `SELECT meta_json, contract_id FROM (SELECT meta_json, contract_id, effective_line_ref, meta_json AS haystack ${selectedFrom}) WHERE 1=1 ${filter} ORDER BY contract_id ASC, effective_line_ref ASC LIMIT ? OFFSET ?`
    : `SELECT ${columns} FROM workbench_knowledge_files kf${joined} WHERE ${whereSql} ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`;
  const limit = budgetBytes !== undefined ? -1 : PAGE_SIZE;
  const stmt = store.db.prepare(pageSql);
  const items: KnowledgeMemoryItem[] = [];
  let consumedBytes = 0;
  let firstCharOffset = charOffset;
  for (const rawRow of stmt.iterate(...args, limit, itemIndex)) {
    const row = rawRow as unknown as Record<string, unknown>;
    let item: KnowledgeMemoryItem;
    if (slice === 'notes_digest') item = noteItems([row])[0]!;
    else if (slice === 'stale_knowledge') item = { id: String(row['path']), title: `${String(row['kind'] ?? '')} 待核验`, summary: String(row['verify_reason'] || 'external_change'), path: String(row['path']), anomaly: true };
    else {
      const rec = parseMetaJson(String(row['meta_json'])); const paths = Array.isArray(rec['paths']) ? rec['paths'].filter((entry): entry is string => typeof entry === 'string') : [];
      const pathsText = paths.join(',');
      item = { id: String(rec['contractId'] || row['path']), title: `${String(rec['moduleId'] || '')} v${String(rec['version'] || '')}`, summary: `${rec['epicId'] ? `epic=${String(rec['epicId'])} | ` : ''}${String(rec['summary'] || '')}${paths.length > 0 ? ` | paths=${pathsText}` : ''}`, ...(paths.length > 0 ? { path: paths[0]! } : {}) };
    }
    if (budgetBytes === undefined) {
      items.push(item);
      if (items.length >= PAGE_SIZE) break;
      continue;
    }
    const formatted = formatKnowledgeMemoryItem(item);
    if (firstCharOffset >= formatted.length) { firstCharOffset = 0; continue; }
    const prefix = items.length > 0 && firstCharOffset === 0 ? '\n' : '';
    const sliced = sliceUtf8ByCodePoints(`${prefix}${formatted.slice(firstCharOffset)}`, budgetBytes - consumedBytes);
    if (sliced.consumedCodeUnits === 0) {
      // 首个码点也放不下时仍返回一条，让投影层复现 tooSmallForFirstChar。
      if (items.length === 0) items.push(item);
      break;
    }
    if (prefix.length > 0 && sliced.consumedCodeUnits <= prefix.length) break;
    items.push(item);
    consumedBytes += sliced.byteLength;
    firstCharOffset += sliced.consumedCodeUnits - prefix.length;
    if (firstCharOffset < formatted.length || consumedBytes >= budgetBytes) break;
    firstCharOffset = 0;
  }
  const hiddenAnomalyCount = slice === 'notes_digest'
    ? itemIndex + items.length >= total ? 0 : Number((store.db.prepare(`WITH ranked AS (SELECT kf.verify_state, ROW_NUMBER() OVER (ORDER BY ${order}) AS rn FROM workbench_knowledge_files kf${joined} WHERE ${whereSql} ${filter}) SELECT COUNT(*) AS n FROM ranked WHERE rn > ? AND verify_state='needs_verification'`).get(...args, itemIndex + items.length) as { n: number }).n)
    : slice === 'stale_knowledge' ? Math.max(0, total - itemIndex - items.length) : 0;
  return { status: 'ready', sourceId, sourceVersion, items, totalItems: total, hiddenAnomalyCount, extraAnomalies: [] };
}