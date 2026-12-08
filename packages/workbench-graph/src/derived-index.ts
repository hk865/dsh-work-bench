/**
 * 可随时删除并确定性重建的派生索引库（`.workbench/local/index.sqlite` 或内存镜像）。
 *
 * 与权威控制面（`workbench_epics` / `workbench_gate_runs`）物理分离：
 * - 内容寻址（`blob_sha`）去重 + Zstd 压缩载荷（跨分支/Worktree 零复制）
 * - 无正文 `content='', contentless_delete=1, detail='column'` `unicode61` FTS5（含驼峰拆分与 CJK 2-gram）
 * - `WITHOUT ROWID` 覆盖索引（`derived_blob_anchors`、`derived_note_supersedes`）消除全表 `json_each`
 * - 自动增量维护（FTS merge + `incremental_vacuum` + `wal_checkpoint(TRUNCATE)`）
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import { normalizeForFtsTrigram, parseMetaJson, unicodeCaseFold, unicodeFtsRequiresExactScan } from './note-helpers.js';

export const DERIVED_INDEX_REL_PATH = '.workbench/local/index.sqlite';
export const DERIVED_INDEX_SCHEMA_VERSION = 2;

const CODEC_ZSTD = 0x5a; // 'Z'
const CODEC_GZIP = 0x67; // 'g'

type ZstdFns = {
  zstdCompressSync?: (buf: Buffer) => Buffer;
  zstdDecompressSync?: (buf: Uint8Array) => Buffer;
};

const zlibExt = zlib as typeof zlib & ZstdFns;

/** 压缩派生索引载荷（优先 Node 24 原生 Zstd，旧版回退 Gzip，1 字节头标识编解码器）。 */
export function compressDerivedPayload(text: string): Uint8Array {
  const input = Buffer.from(text, 'utf8');
  if (typeof zlibExt.zstdCompressSync === 'function') {
    const body = zlibExt.zstdCompressSync(input);
    const out = Buffer.allocUnsafe(body.byteLength + 1);
    out[0] = CODEC_ZSTD;
    body.copy(out, 1);
    return out;
  }
  const body = zlib.gzipSync(input);
  const out = Buffer.allocUnsafe(body.byteLength + 1);
  out[0] = CODEC_GZIP;
  body.copy(out, 1);
  return out;
}

/** 解压派生索引载荷。 */
export function decompressDerivedPayload(bytes: Uint8Array): string {
  if (bytes.byteLength < 2) return '';
  const magic = bytes[0];
  const payload = Buffer.from(bytes.buffer, bytes.byteOffset + 1, bytes.byteLength - 1);
  if (magic === CODEC_ZSTD && typeof zlibExt.zstdDecompressSync === 'function') {
    return zlibExt.zstdDecompressSync(payload).toString('utf8');
  }
  if (magic === CODEC_GZIP) {
    return zlib.gunzipSync(payload).toString('utf8');
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const IDENT_WORD_RE = /[A-Za-z0-9_]+/g;

function splitIdentifierParts(token: string): string[] {
  const out: string[] = [];
  const pieces = token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\s]+/)
    .filter(Boolean);
  if (pieces.length > 1) {
    for (const p of pieces) {
      out.push(p.toLowerCase());
    }
  }
  return out;
}

function expandCjkNgrams(run: string): string[] {
  const chars = Array.from(run);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    out.push(chars[i]!);
    if (i + 1 < chars.length) {
      out.push(chars[i]! + chars[i + 1]!);
    }
  }
  return out;
}

/**
 * 写入期分词预处理：
 * 1. 先做非 ASCII 连字/大小写规范化（保留 ASCII 原词与大小写边界以便拆驼峰）；
 * 2. 拆出 `camelCase` / `snake_case` 子词；
 * 3. 为 CJK 连续段生成 2-gram 与 1-gram，使 2 字中文词（如“鉴权”“缓存”“门控”）直接命中 FTS5。
 */
export function tokenizeForDerivedFts(raw: string): string {
  if (!raw) return '';
  const normalized = normalizeForFtsTrigram(raw);
  const extras: string[] = [];

  for (const m of normalized.matchAll(IDENT_WORD_RE)) {
    const word = m[0];
    if (word.includes('_') || /[a-z0-9][A-Z]/.test(word) || /[A-Z]{2,}[a-z]/.test(word)) {
      extras.push(...splitIdentifierParts(word));
    }
  }

  for (const m of normalized.matchAll(CJK_RUN_RE)) {
    extras.push(...expandCjkNgrams(m[0]));
  }

  return extras.length > 0 ? `${normalized} ${extras.join(' ')}` : normalized;
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

/**
 * 将用户查询词条转为 `derived_notes_fts` 的 `MATCH` 表达式。
 * - 若包含需要精确扫描的组合音标（如 `İ`）、纯标点或过短的纯拉丁子串（<2 字符且非 CJK），返回 `null` 交由主库精确过滤；
 * - 若查询词为纯字母数字（>=3 字符），使用前缀匹配或精确词匹配；
 * - 注意：`unicode61` 是词级分词，对于词内子串（如搜 `concile` 匹配 `reconcile`）交由上层按需回退，
 *   因此本函数仅用于词头/整词/CJK/标识符查询并保持严格安全召回。
 */
export function buildDerivedFtsQuery(rawTerms: readonly string[]): string | null {
  if (rawTerms.length === 0 || rawTerms.length > 8) return null;
  const clauses: string[] = [];
  for (const raw of rawTerms) {
    if (!raw || unicodeFtsRequiresExactScan(raw)) return null;
    const norm = normalizeForFtsTrigram(raw).trim();
    if (!norm) return null;

    // 含标点/路径分隔符（如 `file:src/a.ts` 或 `foo-bar`）时拆分词元，避免丢失符号边界语义。
    if (/[^A-Za-z0-9_\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(norm)) {
      return null;
    }

    if (CJK_CHAR_RE.test(norm)) {
      // 混合 CJK 与 ASCII 或纯 CJK：所有 CJK 段按 2-gram（单字按 1-gram）AND 联合匹配。
      const cjkTokens: string[] = [];
      for (const m of norm.matchAll(CJK_RUN_RE)) {
        const chars = Array.from(m[0]);
        if (chars.length === 1) {
          cjkTokens.push(escapeFtsToken(chars[0]!));
        } else {
          for (let i = 0; i + 1 < chars.length; i += 1) {
            cjkTokens.push(escapeFtsToken(chars[i]! + chars[i + 1]!));
          }
        }
      }
      for (const m of norm.matchAll(IDENT_WORD_RE)) {
        const w = m[0].toLowerCase();
        if (w.length < 2) return null;
        cjkTokens.push(`${escapeFtsToken(w)}*`);
      }
      if (cjkTokens.length === 0) return null;
      clauses.push(cjkTokens.join(' AND '));
      continue;
    }

    // 纯 ASCII/标识符：要求长度 >= 2 且仅命中词前缀/子词（注意：非前缀子串如 `tus` 查 `status` 在 trigram 中命中，
    // 所以对于 >=3 字符的 ASCII 词，上层可并用 mainDb trigram 或直接命中此处）。
    const lower = norm.toLowerCase();
    if (lower.length < 2) return null;
    clauses.push(`${escapeFtsToken(lower)}*`);
  }
  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

const DERIVED_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS derived_kv (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS derived_scope_watermarks (
    repo_key TEXT NOT NULL,
    line_ref TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    rev_sum INTEGER NOT NULL,
    max_doc_id INTEGER NOT NULL,
    scope_rev INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (repo_key, line_ref)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS derived_note_blobs (
    blob_sha TEXT PRIMARY KEY,
    note_kind TEXT NOT NULL,
    trust_state TEXT,
    supersedes_id TEXT,
    topic TEXT NOT NULL,
    conclusion TEXT NOT NULL,
    meta_zstd BLOB NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS derived_note_refs (
    repo_key TEXT NOT NULL,
    line_ref TEXT NOT NULL,
    doc_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    entity_id TEXT,
    blob_sha TEXT NOT NULL,
    verify_state TEXT,
    verify_reason TEXT,
    updated_at TEXT NOT NULL,
    write_rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo_key, line_ref, doc_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS derived_note_refs_path
    ON derived_note_refs (repo_key, line_ref, path)`,
  `CREATE TABLE IF NOT EXISTS derived_blob_anchors (
    anchor_fold TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    line_ref TEXT NOT NULL,
    doc_id INTEGER NOT NULL,
    PRIMARY KEY (anchor_fold, repo_key, line_ref, doc_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS derived_blob_anchors_scope_doc
    ON derived_blob_anchors (repo_key, line_ref, doc_id)`,
  `CREATE TABLE IF NOT EXISTS derived_note_supersedes (
    repo_key TEXT NOT NULL,
    line_ref TEXT NOT NULL,
    target_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (repo_key, line_ref, target_id, source_id)
  ) WITHOUT ROWID`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS derived_notes_fts USING fts5(
    anchor,
    topic,
    conclusion,
    body,
    content='',
    contentless_delete=1,
    detail='column',
    tokenize='unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS derived_code_blobs (
    blob_sha TEXT NOT NULL,
    parser_key TEXT NOT NULL,
    language TEXT NOT NULL,
    coverage TEXT NOT NULL,
    exact INTEGER,
    byte_size INTEGER NOT NULL,
    non_blank_lines INTEGER,
    facts_zstd BLOB NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (blob_sha, parser_key)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS derived_code_refs (
    repo_key TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    path TEXT NOT NULL,
    language TEXT NOT NULL,
    blob_algo TEXT NOT NULL,
    blob_sha TEXT NOT NULL,
    parser_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    write_rev INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (repo_key, scope_id, path)
  ) WITHOUT ROWID`,
];

export interface DerivedSupersedesEntry {
  targetId: string;
  sourceId: string;
}

export interface DerivedIndexStats {
  dbPath: string;
  fileBacked: boolean;
  noteBlobCount: number;
  noteRefCount: number;
  anchorCount: number;
  supersedesCount: number;
  codeBlobCount: number;
  codeRefCount: number;
}

/**
 * 删除工作区本机派生索引文件（`.workbench/local/index.sqlite` 及其 WAL/SHM 副文件）。
 * 因为派生索引 100% 可从 Git + `.workbench/` 重建，删除它不会造成任何数据丢失。
 */
export function deleteDerivedIndexFiles(workspaceRoot: string): void {
  const base = join(workspaceRoot, DERIVED_INDEX_REL_PATH);
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${base}${suffix}`, { force: true });
  }
}

/**
 * 确定派生索引落盘路径：仅当目标工作区已存在 `.workbench/` 目录时落盘到 `.workbench/local/index.sqlite`，
 * 否则留在 `:memory:`，避免污染未初始化仓库或只读临时目录。
 */
export function resolveDerivedIndexPath(workspaceRoot?: string): string {
  if (!workspaceRoot) return ':memory:';
  const workbenchDir = join(workspaceRoot, '.workbench');
  if (!existsSync(workbenchDir)) return ':memory:';
  return join(workspaceRoot, DERIVED_INDEX_REL_PATH);
}

/**
 * 本机可重建派生索引管理器。
 */
export class DerivedWorkbenchIndex {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly fileBacked: boolean;
  private closed = false;
  private writesSinceMaintenance = 0;

  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    this.fileBacked = dbPath !== ':memory:';
    if (this.fileBacked) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (this.fileBacked) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 派生索引 100% 可重建：若发现旧版 schema_version，直接清表重建避免列缺失。
      let currentVer: string | null = null;
      const kvExists = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'derived_kv'")
        .get() as { name?: string } | undefined;
      if (kvExists?.name === 'derived_kv') {
        const row = this.db
          .prepare("SELECT v FROM derived_kv WHERE k = 'schema_version'")
          .get() as { v?: string } | undefined;
        currentVer = row?.v ?? null;
      }
      if (currentVer !== null && currentVer !== String(DERIVED_INDEX_SCHEMA_VERSION)) {
        for (const tbl of [
          'derived_notes_fts',
          'derived_note_supersedes',
          'derived_blob_anchors',
          'derived_note_refs',
          'derived_note_blobs',
          'derived_scope_watermarks',
          'derived_code_refs',
          'derived_code_blobs',
        ]) {
          this.db.exec(`DROP TABLE IF EXISTS ${tbl}`);
        }
      }
      for (const ddl of DERIVED_DDL) {
        this.db.exec(ddl);
      }
      this.db
        .prepare('INSERT INTO derived_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .run('schema_version', String(DERIVED_INDEX_SCHEMA_VERSION));
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close error
    }
  }

  /**
   * 按文档级增量同步主库 `(repoKey, lineRef)` 下的笔记元数据、锚点、替代链与无正文 FTS5：
   * - 水位未变化时直接返回（零正文读取、零写入）；
   * - 水位变化时先读主库轻量清单 `(doc_id, write_rev, blob_sha)` 与派生库做差集，
   *   仅对新增/修改的 D 篇文档拉取正文并更新，单条修改在 1,000 篇规模下工作量减少 ~1,000×；
   * - 不在同步查询热路径执行 `wal_checkpoint(TRUNCATE)`。
   */
  syncKnowledgeScope(mainDb: DatabaseSync, repoKey: string, lineRef: string): boolean {
    if (this.closed) return false;

    const wm = mainDb
      .prepare(
        `SELECT COUNT(*) AS row_count,
                COALESCE(SUM(write_rev), 0) AS rev_sum,
                COALESCE(MAX(doc_id), 0) AS max_doc_id
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note'`,
      )
      .get(repoKey, lineRef) as { row_count: number; rev_sum: number; max_doc_id: number } | undefined;

    const rowCount = Number(wm?.row_count ?? 0);
    const revSum = Number(wm?.rev_sum ?? 0);
    const maxDocId = Number(wm?.max_doc_id ?? 0);

    const existing = this.db
      .prepare(
        `SELECT row_count, rev_sum, max_doc_id, scope_rev
         FROM derived_scope_watermarks
         WHERE repo_key = ? AND line_ref = ?`,
      )
      .get(repoKey, lineRef) as
      | { row_count: number; rev_sum: number; max_doc_id: number; scope_rev: number }
      | undefined;

    if (
      existing
      && existing.row_count === rowCount
      && existing.rev_sum === revSum
      && existing.max_doc_id === maxDocId
    ) {
      return false;
    }

    // 1) 主库轻量清单（仅读索引列，不碰 meta_json 与 FTS body）
    const mainManifest = mainDb
      .prepare(
        `SELECT doc_id, write_rev, blob_sha
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note'`,
      )
      .all(repoKey, lineRef) as Array<{ doc_id: number | bigint; write_rev: number; blob_sha: string }>;

    const derivedManifest = this.db
      .prepare(
        `SELECT doc_id, write_rev, blob_sha, entity_id
         FROM derived_note_refs
         WHERE repo_key = ? AND line_ref = ?`,
      )
      .all(repoKey, lineRef) as Array<{
        doc_id: number | bigint;
        write_rev: number;
        blob_sha: string;
        entity_id: string | null;
      }>;

    const mainByDoc = new Map<number, { writeRev: number; blobSha: string }>();
    for (const m of mainManifest) {
      mainByDoc.set(Number(m.doc_id), { writeRev: Number(m.write_rev), blobSha: m.blob_sha });
    }
    const derivedByDoc = new Map<number, { writeRev: number; blobSha: string; entityId: string | null }>();
    for (const d of derivedManifest) {
      derivedByDoc.set(Number(d.doc_id), {
        writeRev: Number(d.write_rev),
        blobSha: d.blob_sha,
        entityId: d.entity_id,
      });
    }

    const deletedDocIds: number[] = [];
    for (const oldId of derivedByDoc.keys()) {
      if (!mainByDoc.has(oldId)) {
        deletedDocIds.push(oldId);
      }
    }

    const changedDocIds: number[] = [];
    for (const [docId, m] of mainByDoc) {
      const prev = derivedByDoc.get(docId);
      if (!prev || prev.writeRev !== m.writeRev || prev.blobSha !== m.blobSha) {
        changedDocIds.push(docId);
      }
    }

    // 2) 仅对发生新增/修改的 D 篇文档拉取完整载荷与正文
    type FullNoteRow = {
      doc_id: number | bigint;
      path: string;
      entity_id: string | null;
      blob_sha: string;
      verify_state: string | null;
      verify_reason: string | null;
      meta_json: string;
      updated_at: string;
      write_rev: number;
      note_id: string | null;
      anchor: string | null;
      topic: string | null;
      conclusion: string | null;
      body: string | null;
    };
    const changedRows: FullNoteRow[] = [];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < changedDocIds.length; i += CHUNK_SIZE) {
      const chunk = changedDocIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const chunkRows = mainDb
        .prepare(
          `SELECT kf.doc_id, kf.path, kf.entity_id, kf.blob_sha, kf.verify_state, kf.verify_reason,
                  kf.meta_json, kf.updated_at, kf.write_rev, f.note_id, f.anchor, f.topic, f.conclusion, f.body
           FROM workbench_knowledge_files kf
           LEFT JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
           WHERE kf.doc_id IN (${placeholders})`,
        )
        .all(...chunk) as FullNoteRow[];
      changedRows.push(...chunkRows);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delFts = this.db.prepare('DELETE FROM derived_notes_fts WHERE rowid = ?');
      const delRef = this.db.prepare('DELETE FROM derived_note_refs WHERE repo_key = ? AND line_ref = ? AND doc_id = ?');
      const delAnchors = this.db.prepare('DELETE FROM derived_blob_anchors WHERE repo_key = ? AND line_ref = ? AND doc_id = ?');
      const delSupersedesBySource = this.db.prepare(
        'DELETE FROM derived_note_supersedes WHERE repo_key = ? AND line_ref = ? AND source_id = ?',
      );

      // 删除已移除与待重写的旧文档索引条目
      const docsToClear = [...deletedDocIds, ...changedDocIds.filter(id => derivedByDoc.has(id))];
      for (const docId of docsToClear) {
        delFts.run(docId);
        delRef.run(repoKey, lineRef, docId);
        delAnchors.run(repoKey, lineRef, docId);
        const prevEntityId = derivedByDoc.get(docId)?.entityId;
        if (prevEntityId) {
          delSupersedesBySource.run(repoKey, lineRef, prevEntityId);
        }
      }

      const hasBlob = this.db.prepare('SELECT 1 FROM derived_note_blobs WHERE blob_sha = ?');
      const insBlob = this.db.prepare(
        `INSERT OR IGNORE INTO derived_note_blobs
          (blob_sha, note_kind, trust_state, supersedes_id, topic, conclusion, meta_zstd)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insRef = this.db.prepare(
        `INSERT INTO derived_note_refs
          (repo_key, line_ref, doc_id, path, entity_id, blob_sha, verify_state, verify_reason, updated_at, write_rev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insAnchor = this.db.prepare(
        `INSERT OR IGNORE INTO derived_blob_anchors (anchor_fold, repo_key, line_ref, doc_id)
         VALUES (?, ?, ?, ?)`,
      );
      const insSupersedes = this.db.prepare(
        `INSERT OR IGNORE INTO derived_note_supersedes (repo_key, line_ref, target_id, source_id)
         VALUES (?, ?, ?, ?)`,
      );
      const insFts = this.db.prepare(
        `INSERT INTO derived_notes_fts (rowid, anchor, topic, conclusion, body)
         VALUES (?, ?, ?, ?, ?)`,
      );

      for (const r of changedRows) {
        const docId = Number(r.doc_id);
        const meta = parseMetaJson(r.meta_json);
        const noteKind = typeof meta['noteKind'] === 'string'
          ? meta['noteKind']
          : typeof meta['kind'] === 'string'
            ? meta['kind']
            : 'understanding';
        const trustState = typeof meta['trustState'] === 'string' ? meta['trustState'] : null;
        const supersedesId =
          typeof meta['supersedes'] === 'string' && meta['supersedes'].trim().length > 0
            ? meta['supersedes'].trim()
            : null;
        const topic = r.topic ?? (typeof meta['topic'] === 'string' ? meta['topic'] : '');
        const conclusion = r.conclusion ?? (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
        const primaryAnchor = r.anchor ?? (typeof meta['anchor'] === 'string' ? meta['anchor'] : '');

        if (!hasBlob.get(r.blob_sha)) {
          insBlob.run(
            r.blob_sha,
            noteKind,
            trustState,
            supersedesId,
            topic,
            conclusion,
            compressDerivedPayload(r.meta_json),
          );
        }

        const sourceId = r.entity_id ?? r.note_id ?? null;
        insRef.run(
          repoKey,
          lineRef,
          docId,
          r.path,
          sourceId,
          r.blob_sha,
          r.verify_state ?? null,
          r.verify_reason ?? null,
          r.updated_at,
          Number(r.write_rev),
        );

        const anchors = new Set<string>();
        if (primaryAnchor) anchors.add(primaryAnchor);
        if (Array.isArray(meta['anchors'])) {
          for (const a of meta['anchors']) {
            if (typeof a === 'string' && a.length > 0) anchors.add(a);
          }
        }
        if (Array.isArray(meta['extraAnchors'])) {
          for (const a of meta['extraAnchors']) {
            if (typeof a === 'string' && a.length > 0) anchors.add(a);
          }
        }
        for (const a of anchors) {
          insAnchor.run(unicodeCaseFold(a), repoKey, lineRef, docId);
        }

        if (supersedesId && sourceId) {
          insSupersedes.run(repoKey, lineRef, supersedesId, sourceId);
        }

        const anchorText = [...anchors].join(' ');
        insFts.run(
          docId,
          tokenizeForDerivedFts(anchorText),
          tokenizeForDerivedFts(topic),
          tokenizeForDerivedFts(conclusion),
          tokenizeForDerivedFts(r.body ?? ''),
        );
      }

      const nextScopeRev = (existing?.scope_rev ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO derived_scope_watermarks (repo_key, line_ref, row_count, rev_sum, max_doc_id, scope_rev)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_key, line_ref) DO UPDATE SET
             row_count = excluded.row_count,
             rev_sum = excluded.rev_sum,
             max_doc_id = excluded.max_doc_id,
             scope_rev = excluded.scope_rev`,
        )
        .run(repoKey, lineRef, rowCount, revSum, maxDocId, nextScopeRev);

      this.db.exec('COMMIT');
      this.writesSinceMaintenance += changedRows.length + deletedDocIds.length;
      if (this.writesSinceMaintenance >= 500) {
        this.writesSinceMaintenance = 0;
        // 查询热路径仅执行轻量 FTS 段合并，不执行阻塞式 wal_checkpoint(TRUNCATE)。
        try {
          this.db.exec("INSERT INTO derived_notes_fts(derived_notes_fts, rank) VALUES('merge', 64)");
        } catch {
          // ignore
        }
      }
      return true;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * 仅用无正文 FTS5（支持 2 字 CJK 与驼峰子词）+ `derived_blob_anchors` 覆盖索引快速召回候选 `doc_id`。
   * 返回 `null` 时表示当前查询包含需要全表精确扫描的语法/组合音标，调用方安全回退。
   */
  searchNoteDocIds(
    mainDb: DatabaseSync,
    repoKey: string,
    lineRef: string,
    rawTerms: readonly string[],
  ): number[] | null {
    if (this.closed) return null;
    const matchExpr = buildDerivedFtsQuery(rawTerms);
    if (!matchExpr) return null;

    this.syncKnowledgeScope(mainDb, repoKey, lineRef);

    const rows = this.db
      .prepare(
        `SELECT r.doc_id
         FROM derived_notes_fts f
         JOIN derived_note_refs r ON r.doc_id = f.rowid
         WHERE derived_notes_fts MATCH ?
           AND r.repo_key = ? AND r.line_ref = ?`,
      )
      .all(matchExpr, repoKey, lineRef) as Array<{ doc_id: number | bigint }>;

    return rows.map(r => Number(r.doc_id));
  }

  /** 按规范化锚点（精确匹配）O(log N) 查 `doc_id` 列表。 */
  findDocIdsByExactAnchor(
    mainDb: DatabaseSync,
    repoKey: string,
    lineRef: string,
    anchor: string,
  ): number[] {
    if (this.closed) return [];
    this.syncKnowledgeScope(mainDb, repoKey, lineRef);
    const fold = unicodeCaseFold(anchor);
    const rows = this.db
      .prepare(
        `SELECT doc_id
         FROM derived_blob_anchors
         WHERE anchor_fold = ? AND repo_key = ? AND line_ref = ?`,
      )
      .all(fold, repoKey, lineRef) as Array<{ doc_id: number | bigint }>;
    return rows.map(r => Number(r.doc_id));
  }

  /** 按锚点子串匹配（仅扫描 `derived_blob_anchors` 覆盖索引，不碰 `meta_json` / `json_each`）查候选 `doc_id`。 */
  findDocIdsByAnchorTerms(
    mainDb: DatabaseSync,
    repoKey: string,
    lineRef: string,
    termsLower: readonly string[],
  ): number[] {
    if (this.closed || termsLower.length === 0) return [];
    this.syncKnowledgeScope(mainDb, repoKey, lineRef);
    const likeClauses = termsLower.map(() => `anchor_fold LIKE ? ESCAPE '\\'`).join(' OR ');
    const params = termsLower.map(t => `%${t.replace(/[\\%_]/g, ch => `\\${ch}`)}%`);
    const rows = this.db
      .prepare(
        `SELECT DISTINCT doc_id
         FROM derived_blob_anchors
         WHERE repo_key = ? AND line_ref = ? AND (${likeClauses})`,
      )
      .all(repoKey, lineRef, ...params) as Array<{ doc_id: number | bigint }>;
    return rows.map(r => Number(r.doc_id));
  }

  /** 直接从 `derived_note_supersedes` 覆盖索引读取替代链关系，避免全表 `json_extract`。 */
  listSupersedes(mainDb: DatabaseSync, repoKey: string, lineRef: string): DerivedSupersedesEntry[] {
    if (this.closed) return [];
    this.syncKnowledgeScope(mainDb, repoKey, lineRef);
    const rows = this.db
      .prepare(
        `SELECT target_id, source_id
         FROM derived_note_supersedes
         WHERE repo_key = ? AND line_ref = ?`,
      )
      .all(repoKey, lineRef) as Array<{ target_id: string; source_id: string }>;
    return rows.map(r => ({ targetId: r.target_id, sourceId: r.source_id }));
  }

  /** 离线/空闲维护：清理孤儿内容寻址 blob、合并 FTS5 段并回收空闲页。 */
  runMaintenance(): void {
    if (this.closed) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(
          `DELETE FROM derived_note_blobs
           WHERE blob_sha NOT IN (SELECT DISTINCT blob_sha FROM derived_note_refs)`,
        );
        this.db.exec(
          `DELETE FROM derived_code_blobs
           WHERE NOT EXISTS (
             SELECT 1 FROM derived_code_refs r
             WHERE r.blob_sha = derived_code_blobs.blob_sha
               AND r.parser_key = derived_code_blobs.parser_key
           )`,
        );
        this.db.exec('COMMIT');
      } catch {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
      this.db.exec("INSERT INTO derived_notes_fts(derived_notes_fts, rank) VALUES('merge', 64)");
      if (this.fileBacked) {
        this.db.exec('PRAGMA incremental_vacuum(64);');
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // 维护失败不影响主查询正确性。
    }
  }

  /** 返回当前派生索引表统计（用于可观测性与基准测试）。 */
  getStats(): DerivedIndexStats {
    const count = (table: string): number => {
      const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number } | undefined;
      return Number(row?.c ?? 0);
    };
    return {
      dbPath: this.dbPath,
      fileBacked: this.fileBacked,
      noteBlobCount: count('derived_note_blobs'),
      noteRefCount: count('derived_note_refs'),
      anchorCount: count('derived_blob_anchors'),
      supersedesCount: count('derived_note_supersedes'),
      codeBlobCount: count('derived_code_blobs'),
      codeRefCount: count('derived_code_refs'),
    };
  }
}
