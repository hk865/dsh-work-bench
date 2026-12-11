/** `@dsh-workbench/workbench-graph` 笔记哈希/待核验状态投影、路径边界、安全写入与响应裁剪辅助函数。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  PathBoundary,
  computeSymbolSignatureMapFromBytes,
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
  type EdgeAnchorV1,
  type NodeAnchorV1,
  type NoteBasisPolicy,
  type NoteFileV1,
  type NoteTrustState,
} from './codec.js';
import { pathOwnershipOf } from './formal-diff.js';
import {
  KNOWLEDGE_DENIED_PREFIXES,
  MAX_KNOWLEDGE_FILE_BYTES,
  MAX_OUTPUT_BYTES,
  VERIFY_REASON_PRIORITY,
  type EffectiveNoteStatus,
  type GraphLookResult,
  type IndexedNoteSummary,
  type KnowledgeScanCoverage,
  type LoadedArchitectureCatalog,
  type NoteRoutingCard,
  type PendingVerifyReason,
  type VerifyReason,
  type VerifyState,
} from './service-types.js';

/** 依据文件漂移相关的待核验原因集合。 */
export const BASIS_PENDING_REASONS = new Set<PendingVerifyReason>([
  'basis_changed',
  'basis_missing',
  'basis_access_error',
  'basis_unbaselined',
]);

/** 允许将笔记置为 `verified` 或声明 `supersedes` 替代链的受信任角色集合。 */
export const TRUSTED_VERIFIER_ROLES: ReadonlySet<string> = new Set(['scribe', 'human']);

/** `formal` 语义边在正式架构目录中的解析结果。 */
export type FormalEdgeResolution =
  | { status: 'matched'; fromModuleId: string; toModuleId: string }
  | { status: 'missing_endpoint'; reason: string }
  | { status: 'dangling'; reason: 'dangling_formal_edge' }
  | { status: 'ambiguous'; reason: 'ambiguous_formal_edge' };

/** 校验 `edge:formal:` 锚点的起止节点与正式模块依赖边（支持按 `key` 消歧多条同向依赖）。 */
export function resolveFormalEdgeForAnchor(
  anchor: EdgeAnchorV1,
  catalog: LoadedArchitectureCatalog,
): FormalEdgeResolution {
  if (anchor.source !== 'formal') {
    return { status: 'dangling', reason: 'dangling_formal_edge' };
  }
  const moduleMap = new Map(catalog.modules.map(m => [m.id, m]));
  const modulePatterns = catalog.modules.map(m => ({ value: m, paths: m.paths }));

  const resolveEndpointOwner = (
    node: NodeAnchorV1,
  ): { ok: true; moduleId: string } | { ok: false; reason: string } => {
    if (node.kind === 'module') {
      if (!moduleMap.has(node.moduleId)) {
        return { ok: false, reason: `unknown_module:${node.moduleId}` };
      }
      return { ok: true, moduleId: node.moduleId };
    }
    if (node.kind === 'interface') {
      const mod = moduleMap.get(node.moduleId);
      if (!mod) {
        return { ok: false, reason: `unknown_module:${node.moduleId}` };
      }
      if (!mod.interfaces.some(i => i.id === node.interfaceId)) {
        return { ok: false, reason: `unknown_interface:${node.moduleId}/${node.interfaceId}` };
      }
      return { ok: true, moduleId: node.moduleId };
    }
    const own = pathOwnershipOf(node.path, modulePatterns);
    if (own.status === 'tie') {
      return { ok: false, reason: `ambiguous_owner:${node.path}` };
    }
    if (own.status !== 'owner') {
      return { ok: false, reason: `unowned_file:${node.path}` };
    }
    return { ok: true, moduleId: own.owner.id };
  };

  const fromRes = resolveEndpointOwner(anchor.from);
  if (!fromRes.ok) {
    return { status: 'missing_endpoint', reason: fromRes.reason };
  }
  const toRes = resolveEndpointOwner(anchor.to);
  if (!toRes.ok) {
    return { status: 'missing_endpoint', reason: toRes.reason };
  }

  // architecture.json 与 modules/*.json 常对称声明同一条 (from, to, reason) 依赖，先按 reason 去重再判断是否存在多因歧义。
  const dedupedByReason = new Map<string, { from: string; to: string; reason: string }>();
  for (const dep of catalog.adopted?.dependencies ?? []) {
    if (dep.from !== fromRes.moduleId || dep.to !== toRes.moduleId) continue;
    if (!dedupedByReason.has(dep.reason)) {
      dedupedByReason.set(dep.reason, dep);
    }
  }
  const byEndpoints = [...dedupedByReason.values()];
  // 优先精确匹配显式 dep.reason；仅当未精确命中且 key 为通配键 `'dependsOn'` 或 `'*'` 时回退到全向依赖消歧。
  const exactMatches = byEndpoints.filter(d => d.reason === anchor.key);
  const matches =
    exactMatches.length > 0
      ? exactMatches
      : anchor.key === 'dependsOn' || anchor.key === '*'
        ? byEndpoints
        : [];

  if (matches.length === 0) {
    return { status: 'dangling', reason: 'dangling_formal_edge' };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', reason: 'ambiguous_formal_edge' };
  }
  return { status: 'matched', fromModuleId: fromRes.moduleId, toModuleId: toRes.moduleId };
}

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

/**
 * 写入期与查询期共用的 FTS5 trigram 规范化：
 * 仅展开非 ASCII 连字与特殊大小写折叠字符（如 `ß -> ss`、`ﬁ -> fi`、`ς -> σ`、`ſ -> s`、`և -> եւ`），
 * 保留普通 ASCII 大小写与可读片段，彻底消除常规英文词（含 `ss/ff/fi/fl/st`）绕过 FTS5 触发全表扫描的问题。
 */
export function normalizeForFtsTrigram(value: string): string {
  const nfc = value.normalize('NFC');
  let out = '';
  let changed = false;
  for (const ch of nfc) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f) {
      const mapped = UNICODE_CASE_FOLD_FULL[ch] ?? UNICODE_CASE_FOLD_SINGLE[ch];
      if (mapped !== undefined) {
        out += mapped;
        changed = true;
        continue;
      }
      if (cp >= 0xab70 && cp <= 0xabbf) {
        out += String.fromCodePoint(cp - 0xab70 + 0x13a0);
        changed = true;
        continue;
      }
      if (cp >= 0x13f8 && cp <= 0x13fd) {
        out += String.fromCodePoint(cp - 8);
        changed = true;
        continue;
      }
    }
    out += ch;
  }
  return changed ? out.normalize('NFC') : nfc;
}

/** 仅当规范化后仍包含组合附加符（如 `\p{Mark}`，含 `İ -> i\u0307`）时回退精确扫描；常规英文词与连字展开全部走 FTS5 `MATCH`。 */
export function unicodeFtsRequiresExactScan(value: string): boolean {
  const normalized = normalizeForFtsTrigram(value);
  for (const ch of normalized) {
    if (ch.codePointAt(0)! > 0x7f && /\p{Mark}/u.test(ch)) return true;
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

function noteBucketFromRelPath(relPath: string): string | null {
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
  const allLowerJoined = fieldsByTier.flatMap(g => g.values.map(v => unicodeCaseFold(v)));

  for (const term of termsLower) {
    if (!allLowerJoined.some(v => v.includes(term))) {
      return { matched: false, matchTier: 0, fieldTier: 0, firstCodePointPos: Number.MAX_SAFE_INTEGER };
    }
  }

  for (const group of fieldsByTier) {
    for (const raw of group.values) {
      const lower = unicodeCaseFold(raw);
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

function sanitizeModuleId(raw: string): string {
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

export type BasisPathStatus = 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error';

export interface EvaluateNoteBasisFreshnessInput {
  basisFiles: readonly string[];
  basisHashes: Record<string, string>;
  basisSymbolDigests?: Record<string, Record<string, string>>;
  basisPolicy?: NoteBasisPolicy;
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
  opts: {
    onFileBytes?: (relPath: string, bytes: Uint8Array, sha1: string) => void | Promise<void>;
  } = {},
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
      // 仅当显式声明 basisPolicy='export-contract' 时才允许依据导出签名一致豁免纯实现体改动。
      if (
        input.basisPolicy === 'export-contract'
        && baselineSyms
        && Object.keys(baselineSyms).length > 0
        && input.resolveLiveSymbolMap
      ) {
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

/** 将符号签名映射压缩为笔记头部存储格式（超过 12 个导出或含特殊键时折叠为 `*` 表面摘要）。 */
function compressSymbolSignatureMap(byName: Readonly<Record<string, string>>): Record<string, string> | undefined {
  const count = Object.keys(byName).length;
  if (count === 0) return undefined;
  if (count > MAX_PER_SYMBOL_DIGESTS_PER_FILE || Object.hasOwn(byName, '*') || Object.hasOwn(byName, '')) {
    return { '*': computeSymbolSurfaceDigest(byName) };
  }
  const copied: Record<string, string> = {};
  for (const key of Object.keys(byName)) {
    const val = byName[key];
    if (typeof val === 'string') {
      Object.defineProperty(copied, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return copied;
}

/** 从单文件字节流就地提取压缩后的声明摘要映射（不留存原始字节缓冲）。 */
export function computeBasisSymbolDigestsFromStream(
  relPath: string,
  bytes: Uint8Array,
): Record<string, string> | undefined {
  try {
    const parsed = computeSymbolSignatureMapFromBytes(relPath, bytes);
    if (parsed.status !== 'ready') return undefined;
    return compressSymbolSignatureMap(parsed.byName);
  } catch {
    return undefined;
  }
}

/** 为笔记 `basisFiles` 收集源码文件（TS/Python）的公开导出声明指纹；优先复用流式 `prefetchedDigests` 以消除字节-符号 TOCTOU 与整包缓冲滞留，超过 12 个导出符号压缩为 `*` 聚合指纹。 */
export async function computeBasisSymbolDigests(
  codeAnalysis: Pick<CodeAnalysisService, 'computeSymbolSignatureMap'>,
  realRoot: string,
  basisFiles: readonly string[],
  optsOrSignal?:
    | AbortSignal
    | {
        signal?: AbortSignal;
        prefetchedDigests?: ReadonlyMap<string, Record<string, string>>;
      },
): Promise<Record<string, Record<string, string>>> {
  const isSignal = optsOrSignal !== undefined && typeof (optsOrSignal as AbortSignal).aborted === 'boolean';
  const signal = isSignal ? (optsOrSignal as AbortSignal) : (optsOrSignal as { signal?: AbortSignal } | undefined)?.signal;
  const prefetchedDigests = isSignal
    ? undefined
    : (optsOrSignal as { prefetchedDigests?: ReadonlyMap<string, Record<string, string>> } | undefined)
        ?.prefetchedDigests;

  const result: Record<string, Record<string, string>> = {};
  const uniquePaths = [...new Set(basisFiles)].filter(p => isSafeCatalogPath(p));
  for (const relPath of uniquePaths) {
    signal?.throwIfAborted();
    try {
      const prefetched = prefetchedDigests?.get(relPath);
      if (prefetched !== undefined) {
        if (Object.keys(prefetched).length > 0) {
          Object.defineProperty(result, relPath, {
            value: prefetched,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        continue;
      }
      if (prefetchedDigests !== undefined || typeof codeAnalysis.computeSymbolSignatureMap !== 'function') {
        continue;
      }
      const res = await codeAnalysis.computeSymbolSignatureMap(realRoot, relPath, signal);
      if (res?.status === 'ready') {
        const compressed = compressSymbolSignatureMap(res.byName);
        if (compressed) {
          Object.defineProperty(result, relPath, {
            value: compressed,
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
  verifiedBlobSha?: string,
): Record<string, unknown> {
  const anchorStr = formatAnchorString(decodedNote.anchor);
  const extraAnchors = decodedNote.extraAnchors.map(formatAnchorString);
  // 规范化锚点索引集合：仅收录主锚点与 extraAnchors，严禁将 flow.steps 中间节点混入模块级投影。
  const anchors = [...new Set([anchorStr, ...extraAnchors])];
  return {
    noteId: decodedNote.id,
    noteKind: decodedNote.kind,
    anchor: anchorStr,
    extraAnchors,
    anchors,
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
    ...(decodedNote.verifiedBy !== undefined ? { verifiedBy: decodedNote.verifiedBy } : {}),
    // 仅由服务端受信任核验/记录路径传入 verifiedBlobSha，绝不从磁盘明文直接拷贝。
    ...(verifiedBlobSha !== undefined ? { verifiedBlobSha } : {}),
    ...(decodedNote.updatedAt !== undefined ? { updatedAt: decodedNote.updatedAt } : {}),
    ...(decodedNote.supersedes !== undefined ? { supersedes: decodedNote.supersedes } : {}),
    ...(decodedNote.docOrder !== undefined ? { docOrder: decodedNote.docOrder } : {}),
    ...(decodedNote.basisPolicy !== undefined ? { basisPolicy: decodedNote.basisPolicy } : {}),
    ...(decodedNote.steps !== undefined ? { steps: decodedNote.steps } : {}),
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
    ...(note.verifiedBy !== undefined ? { verifiedBy: note.verifiedBy } : {}),
    ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
    ...(note.supersedes !== undefined ? { supersedes: note.supersedes } : {}),
    ...(note.docOrder !== undefined ? { docOrder: note.docOrder } : {}),
    ...(note.basisPolicy !== undefined ? { basisPolicy: note.basisPolicy } : {}),
    bodyBytes: note.bodyBytes,
    verifyState: note.verifyState,
    verifyReason: note.verifyReason,
  };
}

export function anchorMatchesModuleId(anchorStr: string, moduleId: string): boolean {
  return anchorStr === `module:${moduleId}` || anchorStr.startsWith(`interface:${moduleId}/`);
}

const STALE_VERIFY_REASONS = new Set<PendingVerifyReason>(['basis_missing', 'basis_changed', 'decode_error']);

/** 归约单条笔记的综合有效状态：`stale`（事实失效）> `pending`（待人工复核）> `verified` > `observed`。 */
export function deriveEffectiveNoteStatus(
  trustState: NoteTrustState | undefined,
  verifyState: VerifyState,
  verifyReasons?: readonly PendingVerifyReason[],
): EffectiveNoteStatus {
  if (verifyReasons && verifyReasons.some(r => STALE_VERIFY_REASONS.has(r))) {
    return 'stale';
  }
  if (verifyState === 'needs_verification' || (verifyReasons && verifyReasons.length > 0)) {
    return 'pending';
  }
  if (trustState === 'verified') {
    return 'verified';
  }
  return 'observed';
}

/** 格式化结构化 Markdown 视图用的状态徽章文本（不含外层方括号）：`verified` / `observed` / `pending` / `stale:<reason>`。 */
export function formatEffectiveStatusBadge(
  trustState: NoteTrustState | undefined,
  verifyState: VerifyState,
  verifyReason: VerifyReason,
  verifyReasons?: readonly PendingVerifyReason[],
): string {
  const effectiveReasons =
    verifyReasons && verifyReasons.length > 0
      ? verifyReasons
      : verifyReason
        ? [verifyReason]
        : [];
  const status = deriveEffectiveNoteStatus(trustState, verifyState, effectiveReasons);
  if (status === 'stale') {
    const staleReason =
      effectiveReasons.find(r => STALE_VERIFY_REASONS.has(r))
      ?? verifyReason
      ?? 'basis_changed';
    return `stale:${staleReason}`;
  }
  return status;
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
