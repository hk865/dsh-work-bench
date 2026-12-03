/**
 * `@dsh-workbench/workbench-ui` 单元与 HTTP/SSE 端到端集成测试。
 *
 * 覆盖三类核心验证：
 * 1. HTTP 安全边界（token 恒定时间校验 403、Origin 跨源拦截、Vite manifest 资产白名单与路径穿越 404/403、1 MiB 载荷限制 413、HTML 令牌注入）；
 * 2. SSE ChangeFeed（ready/change/Last-Event-ID 重放/游标过期 reset/最多 4 路并发上限 429）；
 * 3. 真实 Git 仓库与真实四大工作台服务联动（CodeAnalysis + WorkbenchGraph + RolesEpic + QualityGate 全链路读写闭环）。
 */
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { QualityGateService } from '@dsh-workbench/quality-gate';
import { apply as applyRolesEpic, type RolesEpicService } from '@dsh-workbench/roles-epic';
import {
  WorkbenchGraphService,
  createStandaloneSqlStore,
  ensureWorkbenchSchema,
} from '@dsh-workbench/workbench-graph';
import {
  CORE_API_PREFIX,
  PLATFORM_TOKEN_HEADER,
  PLATFORM_TOKEN_PLACEHOLDER,
  SETTINGS_API_PREFIX,
} from '../src/contracts/host-http.js';
import {
  resolveDefaultPublicDir,
  startStandaloneWorkbenchServer,
  type StandaloneWorkbenchServer,
} from '../src/routes.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function initTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-ui-test-'));
  await runGit(dir, 'init');
  await runGit(dir, 'config', 'user.email', 'test@workbench.local');
  await runGit(dir, 'config', 'user.name', 'Workbench Test');
  await mkdir(path.join(dir, 'src/core'), { recursive: true });
  await mkdir(path.join(dir, 'src/api'), { recursive: true });
  await writeFile(
    path.join(dir, 'src/core/engine.ts'),
    'export function computeScore(x: number): number {\n  return x * 2;\n}\n',
    'utf8',
  );
  await writeFile(
    path.join(dir, 'src/api/handler.ts'),
    "import { computeScore } from '../core/engine.js';\nexport function handle(v: number) {\n  return computeScore(v);\n}\n",
    'utf8',
  );
  await runGit(dir, 'add', '.');
  await runGit(dir, 'commit', '-m', 'init repo');
  return dir;
}

/** 读取 SSE 流直到匹配停止条件或超时。 */
async function collectSseChunks(
  url: string,
  headers: Record<string, string>,
  until: (accumulated: string) => boolean,
  timeoutMs = 3000,
): Promise<{ status: number; body: string; abort: () => void }> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  if (!res.ok || !res.body) {
    return { status: res.status, body: await res.text(), abort: () => ac.abort() };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let acc = '';
  const deadline = Date.now() + timeoutMs;

  while (!until(acc) && Date.now() < deadline) {
    const step = await Promise.race([
      reader.read(),
      new Promise<{ value?: Uint8Array; done: boolean }>((r) =>
        setTimeout(() => r({ done: true }), Math.max(20, deadline - Date.now())),
      ),
    ]);
    if (step.value) {
      acc += decoder.decode(step.value, { stream: true });
    }
    if (step.done) break;
  }

  return { status: res.status, body: acc, abort: () => ac.abort() };
}

describe('M4 @dsh-workbench/workbench-ui HTTP + SSE + Adapter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('强制执行安全边界（Token 403、Origin 403、Manifest 资源白名单与 1 MiB 上限）', async () => {
    const repoDir = await initTempGitRepo();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const srv: StandaloneWorkbenchServer = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'p1', workspaceId: 'main', root: repoDir }],
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;

    // 1. HTML 入口：令牌注入 + no-store
    const htmlRes = await fetch(`${origin}/workbench/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('cache-control')).toBe('no-store');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await htmlRes.text();
    expect(html).not.toContain(PLATFORM_TOKEN_PLACEHOLDER);
    expect(html).toContain(srv.token);

    // 2. 旧版 .dc.html 重定向
    const redirectRes = await fetch(`${origin}/workbench/TaskMap.dc.html?goal=g1`, {
      redirect: 'manual',
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe('/workbench/tasks?goal=g1');

    // 3. Vite manifest 中的真实 JS 资源允许访问，未在 manifest 中的文件或穿越全部 404
    const publicDir = resolveDefaultPublicDir();
    const manifest = JSON.parse(
      await readFile(path.join(publicDir, '.vite', 'manifest.json'), 'utf8'),
    ) as Record<string, { file?: string }>;
    const firstJs = Object.values(manifest).find((v) => v.file?.endsWith('.js'))?.file;
    expect(firstJs).toBeTruthy();

    const assetOk = await fetch(`${origin}/workbench/${firstJs}`);
    expect(assetOk.status).toBe(200);
    expect(assetOk.headers.get('cache-control')).toContain('immutable');

    const assetDeniedManifest = await fetch(`${origin}/workbench/assets/../index.html`);
    expect(assetDeniedManifest.status).toBe(404);
    const assetUnknown = await fetch(`${origin}/workbench/assets/non-existent.js`);
    expect(assetUnknown.status).toBe(404);

    // 4. 缺失/错误 token 必须拒绝为 403 invalid_token
    const noTokenRes = await fetch(`${origin}${CORE_API_PREFIX}bootstrap`);
    expect(noTokenRes.status).toBe(403);
    const badTokenBody = (await noTokenRes.json()) as { code?: string };
    expect(badTokenBody.code).toBe('invalid_token');

    // 5. 跨源 Origin 拒绝 403
    const crossOrigin = await fetch(`${origin}${CORE_API_PREFIX}bootstrap`, {
      headers: {
        Origin: 'http://evil.attacker:8080',
        [PLATFORM_TOKEN_HEADER]: srv.token,
      },
    });
    expect(crossOrigin.status).toBe(403);

    // 6. 超过 1 MiB 的请求体返回 413
    const bigPayload = JSON.stringify({
      scope: { projectId: 'p1', workspaceId: 'main' },
      input: { padding: 'x'.repeat(1024 * 1024 + 1024) },
    });
    const overLimit = await fetch(`${origin}${CORE_API_PREFIX}goals/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PLATFORM_TOKEN_HEADER]: srv.token,
      },
      body: bigPayload,
    });
    expect(overLimit.status).toBe(413);
  });

  it('支持 SSE 实时变更推送、Last-Event-ID 重放、过期游标 reset 与 4 路并发上限 429', async () => {
    const repoDir = await initTempGitRepo();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'p1', workspaceId: 'main', root: repoDir }],
      sseOptions: { bufferSize: 2, maxStreams: 4, heartbeatMs: 200 },
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const changesUrl = `${origin}${CORE_API_PREFIX}changes`;
    const headers = { [PLATFORM_TOKEN_HEADER]: srv.token };

    // 1. 建连应立即收到 ready 帧，随后发布 change 帧并实时推达
    const s1Promise = collectSseChunks(
      changesUrl,
      headers,
      (acc) => acc.includes('event: ready') && acc.includes('event: change'),
    );
    await new Promise((r) => setTimeout(r, 80));
    const c1 = srv.changeFeed.publish('p1', ['goals', 'tasks']);
    expect(c1).toBe('h0000000001');
    const s1 = await s1Promise;
    expect(s1.status).toBe(200);
    expect(s1.body).toContain('event: ready');
    expect(s1.body).toContain(`id: ${c1}`);
    expect(s1.body).toContain('"kinds":["goals","tasks"]');
    s1.abort();

    // 2. 再发布 c2 与 c3；携带 c1 断点续传应重放 missed change (bufferSize=2 保留最近 2 条 c2, c3)
    const c2 = srv.changeFeed.publish('p1', ['architecture']);
    const c3 = srv.changeFeed.publish('p1', ['executions']);
    expect(c3).toBe('h0000000003');

    const replayStream = await collectSseChunks(
      changesUrl,
      { ...headers, 'last-event-id': c1 },
      (acc) => acc.includes('event: ready'),
    );
    expect(replayStream.body).toContain(`id: ${c2}`);
    expect(replayStream.body).toContain(`id: ${c3}`);
    replayStream.abort();

    // 3. 发布第 4 条（驱逐 c1），携过期游标或超前游标应收到 reset 帧
    srv.changeFeed.publish('p1', ['sessions']);
    const resetStream = await collectSseChunks(
      changesUrl,
      { ...headers, 'last-event-id': 'h0000000001' },
      (acc) => acc.includes('event: ready'),
    );
    // cursor_unknown / cursor_too_old 均发出 event: reset
    const futureReset = await collectSseChunks(
      changesUrl,
      { ...headers, 'last-event-id': 'h0000009999' },
      (acc) => acc.includes('event: ready'),
    );
    expect(resetStream.body).toContain('event: reset');
    expect(resetStream.body).toContain('cursor_too_old');
    expect(futureReset.body).toContain('event: reset');
    resetStream.abort();
    futureReset.abort();

    // 4. 并发 4 路开启时第 5 路返回 HTTP 429 capacity
    const controllers: AbortController[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ac = new AbortController();
      controllers.push(ac);
      await fetch(changesUrl, { headers, signal: ac.signal });
    }
    const fifth = await fetch(changesUrl, { headers });
    expect(fifth.status).toBe(429);
    const fifthBody = (await fifth.json()) as { code?: string };
    expect(fifthBody.code).toBe('capacity');
    for (const c of controllers) c.abort();
  });

  it('在真实 Git 仓库与四大服务上跑通 Arch / Tasks / Decide / Lines / Track / Files / Settings 全流程', async () => {
    const repoDir = await initTempGitRepo();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    const store = createStandaloneSqlStore(':memory:');
    ensureWorkbenchSchema(store);
    cleanups.push(async () => store.close());

    const codeAnalysis = new CodeAnalysisService({ resolveCodeIndexStore: () => undefined });
    const workbenchGraph = new WorkbenchGraphService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
    });
    const qualityGate = new QualityGateService({
      store,
      resolveCodeAnalysis: () => codeAnalysis,
      resolveWorkbenchGraph: () => workbenchGraph,
    });
    let rolesEpic!: RolesEpicService;
    const mockCtx = {
      get: (k: string) => (k === 'workbenchGraph' ? workbenchGraph : undefined),
      reflect: {
        provide: (k: string, v: unknown) => {
          if (k === 'rolesEpic') rolesEpic = v as RolesEpicService;
        },
      },
      effect: (fn: () => void) => {
        cleanups.push(async () => fn());
        return () => undefined;
      },
      on: () => () => undefined,
    };
    applyRolesEpic(mockCtx as never, { defaultPlanOnly: true });

    cleanups.push(() => workbenchGraph.close());
    cleanups.push(async () => qualityGate.close());
    cleanups.push(() => codeAnalysis.close());

    // 1. 真实冷启动架构并记录两条笔记（其中一条关联文件随后被修改触发陈旧检测）
    await workbenchGraph.bootstrapArchitecture(repoDir);
    await workbenchGraph.recordNote(repoDir, {
      anchor: { kind: 'file', path: 'src/core/engine.ts' },
      kind: 'convention',
      topic: 'engine core convention',
      conclusion: 'computeScore 需保持纯函数',
      body: '不得在核心评分函数中引入副作用。',
      basisPaths: ['src/core/engine.ts'],
    });
    // 修改源码但不更新笔记，使 lintKnowledge 产生 changedBasisNotes 漂移报告，同时形成真实未提交 diff
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number): number {\n  return x * 3 + 1;\n}\n',
      'utf8',
    );

    // 2. 创建分阶段多批 Epic（含执行记录、claimPaths 重叠与草案状态）
    const activeEpic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: '多语言图谱性能与 UI 联动',
      objective: '验证阶段编排与前端看板展示',
      phases: [
        { id: 'phase-1', title: '核心分析阶段', order: 1 },
        { id: 'phase-2', title: '质量验收阶段', order: 2 },
      ],
      nodes: [
        {
          id: 't1',
          title: '优化 engine 评分逻辑',
          phaseId: 'phase-1',
          assigneeRole: 'worker',
          status: 'done',
          claimPaths: ['src/core/engine.ts'],
          sessionId: 'sess-w1',
          attempts: [
            {
              runId: 'run-t1-1',
              attempt: 1,
              sessionId: 'sess-w1',
              startedAt: new Date(Date.now() - 120_000).toISOString(),
              finishedAt: new Date(Date.now() - 30_000).toISOString(),
              status: 'passed',
              summary: '已完成',
            },
          ],
        },
        {
          id: 't2',
          title: '并发边界路径冲突校验',
          phaseId: 'phase-2',
          assigneeRole: 'worker',
          status: 'active',
          claimPaths: ['src/core/engine.ts', 'src/api/handler.ts'],
          dependsOn: ['t1'],
          sessionId: 'sess-w2',
        },
      ],
      mode: 'execute',
    });

    const draftEpic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: '待审草案目标',
      objective: '等待用户确认后再派工',
      nodes: [
        {
          id: 'dt1',
          title: '补充集成测试用例',
          assigneeRole: 'worker',
          claimPaths: ['src/api/handler.ts'],
        },
      ],
      mode: 'plan_only',
    });

    // 运行一次失败的 QualityGate（命令 exit 1）
    await qualityGate.evaluatePrePrGate({
      ticketId: activeEpic.id,
      workspaceRoot: repoDir,
      commands: ['false'],
      runFormalDiff: false,
      runDuplicateCheck: false,
    });

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-live', workspaceId: 'main', root: repoDir }],
      codeAnalysis,
      workbenchGraph,
      rolesEpic,
      qualityGate,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-live', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T; code?: string }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PLATFORM_TOKEN_HEADER]: srv.token,
        },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T; code?: string };
    };
    const callWrite = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PLATFORM_TOKEN_HEADER]: srv.token,
        },
        body: JSON.stringify({ scope, request: { input, meta: { requestId: 'req-test', expected: [] } } }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    // Bootstrap
    const bootRes = await fetch(`${origin}${CORE_API_PREFIX}bootstrap`, {
      headers: { [PLATFORM_TOKEN_HEADER]: srv.token },
    });
    const boot = (await bootRes.json()) as { workspaces: Array<{ root?: string; name: string }> };
    expect(boot.workspaces).toHaveLength(1);
    expect(boot.workspaces[0]!.root).toBe(repoDir);

    // Architecture + Observation + Find + Notes + Knowledge
    const archRead = await callPost<{ catalog: { catalog: { modules: unknown[] } } }>('architecture/read', {});
    expect(archRead.status).toBe('ready');
    expect(archRead.value!.catalog.catalog.modules.length).toBeGreaterThan(0);

    const obsState = await callPost<{ current: { persistedRef: unknown } | null }>('architecture/observation-state', {});
    expect(obsState.status).toBe('ready');
    expect(obsState.value!.current).not.toBeNull();

    const archQuery = await callPost<{ nodes: Array<{ kind: string }>; edges: unknown[] }>('architecture/query', {});
    expect(archQuery.status).toBe('ready');
    expect(archQuery.value!.nodes.some((n) => n.kind === 'file')).toBe(true);

    const archFind = await callPost<{ counts: { files: number } }>('architecture/find', { needle: 'engine' });
    expect(archFind.value!.counts.files).toBeGreaterThanOrEqual(1);

    const notes = await callPost<{ items: unknown[] }>('notes/list', { anchor: { kind: 'file', path: 'src/core/engine.ts' } });
    expect(notes.status).toBe('ready');
    expect(notes.value!.items.length).toBeGreaterThan(0);

    // Goals + TaskMap + Detail
    const goalsList = await callPost<{ goals: Array<{ ref: { goalId: string } }> }>('goals/list', {});
    expect(goalsList.value!.goals).toHaveLength(2);

    const tasksQ = await callPost<{ plan: { stages: unknown[] }; tasks: Array<{ definition: { taskId: string } }> }>(
      'tasks/query',
      { goalRef: { projectId: 'proj-live', goalId: activeEpic.id } },
    );
    expect(tasksQ.value!.plan.stages.length).toBe(2);
    expect(tasksQ.value!.tasks.some((t) => t.definition.taskId === 't1')).toBe(true);
    expect(tasksQ.value!.tasks.some((t) => t.definition.taskId === '__epic_gate__')).toBe(true);

    const detail = await callPost<{ task: { actualFiles: { value: Array<{ path: string }> } } }>('graph/detail', {
      goalRef: { projectId: 'proj-live', goalId: activeEpic.id },
      node: { kind: 'task', ref: { taskId: 't1' } },
      section: 'summary',
    });
    expect(detail.value!.task.actualFiles.value.some((f) => f.path === 'src/core/engine.ts')).toBe(true);

    // Decisions queue -> 含草案 Epic 确认卡 + QualityGate 失败卡 + 笔记陈旧卡
    const queue = await callPost<{ waitingAnswer: Array<{ cardKey: string; source: unknown }> }>('decisions/queue', {});
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey === `epic-draft:${draftEpic.id}`)).toBe(true);
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey.startsWith(`gate-fail:${activeEpic.id}`))).toBe(true);
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey.startsWith('note-stale:'))).toBe(true);

    // 答卡确认草案 Epic -> 联动后端 confirmEpic 将 draftEpic 状态从 draft 提升为 active
    const draftCard = queue.value!.waitingAnswer.find((c) => c.cardKey === `epic-draft:${draftEpic.id}`)!;
    const ansRes = await callWrite('decisions/answer', {
      source: draftCard.source,
      selection: { kind: 'option', optionId: 'confirm_epic' },
      text: '确认启动',
    });
    expect(ansRes.status).toBe('committed');
    expect(rolesEpic.getEpic(draftEpic.id)?.status).toBe('active');

    // Lines + Track + Verification + Files + Settings
    const lines = await callPost<{ rows: Array<{ key: { sessionId: string } }> }>('lines/list', {});
    expect(lines.value!.rows.some((r) => r.key.sessionId === 'sess-w2')).toBe(true);

    const track = await callPost<{ bars: Array<{ kind: string }> }>('activity/track', {
      goalRef: { projectId: 'proj-live', goalId: activeEpic.id },
    });
    expect(track.value!.bars.some((b) => b.kind === 'run')).toBe(true);
    expect(track.value!.bars.some((b) => b.kind === 'check')).toBe(true);

    const round = await callPost<{ delivery: { summary: { fail: number } } }>('verification/round', {
      goalRef: { projectId: 'proj-live', goalId: activeEpic.id },
    });
    expect(round.value!.delivery.summary.fail).toBe(1);

    const uncommitted = await callPost<{ repository: string; files: Array<{ path: string; state: string }> }>(
      'files/uncommitted',
      {},
    );
    expect(uncommitted.value!.repository).toBe('git');
    expect(uncommitted.value!.files.some((f) => f.path === 'src/core/engine.ts' && f.state === 'uncommitted')).toBe(true);

    const traversal = await callPost('files/read', { path: '../etc/passwd' });
    expect(traversal.status).toBe('rejected');
    expect(traversal.code).toBe('forbidden');

    const settingsRes = await fetch(`${origin}${SETTINGS_API_PREFIX}snapshot`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PLATFORM_TOKEN_HEADER]: srv.token,
      },
      body: JSON.stringify({}),
    });
    const settingsBody = (await settingsRes.json()) as { status: string; value: { workspaces: unknown[] } };
    expect(settingsBody.status).toBe('ready');
    expect(settingsBody.value.workspaces).toHaveLength(1);
  });
});
