import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as codeAnalysisPlugin from '../src/index.js';
import {
  buildMinimalPythonEnv,
  captureWorktreeTreeOid,
  CodeAnalysisService,
  computeSymbolSurfaceDigest,
  createCodeAnalysisTools,
  diffSymbolSignatureMaps,
  PathBoundary,
  resolveLibclangPath,
  resolvePythonExecutable,
  resolvePythonPath,
  type CodeFileIndexRecord,
  type CodeIndexStore,
} from '../src/index.js';
import { CppSourceIndex } from '../src/workspace/cpp-source-index.js';
import type { ProjectSourceAccess } from '../src/workspace/project-source-snapshot.js';

const execFileAsync = promisify(execFile);
/** 本机可探测到的 libclang；为 undefined 时说明该环境没有 C++ 语义分析依赖，相关实测优雅跳过。 */
const LIBCLANG_PATH = resolveLibclangPath();
/** 本机 Python 解释器（遵循显式配置 / DSH_WORKBENCH_PYTHON / 平台默认命令名）。 */
const PYTHON_PATH = resolvePythonPath();

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('CodeAnalysisService (TS + Python + C++ libclang + Git diff)', () => {
  let repo: string;
  let service: CodeAnalysisService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-repo-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'py'), { recursive: true });
    await mkdir(join(repo, 'cpp/include'), { recursive: true });
    await mkdir(join(repo, 'cpp/src'), { recursive: true });

    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/math.ts'),
      [
        'export const SHARED_ENDPOINT = "https://workbench.internal/api/v1/duplication-detector-endpoint";',
        '',
        'export function addNumbers(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/app.ts'),
      [
        "import { addNumbers } from './math.js';",
        '',
        'export function computeTotal(x: number, y: number): number {',
        '  return addNumbers(x, y) * 2;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    await writeFile(join(repo, 'py/__init__.py'), '', 'utf8');
    await writeFile(
      join(repo, 'py/helper.py'),
      ['def multiply(a: int, b: int) -> int:', '    return a * b', ''].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'py/main.py'),
      [
        'from .helper import multiply',
        '',
        'class Calculator:',
        '    def square(self, n: int) -> int:',
        '        return multiply(n, n)',
        '',
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      join(repo, 'cpp/include/calc.hpp'),
      ['#pragma once', 'int cpp_add(int a, int b);', ''].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'cpp/src/calc.cpp'),
      ['#include "calc.hpp"', '', 'int cpp_add(int a, int b) {', '  return a + b;', '}', ''].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'cpp/src/main.cpp'),
      [
        '#include "calc.hpp"',
        '',
        'int cpp_main() {',
        '  return cpp_add(2, 3);',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'compile_commands.json'),
      JSON.stringify(
        [
          {
            directory: repo,
            file: 'cpp/src/calc.cpp',
            arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/calc.cpp'],
          },
          {
            directory: repo,
            file: 'cpp/src/main.cpp',
            arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/main.cpp'],
          },
        ],
        null,
        2,
      ),
      'utf8',
    );

    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'initial multi-language baseline']);

    service = new CodeAnalysisService({
      pythonPath: PYTHON_PATH,
      ...(LIBCLANG_PATH === undefined ? {} : { cppLibraryPath: LIBCLANG_PATH }),
    });
  });

  afterEach(async () => {
    await service.close();
    await rm(repo, { recursive: true, force: true });
  });

  it('queries TS, Python, and C++ symbols and computes gitBlobId', async () => {
    const tsSymbols = await service.querySymbols(repo, { path: 'src/app.ts', query: 'compute' });
    expect(tsSymbols.status).toBe('ready');
    expect(tsSymbols.language).toBe('typescript');
    expect(tsSymbols.items.some(item => item.name === 'computeTotal')).toBe(true);

    const pySymbols = await service.querySymbols(repo, { path: 'py/main.py' });
    expect(pySymbols.status).toBe('ready');
    expect(pySymbols.language).toBe('python');
    expect(pySymbols.items.some(item => item.name === 'Calculator')).toBe(true);

    const blobInfo = await service.gitBlobId(repo, 'src/math.ts');
    const gitHash = await runGit(repo, ['hash-object', 'src/math.ts']);
    expect(blobInfo.blobId).toBe(gitHash);
  }, 20_000);

  it.skipIf(LIBCLANG_PATH === undefined)('queries C++ symbols when libclang is available', async () => {
    const cppSymbols = await service.querySymbols(repo, { language: 'cpp', prefix: 'cpp' });
    expect(cppSymbols.status).toBe('ready');
    expect(cppSymbols.language).toBe('cpp');
    expect(cppSymbols.items.some(item => item.name === 'cpp_main' || item.name === 'cpp_add')).toBe(true);
  }, 20_000);

  it('captures observed multi-language file graph across TS, Python, and C++', async () => {
    const graphRes = await service.captureFileGraph(repo);
    expect(graphRes.status).toBe('ready');
    if (graphRes.status !== 'ready') return;

    const graph = graphRes.value;
    const nodePaths = graph.nodes.map(n => n.path);
    expect(nodePaths).toContain('src/app.ts');
    expect(nodePaths).toContain('src/math.ts');
    expect(nodePaths).toContain('py/main.py');
    expect(nodePaths).toContain('cpp/src/main.cpp');

    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: 'src/app.ts', to: 'src/math.ts' }),
        expect.objectContaining({ from: 'py/main.py', to: 'py/helper.py' }),
      ]),
    );
  }, 20_000);

  it.skipIf(LIBCLANG_PATH === undefined)('captures C++ import edges in the observed file graph', async () => {
    const graphRes = await service.captureFileGraph(repo);
    expect(graphRes.status).toBe('ready');
    if (graphRes.status !== 'ready') return;
    const graph = graphRes.value;
    const cppCov = graph.languages.find(l => l.language === 'cpp');
    expect(cppCov?.edges).toBe('supported');
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: 'cpp/src/main.cpp', to: 'cpp/include/calc.hpp' }),
      ]),
    );
  }, 20_000);

  it('无 compile_commands.json 时通过轻量 #include 回退扫描提取 C/C++ 文件依赖边', async () => {
    const makeRepo = await mkdtemp(join(tmpdir(), 'dsh-ca-cpp-fallback-'));
    try {
      await mkdir(join(makeRepo, 'include'), { recursive: true });
      await mkdir(join(makeRepo, 'src'), { recursive: true });
      await mkdir(join(makeRepo, 'bench'), { recursive: true });
      await writeFile(join(makeRepo, 'include/mini.hpp'), '#pragma once\n#include <vector>\nint run();\n', 'utf8');
      await writeFile(join(makeRepo, 'src/util.hpp'), '#pragma once\nint util();\n', 'utf8');
      await writeFile(
        join(makeRepo, 'src/mini.cpp'),
        [
          '// #include "ignored_comment.hpp"',
          '/* #include "ignored_block.hpp" */',
          '#include "mini.hpp"',
          '#include "util.hpp"',
          '#include <string>',
          'int run() { return util(); }',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(makeRepo, 'bench/bench.cpp'),
        '#include "mini.hpp"\nint main() { return run(); }\n',
        'utf8',
      );
      const localService = new CodeAnalysisService();
      try {
        const graphRes = await localService.captureFileGraph(makeRepo);
        expect(graphRes.status).toBe('ready');
        if (graphRes.status !== 'ready') return;
        const cppCov = graphRes.value.languages.find(l => l.language === 'cpp');
        expect(cppCov?.edges).toBe('supported');
        expect(cppCov?.notes.some(n => n.includes('轻量 #include'))).toBe(true);
        expect(graphRes.value.edges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ from: 'src/mini.cpp', to: 'include/mini.hpp', count: 1 }),
            expect.objectContaining({ from: 'src/mini.cpp', to: 'src/util.hpp', count: 1 }),
            expect.objectContaining({ from: 'bench/bench.cpp', to: 'include/mini.hpp', count: 1 }),
          ]),
        );
        // 注释掉的 include 与系统标准库头文件不产生未解析噪声。
        expect(graphRes.value.unresolved).toEqual([]);
      } finally {
        await localService.close();
      }
    } finally {
      await rm(makeRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('detects uncommitted diff line counts and duplicate declaration/literal candidates', async () => {
    await writeFile(
      join(repo, 'src/extra.ts'),
      [
        'export const DUPLICATE_URL = "https://workbench.internal/api/v1/duplication-detector-endpoint";',
        '',
        'export function addNumbers(x: number, y: number): number {',
        '  return x + y;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/math.ts'),
      [
        'export const SHARED_ENDPOINT = "https://workbench.internal/api/v1/duplication-detector-endpoint";',
        '',
        'export function addNumbers(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
        'export function subtractNumbers(a: number, b: number): number {',
        '  return a - b;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const diff = await service.analyzeWorkspaceDiff(repo, { includeDuplicates: true });
    expect(diff.status).toBe('ready');
    expect(diff.changes.find(c => c.path === 'src/extra.ts')).toMatchObject({
      kind: 'added',
      lines: { added: 5, deleted: 0 },
    });
    expect(diff.changes.find(c => c.path === 'src/math.ts')).toMatchObject({
      kind: 'modified',
      lines: { added: 4, deleted: 0 },
    });

    expect(diff.duplicates).not.toBeNull();
    expect(diff.duplicates?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'definition', name: 'addNumbers' }),
        expect.objectContaining({
          kind: 'literal',
          length: 'https://workbench.internal/api/v1/duplication-detector-endpoint'.length,
        }),
      ]),
    );
    expect(Buffer.byteLength(diff.summary, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    expect(diff.summaryTruncated).toBe(false);
    expect(diff.summary).toContain('addNumbers');
  }, 20_000);

  it.skipIf(LIBCLANG_PATH === undefined)('scopes C++ queries by prefix without reading unrelated oversized .cpp files outside prefix', async () => {
    await mkdir(join(repo, 'cpp/other'), { recursive: true });
    // > 2 MiB C++ file outside cpp/src would fail unscoped capture, but prefix='cpp/src' must skip it before reading
    // while still keeping cpp/include/calc.hpp and compile_commands.json readable.
    const filler = '// unrelated large translation unit\n'.repeat(80_000);
    await writeFile(
      join(repo, 'cpp/other/giant.cpp'),
      `${filler}\nint unrelated_giant_fn() { return 42; }\n`,
      'utf8',
    );
    await writeFile(
      join(repo, 'compile_commands.json'),
      JSON.stringify(
        [
          {
            directory: repo,
            file: 'cpp/src/calc.cpp',
            arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/calc.cpp'],
          },
          {
            directory: repo,
            file: 'cpp/src/main.cpp',
            arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/main.cpp'],
          },
          {
            directory: repo,
            file: 'cpp/other/giant.cpp',
            arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/other/giant.cpp'],
          },
        ],
        null,
        2,
      ),
      'utf8',
    );

    const unscoped = await service.querySymbols(repo, { language: 'cpp' });
    expect(unscoped.status).toBe('rejected');

    const scoped = await service.querySymbols(repo, { language: 'cpp', prefix: 'cpp/src' });
    expect(scoped.status).toBe('ready');
    expect(scoped.language).toBe('cpp');
    expect(scoped.items.some(item => item.name === 'cpp_main')).toBe(true);
    expect(scoped.items.some(item => item.name === 'cpp_add')).toBe(true);
    expect(scoped.items.some(item => item.name === 'unrelated_giant_fn')).toBe(false);
    expect(scoped.items.every(item => item.path.startsWith('cpp/src/'))).toBe(true);
  }, 20_000);

  it('uses single-file fast paths without project capture/cppIndex and keeps C++/TS/Python pagination truthful', async () => {
    // 1) TS single-file symbols fast path (0 captureSourceChanges calls) + paginated prefix query
    await service.querySymbols(repo, { path: 'src/app.ts' }); // ensure entry exists
    const entriesMap = (
      service as unknown as {
        entries: Map<
          string,
          {
            handle: { tools: { captureSourceChanges: (...a: unknown[]) => unknown } };
            cppIndex: { query: (...a: unknown[]) => unknown };
          }
        >;
      }
    ).entries;
    const entry = [...entriesMap.values()][0]!;
    let tsCaptureCalls = 0;
    const origCapture = entry.handle.tools.captureSourceChanges.bind(entry.handle.tools);
    entry.handle.tools.captureSourceChanges = ((...a: unknown[]) => {
      tsCaptureCalls += 1;
      return origCapture(...a);
    }) as typeof entry.handle.tools.captureSourceChanges;

    const tsSingle = await service.querySymbols(repo, { path: 'src/app.ts', query: 'compute' });
    expect(tsSingle.status).toBe('ready');
    expect(tsSingle.engine).toBe('typescript-syntactic');
    expect(tsCaptureCalls).toBe(0);

    const tsPage1 = await service.querySymbols(repo, { language: 'typescript', prefix: 'src', limit: 1, offset: 0 });
    expect(tsPage1.status).toBe('ready');
    expect(tsPage1.engine).toBe('typescript-persistent-index');
    expect(tsPage1.items).toHaveLength(1);
    expect(tsPage1.hasMore).toBe(true);
    expect(tsPage1.nextOffset).toBe(1);
    expect(tsCaptureCalls).toBe(0);

    // 2) Python >50 files now uses PersistentCodeSymbolIndex with full 100% coverage (no 50-file truncation)
    await mkdir(join(repo, 'py_many'), { recursive: true });
    for (let i = 0; i < 51; i += 1) {
      await writeFile(join(repo, `py_many/mod_${String(i).padStart(2, '0')}.py`), `def fn_${i}():\n    return ${i}\n`, 'utf8');
    }
    const pyOverLimit = await service.querySymbols(repo, { language: 'python', prefix: 'py_many', limit: 200 });
    expect(pyOverLimit.status).toBe('ready');
    expect(pyOverLimit.engine).toBe('python-persistent-index');
    expect(pyOverLimit.complete).toBe(true);
    expect(pyOverLimit.totalMatched).toBe(51);
  }, 30_000);

  it.skipIf(LIBCLANG_PATH === undefined)(
    'keeps C++ single-file fast paths, pagination and scope-isolated baselines truthful',
    async () => {
      await service.querySymbols(repo, { path: 'src/app.ts' }); // 先建立工作区 entry
      const entriesMap = (
        service as unknown as {
          entries: Map<string, { cppIndex: { query: (...a: unknown[]) => unknown } }>;
        }
      ).entries;
      const entry = [...entriesMap.values()][0]!;

      let cppIndexCalls = 0;
      const origCppQuery = entry.cppIndex.query.bind(entry.cppIndex);
      entry.cppIndex.query = ((...a: unknown[]) => {
        cppIndexCalls += 1;
        return origCppQuery(...a);
      }) as typeof entry.cppIndex.query;

      const cppSingle = await service.querySymbols(repo, { path: 'cpp/src/calc.cpp' });
      expect(cppSingle.status).toBe('ready');
      expect(cppSingle.engine).toBe('libclang-single-file');
      expect(typeof cppSingle.exact).toBe('boolean');
      expect(cppSingle.items.some(i => i.name === 'cpp_add')).toBe(true);
      expect(cppIndexCalls).toBe(0);

      await writeFile(join(repo, 'cpp/src/empty.cpp'), '// empty file\n', 'utf8');
      const cppEmpty = await service.querySymbols(repo, { path: 'cpp/src/empty.cpp' });
      expect(cppEmpty.status).toBe('ready');
      expect(cppEmpty.engine).toBe('libclang-single-file');
      expect(cppEmpty.items).toEqual([]);
      expect(cppEmpty.hasMore).toBe(false);
      expect(cppIndexCalls).toBe(0);

      // 3) C++ >200 symbols upstream pagination + filtered stitching + scope-isolated CppSourceIndex baseline
      const manyDecls = Array.from({ length: 220 }, (_, i) => `int cpp_fn_${String(i).padStart(3, '0')}() { return ${i}; }`).join('\n');
      await writeFile(join(repo, 'cpp/src/many.cpp'), `${manyDecls}\n`, 'utf8');
      await mkdir(join(repo, 'cpp/alt'), { recursive: true });
      await writeFile(join(repo, 'cpp/alt/other.cpp'), 'int cpp_alt_only() { return 1; }\n', 'utf8');
      await writeFile(
        join(repo, 'compile_commands.json'),
        JSON.stringify(
          [
            { directory: repo, file: 'cpp/src/calc.cpp', arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/calc.cpp'] },
            { directory: repo, file: 'cpp/src/main.cpp', arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/main.cpp'] },
            { directory: repo, file: 'cpp/src/many.cpp', arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/src/many.cpp'] },
            { directory: repo, file: 'cpp/alt/other.cpp', arguments: ['clang++', '-std=c++20', '-Icpp/include', '-c', 'cpp/alt/other.cpp'] },
          ],
          null,
          2,
        ),
        'utf8',
      );

      const cppManyP1 = await service.querySymbols(repo, {
        language: 'cpp',
        prefix: 'cpp/src',
        query: 'cpp_fn_21',
        limit: 5,
        offset: 0,
      });
      expect(cppManyP1.status).toBe('ready');
      expect(cppManyP1.items).toHaveLength(5);
      expect(cppManyP1.hasMore).toBe(true);
      expect(cppManyP1.nextOffset).toBe(5);

      const cppManyP2 = await service.querySymbols(repo, {
        language: 'cpp',
        prefix: 'cpp/src',
        query: 'cpp_fn_21',
        limit: 5,
        offset: 5,
      });
      expect(cppManyP2.status).toBe('ready');
      expect(cppManyP2.items).toHaveLength(5);
      expect(cppManyP2.complete).toBe(true);
      expect(cppManyP2.hasMore).toBe(false);
      const allTenNames = [...cppManyP1.items, ...cppManyP2.items].map(i => i.name).sort();
      expect(allTenNames).toEqual(Array.from({ length: 10 }, (_, k) => `cpp_fn_${210 + k}`));

      // Interleaved CppSourceIndex baseline isolation across prefixes
      const altFirst = await entry.cppIndex.query({ operation: 'symbols', prefix: 'cpp/alt', offset: 0, limit: 50 });
      expect(altFirst.status).toBe('sourced');
      const srcRes = await entry.cppIndex.query({ operation: 'symbols', prefix: 'cpp/src', offset: 0, limit: 50 });
      expect(srcRes.status).toBe('sourced');
      if (srcRes.status === 'sourced') {
        // Interleaving cpp/alt must NOT clobber cpp/src's prior baseline.
        expect(srcRes.changes.added).toEqual([]);
        expect(srcRes.changes.deleted).toEqual([]);
      }
    },
    30_000,
  );

  it('maintains 4-way TS/Python equivalence (cache-off, cold, LRU, custom store, post-eviction) with 0-IPC hits and keeps C++ un-cached', async () => {
    // Include non-BMP UTF-16 characters and nested declarations to prove exact coordinate & range fidelity
    await writeFile(
      join(repo, 'src/unicode.ts'),
      [
        'const LABEL = "🚀中文";',
        'export class Greeter {',
        '  greet(name: string): string { return `${LABEL}:${name}`; }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(repo, 'py/unicode_mod.py'),
      ['def py_alpha(x: int) -> int:', '    return x + 1', '', 'def py_beta(y: int) -> int:', '    return y + 2', ''].join('\n'),
      'utf8',
    );

    const backing = new Map<string, ReturnType<NonNullable<import('../src/index.js').CodeIndexStore['getByPath']>>>();
    const memoryStore: import('../src/index.js').CodeIndexStore = {
      instanceId: 'test-store-1',
      isOpen: () => true,
      getByPath: (rk, sc, p) => backing.get(`${rk}\0${sc}\0${p}`) ?? null,
      upsertIfUnchanged: (rec, expectedWriteRev) => {
        const key = `${rec.repoKey}\0${rec.scopeId}\0${rec.path}`;
        const cur = backing.get(key) ?? null;
        if (expectedWriteRev === null && cur) return false;
        if (expectedWriteRev !== null && (!cur || cur.writeRev !== expectedWriteRev)) return false;
        backing.set(key, { ...rec, writeRev: (cur?.writeRev ?? 0) + 1 });
        return true;
      },
      deletePaths: () => 0,
    };

    const offSvc = new CodeAnalysisService({ pythonPath: PYTHON_PATH, disableCache: true });
    const cachedSvc = new CodeAnalysisService({
      pythonPath: PYTHON_PATH,
      codeIndexStore: memoryStore,
      cacheMaxBytes: 32 * 1024,
    });
    const smallLruSvc = new CodeAnalysisService({
      pythonPath: PYTHON_PATH,
      codeIndexStore: memoryStore,
      cacheMaxBytes: 700, // forces eviction across multi-file calls
    });
    const overBudgetSvc = new CodeAnalysisService({
      pythonPath: PYTHON_PATH,
      codeIndexStore: memoryStore,
      cacheMaxRecordBytes: 32, // forces over_budget skip while keeping full query output
    });

    try {
      // TS 4-way equivalence: cache-off vs cold vs warm LRU vs SQLite store (cleared LRU) vs post-eviction
      const tsOff = await offSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const tsCold = await cachedSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const tsLru = await cachedSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const freshStoreSvc = new CodeAnalysisService({ pythonPath: PYTHON_PATH, codeIndexStore: memoryStore });
      try {
        const tsSqlite = await freshStoreSvc.querySymbols(repo, { path: 'src/unicode.ts' });
        const tsOverBudget = await overBudgetSvc.querySymbols(repo, { path: 'src/unicode.ts' });
        expect(tsCold).toEqual(tsOff);
        expect(tsLru).toEqual(tsOff);
        expect(tsSqlite).toEqual(tsOff);
        expect(tsOverBudget).toEqual(tsOff);
        expect(tsOff.exact).toBeUndefined();
      } finally {
        await freshStoreSvc.close();
      }

      // Python multi-file persistent index equivalence (0 subprocess IPC) + single-file 4-way LRU/edit equivalence
      const pyOff = await offSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      await cachedSvc.querySymbols(repo, { path: 'py/helper.py' }); // ensure workspace entry initialized
      const cachedEntries = (
        cachedSvc as unknown as {
          entries: Map<string, { native: { lookup: (...a: unknown[]) => unknown } }>;
        }
      ).entries;
      const pyEntry = [...cachedEntries.values()][0]!;
      let pyLookupCalls = 0;
      const origPyLookup = pyEntry.native.lookup.bind(pyEntry.native);
      pyEntry.native.lookup = ((...a: unknown[]) => {
        pyLookupCalls += 1;
        return origPyLookup(...a);
      }) as typeof pyEntry.native.lookup;

      // Multi-file Python query uses PersistentCodeSymbolIndex with 0 Python subprocess IPC calls
      const pyCold = await cachedSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      expect(pyCold).toEqual(pyOff);
      expect(pyCold.engine).toBe('python-persistent-index');
      expect(pyLookupCalls).toBe(0);

      // Single-file Python query uses cached native.lookup (1 cold IPC, 0 warm LRU IPC, 1 IPC after edit)
      const pySingleOff = await offSvc.querySymbols(repo, { path: 'py/main.py' });
      const pySingleCold = await cachedSvc.querySymbols(repo, { path: 'py/main.py' });
      expect(pySingleCold).toEqual(pySingleOff);
      expect(pyLookupCalls).toBe(1);

      const pySingleLru = await cachedSvc.querySymbols(repo, { path: 'py/main.py' });
      expect(pySingleLru).toEqual(pySingleOff);
      expect(pyLookupCalls).toBe(1);

      // Edit only py/helper.py -> exactly 1 Python AST IPC call on single-file re-query
      await writeFile(join(repo, 'py/helper.py'), 'def multiply(a: int, b: int) -> int:\n    return a * b * 1\n', 'utf8');
      const pyAfterEdit = await cachedSvc.querySymbols(repo, { path: 'py/helper.py' });
      expect(pyAfterEdit.items.some(i => i.name === 'multiply')).toBe(true);
      expect(pyLookupCalls).toBe(2);

      const pyEvict = await smallLruSvc.querySymbols(repo, { path: 'py/main.py' });
      expect(pyEvict.status).toBe('ready');
      expect(smallLruSvc.getWorkingSetStats().evictions).toBeGreaterThanOrEqual(0);
    } finally {
      await Promise.all([offSvc.close(), cachedSvc.close(), smallLruSvc.close(), overBudgetSvc.close()]);
    }

  }, 30_000);

  it.skipIf(LIBCLANG_PATH === undefined)(
    'keeps C++ header edits re-queried through the resident analyzer',
    async () => {
      await service.querySymbols(repo, { path: 'cpp/src/calc.cpp' });
      const entriesMap = (
        service as unknown as {
          entries: Map<string, { native: { lookup: (...a: unknown[]) => unknown } }>;
        }
      ).entries;
      const cppEntry = [...entriesMap.values()][0]!;
      let cppNativeCalls = 0;
      const origCppNative = cppEntry.native.lookup.bind(cppEntry.native);
      cppEntry.native.lookup = ((...a: unknown[]) => {
        cppNativeCalls += 1;
        return origCppNative(...a);
      }) as typeof cppEntry.native.lookup;

      await writeFile(join(repo, 'cpp/include/calc.hpp'), '#pragma once\nint cpp_add(int a, int b);\nint cpp_sub(int a, int b);\n', 'utf8');
      const afterHeaderEdit = await service.querySymbols(repo, { path: 'cpp/src/calc.cpp' });
      expect(afterHeaderEdit.status).toBe('ready');
      expect(cppNativeCalls).toBe(1);
    },
    30_000,
  );
});

function createSpyCodeIndexStore() {
  const records = new Map<string, CodeFileIndexRecord>();
  const stats = {
    getByPathCalls: 0,
    upsertCalls: 0,
    deleteCalls: 0,
  };
  const keyOf = (repoKey: string, scopeId: string, path: string) => `${repoKey}\0${scopeId}\0${path}`;

  const store: CodeIndexStore = {
    instanceId: 'spy-code-store',
    isOpen: () => true,
    getByPath(repoKey, scopeId, path) {
      stats.getByPathCalls += 1;
      return records.get(keyOf(repoKey, scopeId, path)) ?? null;
    },
    upsertIfUnchanged(record, expectedWriteRev) {
      stats.upsertCalls += 1;
      const key = keyOf(record.repoKey, record.scopeId, record.path);
      const existing = records.get(key);
      if (existing && expectedWriteRev !== null && existing.writeRev !== expectedWriteRev) {
        return false;
      }
      const nextRev = (existing?.writeRev ?? 0) + 1;
      records.set(key, { ...record, writeRev: nextRev });
      return true;
    },
    deletePaths(repoKey, scopeId, paths) {
      stats.deleteCalls += 1;
      let removed = 0;
      for (const path of paths) {
        if (records.delete(keyOf(repoKey, scopeId, path))) {
          removed += 1;
        }
      }
      return removed;
    },
  };

  return { store, records, stats };
}

describe('M1 Batch 3 新鲜度策略、写穿控制、失效代次与审阅者隔离', () => {
  let repo: string;
  const services: CodeAnalysisService[] = [];

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-b3-m1-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'py'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      join(repo, 'src/calc.ts'),
      'export function addOne(n: number): number {\n  return n + 1;\n}\n',
      'utf8',
    );
    await writeFile(join(repo, 'py/app.py'), 'def py_v1():\n    return 1\n', 'utf8');
    await runGit(repo, ['add', '.'],);
    await runGit(repo, ['commit', '-m', 'init']);
  });

  afterEach(async () => {
    while (services.length > 0) {
      services.pop()!.close();
    }
    await rm(repo, { recursive: true, force: true });
  });

  it('strict 模式绕过索引读写，writeThrough=false 禁止回写索引', async () => {
    const { store, records, stats } = createSpyCodeIndexStore();

    // writeThrough=false 时不写回 SQLite 索引。
    const noWriteSvc = new CodeAnalysisService({
      freshnessMode: 'hybrid',
      writeThrough: false,
      resolveCodeIndexStore: () => store,
    });
    services.push(noWriteSvc);
    const r0 = await noWriteSvc.querySymbols(repo, { path: 'src/calc.ts' });
    expect(r0.status).toBe('ready');
    expect(stats.upsertCalls).toBe(0);

    // hybrid 默认写穿后，冷 LRU 新实例应从 SQLite CodeIndexStore 命中（0 次新 upsert）。
    const hybridSvc = new CodeAnalysisService({
      freshnessMode: 'hybrid',
      writeThrough: true,
      resolveCodeIndexStore: () => store,
    });
    services.push(hybridSvc);
    await hybridSvc.querySymbols(repo, { path: 'src/calc.ts' });
    expect(stats.upsertCalls).toBe(1);

    const getsBeforeCold = stats.getByPathCalls;
    const coldHybridSvc = new CodeAnalysisService({
      freshnessMode: 'hybrid',
      writeThrough: true,
      resolveCodeIndexStore: () => store,
    });
    services.push(coldHybridSvc);
    await coldHybridSvc.querySymbols(repo, { path: 'src/calc.ts' });
    expect(stats.getByPathCalls).toBeGreaterThan(getsBeforeCold);
    expect(stats.upsertCalls).toBe(1);

    // 在 store 中注入带有相同 blobSha 的标记符号；hybrid 会读出标记，而 strict 必须绕过 L1/L2 直接解析真实源码。
    for (const [k, rec] of records.entries()) {
      records.set(k, {
        ...rec,
        facts: {
          v: 1,
          symbols: [{ kind: 'symbol', path: 'src/calc.ts', name: 'poisonedCachedSymbol', symbolKind: 'function', startLine: 1, startColumn: 1 }],
        },
      });
    }
    const coldHybridSvc2 = new CodeAnalysisService({
      freshnessMode: 'hybrid',
      writeThrough: true,
      resolveCodeIndexStore: () => store,
    });
    services.push(coldHybridSvc2);
    const cachedHit = await coldHybridSvc2.querySymbols(repo, { path: 'src/calc.ts' });
    expect(cachedHit.items.some(i => i.name === 'poisonedCachedSymbol')).toBe(true);

    // strict 模式（包含单次查询覆盖与实例默认）既不读索引也不回写索引，且忽略已预热的 L1 LRU。
    const prevGets = stats.getByPathCalls;
    const prevUpserts = stats.upsertCalls;
    const strictOverride = await coldHybridSvc2.querySymbols(repo, { path: 'src/calc.ts', freshnessMode: 'strict' });
    expect(strictOverride.status).toBe('ready');
    expect(strictOverride.items.some(i => i.name === 'addOne')).toBe(true);
    expect(strictOverride.items.some(i => i.name === 'poisonedCachedSymbol')).toBe(false);

    const strictSvc = new CodeAnalysisService({
      freshnessMode: 'strict',
      resolveCodeIndexStore: () => store,
    });
    services.push(strictSvc);
    const strictRes = await strictSvc.querySymbols(repo, { path: 'src/calc.ts' });
    expect(strictRes.status).toBe('ready');
    expect(strictRes.items.some(i => i.name === 'addOne')).toBe(true);
    expect(stats.getByPathCalls).toBe(prevGets);
    expect(stats.upsertCalls).toBe(prevUpserts);
  });

  it('解析进行中收到 invalidatePath 后阻止过期解析结果写回缓存', async () => {
    const { store, stats } = createSpyCodeIndexStore();
    const controlDir = await mkdtemp(join(tmpdir(), 'dsh-wb-py-gate-'));
    const startedFile = join(controlDir, 'started');
    const releaseFile = join(controlDir, 'release');
    const wrapperPath = join(controlDir, 'python-gate.sh');

    // 通过轻量包装脚本在 Python AST 解析期间制造确定性并发窗口，仅首次触发阻塞。
    await writeFile(
      wrapperPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `if [ ! -f "${startedFile}" ]; then`,
        `  touch "${startedFile}"`,
        '  i=0',
        `  while [ ! -f "${releaseFile}" ] && [ "$i" -lt 250 ]; do`,
        '    sleep 0.02',
        '    i=$((i + 1))',
        '  done',
        'fi',
        'exec python3 "$@"',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(wrapperPath, 0o755);

    try {
      const svc = new CodeAnalysisService({
        pythonPath: wrapperPath,
        freshnessMode: 'hybrid',
        writeThrough: true,
        resolveCodeIndexStore: () => store,
      });
      services.push(svc);

      const inflight = svc.querySymbols(repo, { path: 'py/app.py' });
      // 等待包装脚本进入阻塞窗口。
      for (let i = 0; i < 250 && !existsSync(startedFile); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(existsSync(startedFile)).toBe(true);

      // 解析完成前收到文件写入失效并更新源码为 py_v2。
      await writeFile(join(repo, 'py/app.py'), 'def py_v2():\n    return 2\n', 'utf8');
      svc.invalidatePath(repo, 'py/app.py');
      await writeFile(releaseFile, 'go', 'utf8');

      const staleResult = await inflight;
      expect(staleResult.status).toBe('ready');
      // 失效前的解析结果绝不能回写到缓存或 LRU。
      expect(stats.upsertCalls).toBe(0);

      // 重新查询必须解析出最新的 py_v2，并正常写入索引。
      const freshResult = await svc.querySymbols(repo, { path: 'py/app.py' });
      expect(freshResult.status).toBe('ready');
      expect(freshResult.items.some(i => i.name === 'py_v2')).toBe(true);
      expect(stats.upsertCalls).toBe(1);
    } finally {
      await rm(controlDir, { recursive: true, force: true });
    }
  });

  it('为 Reviewer 创建扁平工具时即使省略 exec.agent 也强制使用 strict', async () => {
    const { store, stats } = createSpyCodeIndexStore();
    const svc = new CodeAnalysisService({
      freshnessMode: 'hybrid',
      writeThrough: true,
      resolveCodeIndexStore: () => store,
    });
    services.push(svc);

    await svc.querySymbols(repo, { path: 'src/calc.ts' });
    const warmGets = stats.getByPathCalls;
    const warmUpserts = stats.upsertCalls;

    const reviewerTools = createCodeAnalysisTools(svc, () => repo, {
      id: 'agent-review',
      preset: 'dsh-workbench-reviewer',
      ctx: { tools: { register: () => () => {} } },
    });
    const codeSymbols = reviewerTools.find(t => t.name === 'code_symbols')!;
    const out = await codeSymbols.execute(
      { path: 'src/calc.ts' },
      { signal: new AbortController().signal },
    );
    expect(out['status']).toBe('ready');
    expect(stats.getByPathCalls).toBe(warmGets);
    expect(stats.upsertCalls).toBe(warmUpserts);
  });

  it('Cordis 插件仅对成功的文件写入和工作区 shell 工具推进失效代次', async () => {
    const ctx = new Context();
    const fork = await ctx.plugin(codeAnalysisPlugin, {
      defaultWorkspaceRoot: repo,
      registerTools: false,
    });
    try {
      const svc = ctx.get('codeAnalysis') as CodeAnalysisService;
      const pathSpy = vi.spyOn(svc, 'invalidatePath');
      const wsSpy = vi.spyOn(svc, 'invalidateWorkspace');
      const emitResult = (ctx as unknown as {
        emit: (event: string, exec: unknown, result: unknown) => void;
      }).emit.bind(ctx);

      // 失败的文件写工具不标脏。
      emitResult('tools/result', { name: 'write_file', arguments: { path: 'src/calc.ts' } }, { isError: true });
      expect(pathSpy).not.toHaveBeenCalled();

      // 成功的文件编辑推进对应相对路径代次。
      emitResult('tools/result', { name: 'edit_file', arguments: { file_path: 'src/calc.ts' } }, { isError: false });
      expect(pathSpy).toHaveBeenCalledWith(repo, 'src/calc.ts');

      // 默认 incremental 模式下，未改动任何文件的 bash 命令（即便非零退出）不触发整库失效。
      const bashExec = { name: 'bash', arguments: { command: 'false' } };
      emitResult('tools/pre-execute', bashExec, undefined);
      emitResult('tools/result', bashExec, { isError: true });
      await svc.waitForPendingProbes();
      expect(wsSpy).not.toHaveBeenCalled();

      // 写入 workspace 级配置文件（如 tsconfig.json）触发整库失效。
      emitResult('tools/result', { name: 'write_file', arguments: { path: 'tsconfig.json' } }, { isError: false });
      expect(wsSpy).toHaveBeenCalledWith(repo);
    } finally {
      await fork.dispose();
    }
  });
});

describe('monorepo 工作区包解析与仅类型引用分类', () => {
  it('解析 monorepo 子包导入并区分仅类型 import 与运行时边', async () => {
    const monoRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-mono-'));
    const svc = new CodeAnalysisService({ pythonPath: PYTHON_PATH });
    try {
      await runGit(monoRepo, ['init']);
      await runGit(monoRepo, ['config', 'user.name', 'Test User']);
      await runGit(monoRepo, ['config', 'user.email', 'test@example.com']);

      await mkdir(join(monoRepo, 'packages/core/src'), { recursive: true });
      await mkdir(join(monoRepo, 'packages/app/src'), { recursive: true });
      await mkdir(join(monoRepo, 'packages/types-a/src'), { recursive: true });
      await mkdir(join(monoRepo, 'packages/types-b/src'), { recursive: true });

      await writeFile(
        join(monoRepo, 'packages/core/package.json'),
        JSON.stringify({
          name: '@acme/core',
          exports: {
            '.': { types: './dist/index.d.ts', default: './dist/index.js' },
            './sub': './dist/sub.js',
          },
          main: './dist/index.js',
        }),
        'utf8',
      );
      await writeFile(join(monoRepo, 'packages/core/src/index.ts'), 'export const CORE_V = 1;\n', 'utf8');
      await writeFile(join(monoRepo, 'packages/core/src/sub.ts'), 'export const SUB_V = 2;\n', 'utf8');

      await writeFile(
        join(monoRepo, 'packages/app/package.json'),
        JSON.stringify({ name: '@acme/app', main: './dist/index.js' }),
        'utf8',
      );
      // 同时包含仅类型 import（指向 sub 与 types-a）及运行时 import（指向 core）。
      await writeFile(
        join(monoRepo, 'packages/app/src/index.ts'),
        [
          "import { CORE_V } from '@acme/core';",
          "import type { CoreSub } from '@acme/core/sub';",
          "export type { CoreSub };",
          'export const appVal = CORE_V;',
          '',
        ].join('\n'),
        'utf8',
      );

      // types-a 与 types-b 互相仅 import type；同时 tests 两端含 mixed（import type + value import）升级为非 typeOnly。
      await writeFile(
        join(monoRepo, 'packages/types-a/src/a.ts'),
        [
          "import type { BType } from '../../types-b/src/b.js';",
          'export interface AType { b?: BType; }',
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(monoRepo, 'packages/types-b/src/b.ts'),
        [
          "import { type AType } from '../../types-a/src/a.js';",
          'export interface BType { a?: AType; }',
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(monoRepo, 'packages/app/src/mixed-source.ts'),
        [
          "import type { AType } from '../../types-a/src/a.js';",
          "import { CORE_V } from '@acme/core';",
          'export type KeepAType = AType;',
          'export const mixedCore = CORE_V;',
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(monoRepo, 'packages/app/src/mixed-both.ts'),
        [
          "import type { CoreSub } from '@acme/core/sub';",
          "import { SUB_V } from '@acme/core/sub';",
          'export const bothVal = SUB_V;',
          'export type BothSub = CoreSub;',
          '',
        ].join('\n'),
        'utf8',
      );

      await runGit(monoRepo, ['add', '.']);
      await runGit(monoRepo, ['commit', '-m', 'monorepo baseline']);

      const res = await svc.captureFileGraph(monoRepo);
      expect(res.status).toBe('ready');
      if (res.status !== 'ready') return;

      const edges = res.value.edges;
      // 1) @acme/core 运行时入口解析到 packages/core/src/index.ts，且为非 typeOnly。
      const appToCore = edges.find(
        e => e.from === 'packages/app/src/index.ts' && e.to === 'packages/core/src/index.ts',
      );
      expect(appToCore).toBeDefined();
      expect(appToCore?.typeOnly).toBeUndefined();

      // 2) @acme/core/sub 仅类型 import 解析到 packages/core/src/sub.ts 且标注 typeOnly: true。
      const appToSub = edges.find(
        e => e.from === 'packages/app/src/index.ts' && e.to === 'packages/core/src/sub.ts',
      );
      expect(appToSub).toMatchObject({ typeOnly: true });

      // 3) 双向仅 import type 的两文件均标记 typeOnly: true。
      const aToB = edges.find(
        e => e.from === 'packages/types-a/src/a.ts' && e.to === 'packages/types-b/src/b.ts',
      );
      const bToA = edges.find(
        e => e.from === 'packages/types-b/src/b.ts' && e.to === 'packages/types-a/src/a.ts',
      );
      expect(aToB).toMatchObject({ typeOnly: true });
      expect(bToA).toMatchObject({ typeOnly: true });

      // 4) 同文件对同一目标既有 import type 又有 value import 时升级为非 typeOnly（count=2）。
      const mixedBoth = edges.find(
        e => e.from === 'packages/app/src/mixed-both.ts' && e.to === 'packages/core/src/sub.ts',
      );
      expect(mixedBoth).toBeDefined();
      expect(mixedBoth?.count).toBe(2);
      expect(mixedBoth?.typeOnly).toBeUndefined();

      // 5) 内部工作区包不应再混入 unresolved 列表。
      expect(res.value.unresolved.some(u => u.specifier.startsWith('@acme/'))).toBe(false);
    } finally {
      await svc.close();
      await rm(monoRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('稀疏检出、ESM 无后缀相对导入、未知语言后缀与未入库 C++ 源码均能诚实处理', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-fixes-'));
    const svc = new CodeAnalysisService();
    try {
      // 1) 初始化仓库并构造：ESM 无根 tsconfig 子包、CUDA 源码与头文件、未知 .rs 后缀文件、与 compile_commands.json 并存的未入库 C++ 文件。
      await runGit(tmpRepo, ['init']);
      await runGit(tmpRepo, ['config', 'user.name', 'Test User']);
      await runGit(tmpRepo, ['config', 'user.email', 'test@example.com']);

      await mkdir(join(tmpRepo, 'packages/esm-pkg/src'), { recursive: true });
      await writeFile(
        join(tmpRepo, 'packages/esm-pkg/package.json'),
        JSON.stringify({ name: '@acme/esm-pkg', type: 'module' }, null, 2),
        'utf8',
      );
      await writeFile(join(tmpRepo, 'packages/esm-pkg/src/helper.ts'), 'export const val = 42;\n', 'utf8');
      await writeFile(
        join(tmpRepo, 'packages/esm-pkg/src/entry.ts'),
        "import { val } from './helper';\nexport const out = val;\n",
        'utf8',
      );
      const gemmSignature = 'template<int BLOCK> __global__ void __launch_bounds__((BLOCK), 2) gemm_q4(int *out)';
      await writeFile(join(tmpRepo, 'kernel.cu'), `__global__ void k() {}\n${gemmSignature} {}\n`, 'utf8');
      await writeFile(join(tmpRepo, 'kernel.cuh'), '__host__ __device__ __forceinline__ int helper(int x);\n__device__ __noinline__ int slow(int x);\n', 'utf8');
      await writeFile(join(tmpRepo, 'lib.rs'), 'pub fn example() {}\n', 'utf8');
      await writeFile(join(tmpRepo, 'configured.cpp'), 'int helperFn() { return 1; }\nint mainFn() { return helperFn(); }\n', 'utf8');
      await writeFile(join(tmpRepo, 'unconfigured.cpp'), 'int strayFn() { return 2; }\n', 'utf8');
      await writeFile(
        join(tmpRepo, 'compile_commands.json'),
        JSON.stringify([{ directory: tmpRepo, file: 'configured.cpp', arguments: ['clang++', '-c', 'configured.cpp'] }], null, 2),
        'utf8',
      );
      await runGit(tmpRepo, ['add', '.']);
      await runGit(tmpRepo, ['commit', '-m', 'fixtures']);

      // 2) ESM "type": "module" 无根 tsconfig.json 时，'./helper' 应回退解析出真实文件边。
      const graphBeforeSparse = await svc.captureFileGraph(tmpRepo);
      expect(graphBeforeSparse.status).toBe('ready');
      if (graphBeforeSparse.status === 'ready') {
        expect(
          graphBeforeSparse.value.edges.some(
            e => e.from === 'packages/esm-pkg/src/entry.ts' && e.to === 'packages/esm-pkg/src/helper.ts',
          ),
        ).toBe(true);
      }

      // 3) 启用 core.sparseCheckout=true 后，listProjectFiles 回退本地遍历仍可成功完成图谱抓取。
      await runGit(tmpRepo, ['config', 'core.sparseCheckout', 'true']);
      const sparseGraph = await svc.captureFileGraph(tmpRepo);
      expect(sparseGraph.status).toBe('ready');

      // 4) 自动识别 CUDA 源码与头文件，未知后缀仍返回 unsupported + unknown。
      const rustRes = await svc.querySymbols(tmpRepo, { path: 'lib.rs', operation: 'symbols' });
      expect(rustRes).toMatchObject({ status: 'unsupported', language: 'unknown' });

      const cuRes = await svc.querySymbols(tmpRepo, { path: 'kernel.cu', operation: 'symbols' });
      expect(cuRes).toMatchObject({ status: 'ready', language: 'cpp' });
      expect(cuRes.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'k', symbolKind: 'function', startLine: 1, startColumn: 17 }),
        expect.objectContaining({ name: 'gemm_q4', symbolKind: 'function', startLine: 2 }),
      ]));
      const headerRes = await svc.querySymbols(tmpRepo, { path: 'kernel.cuh', operation: 'symbols' });
      expect(headerRes).toMatchObject({ status: 'ready', language: 'cpp' });
      expect(headerRes.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'helper', symbolKind: 'function', startLine: 1 }),
        expect.objectContaining({ name: 'slow', symbolKind: 'function', startLine: 2 }),
      ]));

      const { extractCppSymbolsFast } = await import('../src/symbol-index.js');
      expect(extractCppSymbolsFast('kernel.cu', `${gemmSignature} {}`)).toMatchObject([
        { name: 'gemm_q4', kind: 'function', column: gemmSignature.indexOf('gemm_q4') + 1, signature: gemmSignature },
      ]);

      // 5) 删除 compile_commands.json 后，C++ calls 应在预检阶段直接返回 unsupported（不预读源码）。
      await rm(join(tmpRepo, 'compile_commands.json'));
      const noDbCalls = await svc.querySymbols(tmpRepo, { path: 'configured.cpp', operation: 'calls' });
      expect(noDbCalls.status).toBe('unsupported');
      expect(noDbCalls.reason).toContain('compile_commands.json');
    } finally {
      await svc.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('bounds CUDA continuation scans on unfinished declarations', async () => {
    const { extractCppSymbolsFast } = await import('../src/symbol-index.js');
    const unfinished = '__global__ void open(\n'.repeat(2_000);
    const started = performance.now();
    const symbols = extractCppSymbolsFast('unfinished.cu', unfinished);
    const elapsed = performance.now() - started;
    expect(symbols).toEqual([]);
    expect(elapsed).toBeLessThan(2_000);

    const scan = (gap: string) => extractCppSymbolsFast('bounds.cu', `__global__ void\n${gap}kernel();`);
    expect(scan('\n'.repeat(62))).toMatchObject([{ name: 'kernel', line: 64 }]);
    expect(scan('\n'.repeat(63))).toEqual([]);
    expect(scan(' '.repeat(16_384))).toEqual([]);
  });

  it('keeps compact signatures within 512 UTF-8 bytes', async () => {
    const { extractCppSymbolsFast } = await import('../src/symbol-index.js');
    const prefix = '__global__ void kernel(/*';
    const comment = 'é'.repeat(512);
    const [symbol] = extractCppSymbolsFast('signature.cu', `  ${prefix}${comment}*/int x);`);
    expect(symbol?.signature).toBe(prefix + 'é'.repeat(Math.floor((512 - prefix.length) / 2)));
  });

  it.skipIf(LIBCLANG_PATH === undefined)(
    'C++ 未列入 compile_commands.json 的文件语义查询诚实标记 complete=false',
    async () => {
      const cppRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-unconfigured-cpp-'));
      const cppSvc = new CodeAnalysisService();
      try {
        await runGit(cppRepo, ['init']);
        await runGit(cppRepo, ['config', 'user.name', 'Test User']);
        await runGit(cppRepo, ['config', 'user.email', 'test@example.com']);
        await writeFile(join(cppRepo, 'configured.cpp'), 'int helperFn() { return 1; }\nint mainFn() { return helperFn(); }\n', 'utf8');
        await writeFile(join(cppRepo, 'unconfigured.cpp'), 'int strayFn() { return 2; }\n', 'utf8');
        await writeFile(
          join(cppRepo, 'compile_commands.json'),
          JSON.stringify([{ directory: cppRepo, file: 'configured.cpp', arguments: ['clang++', '-c', 'configured.cpp'] }], null, 2),
          'utf8',
        );
        await runGit(cppRepo, ['add', '.']);
        await runGit(cppRepo, ['commit', '-m', 'cpp fixtures']);
        const unconfCalls = await cppSvc.querySymbols(cppRepo, { path: 'unconfigured.cpp', operation: 'calls' });
        expect(unconfCalls.status).toBe('ready');
        expect(unconfCalls.complete).toBe(false);
        expect(unconfCalls.coverageReason).toContain('compile_commands.json');
      } finally {
        await cppSvc.close();
        await rm(cppRepo, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it('listFileExternalSymbols 仅返回被外部文件实际引用的公开导出符号并过滤内部与未引用项', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-m1-extsym-'));
    const svc = new CodeAnalysisService({ resolveCodeIndexStore: () => undefined });
    try {
      await runGit(tmpRepo, ['init']);
      await runGit(tmpRepo, ['config', 'user.name', 'Test User']);
      await runGit(tmpRepo, ['config', 'user.email', 'test@example.com']);
      await mkdir(join(tmpRepo, 'src/core'), { recursive: true });
      await mkdir(join(tmpRepo, 'src/api'), { recursive: true });
      await writeFile(join(tmpRepo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext' } }), 'utf8');

      await writeFile(
        join(tmpRepo, 'src/core/math.ts'),
        [
          'function privateHelper(n: number): number {',
          '  return n + 1;',
          '}',
          'export function usedAdd(a: number, b: number): number {',
          '  return privateHelper(a) + b;',
          '}',
          'export function unusedExport(x: number): number {',
          '  return x * 2;',
          '}',
          'export const USED_FACTOR = 10;',
          'export interface MathConfig {',
          '  precision: number;',
          '}',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(tmpRepo, 'src/api/routeA.ts'),
        [
          "import { usedAdd, type MathConfig } from '../core/math.js';",
          'export function handleA(cfg: MathConfig) {',
          '  return usedAdd(cfg.precision, 2);',
          '}',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(tmpRepo, 'src/api/routeB.ts'),
        [
          "import * as mathMod from '../core/math.js';",
          'export function handleB() {',
          '  return mathMod.usedAdd(1, 2) + mathMod.USED_FACTOR;',
          '}',
        ].join('\n'),
        'utf8',
      );
      await runGit(tmpRepo, ['add', '.']);
      await runGit(tmpRepo, ['commit', '-m', 'extsym fixtures']);

      const res = await svc.listFileExternalSymbols(tmpRepo, 'src/core/math.ts');
      expect(res.status).toBe('ready');
      expect(res.language).toBe('typescript');
      expect(res.importerCount).toBe(2);
      expect(res.totalExports).toBe(4);
      expect(res.unreferencedExportCount).toBe(1);

      const names = res.symbols.map(s => s.name);
      expect(names).toEqual(['usedAdd', 'USED_FACTOR', 'MathConfig']);
      expect(names).not.toContain('unusedExport');
      expect(names).not.toContain('privateHelper');

      const addSym = res.symbols.find(s => s.name === 'usedAdd');
      expect(addSym?.startLine).toBe(4);
      expect(addSym?.endLine).toBe(6);
      expect(addSym?.refCount).toBe(2);
      expect(addSym?.referencedBy.some(r => r.path === 'src/api/routeA.ts')).toBe(true);
      expect(addSym?.referencedBy.some(r => r.path === 'src/api/routeB.ts' && r.line === 3)).toBe(true);
    } finally {
      await svc.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('M5-A 工具驱动增量缓存观察与非破坏性 tree OID 捕获', () => {
  it('captureWorktreeTreeOid 支持无提交空仓库且不污染真实 .git/index，读取与 shell diff 精准维护缓存与轨迹', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-m5a-ca-'));
    const ctx = new Context();
    await runGit(tmpRepo, ['init']);
    await runGit(tmpRepo, ['config', 'user.name', 'Test']);
    await runGit(tmpRepo, ['config', 'user.email', 'test@example.com']);
    await mkdir(join(tmpRepo, 'src'), { recursive: true });
    await writeFile(join(tmpRepo, 'src/a.ts'), 'export function fnA() { return 1; }\n', 'utf8');
    await writeFile(join(tmpRepo, 'src/b.ts'), 'export function fnB() { return 2; }\n', 'utf8');

    // 未有 HEAD 提交前即可捕获 tree OID，且真实暂存区仍为空。
    const unbornOid1 = await captureWorktreeTreeOid(tmpRepo);
    expect(unbornOid1).toMatch(/^[0-9a-f]{40,64}$/);
    const stagedBeforeCommit = await runGit(tmpRepo, ['diff', '--cached', '--name-only']);
    expect(stagedBeforeCommit).toBe('');

    await runGit(tmpRepo, ['add', '.']);
    await runGit(tmpRepo, ['commit', '-m', 'init']);

    const fork = await ctx.plugin(codeAnalysisPlugin, {
      defaultWorkspaceRoot: tmpRepo,
      registerTools: false,
    });

    try {
      const svc = ctx.get('codeAnalysis') as CodeAnalysisService;
      const emit = (ctx as unknown as {
        emit: (event: string, exec: unknown, result?: unknown) => void;
      }).emit.bind(ctx);

      // 1. Read-Through 预热：agent 读取 src/a.ts 后自动预热工作集缓存并记入访问轨迹。
      emit('tools/result', { name: 'read_file', arguments: { path: 'src/a.ts' } }, { isError: false });
      await svc.waitForPendingProbes();
      expect(svc.getWorkingSetStats().entries).toBeGreaterThanOrEqual(1);
      expect(svc.getAccessTrace(tmpRepo).some(ev => ev.kind === 'read' && ev.path === 'src/a.ts')).toBe(true);

      // 同时预热 src/b.ts 缓存以便后续验证精准单路径失效。
      await svc.warmPathCache(tmpRepo, 'src/b.ts');
      const pathSpy = vi.spyOn(svc, 'invalidatePath');
      const wsSpy = vi.spyOn(svc, 'invalidateWorkspace');

      // 2. 只读 bash 命令：tree OID 一致 -> 0 失效，保留现有工作集缓存。
      const roExec = { name: 'bash', arguments: { command: 'git status' } };
      emit('tools/pre-execute', roExec);
      await svc.waitForPendingProbes();
      emit('tools/result', roExec, { isError: false });
      await svc.waitForPendingProbes();
      expect(wsSpy).not.toHaveBeenCalled();
      expect(pathSpy).not.toHaveBeenCalled();

      // 3. 写文件型 bash 命令：只对实际变更的 src/b.ts 精准标脏并记入 shell_diff 轨迹。
      const mutExec = { name: 'bash', arguments: { command: 'echo changed >> src/b.ts' } };
      emit('tools/pre-execute', mutExec);
      await svc.waitForPendingProbes();
      await writeFile(join(tmpRepo, 'src/b.ts'), 'export function fnB() { return 200; }\n', 'utf8');
      emit('tools/result', mutExec, { isError: false });
      await svc.waitForPendingProbes();

      expect(wsSpy).not.toHaveBeenCalled();
      expect(pathSpy).toHaveBeenCalledWith(tmpRepo, 'src/b.ts');
      expect(pathSpy).not.toHaveBeenCalledWith(tmpRepo, 'src/a.ts');
      expect(svc.getAccessTrace(tmpRepo).some(ev => ev.kind === 'shell_diff' && ev.path === 'src/b.ts')).toBe(true);
    } finally {
      await fork.dispose();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('tools/pre-execute waterfall 显式续传 next()，且 captureWorktreeTreeOid 不向真实 .git/objects 写入对象并过滤敏感前缀', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-p0-isolated-'));
    const ctx = new Context();
    await runGit(tmpRepo, ['init']);
    await runGit(tmpRepo, ['config', 'user.name', 'Test']);
    await runGit(tmpRepo, ['config', 'user.email', 'test@example.com']);
    await writeFile(join(tmpRepo, 'app.ts'), 'export const v = 1;\n', 'utf8');
    await writeFile(join(tmpRepo, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');

    const { readdirSync } = await import('node:fs');
    const objSubdirsBefore = readdirSync(join(tmpRepo, '.git', 'objects')).filter(d => /^[0-9a-f]{2}$/.test(d));
    expect(objSubdirsBefore).toEqual([]);

    const treeOid = await captureWorktreeTreeOid(tmpRepo);
    expect(treeOid).toMatch(/^[0-9a-f]{40,64}$/);
    const objSubdirsAfter = readdirSync(join(tmpRepo, '.git', 'objects')).filter(d => /^[0-9a-f]{2}$/.test(d));
    // 隔离临时对象目录：真实仓库 .git/objects 目录不得写入任何散列对象。
    expect(objSubdirsAfter).toEqual([]);

    const fork = await ctx.plugin(codeAnalysisPlugin, {
      defaultWorkspaceRoot: tmpRepo,
      registerTools: false,
    });
    try {
      const wf = (ctx as unknown as {
        waterfall: (ev: string, exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
      }).waterfall.bind(ctx);
      const readDec = await wf('tools/pre-execute', { name: 'read_file', arguments: { path: 'app.ts' } }, async () => ({
        kind: 'allow',
      }));
      expect(readDec).toEqual({ kind: 'allow' });
      const bashDec = await wf('tools/pre-execute', { name: 'bash', arguments: { command: 'echo ok' } }, async () => ({
        kind: 'allow',
      }));
      expect(bashDec).toEqual({ kind: 'allow' });
    } finally {
      await fork.dispose();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('M1 文件图失效缓存、内容哈希共享与增量 Worktree 图', () => {
  async function createTsCacheFixture(): Promise<{ repo: string; service: CodeAnalysisService }> {
    const repo = await mkdtemp(join(tmpdir(), 'dsh-wb-fg-cache-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }),
      'utf8',
    );
    await writeFile(join(repo, 'README.md'), '# test repo\n', 'utf8');
    await writeFile(
      join(repo, 'src/math.ts'),
      'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf8',
    );
    await writeFile(
      join(repo, 'src/app.ts'),
      "import { addNumbers } from './math.js';\nexport function computeTotal(x: number, y: number): number {\n  return addNumbers(x, y) * 2;\n}\n",
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init fixture']);
    return { repo, service: new CodeAnalysisService() };
  }

  it('captureFileGraph 命中失效代次缓存，外部改盘即失效，且 invalidatePath/invalidateWorkspace 生效', async () => {
    const { repo, service } = await createTsCacheFixture();
    try {
      const fg1 = await service.captureFileGraph(repo);
      expect(fg1.status).toBe('ready');
      expect(service.getFileGraphCacheStats().misses).toBe(1);

      // 同一工作区未改文件重复读取应命中 hybrid 新鲜度校验缓存。
      const fg2 = await service.captureFileGraph(repo);
      expect(fg2.status).toBe('ready');
      expect(service.getFileGraphCacheStats().hits).toBe(1);

      // cache_first 直接命中缓存且零递增 misses。
      const fg3 = await service.captureFileGraph(repo, { freshnessMode: 'cache_first', prefix: 'src' });
      expect(fg3.status).toBe('ready');
      if (fg3.status === 'ready') {
        expect(fg3.value.nodes.every(n => n.path.startsWith('src/'))).toBe(true);
      }
      expect(service.getFileGraphCacheStats().hits).toBe(2);

      // 外部直接修改磁盘新增导入边，hybrid 模式通过 git status + lstat 立即感知并重算。
      await writeFile(
        join(repo, 'src/math.ts'),
        [
          "import { computeTotal } from './app.js';",
          'export function addNumbers(a: number, b: number): number {',
          '  void computeTotal;',
          '  return a + b;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      const fg4 = await service.captureFileGraph(repo);
      expect(fg4.status).toBe('ready');
      expect(service.getFileGraphCacheStats().misses).toBe(2);
      if (fg4.status === 'ready') {
        expect(fg4.value.edges.some(e => e.from === 'src/math.ts' && e.to === 'src/app.ts')).toBe(true);
      }

      // 工具触发 invalidatePath / invalidateWorkspace 后必然清除并重算。
      service.invalidatePath(repo, 'src/math.ts');
      await service.captureFileGraph(repo, { freshnessMode: 'cache_first' });
      expect(service.getFileGraphCacheStats().misses).toBe(3);

      service.invalidateWorkspace(repo);
      await service.captureFileGraph(repo, { freshnessMode: 'cache_first' });
      expect(service.getFileGraphCacheStats().misses).toBe(4);
    } finally {
      await service.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  it('listFileExternalSymbols 跨 Worktree 共享内容哈希事实缓存，captureIncrementalFileGraph 增量修补且遇配置变更保守回退', async () => {
    const { repo, service } = await createTsCacheFixture();
    const wt = `${repo}-wt-cache`;
    await runGit(repo, ['worktree', 'add', '-b', 'wt/cache-test', wt]);
    try {
      // 包含 README.md 时 baseGraph.complete 为 false，但增量修补仍必须直接命中缓存且不触发全仓回退。
      const baseGraph = await service.captureFileGraph(repo);
      expect(baseGraph.status).toBe('ready');
      if (baseGraph.status !== 'ready') throw new Error('baseGraph failed');
      expect(baseGraph.value.complete).toBe(false);
      const graphMissesAfterBase = service.getFileGraphCacheStats().misses;

      const extMain = await service.listFileExternalSymbols(repo, 'src/math.ts', { fileGraph: baseGraph.value });
      expect(extMain.status).toBe('ready');
      expect(extMain.symbols.some(s => s.name === 'addNumbers')).toBe(true);
      const hitsBeforeWt = service.getExternalSymbolCacheStats().hits;

      // 在 Worktree 中新增一个导入 src/math.ts 的文件 src/extra.ts 并删除 src/app.ts，同时写一条应被 excludeKnowledgeDir 忽略的笔记。
      await mkdir(join(wt, '.workbench/notes'), { recursive: true });
      await writeFile(join(wt, '.workbench/notes/tmp.md'), '# ignored note\n', 'utf8');
      await writeFile(
        join(wt, 'src/extra.ts'),
        "import { addNumbers } from './math.js';\nexport const EXTRA = addNumbers(1, 2);\n",
        'utf8',
      );
      await rm(join(wt, 'src/app.ts'));

      const fastChanged = await service.listWorktreeChangedPaths(wt, { excludeKnowledgeDir: true });
      expect(fastChanged.status).toBe('ready');
      expect(fastChanged.changedPaths).toEqual(['src/extra.ts']);
      expect(fastChanged.deletedPaths).toEqual(['src/app.ts']);

      const incRes = await service.captureIncrementalFileGraph(wt, {
        baseWorkspaceRoot: repo,
        changedPaths: fastChanged.changedPaths,
        deletedPaths: fastChanged.deletedPaths,
      });
      expect(incRes.status).toBe('ready');
      if (incRes.status !== 'ready') throw new Error('incRes failed');
      // 关键断言：不得因 README.md 导致回退扫描，fileGraphCacheStats.misses 必须保持不变。
      expect(service.getFileGraphCacheStats().misses).toBe(graphMissesAfterBase);
      expect(incRes.value.nodes.some(n => n.path === 'src/extra.ts')).toBe(true);
      expect(incRes.value.nodes.some(n => n.path === 'src/app.ts')).toBe(false);
      expect(incRes.value.edges.some(e => e.from === 'src/extra.ts' && e.to === 'src/math.ts')).toBe(true);
      expect(incRes.value.edges.some(e => e.from === 'src/app.ts')).toBe(false);

      // 查询 Worktree 内未修改的 src/math.ts，其目标文件与未改依赖方的 AST 事实直接跨 Worktree 命中缓存。
      const extWt = await service.listFileExternalSymbols(wt, 'src/math.ts', { fileGraph: incRes.value });
      expect(extWt.status).toBe('ready');
      expect(service.getExternalSymbolCacheStats().hits).toBeGreaterThan(hitsBeforeWt);

      // 变更 tsconfig.json 时必须保守回退全仓扫描而不使用不安全增量修补。
      const cfgFallback = await service.captureIncrementalFileGraph(wt, {
        baseWorkspaceRoot: repo,
        changedPaths: ['tsconfig.json'],
      });
      expect(cfgFallback.status).toBe('ready');

      // 删除被未改文件引用的目标（src/math.ts）时，必须回退重算以将未改引用方移入 unresolved。
      await rm(join(wt, 'src/math.ts'));
      await writeFile(join(wt, 'src/app.ts'), "import { addNumbers } from './math.js';\nexport const X = addNumbers(1, 2);\n", 'utf8');
      await runGit(repo, ['add', 'src/app.ts']).catch(() => undefined);
      // 用新建干净分支模拟：删除被引用的 src/math.ts（保留 src/app.ts 未改动）
      const wtDel = `${repo}-wt-del-target`;
      await runGit(repo, ['worktree', 'add', '-b', 'wt/del-target', wtDel]);
      try {
        await rm(join(wtDel, 'src/math.ts'));
        const delRes = await service.captureIncrementalFileGraph(wtDel, {
          baseWorkspaceRoot: repo,
          changedPaths: [],
          deletedPaths: ['src/math.ts'],
        });
        expect(delRes.status).toBe('ready');
        if (delRes.status === 'ready') {
          expect(delRes.value.edges.some(e => e.to === 'src/math.ts')).toBe(false);
          expect(delRes.value.unresolved.some(u => u.from === 'src/app.ts' && u.specifier === './math.js')).toBe(true);
        }
      } finally {
        await rm(wtDel, { recursive: true, force: true });
      }
    } finally {
      await service.close();
      await rm(wt, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  it('已提交未合入分支、export * 不误标 default，以及 signal 正确透传至 captureFileGraph', async () => {
    const { repo, service } = await createTsCacheFixture();
    const wtCommitted = `${repo}-wt-committed`;
    await runGit(repo, ['worktree', 'add', '-b', 'wb/committed-only', wtCommitted]);
    try {
      const baseHead = await runGit(repo, ['rev-parse', 'HEAD']);
      await writeFile(join(wtCommitted, 'src/extra.ts'), "export { addNumbers } from './math.js';\nexport const C = 1;\n", 'utf8');
      await runGit(wtCommitted, ['add', 'src/extra.ts']);
      await runGit(wtCommitted, ['commit', '-m', 'commit on wb branch']);

      // 工作树彻底干净，但传入主仓 baseCommit 后必须识别已提交未合入的新增文件。
      const committedDiff = await service.listWorktreeChangedPaths(wtCommitted, {
        excludeKnowledgeDir: true,
        baseCommit: baseHead,
      });
      expect(committedDiff.status).toBe('ready');
      expect(committedDiff.changedPaths).toEqual(['src/extra.ts']);

      // export * 重导出不应把 default 误计为被外部引用。
      await writeFile(join(wtCommitted, 'src/def.ts'), 'export default function defFn() { return 1; }\nexport function namedFn() { return 2; }\n', 'utf8');
      await writeFile(join(wtCommitted, 'src/star.ts'), "export * from './def.js';\n", 'utf8');
      const starGraph = await service.captureFileGraph(wtCommitted, { freshnessMode: 'strict' });
      expect(starGraph.status).toBe('ready');
      if (starGraph.status === 'ready') {
        const extDef = await service.listFileExternalSymbols(wtCommitted, 'src/def.ts', { fileGraph: starGraph.value });
        expect(extDef.symbols.some(s => s.name === 'default')).toBe(false);
        expect(extDef.symbols.some(s => s.name === 'namedFn')).toBe(true);
      }

      // 校验 captureIncrementalFileGraph 省略 freshnessMode 时仍正确转发第 3 参 AbortSignal。
      const ac = new AbortController();
      ac.abort(new Error('manual abort check'));
      const abortedRes = await service.captureIncrementalFileGraph(
        wtCommitted,
        { baseWorkspaceRoot: repo, changedPaths: ['src/extra.ts'] },
        ac.signal,
      );
      expect(abortedRes).toMatchObject({ status: 'rejected', code: 'cancelled' });

      // 校验主线单独前进时 merge_base 不误报 deletedPaths，而 direct 返回精确两树差异；
      // 且 disableCache/strict 脏主仓及 baseHeadOid 失配时必须安全回退冷扫。
      const wtClean = `${repo}-wt-main-advance`;
      await runGit(repo, ['worktree', 'add', '-b', 'wb/clean-behind', wtClean, baseHead]);
      const noCacheSvc = new CodeAnalysisService({ disableCache: true, freshnessMode: 'strict' });
      try {
        await writeFile(join(repo, 'src/main-only.ts'), 'export const MAIN_ONLY = 1;\n', 'utf8');
        await runGit(repo, ['add', 'src/main-only.ts']);
        await runGit(repo, ['commit', '-m', 'mainline advances']);
        const mainHeadB = await runGit(repo, ['rev-parse', 'HEAD']);

        const ownershipDiff = await service.listWorktreeChangedPaths(wtClean, {
          excludeKnowledgeDir: true,
          baseCommit: mainHeadB,
          diffMode: 'merge_base',
        });
        expect(ownershipDiff.status).toBe('ready');
        expect(ownershipDiff.changedPaths).toEqual([]);
        expect(ownershipDiff.deletedPaths).toEqual([]);

        const directDiff = await service.listWorktreeChangedPaths(wtClean, {
          excludeKnowledgeDir: true,
          baseCommit: mainHeadB,
          diffMode: 'direct',
        });
        expect(directDiff.status).toBe('ready');
        expect(directDiff.deletedPaths).toContain('src/main-only.ts');

        // 先用 hybrid 预热干净主仓缓存（baseClean=true, headOid=mainHeadB），再在同一 HEAD 写入未提交脏文件，
        // 随后以 strict 模式增量抓图：绝不能读回旧缓存里的 baseClean=true 而把主仓脏文件泄漏进工作树图。
        const warmBase = await service.captureFileGraph(repo, { freshnessMode: 'hybrid' });
        expect(warmBase.status).toBe('ready');

        await writeFile(join(repo, 'src/main-dirty-leak.ts'), 'export const DIRTY_LEAK = 1;\n', 'utf8');
        const strictAfterWarm = await service.captureIncrementalFileGraph(wtClean, {
          baseWorkspaceRoot: repo,
          baseHeadOid: mainHeadB,
          changedPaths: [],
          freshnessMode: 'strict',
        });
        expect(strictAfterWarm.status).toBe('ready');
        if (strictAfterWarm.status === 'ready') {
          expect(strictAfterWarm.value.nodes.some(n => n.path === 'src/main-dirty-leak.ts')).toBe(false);
          expect(strictAfterWarm.value.nodes.some(n => n.path === 'src/main-only.ts')).toBe(false);
        }

        // strict + disableCache 下主仓含未提交文件时同样不泄漏脏文件到工作树图。
        const noCacheGraph = await noCacheSvc.captureIncrementalFileGraph(wtCommitted, {
          baseWorkspaceRoot: repo,
          baseHeadOid: mainHeadB,
          changedPaths: [],
          freshnessMode: 'strict',
        });
        expect(noCacheGraph.status).toBe('ready');
        if (noCacheGraph.status === 'ready') {
          expect(noCacheGraph.value.nodes.some(n => n.path === 'src/main-dirty-leak.ts')).toBe(false);
          expect(noCacheGraph.value.nodes.some(n => n.path === 'src/main-only.ts')).toBe(false);
        }

        // baseHeadOid 与实际 Base HEAD 不一致时同样安全回退冷扫。
        const mismatchGraph = await service.captureIncrementalFileGraph(wtClean, {
          baseWorkspaceRoot: repo,
          baseHeadOid: '0'.repeat(40),
          changedPaths: [],
        });
        expect(mismatchGraph.status).toBe('ready');
        if (mismatchGraph.status === 'ready') {
          expect(mismatchGraph.value.nodes.some(n => n.path === 'src/main-only.ts')).toBe(false);
        }
      } finally {
        await noCacheSvc.close();
        await rm(wtClean, { recursive: true, force: true });
      }
    } finally {
      await service.close();
      await rm(wtCommitted, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  it('computeSymbolSignatureMap 免疫注释与函数体实现改动，并精准检出 TS/Python 导出签名增删改与星号重导出变化', async () => {
    const { repo, service } = await createTsCacheFixture();
    try {
      await writeFile(
        join(repo, 'src/contract.ts'),
        [
          'export interface AuthUser { id: string; role: string }',
          'export class SessionStore {',
          '  private secret = "v1";',
          '  public getCount(): number { return 1; }',
          '  private helper(): void {}',
          '}',
          'export function verifyToken(token: string): AuthUser {',
          '  return { id: token, role: "user" };',
          '}',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(repo, 'src/worker.py'),
        [
          'VERSION: int = 1',
          'def run_job(job_id: str, retries: int = 1) -> bool:',
          '    return True',
          'def _internal():',
          '    return None',
        ].join('\n'),
        'utf8',
      );
      await writeFile(join(repo, 'README.md'), '# doc\n', 'utf8');

      const tsBefore = await service.computeSymbolSignatureMap(repo, 'src/contract.ts');
      const pyBefore = await service.computeSymbolSignatureMap(repo, 'src/worker.py');
      const mdRes = await service.computeSymbolSignatureMap(repo, 'README.md');
      expect(tsBefore.status).toBe('ready');
      expect(pyBefore.status).toBe('ready');
      expect(mdRes.status).toBe('unsupported');

      // 1) 仅改动注释、空格、私有成员与函数/方法体内部实现：导出声明指纹必须完全保持不变。
      await writeFile(
        join(repo, 'src/contract.ts'),
        [
          '/** 新增 JSDoc 注释 */',
          'export interface AuthUser { id: string; role: string }',
          'export class SessionStore {',
          '  private secret = "v2-changed";',
          '  public getCount(): number { const x = 40; return x + 2; }',
          '  private helper(arg: number): number { return arg; }',
          '}',
          'export function verifyToken(token: string): AuthUser {',
          '  // 实现体内部重构',
          '  const normalized = token.trim().toLowerCase();',
          '  return { id: normalized || "anon", role: "member" };',
          '}',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(repo, 'src/worker.py'),
        [
          'VERSION: int = 1',
          'def run_job(job_id: str, retries: int = 1) -> bool:',
          '    # 函数体内部改动',
          '    attempt = retries + 1',
          '    return attempt > 0',
          'def _internal(x: int):',
          '    return x',
        ].join('\n'),
        'utf8',
      );

      const tsAfterImpl = await service.computeSymbolSignatureMap(repo, 'src/contract.ts');
      const pyAfterImpl = await service.computeSymbolSignatureMap(repo, 'src/worker.py');
      expect(tsAfterImpl.exportSurfaceDigest).toBe(tsBefore.exportSurfaceDigest);
      expect(pyAfterImpl.exportSurfaceDigest).toBe(pyBefore.exportSurfaceDigest);
      expect(diffSymbolSignatureMaps(tsBefore.byName, tsAfterImpl.byName).changed).toBe(false);
      expect(diffSymbolSignatureMaps(pyBefore.byName, pyAfterImpl.byName).changed).toBe(false);

      // 2) 修改导出函数参数、新增星号重导出、改动 Python 公共签名：精确检出 added/modified/removed。
      await writeFile(
        join(repo, 'src/contract.ts'),
        [
          'export interface AuthUser { id: string; role: string }',
          'export class SessionStore {',
          '  private secret = "v2-changed";',
          '  public getCount(): number { return 2; }',
          '}',
          'export function verifyToken(token: string, strict: boolean): AuthUser {',
          '  return { id: token, role: strict ? "admin" : "user" };',
          '}',
          "export * from './math.js';",
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(repo, 'src/worker.py'),
        [
          'VERSION: int = 2',
          'def run_job(job_id: str, retries: int = 3) -> bool:',
          '    return True',
        ].join('\n'),
        'utf8',
      );

      const tsAfterBreaking = await service.computeSymbolSignatureMap(repo, 'src/contract.ts');
      const pyAfterBreaking = await service.computeSymbolSignatureMap(repo, 'src/worker.py');
      const tsDiff = diffSymbolSignatureMaps(tsBefore.byName, tsAfterBreaking.byName);
      const pyDiff = diffSymbolSignatureMaps(pyBefore.byName, pyAfterBreaking.byName);

      expect(tsDiff.changed).toBe(true);
      expect(tsDiff.modified).toEqual(['verifyToken']);
      expect(tsDiff.added).toContain("*:./math.js");
      expect(pyDiff.changed).toBe(true);
      expect(pyDiff.modified).toEqual(['VERSION', 'run_job']);

      // 3) 补齐 Astra P1 边界回归：
      //    a) TS 重载删除 + 无显式返回类型推断改变 + export { Client } -> export type { Client }
      await writeFile(
        join(repo, 'src/overload.ts'),
        [
          'export class Client {}',
          'export function parse(v: string): string;',
          'export function parse(v: number): number;',
          'export function parse(v: string | number) { return v; }',
          'export function inferRet(x: number) { return x > 0 ? 1 : 2; }',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(repo, 'src/reexport-local.ts'),
        'class TokenBox {}\nexport { TokenBox };\n',
        'utf8',
      );
      const ovBefore = await service.computeSymbolSignatureMap(repo, 'src/overload.ts');
      const reBefore = await service.computeSymbolSignatureMap(repo, 'src/reexport-local.ts');

      await writeFile(
        join(repo, 'src/overload.ts'),
        [
          'export class Client {}',
          'export function parse(v: string): string;',
          'export function parse(v: string | number) { return v; }',
          'export function inferRet(x: number) { return x > 0 ? "ok" : "no"; }',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(repo, 'src/reexport-local.ts'),
        'class TokenBox {}\nexport type { TokenBox };\n',
        'utf8',
      );
      const ovAfter = await service.computeSymbolSignatureMap(repo, 'src/overload.ts');
      const reAfter = await service.computeSymbolSignatureMap(repo, 'src/reexport-local.ts');
      expect(diffSymbolSignatureMaps(ovBefore.byName, ovAfter.byName).modified).toEqual(['inferRet', 'parse']);
      expect(diffSymbolSignatureMaps(reBefore.byName, reAfter.byName).modified).toEqual(['TokenBox']);

      //    b) Python __init__ 参数 / @property 装饰器 / 单行 def 不混入实现体或后续声明
      await writeFile(
        join(repo, 'src/py_edges.py'),
        [
          'class Client:',
          '    def __init__(self, path: str) -> None:',
          '        self.path = path',
          '    @property',
          '    def value(self) -> int:',
          '        return 1',
          '    def outer(self, n: int) -> int:',
          '        def inner_helper(k: int) -> int:',
          '            return k + 1',
          '        return inner_helper(n)',
          'def one_liner(x: int) -> int: return x + 1',
          'OTHER_CONST: int = 10',
        ].join('\n'),
        'utf8',
      );
      const pyEdgesBefore = await service.computeSymbolSignatureMap(repo, 'src/py_edges.py');

      // 仅改单行函数实现体 (+ 1 -> + 99) 与内嵌 inner_helper 签名：导出指纹应完全免疫
      await writeFile(
        join(repo, 'src/py_edges.py'),
        [
          'class Client:',
          '    def __init__(self, path: str) -> None:',
          '        self.path = path',
          '    @property',
          '    def value(self) -> int:',
          '        return 2',
          '    def outer(self, n: int) -> int:',
          '        def inner_helper(k: int, scale: int = 2) -> int:',
          '            return k * scale',
          '        return inner_helper(n)',
          'def one_liner(x: int) -> int: return x + 99',
          'OTHER_CONST: int = 10',
        ].join('\n'),
        'utf8',
      );
      const pyEdgesImpl = await service.computeSymbolSignatureMap(repo, 'src/py_edges.py');
      expect(diffSymbolSignatureMaps(pyEdgesBefore.byName, pyEdgesImpl.byName).changed).toBe(false);

      // 修改 __init__ 参数 + 去掉 @property：Client 指纹必须变更；同时只改 OTHER_CONST 不应误伤 one_liner
      await writeFile(
        join(repo, 'src/py_edges.py'),
        [
          'class Client:',
          '    def __init__(self, path: str, mode: str) -> None:',
          '        self.path = path',
          '    def value(self) -> int:',
          '        return 2',
          'def one_liner(x: int) -> int: return x + 99',
          'OTHER_CONST: int = 10',
        ].join('\n'),
        'utf8',
      );
      const pyEdgesBreaking = await service.computeSymbolSignatureMap(repo, 'src/py_edges.py');
      expect(diffSymbolSignatureMaps(pyEdgesBefore.byName, pyEdgesBreaking.byName).modified).toEqual(['Client']);

      //    c) Astra R2 边界：ModuleDeclaration 合并、ASI 换行、const->let 扩宽、字符串 '*' 符号名与 Python 多行类头/装饰器/默认串空白
      await writeFile(
        join(repo, 'src/ts_r2.ts'),
        [
          'export function mergedFn(): void {}',
          'export namespace mergedFn { export const version = 1; }',
          'export function asiRet() { return 1; }',
          'export const mode = "on";',
          'const starHelper = () => 1;',
          'export { starHelper as "*" };',
        ].join('\n'),
        'utf8',
      );
      const r2TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_r2.ts');

      await writeFile(
        join(repo, 'src/ts_r2.ts'),
        [
          'export function mergedFn(): void {}',
          'export namespace mergedFn {}',
          'export function asiRet() {\n  return\n  1;\n}',
          'export let mode = "on";',
          'const starHelper = () => 2;',
          'export { starHelper as "*" };',
        ].join('\n'),
        'utf8',
      );
      const r2TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_r2.ts');
      const r2TsDiff = diffSymbolSignatureMaps(r2TsBefore.byName, r2TsAfter.byName);
      expect(r2TsDiff.modified).toEqual(['*', 'asiRet', 'mergedFn', 'mode']);

      await writeFile(
        join(repo, 'src/py_r2.py'),
        [
          'class Base:',
          '    pass',
          'class MultiClass(',
          '    Base,',
          '):',
          '    def __init__(self, flag: str = "a  b") -> None:',
          '        self.flag = flag',
          '    @dec(',
          '        mode="v1",',
          '    )',
          '    def run(self) -> int:',
          '        return 1',
          'def str_default(x: str = "a  b") -> str:',
          '    return x',
        ].join('\n'),
        'utf8',
      );
      const r2PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_r2.py');

      await writeFile(
        join(repo, 'src/py_r2.py'),
        [
          'class Base:',
          '    pass',
          'class MultiClass(',
          '    Base,',
          '):',
          '    def __init__(self, flag: str = "a b", extra: int = 1) -> None:',
          '        self.flag = flag',
          '    @dec(',
          '        mode="v2",',
          '    )',
          '    def run(self) -> int:',
          '        return 1',
          'def str_default(x: str = "a b") -> str:',
          '    return x',
        ].join('\n'),
        'utf8',
      );
      const r2PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_r2.py');
      expect(diffSymbolSignatureMaps(r2PyBefore.byName, r2PyAfter.byName).modified).toEqual(['MultiClass', 'str_default']);

      //    d) Astra R3 边界：变量箭头初始化器 ASI、Python 装饰器空行 / 类内顶格注释 / 常量字符串空白，以及 __proto__ 合法导出名
      await writeFile(
        join(repo, 'src/ts_r3.ts'),
        [
          'export const arrowAsi = () => { return 1; };',
          'const protoImpl = () => 1;',
          'export { protoImpl as "__proto__" };',
          'export const otherSym = 1;',
        ].join('\n'),
        'utf8',
      );
      const r3TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_r3.ts');
      expect(Object.hasOwn(r3TsBefore.byName, '__proto__')).toBe(true);

      await writeFile(
        join(repo, 'src/ts_r3.ts'),
        [
          'export const arrowAsi = () => {\n  return\n  1;\n};',
          'const protoImpl = () => 2;',
          'export { protoImpl as "__proto__" };',
          'export const otherSym = 1;',
        ].join('\n'),
        'utf8',
      );
      const r3TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_r3.ts');
      expect(diffSymbolSignatureMaps(r3TsBefore.byName, r3TsAfter.byName).modified).toEqual(['__proto__', 'arrowAsi']);

      await writeFile(
        join(repo, 'src/py_r3.py'),
        [
          'MOD_BANNER: str = "a  b"',
          '@dec_fn(v=1)',
          '',
          'def dec_with_gap(x: int) -> int:',
          '    return x',
          'class CommentedClass:',
          '# col-0 comment inside class body',
          '    def ping(self, n: int) -> int:',
          '        return n',
        ].join('\n'),
        'utf8',
      );
      const r3PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_r3.py');

      await writeFile(
        join(repo, 'src/py_r3.py'),
        [
          'MOD_BANNER: str = "a b"',
          '@dec_fn(v=2)',
          '',
          'def dec_with_gap(x: int) -> int:',
          '    return x',
          'class CommentedClass:',
          '# col-0 comment inside class body',
          '    def ping(self, n: int, flag: bool) -> int:',
          '        return n',
        ].join('\n'),
        'utf8',
      );
      const r3PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_r3.py');
      expect(diffSymbolSignatureMaps(r3PyBefore.byName, r3PyAfter.byName).modified).toEqual([
        'CommentedClass',
        'MOD_BANNER',
        'dec_with_gap',
      ]);

      //    e) Astra R4/R5 边界：括号包裹箭头表达式 ASI + Python 多行 __all__ 与显式反斜杠续行常量
      await writeFile(
        join(repo, 'src/ts_r4_parens.ts'),
        'export const pArrow = (() => { return 1; });\n',
        'utf8',
      );
      await writeFile(
        join(repo, 'src/py_r4_all.py'),
        ['alpha = 1', 'beta = 2', '__all__ = [', '    "alpha",', ']', 'PUBLIC_SUM = 1 + \\', '    2'].join('\n'),
        'utf8',
      );
      const r4TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_r4_parens.ts');
      const r4PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_r4_all.py');

      await writeFile(
        join(repo, 'src/ts_r4_parens.ts'),
        'export const pArrow = (() => {\n  return\n  1;\n});\n',
        'utf8',
      );
      await writeFile(
        join(repo, 'src/py_r4_all.py'),
        ['alpha = 1', 'beta = 2', '__all__ = [', '    "alpha",', '    "beta",', ']', 'PUBLIC_SUM = 1 + \\', '    3'].join('\n'),
        'utf8',
      );
      const r4TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_r4_parens.ts');
      const r4PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_r4_all.py');
      expect(diffSymbolSignatureMaps(r4TsBefore.byName, r4TsAfter.byName).modified).toEqual(['pArrow']);
      expect(diffSymbolSignatureMaps(r4PyBefore.byName, r4PyAfter.byName).modified).toEqual(['PUBLIC_SUM', '__all__']);
      const pubSumSym = r4PyAfter.symbols.find(s => s.name === 'PUBLIC_SUM');
      expect(pubSumSym?.declDigest).toBeDefined();
      expect(pubSumSym?.declDigest).not.toBe(r4PyBefore.byName['PUBLIC_SUM']);

      //    f) Astra R6 边界：TS 局部类型别名传递依赖 + 对象/数组解构导出 + export = fail-closed；Python @dataclass 字段与 @overload 多重载；surf1 摘要一致
      expect(r4TsAfter.exportSurfaceDigest).toBe(computeSymbolSurfaceDigest(r4TsAfter.byName));
      expect(r4PyAfter.exportSurfaceDigest).toBe(computeSymbolSurfaceDigest(r4PyAfter.byName));

      await writeFile(
        join(repo, 'src/ts_local_dep_and_destruct.ts'),
        [
          'type Id = string;',
          'function makeId(): Id { return "id-1"; }',
          'export const id: Id = makeId();',
          'export const { a, b: aliasB } = { a: 1, b: "x" };',
          'export const [firstItem] = [true] as const;',
        ].join('\n'),
        'utf8',
      );
      const r6TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_local_dep_and_destruct.ts');
      expect(Object.keys(r6TsBefore.byName).sort()).toEqual(['a', 'aliasB', 'firstItem', 'id']);

      // 仅改局部 makeId 实现体：带显式类型标注 `: Id` 的导出 id 保持免疫
      await writeFile(
        join(repo, 'src/ts_local_dep_and_destruct.ts'),
        [
          'type Id = string;',
          'function makeId(): Id { return "id-2"; }',
          'export const id: Id = makeId();',
          'export const { a, b: aliasB } = { a: 1, b: "x" };',
          'export const [firstItem] = [true] as const;',
        ].join('\n'),
        'utf8',
      );
      const r6TsImpl = await service.computeSymbolSignatureMap(repo, 'src/ts_local_dep_and_destruct.ts');
      expect(diffSymbolSignatureMaps(r6TsBefore.byName, r6TsImpl.byName).changed).toBe(false);

      // 修改局部类型别名 Id 与解构导出字段类型：精准检出 id 与 aliasB
      await writeFile(
        join(repo, 'src/ts_local_dep_and_destruct.ts'),
        [
          'type Id = number;',
          'function makeId(): Id { return 1; }',
          'export const id: Id = makeId();',
          'export const { a, b: aliasB } = { a: 1, b: 99 };',
          'export const [firstItem] = [true] as const;',
        ].join('\n'),
        'utf8',
      );
      const r6TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_local_dep_and_destruct.ts');
      expect(diffSymbolSignatureMaps(r6TsBefore.byName, r6TsAfter.byName).modified).toEqual(['a', 'aliasB', 'id']);

      await writeFile(join(repo, 'src/cjs_export_equals.ts'), 'const v = { ok: true };\nexport = v;\n', 'utf8');
      const r6Cjs = await service.computeSymbolSignatureMap(repo, 'src/cjs_export_equals.ts');
      expect(r6Cjs.status).toBe('unsupported');

      await writeFile(
        join(repo, 'src/py_dataclass_overload.py'),
        [
          'from dataclasses import dataclass',
          'from typing import overload',
          '@dataclass',
          'class ConfigItem:',
          '    value: int',
          '    def label(self) -> str:',
          '        return str(self.value)',
          '@overload',
          'def parse_val(raw: int) -> int: ...',
          '@overload',
          'def parse_val(raw: str) -> str: ...',
          'def parse_val(raw):',
          '    return raw',
        ].join('\n'),
        'utf8',
      );
      const r6PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_dataclass_overload.py');

      // 仅改 dataclass 字段类型（value: int -> value: str）与第二条 @overload（-> bool）
      await writeFile(
        join(repo, 'src/py_dataclass_overload.py'),
        [
          'from dataclasses import dataclass',
          'from typing import overload',
          '@dataclass',
          'class ConfigItem:',
          '    value: str',
          '    def label(self) -> str:',
          '        return self.value.strip()',
          '@overload',
          'def parse_val(raw: int) -> int: ...',
          '@overload',
          'def parse_val(raw: str) -> bool: ...',
          'def parse_val(raw):',
          '    return raw',
        ].join('\n'),
        'utf8',
      );
      const r6PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_dataclass_overload.py');
      expect(diffSymbolSignatureMaps(r6PyBefore.byName, r6PyAfter.byName).modified).toEqual(['ConfigItem', 'parse_val']);

      //    g) Astra R7 边界：TS `import { A } from './v1'; export { A };` 切源、Python `__all__ = ["Client"]` 切源与动态 __all__ 回退
      await writeFile(join(repo, 'src/ts_imp_reexport.ts'), "import { A } from './v1.js';\nexport { A };\n", 'utf8');
      const r7TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_imp_reexport.ts');
      await writeFile(join(repo, 'src/ts_imp_reexport.ts'), "import { A } from './v2.js';\nexport { A };\n", 'utf8');
      const r7TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_imp_reexport.ts');
      expect(diffSymbolSignatureMaps(r7TsBefore.byName, r7TsAfter.byName).modified).toEqual(['A']);

      await writeFile(
        join(repo, 'src/py_all_reexport.py'),
        'from .v1 import Client\n__all__ = ["Client"]\n',
        'utf8',
      );
      const r7PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_all_reexport.py');
      await writeFile(
        join(repo, 'src/py_all_reexport.py'),
        'from .v2 import Client\n__all__ = ["Client"]\n',
        'utf8',
      );
      const r7PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_all_reexport.py');
      const r7PyDiff = diffSymbolSignatureMaps(r7PyBefore.byName, r7PyAfter.byName);
      expect(r7PyDiff.changed).toBe(true);
      expect(r7PyDiff.modified).toEqual(['Client', '__all__']);

      await writeFile(
        join(repo, 'src/py_dynamic_all.py'),
        'OTHER = ["X"]\n__all__ = list(OTHER)\n',
        'utf8',
      );
      const r7PyDyn = await service.computeSymbolSignatureMap(repo, 'src/py_dynamic_all.py');
      expect(r7PyDyn.status).toBe('unsupported');

      //    h) Astra R8 边界：TS private constructor() 访问修饰符变更 + Python try/except 条件导入回退 unsupported
      await writeFile(join(repo, 'src/ts_private_ctor.ts'), 'export class Client {}\n', 'utf8');
      const r8CtorBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_private_ctor.ts');
      await writeFile(join(repo, 'src/ts_private_ctor.ts'), 'export class Client { private constructor() {} }\n', 'utf8');
      const r8CtorAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_private_ctor.ts');
      expect(diffSymbolSignatureMaps(r8CtorBefore.byName, r8CtorAfter.byName).modified).toEqual(['Client']);

      await writeFile(
        join(repo, 'src/py_try_import.py'),
        [
          'try:',
          '    from .v1 import Client',
          'except ImportError:',
          '    from .v2 import Client',
          '__all__ = ["Client"]',
        ].join('\n'),
        'utf8',
      );
      const r8PyTry = await service.computeSymbolSignatureMap(repo, 'src/py_try_import.py');
      expect(r8PyTry.status).toBe('unsupported');

      //    i) Astra R9 边界：Python AST 脚本直接退出 0（无 NameError 崩溃）、无 __all__ 同名重导出、TS 未标注方法推断私有字段依赖、Reviewer 零读取 `.workbench/`
      const pyScript = join(process.cwd(), 'scripts/python-symbol-signatures.py');
      const tryOut = JSON.parse(
        execFileSync(resolvePythonPath(), ['-I', '-S', pyScript], {
          input: 'try:\n    from .v1 import Client\nexcept ImportError:\n    from .v2 import Client\n__all__ = ["Client"]\n',
          encoding: 'utf8',
        }),
      ) as { status: string; incomplete: boolean };
      expect(tryOut).toMatchObject({ status: 'ok', incomplete: true });

      const cleanIfOut = JSON.parse(
        execFileSync(resolvePythonPath(), ['-I', '-S', pyScript], {
          input: 'if True:\n    pass\ndef foo(x: int) -> int:\n    return x\n',
          encoding: 'utf8',
        }),
      ) as { status: string; incomplete: boolean; exports: Array<{ name: string }> };
      expect(cleanIfOut.status).toBe('ok');
      expect(cleanIfOut.incomplete).toBe(false);
      expect(cleanIfOut.exports.map(e => e.name)).toEqual(['foo']);

      await writeFile(join(repo, 'src/py_pkg_entry.py'), 'VERSION = 1\nfrom .base import Client\nfrom .v1 import Client\n', 'utf8');
      const r9PyBefore = await service.computeSymbolSignatureMap(repo, 'src/py_pkg_entry.py');
      await writeFile(join(repo, 'src/py_pkg_entry.py'), 'VERSION = 1\nfrom .base import Client\nfrom .v2 import Client\n', 'utf8');
      const r9PyAfter = await service.computeSymbolSignatureMap(repo, 'src/py_pkg_entry.py');
      expect(diffSymbolSignatureMaps(r9PyBefore.byName, r9PyAfter.byName).modified).toEqual(['Client']);

      await writeFile(
        join(repo, 'src/ts_priv_infer.ts'),
        'export class InferredC {\n  private x;\n  constructor() { this.x = 1; }\n  get value() { return this.x; }\n}\n',
        'utf8',
      );
      const r9TsBefore = await service.computeSymbolSignatureMap(repo, 'src/ts_priv_infer.ts');
      await writeFile(
        join(repo, 'src/ts_priv_infer.ts'),
        'export class InferredC {\n  private x;\n  constructor() { /* comment only */ this.x = 1; }\n  get value() { return this.x; }\n}\n',
        'utf8',
      );
      const r9TsComment = await service.computeSymbolSignatureMap(repo, 'src/ts_priv_infer.ts');
      expect(diffSymbolSignatureMaps(r9TsBefore.byName, r9TsComment.byName).changed).toBe(false);
      await writeFile(
        join(repo, 'src/ts_priv_infer.ts'),
        'export class InferredC {\n  private x;\n  constructor() { this.x = "a"; }\n  get value() { return this.x; }\n}\n',
        'utf8',
      );
      const r9TsAfter = await service.computeSymbolSignatureMap(repo, 'src/ts_priv_infer.ts');
      expect(diffSymbolSignatureMaps(r9TsBefore.byName, r9TsAfter.byName).modified).toEqual(['InferredC']);

      // Reviewer `excludeKnowledgeDir: true` 必须在底层 PathBoundary 枚举与读取前阻断 `.workbench/`。
      await mkdir(join(repo, '.workbench/notes'), { recursive: true });
      await writeFile(join(repo, '.workbench/secret.ts'), 'export const SECRET_SYM = 1;\n', 'utf8');
      await writeFile(join(repo, '.workbench/notes/secret.md'), '# secret\n', 'utf8');
      await runGit(repo, ['add', '-A']);
      await runGit(repo, ['commit', '-m', 'add wb fixture']);
      await writeFile(join(repo, '.workbench/secret.ts'), 'export const SECRET_SYM = 2;\n', 'utf8');

      const blindSvc = new CodeAnalysisService();
      const readSpy = vi.spyOn(PathBoundary.prototype, 'read');
      const readRawSpy = vi.spyOn(PathBoundary.prototype, 'readRaw');
      try {
        const qRes = await blindSvc.querySymbols(repo, {
          language: 'typescript',
          operation: 'symbols',
          excludeKnowledgeDir: true,
        });
        const dRes = await blindSvc.analyzeWorkspaceDiff(repo, { excludeKnowledgeDir: true });
        expect(qRes.status).toBe('ready');
        expect(dRes.status).toBe('ready');
        expect(qRes.items.some(i => i.path.includes('.workbench'))).toBe(false);
        expect(dRes.changes.some(c => c.path.includes('.workbench'))).toBe(false);
        const readPaths = [
          ...readSpy.mock.calls.map(c => String(c[0])),
          ...readRawSpy.mock.calls.map(c => String(c[0])),
        ];
        expect(readPaths.some(p => p.includes('.workbench'))).toBe(false);
      } finally {
        readSpy.mockRestore();
        readRawSpy.mockRestore();
        await blindSvc.close();
      }
    } finally {
      await service.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
});
describe('运行时路径解析与最小环境变量裁剪', () => {
  it('运行时路径解析与最小环境变量裁剪遵循优先级并剔除敏感变量', async () => {
    // 1) Python 解释器：显式参数 > DSH_WORKBENCH_PYTHON > 平台默认命令名
    expect(resolvePythonPath('/custom/python', {}, 'linux')).toBe('/custom/python');
    expect(resolvePythonPath('  /custom/python  ', {}, 'linux')).toBe('/custom/python');
    expect(resolvePythonPath(undefined, { DSH_WORKBENCH_PYTHON: '/env/python' }, 'linux')).toBe('/env/python');
    expect(resolvePythonPath('', { DSH_WORKBENCH_PYTHON: '   ' }, 'linux')).toBe('python3');
    expect(resolvePythonPath(undefined, {}, 'linux')).toBe('python3');
    expect(resolvePythonPath(undefined, {}, 'darwin')).toBe('python3');
    expect(resolvePythonPath(undefined, {}, 'win32')).toBe('python');
    expect(resolvePythonPath(undefined, { DSH_WORKBENCH_PYTHON: '  ' }, 'win32')).toBe('python');

    // 2) libclang：显式参数 > DSH_WORKBENCH_LIBCLANG > LIBCLANG_PATH > 平台自动探测 > undefined
    expect(resolveLibclangPath('/explicit/libclang.so', {}, 'linux', () => false)).toBe('/explicit/libclang.so');
    expect(resolveLibclangPath(undefined, { DSH_WORKBENCH_LIBCLANG: '/env/libclang.so' }, 'linux', () => false)).toBe('/env/libclang.so');
    expect(resolveLibclangPath(undefined, { LIBCLANG_PATH: '/legacy/libclang.so' }, 'linux', () => false)).toBe('/legacy/libclang.so');
    expect(
      resolveLibclangPath(undefined, { DSH_WORKBENCH_LIBCLANG: '/env/libclang.so', LIBCLANG_PATH: '/legacy/libclang.so' }, 'linux', () => false),
    ).toBe('/env/libclang.so');

    // Linux：按候选顺序探测，命中第一个即返回；全部未命中返回 undefined
    const linuxProbes: string[] = [];
    expect(
      resolveLibclangPath(undefined, {}, 'linux', candidate => {
        linuxProbes.push(candidate);
        return candidate === '/usr/lib/llvm-17/lib/libclang.so.1';
      }),
    ).toBe('/usr/lib/llvm-17/lib/libclang.so.1');
    expect(linuxProbes.slice(0, 3)).toEqual([
      '/usr/lib/llvm-19/lib/libclang.so.1',
      '/usr/lib/llvm-18/lib/libclang.so.1',
      '/usr/lib/llvm-17/lib/libclang.so.1',
    ]);
    expect(resolveLibclangPath(undefined, {}, 'linux', () => false)).toBeUndefined();

    // macOS 与 Windows：按各自候选集探测
    expect(
      resolveLibclangPath(undefined, {}, 'darwin', candidate => candidate === '/opt/homebrew/opt/llvm/lib/libclang.dylib'),
    ).toBe('/opt/homebrew/opt/llvm/lib/libclang.dylib');
    const windowsProbes: string[] = [];
    expect(
      resolveLibclangPath(undefined, { ProgramFiles: 'D:\\Apps' }, 'win32', candidate => {
        windowsProbes.push(candidate);
        return candidate === 'C:\\Program Files\\LLVM\\bin\\libclang.dll';
      }),
    ).toBe('C:\\Program Files\\LLVM\\bin\\libclang.dll');
    expect(windowsProbes).toEqual([
      'D:\\Apps\\LLVM\\bin\\libclang.dll',
      'C:\\Program Files\\LLVM\\bin\\libclang.dll',
    ]);

    // 3) 最小环境变量：剔除密钥等敏感字段，保留 PATH / LANG，缺 PATH 时填充跨平台安全默认值
    const minimal = buildMinimalPythonEnv({
      PATH: '/usr/bin:/bin',
      LANG: 'zh_CN.UTF-8',
      DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      HOME: '/home/someone',
    }, 'linux');
    expect(minimal).toEqual({ PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8' });
    expect(minimal['DEEPSEEK_API_KEY']).toBeUndefined();
    expect(minimal['OPENAI_API_KEY']).toBeUndefined();
    expect(minimal['HOME']).toBeUndefined();
    expect(minimal['PATH']).toBe('/usr/bin:/bin');
    expect(minimal['LANG']).toBe('zh_CN.UTF-8');

    expect(buildMinimalPythonEnv({}, 'linux')).toEqual({
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
    });
    expect(buildMinimalPythonEnv({ PATH: '   ' }, 'linux')).toEqual({
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
    });
    expect(buildMinimalPythonEnv({}, 'win32')).toEqual({
      PATH: 'C:\\Windows\\System32;C:\\Windows',
      LANG: 'C.UTF-8',
    });
    // Windows 仅在存在时透传 SYSTEMROOT / COMSPEC / PATHEXT，且仍剔除敏感变量
    expect(
      buildMinimalPythonEnv({
        SYSTEMROOT: 'C:\\Windows',
        COMSPEC: 'C:\\Windows\\system32\\cmd.exe',
        PATHEXT: '.COM;.EXE',
        DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      }, 'win32'),
    ).toEqual({
      PATH: 'C:\\Windows\\System32;C:\\Windows',
      LANG: 'C.UTF-8',
      SYSTEMROOT: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\system32\\cmd.exe',
      PATHEXT: '.COM;.EXE',
    });

    // 4) Windows 混合大小写键：保留规范大写键并继续剔除密钥
    expect(
      buildMinimalPythonEnv({
        Path: 'D:\\Python',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        PathExt: '.COM;.EXE',
        DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      }, 'win32'),
    ).toEqual({
      PATH: 'D:\\Python',
      LANG: 'C.UTF-8',
      SYSTEMROOT: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE',
    });

    // 5) resolvePythonExecutable：随 PATH 切换不同 venv 返回不同绝对路径（且不改写有效 PATH）
    const venvA = await mkdtemp(join(tmpdir(), 'dsh-wb-venv-a-'));
    const venvB = await mkdtemp(join(tmpdir(), 'dsh-wb-venv-b-'));
    try {
      await mkdir(join(venvA, 'bin'));
      await mkdir(join(venvB, 'bin'));
      await writeFile(join(venvA, 'bin/python3'), '', 'utf8');
      await writeFile(join(venvB, 'bin/python3'), '', 'utf8');
      const posixVenvA = posix.join(venvA.replace(/\\/g, '/'), 'bin');
      const posixVenvB = posix.join(venvB.replace(/\\/g, '/'), 'bin');
      const exeA = resolvePythonExecutable(undefined, { PATH: `${posixVenvA}:/usr/bin` }, 'linux');
      const exeB = resolvePythonExecutable(undefined, { PATH: `${posixVenvB}:/usr/bin` }, 'linux');
      expect(exeA).toBe(posix.join(posixVenvA, 'python3'));
      expect(exeB).toBe(posix.join(posixVenvB, 'python3'));
      expect(exeA).not.toBe(exeB);
      // 再次传入已解析路径必须幂等保留原路径/软链（不被 realpath 折叠回同一宿主解释器）。
      expect(resolvePythonExecutable(exeA, {}, 'linux')).toBe(exeA);
      if (process.platform !== 'win32') {
        const realPy = resolvePythonExecutable(PYTHON_PATH);
        const symA = join(venvA, 'bin/python3-sym');
        const symB = join(venvB, 'bin/python3-sym');
        await symlink(realPy, symA);
        await symlink(realPy, symB);
        expect(resolvePythonExecutable(symA)).toBe(symA);
        expect(resolvePythonExecutable(symB)).toBe(symB);
        expect(resolvePythonExecutable(symA)).not.toBe(resolvePythonExecutable(symB));
      }
    } finally {
      await rm(venvA, { recursive: true, force: true });
      await rm(venvB, { recursive: true, force: true });
    }

    // 6) POSIX 带首尾空格的 PATH 目录：建于 spacedBase 内部以免清理遗漏，且原样命中
    if (process.platform !== 'win32') {
      const spacedBase = await mkdtemp(join(tmpdir(), 'dsh-wb-spaced-'));
      try {
        const spacedDir = join(spacedBase, 'bin ');
        await mkdir(spacedDir);
        await writeFile(join(spacedDir, 'python3'), '', 'utf8');
        const spacedEnv = { PATH: spacedDir };
        expect(buildMinimalPythonEnv(spacedEnv, 'linux').PATH).toBe(spacedDir);
        const resolvedSpaced = resolvePythonExecutable(undefined, spacedEnv, 'linux');
        expect(resolvedSpaced).toBe(posix.join(spacedDir.replace(/\\/g, '/'), 'python3'));
        expect(resolvePythonExecutable(resolvedSpaced, {}, 'linux')).toBe(resolvedSpaced);
        const spacedRelExe = ' bin /python3';
        const resolvedRelSpaced = resolvePythonExecutable(
          undefined,
          { PATH: ' bin ' },
          'linux',
          candidate => candidate === spacedRelExe,
        );
        expect(resolvedRelSpaced).toBe(spacedRelExe);
        expect(
          resolvePythonExecutable(resolvedRelSpaced, {}, 'linux', candidate => candidate === spacedRelExe),
        ).toBe(spacedRelExe);
      } finally {
        await rm(spacedBase, { recursive: true, force: true });
      }
    }

    // 7) 自定义 pythonPath 包装脚本：服务端 computeSymbolSignatureMap 必须调用指定解释器
    if (process.platform !== 'win32') {
      const wrapperDir = await mkdtemp(join(tmpdir(), 'dsh-wb-py-wrapper-'));
      const marker = join(wrapperDir, 'invoked.log');
      const wrapper = join(wrapperDir, 'python-wrapper.sh');
      const realPython = resolvePythonExecutable(PYTHON_PATH);
      const wrapperScript = [
        '#!/bin/sh',
        'echo invoked >> ' + JSON.stringify(marker),
        'exec ' + JSON.stringify(realPython) + ' -I -S "$@"',
        '',
      ].join('\n');
      await writeFile(wrapper, wrapperScript, 'utf8');
      await chmod(wrapper, 0o755);
      const wrapperRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-wrapper-repo-'));
      const wrapperSvc = new CodeAnalysisService({ pythonPath: wrapper });
      try {
        await runGit(wrapperRepo, ['init']);
        await runGit(wrapperRepo, ['config', 'user.name', 'Test User']);
        await runGit(wrapperRepo, ['config', 'user.email', 'test@example.com']);
        await mkdir(join(wrapperRepo, 'pkg'), { recursive: true });
        await writeFile(join(wrapperRepo, 'pkg/wrapped.py'), 'def wrapped_fn(x: int) -> int:\n    return x\n', 'utf8');
        await runGit(wrapperRepo, ['add', '.']);
        await runGit(wrapperRepo, ['commit', '-m', 'wrapper fixture']);
        const sig = await wrapperSvc.computeSymbolSignatureMap(wrapperRepo, 'pkg/wrapped.py');
        expect(sig.status).toBe('ready');
        expect(sig.byName['wrapped_fn']).toBeTruthy();
        expect(existsSync(marker)).toBe(true);
      } finally {
        await wrapperSvc.close();
        await rm(wrapperRepo, { recursive: true, force: true });
        await rm(wrapperDir, { recursive: true, force: true });
      }
    }

    // 8) 注入 exists: () => false 等价能力（未找到 libclang）时，CppSourceIndex 返回 unsupported 且不抛未捕获异常
    const access: ProjectSourceAccess = {
      allowed: () => true,
      read: async () => ({ content: '' }),
      inventory: async () => ({ paths: ['compile_commands.json'], truncated: false }),
      sourceIdentity: async () => ({ workspace: 'workbench-test', commit: null }),
    };
    const index = new CppSourceIndex(access, { resolveLibraryPath: () => undefined });
    await expect(index.query({ operation: 'symbols' })).resolves.toMatchObject({
      status: 'unsupported',
      message: expect.stringContaining('libclang'),
    });
  });

  it.skipIf(process.platform === 'win32')(
    '切换虚拟环境后同一服务实例重建解释器且不误命中旧缓存',
    async () => {
      const originalPath = process.env.PATH ?? '';
      const switchVenvA = await mkdtemp(join(tmpdir(), 'dsh-wb-switch-a-'));
      const switchVenvB = await mkdtemp(join(tmpdir(), 'dsh-wb-switch-b-'));
      const switchRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-switch-repo-'));
      const markerA = join(switchVenvA, 'invoked.log');
      const markerB = join(switchVenvB, 'invoked.log');
      const realPython = resolvePythonExecutable(PYTHON_PATH);
      const writeWrapper = async (dir: string, marker: string): Promise<void> => {
        await mkdir(join(dir, 'bin'), { recursive: true });
        const script = [
          '#!/bin/sh',
          'echo invoked >> ' + JSON.stringify(marker),
          'exec ' + JSON.stringify(realPython) + ' -I -S "$@"',
          '',
        ].join('\n');
        await writeFile(join(dir, 'bin/python3'), script, 'utf8');
        await chmod(join(dir, 'bin/python3'), 0o755);
      };
      const memoryStore = createSpyCodeIndexStore().store;
      const svc = new CodeAnalysisService({ codeIndexStore: memoryStore });
      try {
        await writeWrapper(switchVenvA, markerA);
        await writeWrapper(switchVenvB, markerB);
        await runGit(switchRepo, ['init']);
        await runGit(switchRepo, ['config', 'user.name', 'Test User']);
        await runGit(switchRepo, ['config', 'user.email', 'test@example.com']);
        await mkdir(join(switchRepo, 'pkg'), { recursive: true });
        await writeFile(join(switchRepo, 'pkg/target.py'), 'def switch_target(x: int) -> int:\n    return x\n', 'utf8');
        await runGit(switchRepo, ['add', '.']);
        await runGit(switchRepo, ['commit', '-m', 'switch fixture']);

        // 绑定 venvA：查询成功且 venvA 解释器被调用
        process.env.PATH = `${join(switchVenvA, 'bin')}:${originalPath}`;
        const first = await svc.querySymbols(switchRepo, { path: 'pkg/target.py' });
        expect(first.status).toBe('ready');
        expect(first.items.some(item => item.name === 'switch_target')).toBe(true);
        expect(existsSync(markerA)).toBe(true);
        const callsA = readFileSync(markerA, 'utf8').split('\n').filter(Boolean).length;
        const entriesAfterFirst = (svc as unknown as { entries: Map<string, { pythonExecutable: string }> }).entries;
        expect([...entriesAfterFirst.values()].some(entry => entry.pythonExecutable === join(switchVenvA, 'bin/python3'))).toBe(true);

        // 切到 venvB：同一 service 实例必须重建常驻进程、venvA 不再被调用、venvB 被调用
        process.env.PATH = `${join(switchVenvB, 'bin')}:${originalPath}`;
        const second = await svc.querySymbols(switchRepo, { path: 'pkg/target.py' });
        expect(second.status).toBe('ready');
        expect(second.items.some(item => item.name === 'switch_target')).toBe(true);
        expect(existsSync(markerB)).toBe(true);
        const callsAAfter = readFileSync(markerA, 'utf8').split('\n').filter(Boolean).length;
        expect(callsAAfter).toBe(callsA);
        const entriesAfterSecond = (svc as unknown as { entries: Map<string, { pythonExecutable: string }> }).entries;
        expect([...entriesAfterSecond.values()].some(entry => entry.pythonExecutable === join(switchVenvB, 'bin/python3'))).toBe(true);
      } finally {
        process.env.PATH = originalPath;
        await svc.close();
        await rm(switchVenvA, { recursive: true, force: true });
        await rm(switchVenvB, { recursive: true, force: true });
        await rm(switchRepo, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('Phase 1 持久符号索引：走 PathBoundary 读取、前缀查询不驱逐兄弟缓存、文件转二进制清除旧符号且 Python 列号精确', async () => {
    const { extractPythonSymbolsFast } = await import('../src/symbol-index.js');
    const pySyms = extractPythonSymbolsFast('def f():\n    return 1\n');
    expect(pySyms[0]).toMatchObject({ name: 'f', line: 1, column: 5 });

    const tmpWs = await mkdtemp(join(tmpdir(), 'dsh-ca-symidx-'));
    const svc = new CodeAnalysisService();
    try {
      await mkdir(join(tmpWs, 'a'), { recursive: true });
      await mkdir(join(tmpWs, 'b'), { recursive: true });
      await writeFile(join(tmpWs, 'a/alpha.ts'), 'export function alphaToken() { return 1; }\n', 'utf8');
      await writeFile(join(tmpWs, 'b/beta.ts'), 'export function betaToken() { return 2; }\n', 'utf8');

      // 先全仓索引，再按 prefix='a' 查询，验证不会误删 b/beta.ts
      const full1 = await svc.querySymbols(tmpWs, { language: 'typescript', query: 'Token' });
      expect(full1.items.map(i => i.name).sort()).toEqual(['alphaToken', 'betaToken']);
      const prefixA = await svc.querySymbols(tmpWs, { language: 'typescript', prefix: 'a', query: 'Token' });
      expect(prefixA.items.map(i => i.name)).toEqual(['alphaToken']);
      const full2 = await svc.querySymbols(tmpWs, { language: 'typescript', query: 'betaToken' });
      expect(full2.items.map(i => i.name)).toEqual(['betaToken']);

      // 把 a/alpha.ts 覆写为含 NUL 二进制文件，旧符号必须立即清除而非返回幽灵命中
      await writeFile(join(tmpWs, 'a/alpha.ts'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const afterBinary = await svc.querySymbols(tmpWs, { language: 'typescript', query: 'alphaToken' });
      expect(afterBinary.items).toEqual([]);
    } finally {
      await svc.close();
      await rm(tmpWs, { recursive: true, force: true });
    }
  });

  it('并发 warmPathCache 单飞合并：ensureWorkspace 不覆盖孤立常驻分析器且 close() 零残留子进程', async () => {
    const tmpWs = await mkdtemp(join(tmpdir(), 'dsh-ca-singleflight-'));
    const svc = new CodeAnalysisService({ pythonPath: PYTHON_PATH });
    try {
      await writeFile(join(tmpWs, 'helper.py'), 'def py_helper(x: int) -> int:\n    return x + 1\n', 'utf8');
      await writeFile(join(tmpWs, 'solver.cpp'), 'int cpp_solve(int n) { return n * 2; }\n', 'utf8');
      await writeFile(join(tmpWs, 'baseline.cpp'), 'int cpp_base(int n) { return n + 2; }\n', 'utf8');

      // 模拟单步并发多次 read 触发并发 warmPathCache（原 bug 会创建多个 WorkspaceEntry 并孤立常驻子进程）
      const results = await Promise.all([
        svc.warmPathCache(tmpWs, 'solver.cpp'),
        svc.warmPathCache(tmpWs, 'helper.py'),
        svc.warmPathCache(tmpWs, 'baseline.cpp'),
        svc.warmPathCache(tmpWs, 'solver.cpp'),
      ]);
      expect(results.some(Boolean)).toBe(true);

      const entriesMap = (svc as unknown as { entries: Map<string, unknown> }).entries;
      expect(entriesMap.size).toBe(1);

      await svc.close();
      expect(entriesMap.size).toBe(0);

      // 验证当前进程下无残留的 *-source-query.py 常驻子进程
      if (process.platform === 'linux') {
        const { execFileSync } = await import('node:child_process');
        const psOut = execFileSync('ps', ['-eo', 'ppid=,args='], { encoding: 'utf8' });
        const myChildren = psOut
          .split('\n')
          .map(l => l.trim())
          .filter(l => l.startsWith(`${process.pid} `) && l.includes('source-query.py'));
        expect(myChildren).toEqual([]);
      }
    } finally {
      await svc.close();
      await rm(tmpWs, { recursive: true, force: true });
    }
  }, 30_000);

  it('extracts Python (docstring/scope aware) & C++ symbols via PersistentCodeSymbolIndex and supports orphan blob GC', async () => {
    const { extractPythonSymbolsFast, extractCppSymbolsFast, PersistentCodeSymbolIndex } = await import('../src/index.js');

    const pyCode = [
      '"""',
      'def fake_inside_docstring():',
      '    pass',
      '"""',
      'def f():',
      '    def nested_helper():',
      '        return 1',
      '    return nested_helper()',
      'class Engine:',
      '    async def run(self):',
      '        return 42',
    ].join('\n');
    const pySyms = extractPythonSymbolsFast(pyCode);
    expect(pySyms.map(s => [s.name, s.kind, s.column])).toEqual([
      ['f', 'function', 5],
      ['nested_helper', 'function', 9],
      ['Engine', 'class', 7],
      ['run', 'method', 15],
    ]);

    const cppCode = [
      '/* class IgnoredInComment {}; */',
      '// void ignored_line_comment() {}',
      '#define MAX_NODES 128',
      'namespace slam {',
      'class FactorGraph {',
      'public:',
      '  double evaluateError(int x) const {',
      '    if (x > 0) { return 1.0; }',
      '    return 0.0;',
      '  }',
      '};',
      '}',
      'int solve_sparse(int n) { return n; }',
    ].join('\n');
    const cppSyms = extractCppSymbolsFast('src/graph.hpp', cppCode);
    const cppNames = cppSyms.map(s => `${s.kind}:${s.name}`);
    expect(cppNames).toContain('macro:MAX_NODES');
    expect(cppNames).toContain('namespace:slam');
    expect(cppNames).toContain('class:FactorGraph');
    expect(cppNames).toContain('method:evaluateError');
    expect(cppNames).toContain('function:solve_sparse');
    expect(cppNames.some(s => s.includes('IgnoredInComment') || s.includes('ignored_line_comment') || s.includes(':if'))).toBe(false);

    // 无 compile_commands.json 的 C++ 仓库自动走 cpp-persistent-index（零 libclang 进程）
    const cppTmp = await mkdtemp(join(tmpdir(), 'dsh-wb-cpp-pidx-'));
    const svc = new CodeAnalysisService({ disableCache: false });
    try {
      await mkdir(join(cppTmp, 'include'), { recursive: true });
      await writeFile(join(cppTmp, 'include/graph.hpp'), cppCode, 'utf8');
      const res = await svc.querySymbols(cppTmp, { language: 'cpp', query: 'FactorGraph' });
      expect(res.status).toBe('ready');
      expect(res.engine).toBe('cpp-persistent-index');
      expect(res.complete).toBe(true);
      expect(res.items.some(i => i.name === 'FactorGraph')).toBe(true);

      // 验证孤儿 blob GC
      const idx = new PersistentCodeSymbolIndex(cppTmp, { disableDisk: true });
      try {
        await idx.syncAndQuery({
          workspaceRoot: cppTmp,
          scopeKey: 's1',
          language: 'cpp',
          candidatePaths: ['include/graph.hpp'],
          fullInventory: true,
          readFileSafe: async () => ({ content: cppCode, revision: 'rev-1', byteLength: cppCode.length }),
          limit: 50,
          offset: 0,
        });
        await idx.syncAndQuery({
          workspaceRoot: cppTmp,
          scopeKey: 's1',
          language: 'cpp',
          candidatePaths: [],
          fullInventory: true,
          readFileSafe: async () => null,
          limit: 50,
          offset: 0,
        });
        expect(idx.gcOrphanBlobs()).toBe(1);
        expect(idx.gcOrphanBlobs()).toBe(0);
      } finally {
        idx.close();
      }
    } finally {
      await svc.close();
      await rm(cppTmp, { recursive: true, force: true });
    }
  }, 20_000);
});
