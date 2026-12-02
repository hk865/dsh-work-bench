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
    expect(symTool.output.render({}, symResult)[0]?.type).toBe('text');

    await writeFile(join(repo, 'src/index.ts'), 'export function greet(name: string): string { return `hello ${name}`; }\n', 'utf8');
    const diffTool = registered.find(t => t.name === 'workspace_diff')!;
    const diffResult = await diffTool.execute({}, { signal: ac.signal, agent: mockAgent });
    expect(diffResult['status']).toBe('ready');
    expect((diffResult['changes'] as Array<{ path: string }>).some(c => c.path === 'src/index.ts')).toBe(true);
    expect(diffTool.output.render({}, diffResult)[0]?.text).toContain('src/index.ts');
  }, 20_000);
});
