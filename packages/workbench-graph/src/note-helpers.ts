/** `@dsh-workbench/workbench-graph` 笔记哈希/待核验状态投影、路径边界、安全写入与响应裁剪辅助函数。 */

import { execFile } from 'node:child_process';

import { createHash, randomUUID } from 'node:crypto';

import { lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';

import { join, posix, resolve, sep } from 'node:path';

import { promisify } from 'node:util';

import {
  PathBoundary,
  computeSymbolSurfaceDigest,
  diffSymbolSignatureMaps,
  gitBlobId,
  type CodeAnalysisService,
  type FileSymbolSignatureMapResult,
} from '@dsh-workbench/code-analysis';

import {
  ARCHITECTURE_FILE_PATH,
  MODULES_DIRECTORY,
  NOTES_DIRECTORY,
  formatAnchorString,
  isSafeCatalogPath,
  parseAnchorString,
  type ModuleFileV1,
  type NoteFileV1,
  type NoteTrustState,
} from './codec.js';

import {
  BASIS_PENDING_REASONS,
  KNOWLEDGE_DENIED_PREFIXES,
  MAX_KNOWLEDGE_FILE_BYTES,
  MAX_OUTPUT_BYTES,
  VERIFY_REASON_PRIORITY,
  type GraphLookResult,
  type IndexedNoteSummary,
  type KnowledgeScanCoverage,
  type NoteRoutingCard,
  type PendingVerifyReason,
  type VerifyReason,
  type VerifyState,
} from './service-types.js';

const execFileAsync = promisify(execFile);

export function extractVerifyReasons(
  meta: Record<string, unknown>,
  legacyState: VerifyState,
  legacyReason: VerifyReason,
): Set<PendingVerifyReason> {
  const set = new Set<PendingVerifyReason>();
  const raw = meta['verifyReasons'];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && (VERIFY_REASON_PRIORITY as readonly string[]).includes(item)) {
        set.add(item as PendingVerifyReason);
      }
    }
  }
  if (legacyState === 'needs_verification' && legacyReason && !set.has(legacyReason)) {
    set.add(legacyReason);
  }
  return set;
}

export function projectVerifyState(reasons: Iterable<PendingVerifyReason>): {
  verifyReasons: PendingVerifyReason[];
  verifyState: VerifyState;
  verifyReason: VerifyReason;
} {
  const inputSet = new Set<PendingVerifyReason>(reasons);
  const sorted = VERIFY_REASON_PRIORITY.filter(reason => inputSet.has(reason));
  if (sorted.length === 0) {
    return { verifyReasons: [], verifyState: null, verifyReason: null };
  }
  return {
    verifyReasons: sorted,
    verifyState: 'needs_verification',
    verifyReason: sorted[0]!,
  };
}


export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 与 SQLite BINARY 排序一致，按 UTF-8 字节比较字符串。 */
export function compareUtf8(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Unicode CaseFolding.txt（C/F full folding）中所有会扩展为多码点的映射。 */
const UNICODE_CASE_FOLD_FULL: Readonly<Record<string, string>> = Object.freeze({
  '\u00df': 'ss', '\u0130': 'i\u0307', '\u0149': '\u02bcn', '\u01f0': 'j\u030c',
  '\u0390': '\u03b9\u0308\u0301', '\u03b0': '\u03c5\u0308\u0301', '\u0587': '\u0565\u0582',
  '\u1e96': 'h\u0331', '\u1e97': 't\u0308', '\u1e98': 'w\u030a', '\u1e99': 'y\u030a', '\u1e9a': 'a\u02be', '\u1e9e': 'ss',
  '\u1f50': '\u03c5\u0313', '\u1f52': '\u03c5\u0313\u0300', '\u1f54': '\u03c5\u0313\u0301', '\u1f56': '\u03c5\u0313\u0342',
  '\u1f80': '\u1f00\u03b9', '\u1f81': '\u1f01\u03b9', '\u1f82': '\u1f02\u03b9', '\u1f83': '\u1f03\u03b9',
  '\u1f84': '\u1f04\u03b9', '\u1f85': '\u1f05\u03b9', '\u1f86': '\u1f06\u03b9', '\u1f87': '\u1f07\u03b9',
  '\u1f88': '\u1f00\u03b9', '\u1f89': '\u1f01\u03b9', '\u1f8a': '\u1f02\u03b9', '\u1f8b': '\u1f03\u03b9',
  '\u1f8c': '\u1f04\u03b9', '\u1f8d': '\u1f05\u03b9', '\u1f8e': '\u1f06\u03b9', '\u1f8f': '\u1f07\u03b9',
  '\u1f90': '\u1f20\u03b9', '\u1f91': '\u1f21\u03b9', '\u1f92': '\u1f22\u03b9', '\u1f93': '\u1f23\u03b9',
  '\u1f94': '\u1f24\u03b9', '\u1f95': '\u1f25\u03b9', '\u1f96': '\u1f26\u03b9', '\u1f97': '\u1f27\u03b9',
  '\u1f98': '\u1f20\u03b9', '\u1f99': '\u1f21\u03b9', '\u1f9a': '\u1f22\u03b9', '\u1f9b': '\u1f23\u03b9',
  '\u1f9c': '\u1f24\u03b9', '\u1f9d': '\u1f25\u03b9', '\u1f9e': '\u1f26\u03b9', '\u1f9f': '\u1f27\u03b9',
  '\u1fa0': '\u1f60\u03b9', '\u1fa1': '\u1f61\u03b9', '\u1fa2': '\u1f62\u03b9', '\u1fa3': '\u1f63\u03b9',
  '\u1fa4': '\u1f64\u03b9', '\u1fa5': '\u1f65\u03b9', '\u1fa6': '\u1f66\u03b9', '\u1fa7': '\u1f67\u03b9',
  '\u1fa8': '\u1f60\u03b9', '\u1fa9': '\u1f61\u03b9', '\u1faa': '\u1f62\u03b9', '\u1fab': '\u1f63\u03b9',
  '\u1fac': '\u1f64\u03b9', '\u1fad': '\u1f65\u03b9', '\u1fae': '\u1f66\u03b9', '\u1faf': '\u1f67\u03b9',
  '\u1fb2': '\u1f70\u03b9', '\u1fb3': '\u03b1\u03b9', '\u1fb4': '\u03ac\u03b9', '\u1fb6': '\u03b1\u0342', '\u1fb7': '\u03b1\u0342\u03b9', '\u1fbc': '\u03b1\u03b9',
  '\u1fc2': '\u1f74\u03b9', '\u1fc3': '\u03b7\u03b9', '\u1fc4': '\u03ae\u03b9', '\u1fc6': '\u03b7\u0342', '\u1fc7': '\u03b7\u0342\u03b9', '\u1fcc': '\u03b7\u03b9',
  '\u1fd2': '\u03b9\u0308\u0300', '\u1fd3': '\u03b9\u0308\u0301', '\u1fd6': '\u03b9\u0342', '\u1fd7': '\u03b9\u0308\u0342',
  '\u1fe2': '\u03c5\u0308\u0300', '\u1fe3': '\u03c5\u0308\u0301', '\u1fe4': '\u03c1\u0313', '\u1fe6': '\u03c5\u0342', '\u1fe7': '\u03c5\u0308\u0342',
  '\u1ff2': '\u1f7c\u03b9', '\u1ff3': '\u03c9\u03b9', '\u1ff4': '\u03ce\u03b9', '\u1ff6': '\u03c9\u0342', '\u1ff7': '\u03c9\u0342\u03b9', '\u1ffc': '\u03c9\u03b9',
  '\ufb00': 'ff', '\ufb01': 'fi', '\ufb02': 'fl', '\ufb03': 'ffi', '\ufb04': 'ffl', '\ufb05': 'st', '\ufb06': 'st',
  '\ufb13': '\u0574\u0576', '\ufb14': '\u0574\u0565', '\ufb15': '\u0574\u056b', '\ufb16': '\u057e\u0576', '\ufb17': '\u0574\u056d',
});

/** JS lower-case 与默认 full folding 不同的单码点特例（不含 Turkic 专用 T 映射）。 */
const UNICODE_CASE_FOLD_SINGLE: Readonly<Record<string, string>> = Object.freeze({
  '\u00b5': '\u03bc', '\u017f': 's', '\u0345': '\u03b9', '\u03c2': '\u03c3',
  '\u03d0': '\u03b2', '\u03d1': '\u03b8', '\u03d5': '\u03c6', '\u03d6': '\u03c0', '\u03f0': '\u03ba',
  '\u03f1': '\u03c1', '\u03f5': '\u03b5', '\u1c80': '\u0432', '\u1c81': '\u0434', '\u1c82': '\u043e',
  '\u1c83': '\u0441', '\u1c84': '\u0442', '\u1c85': '\u0442', '\u1c86': '\u044a', '\u1c87': '\u0463',
  '\u1c88': '\ua64b', '\u1e9b': '\u1e61', '\u1fbe': '\u03b9',
});

function foldCodePoint(cp: number): string {
  const ch = String.fromCodePoint(cp);
  // UCD C/F 条目的结果已经完整折叠；绝不能再次 lower-case Cherokee，
  // 否则 JS 的 13A0 -> AB70 会与 UCD 的 AB70 -> 13A0 形成永久往返。
  const explicit = UNICODE_CASE_FOLD_FULL[ch] ?? UNICODE_CASE_FOLD_SINGLE[ch];
  if (explicit !== undefined) return explicit;
  if (cp >= 0x13a0 && cp <= 0x13f5) return ch;
  if (cp >= 0x13f8 && cp <= 0x13fd) return String.fromCodePoint(cp - 8);
  if (cp >= 0xab70 && cp <= 0xabbf) return String.fromCodePoint(cp - 0xab70 + 0x13a0);
  return ch.toLowerCase();
}

function caseFoldNfd(value: string): string {
  let folded = '';
  for (const ch of value.normalize('NFD')) folded += foldCodePoint(ch.codePointAt(0)!);
  return folded.normalize('NFD');
}

/**
 * Unicode §3.13.5 D145 的有界实现：NFD -> 全码点 C/F 折叠 -> NFD -> NFC。
 * 第二轮仅处理首轮 NFC 组合后新引入的折叠字符；两步后确定性返回，绝不动点循环。
 */
export function unicodeCaseFold(value: string): string {
  const first = caseFoldNfd(value).normalize('NFC');
  return caseFoldNfd(first).normalize('NFC');
}

// 多码点 full folding 的输入与输出片段都不能交给 trigram MATCH：FTS 不会展开它们。
const UNICODE_FTS_ASCII_EXPANSIONS = [...new Set(Object.values(UNICODE_CASE_FOLD_FULL).filter(v => /^[\x00-\x7f]+$/.test(v)))];
const UNICODE_FTS_EXACT_CHARS = new Set<string>([
  ...Object.keys(UNICODE_CASE_FOLD_FULL),
  ...Object.keys(UNICODE_CASE_FOLD_SINGLE).filter(ch => ch.codePointAt(0)! > 0x7f),
  ...Object.values(UNICODE_CASE_FOLD_SINGLE).filter(v => v.codePointAt(0)! > 0x7f),
  ...[...Object.values(UNICODE_CASE_FOLD_FULL)].join(''),
]);

/** ASCII 与无折叠/组合附加符的中文仍走 MATCH；多字符折叠及组合序列走精确有界扫描。 */
export function unicodeFtsRequiresExactScan(value: string): boolean {
  const folded = unicodeCaseFold(value);
  if (UNICODE_FTS_ASCII_EXPANSIONS.some(seq => folded.includes(seq))) return true;
  for (const ch of value.normalize('NFD')) {
    if (ch.codePointAt(0)! > 0x7f && (UNICODE_FTS_EXACT_CHARS.has(ch) || /\p{Mark}/u.test(ch))) return true;
  }
  return false;
}

// codec_rev=4 支持笔记头部 basisHashes 与独立待核验原因集合 verifyReasons。
export function truncateUtf8(text: string, maxBytes: number, notice = '\n\n...(truncated to byte limit)'): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  const budget = Math.max(0, maxBytes - noticeBytes);
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return { text: budget === 0 && maxBytes < noticeBytes ? '' : out + notice, truncated: true };
}

export function truncateMarkdown(text: string, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  return truncateUtf8(text, maxBytes);
}

export function parseMetaJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty metadata on corrupt JSON.
  }
  return {};
}

export function hasDecodeError(meta: Record<string, unknown>): boolean {
  return typeof meta['decodeError'] === 'string' && meta['decodeError'].length > 0;
}

export function noteBucketFromRelPath(relPath: string): string | null {
  if (!relPath.startsWith(`${NOTES_DIRECTORY}/`)) return null;
  const rest = relPath.slice(NOTES_DIRECTORY.length + 1);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(0, slash) : null;
}

export function isPathDeletable(relPath: string, coverage: KnowledgeScanCoverage, readErrors: Set<string>): boolean {
  if (readErrors.has(relPath)) return false;
  if (relPath === ARCHITECTURE_FILE_PATH) return coverage.root;
  if (relPath.startsWith(`${MODULES_DIRECTORY}/`)) return coverage.root && coverage.modules;
  if (relPath.startsWith(`${NOTES_DIRECTORY}/`)) {
    if (!coverage.root || !coverage.notes) return false;
    const bucket = noteBucketFromRelPath(relPath);
    if (!bucket) return true;
    if (coverage.incompleteNoteBuckets.has(bucket)) return false;
    return true;
  }
  return coverage.root;
}

export function extractTextSnippet(text: string, terms: readonly string[], maxChars = 180): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const lower = normalized.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos <= 40) {
    return `${normalized.slice(0, maxChars).trimEnd()}…`;
  }
  const start = Math.max(0, bestPos - 48);
  const end = Math.min(normalized.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end).trim()}${end < normalized.length ? '…' : ''}`;
}

export function matchPositionMetrics(
  fieldsByTier: ReadonlyArray<{ tier: number; values: readonly string[] }>,
  fullPhraseLower: string,
  termsLower: readonly string[],
): { matched: boolean; matchTier: number; fieldTier: number; firstCodePointPos: number } {
  if (termsLower.length === 0) {
    return { matched: true, matchTier: 0, fieldTier: 0, firstCodePointPos: 0 };
  }

  let bestMatchTier = 0;
  let bestFieldTier = 0;
  let bestPos = Number.MAX_SAFE_INTEGER;
  const allLowerJoined = fieldsByTier.flatMap(g => g.values.map(v => v.toLowerCase()));

  for (const term of termsLower) {
    if (!allLowerJoined.some(v => v.includes(term))) {
      return { matched: false, matchTier: 0, fieldTier: 0, firstCodePointPos: Number.MAX_SAFE_INTEGER };
    }
  }

  for (const group of fieldsByTier) {
    for (const raw of group.values) {
      const lower = raw.toLowerCase();
      let candidateMatchTier = 0;
      let matchIdx = -1;
      if (lower === fullPhraseLower) {
        candidateMatchTier = 4;
        matchIdx = 0;
      } else if (lower.startsWith(fullPhraseLower)) {
        candidateMatchTier = 3;
        matchIdx = 0;
      } else {
        const phraseIdx = lower.indexOf(fullPhraseLower);
        if (phraseIdx !== -1) {
          candidateMatchTier = 2;
          matchIdx = phraseIdx;
        } else {
          for (const term of termsLower) {
            const termIdx = lower.indexOf(term);
            if (termIdx !== -1) {
              candidateMatchTier = 1;
              if (matchIdx === -1 || termIdx < matchIdx) matchIdx = termIdx;
            }
          }
        }
      }

      if (candidateMatchTier > 0) {
        const cpPos = Array.from(lower.slice(0, Math.max(0, matchIdx))).length;
        if (
          candidateMatchTier > bestMatchTier
          || (candidateMatchTier === bestMatchTier && group.tier > bestFieldTier)
          || (candidateMatchTier === bestMatchTier && group.tier === bestFieldTier && cpPos < bestPos)
        ) {
          bestMatchTier = candidateMatchTier;
          bestFieldTier = group.tier;
          bestPos = cpPos;
        }
      }
    }
  }

  return {
    matched: bestMatchTier > 0,
    matchTier: bestMatchTier,
    fieldTier: bestFieldTier,
    firstCodePointPos: bestPos === Number.MAX_SAFE_INTEGER ? 0 : bestPos,
  };
}

export function finalizeLookResult(result: GraphLookResult, maxBytes = MAX_OUTPUT_BYTES): GraphLookResult {
  const cloneData = (val: unknown): Record<string, unknown> => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    return structuredClone(val) as Record<string, unknown>;
  };

  let out: GraphLookResult = {
    ...result,
    data: cloneData(result.data),
  };

  const fits = (): boolean => Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes;
  if (fits()) return out;

  out.truncated = true;
  const noteObj = out.data['note'];
  if (noteObj && typeof noteObj === 'object' && !Array.isArray(noteObj)) {
    const rec = noteObj as Record<string, unknown>;
    if (typeof rec['body'] === 'string' && rec['body'].length > 240) {
      rec['body'] = truncateUtf8(rec['body'], Math.floor(maxBytes / 3), '…(truncated)').text;
    }
    if (!fits() && typeof rec['body'] === 'string') {
      rec['body'] = truncateUtf8(rec['body'], 256, '…(truncated)').text;
    }
  }

  for (const key of ['findings', 'notes', 'linkedNotes', 'referencedByNotes', 'symbols', 'modules', 'staleFiles', 'dependencies', 'conflicts', 'issues']) {
    if (fits()) break;
    const arr = out.data[key];
    if (Array.isArray(arr) && arr.length > 0) {
      while (!fits() && arr.length > 0) {
        arr.splice(Math.max(1, Math.floor(arr.length / 2)));
        if (arr.length === 1 && !fits()) {
          arr.pop();
        }
      }
    }
  }

  if (!fits() && out.data['observed'] && typeof out.data['observed'] === 'object') {
    delete out.data['observed'];
  }

  if (!fits()) {
    const reserved = Buffer.byteLength(JSON.stringify({ ...out, summary: '', data: {} }), 'utf8');
    const halfBudget = Math.max(256, Math.floor((maxBytes - reserved) / 2));
    out.summary = truncateUtf8(out.summary, halfBudget, '\n...(truncated)').text;
    if (!fits()) {
      out.data = { summaryTruncated: true };
    }
    if (!fits()) {
      const bare = Buffer.byteLength(JSON.stringify({ ...out, summary: '' }), 'utf8');
      out.summary = truncateUtf8(out.summary, Math.max(64, maxBytes - bare), '…').text;
    }
  }

  return out;
}

export function repoKeyFor(realRoot: string): string {
  return createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 16);
}

export function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii.length > 0 ? ascii : 'note';
}

export function validateSafeRelativeSegment(segment: string): boolean {
  return (
    typeof segment === 'string'
    && segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
    && !segment.startsWith('.')
  );
}

export function escapeSqlLike(input: string): string {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function ftsTrigramPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

export function sanitizeModuleId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_.]+|[-_]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'module';
}

export function moduleGroupingForPath(relPath: string): { id: string; pathPrefix: string } {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return { id: 'root', pathPrefix: relPath };
  }
  if (parts[0] === 'packages' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(parts[1]),
      pathPrefix: `packages/${parts[1]}`,
    };
  }
  if (parts[0] === 'src' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(`src-${parts[1]}`),
      pathPrefix: `src/${parts[1]}`,
    };
  }
  return {
    id: sanitizeModuleId(parts[0]!),
    pathPrefix: parts[0]!,
  };
}

export async function readGitHeadOid(root: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', '-q', 'HEAD'],
      { timeout: 5000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return /^[a-f0-9]{40,64}$/.test(trimmed) ? trimmed : 'working-tree';
  } catch {
    return 'working-tree';
  }
}

export async function resolveContainment(root: string, relPath: string): Promise<{ realRoot: string; target: string }> {
  const realRoot = await realpath(resolve(root));
  const normalized = posix.normalize(relPath);
  if (!isSafeCatalogPath(normalized) && normalized !== ARCHITECTURE_FILE_PATH) {
    throw new Error(`unsafe relative path: ${relPath}`);
  }
  const parts = normalized.split('/');
  let ancestor = realRoot;
  for (const part of parts) {
    ancestor = join(ancestor, part);
    try {
      const st = await lstat(ancestor);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink blocked inside workspace: ${relPath}`);
      }
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
  const target = join(realRoot, ...parts);
  if (!target.startsWith(realRoot + sep) && target !== realRoot) {
    throw new Error(`path escaped workspace root: ${relPath}`);
  }
  return { realRoot, target };
}

export async function writeFileAtomicUnderRoot(root: string, relPath: string, bytes: Uint8Array): Promise<{ realRoot: string }> {
  const { realRoot, target } = await resolveContainment(root, relPath);
  const parentDir = resolve(target, '..');
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    throw new Error(`parent directory escaped workspace root: ${relPath}`);
  }
  const tmpTarget = join(realParent, `.tmp-${randomUUID()}`);
  await writeFile(tmpTarget, bytes);
  try {
    await rename(tmpTarget, target);
  } catch (error) {
    await unlink(tmpTarget).catch(() => undefined);
    throw error;
  }
  return { realRoot };
}

export interface BasisAccessFailure {
  path: string;
  reason: 'too_large' | 'denied' | 'io_error';
}

export interface BasisHashCheckResult {
  hashes: Record<string, string>;
  missing: string[];
  errors: BasisAccessFailure[];
}

export interface ComputeBasisHashesOptions {
  onFileBytes?: (relPath: string, bytes: Uint8Array, sha1: string) => void | Promise<void>;
}

export type BasisPathStatus = 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error';

export interface EvaluateNoteBasisFreshnessInput {
  basisFiles: readonly string[];
  basisHashes: Record<string, string>;
  basisSymbolDigests?: Record<string, Record<string, string>>;
  liveBasis: BasisHashCheckResult;
  existingReasons: ReadonlySet<PendingVerifyReason>;
  resolveLiveSymbolMap?: (relPath: string) => Promise<FileSymbolSignatureMapResult | null>;
}

export interface EvaluateNoteBasisFreshnessResult {
  basisStatus: Record<string, BasisPathStatus>;
  implOnlyChangedPaths: string[];
  verifyReasons: PendingVerifyReason[];
  verifyState: VerifyState;
  verifyReason: VerifyReason;
}

export function classifyFsReadError(error: unknown): 'missing' | 'too_large' | 'denied' | 'io_error' {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === 'not_found' || code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    if (code === 'too_large') {
      return 'too_large';
    }
    if (
      code === 'permission_denied'
      || code === 'invalid_path'
      || code === 'EACCES'
      || code === 'EPERM'
      || code === 'not_file'
    ) {
      return 'denied';
    }
  }
  return 'io_error';
}

/** 计算 `basisFiles` 指向的源码或既有文档的 SHA1 内容指纹，支持流式字节回调以免全盘缓冲驻留内存。 */
export async function computeBasisHashes(
  realRoot: string,
  basisFiles: readonly string[],
  opts: ComputeBasisHashesOptions = {},
): Promise<BasisHashCheckResult> {
  const hashes: Record<string, string> = {};
  const missing: string[] = [];
  const errors: BasisAccessFailure[] = [];
  const uniquePaths = [...new Set(basisFiles)].filter(p => isSafeCatalogPath(p));
  if (uniquePaths.length === 0) {
    return { hashes, missing, errors };
  }
  const boundary = await PathBoundary.create(realRoot, {
    deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
    maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
  });
  for (const relPath of uniquePaths) {
    try {
      const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const sha1 = gitBlobId(bytes, 'sha1');
      hashes[relPath] = sha1;
      if (opts.onFileBytes) {
        await opts.onFileBytes(relPath, bytes, sha1);
      }
    } catch (error) {
      const kind = classifyFsReadError(error);
      if (kind === 'missing') {
        missing.push(relPath);
      } else {
        errors.push({ path: relPath, reason: kind });
      }
    }
  }
  return { hashes, missing, errors };
}

/**
 * 统一评估单条笔记的 `basisFiles` 新鲜度与待核验状态投影：
 * - 独立校验缺失基线（`basis_unbaselined`），即使同一依据同时缺失或不可读也不丢失该标记；
 * - 任一依据发生访问异常时保留既有的 `basis_changed` / `basis_missing`，绝不因瞬时读失败抹除历史漂移；
 * - 保留所有非 `basis_*` 待核验原因（如 `external_edit`、`merged`、`joined_existing_checkout`、`decode_error`）。
 */
export async function evaluateNoteBasisFreshness(
  input: EvaluateNoteBasisFreshnessInput,
): Promise<EvaluateNoteBasisFreshnessResult> {
  const missingSet = new Set(input.liveBasis.missing);
  const errorSet = new Set(input.liveBasis.errors.map(e => e.path));
  const basisStatus: Record<string, BasisPathStatus> = {};
  const implOnlySet = new Set<string>();
  let hasMissing = false;
  let hasChanged = false;
  let hasError = false;
  let hasUnbaselined = false;

  for (const bp of input.basisFiles) {
    const expected = input.basisHashes[bp];
    const isUnbaselined = typeof expected !== 'string';
    if (isUnbaselined) {
      hasUnbaselined = true;
    }
    if (missingSet.has(bp)) {
      basisStatus[bp] = 'missing';
      hasMissing = true;
      continue;
    }
    if (errorSet.has(bp)) {
      basisStatus[bp] = 'error';
      hasError = true;
      continue;
    }
    if (isUnbaselined) {
      basisStatus[bp] = 'unbaselined';
      continue;
    }
    const actual = input.liveBasis.hashes[bp];
    if (actual === undefined) {
      basisStatus[bp] = 'error';
      hasError = true;
      continue;
    }
    if (actual !== expected) {
      basisStatus[bp] = 'changed';
      const baselineSyms = input.basisSymbolDigests?.[bp];
      if (baselineSyms && Object.keys(baselineSyms).length > 0 && input.resolveLiveSymbolMap) {
        const liveSymRes = await input.resolveLiveSymbolMap(bp);
        if (liveSymRes?.status === 'ready' && !diffSymbolSignatureMaps(baselineSyms, liveSymRes.byName).changed) {
          implOnlySet.add(bp);
          continue;
        }
      }
      hasChanged = true;
      continue;
    }
    basisStatus[bp] = 'ok';
  }

  const reasons = new Set<PendingVerifyReason>(input.existingReasons);
  if (hasError) {
    // 读错误发生时不清除既有 basis_changed / basis_missing，防止暂态 I/O 异常覆盖真实漂移。
    reasons.add('basis_access_error');
    if (hasMissing) reasons.add('basis_missing');
    if (hasChanged) reasons.add('basis_changed');
    if (hasUnbaselined) reasons.add('basis_unbaselined');
    else reasons.delete('basis_unbaselined');
  } else {
    for (const br of BASIS_PENDING_REASONS) {
      reasons.delete(br);
    }
    if (hasMissing) reasons.add('basis_missing');
    if (hasChanged) reasons.add('basis_changed');
    if (hasUnbaselined) reasons.add('basis_unbaselined');
  }

  return {
    basisStatus,
    implOnlyChangedPaths: [...implOnlySet].sort(compareAscii),
    ...projectVerifyState(reasons),
  };
}

const MAX_PER_SYMBOL_DIGESTS_PER_FILE = 12;

/** 为笔记 `basisFiles` 收集源码文件（TS/Python）的公开导出声明指纹；超过 12 个导出符号的 barrel/入口文件压缩为 `*` 导出面聚合指纹，非源码或无公开导出文件自动跳过。 */
export async function computeBasisSymbolDigests(
  codeAnalysis: Pick<CodeAnalysisService, 'computeSymbolSignatureMap'>,
  realRoot: string,
  basisFiles: readonly string[],
  signal?: AbortSignal,
): Promise<Record<string, Record<string, string>>> {
  const result: Record<string, Record<string, string>> = {};
  if (typeof codeAnalysis.computeSymbolSignatureMap !== 'function') {
    return result;
  }
  const uniquePaths = [...new Set(basisFiles)].filter(p => isSafeCatalogPath(p));
  for (const relPath of uniquePaths) {
    signal?.throwIfAborted();
    try {
      const res = await codeAnalysis.computeSymbolSignatureMap(realRoot, relPath, signal);
      if (res.status === 'ready') {
        const count = Object.keys(res.byName).length;
        // 超过 12 个导出或存在 `"*"` / 空字符串 `""` 合法字面量导出名时统一压缩为 `surf1` 导出面聚合指纹，避免保留键冲突或被解码器拒收。
        if (count > MAX_PER_SYMBOL_DIGESTS_PER_FILE || Object.hasOwn(res.byName, '*') || Object.hasOwn(res.byName, '')) {
          Object.defineProperty(result, relPath, {
            value: { '*': computeSymbolSurfaceDigest(res.byName) },
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else if (count > 0) {
          const copied: Record<string, string> = {};
          for (const key of Object.keys(res.byName)) {
            const val = res.byName[key];
            if (typeof val === 'string') {
              Object.defineProperty(copied, key, {
                value: val,
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          }
          Object.defineProperty(result, relPath, {
            value: copied,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    } catch {
      // 单文件提取异常时保守省略，回退整文件 blobSha 校验。
    }
  }
  return result;
}

export function buildNoteMeta(
  decodedNote: NoteFileV1,
  basisHashes: Record<string, string>,
  verifyReasons: readonly PendingVerifyReason[] = [],
  implOnlyChangedPaths?: readonly string[],
): Record<string, unknown> {
  return {
    noteId: decodedNote.id,
    noteKind: decodedNote.kind,
    anchor: formatAnchorString(decodedNote.anchor),
    extraAnchors: decodedNote.extraAnchors.map(formatAnchorString),
    topic: decodedNote.topic,
    conclusion: decodedNote.conclusion,
    basisFiles: [...decodedNote.basisFiles],
    basisHashes,
    ...(decodedNote.basisSymbolDigests && Object.keys(decodedNote.basisSymbolDigests).length > 0
      ? { basisSymbolDigests: decodedNote.basisSymbolDigests }
      : {}),
    ...(implOnlyChangedPaths && implOnlyChangedPaths.length > 0
      ? { implOnlyChangedPaths: [...implOnlyChangedPaths] }
      : {}),
    bodyBytes: Buffer.byteLength(decodedNote.body, 'utf8'),
    ...(verifyReasons.length > 0 ? { verifyReasons: [...verifyReasons] } : {}),
    ...(decodedNote.trustState !== undefined ? { trustState: decodedNote.trustState } : {}),
    ...(decodedNote.updatedBy !== undefined ? { updatedBy: decodedNote.updatedBy } : {}),
    ...(decodedNote.updatedAt !== undefined ? { updatedAt: decodedNote.updatedAt } : {}),
    ...(decodedNote.supersedes !== undefined ? { supersedes: decodedNote.supersedes } : {}),
  };
}


export function toRoutingCard(note: IndexedNoteSummary): NoteRoutingCard {
  return {
    path: note.path,
    noteId: note.noteId,
    kind: note.kind,
    anchorStr: note.anchorStr,
    extraAnchors: note.extraAnchors,
    topic: note.topic,
    conclusion: note.conclusion,
    basisFiles: note.basisFiles,
    hasBasisBaseline: note.basisFiles.every(bp => typeof note.basisHashes[bp] === 'string'),
    ...(note.trustState !== undefined ? { trustState: note.trustState } : {}),
    ...(note.updatedBy !== undefined ? { updatedBy: note.updatedBy } : {}),
    ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
    ...(note.supersedes !== undefined ? { supersedes: note.supersedes } : {}),
    bodyBytes: note.bodyBytes,
    verifyState: note.verifyState,
    verifyReason: note.verifyReason,
  };
}

export function anchorMatchesModuleId(anchorStr: string, moduleId: string): boolean {
  return anchorStr === `module:${moduleId}` || anchorStr.startsWith(`interface:${moduleId}/`);
}

export function formatFreshnessBadge(
  trustState: NoteTrustState | undefined,
  verifyState: VerifyState,
  verifyReason: VerifyReason,
): string {
  if (verifyState === 'needs_verification') {
    return `stale:${verifyReason ?? 'needs_verification'}`;
  }
  return trustState ?? 'observed';
}
