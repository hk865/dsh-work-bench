import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeForFtsTrigram } from './note-helpers.js';

export const WORKBENCH_SCHEMA_VERSION = 3;

export interface WorkbenchSqlStore {
  readonly db: DatabaseSync;
  atomic<T>(operation: () => T): T;
}

export interface StandaloneSqlStore extends WorkbenchSqlStore {
  close(): void;
}

const KNOWLEDGE_FILES_V2_COLUMNS = `(
  doc_id        INTEGER PRIMARY KEY,
  repo_key      TEXT NOT NULL,
  line_ref      TEXT NOT NULL,
  path          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  blob_sha      TEXT NOT NULL,
  verify_state  TEXT,
  verify_reason TEXT,
  meta_json     TEXT NOT NULL DEFAULT '{}',
  updated_at    TEXT NOT NULL,
  entity_id     TEXT,
  codec_rev     INTEGER NOT NULL DEFAULT 0,
  write_rev     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (repo_key, line_ref, path)
)`;

const TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS workbench_knowledge_files ${KNOWLEDGE_FILES_V2_COLUMNS}`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS workbench_notes_fts USING fts5(
    repo_key UNINDEXED,
    note_id UNINDEXED,
    anchor,
    topic,
    conclusion,
    body,
    tokenize = 'trigram'
  )`,
  `CREATE TABLE IF NOT EXISTS workbench_arch_snapshots (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    commit_oid TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workbench_epics (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    root_ticket_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    mode TEXT NOT NULL,
    dag_json TEXT NOT NULL,
    contracts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workbench_gate_runs (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    pr_number INTEGER,
    attempt INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    k3_effects TEXT NOT NULL,
    reviewer_session_id TEXT,
    evidence_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workbench_code_files (
    file_id         INTEGER PRIMARY KEY,
    repo_key        TEXT NOT NULL,
    scope_id        TEXT NOT NULL,
    path            TEXT NOT NULL,
    language        TEXT NOT NULL CHECK (language IN ('typescript', 'python', 'cpp')),
    blob_algo       TEXT NOT NULL,
    blob_sha        TEXT NOT NULL,
    parser_key      TEXT NOT NULL,
    coverage        TEXT NOT NULL CHECK (coverage IN ('full', 'partial', 'error')),
    exact           INTEGER CHECK (exact IN (0, 1)),
    byte_size       INTEGER NOT NULL CHECK (byte_size >= 0),
    non_blank_lines INTEGER CHECK (non_blank_lines IS NULL OR non_blank_lines >= 0),
    facts_json      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    write_rev       INTEGER NOT NULL DEFAULT 1,
    UNIQUE (repo_key, scope_id, path)
  )`,
];

const REQUIRED_CODE_FILES_COLUMNS = [
  'file_id',
  'repo_key',
  'scope_id',
  'path',
  'language',
  'blob_algo',
  'blob_sha',
  'parser_key',
  'coverage',
  'exact',
  'byte_size',
  'non_blank_lines',
  'facts_json',
  'updated_at',
  'write_rev',
] as const;

const INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS workbench_kf_blob
    ON workbench_knowledge_files (repo_key, line_ref, blob_sha)`,
  `CREATE INDEX IF NOT EXISTS workbench_kf_entity
    ON workbench_knowledge_files (repo_key, line_ref, kind, entity_id, path)
    WHERE entity_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS workbench_arch_repo_time
    ON workbench_arch_snapshots (repo_key, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS workbench_epics_repo
    ON workbench_epics (repo_key, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS workbench_gate_ticket
    ON workbench_gate_runs (ticket_id, attempt DESC)`,
  `CREATE INDEX IF NOT EXISTS workbench_gate_epic_node
    ON workbench_gate_runs (json_extract(evidence_json, '$.epicId'), json_extract(evidence_json, '$.nodeId'), created_at ASC, attempt ASC)
    WHERE json_valid(evidence_json) = 1`,
];

function extractLegacyEntityId(kind: string, metaJson: string): string | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(metaJson) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  if (!parsed || typeof parsed['decodeError'] === 'string') return null;
  if (kind === 'note' && typeof parsed['noteId'] === 'string' && parsed['noteId'].length > 0) {
    return parsed['noteId'];
  }
  if (kind === 'module' && typeof parsed['moduleId'] === 'string' && parsed['moduleId'].length > 0) {
    return parsed['moduleId'];
  }
  return null;
}

function migrateKnowledgeFilesV1ToV2(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS workbench_knowledge_files_v2');
  db.exec(`CREATE TABLE workbench_knowledge_files_v2 ${KNOWLEDGE_FILES_V2_COLUMNS}`);

  const legacyRows = db
    .prepare(
      `SELECT repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at
       FROM workbench_knowledge_files
       ORDER BY repo_key ASC, line_ref ASC, path ASC`,
    )
    .all() as Array<{
      repo_key: string;
      line_ref: string;
      path: string;
      kind: string;
      blob_sha: string;
      verify_state: string | null;
      verify_reason: string | null;
      meta_json: string;
      updated_at: string;
    }>;

  const insertV2 = db.prepare(
    `INSERT INTO workbench_knowledge_files_v2
      (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
     RETURNING doc_id`,
  );

  const noteDocsByRepoKeyNoteId = new Map<string, number[]>();
  for (const row of legacyRows) {
    const metaJson = typeof row.meta_json === 'string' && row.meta_json.length > 0 ? row.meta_json : '{}';
    const entityId = extractLegacyEntityId(row.kind, metaJson);
    const inserted = insertV2.get(
      row.repo_key,
      row.line_ref,
      row.path,
      row.kind,
      row.blob_sha,
      row.verify_state ?? null,
      row.verify_reason ?? null,
      metaJson,
      row.updated_at,
      entityId,
    ) as { doc_id: number | bigint };
    if (row.kind === 'note' && entityId !== null) {
      const k = `${row.repo_key}\0${entityId}`;
      const list = noteDocsByRepoKeyNoteId.get(k);
      const docId = Number(inserted.doc_id);
      if (list) list.push(docId);
      else noteDocsByRepoKeyNoteId.set(k, [docId]);
    }
  }

  db.exec('DROP TABLE workbench_knowledge_files');
  db.exec('ALTER TABLE workbench_knowledge_files_v2 RENAME TO workbench_knowledge_files');

  const oldFtsRows = db
    .prepare('SELECT repo_key, note_id, anchor, topic, conclusion, body FROM workbench_notes_fts')
    .all() as Array<{
      repo_key: string;
      note_id: string;
      anchor: string;
      topic: string;
      conclusion: string;
      body: string;
    }>;

  const ftsCounts = new Map<string, number>();
  for (const row of oldFtsRows) {
    const k = `${row.repo_key}\0${row.note_id}`;
    ftsCounts.set(k, (ftsCounts.get(k) ?? 0) + 1);
  }

  db.exec('DELETE FROM workbench_notes_fts');

  const insertFtsWithRowid = db.prepare(
    'INSERT INTO workbench_notes_fts (rowid, repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const row of oldFtsRows) {
    const k = `${row.repo_key}\0${row.note_id}`;
    const docIds = noteDocsByRepoKeyNoteId.get(k);
    if (ftsCounts.get(k) === 1 && docIds && docIds.length === 1) {
      insertFtsWithRowid.run(
        docIds[0]!,
        row.repo_key,
        row.note_id,
        normalizeForFtsTrigram(row.anchor),
        normalizeForFtsTrigram(row.topic),
        normalizeForFtsTrigram(row.conclusion),
        normalizeForFtsTrigram(row.body),
      );
    }
  }
}

let savepointCounter = 0;

/**
 * Wrap a `node:sqlite` `DatabaseSync` with nested transaction support.
 *
 * 最外层事务必须使用 `BEGIN IMMEDIATE`：WAL 下若先用延迟 `BEGIN`/`SAVEPOINT`
 * 读取再写入，两个独立连接可能分别持有旧快照并在后写方触发
 * `SQLITE_BUSY_SNAPSHOT`。先取得写锁可让并发调用方在 SQLite busy timeout 内
 * 排队，而不是在读到陈旧快照后失败。调用方已处于事务内时仍使用嵌套 SAVEPOINT。
 */
export function wrapDatabaseSync(db: DatabaseSync): WorkbenchSqlStore {
  // node:sqlite 默认 busy timeout 为 0；独立文件库连接需要给 BEGIN IMMEDIATE 的排队窗口。
  db.exec('PRAGMA busy_timeout = 5000;');
  return {
    db,
    atomic<T>(operation: () => T): T {
      if (db.isTransaction) {
        savepointCounter += 1;
        const sp = `wb_sp_${savepointCounter}`;
        db.exec(`SAVEPOINT ${sp}`);
        try {
          const result = operation();
          db.exec(`RELEASE SAVEPOINT ${sp}`);
          return result;
        } catch (error) {
          try {
            db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            db.exec(`RELEASE SAVEPOINT ${sp}`);
          } catch {
            // 数据库已关闭或外层已回滚时仅尽力恢复，原始错误必须保留。
          }
          throw error;
        }
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 数据库已关闭或 SQLite 已自动回滚时仅尽力恢复，原始错误必须保留。
        }
        throw error;
      }
    },
  };
}

/**
 * Open a standalone `node:sqlite` database (file-backed WAL or `:memory:`) and initialize M2–M4 tables.
 */
export function createStandaloneSqlStore(dbPath = ':memory:'): StandaloneSqlStore {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  const wrapped = wrapDatabaseSync(db);
  ensureWorkbenchSchema(wrapped);
  return {
    db: wrapped.db,
    atomic: wrapped.atomic,
    close(): void {
      db.close();
    },
  };
}

type KvSchemaBinding =
  | { present: false }
  | { present: true; keyCol: 'k' | 'key'; valCol: 'v' | 'value'; rawVersion: string | null };

function inspectKvSchema(db: DatabaseSync): KvSchemaBinding {
  const kvRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
    .get() as { name?: string } | undefined;
  if (kvRow?.name !== 'kv') return { present: false };

  const cols = db.prepare('PRAGMA table_info(kv)').all() as Array<{ name?: string }>;
  const colNames = cols.map(c => c.name).filter((n): n is string => typeof n === 'string');
  if (colNames.includes('k') && colNames.includes('v')) {
    const existing = db.prepare('SELECT v FROM kv WHERE k = ?').get('workbench-schema') as { v?: string } | undefined;
    return { present: true, keyCol: 'k', valCol: 'v', rawVersion: existing?.v ?? null };
  }
  if (colNames.includes('key') && colNames.includes('value')) {
    const existing = db.prepare('SELECT value FROM kv WHERE "key" = ?').get('workbench-schema') as
      | { value?: string }
      | undefined;
    return { present: true, keyCol: 'key', valCol: 'value', rawVersion: existing?.value ?? null };
  }
  return { present: false };
}

/**
 * Idempotently create the 6 `workbench_*` tables + FTS5 trigram virtual table,
 * migrating v1→v2 and v2→v3 atomically while refusing to silently downgrade future versions.
 * Never alters existing `dsh-superagent` tables or overwrites `kv['schema']`.
 */
export function ensureWorkbenchSchema(store: WorkbenchSqlStore): void {
  store.atomic(() => {
    const kv = inspectKvSchema(store.db);
    let storedVersion: number | null = null;
    if (kv.present && kv.rawVersion !== null) {
      if (!/^[1-9]\d*$/.test(kv.rawVersion)) {
        throw new Error(`Invalid workbench-schema version in kv: ${kv.rawVersion}`);
      }
      storedVersion = Number(kv.rawVersion);
      if (storedVersion > WORKBENCH_SCHEMA_VERSION) {
        throw new Error(
          `Database workbench-schema v${storedVersion} is newer than supported v${WORKBENCH_SCHEMA_VERSION}; refusing downgrade`,
        );
      }
    }

    for (const ddl of TABLE_STATEMENTS) {
      store.db.exec(ddl);
    }

    const kfCols = store.db.prepare('PRAGMA table_info(workbench_knowledge_files)').all() as Array<{ name?: string }>;
    const kfColNames = new Set(kfCols.map(c => c.name).filter((n): n is string => typeof n === 'string'));
    if (!kfColNames.has('doc_id') || !kfColNames.has('entity_id') || !kfColNames.has('codec_rev') || !kfColNames.has('write_rev')) {
      migrateKnowledgeFilesV1ToV2(store.db);
    }

    const cfCols = store.db.prepare('PRAGMA table_info(workbench_code_files)').all() as Array<{ name?: string }>;
    const cfColNames = new Set(cfCols.map(c => c.name).filter((n): n is string => typeof n === 'string'));
    for (const col of REQUIRED_CODE_FILES_COLUMNS) {
      if (!cfColNames.has(col)) {
        throw new Error(`Incompatible workbench_code_files table: missing column "${col}"`);
      }
    }

    for (const ddl of INDEX_STATEMENTS) {
      store.db.exec(ddl);
    }

    // 一次性幂等规范化既有 FTS5 文本中的非 ASCII 连字与特殊大小写折叠字符（不改动表结构，仅对变化行原地重写）。
    let ftsNormDone = false;
    if (kv.present) {
      const normRow = store.db
        .prepare(
          kv.keyCol === 'k'
            ? 'SELECT v AS val FROM kv WHERE k = ?'
            : 'SELECT value AS val FROM kv WHERE "key" = ?',
        )
        .get('workbench-fts-norm') as { val?: unknown } | undefined;
      ftsNormDone = normRow?.val === '1';
    }
    if (!ftsNormDone) {
      const ftsRows = store.db
        .prepare('SELECT rowid, repo_key, note_id, anchor, topic, conclusion, body FROM workbench_notes_fts')
        .all() as Array<{
          rowid: number | bigint;
          repo_key: string;
          note_id: string;
          anchor: string;
          topic: string;
          conclusion: string;
          body: string;
        }>;
      const delStmt = store.db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?');
      const insStmt = store.db.prepare(
        'INSERT INTO workbench_notes_fts (rowid, repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const r of ftsRows) {
        const na = normalizeForFtsTrigram(r.anchor);
        const nt = normalizeForFtsTrigram(r.topic);
        const nc = normalizeForFtsTrigram(r.conclusion);
        const nb = normalizeForFtsTrigram(r.body);
        if (na !== r.anchor || nt !== r.topic || nc !== r.conclusion || nb !== r.body) {
          const rid = Number(r.rowid);
          delStmt.run(rid);
          insStmt.run(rid, r.repo_key, r.note_id, na, nt, nc, nb);
        }
      }
      if (kv.present) {
        if (kv.keyCol === 'k') {
          store.db
            .prepare('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
            .run('workbench-fts-norm', '1');
        } else {
          store.db
            .prepare('INSERT INTO kv("key", value) VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET value = excluded.value')
            .run('workbench-fts-norm', '1');
        }
      }
    }

    if (kv.present && (storedVersion === null || storedVersion < WORKBENCH_SCHEMA_VERSION)) {
      const targetVersion = String(WORKBENCH_SCHEMA_VERSION);
      if (kv.keyCol === 'k') {
        store.db
          .prepare('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
          .run('workbench-schema', targetVersion);
      } else {
        store.db
          .prepare('INSERT INTO kv("key", value) VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET value = excluded.value')
          .run('workbench-schema', targetVersion);
      }
    }
  });
}

function isSqlStoreLike(value: unknown): value is WorkbenchSqlStore {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { db?: unknown; atomic?: unknown };
  return (
    candidate.db !== undefined
    && candidate.db !== null
    && typeof (candidate.db as { exec?: unknown }).exec === 'function'
    && typeof (candidate.db as { prepare?: unknown }).prepare === 'function'
    && typeof candidate.atomic === 'function'
  );
}

/**
 * Reuse `ctx.orchestrator.store` when running inside `dsh-superagent`, otherwise open a standalone SQLite store.
 */
export function resolveSharedSqlStore(
  ctx: { get?: (key: string) => unknown },
  fallbackDbPath = ':memory:',
): { store: WorkbenchSqlStore; owned: boolean; close: () => void } {
  const orchestrator = ctx.get?.('orchestrator') as { store?: unknown } | undefined;
  if (orchestrator && isSqlStoreLike(orchestrator.store)) {
    ensureWorkbenchSchema(orchestrator.store);
    return {
      store: orchestrator.store,
      owned: false,
      close: () => undefined,
    };
  }
  const standalone = createStandaloneSqlStore(fallbackDbPath);
  return {
    store: standalone,
    owned: true,
    close: () => standalone.close(),
  };
}
