/**
 * 单文件导出符号、导入绑定与被外部引用站点聚合查询：
 * 内建基于内容 SHA-256 的只读 LRU 事实缓存（`ExternalFileFactCache`），
 * 使主仓与并发 Worktree 对内容未变文件直接复用解析结果，避免重复运行 TS AST 与 Python 扫描。
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import * as ts from 'typescript';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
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
} from './service-types.js';

type ExportMeta = {
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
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

function truncateSig(raw: string): string {
  const single = raw.split(/\r?\n/)[0]?.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim() ?? '';
  return single.length > 100 ? `${single.slice(0, 99)}…` : single;
}

function estimateParsedFactsBytes(cacheKey: string, facts: ParsedFileFacts): number {
  let bytes = ENTRY_OVERHEAD_BYTES + cacheKey.length * 2;
  for (const exp of facts.exports) {
    bytes += 48 + exp.name.length * 2 + exp.signature.length * 2;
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

function parseTypeScriptFacts(relPath: string, text: string): ParsedFileFacts {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const rangeOfNode = (node: ts.Node): { startLine: number; endLine: number } => ({
    startLine: lineOfPos(node.getStart(sf)),
    endLine: Math.max(lineOfPos(node.getStart(sf)), lineOfPos(node.getEnd())),
  });
  const hasKeyword = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(m => m.kind === kind) ?? false);

  // 1) 记录顶层声明，解析 `export { local as exported }` 的精确范围与签名。
  const localDecls = new Map<string, Omit<ExportMeta, 'name'>>();
  const exportMap = new Map<string, ExportMeta>();
  const tsImports: TsImportBinding[] = [];
  const importSpecifiers: ExtractedImportSpecifier[] = [];
  const nsAliases = new Set<string>();
  const seenSpecLines = new Set<string>();

  const pushSpec = (specifier: string, line: number, typeOnly: boolean): void => {
    const key = `${line}\0${specifier}\0${typeOnly ? 1 : 0}`;
    if (seenSpecLines.has(key)) return;
    seenSpecLines.add(key);
    importSpecifiers.push({ specifier, line, typeOnly });
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const r = rangeOfNode(stmt);
      localDecls.set(stmt.name.text, { kind: 'function', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const r = rangeOfNode(stmt);
      localDecls.set(stmt.name.text, { kind: 'class', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      localDecls.set(stmt.name.text, { kind: 'interface', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      localDecls.set(stmt.name.text, { kind: 'type', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isEnumDeclaration(stmt)) {
      const r = rangeOfNode(stmt);
      localDecls.set(stmt.name.text, { kind: 'enum', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isVariableStatement(stmt)) {
      const r = rangeOfNode(stmt);
      const sig = truncateSig(stmt.getText(sf));
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          localDecls.set(decl.name.text, { kind: 'const', ...r, signature: sig });
        }
      }
    }
  }

  // 2) 在同一次遍历中提取导出符号表与顶层 import / re-export 绑定。
  for (const stmt of sf.statements) {
    if (hasKeyword(stmt, ts.SyntaxKind.ExportKeyword)) {
      const isDef = hasKeyword(stmt, ts.SyntaxKind.DefaultKeyword);
      const r = rangeOfNode(stmt);
      const sig = truncateSig(stmt.getText(sf));
      if (isDef) {
        const kind = ts.isFunctionDeclaration(stmt) ? 'function' : ts.isClassDeclaration(stmt) ? 'class' : 'default';
        exportMap.set('default', { name: 'default', kind, ...r, signature: sig });
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'function', ...r, signature: sig });
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'class', ...r, signature: sig });
      } else if (ts.isInterfaceDeclaration(stmt)) {
        exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'interface', ...r, signature: sig });
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'type', ...r, signature: sig });
      } else if (ts.isEnumDeclaration(stmt)) {
        exportMap.set(stmt.name.text, { name: stmt.name.text, kind: 'enum', ...r, signature: sig });
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            exportMap.set(decl.name.text, { name: decl.name.text, kind: 'const', ...r, signature: sig });
          }
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const r = rangeOfNode(stmt);
      exportMap.set('default', { name: 'default', kind: 'default', ...r, signature: truncateSig(stmt.getText(sf)) });
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const stmtRange = rangeOfNode(stmt);
      const stmtSig = truncateSig(stmt.getText(sf));
      for (const el of stmt.exportClause.elements) {
        const expName = el.name.text;
        const localName = (el.propertyName ?? el.name).text;
        const hit = !stmt.moduleSpecifier ? localDecls.get(localName) : undefined;
        exportMap.set(expName, {
          name: expName,
          kind: hit?.kind ?? (stmt.moduleSpecifier ? 'reexport' : 'export'),
          startLine: hit?.startLine ?? stmtRange.startLine,
          endLine: hit?.endLine ?? stmtRange.endLine,
          signature: hit?.signature ?? stmtSig,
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

  return {
    exports: [...exportMap.values()],
    importSpecifiers,
    tsImports,
    tsNsUsages,
  };
}

function parsePythonFacts(text: string): ParsedFileFacts {
  const lines = text.split(/\r?\n/);
  const pyDeclRe = /^(async\s+def|def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/;
  const fromRe = /^\s*from\s+([^\s]+)\s+import\s+(.+)$/;
  const impRe = /^\s*import\s+([A-Za-z0-9_.,\s]+)/;
  const wordRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  const exports: ExportMeta[] = [];
  const seenExports = new Set<string>();
  const pyFromImports: PyFromImport[] = [];
  const pyIdentLines: PyIdentLine[] = [];
  const importSpecifiers: ExtractedImportSpecifier[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = pyDeclRe.exec(line);
    if (m) {
      const rawKind = m[1]!;
      const symName = m[2]!;
      if (!symName.startsWith('_') && !seenExports.has(symName)) {
        seenExports.add(symName);
        let endIdx = i;
        for (let j = i + 1; j < lines.length; j += 1) {
          const nxt = lines[j]!;
          if (nxt.trim() === '') continue;
          if (/^\s/.test(nxt)) endIdx = j;
          else break;
        }
        exports.push({
          name: symName,
          kind: rawKind.startsWith('class') ? 'class' : 'function',
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: truncateSig(line),
        });
      }
    }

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

  return { exports, importSpecifiers, pyFromImports, pyIdentLines };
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
): ParsedFileFacts {
  const compute = (): ParsedFileFacts => {
    const content = text ?? bytesToUtf8(bytes);
    return language === 'typescript'
      ? parseTypeScriptFacts(relPath, content)
      : parsePythonFacts(content);
  };
  if (!cache || cache.maxBytes === 0 || cache.maxEntries === 0) {
    return compute();
  }
  const ext = posix.extname(relPath).toLowerCase() || '.none';
  const rawSha = createHash('sha256').update(bytes).digest('hex');
  const key = language === 'typescript'
    ? `ts-facts-v1:${ts.version}:${ext}:${rawSha}`
    : `py-facts-v1:${ext}:${rawSha}`;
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
    const facts = getOrParseFacts(factCache, language, normalizedRelPath, readTarget.bytes);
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
      const impFacts = getOrParseFacts(factCache, 'python', impPath, impRead.bytes);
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
