import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WORKBENCH_SCHEMA_VERSION,
  WorkbenchGraphService,
  ensureWorkbenchSchema,
  wrapDatabaseSync,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('WorkbenchGraphService (SQLite :memory: + FTS5 + gitBlobId + formal diff)', () => {
  let repo: string;
  let db: DatabaseSync;
  let codeAnalysis: CodeAnalysisService;
  let graph: WorkbenchGraphService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-m2-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);

    await mkdir(join(repo, 'src/core'), { recursive: true });
    await mkdir(join(repo, 'src/api'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
      'utf8',
    );
    await writeFile(join(repo, 'src/core/calc.ts'), 'export function add(a: number, b: number): number { return a + b; }\n', 'utf8');
    await writeFile(
      join(repo, 'src/api/handler.ts'),
      "import { add } from '../core/calc.js';\nexport function handle(): number { return add(1, 2); }\n",
      'utf8',
    );

    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    db = new DatabaseSync(':memory:');
    // Simulate shared dsh-superagent orchestrator.sqlite kv table.
    db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
    db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('schema', '11');

    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);

    codeAnalysis = new CodeAnalysisService({ pythonPath: '/usr/bin/python3' });
    graph = new WorkbenchGraphService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
    });
  });

  afterEach(async () => {
    await graph.close();
    await codeAnalysis.close();
    db.close();
    await rm(repo, { recursive: true, force: true });
  });

  it('preserves superagent kv.schema and sets kv.workbench-schema safely', () => {
    const rowSchema = db.prepare('SELECT v FROM kv WHERE k = ?').get('schema') as { v: string };
    const rowWb = db.prepare('SELECT v FROM kv WHERE k = ?').get('workbench-schema') as { v: string };
    expect(rowSchema.v).toBe('11');
    expect(rowWb.v).toBe(String(WORKBENCH_SCHEMA_VERSION));

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workbench_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual(
      expect.arrayContaining([
        'workbench_arch_snapshots',
        'workbench_epics',
        'workbench_gate_runs',
        'workbench_knowledge_files',
        'workbench_notes_fts',
      ]),
    );
  });

  it('tracks clean writes, flags external edits via gitBlobId, ignores .workbench/local, and searches FTS5 trigram', async () => {
    await graph.writeArchitecture(repo, {
      modules: ['core', 'api'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Math utilities',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'HTTP handlers (omitting dependency to test formal diff)',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });

    const recorded = await graph.recordNote(repo, {
      anchor: 'module:core',
      kind: 'pitfall',
      topic: '多语言图谱边界隔离',
      conclusion: 'Always isolate auth-boundary paths from .workbench/local.',
      body: '详细说明：中文三元组索引（多语言图谱）和 auth-boundary 验证必须保持幂等。',
      basisPaths: ['src/core/calc.ts'],
    });
    expect(recorded.status).toBe('recorded');
    expect(await graph.getStaleSummary(repo)).toBeNull();

    // FTS5 trigram search (>= 3 chars CJK & ASCII) and short (< 3 chars LIKE) fallback
    const cjkHit = await graph.find(repo, '多语言图谱', { kind: 'note' });
    expect(cjkHit.hits.length).toBeGreaterThanOrEqual(1);
    expect(cjkHit.hits[0]?.title).toContain('多语言图谱');

    const asciiHit = await graph.find(repo, 'auth-boundary', { kind: 'note' });
    expect(asciiHit.hits.length).toBeGreaterThanOrEqual(1);

    const shortHit = await graph.find(repo, '幂等', { kind: 'note' });
    expect(shortHit.hits.length).toBe(1);

    // Create .workbench/local file (must be ignored) & externally mutate modules/core.json
    await mkdir(join(repo, '.workbench/local'), { recursive: true });
    await writeFile(join(repo, '.workbench/local/scratch.json'), '{"ephemeral":true}\n', 'utf8');
    await writeFile(
      join(repo, '.workbench/modules/core.json'),
      JSON.stringify({
        id: 'core',
        name: 'Core Modified Externally',
        responsibility: 'Math utilities updated externally',
        paths: ['src/core'],
        interfaces: [],
        dependsOn: [],
      }),
      'utf8',
    );

    const report = await graph.reconcile(repo, { trigger: 'run_end' });
    expect(report.staleCount).toBe(1);
    expect(report.stalePaths).toEqual(['.workbench/modules/core.json']);
    const staleSummary = await graph.getStaleSummary(repo);
    expect(staleSummary).toContain('.workbench/modules/core.json');
    expect(staleSummary).toContain('external_edit');

    const localSearch = await graph.find(repo, 'local', { kind: 'file' });
    expect(localSearch.hits.some(h => h.path?.includes('.workbench/local'))).toBe(false);
  }, 20_000);

  it('compares formal catalog against M1 observed graph and persists snapshot', async () => {
    await graph.writeArchitecture(repo, {
      modules: ['core', 'api'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core calc',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API handler',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });

    const diff = await graph.compareArchitecture(repo, { persistSnapshot: true });
    expect(diff.status).toBe('ready');
    expect(diff.snapshotId).toMatch(/^arch_/);
    expect(diff.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'import_undeclared',
          moduleId: 'api',
          path: 'src/api/handler.ts',
          certainty: 'proven',
        }),
      ]),
    );

    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM workbench_arch_snapshots').get() as { cnt: number };
    expect(countRow.cnt).toBe(1);
  }, 20_000);

  it('bootstraps .workbench/ architecture and modules from cold-start captureFileGraph', async () => {
    await mkdir(join(repo, 'packages/alpha/src'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['src/**/*.ts', 'packages/**/*.ts', 'entry.ts'],
      }),
      'utf8',
    );
    await writeFile(
      join(repo, 'packages/alpha/src/index.ts'),
      "import { handle } from '../../../src/api/handler.js';\nexport function runAlpha() { return handle(); }\n",
      'utf8',
    );
    await writeFile(join(repo, 'entry.ts'), "import { add } from './src/core/calc.js';\nexport const v = add(1, 2);\n", 'utf8');

    const result = await graph.bootstrapArchitecture(repo, { maxModules: 20 });
    expect(result.modules).toBe(4);
    expect(result.dependencies).toBe(3);
    expect(result.filesWritten).toEqual(
      expect.arrayContaining([
        '.workbench/architecture.json',
        '.workbench/modules/alpha.json',
        '.workbench/modules/root.json',
        '.workbench/modules/src-api.json',
        '.workbench/modules/src-core.json',
      ]),
    );

    const loaded = await graph.loadArchitecture(repo);
    expect(loaded.status).toBe('ready');
    expect(loaded.modules.map(m => m.id)).toEqual(['alpha', 'root', 'src-api', 'src-core']);
    expect(loaded.modules.find(m => m.id === 'src-api')?.dependsOn).toEqual([
      { to: 'src-core', reason: 'observed import dependency' },
    ]);

    const diffAfter = await graph.compareArchitecture(repo, { persistSnapshot: false });
    expect(diffAfter.findings.filter(f => f.kind === 'import_undeclared')).toHaveLength(0);
    expect(await graph.getStaleSummary(repo)).toBeNull();

    // Verify maxModules cap merges overflow into misc cleanly
    const capped = await graph.bootstrapArchitecture(repo, { maxModules: 2 });
    expect(capped.modules).toBe(2);
    expect(capped.filesWritten).toContain('.workbench/modules/misc.json');
  }, 20_000);
});
