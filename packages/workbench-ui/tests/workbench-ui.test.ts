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
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureWorktreeTreeOid, CodeAnalysisService, resolvePythonPath } from '@dsh-workbench/code-analysis';
import { QualityGateService, type VerificationPolicy } from '@dsh-workbench/quality-gate';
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
} from '@dsh-workbench/workbench-contracts/host-http';
import {
  resolveDefaultPublicDir,
  startStandaloneWorkbenchServer,
  type StandaloneWorkbenchServer,
} from '../src/index.js';
import * as workbenchUiPlugin from '../src/index.js';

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
    // 修改源码导出签名但不更新笔记，使 lintKnowledge 产生 changedBasisNotes 漂移报告，同时形成真实未提交 diff
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number, factor = 3): number {\n  return x * factor + 1;\n}\n',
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
    const queue = await callPost<{
      waitingAnswer: Array<{ cardKey: string; source: unknown }>;
      notices: Array<{ itemKey: string; summary: string }>;
    }>('decisions/queue', {});
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey === `epic-draft:${draftEpic.id}`)).toBe(true);
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey.startsWith(`gate-fail:${activeEpic.id}`))).toBe(true);
    expect(queue.value!.waitingAnswer.some((c) => c.cardKey.startsWith('note-stale:'))).toBe(true);

    // 验证 Scribe 阶段批整理与纯实现改动：修改函数体实现但保持导出签名不变后重新对账，note-stale 待决卡应清零，仅 Scribe 批通知可见。
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number): number {\n  const scaled = x * 2;\n  return scaled;\n}\n',
      'utf8',
    );
    await workbenchGraph.recordNote(repoDir, {
      noteId: 'engine-contract-note',
      kind: 'decision',
      anchor: 'file:src/core/engine.ts',
      topic: 'engine 契约稳定',
      conclusion: 'computeScore(x: number): number 对外稳定。',
      basisPaths: ['src/core/engine.ts'],
      basisPolicy: 'export-contract',
      trustState: 'verified',
      actorRole: 'scribe',
      updatedBy: 'scribe',
      body: '记录签名指纹基准。',
    });
    await workbenchGraph.verifyNote(repoDir, 'arch-engine-note', { actorRole: 'scribe', updatedBy: 'scribe' }).catch(() => undefined);
    // 再次仅修改函数体（不改签名），验证 implOnlyBasisNotes 不会生成任何 note-stale 待决卡。
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number): number {\n  // 注释与纯实现调整\n  return (x * 4) / 2;\n}\n',
      'utf8',
    );
    const implQueue = await callPost<{
      waitingAnswer: Array<{ cardKey: string }>;
      notices: Array<{ itemKey: string; summary: string }>;
    }>('decisions/queue', {});
    expect(implQueue.value!.waitingAnswer.some((c) => c.cardKey === 'note-stale:engine-contract-note')).toBe(false);

    // 显式触发一次 Pre-PR Scribe 批处理并插入一个跨工作区假 batch（应被过滤）。
    rolesEpic.epics.recordNodeAttemptStart(activeEpic.id, 't2', { sessionId: 'sess-w2', ticketId: 'tk-w2' });
    await workbenchGraph.recordNote(repoDir, {
      noteId: 'worker-hot-observed',
      kind: 'understanding',
      anchor: 'module:core',
      topic: '一线热笔记',
      conclusion: 'computeScore 内部改为先乘后除。',
      actorRole: 'worker',
      body: '节点内热上下文记录。',
    });
    rolesEpic.dispatcher.setScribeInvalidationService(workbenchGraph);
    await rolesEpic.requestPrePrScribeBatch?.(activeEpic.id, repoDir);
    const scribeQueue = await callPost<{
      notices: Array<{ itemKey: string; summary: string }>;
    }>('decisions/queue', {});
    expect(scribeQueue.value!.notices.some((n) => n.itemKey === `scribe_batch:${activeEpic.id}:pre_pr:all`)).toBe(true);

    // 答卡确认草案 Epic -> 联动后端 confirmEpic 将 draftEpic 状态从 draft 提升为 active
    const draftCard = queue.value!.waitingAnswer.find((c) => c.cardKey === `epic-draft:${draftEpic.id}`)!;
    const ansRes = await callWrite('decisions/answer', {
      source: draftCard.source,
      selection: { kind: 'option', optionId: 'confirm_epic' },
      text: '确认启动',
    });
    expect(ansRes.status).toBe('committed');
    expect(rolesEpic.getEpic(draftEpic.id)?.status).toBe('active');

    // note_review verify_note 缺少/不匹配 NoteHead pin 必须返回 invalid_revision；expectedWriteRev 与 pin 冲突返回 conflicting_revision；
    // 卡签发后真实 basis 漂移时，拿旧卡原样提交必须返回 conflict 且不得消卡；刷新队列拿新快照后提交才消卡。
    const missingRevVerifyAns = await callWrite('decisions/answer', {
      source: { kind: 'note_review', key: 'note-review:engine-contract-note' },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '缺少修订号测试',
    });
    expect(missingRevVerifyAns.status).toBe('rejected');
    expect(missingRevVerifyAns.code).toBe('invalid_revision');

    const noPinVerifyAns = await callWrite('decisions/answer', {
      source: { kind: 'note_review', key: 'note-review:engine-contract-note', expectedWriteRev: 999 },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '无 NoteHead pin 测试',
    });
    expect(noPinVerifyAns.status).toBe('rejected');
    expect(noPinVerifyAns.code).toBe('invalid_revision');

    // 触发一次破坏性签名变更并获取复核卡（带 NoteHead pin + expectedBlobSha + observedBasisHashes）
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number, bonus = 1): number {\n  return x + bonus;\n}\n',
      'utf8',
    );
    const staleQueueBefore = await callPost<{
      waitingAnswer: Array<{
        cardKey: string;
        source: {
          kind: string;
          key: string;
          expectedBlobSha?: string;
          observedBasisHashes?: Record<string, string>;
          reviewToken?: string;
          pins?: Array<{ ref: { aggregateType: string; projectId?: string; noteId?: string }; revision?: number }>;
        };
      }>;
    }>('decisions/queue', {});
    const staleCard = staleQueueBefore.value!.waitingAnswer.find((c) => c.cardKey === 'note-stale:engine-contract-note');
    expect(staleCard).toBeTruthy();
    const cardRev = staleCard!.source.pins?.[0]?.revision;
    expect(cardRev).toBeGreaterThanOrEqual(1);
    expect(staleCard!.source.expectedBlobSha).toMatch(/^[0-9a-f]{40}$/);
    expect(staleCard!.source.observedBasisHashes?.['src/core/engine.ts']).toMatch(/^[0-9a-f]{40}$/);
    expect(staleCard!.source.reviewToken).toMatch(/^[0-9a-f]{64}$/);

    // 缺少 expectedBlobSha / observedBasisHashes / 伪造 reviewToken 均必须在路由层拒收（HTTP 400），不得调用 verifyNote
    const missingBlobRes = await callWrite('decisions/answer', {
      source: {
        kind: staleCard!.source.kind,
        key: staleCard!.source.key,
        pins: staleCard!.source.pins,
        observedBasisHashes: staleCard!.source.observedBasisHashes,
        reviewToken: staleCard!.source.reviewToken,
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '缺少 expectedBlobSha',
    });
    expect(missingBlobRes.status).toBe('rejected');
    expect(missingBlobRes.code).toBe('missing_snapshot_binding');

    const missingBasisRes = await callWrite('decisions/answer', {
      source: {
        kind: staleCard!.source.kind,
        key: staleCard!.source.key,
        pins: staleCard!.source.pins,
        expectedBlobSha: staleCard!.source.expectedBlobSha,
        reviewToken: staleCard!.source.reviewToken,
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '缺少 observedBasisHashes',
    });
    expect(missingBasisRes.status).toBe('rejected');
    expect(missingBasisRes.code).toBe('missing_snapshot_binding');

    const missingTokenRes = await callWrite('decisions/answer', {
      source: {
        kind: staleCard!.source.kind,
        key: staleCard!.source.key,
        pins: staleCard!.source.pins,
        expectedBlobSha: staleCard!.source.expectedBlobSha,
        observedBasisHashes: staleCard!.source.observedBasisHashes,
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '缺少 reviewToken',
    });
    expect(missingTokenRes.status).toBe('rejected');
    expect(missingTokenRes.code).toBe('invalid_snapshot_token');

    const forgedTokenRes = await callWrite('decisions/answer', {
      source: {
        ...staleCard!.source,
        reviewToken: '0'.repeat(64),
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '伪造 reviewToken',
    });
    expect(forgedTokenRes.status).toBe('rejected');
    expect(forgedTokenRes.code).toBe('invalid_snapshot_token');

    // 伪造其他 noteId 的 NoteHead pin 必须返回 invalid_revision
    const mismatchedPinRes = await callWrite('decisions/answer', {
      source: {
        ...staleCard!.source,
        pins: [{ ref: { aggregateType: 'NoteHead', projectId: staleCard!.source.pins![0]!.ref.projectId, noteId: 'wrong-note' }, revision: cardRev }],
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '错误 NoteHead pin',
    });
    expect(mismatchedPinRes.status).toBe('rejected');
    expect(mismatchedPinRes.code).toBe('invalid_revision');

    // expectedWriteRev 与 NoteHead pin 不一致必须返回 conflicting_revision
    const conflictingVerifyAns = await callWrite('decisions/answer', {
      source: {
        ...staleCard!.source,
        expectedWriteRev: (cardRev ?? 1) + 1,
      },
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '修订号自相矛盾',
    });
    expect(conflictingVerifyAns.status).toBe('rejected');
    expect(conflictingVerifyAns.code).toBe('conflicting_revision');

    // 签发卡后 basis 文件再度发生真实漂移：原样提交 staleCard.source 必须被 observedBasisHashes 拦截为 conflict 且保持卡待决
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number, bonus = 2): number {\n  return x + bonus;\n}\n',
      'utf8',
    );
    const staleBasisDriftAns = await callWrite('decisions/answer', {
      source: staleCard!.source,
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '拿过期依据快照审批',
    });
    expect(staleBasisDriftAns.status).toBe('rejected');
    expect(staleBasisDriftAns.code).toBe('conflict');
    const staleSource = staleCard!.source;
    const staleQueueStillThere = await callPost<{
      waitingAnswer: Array<{ cardKey: string; source: typeof staleSource }>;
    }>('decisions/queue', {});
    const refreshedCard = staleQueueStillThere.value!.waitingAnswer.find((c) => c.cardKey === 'note-stale:engine-contract-note');
    expect(refreshedCard).toBeTruthy();

    const goodVerifyAns = await callWrite('decisions/answer', {
      source: refreshedCard!.source,
      selection: { kind: 'option', optionId: 'verify_note' },
      text: '人工核验通过',
    });
    expect(goodVerifyAns.status).toBe('committed');
    const staleQueueAfterOk = await callPost<{ waitingAnswer: Array<{ cardKey: string }> }>('decisions/queue', {});
    expect(staleQueueAfterOk.value!.waitingAnswer.some((c) => c.cardKey === 'note-stale:engine-contract-note')).toBe(false);

    // 恢复 clean 并验证 EdgeAnchorV1 投影不伪造 interface / file 可点击路径
    const { projectSemanticLinkToDto } = await import('@dsh-workbench/workbench-server/adapter/project-architecture');
    const edgeDto = projectSemanticLinkToDto({
      noteId: 'edge-proj-check',
      kind: 'link',
      relation: 'depends',
      topic: 'Edge Link',
      conclusion: 'edge',
      trustState: 'observed',
      basisFiles: [],
      from: {
        anchor: {
          kind: 'edge',
          source: 'formal',
          from: { kind: 'module', moduleId: 'core' },
          to: { kind: 'module', moduleId: 'core' },
          key: 'self',
        },
        moduleId: 'core',
        anchorStatus: 'live',
      },
      to: {
        anchor: {
          kind: 'edge',
          source: 'dynamic',
          from: { kind: 'module', moduleId: 'core' },
          to: { kind: 'module', moduleId: 'core' },
          key: 'dyn',
        },
        moduleId: null,
        anchorStatus: 'live',
      },
      via: null,
      key: null,
      evidence: [],
      verification: { status: 'verified', checkedCount: 0 },
      currentEligible: true,
    });
    expect(edgeDto.from.anchor.kind).toBe('module');
    expect(edgeDto.from.anchorStatus).toBe('retired');
    expect(edgeDto.to.anchor.kind).toBe('project');
    expect(edgeDto.to.anchorStatus).toBe('retired');
    expect(edgeDto.to.request).toBeNull();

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

  it('串联 M2 架构分层细化/语义联系与 M3 全量任务状态/语义明细到 M4 HTTP 路由', async () => {
    const repoDir = await initTempGitRepo();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    await mkdir(path.join(repoDir, 'src/core/parser'), { recursive: true });
    await mkdir(path.join(repoDir, 'src/core/runtime'), { recursive: true });
    await writeFile(path.join(repoDir, 'src/core/parser/index.ts'), 'export function parseNode() { return 1; }\n', 'utf8');
    await writeFile(path.join(repoDir, 'src/core/parser/tokens.ts'), 'export const TOKENS = ["a"];\n', 'utf8');
    await writeFile(
      path.join(repoDir, 'src/core/runtime/index.ts'),
      "import { parseNode } from '../parser/index.js';\nexport function runPlan() { return parseNode(); }\n",
      'utf8',
    );
    await writeFile(path.join(repoDir, 'src/core/runtime/state.ts'), 'export function getState() { return "ok"; }\n', 'utf8');
    await runGit(repoDir, 'add', '.');
    await runGit(repoDir, 'commit', '-m', 'nested modules');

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

    await workbenchGraph.bootstrapArchitecture(repoDir, { force: true });
    await workbenchGraph.reconcile(repoDir, { trigger: 'manual' });

    // 写入 link 与 flow 结构化语义笔记。
    const linkRec = await workbenchGraph.recordNote(repoDir, {
      noteId: 'link-handler-engine',
      kind: 'link',
      anchor: 'file:src/api/handler.ts',
      extraAnchors: ['file:src/core/engine.ts'],
      basisPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
      topic: '请求处理调用核心计算',
      conclusion: 'handle 通过 computeScore 执行业务计算',
      body: 'relation: calls\nfrom_symbol: handle\nto_symbol: computeScore\n',
    });
    expect(linkRec.status).toBe('recorded');

    const flowRec = await workbenchGraph.recordNote(repoDir, {
      noteId: 'flow-api-compute',
      kind: 'flow',
      anchor: 'file:src/api/handler.ts',
      extraAnchors: ['file:src/core/engine.ts'],
      basisPaths: ['src/api/handler.ts', 'src/core/engine.ts'],
      topic: '端到端请求计算链',
      conclusion: '从 API 入口进入核心得分引擎',
      body: 'steps: link-handler-engine\n',
    });
    expect(flowRec.status).toBe('recorded');

    // 创建涵盖全部 9 种节点状态与 5 种处置语义的 Epic。
    const epic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: '全状态与语义展示验收',
      objective: '验证 14 种图标状态、任务语义详情与架构下钻',
      phases: [{ id: 'p-main', title: '全量状态阶段', order: 1 }],
      nodes: [
        { id: 't-done', phaseId: 'p-main', title: '已完成任务', description: '已完成详细实现语义', acceptanceCriteria: ['单测通过'], assigneeRole: 'worker', moduleId: 'core' },
        { id: 't-active', phaseId: 'p-main', title: '运行中任务', assigneeRole: 'worker', moduleId: 'core' },
        { id: 't-verifying', phaseId: 'p-main', title: '验收中任务', assigneeRole: 'reviewer', statusReason: '正在核验变更测试' },
        { id: 't-ready', phaseId: 'p-main', title: '可领取任务', assigneeRole: 'worker', statusReason: '前置依赖已就绪' },
        { id: 't-pending', phaseId: 'p-main', title: '排队等待任务', dependsOn: ['t-ready'], assigneeRole: 'worker' },
        { id: 't-blocked', phaseId: 'p-main', title: '被阻塞任务', assigneeRole: 'worker', claimPaths: ['src/core/engine.ts'] },
        { id: 't-paused', phaseId: 'p-main', title: '人工已暂停任务', assigneeRole: 'worker' },
        { id: 't-decide', phaseId: 'p-main', title: '待人工决策任务', assigneeRole: 'advisor' },
        {
          id: 't-failed',
          phaseId: 'p-main',
          title: '失败任务',
          assigneeRole: 'worker',
          claimPaths: ['src/api/handler.ts'],
          attempts: [
            {
              runId: 'run-fail-1',
              attempt: 1,
              sessionId: 'sess-w1',
              startedAt: new Date(Date.now() - 60_000).toISOString(),
              finishedAt: new Date(Date.now() - 10_000).toISOString(),
              status: 'failed',
              summary: '断言 exit code 1',
            },
          ],
        },
        { id: 't-future', phaseId: 'p-main', title: '未来规划任务', disposition: 'future_intent', assigneeRole: 'worker' },
        { id: 't-deferred', phaseId: 'p-main', title: '已延后任务', disposition: 'deferred', dispositionReason: '放到下一阶段迭代', assigneeRole: 'worker' },
        { id: 't-cancelled', phaseId: 'p-main', title: '已取消任务', disposition: 'cancelled', dispositionReason: '需求收敛移除', assigneeRole: 'worker' },
        { id: 't-superseded', phaseId: 'p-main', title: '已替代任务', disposition: 'superseded', replacedByTaskId: 't-done', dispositionReason: '由 t-done 替代', assigneeRole: 'worker' },
      ],
      mode: 'execute',
    });

    rolesEpic.updateNodeStatus(epic.id, 't-done', 'done');
    rolesEpic.updateNodeStatus(epic.id, 't-active', 'active');
    rolesEpic.updateNodeStatus(epic.id, 't-verifying', 'verifying', { statusReason: '运行测试门禁' });
    rolesEpic.updateNodeStatus(epic.id, 't-ready', 'ready');
    rolesEpic.updateNodeStatus(epic.id, 't-blocked', 'blocked', { statusReason: '缺少外部环境变量' });
    rolesEpic.updateNodeStatus(epic.id, 't-paused', 'paused', { statusReason: '人工暂停排查冲突' });
    rolesEpic.updateNodeStatus(epic.id, 't-decide', 'awaiting_decision', { statusReason: '需确认 API 兼容策略' });
    rolesEpic.updateNodeStatus(epic.id, 't-failed', 'failed', { statusReason: '单测断言失败' });

    await workbenchGraph.reconcile(repoDir, { trigger: 'manual' });

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-sem', workspaceId: 'main', root: repoDir }],
      codeAnalysis,
      workbenchGraph,
      rolesEpic,
      qualityGate,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-sem', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };
    const callWrite = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, request: { input, meta: { requestId: 'req-deepen', expected: [] } } }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    // 1. 触发 workspaces/exploration/deepen 并断言二层子模块 + 接口分组
    const deepenRes = await callWrite('workspaces/exploration/deepen', { workspace: scope });
    expect(deepenRes.status).toBe('committed');

    const archRead = await callPost<{
      catalog: {
        catalog: {
          modules: Array<{ ref: { moduleId: string }; interfaces: unknown[] }>;
          containment: { parentOf: Array<{ parent: { moduleId: string }; child: { moduleId: string } }> };
        };
      };
    }>('architecture/read', {});
    expect(archRead.value!.catalog.catalog.containment.parentOf.length).toBeGreaterThanOrEqual(2);
    expect(archRead.value!.catalog.catalog.modules.some((m) => m.ref.moduleId.endsWith('--parser') && m.interfaces.length >= 1)).toBe(true);

    // 2. 验证语义联系与执行流程 + 修改文件后核对失效检测
    const linksRes = await callPost<{ items: Array<{ noteId: string; version: number; verification: { status: string }; currentEligible: boolean }> }>(
      'architecture/semantic-links',
      {},
    );
    expect(linksRes.value!.items).toHaveLength(1);
    expect(linksRes.value!.items[0]!.verification.status).toBe('verified');
    expect(linksRes.value!.items[0]!.currentEligible).toBe(true);

    const flowsRes = await callPost<{ items: Array<{ noteId: string; steps: unknown[]; gapsAfter: number[]; currentEligible: boolean }> }>(
      'architecture/semantic-flows',
      {},
    );
    expect(flowsRes.value!.items).toHaveLength(1);
    expect(flowsRes.value!.items[0]!.gapsAfter).toEqual([]);
    expect(flowsRes.value!.items[0]!.currentEligible).toBe(true);

    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number): number {\n  return x * 3;\n}\n',
      'utf8',
    );
    const checkRes = await callPost<{ items: Array<{ noteId: string; verification: { status: string; reason?: string } | null }> }>(
      'architecture/semantic-links/check',
      { items: [{ noteId: 'link-handler-engine', version: linksRes.value!.items[0]!.version }] },
    );
    expect(checkRes.value!.items[0]!.verification?.status).toBe('unchecked');

    // 3. 验证全量节点状态、处置语义、assignments 语义与 graph/detail 历史/异常/注记
    const tasksRes = await callPost<{
      plan: { assignments?: Array<{ taskId: string; instruction: string }> };
      tasks: Array<{
        definition: { taskId: string; executionIntent: string; disposition: string };
        effectivePhase: string;
        disposition: string;
        eligibility: { eligible: boolean };
        phaseCause?: { code: string };
        dispositionChange?: { replacedByTaskId: string | null };
      }>;
    }>('tasks/query', { goalRef: { projectId: 'proj-sem', goalId: epic.id } });

    const byId = new Map(tasksRes.value!.tasks.map((t) => [t.definition.taskId, t]));
    expect(byId.get('t-verifying')?.effectivePhase).toBe('verifying');
    expect(byId.get('t-verifying')?.phaseCause?.code).toBe('verification_running');
    expect(byId.get('t-ready')?.eligibility.eligible).toBe(true);
    expect(byId.get('t-blocked')?.effectivePhase).toBe('blocked');
    expect(byId.get('t-blocked')?.phaseCause).toBeUndefined();
    expect(byId.get('t-paused')?.effectivePhase).toBe('blocked');
    expect(byId.get('t-paused')?.phaseCause?.code).toBe('paused_interrupted');
    expect(byId.get('t-decide')?.effectivePhase).toBe('blocked');
    expect(byId.get('t-decide')?.phaseCause?.code).toBe('run_outcome_unknown');
    expect(byId.get('t-future')?.definition.executionIntent).toBe('plan_only');
    expect(byId.get('t-deferred')?.disposition).toBe('deferred');
    expect(byId.get('t-cancelled')?.disposition).toBe('cancelled');
    expect(byId.get('t-superseded')?.disposition).toBe('superseded');
    expect(byId.get('t-superseded')?.dispositionChange?.replacedByTaskId).toBe('t-done');
    expect(tasksRes.value!.plan.assignments?.some((a) => a.taskId === 't-done' && a.instruction.includes('已完成详细实现语义') && a.instruction.includes('单测通过'))).toBe(true);

    const execDetail = await callPost<{ items: Array<{ runRef: { runId: string }; revision: number; problem: string | null }> }>('graph/detail', {
      goalRef: { projectId: 'proj-sem', goalId: epic.id },
      node: { kind: 'task', ref: { taskId: 't-failed' } },
      section: 'executions',
    });
    expect(execDetail.value!.items).toHaveLength(1);
    expect(execDetail.value!.items[0]!.runRef.runId).toBe('run-fail-1');
    expect(execDetail.value!.items[0]!.problem).toContain('断言 exit code 1');

    const anomDetail = await callPost<{ items: Array<{ problem: string | null }> }>('graph/detail', {
      goalRef: { projectId: 'proj-sem', goalId: epic.id },
      node: { kind: 'task', ref: { taskId: 't-failed' } },
      section: 'anomalies',
    });
    expect(anomDetail.value!.items.length).toBeGreaterThanOrEqual(1);

    const summaryDetail = await callPost<{ notes: { status: string; items: Array<{ noteId: string }> } }>('graph/detail', {
      goalRef: { projectId: 'proj-sem', goalId: epic.id },
      node: { kind: 'task', ref: { taskId: 't-done' } },
      section: 'summary',
    });
    expect(summaryDetail.value!.notes.status).toBe('available');
    expect(summaryDetail.value!.notes.items.length).toBeGreaterThanOrEqual(1);

    // 4. 验证 files/external-symbols 返回被外部引用的导出符号（computeScore 被 src/api/handler.ts 引用）
    const extSym = await callPost<{
      status: string;
      totalExports: number;
      importerCount: number;
      symbols: Array<{ name: string; refCount: number; referencedBy: Array<{ path: string; line: number }> }>;
    }>('files/external-symbols', { path: 'src/core/engine.ts' });
    expect(extSym.status).toBe('ready');
    expect(extSym.value!.status).toBe('ready');
    expect(extSym.value!.importerCount).toBeGreaterThanOrEqual(1);
    const computeSym = extSym.value!.symbols.find((s) => s.name === 'computeScore');
    expect(computeSym).toBeTruthy();
    expect(computeSym!.referencedBy.some((r) => r.path === 'src/api/handler.ts')).toBe(true);
  });

  it('M5-A/B/C/D 验证 DSH webServer.register、步骤与简报、验证链、未知副作用复核决策、重叠门禁释放及双轨轨迹脱敏导出', async () => {
    const repoDir = await initTempGitRepo();
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));
    await writeFile(path.join(repoDir, '.gitignore'), '.workbench/local/\n', 'utf8');
    await runGit(repoDir, 'add', '.gitignore');
    await runGit(repoDir, 'commit', '-m', 'ignore workbench local');

    // 1) 验证真实 DSH webServer.register({ kind: 'prefix', path, auth: 'anonymous' }) 与 webserver/entry-url
    const cordis = new Context();
    const registerCalls: Array<{ kind: string; path: string; auth?: string }> = [];
    const registerDispose = vi.fn();
    cordis.provide('webServer', {
      register: (route: { kind: string; path: string; auth?: string }) => {
        registerCalls.push(route);
        return registerDispose;
      },
    });
    const uiFork = await cordis.plugin(workbenchUiPlugin, {
      defaultWorkspaceRoot: repoDir,
      routePrefix: '/workbench/',
    });
    expect(registerCalls).toHaveLength(1);
    expect(registerCalls[0]).toMatchObject({ kind: 'prefix', path: '/workbench', auth: 'anonymous' });

    const entryItems: Array<{ label: string; url: string; open: boolean }> = [];
    (cordis as unknown as { emit: (ev: string, a: unknown, b: unknown) => void }).emit(
      'webserver/entry-url',
      'http://127.0.0.1:3000',
      entryItems,
    );
    expect(
      entryItems.some((e) => e.url === 'http://127.0.0.1:3000/workbench/' && e.open === false),
    ).toBe(true);
    await uiFork.dispose();
    expect(registerDispose).toHaveBeenCalledTimes(1);

    // 2) 全链路 adapter/HTTP 测试：M5-A 步骤/简报 + M5-B 验证链/复核/决策 + M5-C 重叠门禁 + M5-D traces/export
    const sqlStore = createStandaloneSqlStore(':memory:');
    ensureWorkbenchSchema(sqlStore);
    const codeAnalysis = new CodeAnalysisService({ pythonPath: resolvePythonPath(), resolveCodeIndexStore: () => undefined });
    const workbenchGraph = new WorkbenchGraphService({
      store: sqlStore,
      resolveCodeAnalysis: () => codeAnalysis,
    });
    const qualityGate = new QualityGateService({
      store: sqlStore,
      resolveCodeAnalysis: () => codeAnalysis,
      resolveWorkbenchGraph: () => workbenchGraph,
    });
    let capturedService!: RolesEpicService;
    const mockController = {
      create: async (req: { sessionId?: string }) => ({ sessionId: req.sessionId ?? 'sess-mock' }),
      prompt: async () => ({ accepted: true }),
    };
    const mockCtx = {
      get: (k: string) =>
        k === 'workbenchGraph'
          ? workbenchGraph
          : k === 'sessionController'
            ? mockController
            : undefined,
      inject: (deps: string[], cb: (c: unknown) => void) => {
        if (deps.includes('sessionController')) cb(mockCtx);
      },
      reflect: {
        provide: (k: string, v: unknown) => {
          if (k === 'rolesEpic') capturedService = v as RolesEpicService;
        },
      },
      effect: (fn: () => void) => {
        cleanups.push(async () => fn());
        return () => undefined;
      },
      on: () => () => undefined,
    };
    applyRolesEpic(mockCtx as never, { defaultWorkspaceRoot: repoDir });
    cleanups.push(async () => {
      qualityGate.close();
      await workbenchGraph.close();
      await codeAnalysis.close();
      sqlStore.close();
    });

    const rolesEpic = capturedService!;
    const epic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: 'M5 Full Trace Epic',
      mode: 'execute',
      nodes: [
        { id: 't1', title: 'Implement Engine', moduleId: 'core', claimPaths: ['src/core/'], assigneeRole: 'worker' },
        { id: 't2', title: 'Extend Engine', moduleId: 'core', claimPaths: ['src/core/engine.ts'], assigneeRole: 'worker' },
      ],
    });
    rolesEpic.confirmEpic(epic.id);

    // 触发 M5-C 重叠门禁（先标记 t1 active 并通过底层调度模拟，或者直接通过 createEpic + updateNodeStatus -> dispatchRunnable）
    const startTree = await captureWorktreeTreeOid(repoDir);
    const startRes = rolesEpic.epics.recordNodeAttemptStart(epic.id, 't1', {
      runId: 'run-t1-1',
      sessionId: 'sess-t1-1',
      workspaceRoot: repoDir,
      startTreeOid: startTree,
    });
    const runId1 = startRes.run.runId;

    // 让 codeAnalysis 记录读文件，再改写 src/core/engine.ts 并采集 endTreeOid
    codeAnalysis.recordFileAccess(repoDir, { kind: 'read', path: 'src/core/engine.ts', toolName: 'read_file' });
    codeAnalysis.recordFileAccess(repoDir, { kind: 'write', path: 'src/core/engine.ts', toolName: 'edit_file' });
    await writeFile(
      path.join(repoDir, 'src/core/engine.ts'),
      'export function computeScore(x: number): number { return x * 3 + 1; }\n',
      'utf8',
    );
    const endTree = await captureWorktreeTreeOid(repoDir);

    // 触发 M5-B 3轮验证链（第3轮 hit auto_rework_cap_reached）以及一轮含未知副作用的门禁
    const ticket1 = `${epic.id.slice(0, 12)}-t1`;
    await qualityGate.evaluatePrePrGate({
      ticketId: ticket1,
      repoKey: repoDir,
      epicId: epic.id,
      nodeId: 't1',
      workspaceRoot: repoDir,
      commands: ['node -e "process.exit(1)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      reworkCap: 3,
    });
    await qualityGate.evaluatePrePrGate({
      ticketId: ticket1,
      repoKey: repoDir,
      epicId: epic.id,
      nodeId: 't1',
      workspaceRoot: repoDir,
      commands: ['node -e "process.exit(1)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      reworkCap: 3,
    });
    const unkGate = await qualityGate.evaluatePrePrGate({
      ticketId: ticket1,
      repoKey: repoDir,
      epicId: epic.id,
      nodeId: 't1',
      workspaceRoot: repoDir,
      commands: ['node -e "process.exit(0)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      reworkCap: 3,
      k3Facts: { status: 'unknown', window: { turnTerminal: false, unresolvedCalls: 1 }, changedFiles: { possible: ['src/core/engine.ts'] } },
    });
    expect(unkGate.stopReason).toBe('auto_rework_cap_reached');
    expect(unkGate.unknownCallReview?.status).toBe('open');

    rolesEpic.epics.recordNodeAttemptFinish(epic.id, 't1', runId1, {
      outcome: 'passed',
      gateRunId: unkGate.id,
      endTreeOid: endTree,
      summary: 'Completed change with Bearer sk-secret-1234567890abcdef',
    });

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-m5', workspaceId: 'main', root: repoDir }],
      codeAnalysis,
      workbenchGraph,
      rolesEpic,
      qualityGate,
      persistUiState: true,
    });
    cleanups.push(() => srv.close());

    // 记录 RunStepStore（含需脱敏字段）
    srv.adapter.recordRunStep({
      runId: runId1,
      sessionId: 'sess-t1-1',
      workspaceRoot: repoDir,
      projectId: 'proj-m5',
      step: {
        kind: 'read',
        callId: 'c-1',
        tool: 'read_file',
        status: 'done',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        error: null,
        path: 'src/core/engine.ts',
      },
    });
    srv.adapter.recordRunStep({
      runId: runId1,
      sessionId: 'sess-t1-1',
      workspaceRoot: repoDir,
      projectId: 'proj-m5',
      step: {
        kind: 'command',
        callId: 'c-2',
        tool: 'bash',
        status: 'done',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        error: null,
        command: { text: 'curl -H "Authorization: Bearer my-secret-token-xyz123"', truncated: false },
        exitCode: 0,
        stdout: null,
        stderr: null,
      },
    });

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-m5', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return r.json() as Promise<{ status: string; value?: T }>;
    };
    const callWrite = async <T>(route: string, input: unknown): Promise<T> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return r.json() as Promise<T>;
    };

    // 验证 executions/steps 分页与 executions/brief
    const page1 = await callPost<{ kind: string; steps: Array<{ kind: string }>; next: number | null }>('executions/steps', {
      ref: { runId: runId1 },
      after: null,
      limit: 1,
    });
    expect(page1.value?.kind).toBe('steps');
    expect(page1.value?.steps).toHaveLength(1);
    expect(page1.value?.next).toBe(1);

    const page2 = await callPost<{ kind: string; steps: Array<{ kind: string }>; next: number | null }>('executions/steps', {
      ref: { runId: runId1 },
      after: page1.value!.next,
      limit: 10,
    });
    expect(page2.value?.steps).toHaveLength(1);
    expect(page2.value?.next).toBeNull();

    const briefRes = await callPost<{ brief: { runId: string; startTreeOid: string; endTreeOid: string; stepsCount: number } }>(
      'executions/brief',
      { runRef: { runId: runId1 } },
    );
    expect(briefRes.status).toBe('ready');
    expect(briefRes.value?.brief.runId).toBe(runId1);
    expect(briefRes.value?.brief.stepsCount).toBe(2);

    // 验证 verification/round 返回多轮 chain.rounds 与 auto_rework_cap_reached 缺口
    const roundRes = await callPost<{
      gaps: Array<{ code: string }>;
      chain: { ordinal: number; rounds: Array<{ ordinal: number; stopReason: string | null }> };
    }>('verification/round', { taskRef: { goalId: epic.id, taskId: 't1' } });
    expect(roundRes.status).toBe('ready');
    expect(roundRes.value?.chain.rounds).toHaveLength(3);
    expect(roundRes.value?.chain.rounds[2]?.stopReason).toBe('auto_rework_cap_reached');
    expect(roundRes.value?.gaps.some((g) => g.code === 'auto_rework_cap_reached')).toBe(true);

    // 验证 unknown-call-reviews/* 与 decisions/queue & decisions/answer 闭环放行
    const listRev = await callPost<{ reviews: Array<{ runId: string; status: string }> }>('unknown-call-reviews/list', {});
    expect(listRev.value?.reviews.some((r) => r.runId === unkGate.id && r.status === 'open')).toBe(true);

    await callWrite('unknown-call-reviews/hold', { runId: unkGate.id, reason: '暂缓检查' });
    const readHeld = await callPost<{ review: { status: string } }>('unknown-call-reviews/read', { runId: unkGate.id });
    expect(readHeld.value?.review.status).toBe('held');
    await callWrite('unknown-call-reviews/release-hold', { runId: unkGate.id });

    const decQ = await callPost<{ waitingAnswer: Array<{ cardKey: string }> }>('decisions/queue', {});
    expect(decQ.value?.waitingAnswer.some((c) => c.cardKey === `unknown-review:${unkGate.id}`)).toBe(true);

    // 放行前必须被 canRelease/evaluateReleaseGate 阻断；通过 decisions/answer 批准并撤除 stop 后放行
    const policy: VerificationPolicy = { requiredDeterministicKeys: ['cmd:checks'], allowHumanApproval: true };
    const blockedBefore = qualityGate.evaluateReleaseGate({
      ticketId: ticket1,
      policy,
      humanApproval: { approvedBy: 'human', approvedAt: new Date().toISOString(), anchor: unkGate.anchor! },
      workspaceRoot: repoDir,
    });
    expect(blockedBefore.allowed).toBe(false);

    await callWrite('decisions/answer', {
      source: { kind: 'goal_cause', key: `unknown-review:${unkGate.id}` },
      selection: { optionId: 'approve' },
      text: '确认仅修改 engine.ts',
    });
    const resolvedRev = await callPost<{ review: { status: string; decision: string } }>('unknown-call-reviews/read', {
      runId: unkGate.id,
    });
    expect(resolvedRev.value?.review.status).toBe('resolved');
    expect(resolvedRev.value?.review.decision).toBe('approve');

    // 验证 traces/export（JSON & JSONL + 密钥脱敏 + git numstat diff + eval metrics + skillCandidates）
    const exportJson = await callPost<{
      epic: { id: string };
      metrics: { totalAttempts: number; readEvents: number; writeEvents: number; unknownCallCount: number; autoReworkCapHitCount: number; totalAddedLines: number };
      attempts: Array<{ diffFiles: Array<{ path: string; added: number; deleted: number }>; summary?: string }>;
      skillCandidates: Array<{ kind: string }>;
    }>('traces/export', { epicId: epic.id, format: 'json' });
    expect(exportJson.status).toBe('ready');
    expect(exportJson.value?.metrics.totalAttempts).toBe(1);
    expect(exportJson.value?.metrics.readEvents).toBeGreaterThanOrEqual(1);
    expect(exportJson.value?.metrics.writeEvents).toBeGreaterThanOrEqual(1);
    expect(exportJson.value?.metrics.unknownCallCount).toBeGreaterThanOrEqual(1);
    expect(exportJson.value?.metrics.autoReworkCapHitCount).toBeGreaterThanOrEqual(1);
    expect(exportJson.value?.attempts[0]?.diffFiles.some((d) => d.path === 'src/core/engine.ts')).toBe(true);
    expect(exportJson.value?.attempts[0]?.summary).not.toContain('sk-secret-1234567890abcdef');
    expect(exportJson.value?.skillCandidates.length).toBeGreaterThanOrEqual(1);

    const exportJsonl = await callPost<{ format: string; content: string }>('traces/export', {
      epicId: epic.id,
      format: 'jsonl',
    });
    expect(exportJsonl.value?.format).toBe('jsonl');
    expect(exportJsonl.value?.content).toContain('[REDACTED]');
    expect(exportJsonl.value?.content).not.toContain('my-secret-token-xyz123');
    expect(exportJsonl.value?.content.trim().split('\n').length).toBeGreaterThanOrEqual(3);

    // 验证 goals/overlap-gates & goals/overlap-release（使用真实调度触发重叠门禁并经 HTTP 放行）
    const overlapEpic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: 'Overlap UI Route Epic',
      mode: 'execute',
      nodes: [
        { id: 'oa', title: 'OA', moduleId: 'core', claimPaths: ['src/core/'] },
        { id: 'ob', title: 'OB', moduleId: 'core', claimPaths: ['src/core/engine.ts'] },
      ],
    });
    await rolesEpic.confirmAndDispatch(overlapEpic.id, { workspaceRoot: repoDir });

    const ogList = await callPost<{
      gates: Array<{ gateId: string; status: string; candidateNodeId: string }>;
    }>('goals/overlap-gates', { goalId: overlapEpic.id });
    expect(ogList.status).toBe('ready');
    expect(ogList.value?.gates).toHaveLength(1);
    expect(ogList.value?.gates[0]?.status).toBe('open');
    expect(ogList.value?.gates[0]?.candidateNodeId).toBe('ob');

    const ogRelease = await callWrite<{ status: string; value: { released: boolean; gate?: { status: string } } }>(
      'goals/overlap-release',
      { goalId: overlapEpic.id, gateId: ogList.value!.gates[0]!.gateId, reason: 'HTTP 人工放行' },
    );
    expect(ogRelease.value.released).toBe(true);
    expect(ogRelease.value.gate?.status).toBe('released');
    expect(rolesEpic.listOverlapGates(overlapEpic.id, repoDir)[0]?.status).toBe('released');

    // 验证 M5 加固：resolve-unknown 严格状态码（400/404/409）、RunStepStore 迁移与坏行容错、多 attempt 去重计数
    const badDecisionRes = await fetch(`${origin}${CORE_API_PREFIX}executions/resolve-unknown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, [PLATFORM_TOKEN_HEADER]: srv.token },
      body: JSON.stringify({ scope, input: { runId: unkGate.id, decision: 'invalid_choice' } }),
    });
    expect(badDecisionRes.status).toBe(400);

    const missingReviewRes = await fetch(`${origin}${CORE_API_PREFIX}executions/resolve-unknown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, [PLATFORM_TOKEN_HEADER]: srv.token },
      body: JSON.stringify({ scope, input: { runId: 'non-existent-run', decision: 'approve' } }),
    });
    expect(missingReviewRes.status).toBe(404);

    const repeatResolveRes = await fetch(`${origin}${CORE_API_PREFIX}executions/resolve-unknown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, [PLATFORM_TOKEN_HEADER]: srv.token },
      body: JSON.stringify({ scope, input: { runId: unkGate.id, decision: 'approve' } }),
    });
    expect(repeatResolveRes.status).toBe(409);

    // 验证 RunStepStore 迁移早到 session 步骤 + JSONL 损坏尾部行容错 + 命令脱敏
    srv.adapter.recordRunStep({
      sessionId: 'sess-early-migrate',
      workspaceRoot: repoDir,
      projectId: 'proj-m5',
      step: {
        kind: 'command',
        callId: 'c-early',
        tool: 'bash',
        status: 'done',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        error: null,
        command: { text: 'export API_KEY=supersecret999', truncated: false },
        exitCode: 0,
        stdout: null,
        stderr: null,
      },
    });
    srv.adapter.bindSessionRun('sess-early-migrate', 'run-migrated-1', repoDir);
    const { appendFile: appendFsFile } = await import('node:fs/promises');
    await appendFsFile(
      path.join(repoDir, '.workbench', 'local', 'run-steps', 'run-migrated-1.jsonl'),
      '{"corrupted_partial_line":\n',
      'utf8',
    );
    const stepsMigrated = await callPost<{ kind: string; steps: Array<{ kind: string; command?: { text: string } }> }>(
      'executions/steps',
      { ref: { runId: 'run-migrated-1' } },
    );
    expect(stepsMigrated.value?.steps).toHaveLength(1);
    expect(stepsMigrated.value?.steps[0]?.command?.text).toContain('[REDACTED]');
    expect(stepsMigrated.value?.steps[0]?.command?.text).not.toContain('supersecret999');

    // 验证多 attempt 节点导出不重复统计 unknownCallCount，且脱敏隐藏绝对 workspaceRoot
    const dedupEpic = rolesEpic.createEpic({
      repoKey: repoDir,
      title: 'Multi Attempt Dedup Epic',
      mode: 'execute',
      nodes: [{ id: 'dn1', title: 'Dedup Node', moduleId: 'core' }],
    });
    rolesEpic.confirmEpic(dedupEpic.id);
    const da1 = rolesEpic.epics.recordNodeAttemptStart(dedupEpic.id, 'dn1', { runId: 'dr1', sessionId: 'ds1', workspaceRoot: repoDir });
    const gUnkDedup = await qualityGate.evaluatePrePrGate({
      ticketId: `${dedupEpic.id.slice(0, 12)}-dn1`,
      repoKey: repoDir,
      epicId: dedupEpic.id,
      nodeId: 'dn1',
      workspaceRoot: repoDir,
      commands: ['node -e "process.exit(0)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      k3Facts: { status: 'unknown', window: { turnTerminal: false } },
    });
    rolesEpic.epics.recordNodeAttemptFinish(dedupEpic.id, 'dn1', da1.run.runId, { outcome: 'retry', gateRunId: gUnkDedup.id });
    const da2 = rolesEpic.epics.recordNodeAttemptStart(dedupEpic.id, 'dn1', { runId: 'dr2', sessionId: 'ds2', workspaceRoot: repoDir });
    rolesEpic.epics.recordNodeAttemptFinish(dedupEpic.id, 'dn1', da2.run.runId, { outcome: 'passed' });

    const dedupExport = await callPost<{
      workspaceRoot: string;
      metrics: { unknownCallCount: number; totalAttempts: number };
    }>('traces/export', { epicId: dedupEpic.id, redactSecrets: false });
    expect(dedupExport.value?.metrics.totalAttempts).toBe(2);
    expect(dedupExport.value?.metrics.unknownCallCount).toBe(1);
    expect(dedupExport.value?.workspaceRoot).toBe(path.basename(repoDir));
  });

  it('lines/archived 返回真实已归档工作线、支持分页翻页并真实标记 withoutArchivedAt 为 unavailable', async () => {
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

    const tOld = '2026-12-01T10:00:00.000Z';
    const tNew = '2026-12-02T10:00:00.000Z';
    rolesEpic.createEpic({
      repoKey: repoDir,
      title: '已归档工作线投影与分页验收',
      mode: 'execute',
      nodes: [
        {
          id: 'done-tie-b',
          title: '同刻已完成任务 B',
          assigneeRole: 'worker',
          status: 'done',
          sessionId: 'sess-arch-b',
          attempts: [
            {
              runId: 'run-arch-b',
              attempt: 1,
              sessionId: 'sess-arch-b',
              startedAt: '2026-12-01T09:00:00.000Z',
              finishedAt: tOld,
              status: 'passed',
            },
          ],
        },
        {
          id: 'done-tie-a',
          title: '同刻已完成任务 A（通过 lineRef 关联）',
          assigneeRole: 'worker',
          status: 'done',
          lineRef: 'line-arch-a',
          attempts: [
            {
              runId: 'run-arch-a',
              attempt: 1,
              startedAt: '2026-12-01T09:10:00.000Z',
              finishedAt: tOld,
              status: 'passed',
            },
          ],
        },
        {
          id: 'done-latest',
          title: '最新已完成任务',
          assigneeRole: 'reviewer',
          status: 'done',
          sessionId: 'sess-arch-latest',
          attempts: [
            {
              runId: 'run-arch-latest',
              attempt: 1,
              sessionId: 'sess-arch-latest',
              startedAt: '2026-12-02T09:00:00.000Z',
              finishedAt: tNew,
              status: 'passed',
            },
          ],
        },
        {
          id: 'active-node',
          title: '仍在运行中的任务',
          assigneeRole: 'worker',
          status: 'active',
          sessionId: 'sess-live-1',
        },
      ],
    });

    const srv = await startStandaloneWorkbenchServer({
      workspaces: [{ projectId: 'proj-arch', workspaceId: 'main', root: repoDir }],
      codeAnalysis,
      workbenchGraph,
      rolesEpic,
      qualityGate,
    });
    cleanups.push(() => srv.close());

    const origin = `http://127.0.0.1:${srv.port}`;
    const scope = { projectId: 'proj-arch', workspaceId: 'main' };
    const callPost = async <T>(route: string, input: unknown): Promise<{ status: string; value?: T }> => {
      const r = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: srv.token },
        body: JSON.stringify({ scope, input }),
      });
      return (await r.json()) as { status: string; value?: T };
    };

    // 1. lines/list 仅包含活跃线（不含已归档线），counts.archived 与真实已归档数量一致
    const listRes = await callPost<{
      rows: Array<{ key: { sessionId: string }; status: { bucket: string } }>;
      counts: { archived: { status: string; value?: number } };
    }>('lines/list', {});
    expect(listRes.status).toBe('ready');
    expect(listRes.value?.rows.some((r) => r.key.sessionId === 'sess-live-1')).toBe(true);
    expect(listRes.value?.rows.every((r) => r.status.bucket !== 'archived')).toBe(true);
    expect(listRes.value?.counts.archived.status).toBe('exact');
    expect(listRes.value?.counts.archived.value).toBe(3);

    // 2. lines/archived 返回全部已归档线（按 lastActivityAt 降序、同刻按 sessionId 升序），且不包含活跃线
    const allArchivedRes = await callPost<{
      rows: Array<{ key: { sessionId: string }; status: { bucket: string; archivedTag: string | null } }>;
      nextCursor: string | null;
      withoutArchivedAt: { status: string; reason?: string; value?: number };
    }>('lines/archived', {});
    expect(allArchivedRes.status).toBe('ready');
    expect(allArchivedRes.value?.rows.map((r) => r.key.sessionId)).toEqual([
      'sess-arch-latest',
      'line-arch-a',
      'sess-arch-b',
    ]);
    expect(allArchivedRes.value?.rows.every((r) => r.status.bucket === 'archived' && r.status.archivedTag === 'done')).toBe(true);
    expect(allArchivedRes.value?.nextCursor).toBeNull();
    expect(allArchivedRes.value?.withoutArchivedAt.status).toBe('unavailable');
    expect(allArchivedRes.value?.withoutArchivedAt.value).toBeUndefined();
    expect(allArchivedRes.value?.withoutArchivedAt.reason).toContain('尚未接入');

    // 3. 验证 page: { limit: 1 } -> nextCursor 逐页翻页取回剩余项，以及非法游标容错按 0 处理
    const page1 = await callPost<{
      rows: Array<{ key: { sessionId: string } }>;
      nextCursor: string | null;
      withoutArchivedAt: { status: string };
    }>('lines/archived', { page: { limit: 1 } });
    expect(page1.value?.rows.map((r) => r.key.sessionId)).toEqual(['sess-arch-latest']);
    expect(page1.value?.nextCursor).toBe('1');
    expect(page1.value?.withoutArchivedAt.status).toBe('unavailable');

    const page2 = await callPost<{
      rows: Array<{ key: { sessionId: string } }>;
      nextCursor: string | null;
    }>('lines/archived', { page: { limit: 1, cursor: page1.value!.nextCursor } });
    expect(page2.value?.rows.map((r) => r.key.sessionId)).toEqual(['line-arch-a']);
    expect(page2.value?.nextCursor).toBe('2');

    const page3 = await callPost<{
      rows: Array<{ key: { sessionId: string } }>;
      nextCursor: string | null;
    }>('lines/archived', { page: { limit: 1, cursor: page2.value!.nextCursor } });
    expect(page3.value?.rows.map((r) => r.key.sessionId)).toEqual(['sess-arch-b']);
    expect(page3.value?.nextCursor).toBeNull();

    const invalidCursorPage = await callPost<{
      rows: Array<{ key: { sessionId: string } }>;
      nextCursor: string | null;
    }>('lines/archived', { page: { limit: 1, cursor: 'invalid-offset' } });
    expect(invalidCursorPage.value?.rows.map((r) => r.key.sessionId)).toEqual(['sess-arch-latest']);
    expect(invalidCursorPage.value?.nextCursor).toBe('1');
  });

  it('serves live goals, worklines and architecture after Cordis providers start or reload', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'workbench-ui-lifecycle-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(path.join(root, 'index.html'), PLATFORM_TOKEN_PLACEHOLDER);

    const server = createServer();
    const cordis = new Context();
    cordis.provide('webServer', {
      register: ({ handler }: { handler: RequestListener }) => {
        server.on('request', handler);
        return () => { server.off('request', handler); };
      },
    });
    const publish = vi.spyOn(workbenchUiPlugin.WorkbenchChangeFeed.prototype, 'publish');
    cleanups.push(async () => { publish.mockRestore(); });
    const ui = await cordis.plugin(workbenchUiPlugin, {
      defaultWorkspaceRoot: root, publicDir: root, persistUiState: false,
    });
    cleanups.push(async () => { await ui.dispose(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
    const origin = `http://127.0.0.1:${address.port}`;
    const entry = await fetch(`${origin}/workbench/`);
    expect(entry.status).toBe(200);
    const token = await entry.text();
    const post = async (route: string, status = 200) => {
      const response = await fetch(`${origin}${CORE_API_PREFIX}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLATFORM_TOKEN_HEADER]: token },
        body: JSON.stringify({ scope: { projectId: 'default', workspaceId: 'main' }, input: {} }),
      });
      expect(response.status).toBe(status);
      return response.json();
    };

    expect(await post('goals/list')).toMatchObject({ value: { goals: [] } });
    await post('architecture/read', 404);

    for (const id of ['late', 'reloaded']) {
      publish.mockClear();
      const sessionId = `session-${id}`;
      const at = '2026-12-01T00:00:00.000Z';
      const epic = {
        id, title: id, repoKey: root, status: 'active', createdAt: at, updatedAt: at,
        nodes: [{ id: 'task', title: 'Running task', status: 'active', assigneeRole: 'worker', sessionId }],
      };
      const off = vi.fn();
      const onEpicEvent = vi.fn(() => off);
      const removeRoles = cordis.provide('rolesEpic', {
        listEpics: (key: string) => key === root ? [epic] : [],
        getEpic: (key: string) => key === epic.id ? epic : undefined,
        onEpicEvent,
      });
      const removeGraph = cordis.provide('workbenchGraph', {
        loadArchitecture: async () => ({
          status: 'ready',
          adopted: { modules: [{ id, paths: ['src/'] }], dependencies: [], containment: [], requireDag: true },
        }),
      });
      try {
        await vi.waitFor(() => {
          expect(onEpicEvent).toHaveBeenCalledTimes(1);
          expect(publish).toHaveBeenCalledWith('default', ['goals', 'tasks', 'executions']);
          expect(publish).toHaveBeenCalledWith('default', ['architecture', 'other']);
        });
        expect(await post('goals/list')).toMatchObject({ status: 'ready', value: { goals: [{ ref: { goalId: id } }] } });
        const lines = await post('lines/list');
        expect(lines.value.rows).toContainEqual(expect.objectContaining({
          key: { projectId: 'default', sessionId }, status: expect.objectContaining({ bucket: 'working' }),
        }));
        expect(await post('architecture/read')).toMatchObject({
          status: 'ready', value: { catalog: { catalog: { modules: [{ ref: { moduleId: id } }] } } },
        });
      } finally {
        await removeRoles();
        await removeGraph();
      }
      expect(off).toHaveBeenCalledTimes(1);
    }
  });
});
