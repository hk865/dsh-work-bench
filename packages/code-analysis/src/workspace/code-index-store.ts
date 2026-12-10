import type { SourceHit } from './ports.js';

export const CODE_FACTS_VERSION = 1;
export const DEFAULT_MAX_RECORD_BYTES = 256 * 1024;

export type CodeIndexLanguage = 'typescript' | 'python' | 'cpp';
export type CodeIndexCoverage = 'full' | 'partial' | 'error';

export type CompactSymbolHit = {
  kind: SourceHit['kind'];
  path: string;
  name?: string;
  symbolKind?: string;
  signature?: string;
  expression?: string;
  resolution?: 'resolved' | 'static_candidate' | 'unknown';
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
  declarationRanges?: { startLine: number; endLine: number }[];
  targets?: { path: string; line: number; column: number }[];
};

export interface CodeFileFactsV1 {
  v: 1;
  symbols?: CompactSymbolHit[];
  rawImports?: string[];
}

export interface CodeFileIndexRecord {
  repoKey: string;
  scopeId: string;
  path: string;
  language: CodeIndexLanguage;
  blobAlgo: 'raw-sha256';
  blobSha: string;
  parserKey: string;
  coverage: CodeIndexCoverage;
  exact: boolean | null;
  byteSize: number;
  nonBlankLines: number | null;
  facts: CodeFileFactsV1;
  updatedAt: string;
  writeRev?: number;
}

export interface CodeIndexStore {
  readonly instanceId: string;
  isOpen(): boolean;
  getByPath(repoKey: string, scopeId: string, path: string): CodeFileIndexRecord | null;
  upsertIfUnchanged(record: CodeFileIndexRecord, expectedWriteRev: number | null): boolean;
  deletePaths(repoKey: string, scopeId: string, paths: readonly string[]): number;
}

const VALID_SYMBOL_KINDS = new Set<SourceHit['kind']>(['symbol', 'relation', 'location', 'text', 'file']);

function isPositiveInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 1;
}

function isCompactSymbolHit(value: unknown): value is CompactSymbolHit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (typeof row['kind'] !== 'string' || !VALID_SYMBOL_KINDS.has(row['kind'] as SourceHit['kind'])) return false;
  if (typeof row['path'] !== 'string' || row['path'].length === 0) return false;
  if (row['name'] !== undefined && typeof row['name'] !== 'string') return false;
  if (row['symbolKind'] !== undefined && typeof row['symbolKind'] !== 'string') return false;
  if (row['signature'] !== undefined && typeof row['signature'] !== 'string') return false;
  if (row['expression'] !== undefined && typeof row['expression'] !== 'string') return false;
  if (
    row['resolution'] !== undefined
    && row['resolution'] !== 'resolved'
    && row['resolution'] !== 'static_candidate'
    && row['resolution'] !== 'unknown'
  ) {
    return false;
  }
  for (const coord of ['startLine', 'startColumn', 'endLine', 'endColumn'] as const) {
    if (row[coord] !== undefined && !isPositiveInt(row[coord])) return false;
  }
  if (row['declarationRanges'] !== undefined) {
    if (!Array.isArray(row['declarationRanges'])) return false;
    for (const r of row['declarationRanges']) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
      const range = r as Record<string, unknown>;
      if (!isPositiveInt(range['startLine']) || !isPositiveInt(range['endLine'])) return false;
    }
  }
  if (row['targets'] !== undefined) {
    if (!Array.isArray(row['targets'])) return false;
    for (const t of row['targets']) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
      const target = t as Record<string, unknown>;
      if (typeof target['path'] !== 'string' || !isPositiveInt(target['line']) || !isPositiveInt(target['column'])) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Validate decoded `facts_json` payload. Invalid/corrupt payloads return `null` so callers treat them as misses.
 */
export function validateCodeFileFactsV1(raw: unknown): CodeFileFactsV1 | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec['v'] !== CODE_FACTS_VERSION) return null;

  const out: CodeFileFactsV1 = { v: 1 };
  if (rec['symbols'] !== undefined) {
    if (!Array.isArray(rec['symbols']) || !rec['symbols'].every(isCompactSymbolHit)) {
      return null;
    }
    out.symbols = rec['symbols'];
  }
  if (rec['rawImports'] !== undefined) {
    if (!Array.isArray(rec['rawImports']) || !rec['rawImports'].every(x => typeof x === 'string')) {
      return null;
    }
    out.rawImports = rec['rawImports'];
  }
  return out;
}
