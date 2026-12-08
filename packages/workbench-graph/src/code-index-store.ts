import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MAX_RECORD_BYTES,
  validateCodeFileFactsV1,
  type CodeFileIndexRecord,
  type CodeIndexCoverage,
  type CodeIndexLanguage,
  type CodeIndexStore,
} from '@dsh-workbench/code-analysis';
import type { WorkbenchSqlStore } from './schema.js';
import {
  compressDerivedPayload,
  decompressDerivedPayload,
  type DerivedWorkbenchIndex,
} from './derived-index.js';

export interface SqlCodeIndexStoreOptions {
  maxRecordBytes?: number;
  /** 可选可重建派生索引库：启用时代码事实以内容寻址 `(blob_sha, parser_key)` + Zstd 落库，跨 Worktree 零复制。 */
  derivedIndex?: DerivedWorkbenchIndex;
}

type SqlCodeFileRow = {
  file_id: number | bigint;
  repo_key: string;
  scope_id: string;
  path: string;
  language: CodeIndexLanguage;
  blob_algo: string;
  blob_sha: string;
  parser_key: string;
  coverage: CodeIndexCoverage;
  exact: number | null;
  byte_size: number;
  non_blank_lines: number | null;
  facts_json: string;
  updated_at: string;
  write_rev: number;
};

/**
 * SQLite-backed implementation of M1 `CodeIndexStore` backed by the 6th Workbench table `workbench_code_files`.
 */
export class SqlCodeIndexStore implements CodeIndexStore {
  readonly instanceId = randomUUID();
  private readonly maxRecordBytes: number;
  private readonly derivedIndex?: DerivedWorkbenchIndex;
  private closed = false;

  constructor(
    private readonly store: WorkbenchSqlStore,
    options: SqlCodeIndexStoreOptions = {},
  ) {
    this.maxRecordBytes = Math.max(1024, options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES);
    this.derivedIndex = options.derivedIndex;
  }

  isOpen(): boolean {
    return !this.closed;
  }

  markClosed(): void {
    this.closed = true;
  }

  getByPath(repoKey: string, scopeId: string, path: string): CodeFileIndexRecord | null {
    if (this.closed) return null;
    if (this.derivedIndex && this.derivedIndex.isOpen()) {
      try {
        const dRow = this.derivedIndex.db
          .prepare(
            `SELECT r.repo_key, r.scope_id, r.path, r.language, r.blob_algo, r.blob_sha, r.parser_key,
                    r.updated_at, r.write_rev, b.coverage, b.exact, b.byte_size, b.non_blank_lines, b.facts_zstd
             FROM derived_code_refs r
             JOIN derived_code_blobs b ON b.blob_sha = r.blob_sha AND b.parser_key = r.parser_key
             WHERE r.repo_key = ? AND r.scope_id = ? AND r.path = ?`,
          )
          .get(repoKey, scopeId, path) as
          | {
              repo_key: string;
              scope_id: string;
              path: string;
              language: CodeIndexLanguage;
              blob_algo: string;
              blob_sha: string;
              parser_key: string;
              updated_at: string;
              write_rev: number;
              coverage: CodeIndexCoverage;
              exact: number | null;
              byte_size: number;
              non_blank_lines: number | null;
              facts_zstd: Uint8Array;
            }
          | undefined;
        if (dRow && dRow.blob_algo === 'raw-sha256') {
          const parsedRaw = JSON.parse(decompressDerivedPayload(dRow.facts_zstd)) as unknown;
          const facts = validateCodeFileFactsV1(parsedRaw);
          if (facts) {
            return {
              repoKey: dRow.repo_key,
              scopeId: dRow.scope_id,
              path: dRow.path,
              language: dRow.language,
              blobAlgo: 'raw-sha256',
              blobSha: dRow.blob_sha,
              parserKey: dRow.parser_key,
              coverage: dRow.coverage,
              exact: dRow.exact === null ? null : dRow.exact === 1,
              byteSize: dRow.byte_size,
              nonBlankLines: dRow.non_blank_lines,
              facts,
              updatedAt: dRow.updated_at,
              writeRev: Number(dRow.write_rev),
            };
          }
        }
      } catch {
        // 派生缓存损坏或未命中时安全回退至主表。
      }
    }
    try {
      const row = this.store.db
        .prepare(
          `SELECT file_id, repo_key, scope_id, path, language, blob_algo, blob_sha, parser_key,
                  coverage, exact, byte_size, non_blank_lines, facts_json, updated_at, write_rev
           FROM workbench_code_files
           WHERE repo_key = ? AND scope_id = ? AND path = ?`,
        )
        .get(repoKey, scopeId, path) as SqlCodeFileRow | undefined;
      if (!row || row.blob_algo !== 'raw-sha256') return null;

      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(row.facts_json) as unknown;
      } catch {
        return null;
      }
      const facts = validateCodeFileFactsV1(parsedRaw);
      if (!facts) return null;

      return {
        repoKey: row.repo_key,
        scopeId: row.scope_id,
        path: row.path,
        language: row.language,
        blobAlgo: 'raw-sha256',
        blobSha: row.blob_sha,
        parserKey: row.parser_key,
        coverage: row.coverage,
        exact: row.exact === null ? null : row.exact === 1,
        byteSize: row.byte_size,
        nonBlankLines: row.non_blank_lines,
        facts,
        updatedAt: row.updated_at,
        writeRev: Number(row.write_rev),
      };
    } catch {
      return null;
    }
  }

  upsertIfUnchanged(record: CodeFileIndexRecord, expectedWriteRev: number | null): boolean {
    if (this.closed) return false;
    const factsJson = JSON.stringify(record.facts);
    if (Buffer.byteLength(factsJson, 'utf8') > this.maxRecordBytes) {
      return false;
    }
    const exactInt = record.exact === null ? null : record.exact ? 1 : 0;

    if (this.derivedIndex && this.derivedIndex.isOpen()) {
      const db = this.derivedIndex.db;
      db.exec('BEGIN IMMEDIATE');
      try {
        const cur = db
          .prepare(
            `SELECT blob_sha, parser_key, language, blob_algo, write_rev
             FROM derived_code_refs
             WHERE repo_key = ? AND scope_id = ? AND path = ?`,
          )
          .get(record.repoKey, record.scopeId, record.path) as
          | { blob_sha: string; parser_key: string; language: string; blob_algo: string; write_rev: number }
          | undefined;
        const isSameRef =
          cur !== undefined
          && cur.blob_sha === record.blobSha
          && cur.parser_key === record.parserKey
          && cur.language === record.language
          && cur.blob_algo === record.blobAlgo;

        if (expectedWriteRev === null && cur) {
          db.exec('COMMIT');
          return isSameRef;
        }
        if (expectedWriteRev !== null && (!cur || Number(cur.write_rev) !== expectedWriteRev)) {
          db.exec('COMMIT');
          return false;
        }
        const blobExists = db
          .prepare('SELECT 1 FROM derived_code_blobs WHERE blob_sha = ? AND parser_key = ?')
          .get(record.blobSha, record.parserKey);
        if (!blobExists) {
          db.prepare(
            `INSERT OR IGNORE INTO derived_code_blobs
              (blob_sha, parser_key, language, coverage, exact, byte_size, non_blank_lines, facts_zstd, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            record.blobSha,
            record.parserKey,
            record.language,
            record.coverage,
            exactInt,
            record.byteSize,
            record.nonBlankLines,
            compressDerivedPayload(factsJson),
            record.updatedAt,
          );
        }
        if (!cur) {
          db.prepare(
            `INSERT INTO derived_code_refs
              (repo_key, scope_id, path, language, blob_algo, blob_sha, parser_key, updated_at, write_rev)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          ).run(
            record.repoKey,
            record.scopeId,
            record.path,
            record.language,
            record.blobAlgo,
            record.blobSha,
            record.parserKey,
            record.updatedAt,
          );
        } else if (!isSameRef) {
          db.prepare(
            `UPDATE derived_code_refs
             SET language = ?, blob_algo = ?, blob_sha = ?, parser_key = ?, updated_at = ?, write_rev = write_rev + 1
             WHERE repo_key = ? AND scope_id = ? AND path = ? AND write_rev = ?`,
          ).run(
            record.language,
            record.blobAlgo,
            record.blobSha,
            record.parserKey,
            record.updatedAt,
            record.repoKey,
            record.scopeId,
            record.path,
            expectedWriteRev!,
          );
        }
        db.exec('COMMIT');
        return true;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }

    return this.store.atomic(() => {
      if (this.closed) return false;
      const current = this.store.db
        .prepare(
          `SELECT file_id, language, blob_algo, blob_sha, parser_key, coverage, exact, byte_size, non_blank_lines, facts_json, write_rev
           FROM workbench_code_files
           WHERE repo_key = ? AND scope_id = ? AND path = ?`,
        )
        .get(record.repoKey, record.scopeId, record.path) as
        | {
            file_id: number | bigint;
            language: string;
            blob_algo: string;
            blob_sha: string;
            parser_key: string;
            coverage: string;
            exact: number | null;
            byte_size: number;
            non_blank_lines: number | null;
            facts_json: string;
            write_rev: number;
          }
        | undefined;

      const isIdentical =
        current !== undefined
        && current.language === record.language
        && current.blob_algo === record.blobAlgo
        && current.blob_sha === record.blobSha
        && current.parser_key === record.parserKey
        && current.coverage === record.coverage
        && current.exact === exactInt
        && current.byte_size === record.byteSize
        && current.non_blank_lines === record.nonBlankLines
        && current.facts_json === factsJson;

      if (expectedWriteRev === null) {
        if (current) {
          return isIdentical;
        }
        this.store.db
          .prepare(
            `INSERT INTO workbench_code_files
              (repo_key, scope_id, path, language, blob_algo, blob_sha, parser_key,
               coverage, exact, byte_size, non_blank_lines, facts_json, updated_at, write_rev)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          )
          .run(
            record.repoKey,
            record.scopeId,
            record.path,
            record.language,
            record.blobAlgo,
            record.blobSha,
            record.parserKey,
            record.coverage,
            exactInt,
            record.byteSize,
            record.nonBlankLines,
            factsJson,
            record.updatedAt,
          );
        return true;
      }

      if (!current || Number(current.write_rev) !== expectedWriteRev) {
        return false;
      }
      if (isIdentical) {
        return true;
      }

      const res = this.store.db
        .prepare(
          `UPDATE workbench_code_files
           SET language = ?, blob_algo = ?, blob_sha = ?, parser_key = ?,
               coverage = ?, exact = ?, byte_size = ?, non_blank_lines = ?,
               facts_json = ?, updated_at = ?, write_rev = write_rev + 1
           WHERE file_id = ? AND write_rev = ?`,
        )
        .run(
          record.language,
          record.blobAlgo,
          record.blobSha,
          record.parserKey,
          record.coverage,
          exactInt,
          record.byteSize,
          record.nonBlankLines,
          factsJson,
          record.updatedAt,
          Number(current.file_id),
          expectedWriteRev,
        );
      return Number(res.changes) === 1;
    });
  }

  deletePaths(repoKey: string, scopeId: string, paths: readonly string[]): number {
    if (this.closed || paths.length === 0) return 0;
    if (this.derivedIndex && this.derivedIndex.isOpen()) {
      const db = this.derivedIndex.db;
      db.exec('BEGIN IMMEDIATE');
      try {
        const delStmt = db.prepare(
          'DELETE FROM derived_code_refs WHERE repo_key = ? AND scope_id = ? AND path = ?',
        );
        let removed = 0;
        for (const p of paths) {
          removed += Number(delStmt.run(repoKey, scopeId, p).changes);
        }
        db.exec('COMMIT');
        return removed;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }
    return this.store.atomic(() => {
      if (this.closed) return 0;
      const delStmt = this.store.db.prepare(
        'DELETE FROM workbench_code_files WHERE repo_key = ? AND scope_id = ? AND path = ?',
      );
      let removed = 0;
      for (const path of paths) {
        const res = delStmt.run(repoKey, scopeId, path);
        removed += Number(res.changes);
      }
      return removed;
    });
  }
}
