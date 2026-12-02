import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import * as codeAnalysisPlugin from '@dsh-workbench/code-analysis';
import * as qualityGatePlugin from '@dsh-workbench/quality-gate';
import * as rolesEpicPlugin from '@dsh-workbench/roles-epic';
import * as workbenchGraphPlugin from '@dsh-workbench/workbench-graph';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as workbenchUiPlugin from '../src/index.js';
import {
  WorkbenchEventBus,
  createWorkbenchHttpHandler,
} from '../src/index.js';
import {
  MAX_SQUARES_PER_COMB,
  buildBezierRelationPath,
  chunkSquaresToCombs,
  stateToSquareClass,
} from '../web/model.js';

const execFileAsync = promisify(execFile);

describe('M4 UI view model & /workbench HTTP + SSE', () => {
  it('chunks tree squares into <= 12-cell combs, maps state colors, and builds cubic bezier paths', () => {
    const items = Array.from({ length: 27 }, (_, i) => i + 1);
    const combs = chunkSquaresToCombs(items);
    expect(combs).toHaveLength(3);
    expect(combs[0]).toHaveLength(MAX_SQUARES_PER_COMB);
    expect(combs[1]).toHaveLength(MAX_SQUARES_PER_COMB);
    expect(combs[2]).toHaveLength(3);

    expect(stateToSquareClass('done')).toBe('sq s-done');
    expect(stateToSquareClass('stale')).toBe('sq s-stale');
    expect(stateToSquareClass('failed')).toBe('sq s-failed');
    expect(stateToSquareClass('active')).toBe('sq s-active');

    const d = buildBezierRelationPath({ x: 10, y: 20 }, { x: 90, y: 120 });
    expect(d).toMatch(/^M 10\.0 20\.0 C /);
  });

  describe('Live HTTP + SSE + Cordis integration', () => {
    let repo: string;
    let ctx: Context;
    let bus: WorkbenchEventBus;

    beforeEach(async () => {
      repo = await mkdtemp(join(tmpdir(), 'dsh-wb-m4-'));
      await execFileAsync('git', ['init'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      await mkdir(join(repo, 'src'), { recursive: true });
      await writeFile(
        join(repo, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.ts'] }),
        'utf8',
      );
      await writeFile(join(repo, 'src/app.ts'), 'export function main(): number { return 1; }\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

      ctx = new Context();
      await ctx.plugin(codeAnalysisPlugin, {});
      await ctx.plugin(workbenchGraphPlugin, { dbPath: ':memory:' });
      await ctx.plugin(rolesEpicPlugin, {});
      await ctx.plugin(qualityGatePlugin, {});
      bus = new WorkbenchEventBus(0);
    });

    afterEach(async () => {
      bus.close();
      await ctx.fiber.dispose();
      await rm(repo, { recursive: true, force: true });
    });

    it('enforces loopback/sameOrigin/CSRF security and serves overview, notes, epics, SPA, and live SSE', async () => {
      const handler = createWorkbenchHttpHandler({
        routePrefix: '/workbench',
        resolveWorkspaceRoot: () => repo,
        getCodeAnalysis: () => ctx.codeAnalysis,
        getWorkbenchGraph: () => ctx.workbenchGraph,
        getRolesEpic: () => ctx.rolesEpic,
        getQualityGate: () => ctx.qualityGate,
        eventBus: bus,
      });

      const server = createServer((req, res) => {
        void handler(req, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/workbench`;

      try {
        // Security checks
        const badOrigin = await fetch(`${base}/api/health`, {
          headers: { Origin: 'https://evil.example' },
        });
        expect(badOrigin.status).toBe(403);

        const missingCsrf = await fetch(`${base}/api/reconcile`, { method: 'POST', body: '{}' });
        expect(missingCsrf.status).toBe(403);

        // Open incremental SSE stream
        const sseController = new AbortController();
        const sseRes = await fetch(`${base}/api/events`, { signal: sseController.signal });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();

        const readUntil = async (needle: string): Promise<string> => {
          let buf = '';
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (buf.includes(needle)) return buf;
          }
          return buf;
        };

        const helloChunk = await readUntil('event: connected');
        expect(helloChunk).toContain('event: connected');

        // Health & bootstrap
        const health = (await (await fetch(`${base}/api/health`)).json()) as {
          ok: boolean;
          services: Record<string, boolean>;
        };
        expect(health.ok).toBe(true);
        expect(health.services.workbenchGraph).toBe(true);
        expect(health.services.rolesEpic).toBe(true);
        expect(health.services.qualityGate).toBe(true);

        const bootRes = await fetch(`${base}/api/architecture/bootstrap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-workbench-request': '1' },
          body: '{}',
        });
        expect(bootRes.status).toBe(200);

        // Record note + trigger incremental SSE + search via FTS5
        const noteRes = await fetch(`${base}/api/notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-workbench-request': '1' },
          body: JSON.stringify({
            anchor: 'file:src/app.ts',
            kind: 'understanding',
            topic: 'M4 控制台联调',
            conclusion: 'SSE event stream works cleanly.',
            body: 'Body details for FTS5.',
            basisPaths: ['src/app.ts'],
          }),
        });
        expect(noteRes.status).toBe(200);

        const sseNote = await readUntil('event: note.recorded');
        expect(sseNote).toContain('event: note.recorded');
        sseController.abort();

        const findJson = (await (await fetch(`${base}/api/graph/find?q=${encodeURIComponent('控制台')}`)).json()) as {
          hits: Array<{ title: string }>;
        };
        expect(findJson.hits.some(h => h.title.includes('M4 控制台'))).toBe(true);

        // Epic create & confirm
        const epicCreate = (await (
          await fetch(`${base}/api/epics`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-workbench-request': '1' },
            body: JSON.stringify({
              repoKey: 'repo-1',
              title: 'Build UI',
              nodes: [{ id: 'n1', title: 'Render tree' }],
            }),
          })
        ).json()) as { epic: { id: string; mode: string; status: string } };
        expect(epicCreate.epic.mode).toBe('plan_only');
        expect(epicCreate.epic.status).toBe('awaiting_confirm');

        const epicConfirm = (await (
          await fetch(`${base}/api/epics/${epicCreate.epic.id}/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-workbench-request': '1' },
            body: '{}',
          })
        ).json()) as { epic: { mode: string; status: string } };
        expect(epicConfirm.epic.mode).toBe('execute');
        expect(epicConfirm.epic.status).toBe('active');

        const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
          presets: Array<{ id: string }>;
          epics: Array<{ id: string }>;
        };
        expect(overview.presets).toHaveLength(4);
        expect(overview.epics).toHaveLength(1);

        const htmlRes = await fetch(base);
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get('content-type')).toContain('text/html');
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('mounts on Cordis Context and registers /workbench prefix on webServer service', async () => {
      const registered: Array<{ kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }> = [];
      let disposed = false;
      (ctx as unknown as { reflect: { provide(k: string, v: unknown): void } }).reflect.provide('webServer', {
        register: (route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
          registered.push(route);
          return () => {
            disposed = true;
          };
        },
      });

      const fork = await ctx.plugin(workbenchUiPlugin, { routePrefix: '/workbench', workspaceRoot: repo });
      expect(ctx.workbenchUi.webServerMounted).toBe(true);
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({ kind: 'prefix', path: '/workbench' });

      await fork.dispose();
      expect(disposed).toBe(true);
    });
  });
});
