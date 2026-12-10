/**
 * 持久化内容寻址代码符号索引（可随时删除重建，`.workbench/local/index.sqlite` 或 `:memory:`）。
 *
 * 解决多文件 `code_symbols` 每次冷建 `ts.LanguageService` 耗时 ~1.8s 且超容 `rejected`（0 命中）的痛点：
 * - 单遍 `ts.createSourceFile` / 轻量 Python 声明扫描，不启动 `ts.LanguageService` 或 `getSemanticDiagnostics`；
 * - 按 `(blob_sha, parser_ver)` 内容寻址去重，并配 `(mtime_ms, byte_size)` 增量跳过未改动文件；
 * - 对符号名建立倒排与前缀索引，实现亚毫秒级全仓 100% 召回。
 */
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as ts from 'typescript';
import type { CompactSymbolHit } from './workspace/code-index-store.js';

const SYMBOL_INDEX_REL_PATH = '.workbench/local/index.sqlite';
const CODE_SYM_SCHEMA_VERSION = 3;
const TS_PARSER_VER = 'ts-sf-v1';
const PY_PARSER_VER = 'py-scan-v2';
const CPP_PARSER_VER = 'cpp-scan-v3';
const MAX_CPP_DECLARATION_LINES = 64;
const MAX_CPP_DECLARATION_CHARS = 16_384;
const MAX_SIGNATURE_BYTES = 512;
export const MAX_SYMBOL_FILE_BYTES = 2 * 1024 * 1024;

export type PersistentSymbolLanguage = 'typescript' | 'python' | 'cpp';

interface ExtractedSymbol {
  name: string;
  kind: string;
  signature?: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  exported: boolean;
}

const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS code_sym_kv (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS code_sym_blobs (
    blob_sha TEXT NOT NULL,
    parser_ver TEXT NOT NULL,
    symbol_count INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (blob_sha, parser_ver)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS code_sym_refs (
    scope_key TEXT NOT NULL,
    path TEXT NOT NULL,
    language TEXT NOT NULL,
    mtime_ms INTEGER NOT NULL,
    byte_size INTEGER NOT NULL,
    blob_sha TEXT NOT NULL,
    parser_ver TEXT NOT NULL,
    PRIMARY KEY (scope_key, path)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS code_sym_entries (
    blob_sha TEXT NOT NULL,
    parser_ver TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_lower TEXT NOT NULL,
    kind TEXT NOT NULL,
    line INTEGER NOT NULL,
    column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    exported INTEGER NOT NULL DEFAULT 0,
    signature TEXT,
    PRIMARY KEY (blob_sha, parser_ver, ordinal)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS code_sym_entries_name
    ON code_sym_entries (name_lower, blob_sha, parser_ver)`,
];

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
}

function scriptKindForPath(relPath: string): ts.ScriptKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function compactSignature(raw: string): string {
  const signature = raw.trim();
  let bytes = 0;
  let end = 0;
  for (const ch of signature) {
    bytes += Buffer.byteLength(ch, 'utf8');
    if (bytes > MAX_SIGNATURE_BYTES) break;
    end += ch.length;
  }
  return signature.slice(0, end).trimEnd();
}

function isCppHeader(relPath: string): boolean {
  return /\.(?:h|hh|hpp|hxx|inl|cuh)$/i.test(relPath);
}

function parserVerForPath(language: PersistentSymbolLanguage, relPath: string): string {
  if (language === 'python') return PY_PARSER_VER;
  if (language === 'cpp') {
    return `${CPP_PARSER_VER}:${isCppHeader(relPath) ? 'hdr' : 'src'}`;
  }
  const kind = scriptKindForPath(relPath);
  const tag =
    kind === ts.ScriptKind.TSX
      ? 'tsx'
      : kind === ts.ScriptKind.JSX
        ? 'jsx'
        : kind === ts.ScriptKind.JS
          ? 'js'
          : 'ts';
  return `${TS_PARSER_VER}:${tag}`;
}

/** 单遍 `ts.createSourceFile` 提取文件内所有命名声明（零 TypeChecker / LanguageService 开销）。 */
export function extractTypeScriptSymbolsFast(relPath: string, text: string): ExtractedSymbol[] {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.ESNext, false, scriptKindForPath(relPath));
  const out: ExtractedSymbol[] = [];

  const pushNode = (nameNode: ts.Node | undefined, declNode: ts.Node, kind: string, exported: boolean) => {
    if (!nameNode) return;
    let name = '';
    if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
      name = nameNode.text;
    } else {
      name = nameNode.getText(sf);
    }
    if (!name || name.length > 256) return;
    const start = sf.getLineAndCharacterOfPosition(nameNode.getStart(sf));
    const end = sf.getLineAndCharacterOfPosition(declNode.getEnd());
    out.push({
      name,
      kind,
      line: start.line + 1,
      column: start.character + 1,
      endLine: end.line + 1,
      endColumn: end.character + 1,
      exported,
    });
  };

  const visit = (node: ts.Node, depth: number) => {
    const exp = hasExportModifier(node);
    if (ts.isFunctionDeclaration(node) && node.name) {
      pushNode(node.name, node, 'function', exp);
    } else if (ts.isClassDeclaration(node) && node.name) {
      pushNode(node.name, node, 'class', exp);
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          pushNode(member.name, member, 'method', exp);
        } else if (ts.isGetAccessorDeclaration(member) && member.name) {
          pushNode(member.name, member, 'getter', exp);
        } else if (ts.isSetAccessorDeclaration(member) && member.name) {
          pushNode(member.name, member, 'setter', exp);
        } else if (ts.isPropertyDeclaration(member) && member.name) {
          pushNode(member.name, member, 'property', exp);
        }
      }
      return;
    } else if (ts.isInterfaceDeclaration(node)) {
      pushNode(node.name, node, 'interface', exp);
      return;
    } else if (ts.isTypeAliasDeclaration(node)) {
      pushNode(node.name, node, 'type', exp);
      return;
    } else if (ts.isEnumDeclaration(node)) {
      pushNode(node.name, node, 'enum', exp);
      return;
    } else if (ts.isModuleDeclaration(node) && node.name) {
      pushNode(node.name, node, 'module', exp);
    } else if (ts.isVariableStatement(node) && depth <= 1) {
      const varExp = hasExportModifier(node);
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const init = decl.initializer;
          const kind =
            init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
              ? 'function'
              : isConst
                ? 'const'
                : 'variable';
          pushNode(decl.name, decl, kind, varExp);
        }
      }
      return;
    }
    if (depth < 2) {
      ts.forEachChild(node, child => visit(child, depth + 1));
    }
  };

  ts.forEachChild(sf, child => visit(child, 0));
  return out;
}

const PY_DEF_RE = /^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

function measurePythonIndent(indent: string): number {
  let width = 0;
  for (let i = 0; i < indent.length; i += 1) {
    width += indent[i] === '\t' ? 4 : 1;
  }
  return width;
}

/**
 * 零子进程轻量扫描 Python `class` / `def` / `async def` 声明：
 * - 正确跳过三引号多行字符串与 `#` 注释，避免把 docstring 里的示例代码误报为符号；
 * - 维护缩进作用域栈以区分 `class` 方法与函数内嵌套函数；
 * - 使用关键字后的精确字符偏移作为列号（修复 `def f():` 定位偏差）。
 */
export function extractPythonSymbolsFast(text: string): ExtractedSymbol[] {
  const lines = text.split('\n');
  const out: ExtractedSymbol[] = [];
  const scopeStack: Array<{ indent: number; kind: 'class' | 'function' }> = [];
  let inTriple: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]!;
    const trimmed = lineText.trim();

    if (!inTriple && trimmed.length > 0 && !trimmed.startsWith('#')) {
      const m = PY_DEF_RE.exec(lineText);
      if (m) {
        const indentStr = m[1] ?? '';
        const indentWidth = measurePythonIndent(indentStr);
        const kw = m[2]!;
        const name = m[3]!;
        const col = m[0].length - name.length + 1;

        while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.indent >= indentWidth) {
          scopeStack.pop();
        }
        const parentKind = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1]!.kind : null;
        const kind = kw === 'class' ? 'class' : parentKind === 'class' ? 'method' : 'function';
        out.push({
          name,
          kind,
          line: i + 1,
          column: col,
          endLine: i + 1,
          endColumn: col + name.length,
          exported: indentWidth === 0 && !name.startsWith('_'),
        });
        scopeStack.push({ indent: indentWidth, kind: kw === 'class' ? 'class' : 'function' });
      }
    }

    // 跟踪本行字符串/三引号状态变化（忽略注释中的引号）。
    let j = 0;
    let inSingle: "'" | '"' | null = null;
    while (j < lineText.length) {
      const ch = lineText[j]!;
      if (inTriple) {
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (lineText.startsWith(inTriple, j)) {
          inTriple = null;
          j += 3;
          continue;
        }
        j += 1;
        continue;
      }
      if (inSingle) {
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === inSingle) {
          inSingle = null;
        }
        j += 1;
        continue;
      }
      if (ch === '#') break;
      if (lineText.startsWith('"""', j)) {
        inTriple = '"""';
        j += 3;
        continue;
      }
      if (lineText.startsWith("'''", j)) {
        inTriple = "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inSingle = ch;
      }
      j += 1;
    }
  }
  return out;
}

const CPP_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'alignof',
  'decltype', 'typeof', 'static_assert', 'do', 'delete', 'new', 'throw', 'case',
  'default', 'goto', 'try', 'co_await', 'co_return', 'co_yield', 'noexcept', 'requires',
]);

const CPP_TYPE_DECL_RE = /\b(namespace|class|struct|enum(?:\s+class)?)\s+(?:alignas\([^)]*\)\s+|__attribute__\s*\(\([^)]*\)\)\s+|[A-Z0-9_]+_EXPORT\s+)?([A-Za-z_][A-Za-z0-9_]*)\b(?:\s*(?::|final\b|\{))/;
const CPP_DEFINE_RE = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
const CUDA_FUNCTION_QUALIFIER = /\b__(?:global|device|host|forceinline|noinline|launch_bounds)__\b/;

// Input has already had comments and literals masked. Preserve offsets into the original signature.
function maskCudaFunctionQualifiers(declaration: string): string {
  const qualifiers = new RegExp(CUDA_FUNCTION_QUALIFIER.source, `${CUDA_FUNCTION_QUALIFIER.flags}g`);
  let masked = '';
  let previousEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = qualifiers.exec(declaration)) !== null) {
    let end = qualifiers.lastIndex;
    if (match[0] === '__launch_bounds__') {
      while (end < declaration.length && /\s/.test(declaration[end]!)) end += 1;
      if (declaration[end] === '(') {
        let depth = 1;
        end += 1;
        while (end < declaration.length && depth > 0) {
          const ch = declaration[end++]!;
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
        }
      }
    }
    masked += declaration.slice(previousEnd, match.index) + declaration.slice(match.index, end).replace(/[^\n]/g, ' ');
    previousEnd = end;
    qualifiers.lastIndex = end;
  }
  return masked + declaration.slice(previousEnd);
}

const CPP_FUNC_RE = /^\s*(?:(?:inline|static|extern|virtual|explicit|constexpr|consteval|constinit|friend|template\s*<[^>]*>|PORT_FORCE_INLINE)\s+)*(?:(?:const|volatile|unsigned|signed|long|short|struct|enum|typename|class)\s+)*[A-Za-z_~][A-Za-z0-9_:<>~*&,\s]*?\b((?:[A-Za-z_][A-Za-z0-9_]*::)*~?[A-Za-z_][A-Za-z0-9_]*)\s*\([^;{}]*\)\s*(?:const\b|noexcept(?:\([^)]*\))?|override\b|final\b|->\s*[^;{]+|\s)*(?:\{|;)/d;

/** 将 C/C++ 注释与字符串字面量替换为空格，同时严格保留换行与列偏移。 */
function stripCppCommentsAndStringsPreserveLayout(text: string): string {
  const chars = new Array<string>(text.length);
  let i = 0;
  let state: 'code' | 'line_comment' | 'block_comment' | 'string' | 'char' = 'code';
  while (i < text.length) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        state = 'line_comment';
        continue;
      }
      if (ch === '/' && next === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        state = 'block_comment';
        continue;
      }
      if (ch === '"') {
        chars[i] = ' ';
        i += 1;
        state = 'string';
        continue;
      }
      if (ch === "'") {
        chars[i] = ' ';
        i += 1;
        state = 'char';
        continue;
      }
      chars[i] = ch;
      i += 1;
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        chars[i] = '\n';
        state = 'code';
      } else {
        chars[i] = ' ';
      }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        state = 'code';
        continue;
      }
      chars[i] = ch === '\n' ? '\n' : ' ';
      i += 1;
    } else {
      const quote = state === 'string' ? '"' : "'";
      if (ch === '\\' && i + 1 < text.length) {
        chars[i] = ' ';
        chars[i + 1] = next === '\n' ? '\n' : ' ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        chars[i] = ' ';
        state = 'code';
      } else {
        chars[i] = ch === '\n' ? '\n' : ' ';
      }
      i += 1;
    }
  }
  return chars.join('');
}

/**
 * 零子进程轻量扫描 C/C++ 声明（`namespace` / `class` / `struct` / `enum` / `#define` / 函数与方法）。
 * 适用于无 `compile_commands.json` 或需跨全仓快速定位符号的 C/C++ 仓库（毫秒级、零 libclang 进程）。
 */
export function extractCppSymbolsFast(relPath: string, text: string): ExtractedSymbol[] {
  const cleaned = stripCppCommentsAndStringsPreserveLayout(text);
  const lines = cleaned.split('\n');
  let nextLineOffset = 0;
  const isHeader = isCppHeader(relPath);
  let functionEndLine = -1;
  const out: ExtractedSymbol[] = [];
  const seen = new Set<string>();
  let braceDepth = 0;

  const pushUnique = (name: string, kind: string, line: number, column: number, exported: boolean, signature?: string) => {
    if (!name || name.length > 256) return;
    const baseName = name.includes('::') ? (name.split('::').pop() ?? name) : name;
    if (CPP_CONTROL_KEYWORDS.has(baseName)) return;
    const key = `${line}:${column}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      name,
      kind,
      line,
      column,
      endLine: line,
      endColumn: column + name.length,
      exported,
      ...(signature !== undefined ? { signature } : {}),
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]!;
    const lineOffset = nextLineOffset;
    nextLineOffset += lineText.length + 1;
    const trimmed = lineText.trim();
    const depthAtStart = braceDepth;

    if (trimmed.length > 0) {
      const defMatch = CPP_DEFINE_RE.exec(lineText);
      if (defMatch) {
        const name = defMatch[1]!;
        const col = defMatch[0].length - name.length + 1;
        pushUnique(name, 'macro', i + 1, col, isHeader);
      } else {
        const typeMatch = CPP_TYPE_DECL_RE.exec(lineText);
        if (typeMatch) {
          const rawKind = typeMatch[1]!.startsWith('enum') ? 'enum' : typeMatch[1]!;
          const name = typeMatch[2]!;
          const idx = lineText.indexOf(name, typeMatch.index + typeMatch[1]!.length);
          pushUnique(name, rawKind, i + 1, Math.max(1, idx + 1), isHeader || depthAtStart <= 1);
        } else if (i > functionEndLine && depthAtStart <= 2 && !trimmed.startsWith('#') && !trimmed.startsWith('using ') && !trimmed.startsWith('typedef ')) {
          const continuationBudget = MAX_CPP_DECLARATION_CHARS - lineText.length - 1;
          const isCuda = CUDA_FUNCTION_QUALIFIER.test(lineText)
            || (trimmed.startsWith('template') && continuationBudget > 0
              && CUDA_FUNCTION_QUALIFIER.test((lines[i + 1] ?? '').slice(0, continuationBudget)));
          const lineLimit = Math.min(lines.length, i + (isCuda ? MAX_CPP_DECLARATION_LINES : 2));
          let lastPart = lineText;
          let length = lineText.length;
          for (let j = i + 1; j < lineLimit; j += 1) {
            const remaining = MAX_CPP_DECLARATION_CHARS - length - 1;
            if (remaining <= 0 || /[;{}]/.test(lastPart)) break;
            const nextPart = lines[j]!.slice(0, remaining);
            if (nextPart.trimStart().startsWith('#')) break;
            lastPart = nextPart;
            length += 1 + nextPart.length;
          }
          const joined = cleaned.slice(lineOffset, lineOffset + length);
          const declaration = isCuda ? maskCudaFunctionQualifiers(joined) : joined;
          const fnMatch = /[;{]/.test(lastPart) ? CPP_FUNC_RE.exec(declaration) : null;
          if (fnMatch) {
            const name = fnMatch[1]!;
            const nameOffset = fnMatch.indices![1]![0];
            const prefix = joined.slice(0, nameOffset);
            const nameLine = i + prefix.split('\n').length;
            const column = nameOffset - prefix.lastIndexOf('\n');
            const isKernel = /\b__global__\b/.test(prefix);
            const kind = name.includes('::') || (depthAtStart > 0 && !isKernel) ? 'method' : 'function';
            const isStatic = /^\s*static\b/.test(declaration) || (isCuda && /\bstatic\b/.test(prefix));
            const signature = compactSignature(text.slice(lineOffset, lineOffset + fnMatch[0].length - 1));
            pushUnique(name, kind, nameLine, column, !isStatic && (isHeader || depthAtStart === 0), signature);
            functionEndLine = i + fnMatch[0].split('\n').length - 1;
          }
        }
      }
    }

    for (let j = 0; j < lineText.length; j += 1) {
      const ch = lineText[j];
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    }
  }
  return out;
}

export interface PersistentSymbolQueryInput {
  workspaceRoot: string;
  scopeKey: string;
  language: PersistentSymbolLanguage;
  candidatePaths: readonly string[];
  /** 仅当为完整清单（无截断且无 prefix 过滤，或仅清理 prefix 范围内缺席项）时才允许驱逐历史 ref。 */
  fullInventory: boolean;
  /** 通过 PathBoundary 安全读取源码（返回 null 表示二进制/超限/不可读/越界）。 */
  readFileSafe: (relPath: string, maxBytes: number) => Promise<{ content: string; revision: string; byteLength: number } | null>;
  prefix?: string;
  query?: string;
  limit: number;
  offset: number;
  signal?: AbortSignal;
}

export interface PersistentSymbolQueryOutput {
  totalMatched: number;
  hasMore: boolean;
  nextOffset: number | null;
  items: CompactSymbolHit[];
}

/**
 * 持久化内容寻址符号索引：支持多文件 100% 召回与亚毫秒级热查询。
 */
export class PersistentCodeSymbolIndex {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly fileBacked: boolean;
  private closed = false;
  private writesSinceGc = 0;

  constructor(workspaceRoot?: string, opts: { disableDisk?: boolean } = {}) {
    const canDisk =
      !opts.disableDisk
      && typeof workspaceRoot === 'string'
      && workspaceRoot.length > 0
      && existsSync(join(workspaceRoot, '.workbench'));
    this.dbPath = canDisk ? join(workspaceRoot!, SYMBOL_INDEX_REL_PATH) : ':memory:';
    this.fileBacked = this.dbPath !== ':memory:';
    if (this.fileBacked) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.fileBacked) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let currentVer: string | null = null;
      const kvExists = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'code_sym_kv'")
        .get() as { name?: string } | undefined;
      if (kvExists?.name === 'code_sym_kv') {
        const row = this.db
          .prepare("SELECT v FROM code_sym_kv WHERE k = 'schema_version'")
          .get() as { v?: string } | undefined;
        currentVer = row?.v ?? null;
      }
      if (currentVer === '2') {
        this.db.exec('ALTER TABLE code_sym_entries ADD COLUMN signature TEXT');
      } else if (currentVer !== null && currentVer !== String(CODE_SYM_SCHEMA_VERSION)) {
        for (const tbl of ['code_sym_entries', 'code_sym_refs', 'code_sym_blobs']) {
          this.db.exec(`DROP TABLE IF EXISTS ${tbl}`);
        }
      }
      for (const ddl of DDL) {
        this.db.exec(ddl);
      }
      this.db
        .prepare('INSERT INTO code_sym_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .run('schema_version', String(CODE_SYM_SCHEMA_VERSION));
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** 清理所有已失去 ref 引用的孤儿符号 blob 与条目，防止多轮修改后索引无限膨胀。 */
  gcOrphanBlobs(): number {
    if (this.closed) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(
        `DELETE FROM code_sym_entries
         WHERE NOT EXISTS (
           SELECT 1 FROM code_sym_refs r
           WHERE r.blob_sha = code_sym_entries.blob_sha AND r.parser_ver = code_sym_entries.parser_ver
         )`,
      );
      const removed = this.db
        .prepare(
          `DELETE FROM code_sym_blobs
           WHERE NOT EXISTS (
             SELECT 1 FROM code_sym_refs r
             WHERE r.blob_sha = code_sym_blobs.blob_sha AND r.parser_ver = code_sym_blobs.parser_ver
           )`,
        )
        .run();
      this.db.exec('COMMIT');
      if (this.fileBacked && Number(removed.changes ?? 0) > 0) {
        try {
          this.db.exec('PRAGMA incremental_vacuum(32);');
        } catch {
          // ignore
        }
      }
      return Number(removed.changes ?? 0);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  /**
   * 增量同步指定语言候选文件列表，并在单次 SQL 查询内完成过滤、排序与分页。
   * - 所有源码读取走 `readFileSafe`（经由 `PathBoundary` 校验边界、软链、编码与体积）；
   * - 带 `prefix` 查询绝不驱逐前缀之外的缓存；
   * - 已索引文件变为二进制、软链或不可读时立即移除旧 ref，避免返回陈旧幽灵符号。
   */
  async syncAndQuery(input: PersistentSymbolQueryInput): Promise<PersistentSymbolQueryOutput> {
    if (this.closed) {
      return { totalMatched: 0, hasMore: false, nextOffset: null, items: [] };
    }

    // 1) 读取当前 scope（或仅 prefix 子树）下已记录的 ref，防止局部前缀查询误驱逐其他模块缓存。
    const existingRows = (
      input.prefix
        ? this.db
            .prepare(
              `SELECT path, mtime_ms, byte_size, blob_sha, parser_ver
               FROM code_sym_refs
               WHERE scope_key = ? AND language = ? AND (path = ? OR path LIKE ? ESCAPE '\\')`,
            )
            .all(
              input.scopeKey,
              input.language,
              input.prefix,
              `${input.prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}/%`,
            )
        : this.db
            .prepare(
              `SELECT path, mtime_ms, byte_size, blob_sha, parser_ver
               FROM code_sym_refs
               WHERE scope_key = ? AND language = ?`,
            )
            .all(input.scopeKey, input.language)
    ) as Array<{
      path: string;
      mtime_ms: number;
      byte_size: number;
      blob_sha: string;
      parser_ver: string;
    }>;
    const existingByPath = new Map(existingRows.map(r => [r.path, r]));
    const currentSet = new Set(input.candidatePaths);

    const toDelete: string[] = [];
    if (input.fullInventory) {
      for (const oldPath of existingByPath.keys()) {
        if (!currentSet.has(oldPath)) {
          toDelete.push(oldPath);
        }
      }
    }

    type RefUpdate = {
      path: string;
      mtimeMs: number;
      byteSize: number;
      blobSha: string;
      parserVer: string;
      symbols?: ExtractedSymbol[];
    };
    const updates: RefUpdate[] = [];
    const hasBlobStmt = this.db.prepare(
      'SELECT 1 FROM code_sym_blobs WHERE blob_sha = ? AND parser_ver = ?',
    );

    for (const relPath of input.candidatePaths) {
      input.signal?.throwIfAborted();
      const parserVer = parserVerForPath(input.language, relPath);
      const absPath = join(input.workspaceRoot, relPath);
      let st;
      try {
        // 使用 lstatSync 拒绝符号链接快捷命中；真实读取统一经由 PathBoundary。
        st = lstatSync(absPath);
      } catch {
        if (existingByPath.has(relPath)) toDelete.push(relPath);
        continue;
      }
      if (!st.isFile() || st.size > MAX_SYMBOL_FILE_BYTES) {
        if (existingByPath.has(relPath)) toDelete.push(relPath);
        continue;
      }
      const mtimeMs = Math.trunc(st.mtimeMs);
      const byteSize = st.size;
      const prev = existingByPath.get(relPath);
      if (prev && prev.mtime_ms === mtimeMs && prev.byte_size === byteSize && prev.parser_ver === parserVer) {
        continue;
      }

      const safeFile = await input.readFileSafe(relPath, MAX_SYMBOL_FILE_BYTES);
      if (!safeFile || safeFile.content.includes('\0')) {
        // 文件变为二进制、越界或不可读时立即移除旧 ref，杜绝幽灵符号。
        if (existingByPath.has(relPath)) toDelete.push(relPath);
        continue;
      }
      const blobSha = safeFile.revision;
      const blobAlreadyIndexed = Boolean(hasBlobStmt.get(blobSha, parserVer));
      let symbols: ExtractedSymbol[] | undefined;
      if (!blobAlreadyIndexed) {
        symbols =
          input.language === 'typescript'
            ? extractTypeScriptSymbolsFast(relPath, safeFile.content)
            : input.language === 'python'
              ? extractPythonSymbolsFast(safeFile.content)
              : extractCppSymbolsFast(relPath, safeFile.content);
      }
      updates.push({ path: relPath, mtimeMs, byteSize: safeFile.byteLength, blobSha, parserVer, symbols });
    }

    if (toDelete.length > 0 || updates.length > 0) {
      const nowIso = new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const delRef = this.db.prepare(
          'DELETE FROM code_sym_refs WHERE scope_key = ? AND path = ?',
        );
        for (const p of toDelete) {
          delRef.run(input.scopeKey, p);
        }

        const insBlob = this.db.prepare(
          `INSERT OR IGNORE INTO code_sym_blobs (blob_sha, parser_ver, symbol_count, updated_at)
           VALUES (?, ?, ?, ?)`,
        );
        const insEntry = this.db.prepare(
          `INSERT OR IGNORE INTO code_sym_entries
            (blob_sha, parser_ver, ordinal, name, name_lower, kind, line, column, end_line, end_column, exported, signature)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const upsertRef = this.db.prepare(
          `INSERT INTO code_sym_refs (scope_key, path, language, mtime_ms, byte_size, blob_sha, parser_ver)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, path) DO UPDATE SET
             language = excluded.language,
             mtime_ms = excluded.mtime_ms,
             byte_size = excluded.byte_size,
             blob_sha = excluded.blob_sha,
             parser_ver = excluded.parser_ver`,
        );

        for (const u of updates) {
          if (u.symbols) {
            insBlob.run(u.blobSha, u.parserVer, u.symbols.length, nowIso);
            for (let idx = 0; idx < u.symbols.length; idx += 1) {
              const s = u.symbols[idx]!;
              insEntry.run(
                u.blobSha,
                u.parserVer,
                idx,
                s.name,
                s.name.toLowerCase(),
                s.kind,
                s.line,
                s.column,
                s.endLine,
                s.endColumn,
                s.exported ? 1 : 0,
                s.signature ?? null,
              );
            }
          }
          upsertRef.run(input.scopeKey, u.path, input.language, u.mtimeMs, u.byteSize, u.blobSha, u.parserVer);
        }
        this.db.exec('COMMIT');
        this.writesSinceGc += toDelete.length + updates.length;
        if (this.writesSinceGc >= 64) {
          this.writesSinceGc = 0;
          try {
            this.gcOrphanBlobs();
          } catch {
            // ignore background gc errors
          }
        }
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }

    // 2) 直接用 SQLite 索引执行全仓精确过滤 + 分页（0 截断、亚毫秒级）。
    const whereParts: string[] = ['r.scope_key = ?', 'r.language = ?'];
    const params: Array<string | number> = [input.scopeKey, input.language];

    if (input.prefix) {
      whereParts.push('(r.path = ? OR r.path LIKE ? ESCAPE \'\\\')');
      params.push(input.prefix, `${input.prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}/%`);
    }

    const q = input.query?.trim().toLowerCase() ?? '';
    if (q.length > 0) {
      const escaped = q.replace(/[\\%_]/g, ch => `\\${ch}`);
      whereParts.push("(e.name_lower LIKE ? ESCAPE '\\' OR LOWER(r.path) LIKE ? ESCAPE '\\' OR LOWER(e.kind) LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }

    const whereSql = whereParts.join(' AND ');
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM code_sym_refs r
         JOIN code_sym_entries e ON e.blob_sha = r.blob_sha AND e.parser_ver = r.parser_ver
         WHERE ${whereSql}`,
      )
      .get(...params) as { total?: number } | undefined;
    const totalMatched = Number(countRow?.total ?? 0);

    const rows = this.db
      .prepare(
        `SELECT r.path, e.name, e.kind, e.line, e.column, e.end_line, e.end_column, e.signature
         FROM code_sym_refs r
         JOIN code_sym_entries e ON e.blob_sha = r.blob_sha AND e.parser_ver = r.parser_ver
         WHERE ${whereSql}
         ORDER BY r.path ASC, e.line ASC, e.column ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, input.limit, input.offset) as Array<{
        path: string;
        name: string;
        kind: string;
        line: number;
        column: number;
        end_line: number;
        end_column: number;
        signature: string | null;
      }>;

    const items: PersistentSymbolQueryOutput['items'] = rows.map(row => ({
      kind: 'symbol',
      path: row.path,
      startLine: row.line,
      startColumn: row.column,
      endLine: row.end_line,
      endColumn: row.end_column,
      name: row.name,
      symbolKind: row.kind,
      ...(row.signature !== null ? { signature: compactSignature(row.signature) } : {}),
    }));

    const hasMore = input.offset + items.length < totalMatched;
    const nextOffset = hasMore ? input.offset + items.length : null;
    return { totalMatched, hasMore, nextOffset, items };
  }
}
