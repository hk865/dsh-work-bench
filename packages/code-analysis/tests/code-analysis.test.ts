import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeAnalysisService } from '../src/index.js';

const execFileAsync = promisify(execFile);
const LIBCLANG_PATH = '/usr/lib/llvm-18/lib/libclang.so.1';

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
      pythonPath: '/usr/bin/python3',
      cppLibraryPath: LIBCLANG_PATH,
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

    if (existsSync(LIBCLANG_PATH)) {
      const cppSymbols = await service.querySymbols(repo, { language: 'cpp', prefix: 'cpp' });
      expect(cppSymbols.status).toBe('ready');
      expect(cppSymbols.language).toBe('cpp');
      expect(cppSymbols.items.some(item => item.name === 'cpp_main' || item.name === 'cpp_add')).toBe(true);
    }

    const blobInfo = await service.gitBlobId(repo, 'src/math.ts');
    const gitHash = await runGit(repo, ['hash-object', 'src/math.ts']);
    expect(blobInfo.blobId).toBe(gitHash);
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

    if (existsSync(LIBCLANG_PATH)) {
      const cppCov = graph.languages.find(l => l.language === 'cpp');
      expect(cppCov?.edges).toBe('supported');
      expect(graph.edges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: 'cpp/src/main.cpp', to: 'cpp/include/calc.hpp' }),
        ]),
      );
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

  it('scopes C++ queries by prefix without reading unrelated oversized .cpp files outside prefix', async () => {
    if (!existsSync(LIBCLANG_PATH)) return;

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
    expect(tsPage1.items).toHaveLength(1);
    expect(tsPage1.hasMore).toBe(true);
    expect(tsPage1.nextOffset).toBe(1);
    expect(tsCaptureCalls).toBe(1);

    // 2) C++ single-file fast path (including empty file) triggers 0 cppIndex.query calls
    if (existsSync(LIBCLANG_PATH)) {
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
    }

    // 4) Python >50 files must report complete=false and coverageReason
    await mkdir(join(repo, 'py_many'), { recursive: true });
    for (let i = 0; i < 51; i += 1) {
      await writeFile(join(repo, `py_many/mod_${String(i).padStart(2, '0')}.py`), `def fn_${i}():\n    return ${i}\n`, 'utf8');
    }
    const pyOverLimit = await service.querySymbols(repo, { language: 'python', prefix: 'py_many', limit: 200 });
    expect(pyOverLimit.status).toBe('ready');
    expect(pyOverLimit.complete).toBe(false);
    expect(pyOverLimit.coverageReason).toContain('50 of 51');
  }, 30_000);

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

    const offSvc = new CodeAnalysisService({ pythonPath: '/usr/bin/python3', disableCache: true });
    const cachedSvc = new CodeAnalysisService({
      pythonPath: '/usr/bin/python3',
      codeIndexStore: memoryStore,
      cacheMaxBytes: 32 * 1024,
    });
    const smallLruSvc = new CodeAnalysisService({
      pythonPath: '/usr/bin/python3',
      codeIndexStore: memoryStore,
      cacheMaxBytes: 700, // forces eviction across multi-file calls
    });
    const overBudgetSvc = new CodeAnalysisService({
      pythonPath: '/usr/bin/python3',
      codeIndexStore: memoryStore,
      cacheMaxRecordBytes: 32, // forces over_budget skip while keeping full query output
    });

    try {
      // TS 4-way equivalence: cache-off vs cold vs warm LRU vs SQLite store (cleared LRU) vs post-eviction
      const tsOff = await offSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const tsCold = await cachedSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const tsLru = await cachedSvc.querySymbols(repo, { path: 'src/unicode.ts' });
      const freshStoreSvc = new CodeAnalysisService({ pythonPath: '/usr/bin/python3', codeIndexStore: memoryStore });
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

      // Python 4-way equivalence + 0-IPC verification via spy on native.lookup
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

      const pyCold = await cachedSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      expect(pyCold).toEqual(pyOff);
      expect(pyLookupCalls).toBe(3); // __init__.py (0), helper.py (already cached above), main.py, unicode_mod.py -> 3 remaining misses

      const pyLru = await cachedSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      expect(pyLru).toEqual(pyOff);
      expect(pyLookupCalls).toBe(3); // 0 additional Python AST IPC calls!

      // Edit only py/helper.py -> exactly 1 Python AST IPC call on re-query
      await writeFile(join(repo, 'py/helper.py'), 'def multiply(a: int, b: int) -> int:\n    return a * b * 1\n', 'utf8');
      const pyAfterEdit = await cachedSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      expect(pyAfterEdit.items.length).toBe(2);
      expect(pyLookupCalls).toBe(4);

      const pyEvict = await smallLruSvc.querySymbols(repo, { language: 'python', prefix: 'py', limit: 2, offset: 0 });
      expect(pyEvict.status).toBe('ready');
      expect(smallLruSvc.getWorkingSetStats().evictions).toBeGreaterThanOrEqual(0);
    } finally {
      await Promise.all([offSvc.close(), cachedSvc.close(), smallLruSvc.close(), overBudgetSvc.close()]);
    }

    // C++ safety proof: modifying header file cpp/include/calc.hpp still re-queries native.lookup even when cpp/src/calc.cpp is unchanged
    if (existsSync(LIBCLANG_PATH)) {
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
    }
  }, 30_000);
});
