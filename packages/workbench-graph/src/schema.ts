import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const WORKBENCH_SCHEMA_VERSION = 1;

export interface WorkbenchSqlStore {
  readonly db: DatabaseSync;
  atomic<T>(operation: () => T): T;
}

export interface StandaloneSqlStore extends WorkbenchSqlStore {
  close(): void;
}

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS workbench_knowledge_files (
    repo_key TEXT NOT NULL,
    line_ref TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    blob_sha TEXT NOT NULL,
    verify_state TEXT,
    verify_reason TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (repo_key, line_ref, path)
  )`,
  `CREATE INDEX IF NOT EXISTS workbench_kf_blob
    ON workbench_knowledge_files (repo_key, line_ref, blob_sha)`,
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
  `CREATE INDEX IF NOT EXISTS workbench_arch_repo_time
    ON workbench_arch_snapshots (repo_key, created_at DESC)`,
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
  `CREATE INDEX IF NOT EXISTS workbench_epics_repo
    ON workbench_epics (repo_key, status, updated_at DESC)`,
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
  `CREATE INDEX IF NOT EXISTS workbench_gate_ticket
    ON workbench_gate_runs (ticket_id, attempt DESC)`,
];

let savepointCounter = 0;

/**
 * Wrap a `node:sqlite` `DatabaseSync` with nested `SAVEPOINT` transaction support.
 */
export function wrapDatabaseSync(db: DatabaseSync): WorkbenchSqlStore {
  return {
    db,
    atomic<T>(operation: () => T): T {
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
          // Best-effort rollback if DB is already closing or rolled back.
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

/**
 * Idempotently create the 5 `workbench_*` tables + FTS5 trigram virtual table.
 * Never alters existing `dsh-superagent` tables or overwrites `kv['schema']`.
 */
export function ensureWorkbenchSchema(store: WorkbenchSqlStore): void {
  store.atomic(() => {
    for (const ddl of SCHEMA_STATEMENTS) {
      store.db.exec(ddl);
    }
    const kvRow = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
      .get() as { name?: string } | undefined;
    if (kvRow?.name === 'kv') {
      const cols = store.db.prepare('PRAGMA table_info(kv)').all() as Array<{ name?: string }>;
      const colNames = cols.map(c => c.name).filter((n): n is string => typeof n === 'string');
      if (colNames.includes('k') && colNames.includes('v')) {
        store.db
          .prepare('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
          .run('workbench-schema', String(WORKBENCH_SCHEMA_VERSION));
      } else if (colNames.includes('key') && colNames.includes('value')) {
        store.db
          .prepare('INSERT INTO kv("key", value) VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET value = excluded.value')
          .run('workbench-schema', String(WORKBENCH_SCHEMA_VERSION));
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
