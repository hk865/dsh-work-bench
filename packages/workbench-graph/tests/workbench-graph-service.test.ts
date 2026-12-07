import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { CodeAnalysisService, resolvePythonPath, type ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ReconcileScheduler,
  SqlCodeIndexStore,
  WORKBENCH_SCHEMA_VERSION,
  WorkbenchGraphService,
  compareFormalObservedGraphs,
  computeKnowledgeDirFingerprint,
  encodeNoteFile,
  ensureWorkbenchSchema,
  gitHeadHasPath,
  parseGitPorcelainV2Z,
  probeGitStatusV2,
  wrapDatabaseSync,
  type ReconcileReport,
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

    codeAnalysis = new CodeAnalysisService({ pythonPath: resolvePythonPath() });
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

    const logicalTables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workbench_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map(t => t.name);
    expect(logicalTables).toEqual([
      'workbench_arch_snapshots',
      'workbench_code_files',
      'workbench_epics',
      'workbench_gate_runs',
      'workbench_knowledge_files',
      'workbench_notes_fts',
    ]);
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

    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM workbench_arch_snapshots WHERE kind = 'formal_diff'")
      .get() as { cnt: number };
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

  it('migrates v1 schema atomically to v2, preserves kv.schema & verify metadata, and is idempotent with 0 re-open writes', () => {
    const v1Db = new DatabaseSync(':memory:');
    try {
      v1Db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
      v1Db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('schema', '11');
      v1Db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('workbench-schema', '1');
      v1Db.exec(`
        CREATE TABLE workbench_knowledge_files (
          repo_key TEXT NOT NULL,
          line_ref TEXT NOT NULL,
          path TEXT NOT NULL,
          kind TEXT NOT NULL,
          blob_sha TEXT NOT NULL,
          verify_state TEXT,
          verify_reason TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo_key, line_ref, path)
        );
        CREATE VIRTUAL TABLE workbench_notes_fts USING fts5(
          repo_key UNINDEXED,
          note_id UNINDEXED,
          anchor,
          topic,
          conclusion,
          body,
          tokenize = 'trigram'
        );
      `);

      const insertLegacyFile = v1Db.prepare(
        `INSERT INTO workbench_knowledge_files
          (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertLegacyFile.run(
        'repoA',
        'main',
        '.workbench/notes/core/unique-id.md',
        'note',
        'sha-u',
        'needs_verification',
        'external_edit',
        JSON.stringify({ noteId: 'unique-id', noteKind: 'pitfall', anchor: 'module:core', topic: 'Unique Topic' }),
        '2026-01-01T00:00:00.000Z',
      );
      insertLegacyFile.run(
        'repoA',
        'main',
        '.workbench/notes/core/shared-id.md',
        'note',
        'sha-s1',
        null,
        null,
        JSON.stringify({ noteId: 'shared-id' }),
        '2026-01-01T00:00:00.000Z',
      );
      insertLegacyFile.run(
        'repoA',
        'feat-x',
        '.workbench/notes/core/shared-id.md',
        'note',
        'sha-s2',
        null,
        null,
        JSON.stringify({ noteId: 'shared-id' }),
        '2026-01-01T00:00:00.000Z',
      );

      const insertLegacyFts = v1Db.prepare(
        'INSERT INTO workbench_notes_fts (repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertLegacyFts.run('repoA', 'unique-id', 'module:core', 'Unique Topic', 'Keep safe', 'Unique legacy body');
      insertLegacyFts.run('repoA', 'shared-id', 'module:core', 'Shared Topic', 'Ambiguous', 'Shared body');
      insertLegacyFts.run('repoA', 'orphan-id', 'module:core', 'Orphan Topic', 'Orphan', 'Orphan body');

      const v1Store = wrapDatabaseSync(v1Db);
      ensureWorkbenchSchema(v1Store);

      expect((v1Db.prepare('SELECT v FROM kv WHERE k = ?').get('schema') as { v: string }).v).toBe('11');
      expect((v1Db.prepare('SELECT v FROM kv WHERE k = ?').get('workbench-schema') as { v: string }).v).toBe(
        String(WORKBENCH_SCHEMA_VERSION),
      );

      const uniqueRow = v1Db
        .prepare('SELECT doc_id, entity_id, verify_state, verify_reason FROM workbench_knowledge_files WHERE path = ?')
        .get('.workbench/notes/core/unique-id.md') as {
          doc_id: number;
          entity_id: string;
          verify_state: string | null;
          verify_reason: string | null;
        };
      expect(uniqueRow.entity_id).toBe('unique-id');
      expect(uniqueRow.verify_state).toBe('needs_verification');
      expect(uniqueRow.verify_reason).toBe('external_edit');

      const uniqueFts = v1Db
        .prepare('SELECT rowid, note_id FROM workbench_notes_fts WHERE note_id = ?')
        .get('unique-id') as { rowid: number; note_id: string } | undefined;
      expect(uniqueFts?.rowid).toBe(uniqueRow.doc_id);
      expect(v1Db.prepare('SELECT COUNT(*) AS cnt FROM workbench_notes_fts WHERE note_id = ?').get('orphan-id')).toEqual({
        cnt: 0,
      });
      expect(v1Db.prepare('SELECT COUNT(*) AS cnt FROM workbench_notes_fts WHERE note_id = ?').get('shared-id')).toEqual({
        cnt: 0,
      });

      const changesBeforeReopen = (v1Db.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
      ensureWorkbenchSchema(v1Store);
      const changesAfterReopen = (v1Db.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
      expect(changesAfterReopen).toBe(changesBeforeReopen);

      // Verify schema init also succeeds without an upstream kv table.
      const noKvDb = new DatabaseSync(':memory:');
      try {
        ensureWorkbenchSchema(wrapDatabaseSync(noKvDb));
        const tables = noKvDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workbench_%'")
          .all() as Array<{ name: string }>;
        expect(tables.length).toBeGreaterThanOrEqual(5);
      } finally {
        noKvDb.close();
      }
    } finally {
      v1Db.close();
    }
  });

  it('maintains doc_id=FTS.rowid lifecycle, eliminates ghost text on corruption, and skips clean reconcile writes', async () => {
    await graph.writeArchitecture(repo, { modules: ['core'], crossWorkspace: { dependsOn: [], contains: [] } });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core calculation engine',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    const n1 = await graph.recordNote(
      repo,
      {
        noteId: 'shared-note',
        bucket: 'core',
        anchor: 'module:core',
        kind: 'convention',
        topic: 'AlphaUniqueOne',
        conclusion: 'Main line convention.',
        body: 'Detailed main line body content.',
      },
      { lineRef: 'main' },
    );
    const n2 = await graph.recordNote(
      repo,
      {
        noteId: 'shared-note',
        bucket: 'core',
        anchor: 'module:core',
        kind: 'convention',
        topic: 'BetaUniqueTwo',
        conclusion: 'Alt line convention.',
        body: 'Detailed alt line body content.',
      },
      { lineRef: 'alt' },
    );
    expect(n1.status).toBe('recorded');
    expect(n2.status).toBe('recorded');

    const docBefore = (
      db
        .prepare('SELECT doc_id FROM workbench_knowledge_files WHERE line_ref = ? AND path = ?')
        .get('main', '.workbench/notes/core/shared-note.md') as { doc_id: number }
    ).doc_id;

    // Re-recording the same note preserves doc_id while replacing FTS content cleanly.
    await graph.recordNote(
      repo,
      {
        noteId: 'shared-note',
        bucket: 'core',
        anchor: 'module:core',
        kind: 'convention',
        topic: 'AlphaUpdatedPhrase',
        conclusion: 'Updated conclusion.',
        body: 'Updated body text with auth-boundary and 幂等 check.',
      },
      { lineRef: 'main' },
    );
    const docAfter = (
      db
        .prepare('SELECT doc_id FROM workbench_knowledge_files WHERE line_ref = ? AND path = ?')
        .get('main', '.workbench/notes/core/shared-note.md') as { doc_id: number }
    ).doc_id;
    expect(docAfter).toBe(docBefore);
    expect((await graph.find(repo, 'AlphaUniqueOne', { kind: 'note', lineRef: 'main' })).hits).toHaveLength(0);
    expect((await graph.find(repo, 'BetaUniqueTwo', { kind: 'note', lineRef: 'alt' })).hits).toHaveLength(1);

    // Second clean reconcile should perform 0 data writes.
    const baseline = await graph.reconcile(repo, { trigger: 'manual', lineRef: 'main' });
    expect(baseline.changed).toBe(0);
    const changesBeforeCleanReconcile = (db.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    const cleanAgain = await graph.reconcile(repo, { trigger: 'run_end', lineRef: 'main' });
    const changesAfterCleanReconcile = (db.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    expect(cleanAgain.changed).toBe(0);
    expect(changesAfterCleanReconcile).toBe(changesBeforeCleanReconcile);

    // Corrupting the note must immediately remove its FTS hit (zero ghost text) and leave alt line intact.
    await writeFile(join(repo, '.workbench/notes/core/shared-note.md'), 'not valid frontmatter\n', 'utf8');
    const corruptReport = await graph.reconcile(repo, { trigger: 'run_end', lineRef: 'main' });
    expect(corruptReport.issues.some(i => i.path === '.workbench/notes/core/shared-note.md')).toBe(true);
    expect((await graph.find(repo, 'AlphaUpdatedPhrase', { kind: 'note', lineRef: 'main' })).hits).toHaveLength(0);
    expect((await graph.find(repo, 'BetaUniqueTwo', { kind: 'note', lineRef: 'alt' })).hits).toHaveLength(1);

    // Restoring valid note content re-populates FTS under the same doc_id.
    await writeFile(
      join(repo, '.workbench/notes/core/shared-note.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'convention',
        topic: 'GammaRestoredThree',
        conclusion: 'Restored conclusion.',
        basisFiles: [],
        body: 'Restored body with 幂等 auth-boundary guard.',
      }),
    );
    await graph.reconcile(repo, { trigger: 'run_end', lineRef: 'main' });
    const restoredHits = await graph.find(repo, 'GammaRestoredThree', { kind: 'note', lineRef: 'main' });
    expect(restoredHits.hits).toHaveLength(1);
    const ftsRow = db
      .prepare('SELECT rowid FROM workbench_notes_fts WHERE rowid = ?')
      .get(docBefore) as { rowid: number } | undefined;
    expect(ftsRow?.rowid).toBe(docBefore);

    // Targeted FTS repair: delete only FTS rowid, verify reconcile restores it without rewriting unrelated rows.
    const moduleWriteRevBefore = (
      db
        .prepare('SELECT write_rev FROM workbench_knowledge_files WHERE line_ref = ? AND path = ?')
        .get('main', '.workbench/modules/core.json') as { write_rev: number }
    ).write_rev;
    db.prepare('DELETE FROM workbench_notes_fts WHERE rowid = ?').run(docBefore);
    const repaired = await graph.reconcile(repo, { trigger: 'manual', lineRef: 'main' });
    expect(repaired.changed).toBe(0);
    const moduleWriteRevAfter = (
      db
        .prepare('SELECT write_rev FROM workbench_knowledge_files WHERE line_ref = ? AND path = ?')
        .get('main', '.workbench/modules/core.json') as { write_rev: number }
    ).write_rev;
    expect(moduleWriteRevAfter).toBe(moduleWriteRevBefore);
    expect((await graph.find(repo, 'GammaRestoredThree', { kind: 'note', lineRef: 'main' })).hits).toHaveLength(1);

    // Symlink replacement is an error, NOT a deletion: retain existing DB row & report issue.
    await unlink(join(repo, '.workbench/notes/core/shared-note.md'));
    await symlink('/etc/hosts', join(repo, '.workbench/notes/core/shared-note.md'));
    const symlinkReport = await graph.reconcile(repo, { trigger: 'manual', lineRef: 'main' });
    expect(symlinkReport.removed).toBe(0);
    expect(symlinkReport.issues.some(i => i.path === '.workbench/notes/core/shared-note.md')).toBe(true);
    const retainedRow = db
      .prepare('SELECT doc_id FROM workbench_knowledge_files WHERE line_ref = ? AND path = ?')
      .get('main', '.workbench/notes/core/shared-note.md');
    expect(retainedRow).toBeDefined();
  });

  it('supports hybrid short+long find, SQLite module cache (0 disk reads), optimistic concurrency, and bounded look()', async () => {
    await graph.writeArchitecture(repo, { modules: ['core', 'api'], crossWorkspace: { dependsOn: [], contains: [] } });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'CoreMath',
      responsibility: 'Core arithmetic engine',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'api',
      name: 'ApiLayer',
      responsibility: 'HTTP layer with 100% literal match and _underscore check',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });

    const longBody = '详述架构设计 '.repeat(4000);
    const bigNote = await graph.recordNote(repo, {
      noteId: 'big-hybrid-note',
      anchor: 'module:core',
      kind: 'pitfall',
      topic: '架构与边界 "quota" 100%_check',
      conclusion: 'Use auth-boundary for all reads.',
      body: `前缀文字。\n${longBody}\n尾部记录 幂等 auth-boundary 设计要点。`,
    });
    expect(bigNote.status).toBe('recorded');

    // Mixed long+short query ("幂等 auth-boundary"), wildcard-like literal ('%'), and quote ('"')
    const mixed = await graph.find(repo, '幂等 auth-boundary', { kind: 'note' });
    expect(mixed.hits).toHaveLength(1);
    expect(mixed.total).toBe(1);
    expect(mixed.hasMore).toBe(false);

    const literalPct = await graph.find(repo, '%', { kind: 'all' });
    expect(literalPct.hits.some(h => h.id === 'big-hybrid-note')).toBe(true);
    expect(literalPct.hits.some(h => h.kind === 'module' && h.id === 'api')).toBe(true);

    const quoteHit = await graph.find(repo, '"quota"', { kind: 'note' });
    expect(quoteHit.hits).toHaveLength(1);

    // Limit & exact total/hasMore across kinds
    const paged = await graph.find(repo, '', { kind: 'all', limit: 1 });
    expect(paged.hits).toHaveLength(1);
    expect(paged.total).toBeGreaterThan(1);
    expect(paged.hasMore).toBe(true);

    // SQLite module cache works even when module JSON file is temporarily missing from disk
    await unlink(join(repo, '.workbench/modules/core.json'));
    const cachedMod = await graph.find(repo, 'CoreMath', { kind: 'module' });
    expect(cachedMod.hits).toHaveLength(1);
    expect(cachedMod.hits[0]?.id).toBe('core');

    // Oversized look(note:...) remains valid JSON <= 16 KiB with truncated=true
    const looked = await graph.look(repo, 'note:big-hybrid-note');
    expect(looked.status).toBe('ready');
    expect(looked.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(looked), 'utf8')).toBeLessThanOrEqual(16 * 1024);

    // Optimistic concurrency: stale reconcile must not overwrite a concurrent recordNote commit
    await graph.recordNote(repo, {
      noteId: 'race-note',
      anchor: 'module:core',
      topic: 'RaceOldTopic',
      conclusion: 'Initial conclusion',
      body: 'Initial race body',
    });
    await graph.reconcile(repo, { trigger: 'manual' });
    await writeFile(
      join(repo, '.workbench/notes/core/race-note.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'understanding',
        topic: 'RaceExternalDisk',
        conclusion: 'External disk edit',
        basisFiles: [],
        body: 'External edit before concurrent recordNote.',
      }),
    );
    const origScan = (graph as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles.bind(graph);
    let injected = false;
    (graph as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = async (...a: unknown[]) => {
      const scanRes = await origScan(...a);
      if (!injected) {
        injected = true;
        await graph.recordNote(repo, {
          noteId: 'race-note',
          anchor: 'module:core',
          topic: 'RaceWinnerNewTopic',
          conclusion: 'Concurrent commit wins',
          body: 'Winner body must survive stale reconcile.',
        });
      }
      return scanRes;
    };
    try {
      await graph.reconcile(repo, { trigger: 'manual' });
    } finally {
      (graph as unknown as { scanKnowledgeFiles: (...a: unknown[]) => Promise<unknown> }).scanKnowledgeFiles = origScan;
    }
    expect((await graph.find(repo, 'RaceWinnerNewTopic', { kind: 'note' })).hits).toHaveLength(1);
    expect((await graph.find(repo, 'RaceExternalDisk', { kind: 'note' })).hits).toHaveLength(0);
  }, 20_000);

  it('guards against schema v4 downgrade, preserves v2->v3 doc_id/FTS rows, and enforces SqlCodeIndexStore optimistic concurrency & size cap', () => {
    const futureDb = new DatabaseSync(':memory:');
    try {
      futureDb.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
      futureDb.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('workbench-schema', '4');
      expect(() => ensureWorkbenchSchema(wrapDatabaseSync(futureDb))).toThrow(/newer than supported/i);
      expect((futureDb.prepare('SELECT v FROM kv WHERE k = ?').get('workbench-schema') as { v: string }).v).toBe('4');
    } finally {
      futureDb.close();
    }

    // v2 -> v3 preserves doc_id & FTS.rowid identically
    const v2Db = new DatabaseSync(':memory:');
    try {
      v2Db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
      v2Db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('workbench-schema', '2');
      v2Db.exec(`
        CREATE TABLE workbench_knowledge_files (
          doc_id        INTEGER PRIMARY KEY,
          repo_key      TEXT NOT NULL,
          line_ref      TEXT NOT NULL,
          path          TEXT NOT NULL,
          kind          TEXT NOT NULL,
          blob_sha      TEXT NOT NULL,
          verify_state  TEXT,
          verify_reason TEXT,
          meta_json     TEXT NOT NULL DEFAULT '{}',
          updated_at    TEXT NOT NULL,
          entity_id     TEXT,
          codec_rev     INTEGER NOT NULL DEFAULT 0,
          write_rev     INTEGER NOT NULL DEFAULT 0,
          UNIQUE (repo_key, line_ref, path)
        );
        CREATE VIRTUAL TABLE workbench_notes_fts USING fts5(
          repo_key UNINDEXED,
          note_id UNINDEXED,
          anchor,
          topic,
          conclusion,
          body,
          tokenize = 'trigram'
        );
      `);
      v2Db
        .prepare(
          `INSERT INTO workbench_knowledge_files
            (doc_id, repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
           VALUES (42, 'r1', 'main', '.workbench/notes/core/n.md', 'note', 'sha', NULL, NULL, '{}', '2026-01-01T00:00:00Z', 'n', 2, 1)`,
        )
        .run();
      v2Db
        .prepare('INSERT INTO workbench_notes_fts (rowid, repo_key, note_id, anchor, topic, conclusion, body) VALUES (42, ?, ?, ?, ?, ?, ?)')
        .run('r1', 'n', 'module:core', 'PreserveDocId', 'Keep 42', 'Body text');

      ensureWorkbenchSchema(wrapDatabaseSync(v2Db));
      expect((v2Db.prepare('SELECT v FROM kv WHERE k = ?').get('workbench-schema') as { v: string }).v).toBe('3');
      expect((v2Db.prepare('SELECT doc_id FROM workbench_knowledge_files').get() as { doc_id: number }).doc_id).toBe(42);
      expect((v2Db.prepare('SELECT rowid FROM workbench_notes_fts').get() as { rowid: number }).rowid).toBe(42);
    } finally {
      v2Db.close();
    }

    // SqlCodeIndexStore optimistic concurrency, no-op write, size cap, and post-close safety
    const codeStore = new SqlCodeIndexStore(wrapDatabaseSync(db), { maxRecordBytes: 1024 });
    const inserted = codeStore.upsertIfUnchanged(
      {
        repoKey: 'rk',
        scopeId: 'sc',
        path: 'src/a.ts',
        language: 'typescript',
        blobAlgo: 'raw-sha256',
        blobSha: 'sha-1',
        parserKey: 'ts-nav-v1',
        coverage: 'full',
        exact: null,
        byteSize: 10,
        nonBlankLines: null,
        facts: { v: 1, symbols: [{ kind: 'symbol', path: 'src/a.ts', name: 'fnA', symbolKind: 'function', startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 }] },
        updatedAt: '2026-01-01T00:00:00Z',
      },
      null,
    );
    expect(inserted).toBe(true);
    const read1 = codeStore.getByPath('rk', 'sc', 'src/a.ts');
    expect(read1?.writeRev).toBe(1);

    // Identical write performs 0 SQL writes
    const changesBeforeNoop = (db.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    expect(codeStore.upsertIfUnchanged(read1!, 1)).toBe(true);
    expect((db.prepare('SELECT total_changes() AS c').get() as { c: number }).c).toBe(changesBeforeNoop);

    // Stale expectedWriteRev fails safely without overwriting
    expect(codeStore.upsertIfUnchanged({ ...read1!, blobSha: 'sha-stale' }, 99)).toBe(false);
    expect(codeStore.getByPath('rk', 'sc', 'src/a.ts')?.blobSha).toBe('sha-1');

    // Over-budget facts_json skipped cleanly
    expect(
      codeStore.upsertIfUnchanged(
        {
          ...read1!,
          path: 'src/huge.ts',
          facts: { v: 1, symbols: [{ kind: 'symbol', path: 'src/huge.ts', name: 'x'.repeat(2048) }] },
        },
        null,
      ),
    ).toBe(false);
    expect(codeStore.getByPath('rk', 'sc', 'src/huge.ts')).toBeNull();

    codeStore.markClosed();
    expect(codeStore.isOpen()).toBe(false);
    expect(codeStore.getByPath('rk', 'sc', 'src/a.ts')).toBeNull();
    expect(codeStore.upsertIfUnchanged(read1!, 1)).toBe(false);
  });

  it('deepenArchitecture 可生成二层子模块、接口分组与 contains 关系且不覆盖已有子模块', async () => {
    await mkdir(join(repo, 'src/core/parser'), { recursive: true });
    await mkdir(join(repo, 'src/core/runtime'), { recursive: true });
    await mkdir(join(repo, 'src/api/routes'), { recursive: true });

    await writeFile(join(repo, 'src/core/parser/index.ts'), 'export function parseAst() { return 1; }\n', 'utf8');
    await writeFile(join(repo, 'src/core/parser/lex.ts'), 'export function tokenize() { return []; }\n', 'utf8');
    await writeFile(
      join(repo, 'src/core/runtime/index.ts'),
      "import { parseAst } from '../parser/index.js';\nexport function runCore() { return parseAst(); }\n",
      'utf8',
    );
    await writeFile(join(repo, 'src/core/runtime/exec.ts'), 'export const VERSION = 1;\n', 'utf8');
    await writeFile(join(repo, 'src/api/routes/index.ts'), 'export function registerRoutes() { return true; }\n', 'utf8');
    await writeFile(join(repo, 'src/api/routes/health.ts'), 'export const health = () => "ok";\n', 'utf8');

    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'nested structure']);

    await graph.bootstrapArchitecture(repo, { force: true });
    const first = await graph.deepenArchitecture(repo);
    expect(first.deepenedModules).toBeGreaterThanOrEqual(1);
    expect(first.createdChildModules.some(id => id.includes('--parser'))).toBe(true);
    expect(first.createdChildModules.some(id => id.includes('--runtime'))).toBe(true);

    const catalog = await graph.loadArchitecture(repo);
    expect(catalog.status).toBe('ready');
    const parserMod = catalog.modules.find(m => m.id.endsWith('--parser'));
    const runtimeMod = catalog.modules.find(m => m.id.endsWith('--runtime'));
    expect(parserMod).toBeTruthy();
    expect(runtimeMod).toBeTruthy();
    expect(parserMod?.interfaces.length).toBeGreaterThanOrEqual(1);
    expect((catalog.architecture?.crossWorkspace.contains.length ?? 0)).toBeGreaterThanOrEqual(2);
    expect(runtimeMod?.dependsOn.some(d => d.to === parserMod?.id)).toBe(true);

    // 再次执行 deepenArchitecture 不应重复覆盖已有子模块。
    const second = await graph.deepenArchitecture(repo);
    expect(second.createdChildModules).toEqual([]);
  });

  it('recordNote(link/flow) 可解析符号位置并检验实时失效状态', async () => {
    await mkdir(join(repo, 'src/core'), { recursive: true });
    await mkdir(join(repo, 'src/api'), { recursive: true });
    await writeFile(
      join(repo, 'src/api/handler.ts'),
      "import { compute } from '../core/engine.js';\nexport function handleRequest() {\n  return compute();\n}\n",
      'utf8',
    );
    await writeFile(
      join(repo, 'src/core/engine.ts'),
      'export function compute() {\n  return 42;\n}\nexport function finalizeResult() {\n  return "ok";\n}\n',
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'semantic sample']);

    await graph.bootstrapArchitecture(repo, { force: true });
    await graph.reconcile(repo, { trigger: 'manual' });

    const link1 = await graph.recordNote(repo, {
      noteId: 'link-api-engine',
      kind: 'link',
      anchor: 'file:src/api/handler.ts',
      extraAnchors: ['file:src/core/engine.ts'],
      basisPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
      topic: 'API 调用核心计算',
      conclusion: 'handleRequest 调用 compute 完成计算',
      body: 'relation: calls\nfrom_symbol: handleRequest\nto_symbol: compute\n说明：跨模块函数调用。',
    });
    expect(link1.status).toBe('recorded');

    const link2 = await graph.recordNote(repo, {
      noteId: 'link-engine-finalize',
      kind: 'link',
      anchor: 'file:src/core/engine.ts',
      extraAnchors: ['file:src/core/engine.ts'],
      basisPaths: ['src/core/engine.ts'],
      topic: '核心计算收尾',
      conclusion: 'compute 后调用 finalizeResult',
      body: 'relation: calls\nfrom_symbol: compute\nto_symbol: finalizeResult\n',
    });
    expect(link2.status).toBe('recorded');

    const flow1 = await graph.recordNote(repo, {
      noteId: 'flow-request-lifecycle',
      kind: 'flow',
      anchor: 'file:src/api/handler.ts',
      extraAnchors: ['file:src/core/engine.ts'],
      basisPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
      topic: '请求端到端链路',
      conclusion: 'API 接入 -> 核心计算 -> 收尾返回',
      body: 'steps: link-api-engine, link-engine-finalize\n',
    });
    expect(flow1.status).toBe('recorded');

    await graph.reconcile(repo, { trigger: 'manual' });

    const linksRes = await graph.listSemanticLinks(repo);
    expect(linksRes.items.length).toBe(2);
    const l1 = linksRes.items.find(l => l.noteId === 'link-api-engine');
    expect(l1?.verification.status).toBe('verified');
    expect(l1?.from.range?.startLine).toBe(2);
    expect(l1?.to.range?.startLine).toBe(1);
    expect(l1?.currentEligible).toBe(true);

    const flowsRes = await graph.listSemanticFlows(repo);
    expect(flowsRes.items.length).toBe(1);
    expect(flowsRes.items[0]?.steps.length).toBe(2);
    expect(flowsRes.items[0]?.gapsAfter).toEqual([]);
    expect(flowsRes.items[0]?.currentEligible).toBe(true);

    // 修改源文件后再次核对，应捕获 basis 变更并标记为 suspect / stale。
    await writeFile(
      join(repo, 'src/core/engine.ts'),
      'export function compute() {\n  return 99;\n}\nexport function finalizeResult() {\n  return "ok";\n}\n',
      'utf8',
    );
    const checked = await graph.checkSemanticLinks(repo, [{ noteId: 'link-api-engine', version: l1?.version }]);
    expect(checked[0]?.verification.status).toBe('suspect');

    const linksAfterEdit = await graph.listSemanticLinks(repo);
    const l1After = linksAfterEdit.items.find(l => l.noteId === 'link-api-engine');
    expect(l1After?.freshness).toBe('stale');
    expect(l1After?.currentEligible).toBe(false);
  });
});

describe('M2 Batch 3 Git 探测与 ReconcileScheduler 调度闭环', () => {
  const tempDirs: string[] = [];
  const schedulers: ReconcileScheduler[] = [];

  afterEach(async () => {
    while (schedulers.length > 0) {
      await schedulers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDummyReport(trigger: 'manual' | 'run_end' = 'manual'): ReconcileReport {
    return {
      repoKey: 'rk',
      workspaceRoot: '/tmp',
      lineRef: 'HEAD',
      trigger,
      scanned: 0,
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      malformed: [],
      conflicts: [],
      reconciledAt: new Date().toISOString(),
    };
  }

  it('probeGitStatusV2 精准识别 OID 切换、porcelain v2 rename 双路径与非 Git 目录指纹', async () => {
    // 合成 porcelain v2 -z type-2 重命名报文应同时提取新旧路径。
    const synthetic = Buffer.from(
      '# branch.oid abc123def456\x00# branch.head main\x002 R. N... 100644 100644 100644 aaaa bbbb R100 .workbench/modules/new name.json\x00.workbench/notes/old\tname.md\x00',
      'utf8',
    );
    const parsed = parseGitPorcelainV2Z(synthetic);
    expect(parsed.kind).toBe('git');
    if (parsed.kind === 'git') {
      expect(parsed.oid).toBe('abc123def456');
      expect(parsed.head).toBe('main');
      expect(parsed.dirtyPaths).toEqual([
        '.workbench/modules/new name.json',
        '.workbench/notes/old\tname.md',
      ]);
    }

    // 真实 Git 仓库同分支提交切换 HEAD OID 与 gitHeadHasPath 检测。
    const gitRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-b3-probe-'));
    tempDirs.push(gitRepo);
    await runGit(gitRepo, ['init']);
    await runGit(gitRepo, ['config', 'user.name', 'Test User']);
    await runGit(gitRepo, ['config', 'user.email', 'test@example.com']);
    await mkdir(join(gitRepo, '.workbench'), { recursive: true });
    await writeFile(join(gitRepo, '.workbench/architecture.json'), '{"v":1}', 'utf8');
    await runGit(gitRepo, ['add', '.']);
    await runGit(gitRepo, ['commit', '-m', 'c1']);

    const p1 = await probeGitStatusV2(gitRepo);
    expect(p1.kind).toBe('git');
    expect(await gitHeadHasPath(gitRepo, '.workbench/architecture.json')).toBe(true);

    // 同分支提交新变更 -> OID 必须变化，probeAndScheduleIfChanged 能触发补跑。
    await writeFile(join(gitRepo, '.workbench/architecture.json'), '{"v":2,"updated":true}', 'utf8');
    await runGit(gitRepo, ['add', '.']);
    await runGit(gitRepo, ['commit', '-m', 'c2']);
    const p2 = await probeGitStatusV2(gitRepo);
    expect(p2.kind).toBe('git');
    if (p1.kind === 'git' && p2.kind === 'git') {
      expect(p2.oid).not.toBe(p1.oid);
    }

    // M -> M 与 M -> clean（dirty -> clean 交集仍含知识文件）都必须触发对账，随后双 clean 跳过。
    const probeSched = new ReconcileScheduler();
    schedulers.push(probeSched);
    let gitRunCount = 0;
    const realGitRunner = async () => {
      gitRunCount += 1;
      return makeDummyReport('run_end');
    };
    await probeSched.probeAndScheduleIfChanged(gitRepo, 'rk-git', 'HEAD', 'run_end', realGitRunner);
    expect(gitRunCount).toBe(1); // 首次建立基线

    await writeFile(join(gitRepo, '.workbench/architecture.json'), '{"v":3,"dirty":1}', 'utf8');
    const dirty1 = await probeSched.probeAndScheduleIfChanged(gitRepo, 'rk-git', 'HEAD', 'run_end', realGitRunner);
    expect(dirty1.triggered).toBe(true);
    expect(gitRunCount).toBe(2);

    // M -> M（同一个 dirty 路径再次修改，dirtyPaths 集合相同仍应继续对账）。
    await writeFile(join(gitRepo, '.workbench/architecture.json'), '{"v":4,"dirty":2}', 'utf8');
    const dirty2 = await probeSched.probeAndScheduleIfChanged(gitRepo, 'rk-git', 'HEAD', 'run_end', realGitRunner);
    expect(dirty2.triggered).toBe(true);
    expect(gitRunCount).toBe(3);

    // M -> clean（回滚工作区变更后，因上次基线有 dirty 知识路径，本次仍需收敛一次）。
    await runGit(gitRepo, ['checkout', '--', '.workbench/architecture.json']);
    const backToClean = await probeSched.probeAndScheduleIfChanged(gitRepo, 'rk-git', 'HEAD', 'run_end', realGitRunner);
    expect(backToClean.triggered).toBe(true);
    expect(gitRunCount).toBe(4);

    // 连续双 clean 无变化时不触发对账。
    const steadyClean = await probeSched.probeAndScheduleIfChanged(gitRepo, 'rk-git', 'HEAD', 'run_end', realGitRunner);
    expect(steadyClean.triggered).toBe(false);
    expect(gitRunCount).toBe(4);

    // 非 Git 目录指纹对嵌套子文件改动保持敏感。
    const nonGitDir = await mkdtemp(join(tmpdir(), 'dsh-wb-b3-dirfp-'));
    tempDirs.push(nonGitDir);
    expect(await probeGitStatusV2(nonGitDir)).toEqual({ kind: 'not_git' });
    expect(await computeKnowledgeDirFingerprint(nonGitDir)).toBe('missing');

    await mkdir(join(nonGitDir, '.workbench/modules'), { recursive: true });
    await writeFile(join(nonGitDir, '.workbench/architecture.json'), '{"modules":[]}', 'utf8');
    const fp1 = await computeKnowledgeDirFingerprint(nonGitDir);
    await writeFile(join(nonGitDir, '.workbench/modules/m1.json'), '{"id":"m1","name":"M1"}', 'utf8');
    const fp2 = await computeKnowledgeDirFingerprint(nonGitDir);
    expect(fp1).not.toBeNull();
    expect(fp2).not.toBe(fp1);
  });

  it('ReconcileScheduler 保证单飞补跑收敛、单等待者取消不打断后台及各 freshnessMode 行为', async () => {
    let probeCalls = 0;
    const scheduler = new ReconcileScheduler({
      probeFn: async () => {
        probeCalls += 1;
        return { kind: 'git', oid: 'oid-1', head: 'main', dirtyPaths: [], truncated: false };
      },
    });
    schedulers.push(scheduler);

    type DeferredRun = {
      resolve: (r: ReconcileReport) => void;
      reject: (err: Error) => void;
      trigger: string;
    };
    const runs: DeferredRun[] = [];
    let maxActive = 0;
    let active = 0;

    const runner = (_root: string, opts: { trigger?: 'manual' | 'run_end' }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<ReconcileReport>((resolve, reject) => {
        runs.push({
          trigger: opts.trigger ?? 'manual',
          resolve: r => {
            active -= 1;
            resolve(r);
          },
          reject: err => {
            active -= 1;
            reject(err);
          },
        });
      });
    };

    const repoKey = 'rk-1';
    const lineRef = 'HEAD';
    const root = join(tmpdir(), 'fake-ws');

    // 启动第 1 轮对账，并在其运行期间再次 markDirty 以验证补跑闭环与并发上限=1。
    scheduler.markDirty(root, repoKey, lineRef);
    const firstPromise = scheduler.runCoalesced(root, repoKey, lineRef, 'run_end', runner);
    expect(runs).toHaveLength(1);
    expect(maxActive).toBe(1);

    // cache_first 绝不阻塞即使存在 inFlight / pending。
    scheduler.markDirty(root, repoKey, lineRef);
    expect(scheduler.hasPending(repoKey, lineRef)).toBe(true);
    await expect(
      scheduler.ensureFresh(root, repoKey, lineRef, 'cache_first', runner),
    ).resolves.toBeUndefined();

    // 两个调用方同时等待 hybrid/strict 对账；中止 callerA 不应打断 callerB 或共享对账任务。
    const acA = new AbortController();
    const waitA = scheduler.ensureFresh(root, repoKey, lineRef, 'hybrid', runner, acA.signal);
    const waitB = scheduler.ensureFresh(root, repoKey, lineRef, 'hybrid', runner);
    acA.abort();
    await expect(waitA).rejects.toThrow();

    // 结束第 1 轮，调度器应自动串行补跑第 2 轮以覆盖 gen=2。
    runs[0]!.resolve(makeDummyReport('run_end'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runs).toHaveLength(2);
    expect(maxActive).toBe(1);

    runs[1]!.resolve(makeDummyReport('run_end'));
    await Promise.all([firstPromise, waitB]);
    expect(scheduler.hasPending(repoKey, lineRef)).toBe(false);

    // 干净状态下 hybrid 保持 0 次探测与 0 次扫描。
    const probeBeforeHybrid = probeCalls;
    const runsBeforeHybrid = runs.length;
    await scheduler.ensureFresh(root, repoKey, lineRef, 'hybrid', runner);
    expect(probeCalls).toBe(probeBeforeHybrid);
    expect(runs.length).toBe(runsBeforeHybrid);

    // strict 总是启动覆盖当前调用时间点的新扫描。
    const strictPromise = scheduler.ensureFresh(root, repoKey, lineRef, 'strict', runner);
    expect(runs.length).toBe(runsBeforeHybrid + 1);
    runs[runs.length - 1]!.resolve(makeDummyReport('manual'));
    await strictPromise;

    // 后台扫描失败时记录 lastError 且不抛出未捕获拒绝。
    scheduler.markDirty(root, repoKey, lineRef);
    const failingPromise = scheduler.runCoalesced(root, repoKey, lineRef, 'run_end', runner);
    runs[runs.length - 1]!.reject(new Error('boom-reconcile'));
    await expect(failingPromise).rejects.toThrow('boom-reconcile');
    expect(scheduler.getLastError(repoKey, lineRef)).toBe('boom-reconcile');
  });

  it('仅类型双向引用不误报 cycle，但仍捕获未声明跨模块类型依赖并保留运行时环检测', () => {
    const modA = {
      id: 'modA',
      name: 'Module A',
      responsibility: 'A',
      paths: ['packages/a'],
      interfaces: [],
      dependsOn: [],
    };
    const modB = {
      id: 'modB',
      name: 'Module B',
      responsibility: 'B',
      paths: ['packages/b'],
      interfaces: [],
      dependsOn: [{ to: 'modA', reason: 'declared dep' }],
    };

    const typeOnlyGraph: ProjectFileGraphV1 = {
      nodes: [
        { path: 'packages/a/src/one.ts', digest: '1', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
        { path: 'packages/b/src/two.ts', digest: '2', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
      ],
      edges: [
        { from: 'packages/a/src/one.ts', to: 'packages/b/src/two.ts', count: 1, typeOnly: true },
        { from: 'packages/b/src/two.ts', to: 'packages/a/src/one.ts', count: 1, typeOnly: true },
      ],
      unresolved: [],
      languages: [
        {
          language: 'typescript',
          files: 2,
          parsed: 2,
          edges: 'supported',
          reason: null,
          notes: [],
          issues: [],
          issueCount: 0,
          complete: true,
        },
      ],
      complete: true,
      inventory: { source: 'skip_list', reason: null },
    };

    const typeFindings = compareFormalObservedGraphs(
      {
        modules: [modA, modB],
        dependencies: [{ from: 'modB', to: 'modA', reason: 'declared dep' }],
        containment: [],
        requireDag: true,
      },
      typeOnlyGraph,
    );
    expect(typeFindings.some(f => f.kind === 'cycle')).toBe(false);
    // modA -> modB 虽是 typeOnly，但跨模块未声明依然必须报 import_undeclared。
    expect(typeFindings.some(f => f.kind === 'import_undeclared' && f.moduleId === 'modA')).toBe(true);

    // 任意一边转为运行时引用后形成双向运行时边，必须如实报告 proven cycle。
    const runtimeGraph: ProjectFileGraphV1 = {
      ...typeOnlyGraph,
      edges: [
        { from: 'packages/a/src/one.ts', to: 'packages/b/src/two.ts', count: 1 },
        { from: 'packages/b/src/two.ts', to: 'packages/a/src/one.ts', count: 1 },
      ],
    };
    const runtimeFindings = compareFormalObservedGraphs(
      {
        modules: [modA, modB],
        dependencies: [
          { from: 'modA', to: 'modB', reason: 'runtime' },
          { from: 'modB', to: 'modA', reason: 'runtime' },
        ],
        containment: [],
        requireDag: true,
      },
      runtimeGraph,
    );
    expect(runtimeFindings.some(f => f.kind === 'cycle' && f.certainty === 'proven')).toBe(true);
  });
});
