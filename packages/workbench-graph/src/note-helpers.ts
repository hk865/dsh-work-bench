/** `@dsh-workbench/workbench-graph` 笔记哈希/待核验状态投影、路径边界、安全写入与响应裁剪辅助函数。 */

import { execFile } from 'node:child_process';

import { createHash, randomUUID } from 'node:crypto';

import { lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';

import { join, posix, resolve, sep } from 'node:path';

import { promisify } from 'node:util';

import { PathBoundary, computeSymbolSurfaceDigest, gitBlobId, type CodeAnalysisService } from '@dsh-workbench/code-analysis';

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

interface BasisAccessFailure {
  path: string;
  reason: 'too_large' | 'denied' | 'io_error';
}

interface BasisHashCheckResult {
  hashes: Record<string, string>;
  missing: string[];
  errors: BasisAccessFailure[];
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

/** 计算 `basisFiles` 指向的源码或既有文档的 SHA1 内容指纹，并严格区分不存在与超限/越权/IO 失败。 */
export async function computeBasisHashes(
  realRoot: string,
  basisFiles: readonly string[],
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
      hashes[relPath] = gitBlobId(bytes, 'sha1');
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
