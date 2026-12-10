import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { CodeAnalysisService, PathBoundary } from '@dsh-workbench/code-analysis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_CODEC_REV,
  WorkbenchGraphService,
  createScribeMaintenanceTools,
  createWorkbenchGraphTools,
  decodeNoteFile,
  encodeNoteFile,
  ensureWorkbenchSchema,
  formatAnchorString,
  parseAnchorString,
  renderTreeView,
  withFallbackExclOsLock,
  wrapDatabaseSync,
  type EdgeAnchorV1,
  type NoteFileV1,
} from '../src/index.js';
import {
  acquireFileGraphCaptureTicket,
  captureWorkspaceSnapshotWindow,
  computeWorkspaceSourceManifest,
  listNotesByAnchors,
  loadReadyFileGraphSnapshot,
  persistObservedFileGraphSnapshot,
} from '../src/knowledge-store-ops.js';
import {
  renderModuleDocView,
  renderSearchMarkdown,
  renderTraceView,
} from '../src/topology-views.js';
import { repoKeyFor } from '../src/note-helpers.js';
import * as workbenchGraphPlugin from '../src/index.js';
import type { DshToolDefinition } from '../src/tools.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 10_000 });
  return stdout.trim();
}

async function initGitRepo(prefix = 'dsh-wb-topo-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await mkdir(join(dir, 'src/core'), { recursive: true });
  await mkdir(join(dir, 'src/api'), { recursive: true });
  await mkdir(join(dir, 'src/types'), { recursive: true });
  await writeFile(
    join(dir, 'src/core/calc.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  await writeFile(
    join(dir, 'src/types/shared.ts'),
    'export interface CalcInput { a: number; b: number }\n',
    'utf8',
  );
  await writeFile(
    join(dir, 'src/api/handler.ts'),
    "import { add } from '../core/calc.js';\nimport type { CalcInput } from '../types/shared.js';\nexport function handle(inp: CalcInput): number {\n  return add(inp.a, inp.b);\n}\n",
    'utf8',
  );
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('topology-views & hardening (single entity + 4 views + role/supersedes)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  function createService(): { db: DatabaseSync; ca: CodeAnalysisService; svc: WorkbenchGraphService } {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);
    const ca = new CodeAnalysisService();
    const svc = new WorkbenchGraphService({ store, resolveCodeAnalysis: () => ca });
    cleanups.push(async () => {
      await svc.close();
      await ca.close();
      db.close();
    });
    return { db, ca, svc };
  }

  it('Group 1: Codec 往返 EdgeAnchorV1 / docOrder / basisPolicy / steps、旧笔记字节兼容与 CURRENT_CODEC_REV=6 重建索引', async () => {
    expect(CURRENT_CODEC_REV).toBe(6);

    const formalEdge: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'formal',
      from: { kind: 'interface', moduleId: 'mod:a:1', interfaceId: 'v1->v2#ok' },
      to: { kind: 'module', moduleId: 'mod:b' },
      key: 'dep_key_1',
    };
    const importEdge: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'import',
      from: { kind: 'file', path: 'src/a->b.ts' },
      to: { kind: 'file', path: 'src/c#d.ts' },
    };
    const dynamicEdge: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'dynamic',
      from: { kind: 'module', moduleId: 'api' },
      to: { kind: 'module', moduleId: 'core' },
      key: 'hook:dispatch',
    };

    for (const edge of [formalEdge, importEdge, dynamicEdge]) {
      const formatted = formatAnchorString(edge);
      expect(parseAnchorString(formatted)).toEqual(edge);
    }

    // 拒绝嵌套 edge 与空白/非法 key
    const nestedRaw = `edge:formal:${encodeURIComponent(formatAnchorString(importEdge))}->${encodeURIComponent('module:core')}#k1`;
    expect(parseAnchorString(nestedRaw)).toBeNull();
    expect(parseAnchorString('edge:formal:module%3Aa->module%3Ab#bad key')).toBeNull();
    expect(parseAnchorString('edge:import:module%3Aa->file%3Asrc%2Fb.ts')).toBeNull();

    // 旧格式笔记字节级保持一致（省略 undefined 新字段）
    const legacyBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Legacy Topic',
      conclusion: 'Legacy conclusion',
      basisFiles: [],
      body: 'Legacy body',
    });
    const legacyText = new TextDecoder().decode(legacyBytes);
    expect(legacyText).not.toContain('docOrder');
    expect(legacyText).not.toContain('basisPolicy');
    expect(legacyText).not.toContain('steps');

    // steps 仅允许 kind='flow'，且必须前后首尾相连
    const badKindSteps = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Bad Steps',
      conclusion: 'Not a flow',
      basisFiles: [],
      steps: [{ via: dynamicEdge, label: 'step 1' }],
      body: 'Body',
    });
    expect(typeof decodeNoteFile('.workbench/notes/core/bad.md', badKindSteps)).toBe('string');

    const disjointSteps = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'flow',
      topic: 'Disjoint',
      conclusion: 'Disjoint steps',
      basisFiles: [],
      steps: [
        { via: { kind: 'edge', source: 'formal', from: { kind: 'module', moduleId: 'a' }, to: { kind: 'module', moduleId: 'b' }, key: 'k1' } },
        { via: { kind: 'edge', source: 'formal', from: { kind: 'module', moduleId: 'c' }, to: { kind: 'module', moduleId: 'd' }, key: 'k2' } },
      ],
      body: 'Body',
    });
    expect(typeof decodeNoteFile('.workbench/notes/core/disjoint.md', disjointSteps)).toBe('string');

    const validFlowBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'api' },
      extraAnchors: [importEdge],
      kind: 'flow',
      topic: 'Valid Flow',
      conclusion: 'Connected steps',
      basisFiles: ['src/api/handler.ts'],
      docOrder: 2,
      basisPolicy: 'export-contract',
      steps: [
        {
          via: { kind: 'edge', source: 'import', from: { kind: 'file', path: 'src/api/handler.ts' }, to: { kind: 'file', path: 'src/core/calc.ts' } },
          label: 'call add',
        },
        {
          via: { kind: 'edge', source: 'dynamic', from: { kind: 'file', path: 'src/core/calc.ts' }, to: { kind: 'module', moduleId: 'core' }, key: 'emit' },
        },
      ],
      body: 'Flow body',
    });
    const decoded = decodeNoteFile('.workbench/notes/api/valid-flow.md', validFlowBytes);
    expect(typeof decoded).toBe('object');
    expect((decoded as NoteFileV1).docOrder).toBe(2);
    expect((decoded as NoteFileV1).basisPolicy).toBe('export-contract');
    expect((decoded as NoteFileV1).steps).toHaveLength(2);

    // codec_rev=5 旧行在 reconcile 时自动重编码索引升级到 CURRENT_CODEC_REV=6 并补齐 anchors[]
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();
    await svc.recordNote(repo, {
      noteId: 'rev-note',
      anchor: 'module:core',
      extraAnchors: ['file:src/core/calc.ts'],
      kind: 'understanding',
      topic: 'Rev Check',
      conclusion: 'Test reindex on rev bump.',
      body: 'Body',
    });
    db.prepare("UPDATE workbench_knowledge_files SET codec_rev = 5, meta_json = json_remove(meta_json, '$.anchors') WHERE entity_id = 'rev-note'").run();
    await svc.reconcile(repo, { trigger: 'manual' });
    const upgraded = db.prepare("SELECT codec_rev, meta_json FROM workbench_knowledge_files WHERE entity_id = 'rev-note'").get() as {
      codec_rev: number;
      meta_json: string;
    };
    expect(upgraded.codec_rev).toBe(6);
    expect(JSON.parse(upgraded.meta_json).anchors).toEqual(['module:core', 'file:src/core/calc.ts']);
  });

  it('Group 2: 严格维持 6 张 SQLite 表、meta_json.anchors[] 去重反查、flow.steps 不污染模块锚点', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    await svc.recordNote(repo, {
      noteId: 'flow-isolated',
      anchor: 'module:api',
      extraAnchors: ['module:api'],
      kind: 'flow',
      topic: 'Flow Isolation',
      conclusion: 'API handles request',
      basisPaths: ['src/api/handler.ts'],
      steps: [
        {
          via: {
            kind: 'edge',
            source: 'import',
            from: { kind: 'file', path: 'src/api/handler.ts' },
            to: { kind: 'file', path: 'src/core/calc.ts' },
          },
          label: 'calls calc',
        },
        {
          via: {
            kind: 'edge',
            source: 'dynamic',
            from: { kind: 'file', path: 'src/core/calc.ts' },
            to: { kind: 'module', moduleId: 'secret_mid' },
            key: 'hop',
          },
        },
      ],
      body: 'Flow body',
    });

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual([
      'workbench_arch_snapshots',
      'workbench_code_files',
      'workbench_epics',
      'workbench_gate_runs',
      'workbench_knowledge_files',
      'workbench_notes_fts',
    ]);

    const row = db.prepare("SELECT meta_json FROM workbench_knowledge_files WHERE entity_id = 'flow-isolated'").get() as { meta_json: string };
    expect(JSON.parse(row.meta_json).anchors).toEqual(['module:api']);

    const host = (svc as unknown as { asHost(): Parameters<typeof listNotesByAnchors>[0] }).asHost();
    const rk = repoKeyFor(await import('node:fs/promises').then(m => m.realpath(repo)));
    expect(listNotesByAnchors(host, rk, 'main', ['module:api', 'module:api']).map(n => n.noteId)).toEqual(['flow-isolated']);
    expect(listNotesByAnchors(host, rk, 'main', ['module:secret_mid', 'file:src/core/calc.ts'])).toEqual([]);
  });

  it('Group 3: basisPolicy=content 默认实现改动标 basis_changed；export-contract 豁免匹配签名并捕获破坏性/解析失败变更', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    await svc.recordNote(repo, {
      noteId: 'note-content',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'Content policy',
      conclusion: 'Default content policy.',
      basisPaths: ['src/core/calc.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Tracks exact file content.',
    });
    await svc.recordNote(repo, {
      noteId: 'note-contract',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'Contract policy',
      conclusion: 'Export contract policy.',
      basisPaths: ['src/core/calc.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Tracks exported signature.',
    });

    // 1) 纯实现体修改：content 标 basis_changed，export-contract 保持 verified
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  // impl changed\n  return (a + b) * 1;\n}\n',
      'utf8',
    );
    await svc.reconcile(repo, { trigger: 'manual' });

    const lookContentImpl = await svc.look(repo, 'note:note-content');
    expect(lookContentImpl.data['effectiveVerifyReason']).toBe('basis_changed');
    expect(lookContentImpl.data['effectiveStatus']).toBe('stale');

    const lookContractImpl = await svc.look(repo, 'note:note-contract');
    expect(lookContractImpl.data['effectiveVerifyState']).toBeNull();
    expect(lookContractImpl.data['effectiveStatus']).toBe('verified');
    expect(lookContractImpl.data['implOnlyChangedPaths']).toEqual(['src/core/calc.ts']);

    // 2) 破坏性导出签名或语法损坏（降级 unsupported/error）：export-contract 也必须标记 basis_changed
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export = { broken: 1 };\n',
      'utf8',
    );
    await svc.reconcile(repo, { trigger: 'manual' });
    const lookContractBroken = await svc.look(repo, 'note:note-contract');
    expect(lookContractBroken.data['effectiveVerifyReason']).toBe('basis_changed');
    expect(lookContractBroken.data['effectiveStatus']).toBe('stale');
  });

  it('Group 4: Worker 写权限封洞与 supersedes 环/缺失/自引用拒绝', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    // Scribe 先创建一条 verified 笔记
    const base = await svc.recordNote(repo, {
      noteId: 'scribe-verified',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Scribe ADR',
      conclusion: 'Original verified decision.',
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: 'Details.',
    });
    expect(base.status).toBe('recorded');

    // 1) Worker 尝试写入 verified -> rejected
    const rejVerified = await svc.recordNote(repo, {
      noteId: 'w-try-verified',
      anchor: 'module:core',
      topic: 'Try Verified',
      conclusion: 'Should fail',
      trustState: 'verified',
      actorRole: 'worker',
      body: 'Body',
    });
    expect(rejVerified.status).toBe('rejected');

    // 2) Worker 尝试传 supersedes -> rejected
    const rejSup = await svc.recordNote(repo, {
      noteId: 'w-try-sup',
      anchor: 'module:core',
      topic: 'Try Supersedes',
      conclusion: 'Should fail',
      supersedes: 'scribe-verified',
      actorRole: 'worker',
      body: 'Body',
    });
    expect(rejSup.status).toBe('rejected');

    // 3) Worker 尝试伪造 updatedBy='scribe' -> 强制写为 'worker'
    const okWorker = await svc.recordNote(repo, {
      noteId: 'w-spoof',
      anchor: 'module:core',
      topic: 'Spoof UpdatedBy',
      conclusion: 'Worker note.',
      updatedBy: 'scribe',
      actorRole: 'worker',
      body: 'Body',
    });
    expect(okWorker.status).toBe('recorded');
    const spoofLook = await svc.look(repo, 'note:w-spoof');
    expect((spoofLook.data['note'] as NoteFileV1).updatedBy).toBe('worker');
    expect((spoofLook.data['note'] as NoteFileV1).trustState).toBe('observed');

    // 4) Worker 原地修订已有 verified 笔记 -> 降级为 observed
    const workerRev = await svc.recordNote(repo, {
      noteId: 'scribe-verified',
      anchor: 'module:core',
      topic: 'Scribe ADR',
      conclusion: 'Worker modified conclusion.',
      actorRole: 'worker',
      body: 'Edited by worker.',
    });
    expect(workerRev.status).toBe('recorded');
    const revLook = await svc.look(repo, 'note:scribe-verified');
    expect((revLook.data['note'] as NoteFileV1).trustState).toBe('observed');
    expect((revLook.data['note'] as NoteFileV1).updatedBy).toBe('worker');

    // 5) 非法 supersedes：自引用、不存在目标、成环（使用合法 scribe 角色以精准测试拓扑环/目标校验）
    const selfSup = await svc.recordNote(repo, {
      noteId: 'self-sup',
      anchor: 'module:core',
      topic: 'Self',
      conclusion: 'Self',
      actorRole: 'scribe',
      supersedes: 'self-sup',
      body: 'Body',
    });
    expect(selfSup.status).toBe('rejected');

    const missingSup = await svc.recordNote(repo, {
      noteId: 'missing-sup',
      anchor: 'module:core',
      topic: 'Missing',
      conclusion: 'Missing',
      actorRole: 'scribe',
      supersedes: 'nonexistent-note',
      body: 'Body',
    });
    expect(missingSup.status).toBe('rejected');

    await svc.recordNote(repo, {
      noteId: 'chain-a',
      anchor: 'module:core',
      topic: 'Chain',
      conclusion: 'A',
      actorRole: 'scribe',
      body: 'A',
    });
    await svc.recordNote(repo, {
      noteId: 'chain-b',
      anchor: 'module:core',
      topic: 'Chain',
      conclusion: 'B',
      actorRole: 'scribe',
      supersedes: 'chain-a',
      body: 'B',
    });
    const cycleSup = await svc.recordNote(repo, {
      noteId: 'chain-a',
      anchor: 'module:core',
      topic: 'Chain',
      conclusion: 'A->B cycle',
      actorRole: 'scribe',
      supersedes: 'chain-b',
      body: 'Cycle',
    });
    expect(cycleSup.status).toBe('rejected');
  });

  it('Group 5: 安全 supersedes 折叠、失效/跨域/多后继不折叠、lint 告警与直读 note:<id> 保留提示', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    await svc.writeArchitecture(repo, { modules: ['core', 'api'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });

    // 1) 同域 Scribe verified 后继 -> 正常折叠
    await svc.recordNote(repo, {
      noteId: 'adr-v1',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Same Scope Rule',
      conclusion: 'Old v1 conclusion.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'v1',
    });
    await svc.recordNote(repo, {
      noteId: 'adr-v2',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Same Scope Rule',
      conclusion: 'New v2 verified conclusion.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'adr-v1',
      body: 'v2',
    });

    const modFold = await svc.look(repo, 'module:core');
    expect(modFold.summary).toContain('adr-v2');
    expect(modFold.summary).not.toContain('adr-v1');

    // 直读 note:adr-v1 仍可读原文并附带 Superseded By 提示
    const directOld = await svc.look(repo, 'note:adr-v1');
    expect(directOld.status).toBe('ready');
    expect(directOld.summary).toContain('Old v1 conclusion.');
    expect(directOld.summary).toContain('Superseded By: `note:adr-v2`');

    // 2) 跨作用域（不同 topic）或 stale 后继 -> 不折叠
    await svc.recordNote(repo, {
      noteId: 'adr-diff-topic',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Different Scope',
      conclusion: 'Cross scope.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'adr-v2',
      body: 'diff',
    });
    const modDiff = await svc.look(repo, 'module:core');
    expect(modDiff.summary).toContain('adr-v2');
    expect(modDiff.summary).toContain('adr-diff-topic');

    // 3) 多竞争 verified 同域后继 -> 不折叠且 lintKnowledge 报 supersedesIssues
    await svc.recordNote(repo, {
      noteId: 'comp-base',
      anchor: 'module:api',
      kind: 'decision',
      topic: 'API Policy',
      conclusion: 'Base.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'base',
    });
    await svc.recordNote(repo, {
      noteId: 'comp-s1',
      anchor: 'module:api',
      kind: 'decision',
      topic: 'API Policy',
      conclusion: 'Succ 1.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'comp-base',
      body: 's1',
    });
    await svc.recordNote(repo, {
      noteId: 'comp-s2',
      anchor: 'module:api',
      kind: 'decision',
      topic: 'API Policy',
      conclusion: 'Succ 2.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'comp-base',
      body: 's2',
    });

    const apiLook = await svc.look(repo, 'module:api');
    expect(apiLook.summary).toContain('comp-base');
    expect(apiLook.summary).toContain('comp-s1');
    expect(apiLook.summary).toContain('comp-s2');

    const lintRes = await svc.lintKnowledge(repo);
    expect(lintRes.supersedesIssues?.some(i => i.reason === 'competing_verified_successors:comp-base')).toBe(true);
    expect(lintRes.triggeredRules).toContain('p1:supersedes_issues');

    // 验证边锚点体检：dangling_formal_edge & dangling_import_edge & dynamic_edge_missing_basis & supersedes_cycle
    await svc.recordNote(repo, {
      noteId: 'bad-formal-edge',
      anchor: {
        kind: 'edge',
        source: 'formal',
        from: { kind: 'module', moduleId: 'api' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'missing',
      },
      kind: 'link',
      topic: 'Bad Formal',
      conclusion: 'No formal dep.',
      body: 'Body',
    });
    await svc.recordNote(repo, {
      noteId: 'bad-import-edge',
      anchor: {
        kind: 'edge',
        source: 'import',
        from: { kind: 'file', path: 'src/core/calc.ts' },
        to: { kind: 'file', path: 'src/api/handler.ts' },
      },
      kind: 'link',
      topic: 'Bad Import',
      conclusion: 'Calc does not import handler.',
      body: 'Body',
    });
    // 绕过 recordNote 注入一条 supersedes 环路文件
    const cycA = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Cyc A',
      conclusion: 'A',
      basisFiles: [],
      supersedes: 'cyc-b',
      body: 'A',
    });
    const cycB = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Cyc B',
      conclusion: 'B',
      basisFiles: [],
      supersedes: 'cyc-a',
      body: 'B',
    });
    await writeFile(join(repo, '.workbench/notes/core/cyc-a.md'), cycA);
    await writeFile(join(repo, '.workbench/notes/core/cyc-b.md'), cycB);

    const edgeLint = await svc.lintKnowledge(repo);
    expect(edgeLint.p0Broken.brokenAnchors.some(b => b.noteId === 'bad-formal-edge' && b.reason === 'dangling_formal_edge')).toBe(true);
    expect(edgeLint.p0Broken.brokenAnchors.some(b => b.noteId === 'bad-import-edge' && b.reason === 'dangling_import_edge')).toBe(true);
    expect(edgeLint.supersedesIssues?.some(i => i.noteId === 'cyc-a' && i.reason === 'supersedes_cycle')).toBe(true);
    void db;
  });

  it('Group 6: Search 排序（粗粒度相关性优先，同梯队 verified > observed > pending > stale）与 format=md/json 渲染', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    // 4 条同 topic 完全匹配的笔记，覆盖 4 种有效状态
    await svc.recordNote(repo, {
      noteId: 'rank-stale',
      anchor: 'module:core',
      topic: 'RoutingEngine',
      conclusion: 'stale note',
      basisPaths: ['src/core/calc.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'RoutingEngine details',
    });
    await svc.recordNote(repo, {
      noteId: 'rank-pending',
      anchor: 'module:core',
      topic: 'RoutingEngine',
      conclusion: 'pending note',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'RoutingEngine details',
    });
    await svc.recordNote(repo, {
      noteId: 'rank-observed',
      anchor: 'module:core',
      topic: 'RoutingEngine',
      conclusion: 'observed note',
      trustState: 'observed',
      body: 'RoutingEngine details',
    });
    await svc.recordNote(repo, {
      noteId: 'rank-verified',
      anchor: 'module:core',
      topic: 'RoutingEngine',
      conclusion: 'verified note',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'RoutingEngine details',
    });
    // 仅在 body 命中的 verified 笔记（相关性梯队较低，必须排在同梯队后面）
    await svc.recordNote(repo, {
      noteId: 'rank-body-only',
      anchor: 'module:core',
      topic: 'Unrelated Title',
      conclusion: 'Unrelated conclusion',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Mentions RoutingEngine inside body only.',
    });

    // 制造 rank-stale 失效与 rank-pending 待复核
    db.prepare(
      "UPDATE workbench_knowledge_files SET verify_state = 'needs_verification', verify_reason = 'basis_changed', meta_json = json_set(meta_json, '$.verifyReasons', json('[\"basis_changed\"]')) WHERE entity_id = 'rank-stale'",
    ).run();
    db.prepare(
      "UPDATE workbench_knowledge_files SET verify_state = 'needs_verification', verify_reason = 'external_edit', meta_json = json_set(meta_json, '$.verifyReasons', json('[\"external_edit\"]')) WHERE entity_id = 'rank-pending'",
    ).run();

    const jsonFind = await svc.find(repo, 'RoutingEngine', { kind: 'note', freshnessMode: 'cache_first' });
    expect(jsonFind.hits.map(h => h.id)).toEqual([
      'rank-verified',
      'rank-observed',
      'rank-pending',
      'rank-stale',
      'rank-body-only',
    ]);
    expect(jsonFind.staleMatchCount).toBe(1);
    expect(jsonFind.markdown).toBeUndefined();

    const mdFind = await svc.find(repo, 'RoutingEngine', {
      kind: 'note',
      limit: 2,
      format: 'md',
      freshnessMode: 'cache_first',
    });
    expect(mdFind.markdown).toBeDefined();
    expect(mdFind.markdown).toContain('### 1. RoutingEngine [verified]');
    expect(mdFind.markdown).toContain('### 2. RoutingEngine [observed]');
    expect(mdFind.markdown).toContain('+3 more');
    expect(Buffer.byteLength(mdFind.markdown!, 'utf8')).toBeLessThanOrEqual(8 * 1024);
  });

  it('Group 7: Doc 视图 50 笔记章节编排、extraAnchors 分离、12 KiB 块分页与 cursor、depth=1 零调用 vs depth=2 符号渲染、文件视图卡片', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { ca, svc } = createService();

    await svc.writeArchitecture(repo, { modules: ['core', 'api'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core module',
      paths: ['src/core'],
      interfaces: [{ id: 'calc', description: 'calc iface', paths: ['src/core/calc.ts'] }],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API module',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });

    // 写入 50 条长度充足的模块笔记以触发 12 KiB 块边界分页
    await svc.recordNote(repo, {
      noteId: 'doc-pinned',
      anchor: 'module:core',
      kind: 'understanding',
      topic: 'Pinned Overview',
      conclusion: 'Must appear first via docOrder.',
      docOrder: 0,
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Pinned.',
    });
    const kinds = ['understanding', 'decision', 'convention', 'open_question'] as const;
    for (let i = 1; i <= 50; i += 1) {
      await svc.recordNote(repo, {
        noteId: `doc-n-${String(i).padStart(2, '0')}`,
        anchor: 'module:core',
        kind: kinds[i % kinds.length]!,
        topic: `Chapter Note ${String(i).padStart(2, '0')}`,
        conclusion: `Detailed conclusion ${i}: ${'segment '.repeat(26)}`,
        basisPaths: ['src/core/calc.ts'],
        trustState: i % 2 === 0 ? 'verified' : 'observed',
        actorRole: i % 2 === 0 ? 'scribe' : 'worker',
        body: 'Note body.',
      });
    }
    // 1 条仅通过 extraAnchors 关联的笔记，1 条接口子笔记
    await svc.recordNote(repo, {
      noteId: 'doc-extra-only',
      anchor: 'module:api',
      extraAnchors: ['module:core'],
      kind: 'link',
      topic: 'Cross Reference',
      conclusion: 'API delegates arithmetic to core.',
      body: 'Extra link.',
    });
    await svc.recordNote(repo, {
      noteId: 'doc-iface-sub',
      anchor: 'interface:core/calc',
      kind: 'convention',
      topic: 'Calc Interface',
      conclusion: 'Interface-level detail.',
      body: 'Sub detail.',
    });

    const symSpy = vi.spyOn(ca, 'querySymbols');
    const fgSpy = vi.spyOn(ca, 'captureFileGraph');
    const sigSpy = vi.spyOn(ca, 'computeSymbolSignatureMap');

    const page1 = await svc.look(repo, 'module:core', { depth: 1, freshnessMode: 'hybrid' });
    expect(page1.status).toBe('ready');
    expect(page1.view).toBe('doc');
    expect(page1.summary).toContain('### 核心导读');
    expect(page1.summary).toContain('doc-pinned');
    expect(page1.nextCursor).toBeDefined();
    expect(page1.omittedCount).toBeGreaterThan(0);
    expect(Buffer.byteLength(page1.summary, 'utf8')).toBeLessThanOrEqual(12 * 1024);
    expect(symSpy).not.toHaveBeenCalled();
    expect(fgSpy).not.toHaveBeenCalled();
    expect(sigSpy).not.toHaveBeenCalled();

    // 沿 cursor 翻至末页，验证包含 ### 相关说明 与 ### 下钻指引
    let cur = page1.nextCursor;
    let combined = page1.summary;
    let guard = 0;
    while (cur && guard < 10) {
      guard += 1;
      const nextPage = await svc.look(repo, 'module:core', { depth: 1, cursor: cur, freshnessMode: 'hybrid' });
      expect(Buffer.byteLength(nextPage.summary, 'utf8')).toBeLessThanOrEqual(12 * 1024);
      combined += `\n${nextPage.summary}`;
      cur = nextPage.nextCursor;
    }
    expect(cur).toBeUndefined();
    expect(combined).toContain('### 概览');
    expect(combined).toContain('### 设计取舍');
    expect(combined).toContain('### 约定与行为');
    expect(combined).toContain('### 补充与待解');
    expect(combined).toContain('### 相关说明');
    expect(combined).toContain('doc-extra-only');
    expect(combined).toContain('### 下钻指引');
    expect(combined).toContain('接口 1');

    // 传错或过期的 cursor 返回显式失效提示并回退第 1 页
    const staleCursorPage = await svc.look(repo, 'module:core', {
      depth: 1,
      cursor: 'doc1:invalid-stale-cursor',
      freshnessMode: 'hybrid',
    });
    expect(staleCursorPage.data['cursorStale']).toBe(true);
    expect(staleCursorPage.summary).toContain('分页游标已过期');

    // depth=2 将 symbols 渲染进 summary
    const d2 = await svc.look(repo, 'module:core', { depth: 2, freshnessMode: 'hybrid' });
    expect(symSpy).toHaveBeenCalled();
    // 末页或单页未溢出时直接见 Observed Symbols；当前 50 条分页后末页含 Observed Symbols
    let d2Cur = d2.nextCursor;
    let d2All = d2.summary;
    while (d2Cur) {
      const np = await svc.look(repo, 'module:core', { depth: 2, cursor: d2Cur, freshnessMode: 'hybrid' });
      d2All += `\n${np.summary}`;
      d2Cur = np.nextCursor;
    }
    expect(d2All).toContain('### Observed Symbols');
    expect(d2All).toContain('add');

    // 写入 1 条正文直接提及 src/core/calc.ts 的笔记，验证文件视图的 Matching Notes 卡片渲染
    await svc.recordNote(repo, {
      noteId: 'doc-file-mention',
      anchor: 'module:core',
      kind: 'understanding',
      topic: 'Calc Entry',
      conclusion: 'Entry point lives in src/core/calc.ts.',
      body: 'Mentions src/core/calc.ts directly.',
    });

    // 文件视图渲染匹配笔记卡片
    const fileLook = await svc.look(repo, 'file:src/core/calc.ts');
    expect(fileLook.summary).toContain('### Reverse-Referenced Notes');
    expect(fileLook.summary).toContain('### Matching Notes');
  });

  it('Group 8: Tree 视图零冷扫描、formal/import 聚合、typeOnly 方向规则、环 vs 钻石、Hub 止步与动态桥接', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { ca, svc } = createService();

    await svc.writeArchitecture(repo, {
      modules: ['api', 'core', 'types', 'hub'],
      crossWorkspace: {
        dependsOn: [{ from: 'api', to: 'core', reason: 'formal dep' }],
        contains: [],
      },
    });
    await svc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'types',
      name: 'Types',
      responsibility: 'Types',
      paths: ['src/types'],
      interfaces: [],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'hub',
      name: 'Hub',
      responsibility: 'Hub',
      paths: ['src/hub'],
      interfaces: [],
      dependsOn: [],
    });

    await svc.recordNote(repo, {
      noteId: 'dyn-bridge',
      anchor: {
        kind: 'edge',
        source: 'dynamic',
        from: { kind: 'module', moduleId: 'api' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'hook',
      },
      kind: 'link',
      topic: 'Dynamic Hook Bridge',
      conclusion: 'API dispatches hook dynamically to Core.',
      basisPaths: ['src/api/handler.ts'],
      body: 'Dynamic bridge.',
    });

    const fgSpy = vi.spyOn(ca, 'captureFileGraph');
    const symSpy = vi.spyOn(ca, 'querySymbols');

    // 1) 冷库状态：0 次 captureFileGraph 调用，展示 [observed 未就绪] + formal 边 + 动态桥接
    const coldTree = await svc.look(repo, 'module:api', { view: 'tree', depth: 2 });
    expect(fgSpy).not.toHaveBeenCalled();
    expect(symSpy).not.toHaveBeenCalled();
    expect(coldTree.summary).toContain('[observed 未就绪]');
    expect(coldTree.summary).toContain('[formal]');
    expect(coldTree.summary).toContain('⚡ 动态桥接出口');

    // 2) 显式预热快照后，Tree 仍 0 次 captureFileGraph 调用，且区分 downstream 折叠 typeOnly vs upstream 保留 [typeOnly]
    const warmed = await svc.warmObservedFileGraph(repo);
    expect(warmed.status).toBe('ready');
    fgSpy.mockClear();

    const downTree = await svc.look(repo, 'module:api', { view: 'tree', direction: 'downstream', depth: 2 });
    expect(fgSpy).not.toHaveBeenCalled();
    expect(downTree.summary).toContain('[observed 就绪]');
    expect(downTree.summary).toContain('[formal] [import]');
    expect(downTree.summary).toContain('+1 typeOnly');
    expect(downTree.summary).not.toContain('`module:types`');

    const upTree = await svc.look(repo, 'module:types', { view: 'tree', direction: 'upstream', depth: 2 });
    expect(fgSpy).not.toHaveBeenCalled();
    expect(upTree.summary).toContain('`module:api`');
    expect(upTree.summary).toContain('[typeOnly]');

    // 3) depth 钳制 1..2，且源码变更后快照立即变为 stale（0 captureFileGraph）
    const clampedTree = await svc.look(repo, 'module:api', { view: 'tree', depth: 3 });
    expect(clampedTree.data['depth']).toBe(2);

    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n',
      'utf8',
    );
    fgSpy.mockClear();
    const staleTree = await svc.look(repo, 'module:api', { view: 'tree', depth: 1 });
    expect(fgSpy).not.toHaveBeenCalled();
    expect(staleTree.summary).toContain('[observed 快照已过期]');

    // 4) 环 (↺) vs 钻石 ([已见]) 与 Root Hub 展开第 1 层 vs 非 Root Hub [hub stopped]
    const treeCycleAndDiamond = renderTreeView({
      rootAnchor: 'module:root',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [],
        adopted: {
          modules: [],
          dependencies: [
            { from: 'root', to: 'branchA', reason: 'r1' },
            { from: 'root', to: 'branchB', reason: 'r2' },
            { from: 'branchA', to: 'leaf', reason: 'r3' },
            { from: 'branchB', to: 'leaf', reason: 'r4' },
            { from: 'branchA', to: 'root', reason: 'cycle' },
          ],
          containment: [],
          requireDag: true,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      direction: 'downstream',
      depth: 2,
      listNotesByAnchors: () => [],
      edgeNotes: [],
    });
    expect(treeCycleAndDiamond.summary).toContain('↺');
    expect(treeCycleAndDiamond.summary).toContain('[已见]');

    const hubDeps = Array.from({ length: 32 }, (_, idx) => ({
      from: 'nonRootHub',
      to: `t${idx}`,
      reason: 'fanout',
    }));
    const rootHubTest = renderTreeView({
      rootAnchor: 'module:nonRootHub',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [],
        adopted: { modules: [], dependencies: hubDeps, containment: [], requireDag: true },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      direction: 'downstream',
      depth: 2,
      listNotesByAnchors: () => [],
      edgeNotes: [],
    });
    // Root Hub 始终展开第 1 层（4 条 + +28 more）
    expect(rootHubTest.summary).toContain('+28 more');
    expect(rootHubTest.summary).not.toContain('[hub stopped]');

    const nonRootHubTest = renderTreeView({
      rootAnchor: 'module:entry',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [],
        adopted: {
          modules: [],
          dependencies: [{ from: 'entry', to: 'nonRootHub', reason: 'go' }, ...hubDeps],
          containment: [],
          requireDag: true,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      direction: 'downstream',
      depth: 2,
      listNotesByAnchors: () => [],
      edgeNotes: [],
    });
    expect(nonRootHubTest.summary).toContain('[hub stopped]');
  });

  it('Group 9: Trace 视图逐步独立新鲜度、typeOnly 非执行边、[gap]、旧版 flow 回退与中间节点不污染 Doc', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { ca, svc } = createService();

    await svc.writeArchitecture(repo, { modules: ['api', 'core'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [],
    });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    await svc.warmObservedFileGraph(repo);

    // 1) 父级 flow 笔记本身是 verified，但第 1 步指向 typeOnly 边、第 2 步指向缺失边，第 3 步为未核验 dynamic 边
    await svc.recordNote(repo, {
      noteId: 'trace-flow',
      anchor: 'module:api',
      kind: 'flow',
      topic: 'Request Execution Trace',
      conclusion: 'End-to-end request trace.',
      basisPaths: ['src/api/handler.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      steps: [
        {
          via: {
            kind: 'edge',
            source: 'import',
            from: { kind: 'file', path: 'src/api/handler.ts' },
            to: { kind: 'file', path: 'src/types/shared.ts' },
          },
          label: 'typeOnly step',
        },
        {
          via: {
            kind: 'edge',
            source: 'import',
            from: { kind: 'file', path: 'src/types/shared.ts' },
            to: { kind: 'file', path: 'src/core/calc.ts' },
          },
          label: 'missing edge step',
        },
        {
          via: {
            kind: 'edge',
            source: 'dynamic',
            from: { kind: 'file', path: 'src/core/calc.ts' },
            to: { kind: 'module', moduleId: 'core' },
            key: 'finish',
          },
          label: 'dynamic step',
        },
      ],
      body: 'Flow body.',
    });

    // 为第 3 步附着一条 observed 边笔记（确认不会继承父级 flow 的 verified）
    await svc.recordNote(repo, {
      noteId: 'edge-step-3',
      anchor: {
        kind: 'edge',
        source: 'dynamic',
        from: { kind: 'file', path: 'src/core/calc.ts' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'finish',
      },
      kind: 'link',
      topic: 'Step 3 Edge',
      conclusion: 'Dynamic finish callback.',
      basisPaths: ['src/core/calc.ts'],
      trustState: 'observed',
      body: 'Details.',
    });

    const fgSpy = vi.spyOn(ca, 'captureFileGraph');
    const symSpy = vi.spyOn(ca, 'querySymbols');
    const sigSpy = vi.spyOn(ca, 'computeSymbolSignatureMap');

    const traceRes = await svc.look(repo, 'trace:trace-flow');
    expect(traceRes.status).toBe('ready');
    expect(traceRes.resolvedKind).toBe('trace');
    expect(traceRes.view).toBe('trace');
    expect(fgSpy).not.toHaveBeenCalled();
    expect(symSpy).not.toHaveBeenCalled();
    expect(sigSpy).not.toHaveBeenCalled();

    expect(traceRes.summary).toContain('[trace:stale | flow:verified]');
    expect(traceRes.summary).toContain('[typeOnly 非执行边]');
    expect(traceRes.summary).toContain('[gap]');
    expect(traceRes.summary).toContain('1. [stale:typeOnly]');
    expect(traceRes.summary).toContain('2. [stale:gap]');
    expect(traceRes.summary).toContain('3. [observed]');

    // 中间文件 src/types/shared.ts 不得因出现在 flow.steps 中而污染 module:core 的 Doc 视图
    const coreDoc = await svc.look(repo, 'module:core');
    expect(coreDoc.summary).not.toContain('trace-flow');

    // 2) 旧版无 steps flow 回退
    await svc.recordNote(repo, {
      noteId: 'legacy-flow',
      anchor: 'module:api',
      kind: 'flow',
      topic: 'Legacy Flow',
      conclusion: 'No structured steps yet.',
      body: 'Legacy prose steps.',
    });
    const legacyTrace = await svc.look(repo, 'note:legacy-flow', { view: 'trace' });
    expect(legacyTrace.status).toBe('ready');
    expect(legacyTrace.summary).toContain('尚未编排结构化步骤 (steps)');
    expect(legacyTrace.summary).toContain('Legacy prose steps.');
  });

  it('Group 10: Reviewer 只读查询且无被动上下文，各角色工具数 <= 10，工具参数端到端透传', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);

    const ctx = new Context();
    const fork = await ctx.plugin(workbenchGraphPlugin, {
      dbPath: ':memory:',
      defaultWorkspaceRoot: repo,
      reconcileOnIdle: false,
    });
    cleanups.push(() => fork.dispose());

    const byRole: Record<string, DshToolDefinition[]> = {
      worker: [],
      secretary: [],
      scribe: [],
      reviewer: [],
    };
    const reviewerPrompts: unknown[] = [];
    const mkAgent = (id: string, preset: string, list: DshToolDefinition[], prompts?: unknown[]) => ({
      id,
      preset,
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            list.push(tool);
            return () => undefined;
          },
        },
        ...(prompts
          ? {
              systemPrompt: {
                context: (spec: unknown) => {
                  prompts.push(spec);
                  return () => undefined;
                },
              },
            }
          : {}),
      },
    });

    const emit = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
    emit('agent/created', { agent: mkAgent('worker-1', 'dsh-workbench-worker', byRole['worker']!) });
    emit('agent/created', { agent: mkAgent('sec-1', 'dsh-workbench-secretary', byRole['secretary']!) });
    emit('agent/created', { agent: mkAgent('scribe-1', 'dsh-workbench-scribe', byRole['scribe']!) });
    emit('agent/created', { agent: mkAgent('rev-1', 'dsh-workbench-reviewer', byRole['reviewer']!, reviewerPrompts) });

    expect(byRole['worker']).toHaveLength(3);
    expect(byRole['secretary']).toHaveLength(3);
    expect(byRole['scribe']).toHaveLength(5);
    expect(byRole['reviewer']!.map(t => t.name)).toEqual(['graph_look', 'graph_find']);
    expect(reviewerPrompts).toEqual([]);
    for (const tools of Object.values(byRole)) {
      expect(tools.length).toBeLessThanOrEqual(10);
    }

    const directNote = createWorkbenchGraphTools(ctx.workbenchGraph, () => repo).find(t => t.name === 'note_record')!;
    const denied = await directNote.execute(
      { anchor: 'file:src/core/calc.ts', kind: 'decision', topic: 'Calc API', conclusion: 'Keep add public.', body: 'Review finding.' },
      { signal: new AbortController().signal, agent: mkAgent('rev-1', 'dsh-workbench-reviewer', []) },
    );
    expect(denied['status']).toBe('rejected');

    // 验证 note_record / graph_find(format='md') / graph_look(view='tree') 工具端到端可用且封堵 Worker 越权
    const workerNote = byRole['worker']!.find(t => t.name === 'note_record')!;
    const workerFind = byRole['worker']!.find(t => t.name === 'graph_find')!;
    const workerLook = byRole['worker']!.find(t => t.name === 'graph_look')!;

    const rejTrust = await workerNote.execute(
      {
        anchor: 'file:src/core/calc.ts',
        topic: 'Bypass',
        conclusion: 'Bypass attempt',
        trust_state: 'verified',
        body: 'Body',
      },
      { signal: new AbortController().signal },
    );
    expect(rejTrust['status']).toBe('rejected');

    const okRec = await workerNote.execute(
      {
        note_id: 'tool-ok',
        anchor: 'file:src/core/calc.ts',
        topic: 'Tool Recorded',
        conclusion: 'Recorded via tool.',
        doc_order: 1,
        basis_policy: 'export-contract',
        updated_by: 'scribe',
        body: 'Tool body',
      },
      { signal: new AbortController().signal },
    );
    expect(okRec['status']).toBe('recorded');

    const mdSearchVal = await workerFind.execute(
      { query: 'Tool Recorded', kind: 'note', format: 'md' },
      { signal: new AbortController().signal },
    );
    const mdText = workerFind.output.render({ format: 'md' }, mdSearchVal)[0]?.text ?? '';
    expect(mdText).toContain('### 1. Tool Recorded [observed]');

    const jsonText = workerFind.output.render({}, mdSearchVal)[0]?.text ?? '';
    expect(() => JSON.parse(jsonText)).not.toThrow();

    const treeVal = await workerLook.execute(
      { target: 'file:src/core/calc.ts', view: 'tree', direction: 'upstream', depth: 1 },
      { signal: new AbortController().signal },
    );
    expect(treeVal['view']).toBe('tree');
  });

  it('Group 11: 旧笔记逐字节往返、未配对代理项拒收、note_record 缺省 kind 保留 flow+steps 与 formal 边消歧体检', async () => {
    // 1) 固定旧格式笔记逐字节往返不变
    const legacyVerbatim = [
      '--- knowledge-note@1',
      '{',
      '  "anchor": {',
      '    "kind": "module",',
      '    "moduleId": "core"',
      '  },',
      '  "basisFiles": [],',
      '  "conclusion": "Keep pure",',
      '  "extraAnchors": [],',
      '  "kind": "decision",',
      '  "topic": "Legacy Byte Fixture"',
      '}',
      '---',
      'Exact legacy body.',
      '',
    ].join('\n');
    const decodedLegacy = decodeNoteFile('.workbench/notes/core/legacy-fixed.md', new TextEncoder().encode(legacyVerbatim));
    expect(typeof decodedLegacy).not.toBe('string');
    expect(new TextDecoder().decode(encodeNoteFile(decodedLegacy as NoteFileV1))).toBe(legacyVerbatim);

    // 2) 孤立 UTF-16 代理项拒绝
    expect(parseAnchorString('module:bad\ud800id')).toBeNull();
    expect(parseAnchorString('edge:formal:module%3Aa->module%3Ab#bad\ud800key')).toBeNull();

    // 3) note_record 省略 kind 时保留既有 flow + steps；强行切非 flow 则拒绝
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const ctx = new Context();
    const fork = await ctx.plugin(workbenchGraphPlugin, {
      dbPath: ':memory:',
      defaultWorkspaceRoot: repo,
      reconcileOnIdle: false,
    });
    cleanups.push(() => fork.dispose());
    const pluginSvc = (ctx as unknown as { workbenchGraph: WorkbenchGraphService }).workbenchGraph;

    await pluginSvc.writeArchitecture(repo, {
      modules: ['api', 'core'],
      crossWorkspace: {
        dependsOn: [
          { from: 'api', to: 'core', reason: 'calls-calc' },
          { from: 'api', to: 'core', reason: 'reads-types' },
        ],
        contains: [],
      },
    });
    await pluginSvc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [{ id: 'http', description: 'HTTP', paths: ['src/api/handler.ts'] }],
      dependsOn: [
        { to: 'core', reason: 'calls-calc' },
        { to: 'core', reason: 'reads-types' },
      ],
    });
    await pluginSvc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [{ id: 'math', description: 'Math', paths: ['src/core/calc.ts'] }],
      dependsOn: [],
    });

    const workerTools: DshToolDefinition[] = [];
    const emit = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
    emit('agent/created', {
      agent: {
        id: 'worker-flow',
        preset: 'dsh-workbench-worker',
        ctx: { tools: { register: (def: DshToolDefinition) => workerTools.push(def) } },
      },
    });
    const noteTool = workerTools.find(t => t.name === 'note_record')!;
    const ac = new AbortController();

    const stepVia = formatAnchorString({
      kind: 'edge',
      source: 'formal',
      from: { kind: 'module', moduleId: 'api' },
      to: { kind: 'module', moduleId: 'core' },
      key: 'calls-calc',
    });
    const flowCreate = await noteTool.execute(
      {
        note_id: 'keep-flow',
        anchor: 'module:api',
        kind: 'flow',
        topic: 'API to Core Flow',
        conclusion: 'Initial flow',
        steps: [{ via: stepVia, label: 'invoke' }],
        body: 'Flow body v1',
      },
      { signal: ac.signal },
    );
    expect(flowCreate['status']).toBe('recorded');

    // 修订时不传 kind -> 必须保留 flow 与 steps
    const flowUpdate = await noteTool.execute(
      {
        note_id: 'keep-flow',
        anchor: 'module:api',
        topic: 'API to Core Flow',
        conclusion: 'Updated flow conclusion',
        body: 'Flow body v2',
      },
      { signal: ac.signal },
    );
    expect(flowUpdate['status']).toBe('recorded');
    const flowLook = await pluginSvc.look(repo, 'note:keep-flow');
    expect((flowLook.data['note'] as NoteFileV1).kind).toBe('flow');
    expect((flowLook.data['note'] as NoteFileV1).steps).toHaveLength(1);

    // 尝试将带 steps 的 flow 改成 decision -> 拒绝
    const badKindUpdate = await noteTool.execute(
      {
        note_id: 'keep-flow',
        anchor: 'module:api',
        kind: 'decision',
        topic: 'API to Core Flow',
        conclusion: 'Should reject',
        body: 'Nope',
      },
      { signal: ac.signal },
    );
    expect(badKindUpdate['status']).toBe('rejected');

    // 4) formal 边接口缺失 vs 多因歧义与精确 key 消歧
    await pluginSvc.recordNote(repo, {
      noteId: 'formal-missing-iface',
      anchor: {
        kind: 'edge',
        source: 'formal',
        from: { kind: 'interface', moduleId: 'api', interfaceId: 'missing_if' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'calls-calc',
      },
      kind: 'link',
      topic: 'Missing Iface',
      conclusion: 'Missing interface on formal edge.',
      body: 'Details',
    });
    await pluginSvc.recordNote(repo, {
      noteId: 'formal-ambig',
      anchor: {
        kind: 'edge',
        source: 'formal',
        from: { kind: 'module', moduleId: 'api' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'dependsOn',
      },
      kind: 'link',
      topic: 'Ambiguous Formal Key',
      conclusion: 'DependsOn key is ambiguous when two reasons exist.',
      body: 'Details',
    });
    await pluginSvc.recordNote(repo, {
      noteId: 'formal-exact',
      anchor: {
        kind: 'edge',
        source: 'formal',
        from: { kind: 'module', moduleId: 'api' },
        to: { kind: 'module', moduleId: 'core' },
        key: 'reads-types',
      },
      kind: 'link',
      topic: 'Exact Formal Key',
      conclusion: 'Exact reason resolves ambiguity.',
      body: 'Details',
    });

    const lintRes = await pluginSvc.lintKnowledge(repo);
    expect(
      lintRes.p0Broken.brokenAnchors.some(
        b => b.noteId === 'formal-missing-iface' && b.reason === 'unknown_interface:api/missing_if',
      ),
    ).toBe(true);
    expect(
      lintRes.p0Broken.brokenAnchors.some(b => b.noteId === 'formal-missing-iface' && b.reason === 'dangling_formal_edge'),
    ).toBe(false);
    expect(
      lintRes.p0Broken.brokenAnchors.some(b => b.noteId === 'formal-ambig' && b.reason === 'ambiguous_formal_edge'),
    ).toBe(true);
    expect(lintRes.p0Broken.brokenAnchors.some(b => b.noteId === 'formal-exact')).toBe(false);

    // 5) 未传 actorRole 的 createScribeMaintenanceTools 必须拒绝 verify_note；未知 preset / 仅 id='scribe' 的 createWorkbenchGraphTools 也必须按 'unknown' 拒绝 verified
    const unboundScribeMaintain = createScribeMaintenanceTools(pluginSvc, () => repo).find(t => t.name === 'graph_maintain')!;
    const unauthVerify = await unboundScribeMaintain.execute(
      { action: 'verify_note', note_id: 'formal-exact' },
      { signal: ac.signal },
    );
    expect(unauthVerify['status']).toBe('rejected');
    expect(String(unauthVerify['reason'])).toContain('unknown');

    const spoofNoteTool = createWorkbenchGraphTools(pluginSvc, () => repo).find(t => t.name === 'note_record')!;
    const spoofPresetRec = await spoofNoteTool.execute(
      {
        note_id: 'spoof-preset-fail',
        anchor: 'module:core',
        topic: 'Spoof Preset',
        conclusion: 'Should reject unknown preset.',
        trust_state: 'verified',
        body: 'x',
      },
      {
        signal: ac.signal,
        agent: {
          id: 'scribe',
          preset: 'evil-custom-preset',
          ctx: { tools: { register: () => () => {} } },
        },
      },
    );
    expect(spoofPresetRec['status']).toBe('rejected');
    expect(String(spoofPresetRec['reason'])).toContain('unknown');

    // 未绑定 actorRole 的 createScribeMaintenanceTools 对 archive_note / upsert_module 同样全动作拒绝；
    // preset='constructor'（Object.prototype 属性名）也不得绕过 Map 查表
    const unauthArchive = await unboundScribeMaintain.execute(
      { action: 'archive_note', note_id: 'formal-exact' },
      { signal: ac.signal },
    );
    expect(unauthArchive['status']).toBe('rejected');
    expect(String(unauthArchive['reason'])).toContain('unknown');

    const unauthUpsertMod = await unboundScribeMaintain.execute(
      { action: 'upsert_module', module: { id: 'core', name: 'Core', responsibility: 'R', paths: ['src/core'], interfaces: [], dependsOn: [] } },
      { signal: ac.signal },
    );
    expect(unauthUpsertMod['status']).toBe('rejected');
    expect(String(unauthUpsertMod['reason'])).toContain('unknown');

    const protoSpoofRec = await spoofNoteTool.execute(
      {
        note_id: 'spoof-proto-fail',
        anchor: 'module:core',
        topic: 'Proto Spoof',
        conclusion: 'Should reject constructor preset.',
        trust_state: 'verified',
        body: 'x',
      },
      {
        signal: ac.signal,
        agent: {
          id: 'scribe',
          preset: 'constructor',
          ctx: { tools: { register: () => () => {} } },
        },
      },
    );
    expect(protoSpoofRec['status']).toBe('rejected');
    expect(String(protoSpoofRec['reason'])).toContain('unknown');
  });

  it('Group 12: depth=1 零 codeAnalysis 全视图不变量 & persistSnapshot=false 零写库不变量', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, ca, svc } = createService();

    await svc.writeArchitecture(repo, {
      modules: ['core'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    // 手工写一条无 basisSymbolDigests 的 export-contract 笔记触发 missing-symbol-cache 分支
    await mkdir(join(repo, '.workbench/notes/core'), { recursive: true });
    await writeFile(
      join(repo, '.workbench/notes/core/no-sym-cache.md'),
      encodeNoteFile({
        anchor: { kind: 'file', path: 'src/core/calc.ts' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'No Sym Cache',
        conclusion: 'Verify depth=1 never falls back to codeAnalysis.',
        basisFiles: ['src/core/calc.ts'],
        basisHashes: { 'src/core/calc.ts': '0000000000000000000000000000000000000000' },
        basisPolicy: 'export-contract',
        trustState: 'verified',
        verifiedBy: 'scribe',
        body: 'Body',
      }),
    );

    await svc.warmObservedFileGraph(repo);
    const beforeSnapRows = db.prepare('SELECT id, kind, summary_json, payload_json FROM workbench_arch_snapshots ORDER BY id').all();

    const cmpNoPersist = await svc.compareArchitecture(repo, { persistSnapshot: false });
    expect(cmpNoPersist.status).toBe('ready');
    const afterSnapRows = db.prepare('SELECT id, kind, summary_json, payload_json FROM workbench_arch_snapshots ORDER BY id').all();
    expect(afterSnapRows).toEqual(beforeSnapRows);

    const symSpy = vi.spyOn(ca, 'querySymbols');
    const sigSpy = vi.spyOn(ca, 'computeSymbolSignatureMap');
    const fgSpy = vi.spyOn(ca, 'captureFileGraph');

    for (const opts of [{}, { depth: 1 }] as const) {
      await svc.look(repo, 'architecture', opts);
      await svc.look(repo, 'module:core', opts);
      await svc.look(repo, 'file:src/core/calc.ts', opts);
      await svc.look(repo, 'note:no-sym-cache', opts);
    }
    expect(symSpy).not.toHaveBeenCalled();
    expect(sigSpy).not.toHaveBeenCalled();
    expect(fgSpy).not.toHaveBeenCalled();

    const fileDepth1 = await svc.look(repo, 'file:src/core/calc.ts', { depth: 1 });
    expect(fileDepth1.summary).toContain('skipped at depth=1');

    const fileDepth2 = await svc.look(repo, 'file:src/core/calc.ts', { depth: 2 });
    expect(symSpy).toHaveBeenCalled();
    expect(fileDepth2.summary).toContain('add');

    // 已入库的 export-contract 笔记在实现体改动后：depth=1 仍 0 次 codeAnalysis 调用且本地识别 implOnlyChangedPaths
    const recContract = await svc.recordNote(repo, {
      noteId: 'indexed-contract-live',
      anchor: 'file:src/core/calc.ts',
      kind: 'decision',
      topic: 'Indexed Contract Live',
      conclusion: 'Verify depth=1 evaluates export-contract implOnly with 0 codeAnalysis calls.',
      basisPaths: ['src/core/calc.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'Body',
    });
    expect(recContract.status).toBe('recorded');
    await writeFile(
      join(repo, 'src/core/calc.ts'),
      'export function add(a: number, b: number): number {\n  // changed body forcing live eval\n  return a + b;\n}\n',
      'utf8',
    );
    sigSpy.mockClear();
    symSpy.mockClear();
    fgSpy.mockClear();
    const noteDepth1 = await svc.look(repo, 'note:indexed-contract-live', { depth: 1 });
    expect(noteDepth1.status).toBe('ready');
    expect(noteDepth1.data['effectiveStatus']).toBe('verified');
    expect(noteDepth1.data['implOnlyChangedPaths']).toEqual(['src/core/calc.ts']);
    expect(sigSpy).not.toHaveBeenCalled();
    expect(symSpy).not.toHaveBeenCalled();
    expect(fgSpy).not.toHaveBeenCalled();
  });

  it('Group 13: file_graph 捕获窗口 TOCTOU、乱序慢写保护、>128 脏路径/异常降级与损坏 payload_json fail-closed', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, ca, svc } = createService();
    const realRepo = await readFile(join(repo, '.git/HEAD')).then(() => repoKeyFor(repo));
    void realRepo;

    // 1) 正常预热产生基准快照
    const firstWarm = await svc.warmObservedFileGraph(repo);
    expect(firstWarm.status).toBe('ready');

    // 2) 慢速旧窗口不得覆盖较新的持久快照（含同毫秒严格单调 captureSeq + sourceStatDigest / knownSourcePaths）
    const gRes = await ca.captureFileGraph(repo, {});
    expect(gRes.status).toBe('ready');
    if (gRes.status === 'ready') {
      const realRepoPath = await realpath(repo);
      const rk = repoKeyFor(realRepoPath);
      const host = (svc as unknown as { asHost(): Parameters<typeof persistObservedFileGraphSnapshot>[0] }).asHost();
      const headOid = await runGit(repo, ['rev-parse', 'HEAD']);
      const staleTs = Date.now() - 60_000;
      const staleWin = {
        valid: true,
        workspaceAnchor: {
          kind: 'git' as const,
          scope: 'workspace' as const,
          branch: 'main',
          headOid,
          worktreeDirty: false,
          capturedAt: new Date(staleTs).toISOString(),
        },
        dirtyDigest: 'clean',
        sourceStatDigest: 'clean',
        knownSourcePaths: new Set(['src/core/calc.ts', 'src/api/handler.ts']),
        capturedAtMs: staleTs,
        captureSeq: 0,
      };
      const afterStaleWin = {
        ...staleWin,
        workspaceAnchor: { ...staleWin.workspaceAnchor, capturedAt: new Date().toISOString() },
        capturedAtMs: Date.now(),
      };
      const staleHostRes = await persistObservedFileGraphSnapshot(
        host,
        realRepoPath,
        rk,
        { ...gRes.value, nodes: [] },
        { beforeWindow: staleWin, afterWindow: afterStaleWin, captureMode: 'fresh' },
      );
      expect(staleHostRes.status).toBe('stale');
      const snapAfterSlow = await loadReadyFileGraphSnapshot(host, realRepoPath, rk);
      expect(snapAfterSlow.status).toBe('ready');
      if (snapAfterSlow.status === 'ready') {
        expect(snapAfterSlow.nodes.length).toBeGreaterThan(0);
      }

      // 通过 acquireFileGraphCaptureTicket 分配严格递增票据：后提交的 seq1 不得覆盖先提交的 seq2
      const winBase = await captureWorkspaceSnapshotWindow(host, realRepoPath);
      expect(winBase.valid).toBe(true);
      const seq1 = acquireFileGraphCaptureTicket(host, rk, winBase.workspaceAnchor.capturedAt);
      const seq2 = acquireFileGraphCaptureTicket(host, rk, winBase.workspaceAnchor.capturedAt);
      expect(seq2).toBeGreaterThan(seq1);

      const seqWin2 = { ...winBase, captureSeq: seq2 };
      const seqWin1 = { ...winBase, captureSeq: seq1 };
      const win2Res = await persistObservedFileGraphSnapshot(
        host,
        realRepoPath,
        rk,
        gRes.value,
        { beforeWindow: seqWin2, afterWindow: seqWin2, captureMode: 'fresh' },
      );
      expect(win2Res.status).toBe('ready');

      const seqLose = await persistObservedFileGraphSnapshot(
        host,
        realRepoPath,
        rk,
        { ...gRes.value, nodes: [] },
        { beforeWindow: seqWin1, afterWindow: seqWin1, captureMode: 'fresh' },
      );
      expect(seqLose.status).toBe('stale');
      const snapAfterSeqRace = await loadReadyFileGraphSnapshot(host, realRepoPath, rk);
      expect(snapAfterSeqRace.status).toBe('ready');
      if (snapAfterSeqRace.status === 'ready') {
        expect(snapAfterSeqRace.nodes.length).toBe(gRes.value.nodes.length);
      }
    }

    // 3) 捕获窗口期工作区被篡改（TOCTOU）-> 返回 stale 且不污染现有行
    const origCapture = ca.captureFileGraph.bind(ca);
    vi.spyOn(ca, 'captureFileGraph').mockImplementationOnce(async (root, opts, sig) => {
      const res = await origCapture(root, opts, sig);
      await writeFile(join(repo, 'src/core/calc.ts'), 'export function add() { return 999; }\n', 'utf8');
      return res;
    });
    const toctouWarm = await svc.warmObservedFileGraph(repo);
    expect(toctouWarm.status).toBe('stale');

    // 3a) 捕获期间短暂创建并删除的幽灵源文件（不在 before/after knownSourcePaths 内）-> 必须被 knownSourcePaths 拦截为 stale
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    const ghostPath = join(repo, 'src/core/temp-ghost.ts');
    vi.spyOn(ca, 'captureFileGraph').mockImplementationOnce(async (root, opts, sig) => {
      await writeFile(ghostPath, 'export const ghost = 1;\n', 'utf8');
      const res = await origCapture(root, opts, sig);
      await rm(ghostPath, { force: true });
      return res;
    });
    const ghostWarm = await svc.warmObservedFileGraph(repo);
    expect(ghostWarm.status).toBe('stale');

    // 3a-tracked) 已追踪(git --cached)文件在 captureFileGraph 后、afterWindow 前被删除 -> lstat ENOENT 必须排除出 knownSourcePaths 并返回 stale
    const trackedGhostRel = 'src/core/temp-tracked-ghost.ts';
    const trackedGhostPath = join(repo, trackedGhostRel);
    try {
      await writeFile(trackedGhostPath, 'export const trackedGhost = 1;\n', 'utf8');
      await runGit(repo, ['add', trackedGhostRel]);
      vi.spyOn(ca, 'captureFileGraph').mockImplementationOnce(async (root, opts, sig) => {
        const res = await origCapture(root, opts, sig);
        await rm(trackedGhostPath, { force: true });
        return res;
      });
      const trackedGhostWarm = await svc.warmObservedFileGraph(repo);
      expect(trackedGhostWarm.status).toBe('stale');

      // 直接验证 computeWorkspaceSourceManifest 将已删 --cached 追踪文件排除出 knownSourcePaths
      const realRepoPathManifest = await realpath(repo);
      const manifestCheck = await computeWorkspaceSourceManifest(realRepoPathManifest);
      expect(manifestCheck.valid).toBe(true);
      expect(manifestCheck.knownSourcePaths.has(trackedGhostRel)).toBe(false);
    } finally {
      await runGit(repo, ['reset', '--', trackedGhostRel]).catch(() => undefined);
      await rm(trackedGhostPath, { force: true });
    }

    // 3b) 捕获窗口内 A -> B -> A 往返篡改（工作区回到原内容但 stat mtimeNs/ctimeNs 已推进）-> 仍检出 stale 并拒写
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    vi.spyOn(ca, 'captureFileGraph').mockImplementationOnce(async (root, opts, sig) => {
      const calcPath = join(repo, 'src/core/calc.ts');
      const original = await readFile(calcPath, 'utf8');
      await writeFile(calcPath, 'export function add() { return 12345; }\n', 'utf8');
      const res = await origCapture(root, opts, sig);
      await writeFile(calcPath, original, 'utf8');
      return res;
    });
    const abaWarm = await svc.warmObservedFileGraph(repo);
    expect(abaWarm.status).toBe('stale');

    // 4) 损坏 payload_json 严格 fail-closed 为 stale，不抛异常
    const realRoot = await (await import('node:fs/promises')).realpath(repo);
    const rKey = repoKeyFor(realRoot);
    // 先切回 clean 状态并写入一条恶意 payload_json 快照
    await runGit(repo, ['checkout', '--', 'src/core/calc.ts']);
    await svc.warmObservedFileGraph(repo);
    db.prepare(`UPDATE workbench_arch_snapshots SET payload_json = '{"complete":true,"nodes":["a"],"edges":[{"from":"a","to":123,"typeOnly":false}]}' WHERE id = ?`).run(`fg_${rKey}`);
    const badPayloadSnap = await loadReadyFileGraphSnapshot(
      (svc as unknown as { asHost(): Parameters<typeof loadReadyFileGraphSnapshot>[0] }).asHost(),
      realRoot,
      rKey,
    );
    expect(badPayloadSnap.status).toBe('stale');

    // payload_json 缺少 completeFromPaths 或 nodeCount 不一致同样 fail-closed 为 stale
    db.prepare(
      `UPDATE workbench_arch_snapshots SET payload_json = '{"complete":true,"nodes":["src/core/calc.ts"],"edges":[]}' WHERE id = ?`,
    ).run(`fg_${rKey}`);
    const missingCompleteFromSnap = await loadReadyFileGraphSnapshot(
      (svc as unknown as { asHost(): Parameters<typeof loadReadyFileGraphSnapshot>[0] }).asHost(),
      realRoot,
      rKey,
    );
    expect(missingCompleteFromSnap.status).toBe('stale');

    db.prepare(
      `UPDATE workbench_arch_snapshots SET summary_json = json_set(summary_json, '$.nodeCount', 99), payload_json = '{"complete":true,"nodes":["src/core/calc.ts"],"edges":[],"completeFromPaths":["src/core/calc.ts"]}' WHERE id = ?`,
    ).run(`fg_${rKey}`);
    const countMismatchSnap = await loadReadyFileGraphSnapshot(
      (svc as unknown as { asHost(): Parameters<typeof loadReadyFileGraphSnapshot>[0] }).asHost(),
      realRoot,
      rKey,
    );
    expect(countMismatchSnap.status).toBe('stale');

    // formatVersion 缺失、captureSeq 缺失、重复节点、重复边与负数/浮点 unresolvedCount 全部 fail-closed 为 stale
    await svc.warmObservedFileGraph(repo);
    for (const mutateSql of [
      `UPDATE workbench_arch_snapshots SET summary_json = json_remove(summary_json, '$.formatVersion') WHERE id = ?`,
      `UPDATE workbench_arch_snapshots SET summary_json = json_remove(summary_json, '$.captureSeq') WHERE id = ?`,
      `UPDATE workbench_arch_snapshots SET summary_json = json_set(summary_json, '$.unresolvedCount', -1) WHERE id = ?`,
      `UPDATE workbench_arch_snapshots SET summary_json = json_set(summary_json, '$.unresolvedCount', 1.5) WHERE id = ?`,
      `UPDATE workbench_arch_snapshots SET summary_json = json_set(summary_json, '$.nodeCount', 2), payload_json = '{"complete":true,"nodes":["src/core/calc.ts","src/core/calc.ts"],"edges":[],"completeFromPaths":["src/core/calc.ts"]}' WHERE id = ?`,
      `UPDATE workbench_arch_snapshots SET summary_json = json_set(summary_json, '$.nodeCount', 2, '$.edgeCount', 2), payload_json = '{"complete":true,"nodes":["src/api/handler.ts","src/core/calc.ts"],"edges":[{"from":"src/api/handler.ts","to":"src/core/calc.ts","typeOnly":false},{"from":"src/api/handler.ts","to":"src/core/calc.ts","typeOnly":false}],"completeFromPaths":["src/api/handler.ts"]}' WHERE id = ?`,
    ]) {
      await svc.warmObservedFileGraph(repo);
      db.prepare(mutateSql).run(`fg_${rKey}`);
      const invalidSnap = await loadReadyFileGraphSnapshot(
        (svc as unknown as { asHost(): Parameters<typeof loadReadyFileGraphSnapshot>[0] }).asHost(),
        realRoot,
        rKey,
      );
      expect(invalidSnap.status).toBe('stale');
    }

    // payloadDigest 校验：在保持 nodeCount / edgeCount 完全一致时篡改边的 typeOnly 字段 -> 必须 fail-closed 为 stale
    await svc.warmObservedFileGraph(repo);
    db.prepare(
      `UPDATE workbench_arch_snapshots
       SET payload_json = replace(payload_json, '"typeOnly":false', '"typeOnly":true')
       WHERE id = ?`,
    ).run(`fg_${rKey}`);
    const tamperedEdgeSnap = await loadReadyFileGraphSnapshot(
      (svc as unknown as { asHost(): Parameters<typeof loadReadyFileGraphSnapshot>[0] }).asHost(),
      realRoot,
      rKey,
    );
    expect(tamperedEdgeSnap.status).toBe('stale');

    // 单个脏代码文件及跨多个脏文件累计超过 4 MiB（4 * 1024 * 1024 + 1 字节）-> dirtyDigest 返回 'unknown'，warmObservedFileGraph 退回 'cold'
    await writeFile(join(repo, 'src/core/oversize.ts'), `// ${'x'.repeat(4 * 1024 * 1024)}\n`, 'utf8');
    const oversizeWarm = await svc.warmObservedFileGraph(repo);
    expect(oversizeWarm.status).toBe('cold');
    await rm(join(repo, 'src/core/oversize.ts'), { force: true });

    await writeFile(join(repo, 'src/core/part1.ts'), `// ${'a'.repeat(2 * 1024 * 1024)}\n`, 'utf8');
    await writeFile(join(repo, 'src/core/part2.ts'), `// ${'b'.repeat(2 * 1024 * 1024)}\n`, 'utf8');
    const multiExhaustWarm = await svc.warmObservedFileGraph(repo);
    expect(multiExhaustWarm.status).toBe('cold');
    await rm(join(repo, 'src/core/part1.ts'), { force: true });
    await rm(join(repo, 'src/core/part2.ts'), { force: true });

    // 5) 超过 128 个脏代码路径 -> computeWorkspaceDirtyDigest 返回 'unknown'，warmObservedFileGraph 退回 'cold' 且不写库
    await mkdir(join(repo, 'src/bulk'), { recursive: true });
    for (let i = 0; i < 130; i += 1) {
      await writeFile(join(repo, `src/bulk/f${i}.ts`), `export const v${i} = ${i};\n`, 'utf8');
    }
    const overCapWarm = await svc.warmObservedFileGraph(repo);
    expect(overCapWarm.status).toBe('cold');
  });

  it('Group 14: 无可信 verifiedBy 不得折叠、advisor/reviewer 越权拦截、全仓竞争后继感知与 Doc/Search 预算修正', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();
    await svc.writeArchitecture(repo, { modules: ['core'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, { id: 'core', name: 'Core', responsibility: 'Core', paths: ['src/core'], interfaces: [], dependsOn: [] });

    // 1) 无 verifiedBy（如直接写盘篡改）的 verified 笔记不得折叠同域旧版
    await svc.recordNote(repo, {
      noteId: 'trust-base',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Folding Provenance',
      conclusion: 'Original trusted conclusion.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'base',
    });
    await writeFile(
      join(repo, '.workbench/notes/core/untrusted-succ.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Folding Provenance',
        conclusion: 'Forged verifiedBy scribe without server verifiedBlobSha.',
        basisFiles: [],
        trustState: 'verified',
        verifiedBy: 'scribe',
        updatedBy: 'scribe',
        supersedes: 'trust-base',
        body: 'untrusted',
      }),
    );
    await svc.reconcile(repo, { trigger: 'manual' });
    const docUntrusted = await svc.look(repo, 'module:core');
    expect(docUntrusted.summary).toContain('trust-base');
    expect(docUntrusted.summary).toContain('untrusted-succ');

    // 冷库直读（无 SQLite 索引）对 disk-only 笔记不得假装可信 verified，必须标记 pending (joined_existing_checkout)
    const { svc: coldSvc } = createService();
    const coldLook = await coldSvc.look(repo, 'note:trust-base');
    expect(coldLook.summary).toContain('- Status: [pending]');
    expect(coldLook.summary).toContain('joined_existing_checkout');

    // 导入伪造 verified 的磁盘笔记后，Scribe 仅做普通修订（未显式传 trustState: 'verified'）必须将其剥离为 observed 且仍不得折叠
    const scribeNormalRev = await svc.recordNote(repo, {
      noteId: 'untrusted-succ',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Folding Provenance',
      conclusion: 'Scribe typo edit without re-verifying.',
      actorRole: 'scribe',
      body: 'edited body',
    });
    expect(scribeNormalRev.status).toBe('recorded');
    const strippedLook = await svc.look(repo, 'note:untrusted-succ');
    expect((strippedLook.data['note'] as NoteFileV1).trustState).toBe('observed');
    expect((strippedLook.data['note'] as NoteFileV1).verifiedBy).toBeUndefined();
    const docStillUnfolded = await svc.look(repo, 'module:core');
    expect(docStillUnfolded.summary).toContain('trust-base');
    expect(docStillUnfolded.summary).toContain('untrusted-succ');

    // 2) advisor / reviewer 越权设置 verified / supersedes 被拒绝；verifyNote 不接受 worker；修订降级剥离 verifiedBy
    for (const role of ['advisor', 'reviewer', 'secretary']) {
      const r1 = await svc.recordNote(repo, {
        anchor: 'module:core',
        topic: 'Role Block',
        conclusion: 'Nope',
        trustState: 'verified',
        actorRole: role,
        body: 'x',
      });
      expect(r1.status).toBe('rejected');
      const r2 = await svc.recordNote(repo, {
        anchor: 'module:core',
        topic: 'Role Sup Block',
        conclusion: 'Nope',
        supersedes: 'trust-base',
        actorRole: role,
        body: 'x',
      });
      expect(r2.status).toBe('rejected');
    }
    const badVerify = await svc.verifyNote(repo, 'trust-base', { updatedBy: 'worker' });
    expect(badVerify.status).toBe('rejected');
    const badVerifyNoRole = await svc.verifyNote(repo, 'trust-base', {});
    expect(badVerifyNoRole.status).toBe('rejected');
    const badVerifyWorkerRole = await svc.verifyNote(repo, 'trust-base', { actorRole: 'worker' });
    expect(badVerifyWorkerRole.status).toBe('rejected');
    const missingRoleRecord = await svc.recordNote(repo, {
      anchor: 'module:core',
      topic: 'No Role Verified',
      conclusion: 'Should reject default unknown.',
      trustState: 'verified',
      body: 'x',
    });
    expect(missingRoleRecord.status).toBe('rejected');
    const advisorRevise = await svc.recordNote(repo, {
      noteId: 'trust-base',
      anchor: 'module:core',
      topic: 'Folding Provenance',
      conclusion: 'Advisor revised.',
      actorRole: 'advisor',
      body: 'edited',
    });
    expect(advisorRevise.status).toBe('recorded');
    const revisedLook = await svc.look(repo, 'note:trust-base');
    expect((revisedLook.data['note'] as NoteFileV1).trustState).toBe('observed');
    expect((revisedLook.data['note'] as NoteFileV1).verifiedBy).toBeUndefined();

    // human verifyNote 必须把 verifiedBy 写为 'human'（不以 updatedBy 伪造）
    const humanVerify = await svc.verifyNote(repo, 'trust-base', { actorRole: 'human', updatedBy: 'reviewer-alias' });
    expect(humanVerify.status).toBe('verified');
    const humanLook = await svc.look(repo, 'note:trust-base');
    expect((humanLook.data['note'] as NoteFileV1).verifiedBy).toBe('human');

    // recordEpicReflection 对非可信 updatedBy 自动降级为 observed（不走缺省放行）
    const reflRes = await svc.recordEpicReflection(repo, {
      epicId: 'ep-untrusted',
      anchor: 'module:core',
      epicTitle: 'Untrusted Epic Reflection',
      failureSummaries: ['Should be observed.'],
      updatedBy: 'worker',
    });
    expect(reflRes.status).toBe('recorded');
    const reflLook = await svc.look(repo, `note:${reflRes.noteId}`);
    expect((reflLook.data['note'] as NoteFileV1).trustState).toBe('observed');

    // 3) Search 子集折叠必须感知全仓未命中当前关键词的竞争 verified 后继
    await svc.recordNote(repo, {
      noteId: 'find-base',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Cache Strategy',
      conclusion: 'UniqueSearchNeedle base v1',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'UniqueSearchNeedle base body',
    });
    await svc.recordNote(repo, {
      noteId: 'find-succ-match',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Cache Strategy',
      conclusion: 'UniqueSearchNeedle succ A',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'find-base',
      body: 'UniqueSearchNeedle succ A body',
    });
    await svc.recordNote(repo, {
      noteId: 'find-succ-other',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Cache Strategy',
      conclusion: 'Competing succ B without needle',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'find-base',
      body: 'Completely unrelated text',
    });
    const findRes = await svc.find(repo, 'UniqueSearchNeedle', { kind: 'note' });
    const hitIds = findRes.hits.map(h => h.id);
    expect(hitIds).toContain('find-base');
    expect(hitIds).toContain('find-succ-match');

    // 验证旧版命中但新后继未命中同一关键词时，折叠旧版并附带 supersededBy 导航指引
    await svc.recordNote(repo, {
      noteId: 'fold-old',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'FoldedSearchTopic',
      conclusion: 'LegacyFoldNeedle legacy v1',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'LegacyFoldNeedle body v1',
    });
    await svc.recordNote(repo, {
      noteId: 'fold-new',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'FoldedSearchTopic',
      conclusion: 'Modern replacement v2 without legacy keyword',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'fold-old',
      body: 'Modern replacement body v2',
    });
    const foldedFind = await svc.find(repo, 'LegacyFoldNeedle', { kind: 'note', format: 'md' });
    expect(foldedFind.supersededBy?.['fold-old']).toBe('fold-new');
    expect(foldedFind.markdown).toContain('替代指引: `note:fold-old` -> `note:fold-new`');

    // 跨字段多词检索（topic 命中第一词 + extraAnchors 命中第二词）
    await svc.recordNote(repo, {
      noteId: 'cross-field-anchor',
      anchor: 'module:core',
      extraAnchors: ['interface:core/special_gateway'],
      kind: 'decision',
      topic: 'AlphaToken',
      conclusion: 'Cross field extraAnchor search.',
      body: 'Details without gateway word in body.',
    });
    const crossFieldFind = await svc.find(repo, 'AlphaToken special_gateway', { kind: 'note' });
    expect(crossFieldFind.hits.some(h => h.id === 'cross-field-anchor')).toBe(true);

    // human 核验后，由 scribe 实质性修改 conclusion 但省略 trustState -> 必须降级为 observed 并清空 verifiedBy 与 verified_blob_sha
    await svc.recordNote(repo, {
      noteId: 'human-edit-base',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Substantive Edit Resets Verified',
      conclusion: 'Initial human-verified conclusion.',
      body: 'Initial body.',
      actorRole: 'human',
    });
    const hv = await svc.verifyNote(repo, 'human-edit-base', { actorRole: 'human' });
    expect(hv.status).toBe('verified');
    const scribeSubstantiveEdit = await svc.recordNote(repo, {
      noteId: 'human-edit-base',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Substantive Edit Resets Verified',
      conclusion: 'Changed conclusion without trustState.',
      body: 'Initial body.',
      actorRole: 'scribe',
    });
    expect(scribeSubstantiveEdit.status).toBe('recorded');
    const editedLook = await svc.look(repo, 'note:human-edit-base');
    const editedNote = editedLook.data['note'] as NoteFileV1;
    expect(editedNote.trustState).toBe('observed');
    expect(editedNote.verifiedBy).toBeUndefined();
    const editedRow = db
      .prepare("SELECT meta_json FROM workbench_knowledge_files WHERE entity_id = 'human-edit-base'")
      .get() as { meta_json: string };
    expect((JSON.parse(editedRow.meta_json) as { verifiedBlobSha?: unknown }).verifiedBlobSha).toBeUndefined();

    // human 核验后源码已漂移（甚至尚未跑 reconcile），scribe 仅修改 docOrder 且省略 trustState -> 严禁静默用新字节重封 verified，必须降级为 observed/stale:basis_changed
    await svc.recordNote(repo, {
      noteId: 'metadata-stale-base',
      anchor: 'module:core',
      basisPaths: ['src/core/calc.ts'],
      kind: 'decision',
      topic: 'Metadata Edit Must Not Reseal Stale Basis',
      conclusion: 'Initial conclusion.',
      body: 'Initial body.',
      docOrder: 1,
      actorRole: 'human',
      trustState: 'verified',
    });
    const calcReal = join(repo, 'src/core/calc.ts');
    const origCalc = await readFile(calcReal, 'utf8');
    try {
      await writeFile(calcReal, 'export function add(a: number, b: number) { return a + b + 99; }\n', 'utf8');
      const docOrderOnly = await svc.recordNote(repo, {
        noteId: 'metadata-stale-base',
        anchor: 'module:core',
        basisPaths: ['src/core/calc.ts'],
        kind: 'decision',
        topic: 'Metadata Edit Must Not Reseal Stale Basis',
        conclusion: 'Initial conclusion.',
        body: 'Initial body.',
        docOrder: 2,
        actorRole: 'scribe',
      });
      expect(docOrderOnly.status).toBe('recorded');
      expect(docOrderOnly.verifyState).toBe('needs_verification');
      expect(docOrderOnly.verifyReason).toBe('basis_changed');
      const staleMetaLook = await svc.look(repo, 'note:metadata-stale-base');
      const staleMetaNote = staleMetaLook.data['note'] as NoteFileV1;
      expect(staleMetaNote.trustState).toBe('observed');
      expect(staleMetaNote.verifiedBy).toBeUndefined();
      const staleMetaRow = db
        .prepare("SELECT verify_state, verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'metadata-stale-base'")
        .get() as { verify_state: string | null; verify_reason: string | null; meta_json: string };
      expect(staleMetaRow.verify_state).toBe('needs_verification');
      expect(staleMetaRow.verify_reason).toBe('basis_changed');
      expect((JSON.parse(staleMetaRow.meta_json) as { verifiedBlobSha?: unknown }).verifiedBlobSha).toBeUndefined();

      // P1-3：先 reconcile 将核验过笔记标为 needs_verification + basis_changed，再仅改 docOrder（省略 trustState）
      // 必须仍保留原历史 basisHashes，保留 basis_changed（needs_verification），并剥离 verifiedBy/verifiedBlobSha
      await writeFile(calcReal, origCalc, 'utf8');
      await svc.recordNote(repo, {
        noteId: 'metadata-post-reconcile',
        anchor: 'module:core',
        basisPaths: ['src/core/calc.ts'],
        kind: 'decision',
        topic: 'Metadata Edit After Reconcile',
        conclusion: 'Initial conclusion.',
        body: 'Initial body.',
        docOrder: 1,
        actorRole: 'human',
        trustState: 'verified',
      });
      const preEditLook = await svc.look(repo, 'note:metadata-post-reconcile');
      const origCalcHash = (preEditLook.data['note'] as NoteFileV1).basisHashes?.['src/core/calc.ts'];
      expect(origCalcHash).toMatch(/^[0-9a-f]{40}$/);

      await writeFile(calcReal, 'export function add(a: number, b: number) { return a + b + 200; }\n', 'utf8');
      const recAfterBreak = await svc.reconcile(repo);
      expect(recAfterBreak.stalePaths).toContain('.workbench/notes/core/metadata-post-reconcile.md');

      const docOrderAfterReconcile = await svc.recordNote(repo, {
        noteId: 'metadata-post-reconcile',
        anchor: 'module:core',
        basisPaths: ['src/core/calc.ts'],
        kind: 'decision',
        topic: 'Metadata Edit After Reconcile',
        conclusion: 'Initial conclusion.',
        body: 'Initial body.',
        docOrder: 5,
        actorRole: 'scribe',
      });
      expect(docOrderAfterReconcile.status).toBe('recorded');
      expect(docOrderAfterReconcile.verifyState).toBe('needs_verification');
      expect(docOrderAfterReconcile.verifyReason).toBe('basis_changed');
      const postReconcileLook = await svc.look(repo, 'note:metadata-post-reconcile');
      const postReconcileNote = postReconcileLook.data['note'] as NoteFileV1;
      expect(postReconcileNote.trustState).toBe('observed');
      expect(postReconcileNote.verifiedBy).toBeUndefined();
      expect(postReconcileNote.basisHashes?.['src/core/calc.ts']).toBe(origCalcHash);
      const postReconcileRow = db
        .prepare("SELECT verify_state, verify_reason, meta_json FROM workbench_knowledge_files WHERE entity_id = 'metadata-post-reconcile'")
        .get() as { verify_state: string | null; verify_reason: string | null; meta_json: string };
      expect(postReconcileRow.verify_state).toBe('needs_verification');
      expect(postReconcileRow.verify_reason).toBe('basis_changed');
      expect((JSON.parse(postReconcileRow.meta_json) as { verifiedBlobSha?: unknown }).verifiedBlobSha).toBeUndefined();
    } finally {
      await writeFile(calcReal, origCalc, 'utf8');
    }

    // 超过 8 个长词（第 9 词仅位于 extraAnchors）-> 走 LIKE/精确扫描而非截断 FTS 8 词导致误丢失
    await svc.recordNote(repo, {
      noteId: 'nine-terms-note',
      anchor: 'module:core',
      extraAnchors: ['interface:core/NinthAnchorToken'],
      kind: 'decision',
      topic: 'TermOneA TermTwoB TermThreeC TermFourD TermFiveE TermSixF TermSevenG TermEightH',
      conclusion: 'Covers all eight head terms.',
      body: 'Body has no ninth token.',
    });
    const nineTermsFind = await svc.find(
      repo,
      'TermOneA TermTwoB TermThreeC TermFourD TermFiveE TermSixF TermSevenG TermEightH NinthAnchorToken',
      { kind: 'note' },
    );
    expect(nineTermsFind.hits.some(h => h.id === 'nine-terms-note')).toBe(true);

    // Search Unicode case folding（ß -> ss）与分页 limit=1 截断后继时 supersededBy 导航保留
    await svc.recordNote(repo, {
      noteId: 'unicode-fold-note',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Große Straße Routing',
      conclusion: 'Normalizes Unicode sharp-s.',
      body: 'Details.',
    });
    const unicodeFind = await svc.find(repo, 'STRASSE', { kind: 'note' });
    expect(unicodeFind.hits.some(h => h.id === 'unicode-fold-note')).toBe(true);

    // 当 old/new 同时匹配同一词且被 limit=1 截断掉 new 时，supersededBy 仍保留 old->new 导航
    await svc.recordNote(repo, {
      noteId: 'cap-top-blocker',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'PageLimitNeedle',
      conclusion: 'PageLimitNeedle exact winner.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'PageLimitNeedle',
    });
    await svc.recordNote(repo, {
      noteId: 'cap-old',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'CapPagedScope',
      conclusion: 'Mentions PageLimitNeedle old v1.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'PageLimitNeedle old',
    });
    await svc.recordNote(repo, {
      noteId: 'cap-new',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'CapPagedScope',
      conclusion: 'Mentions PageLimitNeedle new v2.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'cap-old',
      body: 'PageLimitNeedle new',
    });
    const limitedFind = await svc.find(repo, 'PageLimitNeedle', { kind: 'note', limit: 1, format: 'md' });
    expect(limitedFind.hits).toHaveLength(1);
    expect(limitedFind.hits[0]?.id).toBe('cap-top-blocker');
    expect(limitedFind.supersededBy?.['cap-old']).toBe('cap-new');
    expect(limitedFind.markdown).toContain('`note:cap-old` -> `note:cap-new`');

    // Doc module:core data.linkedNotes 仅包含当前页笔记，且已折叠的 file: 旧版不计入 subFileNoteCount
    await svc.recordNote(repo, {
      noteId: 'subfile-v1',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'CalcSubScope',
      conclusion: 'Old file note.',
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'v1',
    });
    await svc.recordNote(repo, {
      noteId: 'subfile-v2',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'CalcSubScope',
      conclusion: 'New file note.',
      trustState: 'verified',
      actorRole: 'scribe',
      supersedes: 'subfile-v1',
      body: 'v2',
    });
    const modDocPage = await svc.look(repo, 'module:core');
    expect(modDocPage.summary).toContain('接口 0 · 文件 1 · 关系边 0');
    expect((modDocPage.data['pageNoteIds'] as string[])).toBeDefined();
    expect((modDocPage.data['linkedNotes'] as Array<{ noteId: string }>).map(n => n.noteId)).toEqual(
      expect.arrayContaining(modDocPage.data['pageNoteIds'] as string[]),
    );

    // Search Markdown 严格遵守 maxBytes 并展示实际数量
    const tightMd = renderSearchMarkdown(findRes, 260);
    expect(Buffer.byteLength(tightMd, 'utf8')).toBeLessThanOrEqual(260);
    expect(tightMd).toContain('实际展示 1 条');

    // Doc 单块截断标记 byteTruncated
    const docMod = renderModuleDocView({
      module: { id: 'core', name: 'Core', responsibility: 'C', paths: ['src/core'], interfaces: [], dependsOn: [] },
      catalog: { status: 'ready', architecture: null, modules: [], adopted: null, conflicts: [], issues: [] },
      linkedNotes: [],
      edgeNotes: [],
      subFileNoteCount: 0,
      maxBytes: 90,
    });
    expect(docMod.byteTruncated).toBe(true);
    expect(Buffer.byteLength(docMod.summary, 'utf8')).toBeLessThanOrEqual(90);
  });

  it('Group 15: OS 跨进程锁恢复与竞争、CAS 冲突磁盘回滚、磁盘未索引环路拦截及悬空替代/缺依据动态边 lint', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();

    // 1) 过期 >30s 锁文件可自动恢复（锁位于宿主 per-UID tmpdir，不污染仓库目录）
    const rKey = repoKeyFor(await realpath(repo));
    const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
    const hostLocksRoot = join(tmpdir(), `dsh-workbench-locks-${uidTag}`);
    const locksDir = join(hostLocksRoot, rKey);
    tempDirs.push(locksDir);
    await mkdir(locksDir, { recursive: true });
    await mkdir(join(repo, '.workbench', 'local'), { recursive: true });
    const crypto = await import('node:crypto');
    const lockFile = join(locksDir, `${crypto.createHash('sha256').update('note:stale-lock-note', 'utf8').digest('hex').slice(0, 24)}.lock`);
    await writeFile(lockFile, JSON.stringify({ token: 'dead:1', pid: 999999, createdAtMs: Date.now() - 40_000 }), 'utf8');
    await utimes(lockFile, new Date(Date.now() - 40_000), new Date(Date.now() - 40_000));

    const recAfterStale = await svc.recordNote(repo, {
      noteId: 'stale-lock-note',
      anchor: 'module:core',
      topic: 'Lock Recovery',
      conclusion: 'Recovered stale OS lock cleanly.',
      body: 'ok',
    });
    expect(recAfterStale.status).toBe('recorded');

    // 1b) 即使 expiresAtMs 尚未过期（刚创建 0ms），若持有 PID 已死亡（ESRCH），也立即回收锁不卡死 30s
    const deadFreshLockFile = join(locksDir, `${crypto.createHash('sha256').update('note:dead-pid-fresh-note', 'utf8').digest('hex').slice(0, 24)}.lock`);
    await writeFile(
      deadFreshLockFile,
      JSON.stringify({ token: 'dead-fresh:999999', pid: 999999, createdAtMs: Date.now(), expiresAtMs: Date.now() + 30_000 }),
      'utf8',
    );
    const recAfterDeadFresh = await svc.recordNote(repo, {
      noteId: 'dead-pid-fresh-note',
      anchor: 'module:core',
      topic: 'Dead PID Recovery',
      conclusion: 'Recovered fresh dead-PID lock cleanly.',
      body: 'ok',
    });
    expect(recAfterDeadFresh.status).toBe('recorded');

    // 1c) withFallbackExclOsLock：跨平台可测双并发争抢死 PID 锁、0 字节残缺锁、死 PID .recover 锁与活 PID .recover 不可误删保护
    const fbDeadLockPath = join(locksDir, 'fallback-dead-pid.lock');
    await writeFile(
      fbDeadLockPath,
      JSON.stringify({ token: 'dead:999999', pid: 999999, expiresAtMs: Date.now() + 30_000 }),
      'utf8',
    );
    let fbActive = 0;
    let fbOverlap = false;
    const fbEntries: string[] = [];
    await Promise.all([
      withFallbackExclOsLock(fbDeadLockPath, 'fb-race-a', async lease => {
        expect(lease.isValid()).toBe(true);
        fbActive += 1;
        if (fbActive > 1) fbOverlap = true;
        fbEntries.push('a');
        await new Promise(r => setTimeout(r, 80));
        fbActive -= 1;
      }),
      withFallbackExclOsLock(fbDeadLockPath, 'fb-race-b', async lease => {
        expect(lease.isValid()).toBe(true);
        fbActive += 1;
        if (fbActive > 1) fbOverlap = true;
        fbEntries.push('b');
        await new Promise(r => setTimeout(r, 80));
        fbActive -= 1;
      }),
    ]);
    expect(fbOverlap).toBe(false);
    expect(fbEntries.sort()).toEqual(['a', 'b']);

    const fbEmptyLockPath = join(locksDir, 'fallback-empty.lock');
    await writeFile(fbEmptyLockPath, '', 'utf8');
    await utimes(fbEmptyLockPath, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));
    const emptyRecovered = await withFallbackExclOsLock(fbEmptyLockPath, 'fb-empty', async lease => lease.isValid());
    expect(emptyRecovered).toBe(true);

    // 死 PID 遗留 .recover 锁可被清理并继续加锁
    const fbDeadRecLock = join(locksDir, 'fallback-dead-rec.lock');
    await writeFile(fbDeadRecLock, JSON.stringify({ token: 'dead:rec', pid: 999999 }), 'utf8');
    await writeFile(`${fbDeadRecLock}.recover`, JSON.stringify({ token: 'dead-rec', pid: 999999 }), 'utf8');
    const deadRecRecovered = await withFallbackExclOsLock(fbDeadRecLock, 'fb-dead-rec', async lease => lease.isValid());
    expect(deadRecRecovered).toBe(true);

    // 活 PID 持有的 .recover 锁即使 mtime 陈旧 > 10s，也绝不能按 mtime 强删；只有原主释放后才允许继续
    const fbLiveRecLock = join(locksDir, 'fallback-live-rec.lock');
    await writeFile(fbLiveRecLock, JSON.stringify({ token: 'live:rec', pid: process.pid }), 'utf8');
    await writeFile(`${fbLiveRecLock}.recover`, JSON.stringify({ token: 'live-rec-owner', pid: process.pid }), 'utf8');
    const oldTs = new Date(Date.now() - 15_000);
    await utimes(`${fbLiveRecLock}.recover`, oldTs, oldTs);
    let releasedLiveRecAt = 0;
    const recReleaseTimer = setTimeout(() => {
      releasedLiveRecAt = Date.now();
      void rm(`${fbLiveRecLock}.recover`, { force: true }).then(() => rm(fbLiveRecLock, { force: true }));
    }, 220);
    const liveRecWait = await withFallbackExclOsLock(fbLiveRecLock, 'fb-live-rec', async lease => ({
      valid: lease.isValid(),
      enteredAt: Date.now(),
    }));
    clearTimeout(recReleaseTimer);
    expect(liveRecWait.valid).toBe(true);
    expect(releasedLiveRecAt).toBeGreaterThan(0);
    expect(liveRecWait.enteredAt).toBeGreaterThanOrEqual(releasedLiveRecAt - 10);

    // 1d) 外部磁盘编辑器在 recordNote / verifyNote 读完笔记、原子写盘前一瞬间篡改笔记 -> pre-replace SHA 校验中止并返回 conflict，保留外部内容
    await svc.recordNote(repo, {
      noteId: 'ext-race-note',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'External Race Guard',
      conclusion: 'Initial indexed conclusion.',
      actorRole: 'scribe',
      body: 'v1',
    });
    const extRacePath = join(repo, '.workbench/notes/files/ext-race-note.md');
    const extSavedBytes = encodeNoteFile({
      anchor: { kind: 'file', path: 'src/core/calc.ts' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'External Race Guard',
      conclusion: 'External editor saved right before replace.',
      basisFiles: ['src/core/calc.ts'],
      body: 'external-winner',
    });
    const origBoundaryReadRaw = PathBoundary.prototype.readRaw;
    vi.spyOn(PathBoundary.prototype, 'readRaw').mockImplementationOnce(async function (this: PathBoundary, rel, maxB) {
      // 第一读：notes/files/ext-race-note.md
      return origBoundaryReadRaw.call(this, rel, maxB);
    }).mockImplementationOnce(async function (this: PathBoundary, rel, maxB) {
      // 第二读（computeBasisHashes 读 src/core/calc.ts）：注入外部编辑器落盘
      const res = await origBoundaryReadRaw.call(this, rel, maxB);
      writeFileSync(extRacePath, extSavedBytes);
      return res;
    });
    const verifyExtRace = await svc.verifyNote(repo, 'ext-race-note', { actorRole: 'scribe' });
    expect(verifyExtRace.status).toBe('conflict');
    expect(await readFile(extRacePath, 'utf8')).toBe(Buffer.from(extSavedBytes).toString('utf8'));
    await rm(extRacePath, { force: true });
    db.prepare("DELETE FROM workbench_knowledge_files WHERE entity_id = 'ext-race-note'").run();

    // 1e) lease 失效（租约被中断）后禁止执行 unlink/覆写回滚，返回 conflict 且保留磁盘并发获胜文件
    const leaseVictimRes = await svc.recordNote(repo, {
      noteId: 'lease-victim',
      anchor: 'module:core',
      topic: 'Lease Victim',
      conclusion: 'Initial safe body.',
      body: 'v0',
    });
    expect(leaseVictimRes.status).toBe('recorded');
    const leaseVictimPath = join(repo, '.workbench/notes/core/lease-victim.md');
    const winnerAfterLeaseBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Lease Victim',
      conclusion: 'External concurrent winner written after lease lost.',
      basisFiles: [],
      body: 'winner',
    });
    const svcAny = svc as unknown as {
      withOsNoteLock<T>(realRoot: string, lockSubject: string, fn: (lease: { isValid: () => boolean }) => Promise<T>): Promise<T>;
      asHost(): { store: { atomic<T>(fn: () => T): T } };
    };
    const realOsLock = svcAny.withOsNoteLock.bind(svc);
    let flipLease = false;
    vi.spyOn(svcAny, 'withOsNoteLock').mockImplementationOnce((rRoot, subj, fn) =>
      realOsLock(rRoot, subj, origLease => fn({ isValid: () => !flipLease && origLease.isValid() })),
    );
    const realLeaseAtomic = svcAny.asHost().store.atomic.bind(svcAny.asHost().store);
    vi.spyOn(svcAny.asHost().store, 'atomic').mockImplementationOnce(fn => {
      // 模拟原子提交瞬前租约失效且并发获胜者已将新版本落盘，检验安全回滚严禁覆写 winnerAfterLeaseBytes
      flipLease = true;
      writeFileSync(leaseVictimPath, winnerAfterLeaseBytes);
      return realLeaseAtomic(fn);
    });
    const leaseLostOutcome = await svc.recordNote(repo, {
      noteId: 'lease-victim',
      anchor: 'module:core',
      topic: 'Lease Victim',
      conclusion: 'Loser write after lease killed.',
      body: 'loser',
    });
    expect(leaseLostOutcome.status).toBe('conflict');
    expect(await readFile(leaseVictimPath, 'utf8')).toBe(Buffer.from(winnerAfterLeaseBytes).toString('utf8'));

    // Worker 尝试修改/清空已有 supersedes 的笔记必须被拒绝
    await svc.recordNote(repo, {
      noteId: 'sup-protected-base',
      anchor: 'module:core',
      topic: 'Sup Protected',
      conclusion: 'Base.',
      actorRole: 'scribe',
      body: 'b',
    });
    await svc.recordNote(repo, {
      noteId: 'sup-protected-child',
      anchor: 'module:core',
      topic: 'Sup Protected',
      conclusion: 'Child with supersedes.',
      actorRole: 'scribe',
      supersedes: 'sup-protected-base',
      body: 'c',
    });
    const workerTouchSup = await svc.recordNote(repo, {
      noteId: 'sup-protected-child',
      anchor: 'module:core',
      topic: 'Sup Protected',
      conclusion: 'Worker tries revising note carrying supersedes.',
      actorRole: 'worker',
      body: 'worker-edit',
    });
    expect(workerTouchSup.status).toBe('rejected');

    // 首次 verifyNote 也必须校验磁盘 supersedes 链（存在损坏中间跳时拒绝）
    await svc.recordNote(repo, {
      noteId: 'verify-sup-target',
      anchor: 'module:core',
      topic: 'Verify Chain',
      conclusion: 'Target.',
      actorRole: 'scribe',
      body: 't',
    });
    await writeFile(
      join(repo, '.workbench/notes/core/verify-sup-child.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Verify Chain',
        conclusion: 'Child pointing to target.',
        basisFiles: [],
        supersedes: 'verify-sup-target',
        body: 'c',
      }),
    );
    await writeFile(join(repo, '.workbench/notes/core/verify-sup-target.md'), 'broken note file', 'utf8');
    const verifyBadChain = await svc.verifyNote(repo, 'verify-sup-child', { actorRole: 'scribe' });
    expect(verifyBadChain.status).toBe('rejected');
    expect(verifyBadChain.reason).toContain('verify-sup-target');
    // 清理损坏临时笔记文件以便后续 lint 测试干净
    await rm(join(repo, '.workbench/notes/core/verify-sup-target.md'), { force: true });
    await rm(join(repo, '.workbench/notes/core/verify-sup-child.md'), { force: true });

    // 2) 磁盘存在未索引 supersedes 环路时，recordNote 必须回读磁盘阻止成环
    await writeFile(
      join(repo, '.workbench/notes/core/disk-a.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Disk Cycle A',
        conclusion: 'A',
        basisFiles: [],
        body: 'A',
      }),
    );
    await writeFile(
      join(repo, '.workbench/notes/core/disk-b.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Disk Cycle B',
        conclusion: 'B',
        basisFiles: [],
        supersedes: 'disk-a',
        body: 'B',
      }),
    );
    // disk-a 与 disk-b 均未 reconcile 入库；直接 recordNote(disk-a, { supersedes: 'disk-b' }) 必须检测到 disk-b->disk-a 成环
    const cycleRes = await svc.recordNote(repo, {
      noteId: 'disk-a',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Disk Cycle A',
      conclusion: 'Cycle',
      actorRole: 'scribe',
      supersedes: 'disk-b',
      body: 'Cycle attempt',
    });
    expect(cycleRes.status).toBe('rejected');
    expect(cycleRes.reason).toContain('cycle');

    // 链条中间存在损坏的未索引磁盘文件时，supersedes 写入必须报错拒绝（禁止悄然断链）
    await svc.recordNote(repo, {
      noteId: 'corrupt-hop-target',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Corrupt Chain',
      conclusion: 'Valid target.',
      actorRole: 'scribe',
      body: 'ok',
    });
    await writeFile(join(repo, '.workbench/notes/core/corrupt-hop-target.md'), 'not a valid note file', 'utf8');
    const corruptChainRes = await svc.recordNote(repo, {
      noteId: 'corrupt-hop-child',
      anchor: 'module:core',
      kind: 'decision',
      topic: 'Corrupt Chain',
      conclusion: 'Points to corrupted hop.',
      actorRole: 'scribe',
      supersedes: 'corrupt-hop-target',
      body: 'fail',
    });
    expect(corruptChainRes.status).toBe('rejected');
    expect(corruptChainRes.reason).toContain('corrupt-hop-target');
    await rm(join(repo, '.workbench/notes/core/corrupt-hop-target.md'), { force: true });

    // 3) SQLite 写入失败（行标识 docId/writeRev/blobSha 未变）时严格回滚磁盘；若 write_rev 已被他方推进则拒覆写并标脏返回 conflict
    await svc.recordNote(repo, {
      noteId: 'cas-note',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'CAS Note',
      conclusion: 'Original v1 conclusion.',
      body: 'Original v1 body.',
    });
    const noteDiskPath = join(repo, '.workbench/notes/files/cas-note.md');
    const originalDiskText = await readFile(noteDiskPath, 'utf8');
    const hostAny = (svc as unknown as { asHost(): { store: { atomic<T>(fn: () => T): T } } }).asHost();
    const realAtomic = hostAny.store.atomic.bind(hostAny.store);

    // 3a) 行标识未变但 SQLite atomic 失败 -> 回滚磁盘恢复 originalDiskText
    vi.spyOn(hostAny.store, 'atomic').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY simulated');
    });
    await expect(
      svc.recordNote(repo, {
        noteId: 'cas-note',
        anchor: 'file:src/core/calc.ts',
        basisPaths: ['src/core/calc.ts'],
        topic: 'CAS Note',
        conclusion: 'Transient sqlite error should roll back.',
        body: 'Rollback body.',
      }),
    ).rejects.toThrow('SQLITE_BUSY simulated');
    expect(await readFile(noteDiskPath, 'utf8')).toBe(originalDiskText);

    // 3b) 模拟在 lock 之后 atomic 提交之前数据库 write_rev 发生竞争（注入 store.atomic 提前改 write_rev）-> 返回 conflict 且不盲目覆写磁盘，标脏待对账
    const origAtomic = db.prepare('UPDATE workbench_knowledge_files SET write_rev = write_rev + 1 WHERE entity_id = ?');
    let injectedOnce = false;
    vi.spyOn(hostAny.store, 'atomic').mockImplementationOnce(fn => {
      if (!injectedOnce) {
        injectedOnce = true;
        origAtomic.run('cas-note');
      }
      return realAtomic(fn);
    });
    const casConflict = await svc.recordNote(repo, {
      noteId: 'cas-note',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'CAS Note',
      conclusion: 'Conflicting v2 hits write_rev drift.',
      body: 'Conflicting v2 body.',
    });
    expect(casConflict.status).toBe('conflict');
    await writeFile(noteDiskPath, originalDiskText, 'utf8');
    await svc.reconcile(repo);

    // 3b) 两个独立 WorkbenchGraphService 实例共享同一 DB 并发编辑同一笔记 -> 通过进程内全局/文件锁串行化，磁盘与 SQLite/FTS 一致不丢写
    const ca2 = new CodeAnalysisService();
    const svc2 = new WorkbenchGraphService({ store: wrapDatabaseSync(db), resolveCodeAnalysis: () => ca2 });
    cleanups.push(async () => {
      await svc2.close();
      await ca2.close();
    });
    await svc.recordNote(repo, {
      noteId: 'race-note',
      anchor: 'module:core',
      topic: 'Race Topic',
      conclusion: 'Initial v0',
      body: 'v0',
    });
    const [race1, race2] = await Promise.all([
      svc.recordNote(repo, {
        noteId: 'race-note',
        anchor: 'module:core',
        topic: 'Race Topic',
        conclusion: 'WriterOneNeedle conclusion',
        body: 'WriterOneNeedle body',
      }),
      svc2.recordNote(repo, {
        noteId: 'race-note',
        anchor: 'module:core',
        topic: 'Race Topic',
        conclusion: 'WriterTwoNeedle conclusion',
        body: 'WriterTwoNeedle body',
      }),
    ]);
    expect(race1.status).toBe('recorded');
    expect(race2.status).toBe('recorded');
    const raceDisk = decodeNoteFile(
      '.workbench/notes/core/race-note.md',
      await readFile(join(repo, '.workbench/notes/core/race-note.md')),
    );
    expect(typeof raceDisk).not.toBe('string');
    if (typeof raceDisk !== 'string') {
      const winnerNeedle = raceDisk.conclusion.includes('WriterTwoNeedle') ? 'WriterTwoNeedle' : 'WriterOneNeedle';
      const loserNeedle = winnerNeedle === 'WriterTwoNeedle' ? 'WriterOneNeedle' : 'WriterTwoNeedle';
      expect(raceDisk.conclusion).toContain(winnerNeedle);
      const findWin = await svc.find(repo, winnerNeedle, { kind: 'note' });
      expect(findWin.hits.some(h => h.id === 'race-note')).toBe(true);
      const findLose = await svc.find(repo, loserNeedle, { kind: 'note' });
      expect(findLose.hits.some(h => h.id === 'race-note')).toBe(false);
    }

    // 3c) CAS 冲突且磁盘已被他方写入新版本时，安全回滚不得覆盖他方新版本
    const thirdPartyWinnerText = encodeNoteFile({
      anchor: { kind: 'file', path: 'src/core/calc.ts' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'CAS Note',
      conclusion: 'Third party newer disk text must survive rollback.',
      basisFiles: ['src/core/calc.ts'],
      body: 'Third party body.',
    });
    const fsSync = await import('node:fs');
    vi.spyOn(hostAny.store, 'atomic').mockImplementationOnce(fn => {
      origAtomic.run('cas-note');
      fsSync.writeFileSync(noteDiskPath, thirdPartyWinnerText, 'utf8');
      return realAtomic(fn);
    });
    const skipRollbackConflict = await svc.recordNote(repo, {
      noteId: 'cas-note',
      anchor: 'file:src/core/calc.ts',
      basisPaths: ['src/core/calc.ts'],
      topic: 'CAS Note',
      conclusion: 'Loser write should not clobber third party.',
      body: 'Loser body.',
    });
    expect(skipRollbackConflict.status).toBe('conflict');
    expect(await readFile(noteDiskPath, 'utf8')).toBe(Buffer.from(thirdPartyWinnerText).toString('utf8'));

    // 3d) 未入库磁盘笔记在 verifyNote 落库失败（非 CAS SQLite 错误）时，必须严格回滚磁盘为原始未核验字节
    const unindexedVerifyPath = join(repo, '.workbench/notes/core/unindexed-verify-fail.md');
    const unindexedVerifyOrigBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [],
      kind: 'decision',
      topic: 'Unindexed Verify Rollback',
      conclusion: 'Disk only pre-verify note.',
      basisFiles: [],
      trustState: 'observed',
      body: 'pre-verify',
    });
    await writeFile(unindexedVerifyPath, unindexedVerifyOrigBytes);
    vi.spyOn(hostAny.store, 'atomic').mockImplementationOnce(() => {
      throw new Error('SQLITE_IOERR simulated');
    });
    await expect(svc.verifyNote(repo, 'unindexed-verify-fail', { actorRole: 'scribe' })).rejects.toThrow('SQLITE_IOERR simulated');
    expect(await readFile(unindexedVerifyPath, 'utf8')).toBe(Buffer.from(unindexedVerifyOrigBytes).toString('utf8'));
    await rm(unindexedVerifyPath, { force: true });

    // 3e) archiveNote 在目标仍被已索引或仅存在于磁盘的 supersedes 引用时必须拒绝归档
    await svc.recordNote(repo, {
      noteId: 'archive-target',
      anchor: 'module:core',
      topic: 'Archive Target',
      conclusion: 'Target referenced by supersedes.',
      actorRole: 'scribe',
      body: 'target',
    });
    await svc.recordNote(repo, {
      noteId: 'archive-child-indexed',
      anchor: 'module:core',
      topic: 'Archive Child',
      conclusion: 'References archive-target.',
      actorRole: 'scribe',
      supersedes: 'archive-target',
      body: 'child',
    });
    const rejectArchiveIndexed = await svc.archiveNote(repo, 'archive-target');
    expect(rejectArchiveIndexed.status).toBe('rejected');

    // 将引用方从 SQLite 索引移除（模拟未同步的磁盘笔记），archiveNote 仍必须经磁盘兜底扫描拦截
    db.prepare("DELETE FROM workbench_knowledge_files WHERE entity_id = 'archive-child-indexed'").run();
    const rejectArchiveDisk = await svc.archiveNote(repo, 'archive-target');
    expect(rejectArchiveDisk.status).toBe('rejected');
    await rm(join(repo, '.workbench/notes/core/archive-child-indexed.md'), { force: true });
    const okArchiveAfterUnref = await svc.archiveNote(repo, 'archive-target');
    expect(okArchiveAfterUnref.status).toBe('archived');

    // 3f) archiveNote 在扫描覆盖不完整/读错或存在无法解码的磁盘笔记时必须 fail-closed 拒绝归档，保留目标文件与 SQLite 行
    await svc.recordNote(repo, {
      noteId: 'archive-safe-target',
      anchor: 'module:core',
      topic: 'Archive Guard Target',
      conclusion: 'Must not archive when scan incomplete or corrupt disk note exists.',
      actorRole: 'scribe',
      body: 'safe target',
    });
    const archiveSafePath = join(repo, '.workbench/notes/core/archive-safe-target.md');
    const corruptOtherPath = join(repo, '.workbench/notes/core/corrupt-other.md');
    await writeFile(corruptOtherPath, 'corrupt frontmatter without note header', 'utf8');
    const rejectOnCorrupt = await svc.archiveNote(repo, 'archive-safe-target');
    expect(rejectOnCorrupt.status).toBe('rejected');
    expect(await readFile(archiveSafePath, 'utf8')).toContain('Archive Guard Target');
    expect(
      db.prepare("SELECT entity_id FROM workbench_knowledge_files WHERE entity_id = 'archive-safe-target'").get(),
    ).toBeTruthy();
    await rm(corruptOtherPath, { force: true });

    const symBucketPath = join(repo, '.workbench/notes/sym-incomplete-bucket');
    await symlink(repo, symBucketPath);
    try {
      const rejectOnIncomplete = await svc.archiveNote(repo, 'archive-safe-target');
      expect(rejectOnIncomplete.status).toBe('rejected');
      expect(await readFile(archiveSafePath, 'utf8')).toContain('Archive Guard Target');
      expect(
        db.prepare("SELECT entity_id FROM workbench_knowledge_files WHERE entity_id = 'archive-safe-target'").get(),
      ).toBeTruthy();
    } finally {
      await rm(symBucketPath, { force: true });
    }
    expect((await svc.archiveNote(repo, 'archive-safe-target')).status).toBe('archived');

    // 3g) 目标笔记自身文件损坏（含已入库与未入库两种形态）时，archiveNote 必须先解码再跳过自身 -> 拒绝归档并原封保留目标文件
    await svc.recordNote(repo, {
      noteId: 'corrupt-self-indexed',
      anchor: 'module:core',
      topic: 'Corrupt Self Indexed',
      conclusion: 'Valid before corruption.',
      actorRole: 'scribe',
      body: 'self',
    });
    const corruptSelfIndexedPath = join(repo, '.workbench/notes/core/corrupt-self-indexed.md');
    await writeFile(corruptSelfIndexedPath, 'not a valid note file', 'utf8');
    const rejectSelfIndexed = await svc.archiveNote(repo, 'corrupt-self-indexed');
    expect(rejectSelfIndexed.status).toBe('rejected');
    expect(await readFile(corruptSelfIndexedPath, 'utf8')).toBe('not a valid note file');
    await rm(corruptSelfIndexedPath, { force: true });
    db.prepare("DELETE FROM workbench_knowledge_files WHERE entity_id = 'corrupt-self-indexed'").run();

    const corruptSelfDiskPath = join(repo, '.workbench/notes/core/corrupt-self-disk.md');
    await writeFile(corruptSelfDiskPath, 'corrupt disk only target', 'utf8');
    const rejectSelfDisk = await svc.archiveNote(repo, 'corrupt-self-disk');
    expect(rejectSelfDisk.status).toBe('rejected');
    expect(await readFile(corruptSelfDiskPath, 'utf8')).toBe('corrupt disk only target');
    await rm(corruptSelfDiskPath, { force: true });

    // 4) dangling_supersedes 与绕过写入的 dynamic_edge_missing_basis 均在 lintKnowledge 上报
    await writeFile(
      join(repo, '.workbench/notes/core/dangling-sup.md'),
      encodeNoteFile({
        anchor: { kind: 'module', moduleId: 'core' },
        extraAnchors: [],
        kind: 'decision',
        topic: 'Dangling Sup',
        conclusion: 'Missing target.',
        basisFiles: [],
        supersedes: 'deleted-target',
        body: 'dangling',
      }),
    );
    await mkdir(join(repo, '.workbench/notes/edges'), { recursive: true });
    await writeFile(
      join(repo, '.workbench/notes/edges/dyn-no-basis.md'),
      encodeNoteFile({
        anchor: {
          kind: 'edge',
          source: 'dynamic',
          from: { kind: 'module', moduleId: 'api' },
          to: { kind: 'module', moduleId: 'core' },
          key: 'ev',
        },
        extraAnchors: [],
        kind: 'link',
        topic: 'Dyn No Basis',
        conclusion: 'Missing basis.',
        basisFiles: [],
        body: 'missing',
      }),
    );
    await svc.writeArchitecture(repo, { modules: ['core', 'api'], crossWorkspace: { dependsOn: [], contains: [] } });
    await svc.writeModule(repo, { id: 'core', name: 'Core', responsibility: 'C', paths: ['src/core'], interfaces: [], dependsOn: [] });
    await svc.writeModule(repo, { id: 'api', name: 'API', responsibility: 'A', paths: ['src/api'], interfaces: [], dependsOn: [] });
    const lintRes = await svc.lintKnowledge(repo);
    expect(lintRes.supersedesIssues?.some(i => i.noteId === 'dangling-sup' && i.reason === 'dangling_supersedes:deleted-target')).toBe(true);
    expect(lintRes.p0Broken.brokenAnchors.some(b => b.noteId === 'dyn-no-basis' && b.reason === 'dynamic_edge_missing_basis')).toBe(true);

    // 5) 工作区在 lintKnowledge 捕获窗口发生漂移时，对真实缺失的 import 边跳过 dangling_import_edge 误报；无漂移时则准确上报告警
    await svc.recordNote(repo, {
      noteId: 'import-missing-note',
      anchor: {
        kind: 'edge',
        source: 'import',
        from: { kind: 'file', path: 'src/api/handler.ts' },
        to: { kind: 'file', path: 'src/core/does-not-exist-import.ts' },
      },
      kind: 'link',
      topic: 'Missing Import Edge',
      conclusion: 'Not imported on disk.',
      body: 'missing',
    });
    const { ca: caLint, svc: svcLint } = createService();
    const origLintCapture = caLint.captureFileGraph.bind(caLint);
    vi.spyOn(caLint, 'captureFileGraph').mockImplementationOnce(async (root, opts, sig) => {
      const res = await origLintCapture(root, opts, sig);
      await writeFile(join(repo, 'src/core/calc.ts'), 'export function add() { return 42; }\n', 'utf8');
      return res;
    });
    const driftedLint = await svcLint.lintKnowledge(repo);
    expect(driftedLint.importEdgeCoverageStatus).toBe('skipped');
    expect(driftedLint.p0Broken.brokenAnchors.some(b => b.noteId === 'import-missing-note' && b.reason === 'dangling_import_edge')).toBe(false);

    // 无窗口漂移的后续 lint 必须报出真实的 dangling_import_edge
    const cleanWindowLint = await svcLint.lintKnowledge(repo);
    expect(cleanWindowLint.importEdgeCoverageStatus).toBe('ready');
    expect(cleanWindowLint.p0Broken.brokenAnchors.some(b => b.noteId === 'import-missing-note' && b.reason === 'dangling_import_edge')).toBe(true);
  });

  it('Group 16: Trace >12 步全量校验、partial completeFromPaths、cold 封顶 pending、dynamic 基线对齐与 BFS Tree + 双向动态桥接', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { db, svc } = createService();
    await svc.writeArchitecture(repo, {
      modules: ['api', 'core'],
      crossWorkspace: {
        dependsOn: [{ from: 'api', to: 'core', reason: 'r1' }],
        contains: [],
      },
    });
    await svc.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [{ to: 'core', reason: 'r1' }],
    });
    await svc.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });

    // 1) >12 步 Trace：前 12 步全部 ok，第 13 步指向缺失 formal 边 -> overallStatus 必须降为 stale
    const validFormalVia: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'formal',
      from: { kind: 'module', moduleId: 'api' },
      to: { kind: 'module', moduleId: 'core' },
      key: 'r1',
    };
    const reverseDynVia = (idx: number): EdgeAnchorV1 => ({
      kind: 'edge',
      source: 'dynamic',
      from: { kind: 'module', moduleId: 'core' },
      to: { kind: 'module', moduleId: 'api' },
      key: `cb_${idx}`,
    });
    const steps14: Array<{ via: EdgeAnchorV1; label?: string }> = [];
    for (let i = 0; i < 6; i += 1) {
      steps14.push({ via: validFormalVia, label: `ok-f-${i}` });
      steps14.push({ via: reverseDynVia(i), label: `ok-d-${i}` });
    }
    steps14.push({
      via: {
        kind: 'edge',
        source: 'formal',
        from: { kind: 'module', moduleId: 'api' },
        to: { kind: 'module', moduleId: 'missing_mod' },
        key: 'broken',
      },
      label: 'gap-at-13',
    });
    await svc.recordNote(repo, {
      noteId: 'long-flow-13',
      anchor: 'module:api',
      kind: 'flow',
      topic: 'Long 13 Step Flow',
      conclusion: 'Tests step 13 gap.',
      basisPaths: ['src/api/handler.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      steps: steps14,
      body: 'Body',
    });
    const trace13 = await svc.look(repo, 'trace:long-flow-13');
    expect(trace13.summary).toContain('[trace:stale | flow:verified]');
    expect(trace13.summary).toContain('1 more steps');
    expect((trace13.data['steps'] as Array<{ index: number; edgeStatus: string }>)[12]?.edgeStatus).toBe('gap');

    // 2) completeFromPaths 不含起点（即使在 snapshot.nodes 中）-> incomplete/pending；cold + verified destAttached -> 仍封顶 pending
    const partialTrace = renderTraceView({
      flowNote: {
        id: 'partial-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Partial Import Flow',
        conclusion: 'Checks completeFromPaths',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        steps: [
          {
            via: {
              kind: 'edge',
              source: 'import',
              from: { kind: 'file', path: 'src/api/handler.ts' },
              to: { kind: 'file', path: 'src/core/calc.ts' },
            },
          },
        ],
        body: '',
      },
      flowEffectiveStatus: 'verified',
      flowBadge: 'verified',
      catalog: { status: 'ready', architecture: null, modules: [], adopted: null, conflicts: [], issues: [] },
      snapshot: {
        status: 'ready',
        complete: false,
        nodes: ['src/api/handler.ts', 'src/core/calc.ts'],
        edges: [],
        completeFromPaths: [],
        unresolvedCount: 1,
      },
      listNotesByAnchors: () => [
        {
          docId: 1,
          path: '.workbench/notes/files/dest.md',
          blobSha: 's1',
          noteId: 'dest-v',
          kind: 'decision',
          anchorStr: 'file:src/core/calc.ts',
          anchor: { kind: 'file', path: 'src/core/calc.ts' },
          extraAnchors: [],
          topic: 'Dest',
          conclusion: 'Dest verified',
          basisFiles: [],
          basisHashes: {},
          hasBasisBaseline: true,
          trustState: 'verified',
          verifiedBy: 'scribe',
          bodyBytes: 10,
          verifyState: null,
          verifyReason: null,
          verifyReasons: [],
        },
      ],
    });
    expect(partialTrace.data['overallStatus']).toBe('pending');
    expect((partialTrace.data['steps'] as Array<{ edgeStatus: string; stepStatus: string }>)[0]).toMatchObject({
      edgeStatus: 'incomplete',
      stepStatus: 'pending',
    });

    // 3) dynamic 步依赖父级 flow basisFiles 且父级已 stale -> 即使 destAttached 为 verified，该步仍不得标 verified/observed
    const staleDynTrace = renderTraceView({
      flowNote: {
        id: 'stale-dyn-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Stale Dynamic Flow',
        conclusion: 'Checks dynamic inherits stale flow basis',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        steps: [
          {
            via: {
              kind: 'edge',
              source: 'dynamic',
              from: { kind: 'module', moduleId: 'api' },
              to: { kind: 'module', moduleId: 'core' },
              key: 'emit',
            },
          },
        ],
        body: '',
      },
      flowEffectiveStatus: 'stale',
      flowBadge: 'stale:basis_changed',
      catalog: { status: 'ready', architecture: null, modules: [], adopted: null, conflicts: [], issues: [] },
      snapshot: { status: 'cold' },
      listNotesByAnchors: () => [],
    });
    expect(staleDynTrace.data['overallStatus']).toBe('stale');

    // 4) BFS 拓扑树优先展开全部第 1 层邻居，保留文件自导入 ↺，且双向动态桥接区分出口/入口与 [typeOnly-import folded]
    const bfsTree = renderTreeView({
      rootAnchor: 'module:root',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [
          { id: 'root', name: 'R', responsibility: 'R', paths: ['src/r'], interfaces: [], dependsOn: [] },
          { id: 'c1', name: 'C1', responsibility: 'C1', paths: ['src/c1'], interfaces: [], dependsOn: [] },
          { id: 'c2', name: 'C2', responsibility: 'C2', paths: ['src/c2'], interfaces: [], dependsOn: [] },
          { id: 'c3', name: 'C3', responsibility: 'C3', paths: ['src/c3'], interfaces: [], dependsOn: [] },
          { id: 'c4', name: 'C4', responsibility: 'C4', paths: ['src/c4'], interfaces: [], dependsOn: [] },
        ],
        adopted: {
          modules: [],
          dependencies: [
            { from: 'root', to: 'c1', reason: 'r' },
            { from: 'root', to: 'c2', reason: 'r' },
            { from: 'root', to: 'c3', reason: 'r' },
            { from: 'root', to: 'c4', reason: 'r' },
            { from: 'c1', to: 'd1', reason: 'r' },
            { from: 'c1', to: 'd2', reason: 'r' },
            { from: 'c2', to: 'd3', reason: 'r' },
            { from: 'c2', to: 'd4', reason: 'r' },
          ],
          containment: [],
          requireDag: true,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: {
        status: 'ready',
        complete: true,
        nodes: ['src/r/a.ts', 'src/c1/b.ts'],
        edges: [{ from: 'src/r/a.ts', to: 'src/c1/b.ts', typeOnly: true }],
        completeFromPaths: ['src/r/a.ts', 'src/c1/b.ts'],
        unresolvedCount: 0,
      },
      direction: 'downstream',
      depth: 2,
      listNotesByAnchors: () => [],
      edgeNotes: [
        {
          docId: 9,
          path: '.workbench/notes/edges/dyn-bridge.md',
          blobSha: 'b',
          noteId: 'dyn-bridge',
          kind: 'link',
          anchorStr: formatAnchorString({
            kind: 'edge',
            source: 'dynamic',
            from: { kind: 'module', moduleId: 'c1' },
            to: { kind: 'module', moduleId: 'root' },
            key: 'cb',
          }),
          anchor: {
            kind: 'edge',
            source: 'dynamic',
            from: { kind: 'module', moduleId: 'c1' },
            to: { kind: 'module', moduleId: 'root' },
            key: 'cb',
          },
          extraAnchors: [],
          topic: 'Callback Bridge',
          conclusion: 'c1 emits back to root.',
          basisFiles: ['src/c1/b.ts'],
          basisHashes: {},
          hasBasisBaseline: false,
          bodyBytes: 10,
          verifyState: null,
          verifyReason: null,
          verifyReasons: [],
        },
      ],
    });
    const visited = bfsTree.data['visitedNodes'] as string[];
    expect(visited).toContain('module:c1');
    expect(visited).toContain('module:c2');
    expect(visited).toContain('module:c3');
    expect(visited).toContain('module:c4');
    expect(bfsTree.summary).toContain('[typeOnly-import folded]');
    expect(bfsTree.summary).toContain('⚡ 动态桥接入口');
    expect(bfsTree.summary).toContain('⚡ 动态桥接出口');

    const selfImportFileTree = renderTreeView({
      rootAnchor: 'file:src/self.ts',
      isModuleRoot: false,
      catalog: { status: 'ready', architecture: null, modules: [], adopted: null, conflicts: [], issues: [] },
      snapshot: {
        status: 'ready',
        complete: true,
        nodes: ['src/self.ts'],
        edges: [{ from: 'src/self.ts', to: 'src/self.ts', typeOnly: false }],
        completeFromPaths: ['src/self.ts'],
        unresolvedCount: 0,
      },
      direction: 'downstream',
      depth: 1,
      listNotesByAnchors: () => [],
      edgeNotes: [],
    });
    expect(selfImportFileTree.summary).toContain('`file:src/self.ts` [import] ↺');

    // 5) 含空格的 formal 边 key 无损编码往返（同时 raw 未编码空格仍拒绝）
    const spaceEdge: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'formal',
      from: { kind: 'module', moduleId: 'api' },
      to: { kind: 'module', moduleId: 'core' },
      key: 'calls auth',
    };
    const spaceEncoded = formatAnchorString(spaceEdge);
    expect(parseAnchorString(spaceEncoded)).toEqual(spaceEdge);
    expect(parseAnchorString('edge:formal:module%3Aapi->module%3Acore#bad key')).toBeNull();

    // 6) verified edgeAttached + stale destAttached -> 步骤降级为 stale，且 refNoteId 指向 stale destAttached；cold 快照 + verified dest -> 封顶 pending
    const mixedStepTrace = renderTraceView({
      flowNote: {
        id: 'mixed-step-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Mixed Evidence Flow',
        conclusion: 'Reduces edge and dest evidence by min rank.',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        steps: [
          { via: validFormalVia, label: 'verified edge but stale dest' },
        ],
        body: '',
      },
      flowEffectiveStatus: 'verified',
      flowBadge: 'verified',
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [
          { id: 'api', name: 'API', responsibility: 'API', paths: ['src/api'], interfaces: [], dependsOn: [] },
          { id: 'core', name: 'Core', responsibility: 'Core', paths: ['src/core'], interfaces: [], dependsOn: [] },
        ],
        adopted: {
          modules: [
            { id: 'api', name: 'API', responsibility: 'API', paths: ['src/api'], interfaces: [], dependsOn: [] },
            { id: 'core', name: 'Core', responsibility: 'Core', paths: ['src/core'], interfaces: [], dependsOn: [] },
          ],
          dependencies: [{ from: 'api', to: 'core', reason: 'r1' }],
          containment: [],
          requireDag: true,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      listNotesByAnchors: anchors => {
        const out: ReturnType<Parameters<typeof renderTraceView>[0]['listNotesByAnchors']> = [];
        if (anchors.includes(formatAnchorString(validFormalVia))) {
          out.push({
            docId: 10,
            path: '.workbench/notes/edges/e.md',
            blobSha: 'se',
            noteId: 'edge-verified',
            kind: 'link',
            anchorStr: formatAnchorString(validFormalVia),
            anchor: validFormalVia,
            extraAnchors: [],
            topic: 'Verified Edge',
            conclusion: 'Edge OK',
            basisFiles: [],
            basisHashes: {},
            hasBasisBaseline: true,
            trustState: 'verified',
            verifiedBy: 'scribe',
            verifiedContentMatch: true,
            bodyBytes: 10,
            verifyState: null,
            verifyReason: null,
            verifyReasons: [],
          });
        }
        if (anchors.includes('module:core')) {
          out.push({
            docId: 11,
            path: '.workbench/notes/core/d.md',
            blobSha: 'sd',
            noteId: 'dest-stale',
            kind: 'decision',
            anchorStr: 'module:core',
            anchor: { kind: 'module', moduleId: 'core' },
            extraAnchors: [],
            topic: 'Stale Dest',
            conclusion: 'Dest stale',
            basisFiles: ['src/core/calc.ts'],
            basisHashes: {},
            hasBasisBaseline: true,
            trustState: 'verified',
            verifiedBy: 'scribe',
            verifiedContentMatch: true,
            bodyBytes: 10,
            verifyState: 'needs_verification',
            verifyReason: 'basis_changed',
            verifyReasons: ['basis_changed'],
          });
        }
        return out;
      },
    });
    expect(mixedStepTrace.data['overallStatus']).toBe('stale');
    expect((mixedStepTrace.data['steps'] as Array<{ stepStatus: string }>)[0]).toMatchObject({
      stepStatus: 'stale',
    });
    expect(mixedStepTrace.summary).toContain('note:dest-stale');

    // cold 快照 + import 边 + verified destAttached -> 封顶 pending（不得因 dest verified 变成 verified）
    const coldImportTrace = renderTraceView({
      flowNote: {
        id: 'cold-import-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Cold Import Flow',
        conclusion: 'Caps at pending when snapshot is cold.',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        steps: [
          {
            via: {
              kind: 'edge',
              source: 'import',
              from: { kind: 'file', path: 'src/api/handler.ts' },
              to: { kind: 'file', path: 'src/core/calc.ts' },
            },
            label: 'cold import step',
          },
        ],
        body: '',
      },
      flowEffectiveStatus: 'verified',
      flowBadge: 'verified',
      catalog: { status: 'ready', architecture: null, modules: [], adopted: null, conflicts: [], issues: [] },
      snapshot: { status: 'cold' },
      listNotesByAnchors: anchors =>
        anchors.includes('file:src/core/calc.ts')
          ? [
              {
                docId: 12,
                path: '.workbench/notes/files/c.md',
                blobSha: 'sc',
                noteId: 'dest-verified-on-cold',
                kind: 'decision',
                anchorStr: 'file:src/core/calc.ts',
                anchor: { kind: 'file', path: 'src/core/calc.ts' },
                extraAnchors: [],
                topic: 'Verified Dest',
                conclusion: 'Verified dest',
                basisFiles: ['src/core/calc.ts'],
                basisHashes: {},
                hasBasisBaseline: true,
                trustState: 'verified',
                verifiedBy: 'scribe',
                verifiedContentMatch: true,
                bodyBytes: 10,
                verifyState: null,
                verifyReason: null,
                verifyReasons: [],
              },
            ]
          : [],
    });
    expect(coldImportTrace.data['overallStatus']).toBe('pending');
    expect((coldImportTrace.data['steps'] as Array<{ edgeStatus: string; stepStatus: string }>)[0]).toMatchObject({
      edgeStatus: 'cold',
      stepStatus: 'pending',
    });

    // 7) Tree 视图：纯 formal 边不附着 import 边笔记；同层互依兄弟节点标注 [已见 · 双向互依 ⇄]
    const mutualAndSourceTree = renderTreeView({
      rootAnchor: 'module:root',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [
          { id: 'root', name: 'Root', responsibility: 'R', paths: ['src/r'], interfaces: [], dependsOn: [] },
          { id: 'm1', name: 'M1', responsibility: 'M1', paths: ['src/m1'], interfaces: [], dependsOn: [] },
          { id: 'm2', name: 'M2', responsibility: 'M2', paths: ['src/m2'], interfaces: [], dependsOn: [] },
        ],
        adopted: {
          modules: [],
          dependencies: [
            { from: 'root', to: 'm1', reason: 'r_root_m1' },
            { from: 'root', to: 'm2', reason: 'r_root_m2' },
            { from: 'm1', to: 'm2', reason: 'r_m1_m2' },
            { from: 'm2', to: 'm1', reason: 'r_m2_m1' },
          ],
          containment: [],
          requireDag: false,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      direction: 'downstream',
      depth: 2,
      listNotesByAnchors: () => [],
      edgeNotes: [
        {
          docId: 20,
          path: '.workbench/notes/edges/imp-only.md',
          blobSha: 'bi',
          noteId: 'imp-edge-note',
          kind: 'link',
          anchorStr: formatAnchorString({
            kind: 'edge',
            source: 'import',
            from: { kind: 'file', path: 'src/r/a.ts' },
            to: { kind: 'file', path: 'src/m1/a.ts' },
          }),
          anchor: {
            kind: 'edge',
            source: 'import',
            from: { kind: 'file', path: 'src/r/a.ts' },
            to: { kind: 'file', path: 'src/m1/a.ts' },
          },
          extraAnchors: [],
          topic: 'ImportOnlyNote',
          conclusion: 'Must not attach to pure formal edge.',
          basisFiles: [],
          basisHashes: {},
          hasBasisBaseline: false,
          bodyBytes: 10,
          verifyState: null,
          verifyReason: null,
          verifyReasons: [],
        },
      ],
    });
    expect(mutualAndSourceTree.summary).not.toContain('note:imp-edge-note');
    expect(mutualAndSourceTree.summary).not.toContain('ImportOnlyNote');
    expect(mutualAndSourceTree.summary).toContain('双向互依 ⇄');

    // 8) Tree upstream 钻石共享节点仅标 [已见] 而非误标 [已见 · 双向互依 ⇄]；携带 formal 边+extraAnchors 的 link 笔记不伪装为动态桥接
    const upstreamDiamondTree = renderTreeView({
      rootAnchor: 'module:root',
      isModuleRoot: true,
      catalog: {
        status: 'ready',
        architecture: null,
        modules: [
          { id: 'root', name: 'R', responsibility: 'R', paths: ['src/r'], interfaces: [], dependsOn: [] },
          { id: 'u1', name: 'U1', responsibility: 'U1', paths: ['src/u1'], interfaces: [], dependsOn: [] },
          { id: 'u2', name: 'U2', responsibility: 'U2', paths: ['src/u2'], interfaces: [], dependsOn: [] },
          { id: 'leaf', name: 'L', responsibility: 'L', paths: ['src/l'], interfaces: [], dependsOn: [] },
        ],
        adopted: {
          modules: [],
          dependencies: [
            { from: 'u1', to: 'root', reason: 'r1' },
            { from: 'u2', to: 'root', reason: 'r2' },
            { from: 'leaf', to: 'u1', reason: 'r3' },
            { from: 'leaf', to: 'u2', reason: 'r4' },
          ],
          containment: [],
          requireDag: true,
        },
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      direction: 'upstream',
      depth: 2,
      listNotesByAnchors: anchors =>
        anchors.includes('module:root')
          ? [
              {
                docId: 30,
                path: '.workbench/notes/edges/formal-link-with-extra.md',
                blobSha: 'f30',
                noteId: 'formal-link-not-dynamic',
                kind: 'link',
                anchorStr: formatAnchorString({
                  kind: 'edge',
                  source: 'formal',
                  from: { kind: 'module', moduleId: 'u1' },
                  to: { kind: 'module', moduleId: 'root' },
                  key: 'r1',
                }),
                anchor: {
                  kind: 'edge',
                  source: 'formal',
                  from: { kind: 'module', moduleId: 'u1' },
                  to: { kind: 'module', moduleId: 'root' },
                  key: 'r1',
                },
                extraAnchors: ['module:root'],
                topic: 'Formal Static Link',
                conclusion: 'Must not show up as dynamic bridge.',
                basisFiles: [],
                basisHashes: {},
                hasBasisBaseline: false,
                bodyBytes: 10,
                verifyState: null,
                verifyReason: null,
                verifyReasons: [],
              },
            ]
          : [],
      edgeNotes: [],
    });
    expect(upstreamDiamondTree.summary).toContain('[已见]');
    expect(upstreamDiamondTree.summary).not.toContain('双向互依 ⇄');
    expect(upstreamDiamondTree.summary).not.toContain('formal-link-not-dynamic');

    // 9) Trace dynamic 步即使挂有无 basisFiles 的 verified 边笔记，只要借用 stale 的 flow.basisFiles 仍降级为 stale（endpoint 在 catalog 内存在 -> edgeStatus=ok, stepStatus=stale）
    const borrowedStaleTrace = renderTraceView({
      flowNote: {
        id: 'borrowed-stale-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Borrowed Stale Flow',
        conclusion: 'Flow basis changed.',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        steps: [
          {
            via: {
              kind: 'edge',
              source: 'dynamic',
              from: { kind: 'module', moduleId: 'api' },
              to: { kind: 'module', moduleId: 'core' },
              key: 'emit',
            },
            label: 'dynamic step borrowing flow basis',
          },
        ],
        body: '',
      },
      flowEffectiveStatus: 'stale',
      flowBadge: 'stale:basis_changed',
      catalog: {
        status: 'ready',
        architecture: { modules: ['api', 'core'], crossWorkspace: { dependsOn: [], contains: [] } },
        modules: [
          { id: 'api', name: 'API', responsibility: 'API', paths: ['src/api'], interfaces: [], dependsOn: [] },
          { id: 'core', name: 'Core', responsibility: 'Core', paths: ['src/core'], interfaces: [], dependsOn: [] },
        ],
        adopted: null,
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      listNotesByAnchors: anchors => {
        const dynVia = formatAnchorString({
          kind: 'edge',
          source: 'dynamic',
          from: { kind: 'module', moduleId: 'api' },
          to: { kind: 'module', moduleId: 'core' },
          key: 'emit',
        });
        return anchors.includes(dynVia)
          ? [
              {
                docId: 40,
                path: '.workbench/notes/edges/dyn-no-own-basis.md',
                blobSha: 'd40',
                noteId: 'verified-edge-no-basis',
                kind: 'link',
                anchorStr: dynVia,
                anchor: parseAnchorString(dynVia),
                extraAnchors: [],
                topic: 'Verified Edge No Basis',
                conclusion: 'Verified note lacking own basisFiles.',
                basisFiles: [],
                basisHashes: {},
                hasBasisBaseline: false,
                trustState: 'verified',
                verifiedBy: 'scribe',
                verifiedContentMatch: true,
                bodyBytes: 10,
                verifyState: null,
                verifyReason: null,
                verifyReasons: [],
              },
            ]
          : [];
      },
    });
    expect(borrowedStaleTrace.data['overallStatus']).toBe('stale');
    const borrowedSteps = borrowedStaleTrace.data['steps'] as Array<{ edgeStatus: string; stepStatus: string }>;
    expect(borrowedSteps[0]?.edgeStatus).toBe('ok');
    expect(borrowedSteps[0]?.stepStatus).toBe('stale');
    expect(borrowedStaleTrace.summary).toContain(
      '1. [stale:basis_changed] (dynamic) `module:api` -> `module:core` [ok] — dynamic step borrowing flow basis · `note:borrowed-stale-flow`',
    );

    // 10) 通过 svc.look(view='trace') 验证 dynamic 边指向不存在的 file: 端点 -> edgeStatus=gap, stepStatus=stale, overallStatus=stale 且零 codeAnalysis 调用
    const { ca: caTrace, svc: svcTrace } = createService();
    await svcTrace.writeArchitecture(repo, {
      modules: ['api', 'core'],
      crossWorkspace: { dependsOn: [{ from: 'api', to: 'core', reason: 'r1' }], contains: [] },
    });
    await svcTrace.writeModule(repo, {
      id: 'api',
      name: 'API',
      responsibility: 'API',
      paths: ['src/api'],
      interfaces: [],
      dependsOn: [{ to: 'core', reason: 'r1' }],
    });
    await svcTrace.writeModule(repo, {
      id: 'core',
      name: 'Core',
      responsibility: 'Core',
      paths: ['src/core'],
      interfaces: [],
      dependsOn: [],
    });
    const missingFileVia: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'dynamic',
      from: { kind: 'file', path: 'src/api/handler.ts' },
      to: { kind: 'file', path: 'src/deleted-endpoint.ts' },
      key: 'dyn-file',
    };
    await svcTrace.recordNote(repo, {
      noteId: 'edge-missing-file-end',
      anchor: missingFileVia,
      kind: 'link',
      topic: 'Edge Attached Note',
      conclusion: 'Verified edge note with valid basis.',
      basisPaths: ['src/api/handler.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      body: 'edge note',
    });
    await svcTrace.recordNote(repo, {
      noteId: 'flow-missing-file-end',
      anchor: 'module:api',
      kind: 'flow',
      topic: 'Flow With Missing Dynamic File Endpoint',
      conclusion: 'Should detect gap.',
      basisPaths: ['src/api/handler.ts'],
      trustState: 'verified',
      actorRole: 'scribe',
      steps: [{ via: missingFileVia, label: 'calls deleted file' }],
      body: 'flow body',
    });
    const caTraceSpy = vi.spyOn(caTrace, 'querySymbols');
    const caTraceGraphSpy = vi.spyOn(caTrace, 'captureFileGraph');
    const caTraceSymSpy = vi.spyOn(caTrace, 'computeSymbolSignatureMap');
    const missingFileTraceLook = await svcTrace.look(repo, 'note:flow-missing-file-end', { view: 'trace', depth: 1 });
    expect(caTraceSpy).not.toHaveBeenCalled();
    expect(caTraceGraphSpy).not.toHaveBeenCalled();
    expect(caTraceSymSpy).not.toHaveBeenCalled();
    expect(missingFileTraceLook.status).toBe('ready');
    expect(missingFileTraceLook.data['overallStatus']).toBe('stale');
    const mfSteps = missingFileTraceLook.data['steps'] as Array<{ edgeStatus: string; stepStatus: string }>;
    expect(mfSteps[0]?.edgeStatus).toBe('gap');
    expect(mfSteps[0]?.stepStatus).toBe('stale');

    // 7) dynamic 边端点引用了 catalog 中不存在的模块/接口时，必须判定为 gap -> stepStatus=stale -> overallStatus=stale
    const missingEndpointVia: EdgeAnchorV1 = {
      kind: 'edge',
      source: 'dynamic',
      from: { kind: 'module', moduleId: 'api' },
      to: { kind: 'module', moduleId: 'missing-mod' },
      key: 'emit',
    };
    const missingEndpointViaStr = formatAnchorString(missingEndpointVia);
    const missingEndpointTrace = renderTraceView({
      flowNote: {
        id: 'missing-endpoint-flow',
        bucket: 'api',
        anchor: { kind: 'module', moduleId: 'api' },
        extraAnchors: [],
        kind: 'flow',
        topic: 'Missing Endpoint Flow',
        conclusion: 'Dynamic step points to missing module.',
        basisFiles: ['src/api/handler.ts'],
        trustState: 'verified',
        verifiedBy: 'scribe',
        steps: [
          {
            via: missingEndpointVia,
            label: 'dynamic missing module endpoint',
          },
        ],
        body: '',
      },
      flowEffectiveStatus: 'verified',
      flowBadge: 'verified',
      catalog: {
        status: 'ready',
        architecture: { modules: ['api'], crossWorkspace: { dependsOn: [], contains: [] } },
        modules: [
          {
            id: 'api',
            name: 'API',
            responsibility: 'API',
            paths: ['src/api'],
            interfaces: [],
            dependsOn: [],
          },
        ],
        adopted: null,
        conflicts: [],
        issues: [],
      },
      snapshot: { status: 'cold' },
      listNotesByAnchors: anchors =>
        anchors.includes(missingEndpointViaStr)
          ? [
              {
                docId: 42,
                path: '.workbench/notes/edges/dyn-missing-mod.md',
                blobSha: 'd42',
                noteId: 'verified-edge-missing-mod',
                kind: 'link',
                anchorStr: missingEndpointViaStr,
                anchor: missingEndpointVia,
                extraAnchors: [],
                topic: 'Verified Edge Missing Mod',
                conclusion: 'Attached verified edge note.',
                basisFiles: ['src/api/handler.ts'],
                basisHashes: {},
                hasBasisBaseline: true,
                trustState: 'verified',
                verifiedBy: 'scribe',
                verifiedContentMatch: true,
                bodyBytes: 10,
                verifyState: null,
                verifyReason: null,
                verifyReasons: [],
              },
            ]
          : [],
    });
    expect(missingEndpointTrace.data['overallStatus']).toBe('stale');
    const missingEpSteps = missingEndpointTrace.data['steps'] as Array<{ edgeStatus: string; stepStatus: string }>;
    expect(missingEpSteps[0]?.edgeStatus).toBe('gap');
    expect(missingEpSteps[0]?.stepStatus).toBe('stale');
  });

  it.runIf(process.platform === 'linux')('Group 15a (Linux): 跨进程 flock 互斥、FIFO 恶意锁文件与宿主锁目录软链防穿透', async () => {
    const repo = await initGitRepo();
    tempDirs.push(repo);
    const { svc } = createService();
    const rKey = repoKeyFor(await realpath(repo));
    const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
    const hostLocksRoot = join(tmpdir(), `dsh-workbench-locks-${uidTag}`);
    const locksDir = join(hostLocksRoot, rKey);
    tempDirs.push(locksDir);
    await mkdir(locksDir, { recursive: true });
    await mkdir(join(repo, '.workbench', 'local'), { recursive: true });
    const crypto = await import('node:crypto');

    // 1) 真实跨进程 kernel flock 锁竞争：独立子进程持有 <sha>.lock 并通过 stdout LOCKED 显式握手
    const realProcLockHash = crypto.createHash('sha256').update('note:real-proc-lock-note', 'utf8').digest('hex').slice(0, 24);
    const realProcLockPath = join(locksDir, `${realProcLockHash}.lock`);
    const markerFile = join(repo, '.workbench', 'local', 'child-lock-released.txt');
    const holderScript = `
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const lockPath = process.argv[1];
      const markerPath = process.argv[2];
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
      const res = spawnSync('/usr/bin/flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      if (res.status !== 0) process.exit(res.status || 1);
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        fs.writeFileSync(markerPath, String(Date.now()), 'utf8');
        fs.closeSync(fd);
      }, 350);
    `;
    const childHolder = spawn(process.execPath, ['-e', holderScript, realProcLockPath, markerFile], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise<void>((resolveLocked, rejectLocked) => {
      let stdoutBuf = '';
      const timer = setTimeout(() => rejectLocked(new Error('Timed out waiting for child LOCKED handshake')), 3_000);
      childHolder.stdout?.on('data', chunk => {
        stdoutBuf += String(chunk);
        if (stdoutBuf.includes('LOCKED')) {
          clearTimeout(timer);
          resolveLocked();
        }
      });
      childHolder.once('exit', code => {
        clearTimeout(timer);
        rejectLocked(new Error(`Child exited (${String(code)}) before emitting LOCKED`));
      });
    });
    const procLockRec = await svc.recordNote(repo, {
      noteId: 'real-proc-lock-note',
      anchor: 'module:core',
      topic: 'Real Child Process Flock',
      conclusion: 'Waited for real OS child flock before writing.',
      body: 'ok',
    });
    const recFinishedAt = Date.now();
    await new Promise<void>(resolveChild => {
      if (childHolder.exitCode !== null) return resolveChild();
      childHolder.once('exit', () => resolveChild());
    });
    expect(procLockRec.status).toBe('recorded');
    const releasedAtMs = Number(await readFile(markerFile, 'utf8'));
    expect(Number.isFinite(releasedAtMs)).toBe(true);
    expect(recFinishedAt).toBeGreaterThanOrEqual(releasedAtMs - 10);

    // 2) FIFO 恶意锁文件与宿主锁目录软链必须被 O_NONBLOCK / O_DIRECTORY|O_NOFOLLOW 立即拒收而不挂死
    const fifoLockHash = crypto.createHash('sha256').update('note:fifo-lock-note', 'utf8').digest('hex').slice(0, 24);
    const fifoLockPath = join(locksDir, `${fifoLockHash}.lock`);
    await promisify(execFile)('mkfifo', [fifoLockPath]);
    await expect(
      svc.recordNote(repo, {
        noteId: 'fifo-lock-note',
        anchor: 'module:core',
        topic: 'FIFO Guard',
        conclusion: 'Must reject FIFO.',
        body: 'x',
      }),
    ).rejects.toThrow(/non-regular|FIFO/i);
    await rm(fifoLockPath, { force: true });

    const symTestRepo = await initGitRepo();
    tempDirs.push(symTestRepo);
    const evilTargetDir = await initGitRepo('dsh-wb-evil-');
    tempDirs.push(evilTargetDir);
    await mkdir(hostLocksRoot, { recursive: true });
    const symHostLockDir = join(hostLocksRoot, repoKeyFor(await realpath(symTestRepo)));
    tempDirs.push(symHostLockDir);
    await symlink(evilTargetDir, symHostLockDir);
    await expect(
      svc.recordNote(symTestRepo, {
        noteId: 'sym-lock-note',
        anchor: 'module:core',
        topic: 'Symlink Guard',
        conclusion: 'Must reject symlinked host lock dir.',
        body: 'x',
      }),
    ).rejects.toThrow();
  });
});
