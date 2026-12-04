/**
 * 单文件内被外部文件引用的导出符号（行范围 + 引用站点）汇总查询。
 */
import { posix } from 'node:path';
import * as ts from 'typescript';
import { withinKnowledgeDirectory } from './contracts/knowledge.js';
import type { ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';
import {
  CPP_EXTS,
  PYTHON_EXTS,
  TS_EXTS,
  type CodeLanguage,
  type ExternalSymbolReferenceSite,
  type ExternalSymbolsHost,
  type ExternalSymbolSummary,
  type FileExternalSymbolsResult,
} from './service-types.js';

export async function listFileExternalSymbolsForWorkspace(
    host: ExternalSymbolsHost,
    workspaceRoot: string,
    relPath: string,
    opts?: { fileGraph?: ProjectFileGraphV1; signal?: AbortSignal },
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

    const targetText = Buffer.from(readTarget.bytes).toString('utf8');
    const targetLines = targetText.split(/\r?\n/);

    let graph = opts?.fileGraph ?? null;
    if (!graph) {
      const captured = await host.captureFileGraph(workspaceRoot, {}, effSignal);
      if (captured.status === 'ready') graph = captured.value;
    }

    const importers = graph
      ? [...new Set(graph.edges.filter(e => e.to === normalizedRelPath && e.from !== normalizedRelPath).map(e => e.from))]
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, 60)
      : [];

    type ExportMeta = {
      name: string;
      kind: string;
      startLine: number;
      endLine: number;
      signature: string;
    };

    const truncateSig = (raw: string): string => {
      const single = raw.split(/\r?\n/)[0]?.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim() ?? '';
      return single.length > 100 ? `${single.slice(0, 99)}…` : single;
    };

    const exportMap = new Map<string, ExportMeta>();

    if (language === 'typescript') {
      const sf = ts.createSourceFile(normalizedRelPath, targetText, ts.ScriptTarget.Latest, true);
      const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
      const rangeOfNode = (node: ts.Node): { startLine: number; endLine: number } => ({
        startLine: lineOfPos(node.getStart(sf)),
        endLine: Math.max(lineOfPos(node.getStart(sf)), lineOfPos(node.getEnd())),
      });

      const hasKeyword = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
        ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(m => m.kind === kind) ?? false);

      // 1) 记录全部顶层声明，供 `export { local as exported }` 查找起止行号与签名
      const localDecls = new Map<string, Omit<ExportMeta, 'name'>>();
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

      // 2) 收集全部导出入口
      for (const stmt of sf.statements) {
        if (hasKeyword(stmt, ts.SyntaxKind.ExportKeyword)) {
          const isDef = hasKeyword(stmt, ts.SyntaxKind.DefaultKeyword);
          const r = rangeOfNode(stmt);
          const sig = truncateSig(stmt.getText(sf));
          if (isDef) {
            const kind = ts.isFunctionDeclaration(stmt) ? 'function' : ts.isClassDeclaration(stmt) ? 'class' : 'default';
            exportMap.set('default', { name: 'default', kind, ...r, signature: sig });
            continue;
          }
          if (ts.isFunctionDeclaration(stmt) && stmt.name) {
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
      }
    } else if (language === 'python') {
      // Python 顶层公开符号（忽略 `_` 开头内部实现）
      const pyDeclRe = /^(async\s+def|def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/;
      for (let i = 0; i < targetLines.length; i += 1) {
        const line = targetLines[i]!;
        const m = pyDeclRe.exec(line);
        if (!m) continue;
        const rawKind = m[1]!;
        const symName = m[2]!;
        if (symName.startsWith('_')) continue;
        let endIdx = i;
        for (let j = i + 1; j < targetLines.length; j += 1) {
          const nxt = targetLines[j]!;
          if (nxt.trim() === '') continue;
          if (/^\s/.test(nxt)) {
            endIdx = j;
          } else {
            break;
          }
        }
        exportMap.set(symName, {
          name: symName,
          kind: rawKind.startsWith('class') ? 'class' : 'function',
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: truncateSig(line),
        });
      }
    } else {
      // C / C++ 复用 M1 querySymbols 获取顶层符号与起止行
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

    // 扫描直接依赖该文件的外部文件，收集精确的符号级跨文件引用站点
    for (const impPath of importers) {
      const impRead = await readContinuationCurrentFile(entry.root, impPath, host.deniedPrefixes, {
        allowsRead: p => entry.boundary.isAllowedPath(p),
        signal: effSignal,
      });
      if (impRead.status !== 'ready') continue;
      const impText = Buffer.from(impRead.bytes).toString('utf8');

      if (language === 'typescript') {
        const impSf = ts.createSourceFile(impPath, impText, ts.ScriptTarget.Latest, true);
        const impLineOf = (pos: number): number => impSf.getLineAndCharacterOfPosition(pos).line + 1;
        const nsAliases = new Set<string>();

        for (const stmt of impSf.statements) {
          if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
            if (!matchesTsSpecifier(impPath, stmt.moduleSpecifier.text)) continue;
            const clause = stmt.importClause;
            if (!clause) continue;
            if (clause.name) {
              addSite('default', impPath, impLineOf(clause.name.getStart(impSf)));
            }
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                nsAliases.add(clause.namedBindings.name.text);
              } else if (ts.isNamedImports(clause.namedBindings)) {
                for (const el of clause.namedBindings.elements) {
                  const orig = (el.propertyName ?? el.name).text;
                  addSite(orig, impPath, impLineOf(el.getStart(impSf)));
                }
              }
            }
          } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
            if (!matchesTsSpecifier(impPath, stmt.moduleSpecifier.text)) continue;
            if (!stmt.exportClause) {
              const starLine = impLineOf(stmt.getStart(impSf));
              for (const expName of exportMap.keys()) {
                addSite(expName, impPath, starLine);
              }
            } else if (ts.isNamedExports(stmt.exportClause)) {
              for (const el of stmt.exportClause.elements) {
                const orig = (el.propertyName ?? el.name).text;
                addSite(orig, impPath, impLineOf(el.getStart(impSf)));
              }
            }
          }
        }

        if (nsAliases.size > 0) {
          const walkNs = (node: ts.Node): void => {
            if (
              ts.isPropertyAccessExpression(node)
              && ts.isIdentifier(node.expression)
              && nsAliases.has(node.expression.text)
            ) {
              addSite(node.name.text, impPath, impLineOf(node.name.getStart(impSf)));
            }
            ts.forEachChild(node, walkNs);
          };
          walkNs(impSf);
        }
      } else if (language === 'python') {
        const targetPyMod = normalizedRelPath.replace(/\.pyi?$/i, '').split('/').pop() ?? '';
        const impLines = impText.split(/\r?\n/);
        const fromRe = /^\s*from\s+([^\s]+)\s+import\s+(.+)$/;
        for (let i = 0; i < impLines.length; i += 1) {
          const l = impLines[i]!;
          const fm = fromRe.exec(l);
          if (fm && (!targetPyMod || fm[1]!.endsWith(targetPyMod))) {
            const specList = fm[2]!.replace(/[()]/g, '');
            if (specList.trim() === '*') {
              for (const symName of exportMap.keys()) addSite(symName, impPath, i + 1);
            } else {
              for (const part of specList.split(',')) {
                const rawName = part.trim().split(/\s+as\s+/)[0]?.trim();
                if (rawName && exportMap.has(rawName)) addSite(rawName, impPath, i + 1);
              }
            }
          } else {
            for (const symName of exportMap.keys()) {
              if (new RegExp(`\\b${symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(l)) {
                addSite(symName, impPath, i + 1);
              }
            }
          }
        }
      } else {
        const impLines = impText.split(/\r?\n/);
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

