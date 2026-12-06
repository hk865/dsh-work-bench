/** 在 SQLite 聚合回调中逐行计算版本指纹，避免把全作用域拼接串回收到 Node。 */
import { createHash } from 'node:crypto';
import type { AggregateOptions, DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { noteRefFromFilePath } from './codec.js';
import { hasDecodeError, parseMetaJson, unicodeCaseFold } from './note-helpers.js';

const registered = new WeakSet<DatabaseSync>();

/** 将版本读取与分页读取固定在同一个只读快照；已处于事务时复用外层快照。 */
export function inSqliteReadSnapshot<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction) return operation();
  db.exec('BEGIN');
  try { const result = operation(); db.exec('COMMIT'); return result; }
  catch (error) { try { db.exec('ROLLBACK'); } catch { /* 保留原始数据库错误。 */ } throw error; }
}
const AGGREGATE_NAME = 'wb_scope_hash';
const UINT256_MASK = (1n << 256n) - 1n;

interface ScopeHashState {
  readonly xor: bigint;
  readonly sum: bigint;
  count: number;
}

function emptyScopeHashState(): ScopeHashState { return { xor: 0n, sum: 0n, count: 0 }; }

function scopeHashStep(state: ScopeHashState, ...parts: SQLOutputValue[]): ScopeHashState {
  // 单行先做 256-bit 摘要，再对整组摘要做 XOR + 模 2^256 加法；两者均可交换。
  // 只保留固定大小的聚合状态，不缓存行数据，任意喂入排列都得到相同结果。
  const row = createHash('sha256');
  let fieldCount = 0;
  for (const part of parts) {
    if (part === null || part === undefined) row.update('n;');
    else if (typeof part === 'number' || typeof part === 'bigint') { const s = String(part); row.update(`d:${s.length}:${s};`); }
    else if (part instanceof Uint8Array) { row.update(`b:${part.byteLength}:`); row.update(part); row.update(';'); }
    else { const s = String(part); row.update(`s:${s.length}:${s};`); }
    fieldCount += 1;
  }
  row.update(`fields:${fieldCount}`);
  const digest = row.digest();
  let value = 0n;
  for (let i = digest.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(digest[i]!);
  return { xor: state.xor ^ value, sum: (state.sum + value) & UINT256_MASK, count: state.count + 1 };
}

function jsonTextArray(raw: SQLOutputValue, path: SQLOutputValue): string {
  if (typeof raw !== 'string' || typeof path !== 'string') return '';
  const match = /^\$\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(path);
  if (!match) return '';
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const value = (parsed as Record<string, unknown>)[match[1]!];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').join('\0') : '';
  } catch {
    return '';
  }
}

/** 查询以 JSON 文本绑定，解码后保留 NUL，避免驱动把 SQL TEXT 截成 C 字符串。 */
function decodeFoldedQuery(foldedQuery: SQLOutputValue): string {
  if (typeof foldedQuery !== 'string') return '';
  try {
    const decoded = JSON.parse(foldedQuery) as unknown;
    return typeof decoded === 'string' ? decoded : foldedQuery;
  } catch { return foldedQuery; }
}

function matchFields(foldedQuery: SQLOutputValue, fields: readonly unknown[] | string): number {
  const query = decodeFoldedQuery(foldedQuery);
  const haystack = typeof fields === 'string' ? fields : fields.map(value => value === null || value === undefined ? '' : String(value)).join('\0');
  return unicodeCaseFold(haystack).includes(query) ? 1 : 0;
}

/** SQLite 分别传入每个字段；仅在 JS 内用 NUL 连接，避免 SQL 拼接与 C NUL 截断。 */
function fieldsMatch(foldedQuery: SQLOutputValue, ...fields: SQLOutputValue[]): number {
  return matchFields(foldedQuery, fields);
}

/** 用 JS JSON.parse 的最后重复键语义解析元数据，与旧全量 notes_digest 完全一致。 */
function noteDigestMatch(foldedQuery: SQLOutputValue, entityId: SQLOutputValue, path: SQLOutputValue, ftsTopic: SQLOutputValue, ftsConclusion: SQLOutputValue, metaJson: SQLOutputValue): number {
  const pathText = typeof path === 'string' ? path : '';
  const resolvedId = noteId(entityId, path);
  const meta = parseMetaJson(typeof metaJson === 'string' ? metaJson : '');
  const ftsTopicText = typeof ftsTopic === 'string' ? ftsTopic : '';
  const ftsConclusionText = typeof ftsConclusion === 'string' ? ftsConclusion : '';
  const topic = ftsTopicText || (typeof meta['topic'] === 'string' && meta['topic'].length > 0 ? meta['topic'] : resolvedId);
  const conclusion = ftsConclusionText || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
  return matchFields(foldedQuery, [resolvedId, topic, conclusion, pathText]);
}

/** 与旧全量 shared_contracts 过滤保持同一字段顺序、类型回退与 NUL 分隔语义。 */
function sharedContractMatch(foldedQuery: SQLOutputValue, metaJson: SQLOutputValue): number {
  if (typeof metaJson !== 'string') return 0;
  const meta = parseMetaJson(metaJson);
  if (typeof meta['contractId'] !== 'string' || typeof meta['moduleId'] !== 'string' || typeof meta['summary'] !== 'string') return 0;
  const epicId = typeof meta['epicId'] === 'string' && meta['epicId'].length > 0 ? meta['epicId'] : '';
  const paths = Array.isArray(meta['paths']) ? meta['paths'].filter((entry): entry is string => typeof entry === 'string') : [];
  return matchFields(foldedQuery, [meta['contractId'], meta['moduleId'], meta['summary'], epicId, paths.join('\0')].join('\0'));
}

/** 与旧全量路径一致：仅 null/undefined 回退到路径解析，空字符串 entity_id 保留。 */
function noteId(entityId: SQLOutputValue, path: SQLOutputValue): string {
  const pathText = path === null || path === undefined ? '' : String(path);
  return entityId === null || entityId === undefined ? noteRefFromFilePath(pathText)?.noteId ?? pathText : String(entityId);
}

/** 与 JS 元数据解析保持完全一致的 decodeError 判定，包含字符串中的 NUL。 */
function hasDecodeErrorSql(metaJson: SQLOutputValue): number {
  return typeof metaJson === 'string' && hasDecodeError(parseMetaJson(metaJson)) ? 1 : 0;
}

function scopeHashResult(state: ScopeHashState): string {
  const digest = createHash('sha256')
    .update(state.xor.toString(16).padStart(64, '0'))
    .update(state.sum.toString(16).padStart(64, '0'))
    .update(String(state.count))
    .digest('hex');
  return digest.slice(0, 16);
}

export function ensureSqliteScopeHash(db: DatabaseSync): void {
  if (registered.has(db)) return;
  db.function('wb_unicode_lower', { deterministic: true }, (value: SQLOutputValue) => unicodeCaseFold(String(value ?? '')));
  db.function('wb_js_trim', { deterministic: true }, (value: SQLOutputValue) => String(value ?? '').trim());
  db.function('wb_json_text_array', { deterministic: true }, jsonTextArray);
  db.function('wb_fields_match', { deterministic: true, varargs: true }, fieldsMatch);
  db.function('wb_note_id', { deterministic: true }, noteId);
  db.function('wb_note_digest_match', { deterministic: true }, noteDigestMatch);
  db.function('wb_shared_contract_match', { deterministic: true }, sharedContractMatch);
  db.function('wb_has_decode_error', { deterministic: true }, hasDecodeErrorSql);
  const options = {
    varargs: true,
    start: emptyScopeHashState,
    step: scopeHashStep,
    result: scopeHashResult,
  };
  // Node 类型把聚合状态限制为 SQL 值，但运行时支持 Hash 对象且不会复制全作用域数据。
  db.aggregate(AGGREGATE_NAME, options as unknown as AggregateOptions);
  registered.add(db);
}
