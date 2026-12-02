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

export interface SqlCodeIndexStoreOptions {
  maxRecordBytes?: number;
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
  private closed = false;

  constructor(
    private readonly store: WorkbenchSqlStore,
    options: SqlCodeIndexStoreOptions = {},
  ) {
    this.maxRecordBytes = Math.max(1024, options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES);
  }

  isOpen(): boolean {
    return !this.closed;
  }

  markClosed(): void {
    this.closed = true;
  }

  getByPath(repoKey: string, scopeId: string, path: string): CodeFileIndexRecord | null {
    if (this.closed) return null;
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
