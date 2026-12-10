import { Context } from '@deepseek-ai/cordis';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as workbenchGraphPlugin from '../src/index.js';
import {
  WorkbenchGraphService,
  classifyFragmentedModule,
  decodeNoteFile,
  encodeNoteFile,
  ensureWorkbenchSchema,
  evaluateKnowledgeDrift,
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
      actorRole: 'scribe',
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
    expect(authLook.summary).toContain('### 设计取舍');
    expect(authLook.summary).toContain('note:adr-refresh-rotation');
    expect(authLook.summary).toContain('basis: docs/PRD.md');
    expect(authLook.summary).toContain('### 约定与行为');
    expect(authLook.summary).toContain('next: module:gateway');

    // 跳 1b：从 extra_anchor 对端 module:gateway 也能反查到该动态链。
    const gatewayLook = await graph.look(repo, 'module:gateway');
    expect(gatewayLook.summary).toContain('note:flow-auth-dispatch');
    expect(gatewayLook.summary).toContain('### 相关说明');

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
      actorRole: 'scribe',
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

    const rejectedVerify = await graph.verifyNote(repo, 'adr-core-1', { actorRole: 'scribe' });
    expect(rejectedVerify.status).toBe('rejected');

    // 恢复 docs/PRD.md 后再次 verifyNote -> 成功清除脏标并将 trustState 设为 verified。
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec v2 restored\n', 'utf8');
    const verified = await graph.verifyNote(repo, 'adr-core-1', { actorRole: 'scribe', updatedBy: 'scribe' });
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

  it('mounts role-specific graph tools and enforces Secretary note permissions', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'docs/PRD.md'), '# Spec\n', 'utf8');

    const ctx = new Context();
    const registered: Record<string, DshToolDefinition[]> = {
      worker: [],
      spoofedWorker: [],
      secretary: [],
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
      // preset=worker 但 id=scribe-helper 时必须按可信 preset 降权为 worker，绝不给维护工具。
      emit('agent/created', { agent: makeAgent('scribe-helper', 'dsh-workbench-worker', registered['spoofedWorker']!) });
      emit('agent/created', { agent: makeAgent('secretary-main', 'dsh-workbench-secretary', registered['secretary']!) });
      emit('agent/created', { agent: makeAgent('scribe-main', 'dsh-workbench-scribe', registered['scribe']!) });
      emit('agent/created', { agent: makeAgent('reviewer-main', 'dsh-workbench-reviewer', registered['reviewer']!) });

      expect(registered['worker']!.map(t => t.name)).toEqual(['graph_look', 'graph_find', 'note_record']);
      expect(registered['spoofedWorker']!.map(t => t.name)).toEqual(['graph_look', 'graph_find', 'note_record']);
      expect(registered['secretary']!.map(t => t.name)).toEqual(['graph_look', 'graph_find', 'note_record']);
      expect(registered['reviewer']!.map(t => t.name)).toEqual(['graph_look', 'graph_find']);
      expect(registered['scribe']!.map(t => t.name)).toEqual([
        'graph_look',
        'graph_find',
        'note_record',
        'graph_lint',
        'graph_maintain',
      ]);

      const workerNoteTool = registered['worker']!.find(t => t.name === 'note_record')!;
      const scribeMaintain = registered['scribe']!.find(t => t.name === 'graph_maintain')!;
      const scribeLint = registered['scribe']!.find(t => t.name === 'graph_lint')!;

      // 不完整的 architecture / module 参数必须整体拒绝，绝不能静默清空 crossWorkspace/dependsOn。
      const badArch = await scribeMaintain.execute(
        { action: 'upsert_architecture', architecture: { modules: ['app'] } },
        { signal: new AbortController().signal },
      );
      expect(badArch['status']).toBe('rejected');

      const badMod = await scribeMaintain.execute(
        {
          action: 'upsert_module',
          module: { id: 'app', name: 'App', responsibility: 'Main app', paths: ['src'] },
        },
        { signal: new AbortController().signal },
      );
      expect(badMod['status']).toBe('rejected');

      const okArch = await scribeMaintain.execute(
        {
          action: 'upsert_architecture',
          payload_json: JSON.stringify({
            modules: ['app'],
            crossWorkspace: { dependsOn: [], contains: [] },
          }),
        },
        { signal: new AbortController().signal },
      );
      expect(okArch['status']).toBe('updated');

      const okMod = await scribeMaintain.execute(
        {
          action: 'upsert_module',
          payload_json: JSON.stringify({
            id: 'app',
            name: 'App',
            responsibility: 'Main app',
            paths: ['src'],
            interfaces: [],
            dependsOn: [],
          }),
        },
        { signal: new AbortController().signal },
      );
      expect(okMod['status']).toBe('updated');

      // Worker 传自定义 updated_by 且省略 trust_state 时，闭包绑定角色仍强制默认 observed。
      const rec = await workerNoteTool.execute(
        {
          note_id: 'worker-note-1',
          anchor: 'module:app',
          extra_anchors: ['file:docs/PRD.md'],
          kind: 'understanding',
          topic: 'PRD Pointer',
          conclusion: 'Tracks docs/PRD.md.',
          basis_paths: ['docs/PRD.md'],
          updated_by: 'alice-custom',
          body: 'Line 1',
        },
        { signal: new AbortController().signal },
      );
      expect(rec['status']).toBe('recorded');
      const lookedObs = await ctx.workbenchGraph.look(repo, 'note:worker-note-1');
      expect((lookedObs.data['note'] as { trustState?: string }).trustState).toBe('observed');

      // 缺省 basis_paths 与 extra_anchors 原地修订正文时必须保留原有指针；显式传 [] 才清空。
      const partialRev = await workerNoteTool.execute(
        {
          note_id: 'worker-note-1',
          anchor: 'module:app',
          kind: 'understanding',
          topic: 'PRD Pointer',
          conclusion: 'Updated body keeping links.',
          body: 'Line 2',
        },
        { signal: new AbortController().signal },
      );
      expect(partialRev['status']).toBe('recorded');
      const keptLook = await ctx.workbenchGraph.look(repo, 'note:worker-note-1');
      expect((keptLook.data['note'] as { basisFiles: string[]; extraAnchors: unknown[] }).basisFiles).toEqual(['docs/PRD.md']);
      expect((keptLook.data['note'] as { extraAnchors: unknown[] }).extraAnchors).toHaveLength(1);

      const verifyRes = await scribeMaintain.execute(
        { action: 'verify_note', note_id: 'worker-note-1' },
        { signal: new AbortController().signal },
      );
      expect(verifyRes['status']).toBe('verified');

      const lintRes = await scribeLint.execute({}, { signal: new AbortController().signal });
      expect(lintRes['severity']).toBe('clean');
      const lintRendered = scribeLint.output.render({}, lintRes)[0]?.text ?? '';
      expect(lintRendered).toContain('Flow/Link Coverage:');

      const archiveRes = await scribeMaintain.execute(
        { action: 'archive_note', note_id: 'worker-note-1' },
        { signal: new AbortController().signal },
      );
      expect(archiveRes['status']).toBe('archived');
      expect((await ctx.workbenchGraph.look(repo, 'note:worker-note-1')).status).toBe('not_found');

      const secretaryNote = registered['secretary']!.find(t => t.name === 'note_record')!;
      const execCtx = { signal: new AbortController().signal };
      const note = {
        anchor: 'module:app',
        topic: 'PRD review',
        conclusion: 'Use the PRD as the review baseline.',
        basis_paths: ['docs/PRD.md'],
        body: 'Agreed during planning.',
      };
      for (const kind of [undefined, 'decision', 'preference', 'open_question', 'tradeoff', 'convention']) {
        const id = `secretary-${kind ?? 'default'}`;
        const result = await secretaryNote.execute({ ...note, note_id: id, ...(kind ? { kind, trust_state: 'observed' } : {}) }, execCtx);
        expect(result['status']).toBe('recorded');
        const saved = await ctx.workbenchGraph.look(repo, `note:${id}`);
        expect(saved.data['note']).toMatchObject({ kind: kind ?? 'decision', trustState: 'observed' });
      }
      for (const fields of [
        { kind: 'flow' },
        { kind: 'link' },
        { kind: 'reflection' },
        { kind: 'decision', trust_state: 'verified' },
        { kind: 'decision', supersedes: 'secretary-decision' },
      ]) {
        const result = await secretaryNote.execute({ ...note, note_id: 'secretary-denied', ...fields }, execCtx);
        expect(result['status'], JSON.stringify(fields)).toBe('rejected');
      }
      expect((await ctx.workbenchGraph.look(repo, 'note:secretary-denied')).status).toBe('not_found');
    } finally {
      await fork.dispose();
    }
  });

  it('Astra 深度稳健性验证：跨空库重建识别 Git 基准漂移、保留 external_edit、CAS 并发拒绝、目录锚点报错与 16KiB 上限', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await mkdir(join(repo, 'src/core'), { recursive: true });
    await writeFile(join(repo, 'docs/PRD.md'), '# PRD v1\n', 'utf8');
    await writeFile(join(repo, 'src/core/main.ts'), 'export const v = 1;\n', 'utf8');

    await graph.writeArchitecture(repo, {
      modules: ['core'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core module',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    const r1 = await graph.recordNote(repo, {
      noteId: 'adr-git-portable',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'PRD Rule',
      conclusion: 'Follow v1.',
      basisPaths: ['docs/PRD.md'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: 'Body v1',
    });
    expect(r1.writeRev).toBe(1);

    // 1) 同 noteId 拒绝切换 bucket；旧 expectedWriteRev 触发 conflict。
    const moveBucketRes = await graph.recordNote(repo, {
      noteId: 'adr-git-portable',
      bucket: 'other',
      anchor: 'module:core',
      topic: 'Move',
      conclusion: 'Should fail.',
      body: 'x',
    });
    expect(moveBucketRes.status).toBe('rejected');

    const rev2 = await graph.recordNote(repo, {
      noteId: 'adr-git-portable',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'PRD Rule',
      conclusion: 'Follow v1.',
      body: 'Body v1 updated',
      expectedWriteRev: r1.writeRev,
    });
    expect(rev2.status).toBe('recorded');
    expect(rev2.writeRev).toBe(2);

    const staleVerify = await graph.verifyNote(repo, 'adr-git-portable', { actorRole: 'scribe', expectedWriteRev: 1 });
    expect(staleVerify.status).toBe('conflict');
    const staleArchive = await graph.archiveNote(repo, 'adr-git-portable', { expectedWriteRev: 1 });
    expect(staleArchive.status).toBe('conflict');

    // 2) 全新空 SQLite DB 重建索引（模拟新 worktree）：PRD 被改后必须直接通过写入笔记头的 basisHashes 检出漂移。
    await writeFile(join(repo, 'docs/PRD.md'), '# PRD v2 breaking\n', 'utf8');
    const freshDb = new DatabaseSync(':memory:');
    const freshStore = wrapDatabaseSync(freshDb);
    ensureWorkbenchSchema(freshStore);
    const freshGraph = new WorkbenchGraphService({ store: freshStore });
    try {
      const freshReport = await freshGraph.lintKnowledge(repo);
      expect(freshReport.severity).toBe('recommended');
      expect(freshReport.triggeredRules).toContain('p1:high_priority_basis_changed');
      // 同一时间 look(note) 不得展示互相矛盾的 verified + [changed]。
      const noteLook = await freshGraph.look(repo, 'note:adr-git-portable');
      expect(noteLook.summary).toContain('Freshness: stale:basis_changed');
      expect(noteLook.summary).toContain('docs/PRD.md [changed]');
    } finally {
      await freshGraph.close();
      freshDb.close();
    }

    // 3) 多原因保留：先对 PRD v2 核验，随后从外部改写笔记引入 external_edit，再临时删又恢复 basis 文件，external_edit 绝不能被误清。
    await graph.verifyNote(repo, 'adr-git-portable', { actorRole: 'scribe', updatedBy: 'scribe' });
    const rawSaved = await import('node:fs/promises').then(m => m.readFile(join(repo, '.workbench/notes/core/adr-git-portable.md')));
    const parsedSaved = decodeNoteFile('.workbench/notes/core/adr-git-portable.md', new Uint8Array(rawSaved));
    if (typeof parsedSaved === 'string') throw new Error(parsedSaved);
    await writeFile(
      join(repo, '.workbench/notes/core/adr-git-portable.md'),
      encodeNoteFile({ ...parsedSaved, conclusion: 'External tweak keeping basisHashes.' }),
    );
    const extRec = await graph.reconcile(repo, { trigger: 'manual' });
    expect(extRec.stalePaths).toContain('.workbench/notes/core/adr-git-portable.md');
    await unlink(join(repo, 'docs/PRD.md'));
    await graph.reconcile(repo, { trigger: 'manual' });
    await writeFile(join(repo, 'docs/PRD.md'), '# PRD v2 breaking\n', 'utf8');
    const restoredRec = await graph.reconcile(repo, { trigger: 'manual' });
    expect(restoredRec.stalePaths).toContain('.workbench/notes/core/adr-git-portable.md');

    // 4) classifyFragmentedModule 仅统计模块自有目录：1 源码 + 1 外部 PRD 不应建议拆分模块。
    expect(
      classifyFragmentedModule(
        [['src/core/a.ts'], ['docs/PRD.md']],
        ['src/core'],
        1,
      ).suggestion,
    ).toBe('compress_notes');

    // 5) 目录当作 file: 锚点 + 损坏笔记 + flow 多悬空跳统计 + 16 KiB 整包输出预算。
    await graph.recordNote(repo, {
      noteId: 'flow-bad-dir',
      anchor: 'module:core',
      extraAnchors: ['file:src/core', 'module:ghost'],
      kind: 'flow',
      topic: 'Bad Hops',
      conclusion: 'Two broken extra anchors.',
      basisPaths: ['docs/PRD.md'],
      body: '正文 '.repeat(4000),
    });
    await writeFile(join(repo, '.workbench/notes/core/corrupt-note.md'), 'not-a-valid-note-header', 'utf8');
    const badReport = await graph.lintKnowledge(repo);
    expect(badReport.severity).toBe('required');
    expect(badReport.triggeredRules).toContain('p0:decode_errors');
    expect(badReport.triggeredRules).toContain('p0:broken_anchors');
    expect(badReport.flowCoverage.danglingFlowHops).toBe(2);

    const bigLook = await graph.look(repo, 'note:flow-bad-dir');
    expect(Buffer.byteLength(JSON.stringify(bigLook), 'utf8')).toBeLessThanOrEqual(16 * 1024);
    const modLook = await graph.look(repo, 'module:core');
    expect(Buffer.byteLength(JSON.stringify(modLook), 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('recordNote 修订省略 kind 时保留原类型，且 bootstrapArchitecture 自动折叠成环 src 子分桶为合法 DAG', async () => {
    await mkdir(join(repo, '.workbench/modules'), { recursive: true });
    await graph.writeArchitecture(repo, {
      modules: ['core'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core module',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    });

    // 1) 写入 kind: 'decision'，随后修订同 noteId 但省略 kind，必须保留 'decision' 而非静默降级为 'understanding'。
    const first = await graph.recordNote(repo, {
      noteId: 'keep-decision-kind',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Keep Kind',
      conclusion: 'Initial decision.',
      body: 'v1',
    });
    expect(first.status).toBe('recorded');
    const second = await graph.recordNote(repo, {
      noteId: 'keep-decision-kind',
      anchor: 'module:core',
      topic: 'Keep Kind',
      conclusion: 'Updated decision.',
      body: 'v2',
    });
    expect(second.status).toBe('recorded');
    const looked = await graph.look(repo, 'note:keep-decision-kind');
    expect((looked.data as { note?: { kind?: string } }).note?.kind).toBe('decision');

    // 2) 构造 src/alpha <-> src/beta 互引与独立的 src/leaf 子目录，冷启动 bootstrap 应仅折叠成环子分桶而保留 src-leaf，并形成无环 DAG。
    const bootRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-boot-dag-'));
    try {
      await mkdir(join(bootRepo, 'src/alpha'), { recursive: true });
      await mkdir(join(bootRepo, 'src/beta'), { recursive: true });
      await mkdir(join(bootRepo, 'src/leaf'), { recursive: true });
      await writeFile(join(bootRepo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }), 'utf8');
      await writeFile(join(bootRepo, 'src/leaf/util.ts'), 'export const LEAF = 1;\n', 'utf8');
      await writeFile(join(bootRepo, 'src/alpha/a.ts'), "import { b } from '../beta/b.js';\nimport { LEAF } from '../leaf/util.js';\nexport const a = () => b() + LEAF;\n", 'utf8');
      await writeFile(join(bootRepo, 'src/beta/b.ts'), "import { a } from '../alpha/a.js';\nexport const b = () => (a ? 1 : 0);\n", 'utf8');

      const bootRes = await graph.bootstrapArchitecture(bootRepo);
      expect(bootRes.modules).toBe(2);
      const cmpRes = await graph.compareArchitecture(bootRepo);
      expect(cmpRes.status).toBe('ready');
      expect(cmpRes.catalogConflicts).toEqual([]);
      const loaded = await graph.loadArchitecture(bootRepo);
      expect(loaded.modules.map(m => m.id).sort()).toEqual(['src', 'src-leaf']);
    } finally {
      await rm(bootRepo, { recursive: true, force: true });
    }
  });

  it('中文与阶段收口默认阈值放宽：observed 默认 16 触发、单模块默认 12 条 / 16 KiB 内不误报', async () => {
    const baseDriftInput = {
      anchor: { scope: 'knowledge' as const, gitHeadOid: null, dirtyCount: 0, probeKind: 'not_git' as const },
      totalNotes: 10,
      codeCoverageStatus: 'ready' as const,
      catalogConflicts: 0,
      decodeErrors: [],
      brokenAnchors: [],
      missingBasisFiles: [],
      changedBasisNotes: [],
      unbaselinedBasisNotes: [],
      basisAccessErrors: [],
      unownedSourceFiles: [],
      unownedSourceDirs: [],
      oversizedNotes: [],
      fragmentedModules: [],
      flowCoverage: {
        totalFlowAndLinkNotes: 0,
        verifiedFlowAndLinkNotes: 0,
        staleFlowAndLinkNotes: 0,
        danglingFlowHops: 0,
      },
    };

    const tenObserved = evaluateKnowledgeDrift({ ...baseDriftInput, unverifiedObservedCount: 10 });
    expect(tenObserved.severity).toBe('clean');
    expect(tenObserved.triggeredRules).not.toContain('p2:observed_backlog');

    const sixteenObserved = evaluateKnowledgeDrift({ ...baseDriftInput, unverifiedObservedCount: 16 });
    expect(sixteenObserved.severity).toBe('advisory');
    expect(sixteenObserved.triggeredRules).toContain('p2:observed_backlog');

    // 在单模块下写入 9 条总正文约 10 KiB 的已核验笔记，默认配置下不应触发 fragmented_modules。
    await mkdir(join(repo, '.workbench/modules'), { recursive: true });
    await mkdir(join(repo, 'src/mod'), { recursive: true });
    await writeFile(join(repo, 'src/mod/index.ts'), 'export const ok = true;\n', 'utf8');
    await graph.writeArchitecture(repo, {
      modules: ['mod'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await graph.writeModule(repo, {
      id: 'mod',
      name: 'Module',
      responsibility: 'Balanced module',
      paths: ['src/mod'],
      interfaces: [],
      dependsOn: [],
    });

    for (let i = 1; i <= 9; i += 1) {
      const rec = await graph.recordNote(repo, {
        noteId: `mod-n${i}`,
        anchor: 'module:mod',
        kind: 'understanding',
        topic: `知识点 ${i}`,
        conclusion: `结论 ${i}`,
        basisPaths: ['src/mod/index.ts'],
        actorRole: 'scribe',
        updatedBy: 'scribe',
        trustState: 'verified',
        body: '文'.repeat(380), // ~1140 B * 9 ≈ 10260 B
      });
      expect(rec.status).toBe('recorded');
      await graph.verifyNote(repo, `mod-n${i}`, { actorRole: 'scribe', updatedBy: 'scribe' });
    }

    const defaultReport = await graph.lintKnowledge(repo);
    expect(defaultReport.p2Hygiene.fragmentedModules).toEqual([]);
    expect(defaultReport.triggeredRules).not.toContain('p2:fragmented_modules');

    const strictOverride = await graph.lintKnowledge(repo, { maxModuleNotes: 2 });
    expect(strictOverride.p2Hygiene.fragmentedModules.map(m => m.moduleId)).toContain('mod');
  });
});
