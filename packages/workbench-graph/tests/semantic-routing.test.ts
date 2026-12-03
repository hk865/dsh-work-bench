import { Context } from '@deepseek-ai/cordis';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as workbenchGraphPlugin from '../src/index.js';
import {
  WorkbenchGraphService,
  decodeNoteFile,
  encodeNoteFile,
  ensureWorkbenchSchema,
  wrapDatabaseSync,
  type DshToolDefinition,
} from '../src/index.js';

describe('M2 语义路由、basisHashes 漂移检测、Doc Linter 与 Scribe 维护工具', () => {
  let repo: string;
  let db: DatabaseSync;
  let graph: WorkbenchGraphService;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-sem-'));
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

  it('Note codec 保持向后兼容并支持 trustState / updatedBy / updatedAt / supersedes 往返编解码', () => {
    // 1) 无新增可选字段时，序列化不得出现多余字段，旧格式正常解码。
    const legacyBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'auth' },
      extraAnchors: [],
      kind: 'understanding',
      topic: 'LegacyNote',
      conclusion: 'Legacy conclusion.',
      basisFiles: ['src/auth.ts'],
      body: 'Legacy body.',
    });
    const legacyText = new TextDecoder().decode(legacyBytes);
    expect(legacyText).not.toContain('trustState');
    const decodedLegacy = decodeNoteFile('.workbench/notes/auth/legacy.md', legacyBytes);
    expect(typeof decodedLegacy).not.toBe('string');
    if (typeof decodedLegacy !== 'string') {
      expect(decodedLegacy.trustState).toBeUndefined();
      expect(decodedLegacy.updatedBy).toBeUndefined();
    }

    // 2) 携带新元数据时可完整往返解析。
    const modernBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'auth' },
      extraAnchors: [{ kind: 'module', moduleId: 'gateway' }],
      kind: 'decision',
      topic: 'ADR Token Storage',
      conclusion: 'Keep refresh tokens in HttpOnly cookie.',
      basisFiles: ['docs/PRD.md'],
      trustState: 'verified',
      updatedBy: 'scribe',
      updatedAt: '2026-12-03T15:00:00.000Z',
      supersedes: 'adr-000',
      body: 'Detailed ADR body.',
    });
    const decodedModern = decodeNoteFile('.workbench/notes/auth/adr-001.md', modernBytes);
    expect(typeof decodedModern).not.toBe('string');
    if (typeof decodedModern !== 'string') {
      expect(decodedModern.trustState).toBe('verified');
      expect(decodedModern.updatedBy).toBe('scribe');
      expect(decodedModern.updatedAt).toBe('2026-12-03T15:00:00.000Z');
      expect(decodedModern.supersedes).toBe('adr-000');
      expect(decodedModern.extraAnchors).toEqual([{ kind: 'module', moduleId: 'gateway' }]);
    }
  });

  it('支持三跳路由展示、basis_paths 反向查与 note_id 原地修订不产生副本', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await mkdir(join(repo, 'src/auth'), { recursive: true });
    await mkdir(join(repo, 'src/gateway'), { recursive: true });
    await writeFile(join(repo, 'docs/PRD.md'), '# Auth Spec\n- Refresh tokens rotate once.\n', 'utf8');
    await writeFile(join(repo, 'src/auth/token.ts'), 'export function issueToken() { return "ok"; }\n', 'utf8');
    await writeFile(join(repo, 'src/gateway/hook.ts'), 'export function dispatchAuth() { return true; }\n', 'utf8');

    await graph.writeArchitecture(repo, {
      modules: ['auth', 'gateway'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'auth',
      name: 'Auth Core',
      responsibility: 'Issue and refresh tokens',
      paths: ['src/auth'],
      interfaces: [{ id: 'issueToken', description: 'Token API', paths: ['src/auth/token.ts'] }],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'gateway',
      name: 'API Gateway',
      responsibility: 'Route incoming RPCs and auth hooks',
      paths: ['src/gateway'],
      interfaces: [],
      dependsOn: [{ to: 'auth', reason: 'validate tokens' }],
    });

    // 记录关联到已有 PRD 文档的 ADR 卡片，并记一条串联 auth -> gateway 的动态调用链卡片。
    const adr = await graph.recordNote(repo, {
      noteId: 'adr-refresh-rotation',
      anchor: 'module:auth',
      kind: 'decision',
      topic: 'Refresh Token Rotation',
      conclusion: 'Rotate refresh token on every use per PRD.',
      basisPaths: ['docs/PRD.md'],
      trustState: 'verified',
      updatedBy: 'advisor',
      body: 'See docs/PRD.md section 2.',
    });
    expect(adr.status).toBe('recorded');

    const flow = await graph.recordNote(repo, {
      noteId: 'flow-auth-dispatch',
      anchor: 'module:auth',
      extraAnchors: ['module:gateway'],
      kind: 'flow',
      topic: 'Dynamic Auth Hook Dispatch',
      conclusion: 'Auth hooks register at startup and fire inside gateway pipeline.',
      basisPaths: ['src/auth/token.ts', 'src/gateway/hook.ts'],
      updatedBy: 'worker',
      body: 'Gateway invokes registered auth handlers dynamically.',
    });
    expect(flow.status).toBe('recorded');

    // 通过 note_id 原地修订动态链，即使改了 anchor 仍应沿用同 bucket 且不产生重复文件。
    const revised = await graph.recordNote(repo, {
      noteId: 'flow-auth-dispatch',
      anchor: 'module:auth',
      extraAnchors: ['module:gateway'],
      kind: 'flow',
      topic: 'Dynamic Auth Hook Dispatch v2',
      conclusion: 'Updated dynamic dispatch with single-flight guard.',
      basisPaths: ['src/auth/token.ts', 'src/gateway/hook.ts'],
      updatedBy: 'worker',
      body: 'Revised body.',
    });
    expect(revised.path).toBe(flow.path);
    const listCheck = await graph.find(repo, 'Dynamic Auth Hook Dispatch', { kind: 'note' });
    expect(listCheck.hits).toHaveLength(1);

    // 跳 1a：从 module:auth 分组列出决策指针与动态跳转链。
    const authLook = await graph.look(repo, 'module:auth');
    expect(authLook.summary).toContain('### Decisions & External Docs');
    expect(authLook.summary).toContain('note:adr-refresh-rotation');
    expect(authLook.summary).toContain('basis: docs/PRD.md');
    expect(authLook.summary).toContain('### Dynamic Flows & Links');
    expect(authLook.summary).toContain('next: module:gateway');

    // 跳 1b：从 extra_anchor 对端 module:gateway 也能反查到该动态链。
    const gatewayLook = await graph.look(repo, 'module:gateway');
    expect(gatewayLook.summary).toContain('note:flow-auth-dispatch');
    expect(gatewayLook.summary).toContain('via extra_anchor');

    // 跳 2：查看 note:<id> 显式输出 basis_paths、extra_anchors 与可信状态。
    const noteLook = await graph.look(repo, 'note:adr-refresh-rotation');
    expect(noteLook.summary).toContain('Basis Paths: docs/PRD.md [ok]');
    expect(noteLook.summary).toContain('Freshness: verified');

    // 反向路由：查 docs/PRD.md 反查所有引用它的笔记与模块。
    const prdLook = await graph.look(repo, 'docs/PRD.md');
    expect(prdLook.summary).toContain('Referenced by notes (basis/anchor): 1');
    expect(prdLook.summary).toContain('note:adr-refresh-rotation');
  });

  it('basisHashes 自动检测老文档改动(basis_changed)与删除(basis_missing)，verifyNote 缺依据拒清脏标', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await mkdir(join(repo, 'src/core'), { recursive: true });
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec v1\n', 'utf8');
    await writeFile(join(repo, 'src/core/index.ts'), 'export const x = 1;\n', 'utf8');

    await graph.writeArchitecture(repo, {
      modules: ['core'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core logic',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    await graph.recordNote(repo, {
      noteId: 'adr-core-1',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'PRD Rule',
      conclusion: 'Follow Spec v1.',
      basisPaths: ['docs/PRD.md'],
      trustState: 'verified',
      updatedBy: 'scribe',
      body: 'Spec v1 details.',
    });

    const cleanReport = await graph.lintKnowledge(repo);
    expect(cleanReport.severity).toBe('clean');
    expect(cleanReport.triggeredRules).toEqual([]);

    // 修改 docs/PRD.md -> basis_changed -> ADR 属于高优先级，触发 recommended。
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec v2\nBreaking change.\n', 'utf8');
    const changedRec = await graph.reconcile(repo, { trigger: 'manual' });
    expect(changedRec.stalePaths).toContain('.workbench/notes/core/adr-core-1.md');

    const changedReport = await graph.lintKnowledge(repo);
    expect(changedReport.severity).toBe('recommended');
    expect(changedReport.triggeredRules).toContain('p1:high_priority_basis_changed');
    expect(changedReport.p1Drift.changedBasisNotes[0]?.changedPaths).toEqual(['docs/PRD.md']);

    // 删除 docs/PRD.md -> P0 basis_missing -> 触发 required 且 verifyNote 必须拒绝清理。
    await unlink(join(repo, 'docs/PRD.md'));
    const missingReport = await graph.lintKnowledge(repo);
    expect(missingReport.severity).toBe('required');
    expect(missingReport.triggeredRules).toContain('p0:basis_missing');

    const rejectedVerify = await graph.verifyNote(repo, 'adr-core-1');
    expect(rejectedVerify.status).toBe('rejected');

    // 恢复 docs/PRD.md 后再次 verifyNote -> 成功清除脏标并将 trustState 设为 verified。
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec v2 restored\n', 'utf8');
    const verified = await graph.verifyNote(repo, 'adr-core-1', { updatedBy: 'scribe' });
    expect(verified.status).toBe('verified');

    const afterReport = await graph.lintKnowledge(repo);
    expect(afterReport.severity).toBe('clean');
    expect(afterReport.p0Broken.missingBasisFiles).toHaveLength(0);
  });

  it('Doc Linter 准确区分同目录压缩(compress_notes)与跨子目录拆分信号(consider_split_module)及动态链覆盖', async () => {
    await mkdir(join(repo, 'src/big/sub1'), { recursive: true });
    await mkdir(join(repo, 'src/big/sub2'), { recursive: true });
    await mkdir(join(repo, 'src/compact'), { recursive: true });
    await mkdir(join(repo, 'src/unowned'), { recursive: true });

    // 为 big 模块创建 10 个真实源码文件分布于 2 个子目录。
    for (let i = 0; i < 5; i += 1) {
      await writeFile(join(repo, `src/big/sub1/f${i}.ts`), `export const a${i} = ${i};\n`, 'utf8');
      await writeFile(join(repo, `src/big/sub2/g${i}.ts`), `export const b${i} = ${i};\n`, 'utf8');
    }
    await writeFile(join(repo, 'src/compact/only.ts'), 'export const c = 1;\n', 'utf8');
    await writeFile(join(repo, 'src/unowned/orphan.ts'), 'export const o = 1;\n', 'utf8');

    await graph.writeArchitecture(repo, {
      modules: ['big', 'compact'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'big',
      name: 'Big Module',
      responsibility: 'Coarse module spanning two subdirs',
      paths: ['src/big'],
      interfaces: [],
      dependsOn: [],
    });
    await graph.writeModule(repo, {
      id: 'compact',
      name: 'Compact Module',
      responsibility: 'Small cohesive module',
      paths: ['src/compact'],
      interfaces: [],
      dependsOn: [],
    });

    // big 模块笔记分布在 sub1 和 sub2 两个不重叠子目录。
    await graph.recordNote(repo, {
      noteId: 'big-n1',
      anchor: 'module:big',
      kind: 'flow',
      topic: 'Sub1 Flow',
      conclusion: 'Handles sub1.',
      basisPaths: ['src/big/sub1/f0.ts'],
      updatedBy: 'worker',
      body: 'sub1 note',
    });
    await graph.recordNote(repo, {
      noteId: 'big-n2',
      anchor: 'module:big',
      kind: 'understanding',
      topic: 'Sub2 Note',
      conclusion: 'Handles sub2.',
      basisPaths: ['src/big/sub2/g0.ts'],
      updatedBy: 'worker',
      body: 'sub2 note',
    });
    await graph.recordNote(repo, {
      noteId: 'big-n3',
      anchor: 'module:big',
      kind: 'pitfall',
      topic: 'Oversized Note',
      conclusion: 'Long details.',
      basisPaths: ['src/big/sub1/f1.ts'],
      updatedBy: 'worker',
      body: 'x'.repeat(600),
    });

    // compact 模块全部笔记都只指向同一文件 src/compact/only.ts（应压缩而非拆分）。
    for (let i = 1; i <= 3; i += 1) {
      await graph.recordNote(repo, {
        noteId: `cmp-n${i}`,
        anchor: 'module:compact',
        kind: 'understanding',
        topic: `Compact ${i}`,
        conclusion: `Draft ${i}.`,
        basisPaths: ['src/compact/only.ts'],
        updatedBy: 'worker',
        body: 'short',
      });
    }

    const report = await graph.lintKnowledge(repo, {
      maxModuleNotes: 2,
      maxNoteBodyBytes: 256,
    });

    expect(report.p1Drift.unownedSourceDirs).toEqual(['src/unowned']);
    expect(report.p2Hygiene.oversizedNotes.map(n => n.noteId)).toContain('big-n3');

    const bigFrag = report.p2Hygiene.fragmentedModules.find(m => m.moduleId === 'big');
    const compactFrag = report.p2Hygiene.fragmentedModules.find(m => m.moduleId === 'compact');
    expect(bigFrag?.suggestion).toBe('consider_split_module');
    expect(compactFrag?.suggestion).toBe('compress_notes');
    expect(report.flowCoverage.totalFlowAndLinkNotes).toBe(1);
    expect(report.flowCoverage.verifiedFlowAndLinkNotes).toBe(0);
  });

  it('插件层工具边界：Worker 仅拿 3 个基础工具，Scribe 额外获得 graph_lint 与 graph_maintain，Reviewer 零工具', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec\n', 'utf8');

    const ctx = new Context();
    const registered: Record<string, DshToolDefinition[]> = {
      worker: [],
      scribe: [],
      reviewer: [],
    };
    const makeAgent = (id: string, preset: string, bucket: DshToolDefinition[]) => ({
      id,
      preset,
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            bucket.push(tool);
            return () => undefined;
          },
        },
      },
    });

    const fork = await ctx.plugin(workbenchGraphPlugin, {
      defaultWorkspaceRoot: repo,
      injectStaleContext: false,
      reconcileOnIdle: false,
    });

    try {
      const emit = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
      emit('agent/created', { agent: makeAgent('worker-T1', 'dsh-workbench-worker', registered['worker']!) });
      emit('agent/created', { agent: makeAgent('scribe-main', 'dsh-workbench-scribe', registered['scribe']!) });
      emit('agent/created', { agent: makeAgent('reviewer-main', 'dsh-workbench-reviewer', registered['reviewer']!) });

      expect(registered['worker']!.map(t => t.name)).toEqual(['graph_look', 'graph_find', 'note_record']);
      expect(registered['reviewer']!).toHaveLength(0);
      expect(registered['scribe']!.map(t => t.name)).toEqual([
        'graph_look',
        'graph_find',
        'note_record',
        'graph_lint',
        'graph_maintain',
      ]);

      // Worker 使用扩展版 note_record 记录一线 observed 笔记。
      const workerNoteTool = registered['worker']!.find(t => t.name === 'note_record')!;
      const scribeMaintain = registered['scribe']!.find(t => t.name === 'graph_maintain')!;
      const scribeLint = registered['scribe']!.find(t => t.name === 'graph_lint')!;

      await scribeMaintain.execute(
        { action: 'upsert_architecture', architecture: { modules: ['app'] } },
        { signal: new AbortController().signal },
      );
      await scribeMaintain.execute(
        {
          action: 'upsert_module',
          module: { id: 'app', name: 'App', responsibility: 'Main app', paths: ['src'] },
        },
        { signal: new AbortController().signal },
      );

      const rec = await workerNoteTool.execute(
        {
          note_id: 'worker-note-1',
          anchor: 'module:app',
          kind: 'understanding',
          topic: 'PRD Pointer',
          conclusion: 'Tracks docs/PRD.md.',
          basis_paths: ['docs/PRD.md'],
          body: 'Line 1',
        },
        {
          signal: new AbortController().signal,
          agent: { id: 'worker-T1', preset: 'dsh-workbench-worker' } as never,
        },
      );
      expect(rec['status']).toBe('recorded');

      const verifyRes = await scribeMaintain.execute(
        { action: 'verify_note', note_id: 'worker-note-1' },
        { signal: new AbortController().signal },
      );
      expect(verifyRes['status']).toBe('verified');

      const lintRes = await scribeLint.execute({}, { signal: new AbortController().signal });
      expect(lintRes['severity']).toBe('clean');

      const archiveRes = await scribeMaintain.execute(
        { action: 'archive_note', note_id: 'worker-note-1' },
        { signal: new AbortController().signal },
      );
      expect(archiveRes['status']).toBe('archived');
      expect((await ctx.workbenchGraph.look(repo, 'note:worker-note-1')).status).toBe('not_found');
    } finally {
      await fork.dispose();
    }
  });
});
