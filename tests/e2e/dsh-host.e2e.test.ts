/**
 * Track 3 端到端集成测试：真实 DSH Host CLI (`dsh`) + `cordis.patch.yml` Bundle 加载、
 * `/workbench` HTTP/SSE 与安全边界、`tools/pre-execute` waterfall、`tools.guard`、`skills`
 * 注册隔离以及 SQLite 6 表红线全链路校验。
 */
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../..');
const PATCH_PATH = join(REPO_ROOT, 'cordis.patch.yml');

const EXPECTED_PLUGIN_IDS = [
  'dsh-workbench-code-analysis',
  'dsh-workbench-graph',
  'dsh-workbench-roles-epic',
  'dsh-workbench-quality-gate',
  'dsh-workbench-ui',
] as const;

const EXPECTED_SQLITE_TABLES = [
  'workbench_arch_snapshots',
  'workbench_code_files',
  'workbench_epics',
  'workbench_gate_runs',
  'workbench_knowledge_files',
  'workbench_notes_fts',
] as const;

interface PatchEntry {
  id: string;
  name: string;
  disabled: boolean;
}

/** 从 `cordis.patch.yml` 解析 `- insert:` 声明的 5 个插件条目。 */
function parseCordisPatchEntries(rawYaml: string): PatchEntry[] {
  const entries: PatchEntry[] = [];
  let current: Partial<PatchEntry> | null = null;
  for (const rawLine of rawYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idMatch = trimmed.match(/^-?\s*id\s*:\s*(.+)$/);
    if (idMatch) {
      if (current?.id && current.name !== undefined && current.disabled !== undefined) {
        entries.push(current as PatchEntry);
      }
      current = { id: idMatch[1]!.trim() };
      continue;
    }
    if (!current) continue;
    const nameMatch = trimmed.match(/^name\s*:\s*['"]?(.+?)['"]?$/);
    if (nameMatch) {
      current.name = nameMatch[1]!.trim();
      continue;
    }
    const disabledMatch = trimmed.match(/^disabled\s*:\s*(true|false)$/);
    if (disabledMatch) {
      current.disabled = disabledMatch[1] === 'true';
    }
  }
  if (current?.id && current.name !== undefined && current.disabled !== undefined) {
    entries.push(current as PatchEntry);
  }
  return entries;
}

/** 运行 git 子命令并确保退出码为 0。 */
async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], {
    cwd,
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 15_000,
  });
}

/** 创建带初始 commit 的最小 TypeScript Git 测试仓库。 */
async function createFixtureGitRepo(prefix: string): Promise<string> {
  const repoDir = await mkdtemp(join(tmpdir(), prefix));
  await runGit(repoDir, ['init']);
  await runGit(repoDir, ['config', 'user.name', 'DSH E2E']);
  await runGit(repoDir, ['config', 'user.email', 'e2e@dsh-workbench.local']);
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(
    join(repoDir, 'src/helper.ts'),
    'export function greet(name: string): string {\n  return `hi:${name}`;\n}\n',
    'utf8',
  );
  await writeFile(
    join(repoDir, 'src/index.ts'),
    "import { greet } from './helper.js';\nexport const run = (): string => greet('dsh');\n",
    'utf8',
  );
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'chore: e2e baseline']);
  return repoDir;
}

/** 安全终止子进程（先 SIGTERM，超过 5s 兜底 SIGKILL，等待完全退出无僵尸残留）。 */
async function terminateChildProcess(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>(resolveDone => {
    const forceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略已退出进程误差。
      }
    }, 5_000);
    const finish = () => {
      clearTimeout(forceTimer);
      resolveDone();
    };
    child.once('close', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

describe('DSH Host CLI + cordis.patch.yml 端到端集成测试', () => {
  const cleanupDirs: string[] = [];
  const activeChildren: Array<ChildProcessByStdio<null, Readable, Readable>> = [];

  afterEach(async () => {
    while (activeChildren.length > 0) {
      const child = activeChildren.pop()!;
      await terminateChildProcess(child);
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('真实 dsh --dump-config 在隔离 DSH_HOME 中加载 cordis.patch.yml 并启用全部 5 个插件', async () => {
    const tmpDshHome = await mkdtemp(join(tmpdir(), 'dsh-e2e-cfg-'));
    cleanupDirs.push(tmpDshHome);

    const { stdout } = await execFileAsync(
      'dsh',
      ['--profile', 'web', '--patch', PATCH_PATH, '--dump-config'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          DSH_HOME: tmpDshHome,
          DSH_TELEMETRY_MODE: 'DISABLED',
        },
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );

    const expectedPaths: Record<(typeof EXPECTED_PLUGIN_IDS)[number], string> = {
      'dsh-workbench-code-analysis': 'packages/code-analysis/dist/index.js',
      'dsh-workbench-graph': 'packages/workbench-graph/dist/index.js',
      'dsh-workbench-roles-epic': 'packages/roles-epic/dist/index.js',
      'dsh-workbench-quality-gate': 'packages/quality-gate/dist/index.js',
      'dsh-workbench-ui': 'packages/workbench-ui/dist/index.js',
    };

    for (const pluginId of EXPECTED_PLUGIN_IDS) {
      const escapedRel = expectedPaths[pluginId].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const blockRe = new RegExp(`- id: ${pluginId}[\\s\\S]{0,240}${escapedRel}[\\s\\S]{0,120}disabled: false`);
      expect(stdout).toMatch(blockRe);
    }
  }, 35_000);

  it('真实 dsh --profile web 挂载 /workbench HTML/API/SSE、拦截未授权与跨源 403，并干净退出回收', async () => {
    const tmpDshHome = await mkdtemp(join(tmpdir(), 'dsh-e2e-web-home-'));
    const tmpRepo = await createFixtureGitRepo('dsh-e2e-web-repo-');
    cleanupDirs.push(tmpDshHome, tmpRepo);

    const child = spawn(
      'dsh',
      ['--profile', 'web', '--patch', PATCH_PATH, '--no-open', '--host', '127.0.0.1', '--port', '0'],
      {
        cwd: tmpRepo,
        env: {
          ...process.env,
          DSH_HOME: tmpDshHome,
          DSH_TELEMETRY_MODE: 'DISABLED',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    activeChildren.push(child);

    // 监听子进程输出，提取回环地址 `http://127.0.0.1:<port>`。
    const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let logs = '';
      const timer = setTimeout(() => {
        rejectUrl(new Error(`等待 dsh --profile web 监听超时，已采集日志：\n${logs}`));
      }, 20_000);

      const onChunk = (buf: Buffer) => {
        logs += buf.toString('utf8');
        const match = logs.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) {
          clearTimeout(timer);
          child.stdout.off('data', onChunk);
          child.stderr.off('data', onChunk);
          child.off('exit', onEarlyExit);
          resolveUrl(match[0]);
        }
      };
      const onEarlyExit = (code: number | null, sig: NodeJS.Signals | null) => {
        clearTimeout(timer);
        rejectUrl(new Error(`dsh --profile web 提前退出 (code=${code}, sig=${sig})，日志：\n${logs}`));
      };

      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.once('exit', onEarlyExit);
    });

    // 1) 获取 `/workbench/` HTML 与动态注入的 `x-platform-token`。
    const htmlRes = await fetch(`${baseUrl}/workbench/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type') ?? '').toContain('text/html');
    const html = await htmlRes.text();
    const tokenMatch = html.match(/<meta\s+name="platform-token"\s+content="([^"]+)"/i);
    expect(tokenMatch?.[1]).toBeTruthy();
    const platformToken = tokenMatch![1]!;

    // 2) 未携带令牌或恶意跨源必须返回 403。
    const noTokenRes = await fetch(`${baseUrl}/workbench/api/real/core/bootstrap`);
    expect(noTokenRes.status).toBe(403);
    expect(await noTokenRes.json()).toMatchObject({ status: 'rejected', code: 'invalid_token' });

    const crossSiteRes = await fetch(`${baseUrl}/workbench/api/real/core/bootstrap`, {
      headers: {
        Origin: 'https://evil.example',
        'x-platform-token': platformToken,
      },
    });
    expect(crossSiteRes.status).toBe(403);
    const crossSiteBody = await crossSiteRes.text();
    if (crossSiteBody.trimStart().startsWith('{')) {
      expect(JSON.parse(crossSiteBody)).toMatchObject({ status: 'rejected', code: 'forbidden' });
    } else {
      expect(crossSiteBody.trim()).toBe('forbidden');
    }

    // 3) 携带合法回环与令牌后，Bootstrap + Architecture Query + SSE ChangeFeed 全链路打通。
    const bootRes = await fetch(`${baseUrl}/workbench/api/real/core/bootstrap`, {
      headers: { 'x-platform-token': platformToken },
    });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      workspaces?: Array<{ scope?: { projectId: string; workspaceId: string } }>;
    };
    expect(Array.isArray(bootJson.workspaces) && bootJson.workspaces.length > 0).toBe(true);
    const scope = bootJson.workspaces![0]!.scope!;

    const archRes = await fetch(`${baseUrl}/workbench/api/real/core/architecture/query`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-platform-token': platformToken,
      },
      body: JSON.stringify({ scope }),
    });
    expect(archRes.status).toBe(200);
    const archJson = (await archRes.json()) as {
      status?: string;
      value?: {
        nodes?: Array<{ nodeId?: string; path?: string }>;
        edges?: Array<{ fromNode?: string; toNode?: string }>;
      };
    };
    expect(archJson.status).toBe('ready');
    expect((archJson.value?.nodes ?? []).some((n) => n.path === 'src/index.ts')).toBe(true);
    expect((archJson.value?.nodes ?? []).some((n) => n.path === 'src/helper.ts')).toBe(true);
    expect(
      (archJson.value?.edges ?? []).some(
        (e) => e.fromNode === 'file:src/index.ts' && e.toNode === 'file:src/helper.ts',
      ),
    ).toBe(true);

    // 3b) 校验真实 P0 路由契约：queries/ask -> queries/read 共享真实对象，未知命令停止返回 404。
    const askRes = await fetch(`${baseUrl}/workbench/api/real/core/queries/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-platform-token': platformToken },
      body: JSON.stringify({ scope, input: { sessionRef: { projectId: scope.projectId, sessionId: 'role-secretary-head' }, question: 'E2E 巡检' } }),
    });
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as { status?: string; value?: { queryJobId?: string } };
    expect(askJson.status).toBe('queued');
    expect(typeof askJson.value?.queryJobId).toBe('string');

    const qReadRes = await fetch(`${baseUrl}/workbench/api/real/core/queries/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-platform-token': platformToken },
      body: JSON.stringify({ scope, input: { queryJobId: askJson.value!.queryJobId } }),
    });
    expect(qReadRes.status).toBe(200);
    const qReadJson = (await qReadRes.json()) as { status?: string; value?: { job?: { job?: { answerRefs?: unknown[] } } } };
    expect(qReadJson.status).toBe('ready');
    expect(Array.isArray(qReadJson.value?.job?.job?.answerRefs)).toBe(true);

    const stopMissingRes = await fetch(`${baseUrl}/workbench/api/real/core/commands/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-platform-token': platformToken },
      body: JSON.stringify({ scope, input: { commandId: 'cmd-nonexistent' } }),
    });
    expect(stopMissingRes.status).toBe(404);

    // 4) SSE `/workbench/api/real/core/changes` 必须在截止时间内收到真实的 `ready` 事件数据块后再干净断开。
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/workbench/api/real/core/changes`, {
      headers: { 'x-platform-token': platformToken },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type') ?? '').toContain('text/event-stream');
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    let sseDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const firstChunk = await Promise.race([
        reader!.read(),
        new Promise<never>((_, rejectTimeout) => {
          sseDeadline = setTimeout(() => {
            rejectTimeout(new Error('SSE `/workbench/api/real/core/changes` 3s 内未收到首帧事件'));
          }, 3_000);
        }),
      ]);
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.byteLength ?? 0).toBeGreaterThan(0);
      const chunkText = new TextDecoder().decode(firstChunk.value);
      expect(chunkText).toContain('event: ready');
    } finally {
      if (sseDeadline) clearTimeout(sseDeadline);
      sseAbort.abort();
      await reader!.cancel().catch(() => undefined);
    }

    // 5) 显式关闭子进程并验证已退出无僵尸进程残留。
    await terminateChildProcess(child);
    expect(child.exitCode !== null || child.signalCode !== null || child.killed).toBe(true);
  }, 45_000);

  it('从 cordis.patch.yml 动态加载全部 5 个 dist 产物到 Cordis Context，验证门禁拦截、Reviewer 隔离、Skills 与 6 表 SQLite', async () => {
    const patchRaw = await readFile(PATCH_PATH, 'utf8');
    const entries = parseCordisPatchEntries(patchRaw);
    expect(entries.map(e => e.id)).toEqual([...EXPECTED_PLUGIN_IDS]);
    expect(entries.every(e => !e.disabled)).toBe(true);

    // 动态加载 5 个真实编译产物 `packages/*/dist/index.js`。
    const loadedModules = new Map<string, Record<string, unknown>>();
    for (const entry of entries) {
      const absEntry = resolve(REPO_ROOT, entry.name);
      expect(existsSync(absEntry)).toBe(true);
      const mod = (await import(pathToFileURL(absEntry).href)) as Record<string, unknown>;
      loadedModules.set(entry.id, mod);
    }

    const tmpRepo = await createFixtureGitRepo('dsh-e2e-cordis-repo-');
    const tmpHostState = await mkdtemp(join(tmpdir(), 'dsh-e2e-orchestrator-'));
    cleanupDirs.push(tmpRepo, tmpHostState);
    const workbenchDir = join(tmpRepo, '.workbench');
    const hostSqlitePath = join(tmpHostState, 'orchestrator.sqlite');
    await mkdir(join(workbenchDir, 'skills'), { recursive: true });
    await writeFile(
      join(workbenchDir, 'skills/custom-worker.md'),
      '---\nname: custom-worker\ndescription: Custom worker E2E override skill\n---\nAlways run unit tests before PR.\n',
      'utf8',
    );
    await runGit(tmpRepo, ['add', '.workbench/skills/custom-worker.md']);
    await runGit(tmpRepo, ['commit', '-m', 'chore: add workspace skill fixture']);

    type GuardFn = (exec: {
      name: string;
      arguments?: unknown;
      agent?: { id?: string; preset?: string; session?: { header?: { cwd?: string } } };
    }) => unknown;
    type SkillProviderFactory = () => {
      name: string;
      list: (opts?: { cwd?: string }) => Promise<Array<{ name: string; rank?: number; locator?: unknown }>>;
      get: (cand: { name: string; locator?: unknown; invocation?: unknown; source?: unknown }, opts?: { cwd?: string }) => Promise<unknown>;
    };

    const guardFns: GuardFn[] = [];
    const skillProviderFactories: SkillProviderFactory[] = [];

    const hostDb = new DatabaseSync(hostSqlitePath);
    hostDb.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
    const hostStore = {
      db: hostDb,
      atomic: <T>(op: () => T): T => op(),
    };

    const ctx = new Context();
    const ctxLike = ctx as unknown as {
      provide: (key: string, value: unknown) => void;
      get: (key: string) => unknown;
      emit: (event: string, payload: unknown) => void;
      plugin: (plug: unknown, config?: Record<string, unknown>) => Promise<{ dispose?: () => Promise<void> | void }>;
      waterfall: (
        event: string,
        exec: unknown,
        next: () => Promise<{ kind: string; reason?: string }>,
      ) => Promise<{ kind: string; reason?: string; info?: { code?: string } }>;
      root?: { scope?: { dispose?: () => Promise<void> | void } };
    };

    ctxLike.provide('orchestrator', { store: hostStore });
    ctxLike.provide('tools', {
      register: () => () => undefined,
      guard: (fn: GuardFn) => {
        guardFns.push(fn);
        return () => undefined;
      },
    });
    ctxLike.provide('skills', {
      registerProvider: (factory: SkillProviderFactory) => {
        skillProviderFactories.push(factory);
        return () => undefined;
      },
    });

    const forks: Array<{ dispose?: () => Promise<void> | void }> = [];
    try {
      // 不向插件显式传入 dbPath，真实验证全部 5 插件复用宿主 `ctx.orchestrator.store.db`。
      forks.push(await ctxLike.plugin(loadedModules.get('dsh-workbench-code-analysis')!, {}));
      forks.push(await ctxLike.plugin(loadedModules.get('dsh-workbench-graph')!, {}));
      forks.push(
        await ctxLike.plugin(loadedModules.get('dsh-workbench-roles-epic')!, {
          defaultWorkspaceRoot: tmpRepo,
        }),
      );
      forks.push(
        await ctxLike.plugin(loadedModules.get('dsh-workbench-quality-gate')!, {
          defaultWorkspaceRoot: tmpRepo,
          maxRetries: 2,
          commands: [`node -e "process.stderr.write('E2E_GATE_BLOCK_STDERR'); process.exit(1)"`],
          runFormalDiff: false,
          runDuplicateCheck: false,
        }),
      );
      forks.push(
        await ctxLike.plugin(loadedModules.get('dsh-workbench-ui')!, {
          defaultWorkspaceRoot: tmpRepo,
          persistUiState: false,
        }),
      );

      function collectMountedTools(role: 'worker' | 'reviewer' | 'secretary'): string[] {
        const names: string[] = [];
        ctxLike.emit('agent/created', {
          agent: {
            id: `${role}-bind-1`,
            preset: `dsh-workbench-${role}`,
            session: { header: { cwd: tmpRepo } },
            ctx: {
              tools: {
                register: (def: { name?: string }) => {
                  if (typeof def?.name === 'string') names.push(def.name);
                  return () => undefined;
                },
              },
            },
          },
        });
        return names;
      }
      const workerTools = collectMountedTools('worker');
      const reviewerTools = collectMountedTools('reviewer');
      const secretaryTools = collectMountedTools('secretary');
      expect(workerTools).toEqual(
        expect.arrayContaining([
          'code_symbols',
          'workspace_diff',
          'graph_look',
          'graph_find',
          'note_record',
        ]),
      );
      expect(secretaryTools).toEqual(expect.arrayContaining(['graph_look', 'graph_find', 'note_record']));
      expect(reviewerTools).toEqual(expect.arrayContaining(['code_symbols', 'workspace_diff', 'graph_look', 'graph_find']));
      expect(reviewerTools).not.toContain('graph_maintain');
      expect(reviewerTools).not.toContain('note_record');
      expect(reviewerTools).not.toContain('graph_lint');
      expect(reviewerTools).not.toContain('epic_plan');

      const runGuardChain = (exec: Parameters<GuardFn>[0]): unknown => {
        for (const fn of guardFns) {
          const decision = fn(exec);
          if (decision !== undefined) return decision;
        }
        return undefined;
      };

      // 1) Reviewer 可读取源码和项目知识，并运行验证命令。
      const reviewerAgent = { id: 'reviewer-e2e', preset: 'dsh-workbench-reviewer', session: { header: { cwd: tmpRepo } } };
      const review = (name: string, args: Record<string, unknown> = {}) =>
        runGuardChain({ name, arguments: args, agent: reviewerAgent });
      for (const name of ['graph_look', 'graph_find']) {
        expect(review(name), name).toBeUndefined();
      }
      for (const path of ['src/index.ts', '.workbench/architecture.json', '.workbench/notes/a.md']) {
        expect(review('read', { path }), path).toBeUndefined();
      }
      for (const command of ['git status', 'pnpm test']) {
        expect(review('bash', { command }), command).toBeUndefined();
      }
      for (const name of ['custom-worker', 'dsh-workbench-reviewer-skill']) {
        expect(review('skill', { name }), name).toBeUndefined();
      }

      const toolDenied = { info: { code: 'REVIEWER_TOOL_DENIED' } };
      for (const name of ['note_record', 'graph_maintain', 'write', 'edit']) {
        expect(review(name), name).toMatchObject(toolDenied);
      }
      expect(review('bash', { command: 'rm -rf tmp' })).toMatchObject(toolDenied);
      expect(review('skill', { name: 'dsh-workbench-worker-skill' })).toMatchObject(toolDenied);
      for (const path of ['.workbench/local/db.sqlite', '.git/config']) {
        expect(review('read', { path }), path).toMatchObject({ info: { code: 'REVIEWER_PATH_DENIED' } });
      }

      // 2) Worker 与 Reviewer 均能以 rank 180 发现仓库中的项目规范。
      expect(skillProviderFactories.length).toBeGreaterThan(0);
      const rolesEpicMod = loadedModules.get('dsh-workbench-roles-epic') as {
        registerWorkbenchSkillProvider: (
          hostCtx: { get?: (k: string) => unknown },
          opts: { defaultWorkspaceRoot?: string; roleKind?: 'worker' | 'reviewer' },
        ) => () => void;
      };

      const workerProviders: SkillProviderFactory[] = [];
      rolesEpicMod.registerWorkbenchSkillProvider(
        {
          get: key =>
            key === 'skills'
              ? { registerProvider: (f: SkillProviderFactory) => workerProviders.push(f) }
              : undefined,
        },
        { defaultWorkspaceRoot: tmpRepo, roleKind: 'worker' },
      );
      const workerSkillList = await workerProviders[0]!().list({ cwd: tmpRepo });
      expect(workerSkillList.find(s => s.name === 'custom-worker')).toMatchObject({ rank: 180 });

      const reviewerProviders: SkillProviderFactory[] = [];
      rolesEpicMod.registerWorkbenchSkillProvider(
        {
          get: key =>
            key === 'skills'
              ? { registerProvider: (f: SkillProviderFactory) => reviewerProviders.push(f) }
              : undefined,
        },
        { defaultWorkspaceRoot: tmpRepo, roleKind: 'reviewer' },
      );
      const reviewerSkillList = await reviewerProviders[0]!().list({ cwd: tmpRepo });
      expect(reviewerSkillList.find(s => s.name === 'custom-worker')).toMatchObject({ rank: 180 });
      const reviewerSkillNames = reviewerSkillList.map(s => s.name);
      expect(reviewerSkillNames).toContain('dsh-workbench-reviewer-skill');
      for (const role of ['worker', 'scribe', 'advisor', 'secretary']) {
        expect(reviewerSkillNames).not.toContain(`dsh-workbench-${role}-skill`);
      }

      // 3) 验证真实 `tools/pre-execute` Pre-PR 门禁拦截与后续 `tools.guard` 阻断。
      const workerAgent = {
        id: 'worker-e2e',
        preset: 'dsh-workbench-worker',
        session: { header: { cwd: tmpRepo } },
      };
      const preExecDecision = await ctxLike.waterfall(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title e2e-test' },
          agent: workerAgent,
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(preExecDecision.kind).toBe('deny');
      expect(preExecDecision.reason).toContain('E2E_GATE_BLOCK_STDERR');

      expect(
        runGuardChain({
          name: 'bash',
          arguments: { command: 'git push origin feat/e2e' },
          agent: workerAgent,
        }),
      ).toMatchObject({
        info: { code: 'QUALITY_GATE_RETRY' },
      });

      // 4) 触发知识库写入并通过宿主共享 `orchestrator.sqlite` 验证笔记/门禁真实落库且严格仅有 6 张工作台表。
      const graphSvc = ctxLike.get('workbenchGraph') as {
        recordNote: (root: string, note: Record<string, unknown>) => Promise<unknown>;
      };
      await graphSvc.recordNote(tmpRepo, {
        noteId: 'note-e2e-check',
        kind: 'decision',
        anchor: 'file:src/index.ts',
        topic: 'E2E 六表边界校验',
        conclusion: '入口模块导出 run 函数。',
        basisPaths: ['src/index.ts'],
        trustState: 'verified',
        actorRole: 'scribe',
        updatedBy: 'scribe',
        body: 'Track 3 E2E 验证写入宿主共享 orchestrator.sqlite。',
      });

      expect(existsSync(join(workbenchDir, 'index.sqlite'))).toBe(false);
      const wbTables = hostDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'workbench_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      expect(wbTables.map(r => r.name)).toEqual([...EXPECTED_SQLITE_TABLES]);

      const schemaRow = hostDb
        .prepare("SELECT v FROM kv WHERE k = 'workbench-schema'")
        .get() as { v?: string } | undefined;
      expect(schemaRow?.v).toBe('3');

      const noteRow = hostDb
        .prepare("SELECT path FROM workbench_knowledge_files WHERE path = '.workbench/notes/files/note-e2e-check.md'")
        .get() as { path?: string } | undefined;
      expect(noteRow?.path).toBe('.workbench/notes/files/note-e2e-check.md');

      const gateRow = hostDb
        .prepare("SELECT ticket_id, verdict FROM workbench_gate_runs WHERE ticket_id = 'e2e'")
        .get() as { ticket_id?: string; verdict?: string } | undefined;
      expect(gateRow).toMatchObject({ ticket_id: 'e2e', verdict: 'retry' });
    } finally {
      for (const fork of [...forks].reverse()) {
        await fork?.dispose?.();
      }
      await ctxLike.root?.scope?.dispose?.();
      hostDb.close();
    }
  }, 30_000);
});
