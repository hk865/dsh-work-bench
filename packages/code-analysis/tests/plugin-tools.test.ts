import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as codeAnalysisPlugin from '../src/index.js';
import { CodeAnalysisService, type DshToolDefinition } from '../src/index.js';

const execFileAsync = promisify(execFile);

describe('dsh-workbench-code-analysis Cordis plugin', () => {
  let repo: string;
  let ctx: Context;
  let fork: Awaited<ReturnType<Context['plugin']>> | undefined;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-wb-plugin-'));
    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }),
      'utf8',
    );
    await writeFile(join(repo, 'src/index.ts'), 'export function greet(name: string): string { return `hi ${name}`; }\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    ctx = new Context();
    fork = await ctx.plugin(codeAnalysisPlugin, {});
  });

  afterEach(async () => {
    await fork?.dispose();
    await rm(repo, { recursive: true, force: true });
  });

  it('provides ctx.codeAnalysis and attaches flat tools on agent/created', async () => {
    expect(ctx.codeAnalysis).toBeInstanceOf(CodeAnalysisService);

    const registered: DshToolDefinition[] = [];
    const mockAgent = {
      id: 'session-1',
      session: { header: { cwd: repo } },
      ctx: {
        tools: {
          register: (tool: DshToolDefinition) => {
            registered.push(tool);
            return () => undefined;
          },
        },
      },
    };

    (ctx as unknown as { emit(event: string, payload: unknown): void }).emit('agent/created', {
      agent: mockAgent,
    });

    expect(registered.map(t => t.name)).toEqual(['code_symbols', 'workspace_diff']);

    for (const tool of registered) {
      const props = (tool.parameters['properties'] ?? {}) as Record<string, unknown>;
      expect(props['workspaceRoot']).toBeUndefined();
      expect(props['repo']).toBeUndefined();
      expect(props['ticketId']).toBeUndefined();
    }

    const ac = new AbortController();
    const symTool = registered.find(t => t.name === 'code_symbols')!;
    const symResult = await symTool.execute({ path: 'src/index.ts' }, { signal: ac.signal, agent: mockAgent });
    expect(symResult['status']).toBe('ready');
    expect((symResult['items'] as Array<{ name?: string }>).some(i => i.name === 'greet')).toBe(true);
    const renderedSym = symTool.output.render({}, symResult)[0];
    expect(renderedSym?.type).toBe('text');
    expect(renderedSym?.text).toContain('code_symbols: status=ready');
    expect(renderedSym?.text).toContain('src/index.ts:L1');
    expect(renderedSym?.text).toContain('greet');
    expect(renderedSym!.text.length).toBeLessThan(JSON.stringify(symResult).length);

    await writeFile(join(repo, 'src/index.ts'), 'export function greet(name: string): string { return `hello ${name}`; }\n', 'utf8');
    const diffTool = registered.find(t => t.name === 'workspace_diff')!;
    const diffResult = await diffTool.execute({}, { signal: ac.signal, agent: mockAgent });
    expect(diffResult['status']).toBe('ready');
    expect((diffResult['changes'] as Array<{ path: string }>).some(c => c.path === 'src/index.ts')).toBe(true);
    expect(diffTool.output.render({}, diffResult)[0]?.text).toContain('src/index.ts');
  }, 20_000);

  it('uses strict Reviewer analysis and includes changed contract docs unless the service caller excludes them', async () => {
    const contractPath = '.workbench/contracts/greeting.md';
    await mkdir(join(repo, '.workbench/contracts'), { recursive: true });
    await writeFile(join(repo, contractPath), 'Call greet(name).\n', 'utf8');
    await execFileAsync('git', ['add', '-f', '--', contractPath], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'document greeting contract'], { cwd: repo });

    await writeFile(join(repo, 'src/index.ts'), 'export function welcome(name: string) { return name; }\n', 'utf8');
    await writeFile(join(repo, contractPath), 'Call welcome(name).\n', 'utf8');
    const diffSpy = vi.spyOn(ctx.codeAnalysis, 'analyzeWorkspaceDiff');
    const symbolsSpy = vi.spyOn(ctx.codeAnalysis, 'querySymbols');

    const workerTools: DshToolDefinition[] = [];
    const reviewerTools: DshToolDefinition[] = [];
    const emitCreated = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);

    emitCreated('agent/created', {
      agent: {
        id: 'worker-1',
        preset: 'worker',
        session: { header: { cwd: repo } },
        ctx: { tools: { register: (tool: DshToolDefinition) => { workerTools.push(tool); return () => undefined; } } },
      },
    });
    emitCreated('agent/created', {
      agent: {
        id: 'reviewer-1',
        preset: 'dsh-workbench-reviewer',
        session: { header: { cwd: repo } },
        ctx: { tools: { register: (tool: DshToolDefinition) => { reviewerTools.push(tool); return () => undefined; } } },
      },
    });

    const ac = new AbortController();
    const revDiff = reviewerTools.find(t => t.name === 'workspace_diff')!;
    const revDiffRes = await revDiff.execute({}, { signal: ac.signal });
    expect(revDiffRes['status']).toBe('ready');
    const revChanges = revDiffRes['changes'] as Array<{ path: string }>;
    expect(revChanges.some(c => c.path === 'src/index.ts')).toBe(true);
    expect(revChanges.map(c => c.path)).toContain(contractPath);
    expect(diffSpy.mock.calls[0]).toContainEqual(expect.objectContaining({ freshnessMode: 'strict' }));

    const revSym = reviewerTools.find(t => t.name === 'code_symbols')!;
    symbolsSpy.mockClear();
    const symbols = await revSym.execute({ path: 'src/index.ts' }, { signal: ac.signal });
    expect(symbols['status']).toBe('ready');
    expect(symbols['items']).toContainEqual(expect.objectContaining({ name: 'welcome' }));
    expect(symbolsSpy.mock.calls[0]).toContainEqual(expect.objectContaining({ freshnessMode: 'strict' }));

    const filtered = await ctx.codeAnalysis.analyzeWorkspaceDiff(repo, { freshnessMode: 'strict', excludeKnowledgeDir: true });
    expect(filtered.status).toBe('ready');
    expect(filtered.changes.map(c => c.path)).toEqual(['src/index.ts']);

    const workerDiff = workerTools.find(t => t.name === 'workspace_diff')!;
    const workerScopedDiff = await workerDiff.execute({ prefix: 'src' }, { signal: ac.signal });
    expect(workerScopedDiff['status']).toBe('ready');
    const scopedChanges = workerScopedDiff['changes'] as Array<{ path: string }>;
    expect(scopedChanges.some(c => c.path === 'src/index.ts')).toBe(true);
    expect(scopedChanges.some(c => c.path.startsWith('.workbench'))).toBe(false);

    const workerDiffRes = await workerDiff.execute({}, { signal: ac.signal });
    expect(workerDiffRes['status']).toBe('ready');
    expect(workerDiffRes['changes']).toContainEqual(expect.objectContaining({ path: contractPath }));
  }, 20_000);

  it('includes changed docs alongside source when a committed symlink and untracked Python bytecode are present', async () => {
    const { symlink } = await import('node:fs/promises');
    const docPath = '.workbench/docs/greeting.md';
    await mkdir(join(repo, '.workbench/docs'), { recursive: true });
    await writeFile(join(repo, docPath), 'The greeting starts with hi.\n', 'utf8');
    await symlink('src/index.ts', join(repo, 'link-to-index.ts'));
    await execFileAsync('git', ['add', '-f', '--', 'link-to-index.ts', docPath], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'add symlink and greeting docs'], { cwd: repo });

    await writeFile(join(repo, docPath), 'The greeting starts with yo.\n', 'utf8');
    await mkdir(join(repo, 'src/__pycache__'), { recursive: true });
    await writeFile(join(repo, 'src/__pycache__/mod.cpython-312.pyc'), Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02]));
    await writeFile(join(repo, 'src/index.ts'), 'export function greet(name: string): string { return `yo ${name}`; }\n', 'utf8');

    const workerTools: DshToolDefinition[] = [];
    const reviewerTools: DshToolDefinition[] = [];
    const emitCreated = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
    emitCreated('agent/created', {
      agent: {
        id: 'session-plain',
        session: { header: { cwd: repo } },
        ctx: { tools: { register: (t: DshToolDefinition) => { workerTools.push(t); return () => undefined; } } },
      },
    });
    emitCreated('agent/created', {
      agent: {
        id: 'reviewer-1',
        preset: 'dsh-workbench-reviewer',
        session: { header: { cwd: repo } },
        ctx: { tools: { register: (t: DshToolDefinition) => { reviewerTools.push(t); return () => undefined; } } },
      },
    });

    const ac = new AbortController();
    const wDiff = workerTools.find(t => t.name === 'workspace_diff')!;
    const resAll = await wDiff.execute({}, { signal: ac.signal });
    expect(resAll['status']).toBe('ready');
    const workerPaths = (resAll['changes'] as Array<{ path: string }>).map(c => c.path);
    expect(workerPaths).toContain('src/index.ts');
    expect(workerPaths).toContain(docPath);
    expect(JSON.stringify(resAll)).not.toContain('.pyc');

    const rDiff = reviewerTools.find(t => t.name === 'workspace_diff')!;
    const resRev = await rDiff.execute({}, { signal: ac.signal });
    expect(resRev['status']).toBe('ready');
    const reviewerPaths = (resRev['changes'] as Array<{ path: string }>).map(c => c.path);
    expect(reviewerPaths.sort()).toEqual([docPath, 'src/index.ts']);
    expect(JSON.stringify(resRev)).not.toContain('.pyc');
  }, 20_000);
});
