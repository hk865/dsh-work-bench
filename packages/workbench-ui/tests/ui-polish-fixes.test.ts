/**
 * D05 + D07 UI 修复回归测试。
 *
 * 1. D05（Settings 自适应单位）：`formatTokenUnit` 的万/亿换算，以及用 `react-dom/server` 的
 *    `renderToStaticMarkup` 真实渲染 `TokenBlockView` 后断言输出文本（不在测试里手工拼字符串自测）；
 *    同时覆盖“309 位全 9 -> Number(...) === Infinity”导致的 `Infinity 亿` 风险。
 * 2. D07（favicon 404 消除）：入口 HTML 的内联 SVG 图标；默认/自定义 `routePrefix` 下
 *    `/favicon.ico` 的 200（GET/HEAD）与 405（POST/PUT）；未知路径仍按原契约 404。
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import { WorkbenchHostAdapter } from '@dsh-workbench/workbench-server/adapter';
import { mapEpicToDisplayPhase, MAX_READ_FILE_BYTES } from '@dsh-workbench/workbench-server/adapter/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  formatTokenUnit,
  TokenBlock,
  TokenBlockView,
  tokenBudgetHintOf,
  tokenBudgetRefusalOf,
  tokenBudgetSubmitOf,
} from '../src/web/pages/Settings/LimitsSection.js';
import { ApiProvider } from '../src/web/api/hooks.js';
import { createApiRuntime } from '../src/web/api/runtime.js';
import type { SettingsData } from '../src/web/view-model/settings.js';
import { startStandaloneWorkbenchServer, WORKBENCH_FAVICON_SVG } from '../src/index.js';

const FAVICON_DATA_PREFIX = 'data:image/svg+xml,';
const TOKEN_BUDGET = { saved: null, effective: 200_000, max: 2_000_000 } as const;
const IDLE_WRITE = { busy: false, pending: null, saved: '', error: '' };

type TokenBlockProps = Parameters<typeof TokenBlockView>[0];

/** 用与页面相同的 `TokenBlockView` 真实渲染一次，避免测试复制页面文案。 */
function renderTokenBlock(overrides: Partial<TokenBlockProps> = {}): string {
  return renderToStaticMarkup(createElement(TokenBlockView, {
    budget: TOKEN_BUDGET,
    raw: '',
    refusal: '',
    busy: false,
    error: '',
    saved: IDLE_WRITE,
    onInput: () => undefined,
    onSave: () => undefined,
    onRetry: () => undefined,
    ...overrides,
  }));
}

describe('D05 Settings 的令牌数自适应单位', () => {
  it('不足一万时按整数串显示', () => {
    expect(formatTokenUnit(0)).toBe('0');
    expect(formatTokenUnit(5000)).toBe('5000');
    expect(formatTokenUnit(9500)).toBe('9500');
    expect(formatTokenUnit(9999)).toBe('9999');
  });

  it('一万到一亿之间用“万”，最多两位小数并去掉尾零', () => {
    expect(formatTokenUnit(10_000)).toBe('1 万');
    expect(formatTokenUnit(15_000)).toBe('1.5 万');
    expect(formatTokenUnit(20_000)).toBe('2 万');
    expect(formatTokenUnit(200_000)).toBe('20 万');
    expect(formatTokenUnit(2_000_000)).toBe('200 万');
    expect(formatTokenUnit(12_345)).toBe('1.23 万');
  });

  it('一亿及以上用“亿”，非有限数不再渲染成 Infinity 亿', () => {
    expect(formatTokenUnit(100_000_000)).toBe('1 亿');
    expect(formatTokenUnit(300_000_000)).toBe('3 亿');
    expect(formatTokenUnit(450_000_000)).toBe('4.5 亿');
    expect(formatTokenUnit(123_456_789)).toBe('1.23 亿');
    expect(formatTokenUnit(200_000)).not.toContain('亿');
    expect(formatTokenUnit(2_000_000)).not.toContain('亿');
    expect(formatTokenUnit(200_000)).not.toBe('0.02 亿');
    expect(formatTokenUnit(2_000_000)).not.toBe('0.02 亿');
    /* 309 位全 9 会 Number(...) === Infinity：必须被拦截，不能出现 Infinity 亿。 */
    const huge = Number('9'.repeat(309));
    expect(huge).toBe(Number.POSITIVE_INFINITY);
    expect(formatTokenUnit(huge)).not.toContain('Infinity');
    expect(formatTokenUnit(huge)).not.toContain('亿');
  });

  it('renderToStaticMarkup：默认态渲染出 20 万（默认）与 1 到 200 万 的整数；清空就回默认', () => {
    const html = renderTokenBlock();
    expect(html).toContain('20 万（默认）');
    expect(html).toContain('1 到 200 万 的整数；清空就回默认');
    expect(html).toContain('value=""');
    expect(html).toContain('placeholder="200000"');
  });

  it('renderToStaticMarkup：真实 TokenBlock 状态组件在 ApiProvider 下也渲染出默认态', () => {
    const runtime = createApiRuntime({
      token: 'test-token',
      fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const html = renderToStaticMarkup(createElement(ApiProvider, { runtime },
      createElement(TokenBlock, { data: { tokenBudget: TOKEN_BUDGET } as unknown as SettingsData })));
    expect(html).toContain('20 万（默认）');
    expect(html).toContain('1 到 200 万 的整数；清空就回默认');
  });

  it('renderToStaticMarkup：真实校验函数生成的拒绝句出现在渲染结果里', () => {
    const raw = '2000001';
    const refusal = tokenBudgetRefusalOf(raw, TOKEN_BUDGET.max);
    expect(refusal).toBe('要 1 到 2000000（200 万）之间的整数');
    const html = renderTokenBlock({ raw, refusal: refusal ?? '' });
    expect(html).toContain('要 1 到 2000000（200 万）之间的整数');
    expect(html).toContain('is-bad');
  });

  it('renderToStaticMarkup：超大超限输入不出 Infinity 亿，字段提示最多 200 万', () => {
    const raw = '9'.repeat(309);
    const refusal = tokenBudgetRefusalOf(raw, TOKEN_BUDGET.max);
    expect(refusal).not.toBeNull();
    const html = renderTokenBlock({ raw, refusal: refusal ?? '' });
    expect(html).not.toContain('Infinity');
    expect(html).not.toContain('Infinity 亿');
    expect(html).toContain('超出上限，最多 200 万');
    expect(html).toContain(tokenBudgetHintOf(raw, TOKEN_BUDGET.max));
  });

  it('提示与拒绝函数本身也不产生 Infinity 亿', () => {
    const raw = '9'.repeat(309);
    expect(tokenBudgetHintOf('', TOKEN_BUDGET.max)).toBe('1 到 200 万 的整数；清空就回默认');
    expect(tokenBudgetHintOf('200000', TOKEN_BUDGET.max)).toBe('= 20 万');
    expect(tokenBudgetHintOf(raw, TOKEN_BUDGET.max)).toBe('超出上限，最多 200 万');
    expect(tokenBudgetRefusalOf('', TOKEN_BUDGET.max)).toBeNull();
    expect(tokenBudgetRefusalOf('200000', TOKEN_BUDGET.max)).toBeNull();
    expect(tokenBudgetRefusalOf('abc', TOKEN_BUDGET.max)).toContain('要 1 到 2000000（200 万）');
  });

  it('仅含逗号和空白的输入与清空回默认同义，绝不提交 workRunTokenBudget: 0', () => {
    const commaOnly = ' , ';
    expect(tokenBudgetHintOf(commaOnly, TOKEN_BUDGET.max)).toBe('1 到 200 万 的整数；清空就回默认');
    expect(tokenBudgetSubmitOf(commaOnly, TOKEN_BUDGET.max)).toEqual({
      ok: true,
      payload: { workRunTokenBudget: null },
    });
    expect(tokenBudgetSubmitOf(' 200,000 ', TOKEN_BUDGET.max)).toEqual({
      ok: true,
      payload: { workRunTokenBudget: 200_000 },
    });
    const htmlWithSaved = renderTokenBlock({
      budget: { saved: 200_000, effective: 200_000, max: 2_000_000 },
      raw: commaOnly,
    });
    expect(htmlWithSaved).toContain('清空就回默认');
    expect(htmlWithSaved).not.toContain('disabled=""');
  });
});

describe('执行详情、历史文件与并行分支阶段', () => {
  const scope = { projectId: 'project-a', workspaceId: 'workspace-b' };
  const first = { runId: 'run-task-first', attempt: 1, status: 'failed', sessionId: null,
    startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T01:00:00Z' } as const;
  const second = { runId: 'run-task-second', attempt: 2, status: 'running', sessionId: null,
    startedAt: '2026-01-02T00:00:00Z', finishedAt: null } as const;
  const epic: EpicRecord = {
    id: 'goal-a', repoKey: scope.projectId, rootTicketId: null, title: '并行探索',
    status: 'active', mode: 'execute', revision: 4, contracts: [],
    createdAt: first.startedAt, updatedAt: second.startedAt,
    nodes: [
      { id: 'task', title: '分支 A', status: 'failed', dependsOn: [], ticketId: null },
      { id: 'task-b', title: '分支 B', status: 'active', dependsOn: [], ticketId: null, attempts: [first, second] },
    ],
  };

  it('已完成目标在用户确认后保存交付确认时间，并拒绝重复确认', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-delivery-'));
    try {
      const completed: EpicRecord = { ...epic, status: 'done' };
      const adapter = new WorkbenchHostAdapter({
        workspaces: [{ ...scope, root }],
        rolesEpic: { getEpic: () => completed } as RolesEpicService,
        persistUiState: true,
      });
      const goalRef = { goalId: completed.id };
      const delivery = () => adapter.handleCorePost('goals/delivery', { scope, input: { goalRef } });
      await expect(delivery()).resolves.toMatchObject({
        httpStatus: 200, body: { status: 'ready', value: { acceptance: null } },
      });

      const result = await adapter.handleCorePost('goals/accept-delivery', { scope, input: { goalRef } });
      expect(result).toMatchObject({
        httpStatus: 200, body: { status: 'committed', value: { accepted: true, acceptedAt: expect.any(String) } },
      });
      const { acceptedAt } = (result.body as { value: { acceptedAt: string } }).value;
      await expect(delivery()).resolves.toMatchObject({
        httpStatus: 200, body: { status: 'ready', value: { acceptance: { kind: 'accepted', acceptedAt } } },
      });
      const state = JSON.parse(await readFile(join(root, '.workbench', 'local', 'ui-state.json'), 'utf8'));
      expect(state.answeredCards).toContainEqual([
        `delivery-accepted:${completed.id}`, { optionId: 'accept_delivery', text: '', respondedAt: acceptedAt },
      ]);
      await expect(adapter.handleCorePost('goals/accept-delivery', { scope, input: goalRef })).resolves.toMatchObject({
        httpStatus: 400, body: { status: 'rejected', code: 'invalid', reason: 'the delivery was already accepted' },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('executions/history 返回历史记录字段并按运行引用筛选', async () => {
    const adapter = new WorkbenchHostAdapter({
      workspaces: [{ ...scope, root: tmpdir() }],
      rolesEpic: { listEpics: () => [epic] } as RolesEpicService,
    });
    const history = (input: Record<string, unknown>) => adapter.handleCorePost('executions/history', { scope, input });
    await expect(history({})).resolves.toMatchObject({ body: { value: { items: [
      { runRef: { runId: first.runId }, recordedAt: first.finishedAt, kind: 'run_failed' },
      { runRef: { runId: second.runId }, recordedAt: second.startedAt, kind: 'run_started' },
    ] } } });
    await expect(history({ runRef: { runId: second.runId } })).resolves.toMatchObject({ body: { value: { items: [{
      runRef: { runId: second.runId },
      recordId: `rec-${second.runId}-${second.attempt}`,
      recordedAt: second.startedAt,
      source: { position: second.attempt },
      body: { encoding: 'utf8', text: '分支 B (running)' },
    }] } } });
  });

  it('executions/read 按 runId 读取对应尝试及工作区与计划，旧引用回退到最近尝试', async () => {
    const adapter = new WorkbenchHostAdapter({
      workspaces: [{ ...scope, root: tmpdir() }],
      rolesEpic: { getEpic: () => epic } as RolesEpicService,
    });
    const readRun = (runId: string) => adapter.handleCorePost('executions/read', {
      scope, input: { aggregateType: 'Run', projectId: scope.projectId, goalId: epic.id, runId },
    });
    await expect(readRun(first.runId)).resolves.toMatchObject({ httpStatus: 200, body: { value: {
      attempt: { startedAt: first.startedAt, endedAt: first.finishedAt },
      plan: { planId: 'plan-goal-a', planRevision: 4 },
      run: {
        task: { taskId: 'task-b' }, workspaceSnapshot: { workspaceId: scope.workspaceId },
        plan: { planId: 'plan-goal-a', planRevision: 4 }, controlState: null,
        startedAt: first.startedAt, endedAt: first.finishedAt, outcome: 'failed',
      },
    } } });
    await expect(readRun(second.runId)).resolves.toMatchObject({ body: { value: { run: {
      startedAt: second.startedAt, endedAt: null, outcome: null,
    } } } });
    const legacy = { ...epic, nodes: epic.nodes.slice(1) };
    const legacyAdapter = new WorkbenchHostAdapter({ workspaces: [{ ...scope, root: tmpdir() }],
      rolesEpic: { getEpic: () => legacy } as RolesEpicService });
    await expect(legacyAdapter.handleCorePost('executions/read', {
      scope, input: { goalId: epic.id, runId: 'run-goal-a-task-b-2' },
    })).resolves.toMatchObject({ body: { value: { run: { startedAt: second.startedAt, endedAt: null, outcome: null } } } });
  });

  it('files/read 分别读取 HEAD 和工作树，按版本报告缺失、非法和不支持的文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-file-versions-'));
    try {
      const git = promisify(execFile);
      await git('git', ['init'], { cwd: root });
      await writeFile(join(root, 'tracked.txt'), '已提交');
      await writeFile(join(root, 'binary'), Buffer.from([65, 0, 66]));
      await writeFile(join(root, 'large'), Buffer.alloc(MAX_READ_FILE_BYTES + 65537, 65));
      await git('git', ['add', 'tracked.txt', 'binary', 'large'], { cwd: root });
      await git('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-m', 'snapshot'], { cwd: root });
      await writeFile(join(root, 'tracked.txt'), '工作树');
      await writeFile(join(root, 'untracked.txt'), '未跟踪');
      const adapter = new WorkbenchHostAdapter({ workspaces: [{ ...scope, root }] });
      const read = (path: string, version: { kind: string; commit?: string }) =>
        adapter.handleCorePost('files/read', { scope, input: { path, version } });
      const head = { kind: 'git', commit: 'HEAD' };
      await expect(read('tracked.txt', head)).resolves.toMatchObject({ httpStatus: 200, body: { value: {
        path: 'tracked.txt', content: '已提交', bytes: Buffer.byteLength('已提交'),
      } } });
      await expect(read('tracked.txt', { kind: 'working_tree' })).resolves.toMatchObject({
        httpStatus: 200, body: { value: { content: '工作树' } },
      });
      await expect(read('untracked.txt', head)).resolves.toMatchObject({ httpStatus: 404, body: { code: 'not_found' } });
      for (const path of ['dir/../tracked.txt', '/tracked.txt', 'dir\\file', 'a\0b', './.git/config']) {
        await expect(read(path, head)).resolves.toMatchObject({ httpStatus: 403, body: { code: 'forbidden' } });
      }
      for (const path of ['binary', 'large']) {
        await expect(read(path, head)).resolves.toMatchObject({ httpStatus: 400, body: { code: 'unsupported' } });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('失败分支保留现场，其余分支可运行时仍显示 RUNNING', () => {
    for (const status of ['active', 'ready', 'done'] as const) {
      const nodes = epic.nodes.map((node) => node.id === 'task-b' ? { ...node, status } : node);
      expect(mapEpicToDisplayPhase({ ...epic, nodes }, [])).toBe(status === 'done' ? 'FAILED' : 'RUNNING');
    }
  });
});

describe('D07 favicon 不再返回 404', () => {
  it('入口 HTML 的 head 内联了 SVG data URI 图标，且与路由下发的 SVG 相同', async () => {
    const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
    expect(html).toContain('<link rel="icon"');
    expect(html).toContain('type="image/svg+xml"');
    const matched = /href="(data:image\/svg\+xml,[^"]+)"/.exec(html);
    expect(matched).not.toBeNull();
    const dataUri = matched?.[1] ?? '';
    expect(dataUri.startsWith(FAVICON_DATA_PREFIX)).toBe(true);
    const encoded = dataUri.slice(FAVICON_DATA_PREFIX.length);
    expect(decodeURIComponent(encoded)).toBe(WORKBENCH_FAVICON_SVG);
  });

  it('/workbench/favicon.ico 与站点根 /favicon.ico 都返回 200 image/svg+xml（GET 与 HEAD）', async () => {
    const srv = await startStandaloneWorkbenchServer({});
    try {
      const urls = [`${srv.url}favicon.ico`, `http://127.0.0.1:${String(srv.port)}/favicon.ico`];
      for (const url of urls) {
        const get = await fetch(url);
        expect(get.status).toBe(200);
        expect(get.headers.get('content-type')).toContain('image/svg+xml');
        expect(get.headers.get('cache-control')).toBe('public, max-age=3600');
        expect(await get.text()).toBe(WORKBENCH_FAVICON_SVG);

        const head = await fetch(url, { method: 'HEAD' });
        expect(head.status).toBe(200);
        expect(head.headers.get('content-type')).toContain('image/svg+xml');
      }
    } finally {
      await srv.close();
    }
  });

  it('站点根 /favicon.ico 与 /workbench/favicon.ico 的 POST/PUT 都返回 405（非 200/404）', async () => {
    const srv = await startStandaloneWorkbenchServer({});
    try {
      const root = `http://127.0.0.1:${String(srv.port)}/favicon.ico`;
      for (const url of [`${srv.url}favicon.ico`, root]) {
        for (const method of ['POST', 'PUT'] as const) {
          const res = await fetch(url, { method });
          expect(res.status, `${method} ${url}`).toBe(405);
        }
      }
    } finally {
      await srv.close();
    }
  });

  it('自定义 routePrefix /custom：前缀内外 favicon 都是 200，未知路径仍是 404', async () => {
    const srv = await startStandaloneWorkbenchServer({ routePrefix: '/custom' });
    try {
      const origin = `http://127.0.0.1:${String(srv.port)}`;
      for (const path of ['/custom/favicon.ico', '/favicon.ico']) {
        const res = await fetch(origin + path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('content-type')).toContain('image/svg+xml');
        expect(await res.text()).toBe(WORKBENCH_FAVICON_SVG);
      }
      const entry = await fetch(origin + '/custom/');
      expect(entry.status).toBe(200);
      expect(entry.headers.get('content-type')).toContain('text/html');
      expect(await entry.text()).toContain('<link rel="icon"');

      const unknown = await fetch(origin + '/custom/nope');
      expect(unknown.status).toBe(404);
      expect(((await unknown.json()) as { reason?: string }).reason).toContain('未知工作台路径');

      const outside = await fetch(origin + '/other/x');
      expect(outside.status).toBe(404);
      expect(((await outside.json()) as { reason?: string }).reason).toContain('/custom 前缀内');
    } finally {
      await srv.close();
    }
  });

  it('routePrefix 配成 /favicon.ico 时行为安全：前缀根仍按工作台入口处理，子路径 favicon 正常', async () => {
    const srv = await startStandaloneWorkbenchServer({ routePrefix: '/favicon.ico' });
    try {
      const origin = `http://127.0.0.1:${String(srv.port)}`;
      /* 用户显式把工作台挂到该路径：入口优先，返回入口 HTML 而不是静态图标。 */
      const entry = await fetch(origin + '/favicon.ico');
      expect(entry.status).toBe(200);
      expect(entry.headers.get('content-type')).toContain('text/html');
      expect(await entry.text()).toContain('<link rel="icon"');

      const icon = await fetch(origin + '/favicon.ico/favicon.ico');
      expect(icon.status).toBe(200);
      expect(icon.headers.get('content-type')).toContain('image/svg+xml');

      const post = await fetch(origin + '/favicon.ico', { method: 'POST' });
      expect(post.status).toBe(405);
    } finally {
      await srv.close();
    }
  });

  it('入口 HTML 带 favicon 链接，未知工作台路径与前缀外路径仍是 404', async () => {
    const srv = await startStandaloneWorkbenchServer({});
    try {
      const origin = `http://127.0.0.1:${String(srv.port)}`;
      const entry = await fetch(`${origin}/workbench/`);
      expect(entry.status).toBe(200);
      expect(await entry.text()).toContain('<link rel="icon"');

      const unknown = await fetch(`${origin}/workbench/unknown`);
      expect(unknown.status).toBe(404);
      const unknownBody = (await unknown.json()) as { reason?: string };
      expect(unknownBody.reason).toContain('未知工作台路径');

      const outside = await fetch(`${origin}/other-path`);
      expect(outside.status).toBe(404);
      const outsideBody = (await outside.json()) as { reason?: string };
      expect(outsideBody.reason).toContain('路径不在 /workbench 前缀内');
    } finally {
      await srv.close();
    }
  });
});
