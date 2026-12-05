/**
 * 单文件导出符号、导入绑定与被外部引用站点聚合查询：
 * 内建基于内容 SHA-256 的只读 LRU 事实缓存（`ExternalFileFactCache`），
 * 使主仓与并发 Worktree 对内容未变文件直接复用解析结果，避免重复运行 TS AST 与 Python 扫描。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import * as ts from 'typescript';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import { buildMinimalPythonEnv, resolvePythonExecutable, resolvePythonPath } from './workspace/runtime-paths.js';
import { queryScriptPath } from './workspace/script-path.js';
import {
  CPP_EXTS,
  PYTHON_EXTS,
  TS_EXTS,
  type CodeLanguage,
  type ExternalFileFactCacheLike,
  type ExternalSymbolCacheStats,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolsHost,
  type ExternalSymbolSummary,
  type FileExternalSymbolsResult,
  type FileSymbolSignatureMapResult,
  type SymbolSignatureDiff,
  type SymbolSignatureEntry,
} from './service-types.js';

type ExportMeta = {
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
  readonly declDigest: string;
  readonly reexportSource?: string;
};

type TsImportBinding = {
  readonly specifier: string;
  readonly line: number;
  readonly typeOnly: boolean;
  readonly hasDefault: boolean;
  readonly defaultLine?: number;
  readonly namespaceAlias?: string;
  readonly named: readonly { orig: string; line: number }[];
  readonly starExport?: boolean;
};

type TsNsUsage = {
  readonly alias: string;
  readonly member: string;
  readonly line: number;
};

type PyFromImport = {
  readonly modExpr: string;
  readonly names: readonly string[] | '*';
  readonly line: number;
};

type PyIdentLine = {
  readonly line: number;
  readonly idents: readonly string[];
};

export interface ExtractedImportSpecifier {
  readonly specifier: string;
  readonly line: number;
  readonly typeOnly: boolean;
}

interface ParsedFileFacts {
  readonly exports: readonly ExportMeta[];
  readonly starReexports?: readonly SymbolSignatureEntry[];
  readonly signatureIncomplete?: boolean;
  readonly importSpecifiers: readonly ExtractedImportSpecifier[];
  readonly tsImports?: readonly TsImportBinding[];
  readonly tsNsUsages?: readonly TsNsUsage[];
  readonly pyFromImports?: readonly PyFromImport[];
  readonly pyIdentLines?: readonly PyIdentLine[];
}

interface CacheEntry {
  readonly facts: ParsedFileFacts;
  readonly accountedBytes: number;
}

const DEFAULT_FACT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_FACT_CACHE_MAX_ENTRIES = 4_000;
const MAX_SINGLE_FACT_RECORD_BYTES = 256 * 1024;
const ENTRY_OVERHEAD_BYTES = 192;

function hashDeclDigest(canonical: string): string {
  return `sig1:${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}

/** 利用 TS 词法扫描器剥离注释并归一化空白；可选保留换行边界以防未标注返回类型时丢失 ASI 语义分界。 */
function stripTsCommentsAndNormalize(text: string, preserveLineBreaks = false): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    if (preserveLineBreaks && tokens.length > 0 && scanner.hasPrecedingLineBreak()) {
      tokens.push('\n');
    }
    tokens.push(scanner.getTokenText());
    tok = scanner.scan();
  }
  return tokens.join(' ');
}

function truncateSig(raw: string): string {
  const single = raw.split(/\r?\n/)[0]?.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim() ?? '';
  return single.length > 100 ? `${single.slice(0, 99)}…` : single;
}

function estimateParsedFactsBytes(cacheKey: string, facts: ParsedFileFacts): number {
  let bytes = ENTRY_OVERHEAD_BYTES + cacheKey.length * 2;
  for (const exp of facts.exports) {
    bytes += 64 + exp.name.length * 2 + exp.signature.length * 2 + exp.declDigest.length * 2 + (exp.reexportSource?.length ?? 0) * 2;
  }
  if (facts.starReexports) {
    for (const s of facts.starReexports) {
      bytes += 56 + s.name.length * 2 + s.signature.length * 2 + s.declDigest.length * 2 + (s.reexportSource?.length ?? 0) * 2;
    }
  }
  for (const imp of facts.importSpecifiers) {
    bytes += 24 + imp.specifier.length * 2;
  }
  if (facts.tsImports) {
    for (const item of facts.tsImports) {
      let namedBytes = 0;
      for (const n of item.named) {
        namedBytes += 20 + n.orig.length * 2;
      }
      bytes += 32 + item.specifier.length * 2 + (item.namespaceAlias?.length ?? 0) * 2 + namedBytes;
    }
  }
  if (facts.tsNsUsages) {
    for (const u of facts.tsNsUsages) {
      bytes += 24 + u.alias.length * 2 + u.member.length * 2;
    }
  }
  if (facts.pyFromImports) {
    for (const item of facts.pyFromImports) {
      let namesBytes = 8;
      if (Array.isArray(item.names)) {
        namesBytes = 0;
        for (const name of item.names) namesBytes += 12 + name.length * 2;
      }
      bytes += 32 + item.modExpr.length * 2 + namesBytes;
    }
  }
  if (facts.pyIdentLines) {
    for (const line of facts.pyIdentLines) {
      let identBytes = 16;
      for (const id of line.idents) identBytes += 8 + id.length * 2;
      bytes += identBytes;
    }
  }
  return bytes;
}

/**
 * 基于 `parserRev + language + rawSha256` 的进程内有界 LRU 缓存。
 * 键值与路径、工作区无关，同一物理机器上多个 Worktree 可零重复解析地共享未改文件事实。
 */
export class ExternalFileFactCache implements ExternalFileFactCacheLike {
  readonly kind = 'external_file_fact_cache' as const;
  readonly maxBytes: number;
  readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private accountedBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(opts: { maxBytes?: number; maxEntries?: number } = {}) {
    this.maxBytes = Math.max(0, opts.maxBytes ?? DEFAULT_FACT_CACHE_MAX_BYTES);
    this.maxEntries = Math.max(0, opts.maxEntries ?? DEFAULT_FACT_CACHE_MAX_ENTRIES);
  }

  getOrCompute(
    cacheKey: string,
    compute: () => ParsedFileFacts,
  ): ParsedFileFacts {
    if (this.maxBytes === 0 || this.maxEntries === 0) {
      this.misses += 1;
      return compute();
    }

    const existing = this.entries.get(cacheKey);
    if (existing) {
      this.hits += 1;
      // 刷新 LRU 热度顺序。
      this.entries.delete(cacheKey);
      this.entries.set(cacheKey, existing);
      return existing.facts;
    }

    this.misses += 1;
    const facts = compute();
    const accountedBytes = estimateParsedFactsBytes(cacheKey, facts);
    if (accountedBytes > MAX_SINGLE_FACT_RECORD_BYTES || accountedBytes > this.maxBytes) {
      return facts;
    }

    while (
      this.entries.size > 0
      && (this.accountedBytes + accountedBytes > this.maxBytes || this.entries.size >= this.maxEntries)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.accountedBytes -= oldest.accountedBytes;
      }
      this.evictions += 1;
    }

    this.entries.set(cacheKey, { facts, accountedBytes });
    this.accountedBytes += accountedBytes;
    return facts;
  }

  clear(): void {
    this.entries.clear();
    this.accountedBytes = 0;
  }

  stats(): ExternalSymbolCacheStats {
    return {
      entries: this.entries.size,
      accountedBytes: this.accountedBytes,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

const stringLike = (node: ts.Node | undefined): node is ts.StringLiteralLike =>
  !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

function stripTsModifiersPrefix(stmt: ts.Node, sf: ts.SourceFile): string {
  const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) ?? [] : [];
  return mods.map(m => m.getText(sf)).join(' ');
}

function canonicalTsFunctionHeader(
  stmt: ts.FunctionLikeDeclarationBase,
  sf: ts.SourceFile,
  preserveBody = false,
): string {
  const full = stmt.getText(sf);
  const canStripBody =
    !preserveBody
    && (
      ts.isConstructorDeclaration(stmt)
      || ts.isSetAccessorDeclaration(stmt)
      || stmt.type !== undefined
    );
  if (canStripBody && 'body' in stmt && stmt.body) {
    const bodyOffset = stmt.body.getStart(sf) - stmt.getStart(sf);
    if (bodyOffset > 0) {
      return stripTsCommentsAndNormalize(full.slice(0, bodyOffset));
    }
  }
  // 无显式返回类型标注或需保留构造流类型推断时保留换行（防止 `return 1` vs `return\n1` ASI 语义丢失），仅剥离注释与多余水平空白。
  return stripTsCommentsAndNormalize(full, true);
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function classHasUnannotatedPrivateProperty(stmt: ts.ClassDeclaration): boolean {
  for (const member of stmt.members) {
    if (!ts.isPropertyDeclaration(member) || member.type) continue;
    const isPrivateMod = ts.canHaveModifiers(member)
      && (ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword) ?? false);
    const isPrivateName = Boolean(member.name && ts.isPrivateIdentifier(member.name));
    if ((isPrivateMod || isPrivateName) && !member.initializer) {
      return true;
    }
  }
  return false;
}

function classHasUnannotatedPublicMember(stmt: ts.ClassDeclaration): boolean {
  for (const member of stmt.members) {
    if (ts.isClassStaticBlockDeclaration(member) || ts.isConstructorDeclaration(member)) continue;
    const isPrivateMod = ts.canHaveModifiers(member)
      && (ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword) ?? false);
    const isPrivateName = Boolean(member.name && ts.isPrivateIdentifier(member.name));
    if (isPrivateMod || isPrivateName) continue;
    if ((ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) && !member.type) {
      return true;
    }
    if (ts.isPropertyDeclaration(member) && !member.type) {
      const unwrappedInit = member.initializer ? unwrapParens(member.initializer) : undefined;
      if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
        if (!unwrappedInit.type) return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function canonicalTsClassDecl(stmt: ts.ClassDeclaration, sf: ts.SourceFile): string {
  const nameText = stmt.name?.text ?? 'default';
  const modsText = stripTsModifiersPrefix(stmt, sf);
  const typeParams = stmt.typeParameters ? `<${stmt.typeParameters.map(tp => tp.getText(sf)).join(', ')}>` : '';
  const heritage = stmt.heritageClauses ? stmt.heritageClauses.map(hc => hc.getText(sf)).join(' ') : '';
  const header = stripTsCommentsAndNormalize([modsText, 'class', nameText + typeParams, heritage].filter(Boolean).join(' '));
  // 当公开方法/getter/属性缺少显式类型标注时，TS 可能从私有成员推断公开返回类型；
  // 若同时存在未标注且无初始值的私有字段，还需保留 constructor/setter 等体以捕获控制流赋值类型变化。
  const trackPrivateForInference = classHasUnannotatedPublicMember(stmt);
  const preserveBodyForInference = trackPrivateForInference && classHasUnannotatedPrivateProperty(stmt);
  const members: string[] = [];
  for (const member of stmt.members) {
    if (ts.isClassStaticBlockDeclaration(member)) continue;
    // 构造器访问修饰符（如 `private constructor()`）直接决定外部能否 `new`，必须在私有成员过滤前保留到公开契约中。
    if (ts.isConstructorDeclaration(member)) {
      members.push(canonicalTsFunctionHeader(member, sf, preserveBodyForInference));
      continue;
    }
    const isPrivateMod = ts.canHaveModifiers(member)
      && (ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword) ?? false);
    const isPrivateName = Boolean(member.name && ts.isPrivateIdentifier(member.name));
    const isPrivateMember = isPrivateMod || isPrivateName;
    if (isPrivateMember && !trackPrivateForInference) continue;
    const prefix = isPrivateMember ? 'private_dep:' : '';
    if (
      ts.isMethodDeclaration(member)
      || ts.isGetAccessorDeclaration(member)
      || ts.isSetAccessorDeclaration(member)
    ) {
      members.push(`${prefix}${canonicalTsFunctionHeader(member, sf, preserveBodyForInference)}`);
    } else if (ts.isPropertyDeclaration(member)) {
      const mMods = stripTsModifiersPrefix(member, sf);
      const qOrB = member.questionToken ? '?' : member.exclamationToken ? '!' : '';
      const unwrappedInit = member.initializer ? unwrapParens(member.initializer) : undefined;
      if (member.type) {
        members.push(`${prefix}${stripTsCommentsAndNormalize(`${mMods} ${member.name.getText(sf)}${qOrB}: ${member.type.getText(sf)}`)}`);
      } else if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
        members.push(`${prefix}${stripTsCommentsAndNormalize(`${mMods} ${member.name.getText(sf)}${qOrB}`)} = ${canonicalTsFunctionHeader(unwrappedInit, sf)}`);
      } else {
        members.push(`${prefix}${stripTsCommentsAndNormalize(member.getText(sf))}`);
      }
    } else if (ts.isIndexSignatureDeclaration(member)) {
      members.push(stripTsCommentsAndNormalize(member.getText(sf)));
    }
  }
  return `${header} { ${members.join('; ')} }`;
}

function canonicalTsVariableDecl(stmt: ts.VariableStatement, decl: ts.VariableDeclaration, sf: ts.SourceFile): string {
  const mods = stripTsModifiersPrefix(stmt, sf);
  const declKind = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
    ? 'const'
    : (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
      ? 'let'
      : 'var';
  const name = decl.name.getText(sf);
  const unwrappedInit = decl.initializer ? unwrapParens(decl.initializer) : undefined;
  if (decl.type) {
    // 显式标注类型的导出变量/常量仅对类型声明敏感，实现值调整不触发语义漂移。
    const base = `${mods} ${declKind} ${name}: ${decl.type.getText(sf)}`;
    if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
      return `${stripTsCommentsAndNormalize(base)} = ${canonicalTsFunctionHeader(unwrappedInit, sf)}`;
    }
    return stripTsCommentsAndNormalize(base);
  }
  if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
    return `${stripTsCommentsAndNormalize(`${mods} ${declKind} ${name}`)} = ${canonicalTsFunctionHeader(unwrappedInit, sf)}`;
  }
  return stripTsCommentsAndNormalize(`${mods} ${declKind} ${decl.getText(sf)}`);
}

function canonicalTsExportDefaultExpr(stmt: ts.ExportAssignment, sf: ts.SourceFile): string {
  const unwrappedExpr = unwrapParens(stmt.expression);
  if (ts.isArrowFunction(unwrappedExpr) || ts.isFunctionExpression(unwrappedExpr)) {
    return `export default ${canonicalTsFunctionHeader(unwrappedExpr, sf)}`;
  }
  return stripTsCommentsAndNormalize(stmt.getText(sf));
}

function collectTsBindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    collectTsBindingNames(el.name, out);
  }
}

function collectTsIdentRefsFromNode(node: ts.Node | undefined, out: Set<string>): void {
  if (!node) return;
  const stack: ts.Node[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (ts.isIdentifier(cur)) {
      out.add(cur.text);
      continue;
    }
    ts.forEachChild(cur, child => {
      stack.push(child);
    });
  }
}

function collectTsFunctionSignatureRefs(fn: ts.FunctionLikeDeclarationBase, out: Set<string>): void {
  if (fn.typeParameters) {
    for (const tp of fn.typeParameters) collectTsIdentRefsFromNode(tp, out);
  }
  for (const param of fn.parameters) {
    collectTsIdentRefsFromNode(param, out);
  }
  if (fn.type) {
    collectTsIdentRefsFromNode(fn.type, out);
  } else if (!ts.isConstructorDeclaration(fn) && !ts.isSetAccessorDeclaration(fn) && 'body' in fn && fn.body) {
    collectTsIdentRefsFromNode(fn.body, out);
  }
}

function collectTsClassSignatureRefs(cls: ts.ClassDeclaration, out: Set<string>): void {
  if (cls.typeParameters) {
    for (const tp of cls.typeParameters) collectTsIdentRefsFromNode(tp, out);
  }
  if (cls.heritageClauses) {
    for (const hc of cls.heritageClauses) collectTsIdentRefsFromNode(hc, out);
  }
  const trackPrivateForInference = classHasUnannotatedPublicMember(cls);
  for (const member of cls.members) {
    if (ts.isClassStaticBlockDeclaration(member)) continue;
    if (ts.isConstructorDeclaration(member)) {
      collectTsFunctionSignatureRefs(member, out);
      continue;
    }
    const isPrivateMod = ts.canHaveModifiers(member)
      && (ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword) ?? false);
    const isPrivateName = Boolean(member.name && ts.isPrivateIdentifier(member.name));
    if ((isPrivateMod || isPrivateName) && !trackPrivateForInference) continue;
    if (
      ts.isMethodDeclaration(member)
      || ts.isGetAccessorDeclaration(member)
      || ts.isSetAccessorDeclaration(member)
    ) {
      collectTsFunctionSignatureRefs(member, out);
    } else if (ts.isPropertyDeclaration(member)) {
      const unwrappedInit = member.initializer ? unwrapParens(member.initializer) : undefined;
      if (member.type) {
        collectTsIdentRefsFromNode(member.type, out);
        if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
          collectTsFunctionSignatureRefs(unwrappedInit, out);
        }
      } else if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
        collectTsFunctionSignatureRefs(unwrappedInit, out);
      } else {
        collectTsIdentRefsFromNode(member, out);
      }
    } else if (ts.isIndexSignatureDeclaration(member)) {
      collectTsIdentRefsFromNode(member, out);
    }
  }
}

function collectTsVariableSignatureRefs(decl: ts.VariableDeclaration, out: Set<string>): void {
  const unwrappedInit = decl.initializer ? unwrapParens(decl.initializer) : undefined;
  if (decl.type) {
    collectTsIdentRefsFromNode(decl.type, out);
    if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
      collectTsFunctionSignatureRefs(unwrappedInit, out);
    }
    return;
  }
  if (unwrappedInit && (ts.isArrowFunction(unwrappedInit) || ts.isFunctionExpression(unwrappedInit))) {
    collectTsFunctionSignatureRefs(unwrappedInit, out);
    return;
  }
  collectTsIdentRefsFromNode(decl, out);
}

function canonicalTsVariablePatternDecl(
  stmt: ts.VariableStatement,
  decl: ts.VariableDeclaration,
  boundName: string,
  sf: ts.SourceFile,
): string {
  const mods = stripTsModifiersPrefix(stmt, sf);
  const declKind = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
    ? 'const'
    : (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
      ? 'let'
      : 'var';
  if (decl.type) {
    return stripTsCommentsAndNormalize(`${mods} ${declKind} ${boundName} of (${decl.name.getText(sf)}: ${decl.type.getText(sf)})`);
  }
  return stripTsCommentsAndNormalize(`${mods} ${declKind} ${boundName} of (${decl.getText(sf)})`);
}

function parseTypeScriptFacts(relPath: string, text: string): ParsedFileFacts {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const rangeOfNode = (node: ts.Node): { startLine: number; endLine: number } => ({
    startLine: lineOfPos(node.getStart(sf)),
    endLine: Math.max(lineOfPos(node.getStart(sf)), lineOfPos(node.getEnd())),
  });
  const hasKeyword = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(m => m.kind === kind) ?? false);

  // 1) 记录顶层声明与局部依赖指纹（累计同名重载、合并声明，并对解构绑定、局部变量/类型引用展开传递依赖）。
  interface AccumulatedDecl {
    kind: string;
    startLine: number;
    endLine: number;
    signatures: string[];
    canons: string[];
    refs: Set<string>;
    reexportSource?: string;
  }
  interface LocalDepEntry {
    canons: string[];
    refs: Set<string>;
  }
  const addLocalDep = (name: string, canon: string, refs: ReadonlySet<string>): void => {
    const existing = localDepCanon.get(name);
    if (existing) {
      existing.canons.push(canon);
      for (const r of refs) existing.refs.add(r);
      return;
    }
    localDepCanon.set(name, { canons: [canon], refs: new Set(refs) });
  };
  const addDeclPart = (
    target: Map<string, AccumulatedDecl>,
    key: string,
    kind: string,
    range: { startLine: number; endLine: number },
    signature: string,
    canon: string,
    refs: ReadonlySet<string>,
    reexportSource?: string,
  ): void => {
    const existing = target.get(key);
    if (existing) {
      existing.endLine = Math.max(existing.endLine, range.endLine);
      existing.signatures.push(signature);
      existing.canons.push(canon);
      for (const r of refs) existing.refs.add(r);
      if (reexportSource && !existing.reexportSource) {
        existing.reexportSource = reexportSource;
      }
      return;
    }
    target.set(key, {
      kind,
      startLine: range.startLine,
      endLine: range.endLine,
      signatures: [signature],
      canons: [canon],
      refs: new Set(refs),
      ...(reexportSource ? { reexportSource } : {}),
    });
  };
  const finalizeDeclMap = (
    acc: AccumulatedDecl,
    selfName?: string,
    includeLocalDeps = false,
  ): Omit<ExportMeta, 'name'> => {
    const fullCanons = [...acc.canons];
    if (includeLocalDeps && acc.refs.size > 0) {
      const visited = new Set<string>();
      if (selfName) visited.add(selfName);
      const discovered: string[] = [];
      const queue = [...acc.refs];
      while (queue.length > 0) {
        const depName = queue.shift()!;
        if (visited.has(depName)) continue;
        visited.add(depName);
        const dep = localDepCanon.get(depName);
        if (!dep) continue;
        discovered.push(depName);
        for (const nxt of dep.refs) {
          if (!visited.has(nxt)) queue.push(nxt);
        }
      }
      discovered.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const depName of discovered) {
        const dep = localDepCanon.get(depName)!;
        fullCanons.push(`@dep:${depName}=${hashDeclDigest(dep.canons.join('\n'))}`);
      }
      // 同名 import + 本地声明合并（如 `import type { Foo } from './v1'; export const Foo: Foo = ...`）时单独追踪导入绑定，避免被 selfName 自排除漏检。
      if (selfName && acc.refs.has(selfName) && localImportCanon.has(selfName)) {
        fullCanons.push(`@imp:${selfName}=${hashDeclDigest(localImportCanon.get(selfName)!.join('\n'))}`);
      }
    }
    return {
      kind: acc.kind,
      startLine: acc.startLine,
      endLine: acc.endLine,
      signature: truncateSig(acc.signatures.join(' | ')),
      declDigest: hashDeclDigest(fullCanons.join('\n')),
      ...(acc.reexportSource ? { reexportSource: acc.reexportSource } : {}),
    };
  };

  const localAccum = new Map<string, AccumulatedDecl>();
  const localDepCanon = new Map<string, LocalDepEntry>();
  const localImportCanon = new Map<string, string[]>();
  const recordLocalImport = (name: string, canon: string): void => {
    const prev = localImportCanon.get(name);
    if (prev) prev.push(canon);
    else localImportCanon.set(name, [canon]);
    addLocalDep(name, canon, new Set());
  };
  const exportAccum = new Map<string, AccumulatedDecl>();
  const starReexports: SymbolSignatureEntry[] = [];
  const tsImports: TsImportBinding[] = [];
  const importSpecifiers: ExtractedImportSpecifier[] = [];
  const nsAliases = new Set<string>();
  const seenSpecLines = new Set<string>();
  let signatureIncomplete = false;

  const pushSpec = (specifier: string, line: number, typeOnly: boolean): void => {
    const key = `${line}\0${specifier}\0${typeOnly ? 1 : 0}`;
    if (seenSpecLines.has(key)) return;
    seenSpecLines.add(key);
    importSpecifiers.push({ specifier, line, typeOnly });
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const r = rangeOfNode(stmt);
      const canon = `fn:${canonicalTsFunctionHeader(stmt, sf)}`;
      const refs = new Set<string>();
      collectTsFunctionSignatureRefs(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'function', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const r = rangeOfNode(stmt);
      const canon = `class:${canonicalTsClassDecl(stmt, sf)}`;
      const refs = new Set<string>();
      collectTsClassSignatureRefs(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'class', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      const canon = `iface:${stripTsCommentsAndNormalize(stmt.getText(sf))}`;
      const refs = new Set<string>();
      collectTsIdentRefsFromNode(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'interface', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      const canon = `type:${stripTsCommentsAndNormalize(stmt.getText(sf))}`;
      const refs = new Set<string>();
      collectTsIdentRefsFromNode(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'type', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isEnumDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      const canon = `enum:${stripTsCommentsAndNormalize(stmt.getText(sf))}`;
      const refs = new Set<string>();
      collectTsIdentRefsFromNode(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'enum', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      const r = rangeOfNode(stmt);
      const canon = `ns:${stripTsCommentsAndNormalize(stmt.getText(sf))}`;
      const refs = new Set<string>();
      collectTsIdentRefsFromNode(stmt, refs);
      addDeclPart(localAccum, stmt.name.text, 'namespace', r, stmt.getText(sf), canon, refs);
      addLocalDep(stmt.name.text, canon, refs);
    } else if (ts.isVariableStatement(stmt)) {
      const r = rangeOfNode(stmt);
      const sig = stmt.getText(sf);
      for (const decl of stmt.declarationList.declarations) {
        const refs = new Set<string>();
        collectTsVariableSignatureRefs(decl, refs);
        if (ts.isIdentifier(decl.name)) {
          const canon = `var:${canonicalTsVariableDecl(stmt, decl, sf)}`;
          addDeclPart(localAccum, decl.name.text, 'const', r, sig, canon, refs);
          addLocalDep(decl.name.text, canon, refs);
        } else {
          const boundNames: string[] = [];
          collectTsBindingNames(decl.name, boundNames);
          if (boundNames.length === 0 && decl.name.elements.length > 0) {
            signatureIncomplete = true;
          }
          for (const boundName of boundNames) {
            const canon = `destructure:${canonicalTsVariablePatternDecl(stmt, decl, boundName, sf)}`;
            addDeclPart(localAccum, boundName, 'const', r, sig, canon, refs);
            addLocalDep(boundName, canon, refs);
          }
        }
      }
    } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const typePrefix = clause.isTypeOnly ? 'type:' : '';
      if (clause.name) {
        recordLocalImport(clause.name.text, `imp:${typePrefix}default:${spec}`);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          recordLocalImport(clause.namedBindings.name.text, `imp:${typePrefix}*:${spec}`);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            const elPrefix = clause.isTypeOnly || el.isTypeOnly ? 'type:' : '';
            recordLocalImport(local, `imp:${elPrefix}${spec}:${orig}`);
          }
        }
      }
    }
  }

  const localDecls = new Map<string, { meta: Omit<ExportMeta, 'name'>; refs: ReadonlySet<string> }>();
  for (const [k, acc] of localAccum) {
    localDecls.set(k, { meta: finalizeDeclMap(acc, k, false), refs: acc.refs });
  }

  // 2) 在同一次遍历中提取导出符号表、声明级指纹（含局部类型/绑定传递依赖）与顶层 import / re-export 绑定。
  for (const stmt of sf.statements) {
    if (hasKeyword(stmt, ts.SyntaxKind.ExportKeyword)) {
      const isDef = hasKeyword(stmt, ts.SyntaxKind.DefaultKeyword);
      const r = rangeOfNode(stmt);
      const sig = stmt.getText(sf);
      if (isDef) {
        const kind = ts.isFunctionDeclaration(stmt) ? 'function' : ts.isClassDeclaration(stmt) ? 'class' : 'default';
        const canon = ts.isFunctionDeclaration(stmt)
          ? `fn:${canonicalTsFunctionHeader(stmt, sf)}`
          : ts.isClassDeclaration(stmt)
            ? `class:${canonicalTsClassDecl(stmt, sf)}`
            : `default:${stripTsCommentsAndNormalize(sig)}`;
        const refs = new Set<string>();
        if (ts.isFunctionDeclaration(stmt)) collectTsFunctionSignatureRefs(stmt, refs);
        else if (ts.isClassDeclaration(stmt)) collectTsClassSignatureRefs(stmt, refs);
        else collectTsIdentRefsFromNode(stmt, refs);
        addDeclPart(exportAccum, 'default', kind, r, sig, canon, refs);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const refs = new Set<string>();
        collectTsFunctionSignatureRefs(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'function', r, sig, `fn:${canonicalTsFunctionHeader(stmt, sf)}`, refs);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        const refs = new Set<string>();
        collectTsClassSignatureRefs(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'class', r, sig, `class:${canonicalTsClassDecl(stmt, sf)}`, refs);
      } else if (ts.isInterfaceDeclaration(stmt)) {
        const refs = new Set<string>();
        collectTsIdentRefsFromNode(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'interface', r, sig, `iface:${stripTsCommentsAndNormalize(sig)}`, refs);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        const refs = new Set<string>();
        collectTsIdentRefsFromNode(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'type', r, sig, `type:${stripTsCommentsAndNormalize(sig)}`, refs);
      } else if (ts.isEnumDeclaration(stmt)) {
        const refs = new Set<string>();
        collectTsIdentRefsFromNode(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'enum', r, sig, `enum:${stripTsCommentsAndNormalize(sig)}`, refs);
      } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
        const refs = new Set<string>();
        collectTsIdentRefsFromNode(stmt, refs);
        addDeclPart(exportAccum, stmt.name.text, 'namespace', r, sig, `ns:${stripTsCommentsAndNormalize(sig)}`, refs);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const refs = new Set<string>();
          collectTsVariableSignatureRefs(decl, refs);
          if (ts.isIdentifier(decl.name)) {
            addDeclPart(exportAccum, decl.name.text, 'const', r, sig, `var:${canonicalTsVariableDecl(stmt, decl, sf)}`, refs);
          } else {
            const boundNames: string[] = [];
            collectTsBindingNames(decl.name, boundNames);
            if (boundNames.length === 0 && decl.name.elements.length > 0) {
              signatureIncomplete = true;
            }
            for (const boundName of boundNames) {
              addDeclPart(
                exportAccum,
                boundName,
                'const',
                r,
                sig,
                `destructure:${canonicalTsVariablePatternDecl(stmt, decl, boundName, sf)}`,
                refs,
              );
            }
          }
        }
      } else {
        signatureIncomplete = true;
      }
    } else if (ts.isExportAssignment(stmt)) {
      if (stmt.isExportEquals) {
        // CommonJS `export = expr` 无法安全映射单文件导出名集合，标记为不完整并回退整文件 blob 校验。
        signatureIncomplete = true;
      } else {
        const r = rangeOfNode(stmt);
        const canon = `default:${canonicalTsExportDefaultExpr(stmt, sf)}`;
        const refs = new Set<string>();
        const unwrappedExpr = unwrapParens(stmt.expression);
        if (ts.isArrowFunction(unwrappedExpr) || ts.isFunctionExpression(unwrappedExpr)) {
          collectTsFunctionSignatureRefs(unwrappedExpr, refs);
        } else {
          collectTsIdentRefsFromNode(stmt.expression, refs);
        }
        addDeclPart(exportAccum, 'default', 'default', r, stmt.getText(sf), canon, refs);
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const stmtRange = rangeOfNode(stmt);
      const stmtSig = stmt.getText(sf);
      const reexportSpec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined;
      for (const el of stmt.exportClause.elements) {
        const expName = el.name.text;
        const localName = (el.propertyName ?? el.name).text;
        const isTypeOnly = Boolean(stmt.isTypeOnly || el.isTypeOnly);
        const typePrefix = isTypeOnly ? 'type:' : '';
        const hit = !reexportSpec ? localDecls.get(localName) : undefined;
        const depCanon = !reexportSpec ? localDepCanon.get(localName) : undefined;
        const canon = reexportSpec
          ? `reexport:${typePrefix}${reexportSpec}:${localName}->${expName}`
          : hit
            ? `export:${typePrefix}${expName}:${hit.meta.declDigest}`
            : depCanon
              ? `export:${typePrefix}${expName}:${localName}:${hashDeclDigest(depCanon.canons.join('\n'))}`
              : `export:${typePrefix}${stripTsCommentsAndNormalize(el.getText(sf))}`;
        const refs = depCanon ? new Set(depCanon.refs) : hit ? new Set(hit.refs) : new Set<string>();
        addDeclPart(
          exportAccum,
          expName,
          hit?.meta.kind ?? (reexportSpec ? 'reexport' : 'export'),
          hit ? { startLine: hit.meta.startLine, endLine: hit.meta.endLine } : stmtRange,
          hit?.meta.signature ?? stmtSig,
          canon,
          refs,
          reexportSpec,
        );
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const reexportSpec = stmt.moduleSpecifier.text;
      if (!stmt.exportClause) {
        starReexports.push({
          name: `*:${reexportSpec}`,
          kind: 'reexport',
          signature: truncateSig(stmt.getText(sf)),
          declDigest: hashDeclDigest(`star:${stmt.isTypeOnly ? 'type:' : ''}${reexportSpec}`),
          reexportSource: reexportSpec,
        });
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        const nsName = stmt.exportClause.name.text;
        starReexports.push({
          name: nsName,
          kind: 'reexport',
          signature: truncateSig(stmt.getText(sf)),
          declDigest: hashDeclDigest(`ns:${nsName}:${stmt.isTypeOnly ? 'type:' : ''}${reexportSpec}`),
          reexportSource: reexportSpec,
        });
      }
    }

    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      const typeOnly = Boolean(
        clause?.isTypeOnly
        || (clause
          && !clause.name
          && clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every(el => el.isTypeOnly)),
      );
      const stmtLine = lineOfPos(stmt.getStart(sf));
      pushSpec(stmt.moduleSpecifier.text, stmtLine, typeOnly);

      if (clause) {
        const named: Array<{ orig: string; line: number }> = [];
        let namespaceAlias: string | undefined;
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            namespaceAlias = clause.namedBindings.name.text;
            nsAliases.add(namespaceAlias);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              named.push({
                orig: (el.propertyName ?? el.name).text,
                line: lineOfPos(el.getStart(sf)),
              });
            }
          }
        }
        tsImports.push({
          specifier: stmt.moduleSpecifier.text,
          line: stmtLine,
          typeOnly,
          hasDefault: Boolean(clause.name),
          ...(clause.name ? { defaultLine: lineOfPos(clause.name.getStart(sf)) } : {}),
          ...(namespaceAlias ? { namespaceAlias } : {}),
          named,
        });
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const typeOnly = Boolean(
        stmt.isTypeOnly
        || (stmt.exportClause
          && ts.isNamedExports(stmt.exportClause)
          && stmt.exportClause.elements.length > 0
          && stmt.exportClause.elements.every(el => el.isTypeOnly)),
      );
      const stmtLine = lineOfPos(stmt.getStart(sf));
      pushSpec(stmt.moduleSpecifier.text, stmtLine, typeOnly);

      if (!stmt.exportClause) {
        tsImports.push({
          specifier: stmt.moduleSpecifier.text,
          line: stmtLine,
          typeOnly,
          hasDefault: false,
          named: [],
          starExport: true,
        });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        tsImports.push({
          specifier: stmt.moduleSpecifier.text,
          line: stmtLine,
          typeOnly,
          hasDefault: false,
          named: stmt.exportClause.elements.map(el => ({
            orig: (el.propertyName ?? el.name).text,
            line: lineOfPos(el.getStart(sf)),
          })),
        });
      }
    }
  }

  // 3) 若存在嵌套动态 import()、import() 类型或 import = require(...)，以及命名空间属性访问，一次显式栈遍历收集完毕。
  const lowerPath = relPath.toLowerCase();
  const isJs = /\.(?:[cm]?jsx?)$/i.test(lowerPath);
  const tsNsUsages: TsNsUsage[] = [];
  const stack: ts.Node[] = [sf];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (nsAliases.size > 0 && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      if (nsAliases.has(node.expression.text)) {
        tsNsUsages.push({
          alias: node.expression.text,
          member: node.name.text,
          line: lineOfPos(node.name.getStart(sf)),
        });
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref) && stringLike(ref.expression)) {
        pushSpec(ref.expression.text, lineOfPos(node.getStart(sf)), Boolean(node.isTypeOnly));
      }
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && stringLike(arg.literal)) {
        pushSpec(arg.literal.text, lineOfPos(node.getStart(sf)), true);
      }
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && stringLike(arg)) {
        pushSpec(arg.text, lineOfPos(node.getStart(sf)), false);
      } else if (isJs && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1 && stringLike(arg)) {
        pushSpec(arg.text, lineOfPos(node.getStart(sf)), false);
      }
    }
    const children: ts.Node[] = [];
    ts.forEachChild(node, child => {
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]!);
    }
  }

  const finalizedExports: ExportMeta[] = [];
  for (const [expName, acc] of exportAccum) {
    finalizedExports.push({ name: expName, ...finalizeDeclMap(acc, expName, true) });
  }

  return {
    exports: finalizedExports,
    ...(starReexports.length > 0 ? { starReexports } : {}),
    ...(signatureIncomplete ? { signatureIncomplete: true } : {}),
    importSpecifiers,
    tsImports,
    tsNsUsages,
  };
}

/** 从 Python 源码文本提取公开导出符号签名（`python-symbol-signatures.py` 的唯一入口）。 */
function extractPythonSymbolSignatures(
  text: string,
  pythonPath?: string,
): { status: 'ok' | 'error'; incomplete: boolean; exports: Array<{ name: string; kind: string; startLine: number; endLine: number; signature: string; canonical: string }> } | null {
  const script = queryScriptPath('python-symbol-signatures.py');
  const execOpts = {
    input: text,
    encoding: 'utf8' as const,
    timeout: 3000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  };
  let stdout: string;
  try {
    // 解释器选择统一交给 resolvePythonExecutable（PATH 与 /usr/bin/python3 探测已在内部完成）。
    stdout = execFileSync(resolvePythonExecutable(pythonPath), ['-I', '-S', script], { ...execOpts, env: buildMinimalPythonEnv() });
  } catch {
    // 解释器缺失、启动失败或脚本异常时优雅降级：签名提取不是硬依赖。
    return null;
  }
  try {
    const parsed = JSON.parse(stdout) as {
      status?: unknown;
      incomplete?: unknown;
      exports?: unknown;
    };
    if (parsed.status !== 'ok' || !Array.isArray(parsed.exports)) {
      return null;
    }
    const exports = parsed.exports.filter(
      (item): item is { name: string; kind: string; startLine: number; endLine: number; signature: string; canonical: string } =>
        Boolean(item)
        && typeof (item as Record<string, unknown>)['name'] === 'string'
        && typeof (item as Record<string, unknown>)['kind'] === 'string'
        && typeof (item as Record<string, unknown>)['startLine'] === 'number'
        && typeof (item as Record<string, unknown>)['endLine'] === 'number'
        && typeof (item as Record<string, unknown>)['signature'] === 'string'
        && typeof (item as Record<string, unknown>)['canonical'] === 'string',
    );
    return {
      status: 'ok',
      incomplete: Boolean(parsed.incomplete),
      exports,
    };
  } catch {
    return null;
  }
}

function parsePythonFacts(text: string, pythonPath?: string): ParsedFileFacts {
  const lines = text.split(/\r?\n/);
  const fromRe = /^\s*from\s+([^\s]+)\s+import\s+(.+)$/;
  const impRe = /^\s*import\s+([A-Za-z0-9_.,\s]+)/;
  const wordRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  const exports: ExportMeta[] = [];
  let signatureIncomplete = false;
  const astRes = extractPythonSymbolSignatures(text, pythonPath);
  if (!astRes) {
    signatureIncomplete = true;
  } else {
    if (astRes.incomplete) {
      signatureIncomplete = true;
    }
    for (const item of astRes.exports) {
      exports.push({
        name: item.name,
        kind: item.kind,
        startLine: item.startLine,
        endLine: item.endLine,
        signature: truncateSig(item.signature),
        declDigest: hashDeclDigest(`py:${item.canonical}`),
      });
    }
  }

  const pyFromImports: PyFromImport[] = [];
  const pyIdentLines: PyIdentLine[] = [];
  const importSpecifiers: ExtractedImportSpecifier[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fm = fromRe.exec(line);
    if (fm) {
      const modExpr = fm[1]!;
      importSpecifiers.push({ specifier: modExpr, line: i + 1, typeOnly: false });
      const specList = fm[2]!.replace(/[()]/g, '');
      if (specList.trim() === '*') {
        pyFromImports.push({ modExpr, names: '*', line: i + 1 });
      } else {
        const names: string[] = [];
        for (const part of specList.split(',')) {
          const rawName = part.trim().split(/\s+as\s+/)[0]?.trim();
          if (rawName) names.push(rawName);
        }
        pyFromImports.push({ modExpr, names, line: i + 1 });
      }
      continue;
    }

    const im = impRe.exec(line);
    if (im) {
      for (const part of im[1]!.split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod) importSpecifiers.push({ specifier: mod, line: i + 1, typeOnly: false });
      }
    }

    const idents = new Set<string>();
    wordRe.lastIndex = 0;
    let wm: RegExpExecArray | null;
    while ((wm = wordRe.exec(line)) !== null) {
      idents.add(wm[1]!);
    }
    if (idents.size > 0) {
      pyIdentLines.push({ line: i + 1, idents: [...idents] });
    }
  }

  return {
    exports,
    ...(signatureIncomplete ? { signatureIncomplete: true } : {}),
    importSpecifiers,
    pyFromImports,
    pyIdentLines,
  };
}

function bytesToUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

function getOrParseFacts(
  cache: ExternalFileFactCache | undefined,
  language: 'typescript' | 'python',
  relPath: string,
  bytes: Uint8Array,
  text?: string,
  pythonPath?: string,
): ParsedFileFacts {
  const compute = (): ParsedFileFacts => {
    const content = text ?? bytesToUtf8(bytes);
    return language === 'typescript'
      ? parseTypeScriptFacts(relPath, content)
      : parsePythonFacts(content, pythonPath);
  };
  if (!cache || cache.maxBytes === 0 || cache.maxEntries === 0) {
    return compute();
  }
  const ext = posix.extname(relPath).toLowerCase() || '.none';
  const rawSha = createHash('sha256').update(bytes).digest('hex');
  const key = language === 'typescript'
    ? `ts-facts-v6:${ts.version}:${ext}:${rawSha}`
    // 解释器身份进入缓存键：切换虚拟环境后不会被旧解释器产出的 Python 事实误命中。
    : `py-facts-v6:${ext}:${rawSha}:${resolvePythonPath(pythonPath)}`;
  return cache.getOrCompute(key, compute);
}

/**
 * 供增量文件图构建复用的单文件轻量导入清单提取器（与 `listFileExternalSymbols` 共享同一内容哈希缓存）。
 */
export function extractQuickFileImports(
  language: 'typescript' | 'python',
  relPath: string,
  bytes: Uint8Array,
  cache?: ExternalFileFactCache,
  text?: string,
): readonly ExtractedImportSpecifier[] {
  return getOrParseFacts(cache, language, relPath, bytes, text).importSpecifiers;
}

export async function listFileExternalSymbolsForWorkspace(
  host: ExternalSymbolsHost,
  workspaceRoot: string,
  relPath: string,
  opts?: {
    fileGraph?: ProjectFileGraphV1;
    importersByTarget?: ReadonlyMap<string, readonly string[]>;
    signal?: AbortSignal;
  },
): Promise<FileExternalSymbolsResult> {
  const normalizedRelPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const ext = posix.extname(normalizedRelPath).toLowerCase();
  const language: CodeLanguage | 'unknown' = TS_EXTS.has(ext)
    ? 'typescript'
    : PYTHON_EXTS.has(ext)
      ? 'python'
      : CPP_EXTS.has(ext)
        ? 'cpp'
        : 'unknown';

  const entry = await host.ensureWorkspace(workspaceRoot);
  const effSignal = opts?.signal ?? new AbortController().signal;
  if (!normalizedRelPath || !entry.boundary.isAllowedPath(normalizedRelPath)) {
    return {
      status: 'not_found',
      path: normalizedRelPath,
      language,
      totalExports: 0,
      importerCount: 0,
      unreferencedExportCount: 0,
      symbols: [],
    };
  }

  const readTarget = await readContinuationCurrentFile(entry.root, normalizedRelPath, host.deniedPrefixes, {
    allowsRead: p => entry.boundary.isAllowedPath(p),
    signal: effSignal,
  });
  if (readTarget.status !== 'ready') {
    return {
      status: 'not_found',
      path: normalizedRelPath,
      language,
      totalExports: 0,
      importerCount: 0,
      unreferencedExportCount: 0,
      symbols: [],
    };
  }

  if (language === 'unknown') {
    return {
      status: 'unsupported',
      path: normalizedRelPath,
      language,
      totalExports: 0,
      importerCount: 0,
      unreferencedExportCount: 0,
      symbols: [],
    };
  }

  const factCache = host.externalFactCache instanceof ExternalFileFactCache ? host.externalFactCache : undefined;

  let graph = opts?.fileGraph ?? null;
  if (!graph && !opts?.importersByTarget) {
    const captured = await host.captureFileGraph(workspaceRoot, {}, effSignal);
    if (captured.status === 'ready') graph = captured.value;
  }

  const importers = opts?.importersByTarget
    ? [...(opts.importersByTarget.get(normalizedRelPath) ?? [])].filter(from => from !== normalizedRelPath).slice(0, 60)
    : graph
      ? [...new Set(graph.edges.filter(e => e.to === normalizedRelPath && e.from !== normalizedRelPath).map(e => e.from))]
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, 60)
      : [];

  const exportMap = new Map<string, ExportMeta>();
  if (language === 'typescript' || language === 'python') {
    const facts = getOrParseFacts(factCache, language, normalizedRelPath, readTarget.bytes, undefined, host.pythonPath);
    for (const exp of facts.exports) {
      exportMap.set(exp.name, exp);
    }
  } else {
    // C / C++ 复用 M1 querySymbols 获取顶层符号与起止行（已走 WorkingSetCodeIndex/SQLite 缓存）。
    const targetLines = bytesToUtf8(readTarget.bytes).split(/\r?\n/);
    const qRes = await host.querySymbols(
      workspaceRoot,
      { path: normalizedRelPath, operation: 'symbols', language: 'cpp', limit: 200 },
      effSignal,
    );
    if (qRes.status === 'ready') {
      for (const item of qRes.items) {
        if (!item.name || item.name.startsWith('~') || exportMap.has(item.name)) continue;
        const lineIdx = Math.max(0, (item.startLine ?? 1) - 1);
        const rawLine = targetLines[lineIdx] ?? item.name;
        exportMap.set(item.name, {
          name: item.name,
          kind: item.kind || 'symbol',
          startLine: item.startLine ?? 1,
          endLine: item.endLine ?? item.startLine ?? 1,
          signature: truncateSig(rawLine),
          declDigest: hashDeclDigest(`cpp:${item.kind || 'symbol'}:${item.name}:${truncateSig(rawLine)}`),
        });
      }
    }
  }

  const totalExports = exportMap.size;
  if (totalExports === 0 || importers.length === 0) {
    return {
      status: 'ready',
      path: normalizedRelPath,
      language,
      totalExports,
      importerCount: importers.length,
      unreferencedExportCount: totalExports,
      symbols: [],
    };
  }

  const refsBySymbol = new Map<string, ExternalSymbolReferenceSite[]>();
  const addSite = (symName: string, sitePath: string, line: number): void => {
    if (!exportMap.has(symName)) return;
    const list = refsBySymbol.get(symName) ?? [];
    if (!list.some(s => s.path === sitePath && s.line === line)) {
      list.push({ path: sitePath, line });
      refsBySymbol.set(symName, list);
    }
  };

  const stripTsExt = (p: string): string => p.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, '');
  const targetStem = stripTsExt(normalizedRelPath);
  const targetBarrel = targetStem.endsWith('/index') ? targetStem.slice(0, -'/index'.length) : null;
  const isPackageEntry = targetStem.endsWith('/src/index') || targetStem.endsWith('/index');

  const matchesTsSpecifier = (importerPath: string, spec: string): boolean => {
    const cleaned = spec.split('?')[0] ?? spec;
    if (cleaned.startsWith('.')) {
      const joined = stripTsExt(posix.normalize(posix.join(posix.dirname(importerPath), cleaned)));
      return joined === targetStem || (targetBarrel !== null && joined === targetBarrel);
    }
    if (!isPackageEntry) return false;
    const pkgSeg = targetStem.replace(/\/(?:src\/)?index$/, '').split('/').pop();
    return Boolean(pkgSeg && (cleaned === pkgSeg || cleaned.endsWith(`/${pkgSeg}`)));
  };

  // 扫描直接依赖该文件的外部文件；TS/Python 直接命中内容哈希缓存中的 import 绑定，跳过 AST 重建。
  for (const impPath of importers) {
    const impRead = await readContinuationCurrentFile(entry.root, impPath, host.deniedPrefixes, {
      allowsRead: p => entry.boundary.isAllowedPath(p),
      signal: effSignal,
    });
    if (impRead.status !== 'ready') continue;

    if (language === 'typescript') {
      const impFacts = getOrParseFacts(factCache, 'typescript', impPath, impRead.bytes);
      const nsAliases = new Set<string>();
      for (const imp of impFacts.tsImports ?? []) {
        if (!matchesTsSpecifier(impPath, imp.specifier)) continue;
        if (imp.hasDefault && imp.defaultLine !== undefined) {
          addSite('default', impPath, imp.defaultLine);
        }
        if (imp.namespaceAlias) {
          nsAliases.add(imp.namespaceAlias);
        }
        if (imp.starExport) {
          // `export * from '...'` 不会重导出原模块的 `default` 导出。
          for (const expName of exportMap.keys()) {
            if (expName === 'default') continue;
            addSite(expName, impPath, imp.line);
          }
        }
        for (const named of imp.named) {
          addSite(named.orig, impPath, named.line);
        }
      }
      if (nsAliases.size > 0) {
        for (const usage of impFacts.tsNsUsages ?? []) {
          if (nsAliases.has(usage.alias)) {
            addSite(usage.member, impPath, usage.line);
          }
        }
      }
    } else if (language === 'python') {
      const impFacts = getOrParseFacts(factCache, 'python', impPath, impRead.bytes, undefined, host.pythonPath);
      const targetPyMod = normalizedRelPath.replace(/\.pyi?$/i, '').split('/').pop() ?? '';
      const matchedFromLines = new Set<number>();
      for (const fi of impFacts.pyFromImports ?? []) {
        matchedFromLines.add(fi.line);
        if (targetPyMod && !fi.modExpr.endsWith(targetPyMod)) continue;
        if (fi.names === '*') {
          for (const symName of exportMap.keys()) addSite(symName, impPath, fi.line);
        } else {
          for (const rawName of fi.names) {
            if (exportMap.has(rawName)) addSite(rawName, impPath, fi.line);
          }
        }
      }
      for (const lineEntry of impFacts.pyIdentLines ?? []) {
        if (matchedFromLines.has(lineEntry.line)) continue;
        for (const ident of lineEntry.idents) {
          if (exportMap.has(ident)) {
            addSite(ident, impPath, lineEntry.line);
          }
        }
      }
    } else {
      const impLines = bytesToUtf8(impRead.bytes).split(/\r?\n/);
      for (const symName of exportMap.keys()) {
        const re = new RegExp(`\\b${symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        for (let i = 0; i < impLines.length; i += 1) {
          const l = impLines[i]!;
          if (/^\s*#\s*include\b/.test(l)) continue;
          if (re.test(l)) {
            addSite(symName, impPath, i + 1);
            break;
          }
        }
      }
    }
  }

  const referencedSymbols: ExternalSymbolSummary[] = [];
  for (const [name, meta] of exportMap.entries()) {
    const sites = refsBySymbol.get(name);
    if (!sites || sites.length === 0) continue;
    const sortedSites = [...sites].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
    referencedSymbols.push({
      ...meta,
      refCount: sortedSites.length,
      referencedBy: sortedSites.slice(0, 12),
    });
  }

  referencedSymbols.sort((a, b) => b.refCount - a.refCount || a.startLine - b.startLine || (a.name < b.name ? -1 : 1));

  return {
    status: 'ready',
    path: normalizedRelPath,
    language,
    totalExports,
    importerCount: importers.length,
    unreferencedExportCount: Math.max(0, totalExports - referencedSymbols.length),
    symbols: referencedSymbols,
  };
}

/**
 * 为符号签名映射计算稳定的整文件导出面聚合指纹（按名称 ASCII 排序后计算 `surf1:<16hex>`）。
 * 主要用于 barrel / 多导出入口文件与特殊保留键（如 `"*"`、空字符串 `""`）压缩存储，保持语义笔记 frontmatter 体积紧凑。
 */
export function computeSymbolSurfaceDigest(byName: Readonly<Record<string, string>>): string {
  const keys = Object.keys(byName).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = keys.map(k => `${JSON.stringify(k)}=${byName[k]}\n`).join('');
  return `surf1:${createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

function isSurfaceDigestMap(map: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(map);
  return keys.length === 1 && keys[0] === '*' && typeof map['*'] === 'string' && /^surf1:[0-9a-f]{16}$/.test(map['*']);
}

/**
 * 比较两份符号声明指纹映射，返回严格增删改集合（用于区分实现内部改动与契约/签名漂移）。
 * 仅当任一侧为严格单键 `{"*": "surf1:..."}` 导出面聚合映射时，才进入导出面级别比较，避免与合法 `"*"` 符号名冲突。
 */
export function diffSymbolSignatureMaps(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): SymbolSignatureDiff {
  if (isSurfaceDigestMap(before) || isSurfaceDigestMap(after)) {
    const beforeDigest = isSurfaceDigestMap(before) ? before['*']! : computeSymbolSurfaceDigest(before);
    const afterDigest = isSurfaceDigestMap(after) ? after['*']! : computeSymbolSurfaceDigest(after);
    if (beforeDigest === afterDigest) {
      return { changed: false, added: [], removed: [], modified: [] };
    }
    return { changed: true, added: [], removed: [], modified: ['*'] };
  }
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const name of Object.keys(after)) {
    if (!Object.hasOwn(before, name)) {
      added.push(name);
    } else if (before[name] !== after[name]) {
      modified.push(name);
    }
  }
  for (const name of Object.keys(before)) {
    if (!Object.hasOwn(after, name)) {
      removed.push(name);
    }
  }
  added.sort();
  removed.sort();
  modified.sort();
  return {
    changed: added.length > 0 || removed.length > 0 || modified.length > 0,
    added,
    removed,
    modified,
  };
}

function detectSymbolSignatureLanguage(relPath: string): CodeLanguage | 'unknown' {
  const ext = posix.extname(relPath).toLowerCase();
  return TS_EXTS.has(ext)
    ? 'typescript'
    : PYTHON_EXTS.has(ext)
      ? 'python'
      : CPP_EXTS.has(ext)
        ? 'cpp'
        : 'unknown';
}

function buildSymbolSignatureResult(
  language: 'typescript' | 'python',
  normalizedRelPath: string,
  facts: ParsedFileFacts,
): FileSymbolSignatureMapResult {
  if (facts.signatureIncomplete) {
    return {
      status: 'unsupported',
      path: normalizedRelPath,
      language,
      exportSurfaceDigest: null,
      symbols: [],
      byName: {},
      reason: 'incomplete export declaration extraction; falling back to file blob digest',
    };
  }
  const entriesByName = new Map<string, SymbolSignatureEntry>();
  for (const exp of facts.exports) {
    entriesByName.set(exp.name, {
      name: exp.name,
      kind: exp.kind,
      signature: exp.signature,
      declDigest: exp.declDigest,
      ...(exp.reexportSource !== undefined ? { reexportSource: exp.reexportSource } : {}),
    });
  }
  for (const star of facts.starReexports ?? []) {
    if (!entriesByName.has(star.name)) {
      entriesByName.set(star.name, star);
    }
  }

  const symbols = [...entriesByName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const byName: Record<string, string> = {};
  for (const sym of symbols) {
    Object.defineProperty(byName, sym.name, {
      value: sym.declDigest,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  // 统一复用 `computeSymbolSurfaceDigest(byName)`，确保外部结果与笔记持久化压缩共用唯一 `surf1:` 算法。
  const exportSurfaceDigest = symbols.length > 0 ? computeSymbolSurfaceDigest(byName) : null;

  return {
    status: 'ready',
    path: normalizedRelPath,
    language,
    exportSurfaceDigest,
    symbols,
    byName,
  };
}

/**
 * 纯内存从文件原始字节计算公开导出声明指纹映射（供 git HEAD 基线对照与零盘外解析复用）。
 */
export function computeSymbolSignatureMapFromBytes(
  relPath: string,
  bytes: Uint8Array,
  options?: { pythonPath?: string },
): FileSymbolSignatureMapResult {
  const normalizedRelPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const language = detectSymbolSignatureLanguage(normalizedRelPath);
  if (language !== 'typescript' && language !== 'python') {
    return {
      status: 'unsupported',
      path: normalizedRelPath,
      language,
      exportSurfaceDigest: null,
      symbols: [],
      byName: {},
      reason: `declaration signature digest not supported for language=${language}`,
    };
  }
  const facts = getOrParseFacts(undefined, language, normalizedRelPath, bytes, undefined, options?.pythonPath);
  return buildSymbolSignatureResult(language, normalizedRelPath, facts);
}

/**
 * 计算工作区单个源码文件的公开导出声明指纹映射（支持 TS/JS 与 Python，共享内容哈希事实缓存）。
 * 注释/函数体/私有成员改动不会改变导出声明指纹；参数、返回类型、导出增删及星号重导出变更会立即检出。
 */
export async function computeSymbolSignatureMapForWorkspace(
  host: Pick<ExternalSymbolsHost, 'deniedPrefixes' | 'ensureWorkspace' | 'externalFactCache' | 'pythonPath'>,
  workspaceRoot: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<FileSymbolSignatureMapResult> {
  const normalizedRelPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const language = detectSymbolSignatureLanguage(normalizedRelPath);

  const entry = await host.ensureWorkspace(workspaceRoot);
  const effSignal = signal ?? new AbortController().signal;
  if (!normalizedRelPath || !entry.boundary.isAllowedPath(normalizedRelPath)) {
    return {
      status: 'rejected',
      path: normalizedRelPath,
      language,
      exportSurfaceDigest: null,
      symbols: [],
      byName: {},
      reason: `path outside allowed workspace boundary: ${relPath}`,
    };
  }

  if (language !== 'typescript' && language !== 'python') {
    return {
      status: 'unsupported',
      path: normalizedRelPath,
      language,
      exportSurfaceDigest: null,
      symbols: [],
      byName: {},
      reason: `declaration signature digest not supported for language=${language}`,
    };
  }

  const readTarget = await readContinuationCurrentFile(entry.root, normalizedRelPath, host.deniedPrefixes, {
    allowsRead: p => entry.boundary.isAllowedPath(p),
    signal: effSignal,
  });
  if (readTarget.status !== 'ready') {
    return {
      status: 'missing',
      path: normalizedRelPath,
      language,
      exportSurfaceDigest: null,
      symbols: [],
      byName: {},
      reason: readTarget.reason,
    };
  }

  const factCache = host.externalFactCache instanceof ExternalFileFactCache ? host.externalFactCache : undefined;
  const facts = getOrParseFacts(factCache, language, normalizedRelPath, readTarget.bytes, undefined, host.pythonPath);
  return buildSymbolSignatureResult(language, normalizedRelPath, facts);
}
