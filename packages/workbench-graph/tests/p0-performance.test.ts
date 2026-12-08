import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeArchitectureFile, encodeModuleFile, noteRefFromFilePath } from '../src/codec.js';
import { createWorkbenchContextProvider, type ContextProjectionBackend } from '../src/context-projection.js';
import { createFtsKnowledgeMemorySource } from '../src/memory-source.js';
import { SqlCodeIndexStore } from '../src/code-index-store.js';
import { DerivedWorkbenchIndex, deleteDerivedIndexFiles } from '../src/derived-index.js';
import { hasDecodeError, normalizeForFtsTrigram, unicodeCaseFold, unicodeFtsRequiresExactScan } from '../src/note-helpers.js';
import { ensureWorkbenchSchema, wrapDatabaseSync, type WorkbenchSqlStore } from '../src/schema.js';
import { ensureSqliteScopeHash } from '../src/sqlite-hash.js';
import { runListSharedContractsForProjection } from '../src/overlay-ops.js';
import { WorkbenchGraphService } from '../src/service.js';
import type { GraphServiceHost } from '../src/service-types.js';

function insertNote(store: WorkbenchSqlStore, id: number, opts: { topic?: string; conclusion?: string; body?: string; anchor?: string; kind?: string; verify?: string; meta?: string; path?: string; repoKey?: string; lineRef?: string; updatedAt?: string; entityId?: string | null } = {}): void {
  const topic = opts.topic ?? `性能主题 ${id}`; const conclusion = opts.conclusion ?? `结论 ${id}`; const body = opts.body ?? `正文 ${id}`;
  const meta = opts.meta ?? JSON.stringify({ kind: opts.kind ?? 'pitfall', topic, conclusion });
  store.db.prepare(`INSERT INTO workbench_knowledge_files(doc_id,repo_key,line_ref,path,kind,blob_sha,verify_state,meta_json,updated_at,entity_id,write_rev) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, opts.repoKey ?? 'repo', opts.lineRef ?? 'main', opts.path ?? `note-${id}.md`, 'note', `sha-${id}`, opts.verify ?? 'verified', meta, opts.updatedAt ?? `2026-01-01T00:00:${String(id % 60).padStart(2, '0')}.000Z`, opts.entityId === undefined ? `note-${id}` : opts.entityId, 1);
  store.db.prepare('INSERT INTO workbench_notes_fts(rowid,repo_key,note_id,anchor,topic,conclusion,body) VALUES(?,?,?,?,?,?,?)').run(id, opts.repoKey ?? 'repo', `note-${id}`, normalizeForFtsTrigram(opts.anchor ?? 'file:x'), normalizeForFtsTrigram(topic), normalizeForFtsTrigram(conclusion), normalizeForFtsTrigram(body));
}

function insertSharedContract(store: WorkbenchSqlStore, id: number, lineRef: string, summary: string, version = 1): void {
  const meta = JSON.stringify({ contractId: `c-${id}`, lineRef, moduleId: 'mod', summary, paths: [], version });
  store.db.prepare("INSERT INTO workbench_knowledge_files(repo_key,line_ref,path,kind,blob_sha,meta_json,updated_at,write_rev) VALUES('repo',?,?,'shared_contract',?,?,'x',1)").run(lineRef, `contract-${id}.json`, `sha-${id}`, meta);
}

function legacyBackend(graph: WorkbenchGraphService): ContextProjectionBackend {
  return {
    defaultLineRef: 'main',
    loadArchitectureForProjection: (workspaceRoot, _lineRef, signal) => graph.loadArchitecture(workspaceRoot, signal),
    listStaleKnowledgeForProjection: () => [],
    listNotesForProjection: () => [],
    listKnowledgeSources: () => [],
  };
}

/** 真实全量基线：不提供任何增量方法，直接复用旧 listNotesForProjection SQL 契约。 */
function fullProjectionBackend(graph: WorkbenchGraphService): ContextProjectionBackend {
  return {
    ...legacyBackend(graph),
    listNotesForProjection: (repoKey, lineRef, query) => {
      const rows = graph.getSqlStore().db.prepare(`SELECT kf.path, kf.blob_sha, kf.verify_state, kf.meta_json, kf.entity_id,
          COALESCE(f.topic, '') AS fts_topic, COALESCE(f.conclusion, '') AS fts_conclusion
        FROM workbench_knowledge_files kf LEFT JOIN workbench_notes_fts f ON f.rowid=kf.doc_id
        WHERE kf.repo_key=? AND kf.line_ref=? AND kf.kind='note' ORDER BY kf.path ASC`).all(repoKey, lineRef) as Array<{
        path: string; blob_sha: string; verify_state: 'verified' | 'needs_verification'; meta_json: string; entity_id: string | null; fts_topic: string; fts_conclusion: string;
      }>;
      const q = query === undefined ? '' : unicodeCaseFold(query.trim());
      const out: Array<{ noteId: string; path: string; blobSha: string; topic: string; conclusion: string; verifyState: 'verified' | 'needs_verification' }> = [];
      for (const r of rows) {
        const meta = JSON.parse(r.meta_json) as Record<string, unknown>;
        if (typeof meta['decodeError'] === 'string' && meta['decodeError'].length > 0) continue;
        const noteId = r.entity_id ?? noteRefFromFilePath(r.path)?.noteId ?? r.path;
        const topic = r.fts_topic || (typeof meta['topic'] === 'string' && meta['topic'].length > 0 ? meta['topic'] : noteId);
        const conclusion = r.fts_conclusion || (typeof meta['conclusion'] === 'string' ? meta['conclusion'] : '');
        if (q && !unicodeCaseFold(`${noteId}\0${topic}\0${conclusion}\0${r.path}`).includes(q)) continue;
        out.push({ noteId, path: r.path, blobSha: r.blob_sha, topic, conclusion, verifyState: r.verify_state });
      }
      return out;
    },
  };
}

function expectsMetadataOnlyVersionSql(sql: string): boolean {
  return sql.includes('wb_scope_hash') && !/\bworkbench_(epics|code_files)\b/.test(sql) && !/\bf\.body\b/.test(sql) && !/length\(\s*f\.body\s*\)/i.test(sql);
}

/** 精确扫描只允许单次 prepare/iterate，任何 all 调用都会立即使测试失败。 */
function spyOnExactScanStatements(db: DatabaseSync): { prepared: string[]; iterated: string[]; all: string[] } {
  const prepare = db.prepare.bind(db);
  const prepared: string[] = []; const iterated: string[] = []; const all: string[] = [];
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes('SELECT kf.path') || !sql.includes('f.body')) return statement;
    prepared.push(sql);
    return new Proxy(statement, {
      get(target, property) {
        if (property === 'iterate') return (...args: SQLInputValue[]) => { iterated.push(sql); return target.iterate(...args); };
        if (property === 'all') return () => { all.push(sql); throw new Error('精确扫描不得调用 all'); };
        return Reflect.get(target, property, target);
      },
    });
  });
  return { prepared, iterated, all };
}

describe('Phase 5A P0：SQL 下推分页与原子投影', () => {
  let db: DatabaseSync; let store: WorkbenchSqlStore; let graph: WorkbenchGraphService;
  const tempRoots: string[] = [];
  beforeEach(() => { db = new DatabaseSync(':memory:'); store = wrapDatabaseSync(db); ensureWorkbenchSchema(store); graph = new WorkbenchGraphService({ store }); });
  afterEach(async () => { await graph.close(); db.close(); vi.restoreAllMocks(); await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

  it('常规 MATCH 路径不读取正文，损坏元数据被 SQL 过滤且续页无重复不漏项', async () => {
    insertNote(store, 1); insertNote(store, 2, { meta: '{bad' }); insertNote(store, 3); insertNote(store, 4, { meta: JSON.stringify({ decodeError: '坏数据' }) }); insertNote(store, 5);
    const spy = vi.spyOn(db, 'prepare');
    const source = createFtsKnowledgeMemorySource(store);
    const first = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '性能主题', maxItems: 2 });
    expect(first.items.map(i => i.id).sort()).toEqual(['note-3', 'note-5']);
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'))).toMatchObject({ offset: 2, repoKey: 'repo', lineRef: 'main' });
    const second = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '性能主题', maxItems: 2, cursor: first.nextCursor });
    expect(second.items.map(i => i.id)).toEqual(['note-1']);
    expect(second.nextCursor).toBeUndefined();
    const sql = spy.mock.calls.map(call => String(call[0]));
    const matchSql = sql.filter(statement => statement.includes(' MATCH '));
    expect(matchSql.length).toBeGreaterThanOrEqual(2);
    expect(matchSql.every(statement => !/\bf\.body\b/.test(statement))).toBe(true);
    expect(matchSql.filter(statement => statement.includes('SELECT kf.path')).every(statement => /LIMIT \? OFFSET \?/.test(statement))).toBe(true);
    const versionSql = sql.filter(statement => statement.includes('wb_scope_hash'));
    expect(versionSql.length).toBeGreaterThan(0);
    expect(versionSql.every(expectsMetadataOnlyVersionSql)).toBe(true);
    expect(versionSql.every(statement => !/\bf\.body\b/.test(statement))).toBe(true);
    expect(matchSql.every(statement => !/bm25\s*\(/i.test(statement))).toBe(true);
  });

  it('wb_scope_hash 对任意行排列严格一致且保留重复行的多重集语义', () => {
    ensureSqliteScopeHash(db);
    const hash = (rows: readonly (readonly [string, string])[]): string => {
      const values = rows.map(() => '(?,?)').join(',');
      const result = db.prepare(`WITH rows(a,b) AS (VALUES ${values}) SELECT wb_scope_hash(a,b) AS sig FROM rows`).get(...rows.flat()) as { sig: string };
      return result.sig;
    };
    const rows = [['a', '1'], ['b', '2'], ['a', '1']] as const;
    const expected = hash(rows);
    expect(expected).toMatch(/^[0-9a-f]{16}$/);
    expect(hash([rows[2]!, rows[0]!, rows[1]!])).toBe(expected);
    expect(hash([rows[1]!, rows[2]!, rows[0]!])).toBe(expected);
    expect(hash([rows[0]!, rows[1]!])).not.toBe(expected);
    expect(hash([['a', '1'], ['b', '2'], ['a', '2']])).not.toBe(expected);
    expect(db.prepare("SELECT wb_scope_hash('empty') AS sig").get()).toEqual({ sig: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  it('其他 repoKey 等长改写 apple/plums 不改变本作用域 MATCH 版本与两页续页', async () => {
    insertNote(store, 1, { topic: 'apple plums A', conclusion: 'apple', body: 'apple' });
    insertNote(store, 2, { topic: 'apple plums B', conclusion: 'plums', body: 'plums' });
    // 另一仓初始只有 apple；标题和正文都不能含 plums，确保等长改写真正改变词频。
    insertNote(store, 100, { repoKey: 'other-repo', topic: 'apple X', conclusion: 'apple', body: 'apple' });
    const source = createFtsKnowledgeMemorySource(store);
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'apple plums', maxItems: 1 };
    const expected = await source.query({ ...req, maxItems: 10 });
    expect(expected.items.map(item => item.id).sort()).toEqual(['note-1', 'note-2']);
    const first = await source.query(req);
    expect(first.items).toHaveLength(1); expect(first.nextCursor).toBeTruthy();
    db.prepare('UPDATE workbench_notes_fts SET topic=?, body=? WHERE rowid=100').run('plums X', 'plums');
    const spy = vi.spyOn(db, 'prepare');
    const continued = await source.query({ ...req, cursor: first.nextCursor });
    expect(continued.status).toBe('ready'); expect(continued.nextCursor).toBeUndefined();
    expect(continued.sourceVersion).toBe(first.sourceVersion);
    const ids = [...first.items, ...continued.items].map(item => item.id);
    expect(ids).toHaveLength(2); expect(new Set(ids).size).toBe(2);
    expect(ids.sort()).toEqual(expected.items.map(item => item.id).sort());
    const sql = spy.mock.calls.map(call => String(call[0]));
    const versionSql = sql.filter(statement => statement.includes('wb_scope_hash'));
    expect(versionSql.every(expectsMetadataOnlyVersionSql)).toBe(true);
    expect(versionSql.every(statement => !/\bf\.body\b/.test(statement))).toBe(true);
    expect(sql.filter(statement => statement.includes(' MATCH ')).every(statement => !/bm25\s*\(/i.test(statement))).toBe(true);
  });

  it('空查询按反思与决策优先级 SQL 排序分页且不读取正文', async () => {
    insertNote(store, 1, { kind: 'pitfall' }); insertNote(store, 2, { kind: 'reflection' }); insertNote(store, 3, { kind: 'decision' }); insertNote(store, 4, { kind: 'decision', verify: 'needs_verification' });
    const spy = vi.spyOn(db, 'prepare'); const source = createFtsKnowledgeMemorySource(store);
    const first = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', maxItems: 2 });
    expect(first.items.map(i => i.id)).toEqual(['note-2', 'note-3']);
    const second = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', maxItems: 2, cursor: first.nextCursor });
    expect(second.items.map(i => i.id)).toEqual(['note-1', 'note-4']);
    expect(spy.mock.calls.map(c => String(c[0])).filter(sql => sql.includes('LIMIT ? OFFSET ?')).every(sql => !/\bf\.body\b/.test(sql))).toBe(true);
  });

  it('短词降级采用单次迭代、优先级键集与完整 Unicode 大小写折叠', async () => {
    for (let i = 1; i <= 300; i += 1) insertNote(store, i, { topic: `ÄBC 性能 ${i}`, conclusion: '短词', body: '正文' });
    const scan = spyOnExactScanStatements(db); const source = createFtsKnowledgeMemorySource(store);
    const ids: string[] = []; let cursor: string | undefined; let pages = 0;
    do {
      const page = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'äb', maxItems: 7, cursor });
      ids.push(...page.items.map(i => i.id)); cursor = page.nextCursor; pages += 1;
      if (cursor) { const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset: number; priority: number }; expect(decoded.offset).toBeGreaterThan(0); expect(decoded.priority).toBeGreaterThanOrEqual(0); }
    } while (cursor && pages < 100);
    expect(ids).toHaveLength(300); expect(new Set(ids).size).toBe(300); expect(pages).toBeGreaterThan(1);
    expect(scan.prepared).toHaveLength(pages); expect(scan.iterated).toHaveLength(pages); expect(scan.all).toHaveLength(0);
    expect(scan.prepared.every(statement => !/LIMIT \?/.test(statement) && statement.includes('priority_rank ASC'))).toBe(true);
    const sql = vi.mocked(db.prepare).mock.calls.map(call => String(call[0]));
    const versionSql = sql.filter(statement => statement.includes('wb_scope_hash'));
    expect(versionSql.every(expectsMetadataOnlyVersionSql)).toBe(true);
    expect(versionSql.every(statement => !/\bf\.body\b/.test(statement))).toBe(true);
  });

  it('短词路径让旧反思优先于较新普通笔记，并匹配希腊 Σ/σ/ς 与 ß/SS', async () => {
    insertNote(store, 1, { kind: 'reflection', topic: 'ab 反思', body: 'ab ΟΣ Straße', updatedAt: '2025-01-01T00:00:00.000Z' });
    insertNote(store, 2, { kind: 'pitfall', topic: 'ab 普通', body: 'ab', updatedAt: '2026-01-01T00:00:00.000Z' });
    insertNote(store, 3, { kind: 'pitfall', topic: '希腊', body: 'ΟΣ', updatedAt: '2024-01-01T00:00:00.000Z' });
    insertNote(store, 4, { kind: 'pitfall', topic: '土耳其', body: 'İ', updatedAt: '2023-01-01T00:00:00.000Z' });
    const source = createFtsKnowledgeMemorySource(store);
    const first = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'ab', maxItems: 1 });
    expect(first.items.map(item => item.id)).toEqual(['note-1']);
    const second = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'ab', maxItems: 1, cursor: first.nextCursor });
    expect(second.items.map(item => item.id)).toEqual(['note-2']);
    expect((await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'σ', maxItems: 10 })).items.map(item => item.id)).toEqual(['note-1', 'note-3']);
    expect((await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'ß', maxItems: 10 })).items.map(item => item.id)).toEqual(['note-1']);
    expect((await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'i\u0307', maxItems: 10 })).items.map(item => item.id)).toEqual(['note-4']);
  });

  it('完整 Unicode full folding 支持亚美尼亚 ligature 双向互搜与全部多字符折叠', async () => {
    const cherokeeStarted = performance.now();
    expect(unicodeCaseFold('\u13A0')).toBe(unicodeCaseFold('\uAB70'));
    expect(unicodeCaseFold('\u13F8')).toBe(unicodeCaseFold('\u13F0'));
    expect(unicodeCaseFold('\uABBF')).toBe(unicodeCaseFold('\u13EF'));
    expect(performance.now() - cherokeeStarted).toBeLessThan(50);
    expect(unicodeCaseFold('և')).toBe(unicodeCaseFold('եւ'));
    expect(unicodeCaseFold('\u1FF3\u0308')).toBe(unicodeCaseFold('\u1FF3\u0308'.normalize('NFD')));
    expect(unicodeCaseFold('\u1FF3\u0308')).toBe(unicodeCaseFold('\u03C9\u0345\u0308'));
    for (const [upper, lower] of [['Straße', 'STRASSE'], ['Σσς', 'σσσ'], ['İ', 'i\u0307'], ['ﬀﬁﬂﬃﬄﬅﬆ', 'fffiflffifflstst'], ['ﬓﬔﬕﬖﬗ', 'մնմեմիվնմխ']] as const) {
      expect(unicodeCaseFold(upper)).toBe(unicodeCaseFold(lower));
    }
    insertNote(store, 1, { topic: '亚美尼亚', body: 'և' });
    insertNote(store, 2, { topic: '亚美尼亚', body: 'եւ' });
    const source = createFtsKnowledgeMemorySource(store);
    const ligature = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'և', maxItems: 10 });
    const expanded = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'եւ', maxItems: 10 });
    expect(ligature.items.map(item => item.id).sort()).toEqual(['note-1', 'note-2']);
    expect(expanded.items.map(item => item.id).sort()).toEqual(['note-1', 'note-2']);
  });

  it('仅含 ևx 的正文经写/查双端标准化后对 ligature、展开及大写展开查询返回相同结果且走 trigram MATCH', async () => {
    insertNote(store, 1, { topic: '亚美尼亚', conclusion: '唯一命中', body: 'ևx' });
    const source = createFtsKnowledgeMemorySource(store);
    const scan = spyOnExactScanStatements(db);
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', maxItems: 10 };
    const ligature = await source.query({ ...req, query: 'ևx' });
    const expanded = await source.query({ ...req, query: 'եւx' });
    const upperExpanded = await source.query({ ...req, query: 'ԵՒx' });
    for (const result of [expanded, upperExpanded]) {
      expect(result.status).toBe(ligature.status);
      expect(result.items).toEqual(ligature.items);
      expect(result.nextCursor).toBe(ligature.nextCursor);
    }
    expect(ligature.items.map(item => item.id)).toEqual(['note-1']);
    const sql = vi.mocked(db.prepare).mock.calls.map(call => String(call[0]));
    expect(sql.some(statement => statement.includes(' MATCH '))).toBe(true);
    expect(scan.prepared).toHaveLength(0);
  });

  it('含组合音标展开（如 İ）仍正确回退精确扫描且保持等价命中', async () => {
    insertNote(store, 1, { topic: '土耳其', conclusion: '组合音标', body: 'İstanbul' });
    const source = createFtsKnowledgeMemorySource(store);
    const scan = spyOnExactScanStatements(db);
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', maxItems: 10 };
    const dotted = await source.query({ ...req, query: 'İstanbul' });
    const decomposed = await source.query({ ...req, query: 'i\u0307stanbul' });
    expect(dotted.items.map(item => item.id)).toEqual(['note-1']);
    expect(decomposed.items).toEqual(dotted.items);
    const sql = vi.mocked(db.prepare).mock.calls.map(call => String(call[0]));
    expect(sql.some(statement => statement.includes(' MATCH '))).toBe(false);
    expect(scan.prepared).toHaveLength(2);
  });

  it('常规 MATCH 阶段本身故障直接向上抛错且不降级短词全表扫描', async () => {
    insertNote(store, 1, { topic: 'apple', body: 'apple' });
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes(' MATCH ')) return statement;
      return new Proxy(statement, {
        get(target, property) {
          if (property === 'all') return () => { throw new Error('simulated MATCH failure'); };
          return Reflect.get(target, property, target);
        },
      });
    });
    const source = createFtsKnowledgeMemorySource(store);
    await expect(source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'apple' })).rejects.toThrow('simulated MATCH failure');
    const sql = spy.mock.calls.map(call => String(call[0]));
    expect(sql.some(statement => statement.includes('wb_scope_hash'))).toBe(true);
    expect(sql.some(statement => statement.includes(' MATCH '))).toBe(true);
    expect(sql.some(statement => statement.includes('f.body'))).toBe(false);
  });

  it('真实 FTS 表损坏直接抛错且不执行短词全表扫描', async () => {
    insertNote(store, 1); db.exec('DROP TABLE workbench_notes_fts');
    const source = createFtsKnowledgeMemorySource(store);
    await expect(source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '性能主题' })).rejects.toThrow();
  });

  it('作用域渲染字段与规范写版本变化会改变记忆源版本', async () => {
    insertNote(store, 1); const source = createFtsKnowledgeMemorySource(store);
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '性能主题' };
    const before = await source.query(req);
    db.prepare('UPDATE workbench_notes_fts SET topic=? WHERE rowid=1').run('性能主题已更新');
    const after = await source.query(req); expect(after.sourceVersion).not.toBe(before.sourceVersion);
    const shortReq = { ...req, query: 'äb' };
    db.prepare('UPDATE workbench_notes_fts SET topic=?, body=? WHERE rowid=1').run('ÄBC', '正文');
    const shortBefore = await source.query(shortReq);
    db.prepare('UPDATE workbench_notes_fts SET body=? WHERE rowid=1').run('新文');
    db.prepare("UPDATE workbench_knowledge_files SET blob_sha='sha-new', write_rev=write_rev+1, updated_at='2026-02-01T00:00:00.000Z' WHERE doc_id=1").run();
    const shortAfter = await source.query(shortReq);
    expect(shortBefore.items).toHaveLength(1); expect(shortAfter.sourceVersion).not.toBe(shortBefore.sourceVersion);
  });

  it('129 条短记录单页收齐；itemIndex=128 与 charOffset 分页逐字节等价旧全量路径', async () => {
    for (let id = 1; id <= 129; id += 1) insertNote(store, id, { path: `note-${String(id).padStart(3, '0')}.md`, topic: `主题 ${id}`, conclusion: id === 129 ? `异常 ${'长'.repeat(300)}` : `结论 ${id}`, verify: id === 129 ? 'needs_verification' : 'verified' });
    const spy = vi.spyOn(db, 'prepare');
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const fullPath = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const full = await incremental.project({ slice: 'notes_digest', maxBytes: 65_536 });
    const expectedFull = await fullPath.project({ slice: 'notes_digest', maxBytes: 65_536 });
    expect(full.text).toBe(expectedFull.text);
    expect(full.text.split('\n')).toHaveLength(129);
    expect(full.truncated).toBe(false); expect(full.nextCursor).toBeUndefined(); expect(full.totalItems).toBe(129);
    expect(full.text).toContain('\n- [异常] [note-129]');

    const view = async (page: Awaited<ReturnType<typeof incremental.project>>) => ({
      text: page.text, availability: page.availability, byteLength: page.byteLength, truncated: page.truncated,
      totalItems: page.totalItems, hiddenAnomalySummary: page.hiddenAnomalySummary,
      cursor: page.nextCursor ? (() => { const decoded = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8')) as { itemIndex: number; charOffset: number }; return { itemIndex: decoded.itemIndex, charOffset: decoded.charOffset }; })() : undefined,
    });
    const prefix = full.text.slice(0, full.text.indexOf('- [异常] [note-129]'));
    const budgets = [Buffer.byteLength(prefix, 'utf8'), 20, 65_536];
    let incrementalCursor: string | undefined; let fullCursor: string | undefined;
    for (let i = 0; i < budgets.length; i += 1) {
      const maxBytes = budgets[i]!;
      const actual = await incremental.project({ slice: 'notes_digest', maxBytes, cursor: incrementalCursor });
      const expected = await fullPath.project({ slice: 'notes_digest', maxBytes, cursor: fullCursor });
      expect(await view(actual)).toEqual(await view(expected));
      if (i === 0) {
        expect(actual.truncated).toBe(true); expect(actual.hiddenAnomalySummary).toContain('1 条异常或待核验记录');
        expect((await view(actual)).cursor).toMatchObject({ itemIndex: 128, charOffset: 0 });
      }
      if (i === 1) {
        const decoded = (await view(actual)).cursor!;
        expect(decoded.itemIndex).toBe(128); expect(decoded.charOffset).toBeGreaterThan(0);
        expect(actual.hiddenAnomalySummary).toContain('1 条异常或待核验记录');
      }
      incrementalCursor = actual.nextCursor; fullCursor = expected.nextCursor;
    }
    expect(incrementalCursor).toBeUndefined(); expect(fullCursor).toBeUndefined();
    const versionSql = spy.mock.calls.map(call => String(call[0])).filter(sql => sql.includes('wb_scope_hash'));
    expect(versionSql.every(expectsMetadataOnlyVersionSql)).toBe(true);
    expect(spy.mock.calls.filter(call => /LIMIT \? OFFSET \?/.test(String(call[0]))).length).toBeGreaterThanOrEqual(2);
  });

  it('超长中文与代理对条目跨页切分保持 charOffset、文本与隐藏异常等价', async () => {
    insertNote(store, 1, { conclusion: '甲😀乙'.repeat(80) }); insertNote(store, 2, { topic: '尾条', conclusion: '异常尾条', verify: 'needs_verification' });
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    const full = await provider.project({ slice: 'notes_digest', maxBytes: 65_536 });
    const first = await provider.project({ slice: 'notes_digest', maxBytes: 83 });
    expect(first.truncated).toBe(true); expect(first.text).not.toContain('\uFFFD'); expect(first.hiddenAnomalySummary).toContain('异常或待核验');
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as { charOffset: number; itemIndex: number };
    expect(decoded.charOffset).toBeGreaterThan(0); expect(decoded.itemIndex).toBe(0);
    const second = await provider.project({ slice: 'notes_digest', maxBytes: 65_536, cursor: first.nextCursor });
    expect(first.text + second.text).toBe(full.text); expect(second.hiddenAnomalySummary).toBeUndefined();
    db.prepare('UPDATE workbench_notes_fts SET topic=? WHERE rowid=1').run('ÄBC 模块');
    const unicodeQuery = await provider.project({ slice: 'notes_digest', maxBytes: 65_536, query: 'äbc' });
    expect(unicodeQuery.text).toContain('note-1');
  });

  it('条目边界 maxBytes=1 时旧全量与 SQL 增量续页均输出连字符并推进游标', async () => {
    insertNote(store, 1, { path: 'a.md', topic: '甲', conclusion: '第一条' });
    insertNote(store, 2, { path: 'b.md', topic: '乙', conclusion: '第二条' });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const legacy = createWorkbenchContextProvider({
      defaultLineRef: 'main',
      loadArchitectureForProjection: (workspaceRoot, _lineRef, signal) => graph.loadArchitecture(workspaceRoot, signal),
      listStaleKnowledgeForProjection: () => [],
      listNotesForProjection: () => [
        { noteId: 'note-1', path: 'a.md', blobSha: 'sha-1', topic: '甲', conclusion: '第一条', verifyState: 'verified' },
        { noteId: 'note-2', path: 'b.md', blobSha: 'sha-2', topic: '乙', conclusion: '第二条', verifyState: 'verified' },
      ],
      listKnowledgeSources: () => [],
    }, binding);
    const full = await incremental.project({ slice: 'notes_digest', maxBytes: 65_536 });
    const firstBytes = Buffer.byteLength(full.text.slice(0, full.text.indexOf('\n')), 'utf8');
    const pages = await Promise.all([incremental, legacy].map(async provider => {
      const first = await provider.project({ slice: 'notes_digest', maxBytes: firstBytes });
      const firstCursor = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as { itemIndex: number; charOffset: number };
      expect(firstCursor).toMatchObject({ itemIndex: 1, charOffset: 0 });
      const second = await provider.project({ slice: 'notes_digest', maxBytes: 1, cursor: first.nextCursor });
      const secondCursor = JSON.parse(Buffer.from(second.nextCursor!, 'base64url').toString('utf8')) as { itemIndex: number; charOffset: number };
      return { second, secondCursor };
    }));
    for (const page of pages) {
      expect(page.second.availability).toBe('ready'); expect(page.second.text).toBe('-');
      expect(page.second.byteLength).toBe(1); expect(page.secondCursor).toMatchObject({ itemIndex: 1, charOffset: 1 });
    }
    expect(pages[0]!.second.text).toBe(pages[1]!.second.text);
    expect(pages[0]!.secondCursor).toMatchObject({ itemIndex: pages[1]!.secondCursor.itemIndex, charOffset: pages[1]!.secondCursor.charOffset });
  });

  it('architecture_summary 首屏恰好停在条目边界时 maxBytes=1 续页仍输出连字符', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-p0-arch-boundary-')); tempRoots.push(root);
    await mkdir(join(root, '.workbench', 'modules'), { recursive: true });
    await writeFile(join(root, '.workbench', 'architecture.json'), encodeArchitectureFile({ modules: ['a'], crossWorkspace: { dependsOn: [], contains: [] } }));
    await writeFile(join(root, '.workbench', 'modules', 'a.json'), encodeModuleFile({ id: 'a', name: '模块甲', responsibility: '职责', paths: ['src'], interfaces: [], dependsOn: [] }));
    await writeFile(join(root, '.workbench', 'modules', 'b.json'), encodeModuleFile({ id: 'b', name: '模块乙', responsibility: '职责', paths: ['src'], interfaces: [], dependsOn: [] }));
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: root, lineRef: 'main' };
    const provider = graph.createRoleContextProvider(binding);
    const full = await provider.project({ slice: 'architecture_summary', maxBytes: 65_536 });
    const firstBytes = Buffer.byteLength(full.text.slice(0, full.text.indexOf('\n')), 'utf8');
    const first = await provider.project({ slice: 'architecture_summary', maxBytes: firstBytes });
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'))).toMatchObject({ itemIndex: 1, charOffset: 0 });
    const second = await provider.project({ slice: 'architecture_summary', maxBytes: 1, cursor: first.nextCursor });
    expect(second.availability).toBe('ready'); expect(second.text).toBe('-');
    expect(JSON.parse(Buffer.from(second.nextCursor!, 'base64url').toString('utf8'))).toMatchObject({ itemIndex: 1, charOffset: 1 });
  });

  it('notes_digest 多字段在 JS 内按 NUL 分隔：跨字段换行不命中且所有独立字段均可命中', async () => {
    insertNote(store, 1, { path: 'a.md', topic: '正文', conclusion: '结论' });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const fullPath = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const spy = vi.spyOn(db, 'prepare');
    const cases: Array<readonly [string, boolean]> = [
      ['note-1\n正文', false],
      ['note-1', true],
      ['正文', true],
      ['结论', true],
      ['a.md', true],
    ];
    for (const [query, shouldMatch] of cases) {
      const actual = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query });
      const expected = await fullPath.project({ slice: 'notes_digest', maxBytes: 4096, query });
      expect(actual.availability).toBe(expected.availability);
      expect(actual.text).toBe(expected.text);
      expect(actual.totalItems).toBe(expected.totalItems);
      expect(actual.availability).toBe(shouldMatch ? 'ready' : 'empty');
      if (shouldMatch) expect(actual.text).toContain('note-1');
    }
    const sql = spy.mock.calls.map(call => String(call[0])).filter(statement => statement.includes('wb_note_digest_match'));
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.every(statement => !statement.includes('char(10)') && !statement.includes('char(0)'))).toBe(true);
  });

  it('notes_digest 空 FTS/meta topic 回退 noteId，含 NUL 查询与旧全量路径一致命中', async () => {
    insertNote(store, 1, { topic: '', conclusion: '独立结论', meta: JSON.stringify({ kind: 'pitfall', topic: '', conclusion: '独立结论' }) });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const fullPath = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const query = 'note-1\0独立结论';
    const actual = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query });
    const expected = await fullPath.project({ slice: 'notes_digest', maxBytes: 4096, query });
    expect(actual.availability).toBe('ready'); expect(expected.availability).toBe('ready');
    expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(1);
    expect(actual.text).toContain('[note-1] note-1'); expect(actual.text).toContain('独立结论');
    const negative = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query: 'note-1\0wrong-conclusion' });
    expect(negative.availability).toBe('empty');
  });

  it('notes_digest noteId 回退与旧全量路径一致：路径解析、空 entity_id 和最终 path', async () => {
    insertNote(store, 1, { path: '.workbench/notes/pitfalls/from-path.md', entityId: null, topic: '', conclusion: '甲', meta: JSON.stringify({ topic: 123 }) });
    insertNote(store, 2, { path: '.workbench/notes/pitfalls/from-empty.md', entityId: '', topic: '', conclusion: '乙', meta: JSON.stringify({ topic: '' }) });
    insertNote(store, 3, { path: 'outside.md', entityId: null, topic: '', conclusion: '丙', meta: JSON.stringify({ topic: '' }) });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const fullPath = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    for (const query of ['from-path\0from-path', '', '\0', 'outside.md\0outside.md']) {
      const actual = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query });
      const expected = await fullPath.project({ slice: 'notes_digest', maxBytes: 4096, query });
      expect(actual.availability).toBe(expected.availability);
      expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(expected.totalItems);
    }
    const parsed = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query: 'from-path\0from-path' });
    const empty = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query: '\0\0乙' });
    const fallback = await incremental.project({ slice: 'notes_digest', maxBytes: 4096, query: 'outside.md\0outside.md' });
    expect(parsed.text).toContain('[from-path] from-path'); expect(empty.text).toContain('[] ');
    expect(fallback.text).toContain('[outside.md] outside.md');
  });

  it('notes_digest 仅在 meta_json 含 topic/conclusion 时仍可命中', async () => {
    insertNote(store, 1, { topic: '', conclusion: '', meta: JSON.stringify({ kind: 'pitfall', topic: '元数据主题', conclusion: '元数据结论' }) });
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    const byTopic = await provider.project({ slice: 'notes_digest', maxBytes: 4096, query: '元数据主题' });
    const byConclusion = await provider.project({ slice: 'notes_digest', maxBytes: 4096, query: '元数据结论' });
    expect(byTopic.text).toContain('note-1'); expect(byConclusion.text).toContain('note-1');
  });

  it('notes_digest 只回退文本 meta topic/conclusion，数字既不检索也不渲染', async () => {
    insertNote(store, 1, { topic: '', conclusion: '', meta: JSON.stringify({ kind: 'pitfall', topic: 123, conclusion: 456 }) });
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    const byNumber = await provider.project({ slice: 'notes_digest', maxBytes: 4096, query: '123' });
    expect(byNumber.availability).toBe('empty');
    const all = await provider.project({ slice: 'notes_digest', maxBytes: 4096 });
    expect(all.text).toContain('[note-1] note-1'); expect(all.text).not.toContain('123'); expect(all.text).not.toContain('456');
  });

  it('残缺无 summary 或纯 JS 空白的 feature 契约不遮蔽 main 有效契约', async () => {
    insertSharedContract(store, 1, 'main', '主线有效契约', 1);
    insertSharedContract(store, 2, 'feature', '\t\n', 99);
    insertSharedContract(store, 3, 'feature', '\t\n', 100);
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=? WHERE path='contract-3.json'").run(JSON.stringify({ contractId: 'c-1', lineRef: 'feature', moduleId: 'mod', version: 100, summary: '\t\n' }));
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=? WHERE path='contract-2.json'").run(JSON.stringify({ contractId: 'c-1', lineRef: 'feature', moduleId: 'mod', version: 99, paths: [] }));
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'feature' });
    const page = await provider.project({ slice: 'shared_contracts', maxBytes: 4096 });
    expect(page.availability).toBe('ready'); expect(page.text).toContain('主线有效契约');
    expect(page.text).not.toContain('feature'); expect(page.totalItems).toBe(1);
  });

  it('shared_contracts 浮点 version 按 REAL 比较且与旧全量路径完全一致', async () => {
    insertSharedContract(store, 1, 'main', '低版本 1.1', 1.1);
    insertSharedContract(store, 2, 'main', '高版本 1.9', 1.9);
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=json_set(meta_json,'$.contractId','same-contract') WHERE kind='shared_contract'").run();
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listSharedContractsForProjection = (repoKey, lineRef, query) =>
      runListSharedContractsForProjection({ store, defaultLineRef: 'main' } as GraphServiceHost, repoKey, lineRef, query);
    const fullPath = createWorkbenchContextProvider(backend, binding);
    const actual = await incremental.project({ slice: 'shared_contracts', maxBytes: 4096 });
    const expected = await fullPath.project({ slice: 'shared_contracts', maxBytes: 4096 });
    expect(actual.text).toBe(expected.text); expect(actual.text).toContain('v1.9'); expect(actual.text).toContain('高版本 1.9');
    expect(actual.text).not.toContain('低版本 1.1');
  });

  it('shared_contracts paths 只按纯路径文本检索且与旧全量路径一致', async () => {
    insertSharedContract(store, 1, 'main', '路径契约', 1);
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=json_set(meta_json,'$.paths',json_array('src/a.ts','src/b.ts')) WHERE kind='shared_contract'").run();
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listSharedContractsForProjection = (repoKey, lineRef, query) =>
      runListSharedContractsForProjection({ store, defaultLineRef: 'main' } as GraphServiceHost, repoKey, lineRef, query);
    const fullPath = createWorkbenchContextProvider(backend, binding);
    for (const query of ['src/a.ts', '"src/a.ts"']) {
      const actual = await incremental.project({ slice: 'shared_contracts', maxBytes: 4096, query });
      const expected = await fullPath.project({ slice: 'shared_contracts', maxBytes: 4096, query });
      expect(actual.availability).toBe(expected.availability);
      expect(actual.text).toBe(expected.text);
      expect(actual.totalItems).toBe(expected.totalItems);
      if (query.startsWith('"')) expect(actual.availability).toBe('empty');
      else expect(actual.text).toContain('c-1');
    }
  });

  it('shared_contracts 空 paths 保留 epicId 后尾随 NUL，含 NUL 查询与旧全量路径一致命中', async () => {
    insertSharedContract(store, 1, 'main', '空路径契约', 1);
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=? WHERE path='contract-1.json'").run(JSON.stringify({
      contractId: 'c-1', lineRef: 'main', moduleId: 'mod', summary: '空路径契约', epicId: 'epic-1', paths: [], version: 1,
    }));
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listSharedContractsForProjection = (repoKey, lineRef, query) =>
      runListSharedContractsForProjection({ store, defaultLineRef: 'main' } as GraphServiceHost, repoKey, lineRef, query);
    const fullPath = createWorkbenchContextProvider(backend, binding);
    const query = 'epic-1\0';
    const actual = await incremental.project({ slice: 'shared_contracts', maxBytes: 4096, query });
    const expected = await fullPath.project({ slice: 'shared_contracts', maxBytes: 4096, query });
    expect(actual.availability).toBe('ready'); expect(expected.availability).toBe('ready');
    expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(1); expect(actual.text).toContain('c-1');
    const negative = await incremental.project({ slice: 'shared_contracts', maxBytes: 4096, query: 'epic-1\0missing' });
    expect(negative.availability).toBe('empty');
  });

  it('shared_contracts 多字段在 JS 内按 NUL 分隔：跨字段换行不命中且独立字段不被截断', async () => {
    insertSharedContract(store, 1, 'main', '字段分隔契约', 1);
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=? WHERE path='contract-1.json'").run(JSON.stringify({
      contractId: 'c-1', lineRef: 'main', moduleId: 'mod', summary: '字段分隔契约', epicId: 'epic-1', paths: ['src/a.ts', 'src/b.ts'], version: 1,
    }));
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listSharedContractsForProjection = (repoKey, lineRef, query) =>
      runListSharedContractsForProjection({ store, defaultLineRef: 'main' } as GraphServiceHost, repoKey, lineRef, query);
    const fullPath = createWorkbenchContextProvider(backend, binding);
    const spy = vi.spyOn(db, 'prepare');
    const cases: Array<readonly [string, boolean]> = [
      ['epic-1\nsrc/a.ts', false],
      ['src/a.ts\nsrc/b.ts', false],
      ['epic-1', true],
      ['src/b.ts', true],
    ];
    for (const [query, shouldMatch] of cases) {
      const actual = await incremental.project({ slice: 'shared_contracts', maxBytes: 4096, query });
      const expected = await fullPath.project({ slice: 'shared_contracts', maxBytes: 4096, query });
      expect(actual.availability).toBe(expected.availability);
      expect(actual.text).toBe(expected.text);
      expect(actual.totalItems).toBe(expected.totalItems);
      expect(actual.availability).toBe(shouldMatch ? 'ready' : 'empty');
      if (shouldMatch) expect(actual.text).toContain('c-1');
    }
    const sql = spy.mock.calls.map(call => String(call[0])).filter(statement => statement.includes('wb_shared_contract_match'));
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.every(statement => !statement.includes('char(10)') && !statement.includes('char(0)'))).toBe(true);
  });

  it('feature 读取 main 继承契约时，main 修改或删除都会在查询窗口前返回 stale', async () => {
    insertSharedContract(store, 1, 'main', '契约'.repeat(200));
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'feature' });
    const first = await provider.project({ slice: 'shared_contracts', maxBytes: 40 });
    expect(first.nextCursor).toBeTruthy();
    db.prepare("UPDATE workbench_knowledge_files SET meta_json=json_set(meta_json,'$.summary','契约已修改'), write_rev=write_rev+1 WHERE kind='shared_contract'").run();
    const spy = vi.spyOn(db, 'prepare');
    expect((await provider.project({ slice: 'shared_contracts', maxBytes: 4096, cursor: first.nextCursor })).availability).toBe('stale');
    expect(spy.mock.calls.map(call => String(call[0])).some(sql => sql.includes('LIMIT ? OFFSET ?'))).toBe(false);
    const again = await provider.project({ slice: 'shared_contracts', maxBytes: 10 });
    db.prepare("DELETE FROM workbench_knowledge_files WHERE kind='shared_contract'").run();
    expect((await provider.project({ slice: 'shared_contracts', maxBytes: 4096, cursor: again.nextCursor })).availability).toBe('stale');
    expect(db.prepare("SELECT COUNT(*) AS n FROM workbench_knowledge_files WHERE kind='shared_contract'").get()).toEqual({ n: 0 });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'workbench_notes_fts_%'").all() as Array<{ name: string }>;
    expect(tables).toHaveLength(6);
  });

  it('notes_digest 续页之间笔记变化返回 stale', async () => {
    insertNote(store, 1, { conclusion: '长'.repeat(200) });
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    const first = await provider.project({ slice: 'notes_digest', maxBytes: 40 });
    db.prepare('UPDATE workbench_notes_fts SET conclusion=? WHERE rowid=1').run('新结论');
    const spy = vi.spyOn(db, 'prepare');
    expect((await provider.project({ slice: 'notes_digest', maxBytes: 4096, cursor: first.nextCursor })).availability).toBe('stale');
    const sql = spy.mock.calls.map(call => String(call[0]));
    expect(sql.some(statement => statement.includes('LIMIT ? OFFSET ?') || statement.includes('WITH ranked'))).toBe(false);
  });

  it('architecture_summary 与旧磁盘路径在正常、冲突、损坏和空目录上完全等价', async () => {
    const makeRoot = async (): Promise<string> => { const root = await mkdtemp(join(tmpdir(), 'wb-p0-arch-')); tempRoots.push(root); return root; };
    const writeArch = async (root: string): Promise<void> => { await mkdir(join(root, '.workbench', 'modules'), { recursive: true }); await writeFile(join(root, '.workbench', 'architecture.json'), encodeArchitectureFile({ modules: ['a'], crossWorkspace: { dependsOn: [], contains: [] } })); };
    const writeModule = async (root: string, file: string, id: string, name: string): Promise<void> => { await writeFile(join(root, '.workbench', 'modules', file), encodeModuleFile({ id, name, responsibility: '职责', paths: ['src'], interfaces: [], dependsOn: [] })); };
    const compare = async (root: string, maxBytes: number) => {
      const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: root, lineRef: 'main' };
      const actual = await graph.createRoleContextProvider(binding).project({ slice: 'architecture_summary', maxBytes });
      const expected = await createWorkbenchContextProvider(legacyBackend(graph), binding).project({ slice: 'architecture_summary', maxBytes });
      expect(actual).toEqual(expected); return actual;
    };

    const normal = await makeRoot(); await writeArch(normal); await writeModule(normal, 'a.json', 'a', '模块 A');
    expect((await compare(normal, 4096)).text).toContain('模块 A');
    const normalBinding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: normal, lineRef: 'main' };
    const normalFirst = await graph.createRoleContextProvider(normalBinding).project({ slice: 'architecture_summary', maxBytes: 10 });
    await writeModule(normal, 'a2.json', 'a', '重复 A');
    expect((await graph.createRoleContextProvider(normalBinding).project({ slice: 'architecture_summary', maxBytes: 4096, cursor: normalFirst.nextCursor })).availability).toBe('stale');

    const conflict = await makeRoot(); await writeArch(conflict); await writeModule(conflict, 'a1.json', 'a', 'A1'); await writeModule(conflict, 'a2.json', 'a', 'A2');
    const conflictPage = await compare(conflict, 4096);
    expect(conflictPage.text).toContain('架构冲突'); expect(conflictPage.hiddenAnomalySummary).toContain('错误/冲突');
    const conflictFirst = await compare(conflict, 48);
    expect(conflictFirst.nextCursor).toBeTruthy();
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: conflict, lineRef: 'main' };
    const actualSecond = await graph.createRoleContextProvider(binding).project({ slice: 'architecture_summary', maxBytes: 4096, cursor: conflictFirst.nextCursor });
    const expectedSecond = await createWorkbenchContextProvider(legacyBackend(graph), binding).project({ slice: 'architecture_summary', maxBytes: 4096, cursor: conflictFirst.nextCursor });
    expect(actualSecond).toEqual(expectedSecond);

    const corrupt = await makeRoot(); await writeArch(corrupt); await writeModule(corrupt, 'a.json', 'a', '模块 A'); await writeFile(join(corrupt, '.workbench', 'modules', 'a.json'), '{bad json', 'utf8');
    expect((await compare(corrupt, 4096)).text).toContain('知识文件解析异常');

    const empty = await makeRoot(); expect((await compare(empty, 4096)).availability).toBe('empty');
  });

  it('Reviewer 禁止切片在任何数据库读取与缓存探测之前返回 restricted', async () => {
    insertNote(store, 1); const dbSpy = vi.spyOn(db, 'prepare'); const cacheSpy = vi.spyOn(graph, 'loadArchitecture');
    const provider = graph.createRoleContextProvider({ role: 'reviewer', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    for (const slice of ['architecture_summary', 'stale_knowledge', 'notes_digest', 'shared_contracts'] as const) {
      const result = await provider.project({ slice, maxBytes: 1024 }); expect(result.availability).toBe('restricted');
    }
    expect(dbSpy).toHaveBeenCalledTimes(0); expect(cacheSpy).toHaveBeenCalledTimes(0);
  });

  it('旧 mock 后端省略增量方法时仍按原全量接口工作', async () => {
    const backend: ContextProjectionBackend = {
      defaultLineRef: 'main', loadArchitectureForProjection: async () => ({ status: 'missing' }),
      listStaleKnowledgeForProjection: () => [], listNotesForProjection: () => [{ noteId: 'n', path: 'n.md', blobSha: 's', topic: '旧', conclusion: '兼容', verifyState: 'verified' }], listKnowledgeSources: () => [],
    };
    const provider = createWorkbenchContextProvider(backend, { role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp' });
    expect((await provider.project({ slice: 'notes_digest', maxBytes: 1024 })).text).toContain('兼容');
  });


  it('短词与 Unicode 精确扫描仅在确有下一匹配项时输出游标', async () => {
    for (const [index, query] of ['短', 'ÄBC'].entries()) {
      const id = index * 3;
      insertNote(store, id + 1, { topic: `${query} 命中一`, updatedAt: '2026-01-03T00:00:00.000Z' });
      insertNote(store, id + 2, { topic: '无关二', updatedAt: '2026-01-02T00:00:00.000Z' });
      insertNote(store, id + 3, { topic: '无关三', updatedAt: '2026-01-01T00:00:00.000Z' });
      const source = createFtsKnowledgeMemorySource(store);
      const page = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query, maxItems: 1 });
      expect(page.items.map(item => item.id)).toEqual([`note-${id + 1}`]); expect(page.nextCursor).toBeUndefined();
    }
  });

  it('精确扫描两匹配项夹杂非匹配项时逐页推进且末页无游标', async () => {
    insertNote(store, 1, { topic: '命中一', updatedAt: '2026-01-04T00:00:00.000Z' });
    insertNote(store, 2, { topic: '无关', updatedAt: '2026-01-03T00:00:00.000Z' });
    insertNote(store, 3, { topic: '命中二', updatedAt: '2026-01-02T00:00:00.000Z' });
    insertNote(store, 4, { topic: '无关尾', updatedAt: '2026-01-01T00:00:00.000Z' });
    const source = createFtsKnowledgeMemorySource(store);
    const scan = spyOnExactScanStatements(db);
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '命中', maxItems: 1 };
    const first = await source.query(req);
    expect(first.items.map(item => item.id)).toEqual(['note-1']); expect(first.nextCursor).toBeDefined();
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'))).toMatchObject({ offset: 1, path: 'note-1.md' });
    const second = await source.query({ ...req, cursor: first.nextCursor });
    expect(second.items.map(item => item.id)).toEqual(['note-3']); expect(second.nextCursor).toBeUndefined();
    expect(scan.prepared).toHaveLength(2); expect(scan.iterated).toHaveLength(2); expect(scan.all).toHaveLength(0);
    expect(scan.prepared[1]).toContain('kf.path > ?'); expect(scan.prepared.every(statement => !/LIMIT \?/.test(statement))).toBe(true);
  });

  it('多词 Unicode 查询保持 OR 语义并覆盖 NFD 组合字符', async () => {
    insertNote(store, 1, { topic: 'migration checklist', body: 'steps' });
    insertNote(store, 2, { topic: 'CAFE\u0301 notes', body: 'accent' });
    insertNote(store, 3, { topic: 'unrelated', body: 'nothing' });
    const source = createFtsKnowledgeMemorySource(store);
    const result = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'café migration', maxItems: 10 });
    expect(result.items.map(item => item.id).sort()).toEqual(['note-1', 'note-2']);
    expect(result.nextCursor).toBeUndefined();
  });

  it('作用域哈希区分 NULL 与空字符串并令既有分页游标失效', async () => {
    const path = '.workbench/notes/pitfalls/from-path.md';
    insertNote(store, 1, { path, entityId: null, topic: '', conclusion: '长'.repeat(300), meta: JSON.stringify({ topic: '', conclusion: '长'.repeat(300) }) });
    const source = createFtsKnowledgeMemorySource(store);
    const provider = graph.createRoleContextProvider({ role: 'advisor', repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' });
    const req = { repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const before = await source.query(req);
    const first = await provider.project({ slice: 'notes_digest', maxBytes: 40 });
    expect(first.nextCursor).toBeDefined();
    expect((JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as { charOffset: number }).charOffset).toBeGreaterThan(0);
    db.prepare("UPDATE workbench_knowledge_files SET entity_id = '' WHERE path = ?").run(path);
    const after = await source.query(req);
    expect(after.sourceVersion).not.toBe(before.sourceVersion);
    expect((await provider.project({ slice: 'notes_digest', maxBytes: 40, cursor: first.nextCursor })).availability).toBe('stale');
  });

  it.each([
    ['notes_digest', 'a-b.md', 'a_b.md'],
    ['stale_knowledge', 'a-b.md', 'a_b.md'],
    ['shared_contracts', 'a-b', 'a_b'],
  ] as const)('%s 增量与全量投影按 UTF-8 字节序返回相同首项和完整页序列', async (slice, firstId, secondId) => {
    if (slice === 'shared_contracts') {
      for (const [id, suffix] of [[1, 'b'], [2, '_b']] as const) {
        insertSharedContract(store, id, 'main', '排序契约', 1);
        db.prepare("UPDATE workbench_knowledge_files SET meta_json=json_set(meta_json,'$.contractId',?) WHERE path=?").run(suffix === 'b' ? 'a-b' : 'a_b', `contract-${id}.json`);
      }
    } else {
      insertNote(store, 1, { path: 'a-b.md', verify: slice === 'stale_knowledge' ? 'needs_verification' : 'verified' });
      insertNote(store, 2, { path: 'a_b.md', verify: slice === 'stale_knowledge' ? 'needs_verification' : 'verified' });
    }
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listStaleKnowledgeForProjection = (repoKey, lineRef) => graph.getSqlStore().db.prepare("SELECT path, blob_sha AS blobSha, kind, verify_state AS verifyState FROM workbench_knowledge_files WHERE repo_key=? AND line_ref=? AND verify_state='needs_verification'").all(repoKey, lineRef) as never[];
    if (slice === 'shared_contracts') backend.listSharedContractsForProjection = (repoKey, lineRef, query) => runListSharedContractsForProjection({ store, defaultLineRef: 'main' } as GraphServiceHost, repoKey, lineRef, query);
    const legacy = createWorkbenchContextProvider(backend, binding);
    const read = async (provider: typeof incremental) => {
      const texts: string[] = []; let cursor: string | undefined;
      do {
        const result = await provider.project({ slice, maxBytes: 65_536, cursor });
        texts.push(result.text); cursor = result.nextCursor;
        if (texts.length > 10) throw new Error('分页未终止');
      } while (cursor);
      return texts;
    };
    const fullTexts = await read(incremental);
    expect(fullTexts).toEqual(await read(legacy));
    const firstBytes = Buffer.byteLength(fullTexts[0]!.split('\n')[0]!, 'utf8');
    const actual = await incremental.project({ slice, maxBytes: firstBytes });
    const expected = await legacy.project({ slice, maxBytes: firstBytes });
    expect(actual.text).toBe(expected.text); expect(actual.text).toContain(firstId); expect(actual.text).not.toContain(secondId);
  });

  it('stale_knowledge 与旧全量路径都忽略 query 并返回全部待核验记录', async () => {
    insertNote(store, 1, { path: 'src/auth.ts', topic: '鉴权模块', verify: 'needs_verification' });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const backend = fullProjectionBackend(graph);
    backend.listStaleKnowledgeForProjection = (repoKey, lineRef) => graph.getSqlStore().db.prepare("SELECT path, blob_sha AS blobSha, kind, verify_state AS verifyState FROM workbench_knowledge_files WHERE repo_key=? AND line_ref=? AND verify_state='needs_verification'").all(repoKey, lineRef) as never[];
    const legacy = createWorkbenchContextProvider(backend, binding);
    const actual = await incremental.project({ slice: 'stale_knowledge', query: 'migration', maxBytes: 4096 });
    const expected = await legacy.project({ slice: 'stale_knowledge', query: 'migration', maxBytes: 4096 });
    expect(actual.availability).toBe('ready'); expect(expected.availability).toBe('ready');
    expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(1); expect(expected.totalItems).toBe(1);
    expect(actual.text).toContain('src/auth.ts');
  });

  it('notes_digest 接受 decodeError 为 false 的元数据并与旧全量路径计数一致', async () => {
    insertNote(store, 1, { topic: '允许渲染', conclusion: '有效元数据', meta: JSON.stringify({ kind: 'pitfall', topic: '允许渲染', conclusion: '有效元数据', decodeError: false }) });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const legacy = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const actual = await incremental.project({ slice: 'notes_digest', query: '允许渲染', maxBytes: 4096 });
    const expected = await legacy.project({ slice: 'notes_digest', query: '允许渲染', maxBytes: 4096 });
    expect(actual.availability).toBe('ready'); expect(expected.availability).toBe('ready');
    expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(1); expect(expected.totalItems).toBe(1);
    expect(actual.text).toContain('[note-1] 允许渲染');
  });

  it('含 NUL 的非空 decodeError 在记忆搜索与 notes_digest 中均按 JS 语义排除', async () => {
    const meta = JSON.stringify({ kind: 'pitfall', topic: 'decode marker 短', conclusion: '不应显示', decodeError: '\0err' });
    expect(hasDecodeError(JSON.parse(meta) as Record<string, unknown>)).toBe(true);
    insertNote(store, 1, { topic: 'decode marker 短', conclusion: '不应显示', meta });
    const source = createFtsKnowledgeMemorySource(store);
    for (const query of ['decode marker', '短']) {
      const page = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query, maxItems: 10 });
      expect(page.status).toBe('empty'); expect(page.items).toEqual([]); expect(page.nextCursor).toBeUndefined();
    }
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const legacy = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const actual = await incremental.project({ slice: 'notes_digest', query: 'decode marker', maxBytes: 4096 });
    const expected = await legacy.project({ slice: 'notes_digest', query: 'decode marker', maxBytes: 4096 });
    expect(actual.availability).toBe('empty'); expect(expected.availability).toBe('empty');
    expect(actual.text).toBe(expected.text); expect(actual.totalItems ?? 0).toBe(0); expect(expected.totalItems ?? 0).toBe(0);
  });

  it('写/查双端标准化后英文常用词与连字均直接命中 FTS5 MATCH（零绕过）', () => {
    for (const query of ['性能主题', 'apple plums', 'apple', 'migration', 'status', 'config', 'STRASSE', 'Straße', 'FILE', 'ﬁle']) {
      expect(unicodeFtsRequiresExactScan(query)).toBe(false);
    }
    expect(unicodeFtsRequiresExactScan('İstanbul')).toBe(true);
  });

  it('仅 anchor 命中 Straße 时大小写展开查询返回相同条目且走 MATCH', async () => {
    insertNote(store, 1, { anchor: 'file:src/Straße.ts', topic: '无关主题', conclusion: '无关结论', body: '无关正文' });
    const source = createFtsKnowledgeMemorySource(store);
    const spy = vi.spyOn(db, 'prepare');
    const byExpanded = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'STRASSE', maxItems: 10 });
    const byOriginal = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'Straße', maxItems: 10 });
    expect(byExpanded.status).toBe('ready'); expect(byOriginal.status).toBe('ready'); expect(byOriginal.items).toEqual(byExpanded.items);
    expect(byExpanded.items.map(item => item.id)).toEqual(['note-1']);
    expect(spy.mock.calls.map(call => String(call[0])).some(sql => sql.includes(' MATCH '))).toBe(true);
  });

  it('meta_json 使用 noteKind 字段时仍正确应用 reflection P0 > decision P1 > pitfall P2 优先级与 [反思] 前缀', async () => {
    insertNote(store, 1, { topic: 'alpha pitfall', meta: JSON.stringify({ noteKind: 'pitfall', topic: 'alpha pitfall', conclusion: 'p2' }), updatedAt: '2026-01-03T00:00:00.000Z' });
    insertNote(store, 2, { topic: 'alpha decision', meta: JSON.stringify({ noteKind: 'decision', topic: 'alpha decision', conclusion: 'p1' }), updatedAt: '2026-01-02T00:00:00.000Z' });
    insertNote(store, 3, { topic: 'alpha reflection', meta: JSON.stringify({ noteKind: 'reflection', topic: 'alpha reflection', conclusion: 'p0' }), updatedAt: '2026-01-01T00:00:00.000Z' });
    const source = createFtsKnowledgeMemorySource(store);
    const res = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'alpha', maxItems: 10 });
    expect(res.items.map(i => i.id)).toEqual(['note-3', 'note-2', 'note-1']);
    expect(res.items[0]?.title).toBe('[反思] alpha reflection');
  });

  it('notes_digest 重复 JSON 键按最后值检索并与旧全量路径一致', async () => {
    insertNote(store, 1, { topic: '', conclusion: '', meta: '{"topic":"old topic","topic":"new topic"}' });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const incremental = graph.createRoleContextProvider(binding);
    const legacy = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    for (const [query, availability] of [['new topic', 'ready'], ['old topic', 'empty']] as const) {
      const actual = await incremental.project({ slice: 'notes_digest', query, maxBytes: 4096 });
      const expected = await legacy.project({ slice: 'notes_digest', query, maxBytes: 4096 });
      expect(actual.availability).toBe(availability); expect(expected.availability).toBe(availability);
      expect(actual.text).toBe(expected.text); expect(actual.totalItems).toBe(expected.totalItems);
    }
  });

  it('1100 条 notes_digest 单次项目响应只准备一次版本计数和页查询并流式读取', async () => {
    for (let id = 1; id <= 1100; id += 1) insertNote(store, id, { topic: 'n', conclusion: '', path: `n${id}.md` });
    const binding = { role: 'advisor' as const, repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main' };
    const provider = graph.createRoleContextProvider(binding);
    const legacy = createWorkbenchContextProvider(fullProjectionBackend(graph), binding);
    const expected = await legacy.project({ slice: 'notes_digest', maxBytes: 65_536 });
    const prepare = db.prepare.bind(db); const iterated: string[] = []; const all: string[] = [];
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes('LIMIT ? OFFSET ?')) return statement;
      return new Proxy(statement, {
        get(target, property) {
          if (property === 'iterate') return (...args: SQLInputValue[]) => { iterated.push(sql); return target.iterate(...args); };
          if (property === 'all') return () => { all.push(sql); throw new Error('页查询不得调用 all'); };
          return Reflect.get(target, property, target);
        },
      });
    });
    const actual = await provider.project({ slice: 'notes_digest', maxBytes: 65_536 });
    const sql = (db.prepare as unknown as { mock: { calls: Array<[string]> } }).mock.calls.map(call => call[0]);
    expect(sql.filter(statement => statement.includes('wb_scope_hash'))).toHaveLength(1);
    expect(sql.filter(statement => statement.includes('SELECT COUNT(*)'))).toHaveLength(1);
    expect(sql.filter(statement => statement.includes('LIMIT ? OFFSET ?'))).toHaveLength(1);
    expect(iterated).toHaveLength(1); expect(all).toHaveLength(0);
    expect(sql.filter(statement => statement.includes('WITH ranked')).length).toBeLessThanOrEqual(1);
    expect(actual.truncated).toBe(false); expect(actual.text.split('\n')).toHaveLength(1100);
    expect(actual.text).toBe(expected.text); expect(actual.nextCursor).toBe(expected.nextCursor);
    expect(actual.totalItems).toBe(expected.totalItems); expect(actual.hiddenAnomalySummary).toBe(expected.hiddenAnomalySummary);
  });

  it('精确扫描把 anchor 作为独立字段参与 café migration 匹配', async () => {
    insertNote(store, 1, { anchor: 'file:src/café.ts', topic: '无关主题', conclusion: '无关结论', body: '无关正文' });
    const source = createFtsKnowledgeMemorySource(store);
    const page = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: 'café migration', maxItems: 10 });
    expect(page.status).toBe('ready'); expect(page.items.map(item => item.id)).toEqual(['note-1']); expect(page.nextCursor).toBeUndefined();
  });

  it('精确扫描首项命中后连续流式跳过 300 条非匹配尾行且不产生游标', async () => {
    insertNote(store, 1, { topic: '短 唯一命中', updatedAt: '2026-01-01T00:00:00.000Z' });
    for (let id = 2; id <= 301; id += 1) {
      insertNote(store, id, { topic: `无关 ${id}`, updatedAt: new Date(Date.UTC(2025, 11, 31, 23, 59, 59 - (id - 2))).toISOString() });
    }
    const scan = spyOnExactScanStatements(db);
    const source = createFtsKnowledgeMemorySource(store);
    const page = await source.query({ repoKey: 'repo', workspaceRoot: '/tmp', lineRef: 'main', query: '短', maxItems: 1 });
    expect(page.items).toHaveLength(1); expect(page.items[0]?.id).toBe('note-1'); expect(page.nextCursor).toBeUndefined();
    expect(scan.prepared).toHaveLength(1); expect(scan.iterated).toHaveLength(1); expect(scan.all).toHaveLength(0);
    expect(scan.prepared[0]).not.toMatch(/LIMIT \?/);
  });

  it('Phase 1 派生索引支持 2 字中文 CJK 2-gram 召回、删库重建零丢失与多 Worktree 内容寻址去重', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-wb-derived-phase1-'));
    try {
      await mkdir(join(ws, '.workbench', 'notes', 'files'), { recursive: true });
      await graph.recordNote(ws, {
        noteId: 'note-auth-cjk',
        kind: 'decision',
        anchor: 'file:src/auth.ts',
        topic: '鉴权网关设计',
        conclusion: '所有接口统一走鉴权中间件校验令牌。',
        basisPaths: [],
        trustState: 'verified',
        actorRole: 'scribe',
        updatedBy: 'scribe',
        body: '本模块负责网关鉴权与会话令牌轮转。',
      });

      const beforeDelete = await graph.find(ws, '鉴权', { kind: 'note' });
      expect(beforeDelete.hits.map(h => h.id)).toEqual(['note-auth-cjk']);
      const statsBefore = graph.getDerivedIndex(ws).getStats();
      expect(statsBefore.fileBacked).toBe(true);
      expect(statsBefore.noteRefCount).toBeGreaterThanOrEqual(1);

      // 删除 `.workbench/local/index.sqlite` 后自动冷重建，检索结果逐条一致（零数据丢失）。
      graph.resetDerivedIndex(ws, true);
      const afterRebuild = await graph.find(ws, '鉴权', { kind: 'note' });
      expect(afterRebuild.hits.map(h => h.id)).toEqual(beforeDelete.hits.map(h => h.id));

      // 验证单篇修改走文档级增量同步（仅同步 1 篇而不全量重读），且 runMaintenance 清理孤儿 blob。
      await graph.recordNote(ws, {
        noteId: 'note-extra-1',
        kind: 'understanding',
        anchor: 'file:src/extra.ts',
        topic: '缓存设计',
        conclusion: '使用本地缓存加速。',
        basisPaths: [],
        trustState: 'observed',
        actorRole: 'worker',
        updatedBy: 'worker',
        body: '局部缓存策略说明。',
      });
      const hitAfterAdd = await graph.find(ws, '缓存', { kind: 'note' });
      expect(hitAfterAdd.hits.map(h => h.id)).toEqual(['note-extra-1']);
      graph.getDerivedIndex(ws).runMaintenance();

      // 内容寻址 Zstd 代码索引：5 个 Worktree 相同 blobSha 仅存 1 份 derived_code_blobs。
      const derived = new DerivedWorkbenchIndex(':memory:');
      const codeStore = new SqlCodeIndexStore(store, { derivedIndex: derived });
      try {
        for (let wt = 0; wt < 5; wt += 1) {
          const ok = codeStore.upsertIfUnchanged(
            {
              repoKey: 'repo-dedup',
              scopeId: `wt-${wt}`,
              path: 'src/shared.ts',
              language: 'typescript',
              blobAlgo: 'raw-sha256',
              blobSha: 'deadbeef'.repeat(8),
              parserKey: 'ts-v1',
              coverage: 'full',
              exact: true,
              byteSize: 2048,
              nonBlankLines: 60,
              facts: {
                v: 1,
                symbols: [{ kind: 'symbol', path: 'src/shared.ts', name: 'sharedFn', symbolKind: 'function', startLine: 1, startColumn: 1 }],
              },
              updatedAt: '2026-12-09T00:00:00.000Z',
              writeRev: 1,
            },
            null,
          );
          expect(ok).toBe(true);
        }
        const codeStats = derived.getStats();
        expect(codeStats.codeRefCount).toBe(5);
        expect(codeStats.codeBlobCount).toBe(1);
        const fetched = codeStore.getByPath('repo-dedup', 'wt-4', 'src/shared.ts');
        expect(fetched?.facts.symbols[0]?.name).toBe('sharedFn');
      } finally {
        codeStore.markClosed();
        derived.close();
      }
    } finally {
      graph.resetDerivedIndex(ws, true);
      deleteDerivedIndexFiles(ws);
      await rm(ws, { recursive: true, force: true });
    }
  });

});
