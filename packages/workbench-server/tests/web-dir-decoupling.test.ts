import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_API_PREFIX, PLATFORM_TOKEN_HEADER, PLATFORM_TOKEN_PLACEHOLDER } from '@dsh-workbench/workbench-contracts/host-http';
import { startStandaloneWorkbenchServer, type StandaloneWorkbenchServer } from '../src/routes.js';

describe('@dsh-workbench/workbench-server webDir decoupling', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it('serves injected webDir HTML + manifest assets independently of workbench-ui', async () => {
    const webDir = await mkdtemp(path.join(tmpdir(), 'wb-server-webdir-'));
    const repoDir = await mkdtemp(path.join(tmpdir(), 'wb-server-repo-'));
    cleanups.push(
      () => rm(webDir, { recursive: true, force: true }),
      () => rm(repoDir, { recursive: true, force: true }),
    );

    await mkdir(path.join(webDir, '.vite'), { recursive: true });
    await mkdir(path.join(webDir, 'assets'), { recursive: true });
    await writeFile(
      path.join(webDir, 'index.html'),
      `<!doctype html><meta name="platform-token" content="${PLATFORM_TOKEN_PLACEHOLDER}"><script src="/workbench/assets/app.js"></script>`,
      'utf8',
    );
    await writeFile(path.join(webDir, 'assets', 'app.js'), 'console.log("ok");\n', 'utf8');
    await writeFile(
      path.join(webDir, '.vite', 'manifest.json'),
      JSON.stringify({ 'main.tsx': { file: 'assets/app.js' } }),
      'utf8',
    );

    const srv: StandaloneWorkbenchServer = await startStandaloneWorkbenchServer({
      webDir,
      workspaces: [{ projectId: 'p1', workspaceId: 'main', root: repoDir }],
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const htmlRes = await fetch(`${origin}/workbench/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).not.toContain(PLATFORM_TOKEN_PLACEHOLDER);
    expect(html).toContain(srv.token);

    const jsRes = await fetch(`${origin}/workbench/assets/app.js`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain('console.log("ok")');
  });

  it('keeps API routes operational and returns 503 for HTML when no webDir assets exist', async () => {
    const emptyWebDir = await mkdtemp(path.join(tmpdir(), 'wb-server-empty-web-'));
    const repoDir = await mkdtemp(path.join(tmpdir(), 'wb-server-repo-only-'));
    cleanups.push(
      () => rm(emptyWebDir, { recursive: true, force: true }),
      () => rm(repoDir, { recursive: true, force: true }),
    );

    const srv = await startStandaloneWorkbenchServer({
      webDir: emptyWebDir,
      workspaces: [{ projectId: 'p1', workspaceId: 'main', root: repoDir }],
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const htmlRes = await fetch(`${origin}/workbench/`);
    expect(htmlRes.status).toBe(503);

    const bootRes = await fetch(`${origin}${CORE_API_PREFIX}bootstrap`, {
      headers: { [PLATFORM_TOKEN_HEADER]: srv.token },
    });
    expect(bootRes.status).toBe(200);
  });
});
