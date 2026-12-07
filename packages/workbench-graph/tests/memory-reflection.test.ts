import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  WorkbenchGraphService,
  createFtsKnowledgeMemorySource,
  createHybridRrfMemorySource,
  ensureWorkbenchSchema,
  wrapDatabaseSync,
  type KnowledgeMemorySource,
} from '../src/index.js';
import { repoKeyFor } from '../src/note-helpers.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], {
    cwd,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

describe('混合记忆检索 (FTS + 外部向量 RRF)、Reviewer 隔离与周期反思笔记', () => {
  let repo: string;
  let realRepo: string;
  let db: DatabaseSync;
  let graph: WorkbenchGraphService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-mem-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'Track4 Test']);
    await runGit(repo, ['config', 'user.email', 'track4@example.com']);
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'package.json'), '{"name":"mem-fixture"}\n', 'utf8');
    await writeFile(join(repo, 'src/auth.ts'), 'export const checkAuth = (tok: string) => tok.length > 0;\n', 'utf8');
    await writeFile(join(repo, 'src/cache.ts'), 'export const lruSize = () => 128;\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);
    realRepo = await realpath(repo);

    db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    graph = new WorkbenchGraphService({ store });
  });

  afterEach(async () => {
    await graph.close();
    db.close();
    await rm(repo, { recursive: true, force: true });
  });

  it('内置 FTS 记忆源支持中英文 trigram 与短词降级检索，并对 Reviewer 严格返回 restricted', async () => {
    await graph.recordNote(repo, {
      noteId: 'note-auth-flow',
      kind: 'decision',
      anchor: 'file:src/auth.ts',
      topic: '令牌鉴权协议',
      conclusion: 'checkAuth 对空令牌立即拒绝。',
      basisPaths: ['src/auth.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '详细说明 verifyToken 与回环安全边界。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-cache-limit',
      kind: 'pitfall',
      anchor: 'file:src/cache.ts',
      topic: 'LRU 缓存容量',
      conclusion: '默认上限 128 条。',
      basisPaths: ['src/cache.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '避免高频重建导致内存上升。',
    });

    const fts = createFtsKnowledgeMemorySource(graph.getSqlStore());
    const repoKey = repoKeyFor(realRepo);
    const zhHits = await fts.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main', query: '鉴权协议' });
    expect(zhHits.status).toBe('ready');
    expect(zhHits.items.map(i => i.id)).toContain('note-auth-flow');

    // <3 字符短词（如 "lr"）绕过 trigram 下限仍通过降级扫描命中。
    const shortHits = await fts.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main', query: 'lr' });
    expect(shortHits.status).toBe('ready');
    expect(shortHits.items.map(i => i.id)).toContain('note-cache-limit');

    // Reviewer 投影访问 project_memory 必须被双白名单阻断且返回空内容。
    graph.registerKnowledgeSource(fts);
    const advisorProv = graph.createRoleContextProvider({
      role: 'advisor',
      repoKey,
      workspaceRoot: realRepo,
      lineRef: 'main',
    });
    const reviewerProv = graph.createRoleContextProvider({
      role: 'reviewer',
      repoKey,
      workspaceRoot: realRepo,
      lineRef: 'main',
    });

    const advSlice = await advisorProv.project({ slice: 'project_memory', maxBytes: 4096, query: '鉴权协议' });
    expect(advSlice.availability).toBe('ready');
    expect(advSlice.text).toContain('note-auth-flow');

    const revSlice = await reviewerProv.project({ slice: 'project_memory', maxBytes: 4096, query: '鉴权协议' });
    expect(revSlice.availability).toBe('restricted');
    expect(revSlice.text).toBe('');
  });

  it('createHybridRrfMemorySource 通过 RRF 融合外部向量适配器，并在单源故障时降级保留可用源', async () => {
    await graph.recordNote(repo, {
      noteId: 'note-auth-flow',
      kind: 'decision',
      anchor: 'file:src/auth.ts',
      topic: '令牌鉴权协议',
      conclusion: 'checkAuth 对空令牌立即拒绝。',
      basisPaths: ['src/auth.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '鉴权流程与令牌校验。',
    });
    await graph.recordNote(repo, {
      noteId: 'note-cache-limit',
      kind: 'pitfall',
      anchor: 'file:src/cache.ts',
      topic: 'LRU 缓存与鉴权令牌缓存',
      conclusion: 'LRU 命中鉴权令牌时降低冷扫描延迟。',
      basisPaths: ['src/cache.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '鉴权缓存与 LRU 协同。',
    });

    const mockVectorSource: KnowledgeMemorySource = {
      id: 'ext:mock_vector',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['advisor', 'worker', 'reviewer'],
      async query() {
        return {
          status: 'ready',
          sourceVersion: 'vec-v1',
          items: [
            { id: 'ext-vec-only', title: '外部历史经验：跨仓令牌规范', summary: '统一校验 Header 大小写。', score: 0.92 },
            { id: 'note-cache-limit', title: 'LRU 缓存与鉴权令牌缓存', summary: '向量 Top2 命中', score: 0.88 },
          ],
        };
      },
    };
    const failingSource: KnowledgeMemorySource = {
      id: 'ext:broken_vector',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['advisor', 'worker'],
      async query() {
        throw new Error('vector service timeout');
      },
    };

    const fts = createFtsKnowledgeMemorySource(graph.getSqlStore());
    const hybrid = createHybridRrfMemorySource([fts, mockVectorSource, failingSource]);
    const repoKey = repoKeyFor(realRepo);
    const res = await hybrid.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main', query: '令牌' });

    expect(res.status).toBe('ready');
    // note-cache-limit 在 FTS 与向量源均有命中，RRF 叠加后应高于仅单一源靠后或单Hit项且全部分数已计算。
    expect(res.items.some(i => i.id === 'ext-vec-only')).toBe(true);
    expect(res.items.some(i => i.id === 'note-auth-flow')).toBe(true);
    expect(res.items.every(i => typeof i.score === 'number' && i.score > 0)).toBe(true);

    // 即使 mockVectorSource 声明允许 reviewer，因融合包含 FTS（含知识假设），聚合源仍必须禁止 reviewer！
    graph.registerKnowledgeSource(hybrid);
    const revProv = graph.createRoleContextProvider({
      role: 'reviewer',
      repoKey,
      workspaceRoot: realRepo,
      lineRef: 'main',
    });
    const revProj = await revProv.project({ slice: 'project_memory', maxBytes: 4096, query: '令牌' });
    expect(revProj.availability).toBe('restricted');
    expect(revProj.text).toBe('');
    // 即使全部子源均为 containsKnowledgeAssumptions: false，只要任一子源未显式在 allowedRoles 放行 reviewer，聚合源仍必须对 reviewer 封禁。
    const safeOmittedAllowlist: KnowledgeMemorySource = {
      id: 'ext:safe_no_allowlist',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      async query() {
        return { status: 'ready', sourceVersion: 'safe-v1', items: [{ id: 'safe-1', title: 'Safe 1', summary: 'No assumptions' }] };
      },
    };
    const hybridSafeOmitted = createHybridRrfMemorySource([safeOmittedAllowlist], { id: 'hybrid:safe_omitted' });
    expect(hybridSafeOmitted.allowedRoles).not.toContain('reviewer');

    // 子源共 80 条分页数据、每次最多仅返回 3 条（需 27 页，超过旧 20 页上限），RRF 仍应完整取齐全部 80 条。
    const eightyItems = Array.from({ length: 80 }, (_, idx) => ({
      id: `doc-${String(idx).padStart(2, '0')}`,
      title: `条目 ${idx}`,
      summary: `内容 ${idx}`,
    }));
    const paged80Source: KnowledgeMemorySource = {
      id: 'ext:paged80',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['advisor'],
      async query(qReq) {
        const off = qReq.cursor ? Number(qReq.cursor) : 0;
        const lim = Math.min(3, qReq.maxItems ?? 3);
        const slice = eightyItems.slice(off, off + lim);
        const nextOff = off + slice.length;
        return {
          status: 'ready',
          sourceVersion: 'p80-v1',
          items: slice,
          ...(nextOff < eightyItems.length ? { nextCursor: String(nextOff) } : {}),
        };
      },
    };
    const hybrid80 = createHybridRrfMemorySource([paged80Source], { id: 'hybrid:paged80' });
    const collectedIds: string[] = [];
    let cur: string | undefined;
    for (let p = 0; p < 10; p += 1) {
      const page = await hybrid80.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main', maxItems: 20, cursor: cur });
      collectedIds.push(...page.items.map(i => i.id));
      if (!page.nextCursor) break;
      cur = page.nextCursor;
    }
    expect(collectedIds).toHaveLength(80);

    // 超过 1_000 页上限或中途返回空页但仍带 nextCursor 时，单源必须 Fail-Closed 返回 unavailable 且清空条目。
    const overCapSource: KnowledgeMemorySource = {
      id: 'ext:overcap',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['advisor'],
      async query(qReq) {
        const p = qReq.cursor ? Number(qReq.cursor) : 0;
        return {
          status: 'ready',
          sourceVersion: 'overcap-v1',
          items: [{ id: `oc-${p}`, title: `OverCap ${p}`, summary: 'paging' }],
          nextCursor: String(p + 1),
        };
      },
    };
    const hybridOverCap = createHybridRrfMemorySource([overCapSource], { id: 'hybrid:overcap' });
    const overCapRes = await hybridOverCap.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main' });
    expect(overCapRes.status).toBe('unavailable');
    expect(overCapRes.items).toEqual([]);

    const danglingEmptyCursorSource: KnowledgeMemorySource = {
      id: 'ext:dangling',
      slice: 'project_memory',
      containsKnowledgeAssumptions: false,
      allowedRoles: ['advisor'],
      async query(qReq) {
        if (!qReq.cursor) {
          return {
            status: 'ready',
            sourceVersion: 'dangling-v1',
            items: [{ id: 'd-0', title: 'Dangling 0', summary: 'first page' }],
            nextCursor: '1',
          };
        }
        return {
          status: 'ready',
          sourceVersion: 'dangling-v1',
          items: [],
          nextCursor: '2',
        };
      },
    };
    const hybridDangling = createHybridRrfMemorySource([danglingEmptyCursorSource], { id: 'hybrid:dangling' });
    const danglingRes = await hybridDangling.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main' });
    expect(danglingRes.status).toBe('unavailable');
    expect(danglingRes.items).toEqual([]);

    // 首屏已有条目后，次页返回 stale / unavailable（即使附带 nextCursor），也必须 Fail-Closed 丢弃首屏并返回 unavailable。
    for (const badStatus of ['stale', 'unavailable'] as const) {
      const midFailSource: KnowledgeMemorySource = {
        id: `ext:mid_${badStatus}`,
        slice: 'project_memory',
        containsKnowledgeAssumptions: false,
        allowedRoles: ['advisor'],
        async query(qReq) {
          if (!qReq.cursor) {
            return {
              status: 'ready',
              sourceVersion: 'mid-v1',
              items: [{ id: 'm-0', title: 'Page 0', summary: 'first page' }],
              nextCursor: '1',
            };
          }
          return {
            status: badStatus,
            sourceVersion: 'mid-v2',
            items: [],
            nextCursor: '2',
          };
        },
      };
      const hybridMidFail = createHybridRrfMemorySource([midFailSource], { id: `hybrid:mid_${badStatus}` });
      const midFailRes = await hybridMidFail.query({ repoKey, workspaceRoot: realRepo, lineRef: 'main' });
      expect(midFailRes.status).toBe('unavailable');
      expect(midFailRes.items).toEqual([]);
    }
  });

  it('recordEpicReflection 写入 kind=reflection 结构化笔记，保持 lintKnowledge clean 且维持严格 6 张表', async () => {
    const rec = await graph.recordEpicReflection(repo, {
      epicId: 'epic-t4-reflect',
      epicTitle: '记忆与反思闭环重构',
      basisPaths: ['src/auth.ts'],
      failureSummaries: ['t1: 初次构建缺少导入类型标注'],
      overlapConflicts: ['n1 <-> [n2]'],
      contractAdjustments: ['auth v2: 强制校验非空 token'],
      completedNodeCount: 2,
      totalNodeCount: 2,
      actorRole: 'scribe',
      updatedBy: 'scribe',
    });
    expect(rec.status).toBe('recorded');
    expect(rec.path).toContain('.workbench/notes/reflections/reflection-epic-t4-reflect.md');
    const diskMd = await readFile(join(repo, rec.path!), 'utf8');
    expect(diskMd).toContain('"kind": "reflection"');
    expect(diskMd).toContain('"trustState": "verified"');

    // 未传 actorRole（含仅传 updatedBy: 'scribe'）一律强制降级为 observed，绝不提权签发 verified
    const noRoleRec = await graph.recordEpicReflection(repo, {
      epicId: 'epic-no-role',
      epicTitle: '缺省角色反思降级',
      basisPaths: ['src/auth.ts'],
      trustState: 'verified',
    });
    expect(noRoleRec.status).toBe('recorded');
    const noRoleMd = await readFile(join(repo, noRoleRec.path!), 'utf8');
    expect(noRoleMd).toContain('"trustState": "observed"');
    expect(noRoleMd).not.toContain('"verifiedBy"');

    const spoofedUpdaterRec = await graph.recordEpicReflection(repo, {
      epicId: 'epic-spoof-updater',
      epicTitle: '伪造 updatedBy 反思降级',
      basisPaths: ['src/auth.ts'],
      trustState: 'verified',
      updatedBy: 'scribe',
    });
    expect(spoofedUpdaterRec.status).toBe('recorded');
    const spoofedUpdaterMd = await readFile(join(repo, spoofedUpdaterRec.path!), 'utf8');
    expect(spoofedUpdaterMd).toContain('"trustState": "observed"');
    expect(spoofedUpdaterMd).not.toContain('"verifiedBy"');

    const lint = await graph.lintKnowledge(repo);
    expect(lint.severity).toBe('clean');

    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual([
      'workbench_arch_snapshots',
      'workbench_code_files',
      'workbench_epics',
      'workbench_gate_runs',
      'workbench_knowledge_files',
      'workbench_notes_fts',
    ]);
  });
});
