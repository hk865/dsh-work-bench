import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  it('独立盲审 Reviewer 的 workspace_diff 与 code_symbols 严格过滤并拒绝 .workbench/ 哨兵内容', async () => {
    const sentinelMarker = 'SENTINEL_SECRET_MARKER_9F3A7C';
    await mkdir(join(repo, '.workbench/notes/sentinel'), { recursive: true });
    await writeFile(
      join(repo, '.workbench/notes/sentinel/secret.md'),
      `# note\n${sentinelMarker}_BASELINE\n`,
      'utf8',
    );
    await writeFile(
      join(repo, '.workbench/notes/sentinel/hidden.ts'),
      `export const ${sentinelMarker}_SYM = "${sentinelMarker}_LITERAL";\n`,
      'utf8',
    );
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'add sentinel knowledge files'], { cwd: repo });

    // 修改源码与 .workbench 哨兵笔记，构造未提交差异。
    await writeFile(join(repo, 'src/index.ts'), 'export function greet(name: string): string { return `hi! ${name}`; }\n', 'utf8');
    await writeFile(
      join(repo, '.workbench/notes/sentinel/secret.md'),
      `# note\n${sentinelMarker}_MODIFIED\n`,
      'utf8',
    );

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
    expect(revChanges.some(c => c.path.startsWith('.workbench'))).toBe(false);
    expect(JSON.stringify(revDiffRes)).not.toContain('.workbench');
    expect(JSON.stringify(revDiffRes)).not.toContain(sentinelMarker);

    const revSym = reviewerTools.find(t => t.name === 'code_symbols')!;
    const revSymExplicit = await revSym.execute({ path: '.workbench/notes/sentinel/hidden.ts' }, { signal: ac.signal });
    expect(revSymExplicit['status']).toBe('rejected');

    const revSymPrefix = await revSym.execute({ prefix: '.workbench' }, { signal: ac.signal });
    expect(revSymPrefix['status']).toBe('rejected');

    // Reviewer 对 workspace_diff 传入 .workbench* prefix 同样必须被拒绝；Worker 则可使用合法 prefix 缩窄 diff 范围。
    const revDiffKnowledgePrefix = await revDiff.execute({ prefix: '.workbench/notes' }, { signal: ac.signal });
    expect(revDiffKnowledgePrefix['status']).toBe('rejected');

    const workerDiff = workerTools.find(t => t.name === 'workspace_diff')!;
    const workerScopedDiff = await workerDiff.execute({ prefix: 'src' }, { signal: ac.signal });
    expect(workerScopedDiff['status']).toBe('ready');
    const scopedChanges = workerScopedDiff['changes'] as Array<{ path: string }>;
    expect(scopedChanges.some(c => c.path === 'src/index.ts')).toBe(true);
    expect(scopedChanges.some(c => c.path.startsWith('.workbench'))).toBe(false);

    // 普通 Worker 不受 Reviewer 限制，workspace_diff 默认正常运行并返回更改清单。
    const workerDiffRes = await workerDiff.execute({}, { signal: ac.signal });
    expect(workerDiffRes['status']).toBe('ready');
    expect((workerDiffRes['changes'] as Array<{ path: string }>).some(c => c.path === '.workbench/notes/sentinel/secret.md')).toBe(true);
  }, 20_000);

  it('workspace_diff gracefully handles committed symlinks and untracked __pycache__/*.pyc binaries while keeping blind Reviewer isolated', async () => {
    const { symlink } = await import('node:fs/promises');
    const sentinelPath = '.workbench/notes/sentinel/secret.md';
    const sentinelMarker = 'BLIND_REVIEW_FALLBACK_SENTINEL';
    await mkdir(join(repo, '.workbench/notes/sentinel'), { recursive: true });
    await writeFile(join(repo, sentinelPath), 'Initial note\n', 'utf8');
    await symlink('src/index.ts', join(repo, 'link-to-index.ts'));
    await execFileAsync('git', ['add', '-f', '--', 'link-to-index.ts', sentinelPath], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'add symlink and reviewer isolation fixture'], { cwd: repo });

    await writeFile(join(repo, sentinelPath), `${sentinelMarker}\n`, 'utf8');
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
    expect(workerPaths).toContain(sentinelPath);
    expect(JSON.stringify(resAll)).not.toContain('.pyc');

    const rDiff = reviewerTools.find(t => t.name === 'workspace_diff')!;
    const resRev = await rDiff.execute({}, { signal: ac.signal });
    expect(resRev['status']).toBe('ready');
    expect((resRev['changes'] as Array<{ path: string }>).some(c => c.path === 'src/index.ts')).toBe(true);
    const reviewerOutput = JSON.stringify(resRev);
    expect(reviewerOutput).not.toContain('.workbench');
    expect(reviewerOutput).not.toContain(sentinelMarker);
  }, 20_000);
});
