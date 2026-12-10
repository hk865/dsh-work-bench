import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureWorkbenchSchema, WorkbenchGraphService, wrapDatabaseSync } from '../src/index.js';
import { migrateKnowledgeStorage, resolveKnowledgeStorage } from '../src/knowledge-storage.js';

const execFileAsync = promisify(execFile);
const sourcePath = 'src/core/example.ts';
const moduleFile = 'modules/src-core.json';
const noteFile = 'notes/core/shadow-routing.md';
const note = {
  noteId: 'shadow-routing',
  bucket: 'core',
  anchor: `file:${sourcePath}`,
  kind: 'pitfall' as const,
  topic: 'Shadow routing',
  conclusion: 'Keep knowledge writes outside the source checkout.',
  body: 'The source file remains the basis for this note in either storage mode.',
  basisPaths: [sourcePath],
};

let sandbox: string;
let workspaceRoot: string;
let shadowBaseDir: string;
let repoDir: string;
let shadowDir: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'workbench-storage-')));
  workspaceRoot = join(sandbox, 'repo');
  shadowBaseDir = join(sandbox, 'shadows');
  repoDir = join(workspaceRoot, '.workbench');
  await mkdir(workspaceRoot);
  const storage = resolveKnowledgeStorage(workspaceRoot, { mode: 'shadow', shadowBaseDir });
  shadowDir = join(storage.shadowBaseRoot, '.workbench');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(sandbox, { recursive: true, force: true });
});

async function expectMissing(path: string) {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

function git(...args: string[]) {
  return execFileAsync('git', args, { cwd: workspaceRoot, encoding: 'utf8' });
}

describe('resolveKnowledgeStorage', () => {
  it('uses shadow for a clean workspace in auto mode and selects repo when architecture exists', async () => {
    const auto = () => resolveKnowledgeStorage(workspaceRoot, { mode: 'auto', shadowBaseDir });
    expect(auto()).toMatchObject({ effectiveMode: 'shadow', knowledgeDir: shadowDir, repoHasKnowledge: false });
    await expectMissing(repoDir);
    await expectMissing(shadowDir);
    await mkdir(join(repoDir, 'local'), { recursive: true });
    expect(auto().effectiveMode).toBe('shadow');
    await writeFile(join(repoDir, 'architecture.json'), '{}');
    expect(auto()).toMatchObject({ effectiveMode: 'repo', knowledgeBaseRoot: workspaceRoot, repoHasKnowledge: true });
  });

  it('honors explicit repo, shadow and off modes independently of repo knowledge', async () => {
    const resolveMode = (mode: 'repo' | 'shadow' | 'off') => resolveKnowledgeStorage(workspaceRoot, { mode, shadowBaseDir });
    expect(resolveMode('repo')).toMatchObject({ effectiveMode: 'repo', knowledgeDir: repoDir });
    await mkdir(repoDir);
    await writeFile(join(repoDir, 'architecture.json'), '{}');
    expect(resolveMode('shadow')).toMatchObject({ effectiveMode: 'shadow', knowledgeDir: shadowDir });
    expect(resolveMode('off')).toMatchObject({ effectiveMode: 'off', knowledgeBaseRoot: null, knowledgeDir: null });
    await expectMissing(shadowDir);
  });
});

describe('WorkbenchGraphService knowledge storage', () => {
  let graph: WorkbenchGraphService;
  let db: DatabaseSync;

  beforeEach(async () => {
    vi.stubEnv('DSH_HOME', join(sandbox, 'dsh-home'));
    vi.stubEnv('DSH_WORKBENCH_SHADOW_DIR', shadowBaseDir);
    vi.stubEnv('DSH_WORKBENCH_KNOWLEDGE_MODE', 'shadow');
    await git('init', '-q');
    await mkdir(join(workspaceRoot, 'src/core'), { recursive: true });
    await writeFile(join(workspaceRoot, sourcePath), 'export const example = 1;\n');
    await writeFile(join(workspaceRoot, 'tsconfig.json'), JSON.stringify({ include: ['src/**/*.ts'] }));
    await git('add', '.');
    await git('-c', 'user.name=Storage Test', '-c', 'user.email=storage@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    graph = new WorkbenchGraphService({ store });
  });

  afterEach(async () => {
    try {
      await graph?.close();
    } finally {
      db?.close();
    }
  });

  async function createKnowledge() {
    const architecture = await graph.bootstrapArchitecture(workspaceRoot);
    expect(architecture.filesWritten).toEqual(expect.arrayContaining(['.workbench/architecture.json', `.workbench/${moduleFile}`]));
    expect(await graph.recordNote(workspaceRoot, note)).toMatchObject({ status: 'recorded', path: `.workbench/${noteFile}` });
  }

  async function expectNote(conclusion: string) {
    const result = await graph.find(workspaceRoot, note.topic, { kind: 'note' });
    expect(result.hits.map(hit => hit.id)).toContain(note.noteId);
    expect(await graph.look(workspaceRoot, `note:${note.noteId}`)).toMatchObject({
      status: 'ready', resolvedKind: 'note', data: { note: { id: note.noteId, conclusion } },
    });
  }

  async function expectCleanReconcile() {
    const report = await graph.reconcile(workspaceRoot, { trigger: 'run_end' });
    expect(report).toMatchObject({ issues: [], staleCount: 0, removed: 0 });
    expect(report.scanned).toBeGreaterThanOrEqual(3);
  }

  it('bootstraps, records, finds, looks up and reconciles entirely outside a clean checkout', async () => {
    await createKnowledge();
    await expectNote(note.conclusion);
    await expectCleanReconcile();
    for (const file of ['architecture.json', moduleFile, noteFile]) {
      expect((await lstat(join(shadowDir, file))).isFile()).toBe(true);
    }
    await expectMissing(repoDir);
    expect((await git('status', '--porcelain=v1', '--untracked-files=all')).stdout).toBe('');
  }, 30_000);

  it('copies knowledge into the repo, keeps local state private, and moves updated knowledge back to shadow', async () => {
    await createKnowledge();
    await mkdir(join(shadowDir, 'local'), { recursive: true });
    await writeFile(join(shadowDir, 'local/private.json'), 'shadow-only');
    const files = ['architecture.json', moduleFile, noteFile];
    const copied = await migrateKnowledgeStorage(workspaceRoot, 'shadow_to_repo', { shadowBaseDir });
    expect(copied.copiedFiles).toEqual(expect.arrayContaining(files));
    await expectMissing(join(repoDir, 'local'));
    for (const file of files) {
      expect(await readFile(join(repoDir, file))).toEqual(await readFile(join(shadowDir, file)));
    }

    await graph.setKnowledgeMode('repo');
    expect(graph.getKnowledgeStorageStatus(workspaceRoot).effectiveMode).toBe('repo');
    await expectCleanReconcile();
    const conclusion = 'The revision was written in repo mode.';
    expect(await graph.recordNote(workspaceRoot, { ...note, conclusion })).toMatchObject({ status: 'recorded' });
    await expectNote(conclusion);
    expect(await readFile(join(repoDir, noteFile), 'utf8')).toContain(conclusion);
    expect(await readFile(join(shadowDir, noteFile), 'utf8')).toContain(note.conclusion);

    await graph.setKnowledgeMode('shadow');
    const moved = await graph.migrateKnowledge(workspaceRoot, 'repo_to_shadow', { shadowBaseDir, overwrite: true, removeSource: true });
    expect(moved.removedSource).toBe(true);
    expect(moved.copiedFiles).toEqual(expect.arrayContaining(files));
    for (const file of files) await expectMissing(join(repoDir, file));
    expect(await readFile(join(shadowDir, 'local/private.json'), 'utf8')).toBe('shadow-only');
    expect(graph.getKnowledgeStorageStatus(workspaceRoot).effectiveMode).toBe('shadow');
    await expectCleanReconcile();
    await expectNote(conclusion);
    expect((await git('status', '--porcelain=v1', '--untracked-files=all')).stdout).toBe('');
  }, 30_000);
});

describe('migration symlink handling', () => {
  it.each(['source', 'destination'] as const)('refuses a %s symlink without modifying the linked file or removing source knowledge', async (side) => {
    const outside = join(sandbox, 'outside.json');
    await writeFile(outside, 'outside');
    await mkdir(join(shadowDir, 'modules'), { recursive: true });
    await writeFile(join(shadowDir, 'architecture.json'), '{}');
    const linkedDir = side === 'source' ? shadowDir : repoDir;
    await mkdir(join(linkedDir, 'modules'), { recursive: true });
    if (side === 'destination') await writeFile(join(shadowDir, moduleFile), '{}');
    await symlink(outside, join(linkedDir, moduleFile), 'file');
    await expect(migrateKnowledgeStorage(workspaceRoot, 'shadow_to_repo', {
      shadowBaseDir, overwrite: true, removeSource: true,
    })).rejects.toThrow(/symlink/i);
    expect(await readFile(outside, 'utf8')).toBe('outside');
    expect(await readFile(join(shadowDir, 'architecture.json'), 'utf8')).toBe('{}');
    await expectMissing(join(repoDir, 'architecture.json'));
  });
});
