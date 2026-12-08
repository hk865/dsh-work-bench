import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import * as ts from 'typescript';
import type {
  ComparedMaterialV1, DuplicateCandidateV1, DuplicateLimitsV1, DuplicateLocationV1, DuplicateReportV1,
} from './ports.js';
import { sha256Text } from './project-source-snapshot.js';

/**
 * Duplicate candidates over one comparison's already-produced material.
 *
 * The pool is the after side's TypeScript/JavaScript text only; "new" is judged against the
 * before side by (path, name) for definitions and (path, digest) for literals, never by line.
 * The report never judges whether two pieces are one rule.
 */
export const DUP_MIN_STRING_CHARS = 40;
export const DUP_LIMIT = 50;
export const DUP_LITERAL_PREVIEW_CHARS = 160;
export const DUP_REPORT_MAX_BYTES = 32 * 1024;
export const DUPLICATE_LIMITS: DuplicateLimitsV1 = {
  minStringChars: DUP_MIN_STRING_CHARS, limit: DUP_LIMIT,
  literalPreviewChars: DUP_LITERAL_PREVIEW_CHARS, maxReportBytes: DUP_REPORT_MAX_BYTES };

type CachedDecl = { name: string; line: number };
type CachedLiteral = { line: number; preview: string; length: number; digest: string };
type CachedFileFacts = { declarations: readonly CachedDecl[]; literals: readonly CachedLiteral[] };

const MAX_DUP_FILE_CACHE = 4096;
const dupFileFactsCache = new Map<string, CachedFileFacts>();

/** 单遍 `ts.createSourceFile` 同时提取顶层声明与字符串字面量，并按内容哈希 LRU 缓存（未改动文件零重复解析）。 */
function extractSingleFileDupFacts(path: string, text: string): CachedFileFacts {
  const ext = extname(path).toLowerCase();
  const key = `${ext}\0${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  const cached = dupFileFactsCache.get(key);
  if (cached) {
    dupFileFactsCache.delete(key);
    dupFileFactsCache.set(key, cached);
    return cached;
  }

  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, false);
  const declarations: CachedDecl[] = [];
  const lineOfPos = (pos: number) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          declarations.push({ name: declaration.name.text, line: lineOfPos(declaration.name.getStart(sourceFile)) });
        }
      }
      continue;
    }
    if (
      !(
        ts.isFunctionDeclaration(statement)
        || ts.isClassDeclaration(statement)
        || ts.isInterfaceDeclaration(statement)
        || ts.isTypeAliasDeclaration(statement)
        || ts.isEnumDeclaration(statement)
        || ts.isModuleDeclaration(statement)
      )
    ) {
      continue;
    }
    const name = statement.name;
    if (!name) continue;
    declarations.push({ name: name.text, line: lineOfPos(name.getStart(sourceFile)) });
  }

  const literals: CachedLiteral[] = [];
  const visitStringLiterals = (node: ts.Node): void => {
    if (ts.isStringLiteral(node)) {
      const value = node.text;
      // 仅对达到长度下限的字符串计算 SHA-256 与字符长度，避免对短标识符/import 路径做无效哈希。
      if (value.length >= DUP_MIN_STRING_CHARS) {
        const cpLen = Array.from(value).length;
        literals.push({
          line: lineOfPos(node.getStart(sourceFile)),
          preview: value,
          length: cpLen,
          digest: sha256Text(value),
        });
      }
    }
    ts.forEachChild(node, visitStringLiterals);
  };
  ts.forEachChild(sourceFile, visitStringLiterals);

  const facts: CachedFileFacts = { declarations, literals };
  if (dupFileFactsCache.size >= MAX_DUP_FILE_CACHE) {
    const oldest = dupFileFactsCache.keys().next().value;
    if (typeof oldest === 'string') dupFileFactsCache.delete(oldest);
  }
  dupFileFactsCache.set(key, facts);
  return facts;
}

type Occurrence = DuplicateLocationV1 & { isNew: boolean };
type LiteralOccurrence = Occurrence & { preview: string; length: number; digest: string };

const locationOrder = (left: DuplicateLocationV1, right: DuplicateLocationV1): number =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : left.line - right.line;

const candidateKey = (candidate: DuplicateCandidateV1): string =>
  candidate.kind === 'definition' ? candidate.name : candidate.digest;

/** Rule 5: deterministic order, so the cap and the byte budget always cut the same suffix. */
const candidateOrder = (left: DuplicateCandidateV1, right: DuplicateCandidateV1): number =>
  locationOrder(left.first, right.first)
  || locationOrder(left.second, right.second)
  || (left.kind === right.kind ? 0 : left.kind === 'definition' ? -1 : 1)
  || (candidateKey(left) < candidateKey(right) ? -1 : candidateKey(left) > candidateKey(right) ? 1 : 0);

const firstOther = <T extends DuplicateLocationV1>(occurrences: readonly T[], fresh: DuplicateLocationV1): T | undefined =>
  occurrences.find(item => item.path !== fresh.path || item.line !== fresh.line);

/** One candidate per key: the first new occurrence pairs with the first other location. */
function pairForKey<T extends Occurrence>(occurrences: readonly T[]): [T, T] | null {
  if (occurrences.length < 2) return null;
  const sorted = [...occurrences].sort(locationOrder);
  const fresh = sorted.find(item => item.isNew);
  if (!fresh) return null;
  const other = firstOther(sorted, fresh);
  if (!other) return null;
  return locationOrder(fresh, other) <= 0 ? [fresh, other] : [other, fresh];
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const groupedKey = key(item);
    const bucket = grouped.get(groupedKey);
    if (bucket) bucket.push(item);
    else grouped.set(groupedKey, [item]);
  }
  return grouped;
}

/**
 * Build the report from the one comparison material pair. Uses single-pass AST extraction
 * with content-hash LRU caching so unmodified files are never re-parsed 4x.
 */
export async function duplicateCandidates(
  material: { before: ComparedMaterialV1; after: ComparedMaterialV1 },
  limits: DuplicateLimitsV1,
): Promise<DuplicateReportV1> {
  const beforeDefinitions = new Set<string>();
  const beforeLiteralSites = new Set<string>();
  const beforeByPath = new Map<string, string>();

  for (const file of material.before.files) {
    beforeByPath.set(file.path, file.text);
  }

  const afterTextByPath = new Map<string, string>();
  const afterFactsByPath = new Map<string, CachedFileFacts>();
  for (const file of material.after.files) {
    afterTextByPath.set(file.path, file.text);
    const facts = extractSingleFileDupFacts(file.path, file.text);
    afterFactsByPath.set(file.path, facts);
    const prevText = beforeByPath.get(file.path);
    if (prevText === file.text) {
      // 未改动文件直接复用同一份解析结果，免除二次解析。
      for (const d of facts.declarations) beforeDefinitions.add(file.path + '\0' + d.name);
      for (const l of facts.literals) beforeLiteralSites.add(file.path + '\0' + l.digest);
    }
  }

  for (const file of material.before.files) {
    if (afterTextByPath.get(file.path) === file.text) continue;
    const facts = extractSingleFileDupFacts(file.path, file.text);
    for (const d of facts.declarations) beforeDefinitions.add(file.path + '\0' + d.name);
    for (const l of facts.literals) beforeLiteralSites.add(file.path + '\0' + l.digest);
  }

  const candidates: DuplicateCandidateV1[] = [];
  const definitions: Array<DuplicateLocationV1 & { name: string; isNew: boolean }> = [];
  const literals: LiteralOccurrence[] = [];

  for (const file of material.after.files) {
    const facts = afterFactsByPath.get(file.path)!;
    for (const item of facts.declarations) {
      definitions.push({
        path: file.path,
        line: item.line,
        name: item.name,
        isNew: !beforeDefinitions.has(file.path + '\0' + item.name),
      });
    }
    for (const item of facts.literals) {
      if (item.length < limits.minStringChars) continue;
      literals.push({
        path: file.path,
        line: item.line,
        preview: item.preview,
        length: item.length,
        digest: item.digest,
        isNew: !beforeLiteralSites.has(file.path + '\0' + item.digest),
      });
    }
  }

  for (const [name, occurrences] of groupBy(definitions, item => item.name)) {
    const pair = pairForKey(occurrences);
    if (!pair) continue;
    candidates.push({ kind: 'definition', name,
      first: { path: pair[0].path, line: pair[0].line },
      second: { path: pair[1].path, line: pair[1].line } });
  }

  for (const [digest, occurrences] of groupBy(literals, item => item.digest)) {
    const pair = pairForKey(occurrences);
    if (!pair) continue;
    const literal = pair[0].isNew ? pair[0] : pair[1];
    candidates.push({ kind: 'literal',
      preview: Array.from(literal.preview).slice(0, limits.literalPreviewChars).join(''),
      length: literal.length, digest,
      first: { path: pair[0].path, line: pair[0].line },
      second: { path: pair[1].path, line: pair[1].line } });
  }

  const coverage = {
    scanned: material.after.files.length + material.after.skipped,
    skipped: material.after.skipped,
  };
  const ordered = candidates.sort(candidateOrder);
  const accepted: DuplicateCandidateV1[] = [];
  let truncated = ordered.length > limits.limit;
  for (const candidate of ordered.slice(0, limits.limit)) {
    accepted.push(candidate);
    if (Buffer.byteLength(JSON.stringify({ candidates: accepted, coverage, truncated: ordered.length > accepted.length })) > limits.maxReportBytes) {
      accepted.pop();
      truncated = true;
      break;
    }
  }
  return { candidates: accepted, coverage, truncated };
}
