import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as codeAnalysisPlugin from '@dsh-workbench/code-analysis';
import { resolvePythonPath } from '@dsh-workbench/code-analysis';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as workbenchGraphPlugin from '../src/index.js';
import { WorkbenchGraphService, type DshToolDefinition } from '../src/index.js';

const execFileAsync = promisify(execFile);

describe('dsh-workbench-graph Cordis plugin & flat DSH tools', () => {
  let repo: string;
  let ctx: Context;
  let forkCode: Awaited<ReturnType<Context['plugin']>> | undefined;
  let forkGraph: Awaited<ReturnType<Context['plugin']>> | undefined;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-m2-plugin-'));
    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });

    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }),
      'utf8',
    );
    await writeFile(join(repo, 'src/index.ts'), 'export function bootWorkbench(): number { return 42; }\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    ctx = new Context();
    forkCode = await ctx.plugin(codeAnalysisPlugin, {});
    forkGraph = await ctx.plugin(workbenchGraphPlugin, { dbPath: ':memory:', knowledgeMode: 'repo' });
  });

  afterEach(async () => {
    await forkGraph?.dispose();
    await forkCode?.dispose();
    await rm(repo, { recursive: true, force: true });
  });

  it('registers graph_look, graph_find, note_record and injects stale context only on non-master agents', async () => {
    expect(ctx.workbenchGraph).toBeInstanceOf(WorkbenchGraphService);

    await ctx.workbenchGraph.writeArchitecture(repo, {
      modules: ['app'],
      crossWorkspace: { dependsOn: [], contains: [] },
    });
    await ctx.workbenchGraph.writeModule(repo, {
      id: 'app',
      name: 'App',
      responsibility: 'Entry module',
      paths: ['src'],
      interfaces: [],
      dependsOn: [],
    });

    const workerTools: DshToolDefinition[] = [];
    const workerContexts: Array<{ name: string; interpolate?: boolean; text: string | (() => string) }> = [];
    const masterContexts: Array<{ name: string; interpolate?: boolean; text: string | (() => string) }> = [];

    const mockWorker = {
      id: 'worker-t1',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            workerTools.push(tool);
            return () => undefined;
          },
        },
        systemPrompt: {
          context: (spec: { name: string; order?: number; interpolate?: boolean; text: string | (() => string) }) => {
            workerContexts.push(spec);
            return () => undefined;
          },
        },
      },
    };

    const mockMaster = {
      id: 'master',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: () => () => undefined,
        },
        systemPrompt: {
          context: (spec: { name: string; order?: number; interpolate?: boolean; text: string | (() => string) }) => {
            masterContexts.push(spec);
            return () => undefined;
          },
        },
      },
    };

    (ctx as unknown as { emit(event: string, payload: unknown): void }).emit('agent/created', { agent: mockWorker });
    (ctx as unknown as { emit(event: string, payload: unknown): void }).emit('agent/created', { agent: mockMaster });

    expect(workerContexts.length).toBe(1);
    expect(masterContexts.length).toBe(0);

    expect(workerTools.map(t => t.name)).toEqual(
      expect.arrayContaining(['code_symbols', 'workspace_diff', 'graph_look', 'graph_find', 'note_record']),
    );
    expect(workerTools).toHaveLength(5);

    for (const tool of workerTools) {
      const props = (tool.parameters['properties'] ?? {}) as Record<string, unknown>;
      expect(props['workspaceRoot']).toBeUndefined();
      expect(props['repo']).toBeUndefined();
      expect(props['ticketId']).toBeUndefined();
    }

    const ac = new AbortController();
    const execCtx = { signal: ac.signal, agent: mockWorker };

    const noteTool = workerTools.find(t => t.name === 'note_record')!;
    const rec = await noteTool.execute(
      {
        anchor: 'module:app',
        kind: 'convention',
        topic: 'Boot rule',
        conclusion: 'Use bootWorkbench as sole entry point.',
        body: 'Details for bootWorkbench.',
        basis_paths: ['src/index.ts'],
      },
      execCtx,
    );
    expect(rec['status']).toBe('recorded');

    const findTool = workerTools.find(t => t.name === 'graph_find')!;
    const found = await findTool.execute({ query: 'bootWorkbench', kind: 'note' }, execCtx);
    expect((found['hits'] as Array<{ id: string }>).length).toBe(1);

    const lookTool = workerTools.find(t => t.name === 'graph_look')!;
    const looked = await lookTool.execute({ target: 'module:app', depth: 2 }, execCtx);
    expect(looked['status']).toBe('ready');
    expect(String(looked['summary'])).toContain('Module `app`');

    // Verify dynamic systemPrompt.context is strictly synchronous (no Promise) with interpolate: false
    expect(workerContexts[0]!.interpolate).toBe(false);
    const provider = workerContexts[0]!.text;
    expect(typeof provider).toBe('function');
    if (typeof provider === 'function') {
      const firstVal = provider();
      expect(typeof firstVal).toBe('string');
      expect(firstVal).toBe('');
      await writeFile(join(repo, '.workbench/architecture.json'), '{"crossWorkspace":{"contains":[],"dependsOn":[]},"modules":[]}\n', 'utf8');
      await ctx.workbenchGraph.reconcile(repo, { trigger: 'manual' });
      const secondVal = provider();
      expect(typeof secondVal).toBe('string');
      expect(secondVal).toContain('.workbench/architecture.json');
    }
  }, 20_000);

  it('wires workbenchCodeIndexStore regardless of plugin load order and handles hot unload safely', async () => {
    const revCtx = new Context();
    // Reverse order: load workbench-graph FIRST, then code-analysis
    const fGraph = await revCtx.plugin(workbenchGraphPlugin, { dbPath: ':memory:' });
    const fCode = await revCtx.plugin(codeAnalysisPlugin, { pythonPath: resolvePythonPath() });
    let graphDisposed = false;
    try {
      const sym1 = await revCtx.codeAnalysis.querySymbols(repo, { path: 'src/index.ts' });
      expect(sym1.status).toBe('ready');
      expect(sym1.items.some(i => i.name === 'bootWorkbench')).toBe(true);

      const store = revCtx.workbenchGraph.getSqlStore();
      const rowCount = (store.db.prepare('SELECT COUNT(*) AS cnt FROM workbench_code_files').get() as { cnt: number }).cnt;
      expect(rowCount).toBe(1);

      // Hot-unload workbench-graph while code-analysis remains alive
      await fGraph.dispose();
      graphDisposed = true;
      const symAfterUnload = await revCtx.codeAnalysis.querySymbols(repo, { path: 'src/index.ts' });
      expect(symAfterUnload.status).toBe('ready');
      expect(symAfterUnload.items.some(i => i.name === 'bootWorkbench')).toBe(true);
    } finally {
      await fCode.dispose();
      if (!graphDisposed) {
        await fGraph.dispose();
      }
    }
  }, 20_000);

  it('registers read-only graph tools once for preset and legacy Reviewers without injecting stale knowledge', async () => {
    const reviewerTools: DshToolDefinition[] = [];
    const reviewerContexts: Array<{ name: string }> = [];
    const reviewerAgent = {
      id: 'review-slot-1',
      preset: 'dsh-workbench-reviewer',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            reviewerTools.push(tool);
            return () => undefined;
          },
        },
        systemPrompt: {
          context: (spec: { name: string }) => {
            reviewerContexts.push(spec);
            return () => undefined;
          },
        },
      },
    };

    const legacyReviewerTools: DshToolDefinition[] = [];
    const legacyReviewerContexts: Array<{ name: string }> = [];
    const legacyReviewerAgent = {
      id: 'reviewer-legacy',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            legacyReviewerTools.push(tool);
            return () => undefined;
          },
        },
        systemPrompt: {
          context: (spec: { name: string }) => {
            legacyReviewerContexts.push(spec);
            return () => undefined;
          },
        },
      },
    };

    const workerTools: DshToolDefinition[] = [];
    const mockWorker = {
      id: 'worker-dedupe',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            workerTools.push(tool);
            return () => undefined;
          },
        },
      },
    };

    const emit = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);
    emit('agent/created', { agent: reviewerAgent });
    emit('agent/created', { agent: legacyReviewerAgent });
    // 同一个 Worker 触发两次 agent/created 不应重复挂载 M2 工具。
    emit('agent/created', { agent: mockWorker });
    emit('agent/created', { agent: mockWorker });

    for (const tools of [reviewerTools, legacyReviewerTools]) {
      expect(tools.map(t => t.name).sort()).toEqual(['code_symbols', 'graph_find', 'graph_look', 'workspace_diff']);
    }

    emit('agent/created', { agent: reviewerAgent });
    emit('agent/created', { agent: legacyReviewerAgent });
    const graphTools = (tools: DshToolDefinition[]) => tools.map(t => t.name).filter(name => name !== 'code_symbols' && name !== 'workspace_diff');
    expect(graphTools(reviewerTools)).toEqual(['graph_look', 'graph_find']);
    expect(graphTools(legacyReviewerTools)).toEqual(['graph_look', 'graph_find']);
    expect(reviewerContexts).toEqual([]);
    expect(legacyReviewerContexts).toEqual([]);
    expect(graphTools(workerTools)).toEqual(['graph_look', 'graph_find', 'note_record']);
  });

  it('tools/result 与 worker idle 事件按策略合并触发对账，忽略 master 与 reviewer', async () => {
    const markSpy = vi.spyOn(ctx.workbenchGraph, 'markDirty');
    const schedSpy = vi.spyOn(ctx.workbenchGraph, 'scheduleReconcile');
    const emit = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);

    // 非 .workbench 路径写文件不应标脏或启动对账。
    emit(
      'tools/result',
      { name: 'write_file', arguments: { path: 'src/index.ts' }, agent: { id: 'worker-1', session: { header: { cwd: repo } } } },
      { isError: false },
    );
    expect(markSpy).not.toHaveBeenCalled();

    // 写入正式知识文件触发标脏 + 合并对账。
    emit(
      'tools/result',
      {
        name: 'write_file',
        arguments: { path: '.workbench/notes/architecture/note-1.md' },
        agent: { id: 'worker-1', session: { header: { cwd: repo } } },
      },
      { isError: false },
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(markSpy).toHaveBeenCalledWith(repo);
    expect(schedSpy).toHaveBeenCalledWith(repo, { trigger: 'run_end' });

    schedSpy.mockClear();

    // master 与 reviewer 进入 idle 时跳过探测，只有普通 worker 会 probeFirst。
    emit('agent/status', { agent: { id: 'master', session: { header: { cwd: repo } } }, status: 'idle' });
    emit('agent/status', { agent: { preset: 'dsh-workbench-reviewer', session: { header: { cwd: repo } } }, status: 'idle' });
    expect(schedSpy).not.toHaveBeenCalled();

    emit('agent/status', { agent: { id: 'worker-1', session: { header: { cwd: repo } } }, status: 'idle' });
    expect(schedSpy).toHaveBeenCalledWith(repo, { trigger: 'run_end', probeFirst: true });
  });
});
