import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import * as codeAnalysisPlugin from '@dsh-workbench/code-analysis';
import * as workbenchGraphPlugin from '@dsh-workbench/workbench-graph';
import { wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import * as rolesEpicPlugin from '../src/index.js';
import {
  EpicDagService,
  READONLY_ASK_TOOLS,
  WORKBENCH_ROLE_PRESETS,
  WORKBENCH_ROLE_SKILLS,
  askReadOnly,
  interveneSafepoint,
  registerWorkbenchPresets,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

describe('@dsh-workbench/roles-epic', () => {
  it('enforces 6-9 tool budget on all 4 presets and hides .workbench/ on Reviewer', async () => {
    expect(WORKBENCH_ROLE_PRESETS).toHaveLength(4);
    expect(WORKBENCH_ROLE_PRESETS.map(p => [p.id, p.order])).toEqual([
      ['dsh-workbench-secretary', 92],
      ['dsh-workbench-advisor', 93],
      ['dsh-workbench-scribe', 94],
      ['dsh-workbench-reviewer', 95],
    ]);

    for (const preset of WORKBENCH_ROLE_PRESETS) {
      expect(preset.allowTools.length).toBeGreaterThanOrEqual(6);
      expect(preset.allowTools.length).toBeLessThanOrEqual(9);
      expect(preset.allowTools.length).toBeLessThanOrEqual(15);
    }

    const reviewer = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-reviewer')!;
    expect(reviewer.hideKnowledgeDir).toBe(true);
    expect(reviewer.allowTools).not.toContain('graph_look');
    expect(reviewer.allowTools).not.toContain('graph_find');
    expect(reviewer.defaultContextSlices).toEqual([]);
    expect(reviewer.communicationPolicy.canRequestHumanDecision).toBe(false);
    expect(reviewer.communicationPolicy.notifyChannel).toBe('folded_notify');
    expect(reviewer.systemPromptRole).toContain('.workbench/');

    // 书记应保有完整的 9 项工具（含按需巡检与全量替换维护工具）及对应 SKILL 指引。
    const scribe = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-scribe')!;
    expect(scribe.allowTools).toHaveLength(9);
    expect(scribe.allowTools).toContain('graph_lint');
    expect(scribe.allowTools).toContain('graph_maintain');
    const scribeSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe');
    expect(scribeSkill?.content).toContain('graph_lint');
    expect(scribeSkill?.content).toContain('graph_maintain');

    for (const nonRevId of ['dsh-workbench-secretary', 'dsh-workbench-advisor', 'dsh-workbench-scribe']) {
      const p = WORKBENCH_ROLE_PRESETS.find(x => x.id === nonRevId)!;
      expect(p.communicationPolicy.canRequestHumanDecision).toBe(true);
      expect(p.communicationPolicy.notifyChannel).toBe('decide');
      expect(p.defaultContextSlices.length).toBeGreaterThan(0);
    }

    const registeredDefs: Array<{ id: string; allowTools?: readonly string[] }> = [];
    const registerFn = vi.fn(async (def: { id: string; allowTools?: readonly string[] }) => {
      registeredDefs.push(def);
      return async () => undefined;
    });
    const res = await registerWorkbenchPresets({
      get: key => (key === 'agentPresets' ? { register: registerFn } : undefined),
    });
    expect(res.skipped).toBe(false);
    expect(res.registered).toHaveLength(4);
    expect(registeredDefs.map(d => d.id)).toEqual(WORKBENCH_ROLE_PRESETS.map(p => p.id));
    await res.dispose();
  });

  it('rejects cycles and missing dependencies, and progresses plan_only -> confirm -> getReadyNodes -> done in :memory: SQLite', () => {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    const svc = new EpicDagService(store);

    try {
      expect(() =>
        svc.createEpic({
          repoKey: 'repo-1',
          title: 'Missing dep epic',
          nodes: [{ id: 'a', title: 'Task A', dependsOn: ['missing'] }],
        }),
      ).toThrow(/missing node/);

      expect(() =>
        svc.createEpic({
          repoKey: 'repo-1',
          title: 'Cyclic epic',
          nodes: [
            { id: 'a', title: 'Task A', dependsOn: ['b'] },
            { id: 'b', title: 'Task B', dependsOn: ['a'] },
          ],
        }),
      ).toThrow(/cycle/);

      const epic = svc.createEpic({
        repoKey: 'repo-1',
        title: 'Multi-module feature',
        contracts: [{ id: 'c1', moduleId: 'core', summary: 'Export compute()', paths: ['src/core'] }],
        nodes: [
          { id: 'schema', title: 'Define schema' },
          { id: 'impl', title: 'Implement core', dependsOn: ['schema'] },
          { id: 'ui', title: 'Wire UI', dependsOn: ['impl'] },
        ],
      });

      expect(epic.mode).toBe('plan_only');
      expect(epic.status).toBe('awaiting_confirm');

      const confirmed = svc.confirmEpic(epic.id);
      expect(confirmed.status).toBe('active');
      expect(confirmed.mode).toBe('execute');

      expect(svc.getRunnableNodes(epic.id).map(n => n.id)).toEqual(['schema']);
      expect(svc.getReadyNodes(epic.id).map(n => n.id)).toEqual(['schema']);

      svc.updateNodeStatus(epic.id, 'schema', 'done', 't-1');
      expect(svc.getRunnableNodes(epic.id).map(n => n.id)).toEqual(['impl']);

      svc.updateNodeStatus(epic.id, 'impl', 'done', 't-2');
      expect(svc.getReadyNodes(epic.id).map(n => n.id)).toEqual(['ui']);

      const completed = svc.updateNodeStatus(epic.id, 'ui', 'done', 't-3');
      expect(completed.status).toBe('done');
      expect(svc.getReadyNodes(epic.id)).toEqual([]);
      expect(svc.listEpics('repo-1')).toHaveLength(1);

      const cancelled = svc.createEpic({
        repoKey: 'repo-1',
        title: 'Cancelable epic',
        nodes: [{ id: 'n1', title: 'Only node' }],
      });
      expect(svc.cancelEpic(cancelled.id).status).toBe('cancelled');
      expect(svc.getReadyNodes(cancelled.id)).toEqual([]);
    } finally {
      svc.close();
      db.close();
    }
  });

  it('forks read-only session via askReadOnly and falls back cleanly when sessions is unavailable', async () => {
    const unavailable = await askReadOnly(
      { get: () => undefined },
      { sessionId: 'sess-1', question: 'How does auth work?' },
    );
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.allowedTools).toEqual([...READONLY_ASK_TOOLS]);

    const restrictSpy = vi.fn();
    const contextSpy = vi.fn();
    const forkSpy = vi.fn(() => ({
      id: 'sess-1-fork',
      ctx: {
        tools: { restrict: restrictSpy },
        systemPrompt: { context: contextSpy },
      },
    }));

    const res = await askReadOnly(
      { get: key => (key === 'sessions' ? { fork: forkSpy } : undefined) },
      { sessionId: 'sess-1', seq: 4, question: 'Why is token cached?', workspaceRoot: '/tmp/repo' },
    );

    expect(res.status).toBe('ready');
    expect(res.childSessionId).toBe('sess-1-fork');
    expect(res.restricted).toBe(true);
    expect(res.contextInjected).toBe(true);
    expect(forkSpy).toHaveBeenCalledWith('sess-1', 4);
    expect(restrictSpy).toHaveBeenCalledWith({ allow: [...READONLY_ASK_TOOLS] });
    expect(contextSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'dsh-workbench-ask-readonly',
      }),
    );

    // 若派生会话无法绑定 tools.restrict，必须 Fail-Closed 回收分叉会话并禁止返回 childSessionId。
    const closeSpy = vi.fn(async () => undefined);
    const unrestrictedRes = await askReadOnly(
      {
        get: key =>
          key === 'sessions'
            ? {
                fork: () => ({ id: 'sess-writable-fork', ctx: {} }),
                close: closeSpy,
              }
            : undefined,
      },
      { sessionId: 'sess-1', question: 'Writable fork test' },
    );
    expect(unrestrictedRes.status).toBe('unrestricted');
    expect(unrestrictedRes.childSessionId).toBeUndefined();
    expect(unrestrictedRes.restricted).toBe(false);
    expect(closeSpy).toHaveBeenCalledWith('sess-writable-fork');
  });

  it('cancels active agent at safepoint and steers via sessionController.prompt', async () => {
    const cancelSpy = vi.fn();
    const promptSpy = vi.fn(async () => ({ accepted: true }));

    const res = await interveneSafepoint(
      {
        get: key => {
          if (key === 'agents') return { get: (id: string) => (id === 'worker-1' ? { cancel: cancelSpy } : undefined) };
          if (key === 'sessionController') return { prompt: promptSpy };
          return undefined;
        },
      },
      { agentId: 'worker-1', instruction: 'Switch to OAuth PKCE flow.' },
    );

    expect(res).toMatchObject({
      status: 'dispatched',
      agentId: 'worker-1',
      instruction: 'Switch to OAuth PKCE flow.',
      canceled: true,
      steered: true,
      safepointReached: false,
      k3Status: 'pending',
      requiresK3Check: true,
      supervisorNotified: 'not_configured',
    });
    expect(cancelSpy).toHaveBeenCalledWith('user_intervene', { keepInbox: true });
    expect(promptSpy).toHaveBeenCalledWith('worker-1', 'Switch to OAuth PKCE flow.', 'steer');

    // 验证上级通知成功与失败两种情况：通知异常不应影响 dispatched 状态或重发 cancel/steer。
    cancelSpy.mockClear();
    promptSpy.mockClear();
    const sentRes = await interveneSafepoint(
      {
        get: key => {
          if (key === 'agents') return { get: (id: string) => (id === 'worker-1' ? { cancel: cancelSpy } : undefined) };
          if (key === 'sessionController') return { prompt: promptSpy };
          return undefined;
        },
      },
      {
        agentId: 'worker-1',
        instruction: 'Use strict alignment.',
        supervisorAgentId: 'advisor-1',
        notifySupervisor: async notice => {
          expect(notice.supervisorAgentId).toBe('advisor-1');
          expect(notice.agentId).toBe('worker-1');
        },
      },
    );
    expect(sentRes.supervisorNotified).toBe('sent');

    const failRes = await interveneSafepoint(
      {
        get: key => {
          if (key === 'agents') return { get: (id: string) => (id === 'worker-1' ? { cancel: cancelSpy } : undefined) };
          if (key === 'sessionController') return { prompt: promptSpy };
          return undefined;
        },
      },
      {
        agentId: 'worker-1',
        instruction: 'Retry notice failure test.',
        supervisorAgentId: 'advisor-1',
        notifySupervisor: async () => {
          throw new Error('advisor inbox offline');
        },
      },
    );
    expect(failRes.status).toBe('dispatched');
    expect(failRes.supervisorNotified).toBe('failed');
    expect(failRes.supervisorNotifyError).toContain('advisor inbox offline');
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });

  it('挂载中文角色 SKILL、WeakSet 去重与监听释放，并按 RoleContextProvider 为非 Reviewer 注入尾部上下文', async () => {
    expect(WORKBENCH_ROLE_SKILLS).toHaveLength(5);
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('不知道清单');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('四分法');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'reviewer')?.content).toContain('.workbench/');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')?.content).toContain('blocked');

    const repo = await mkdtemp(join(tmpdir(), 'dsh-wb-roles-ctx-'));
    let forkCode: Awaited<ReturnType<Context['plugin']>> | undefined;
    let forkGraph: Awaited<ReturnType<Context['plugin']>> | undefined;
    let forkRoles: Awaited<ReturnType<Context['plugin']>> | undefined;

    try {
      await execFileAsync('git', ['init'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      await mkdir(join(repo, 'src'), { recursive: true });
      await writeFile(join(repo, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

      const ctx = new Context();
      const skillDisposeSpy = vi.fn(async () => undefined);
      const skillRegisterSpy = vi.fn(async () => skillDisposeSpy);
      ctx.provide('skills', { register: skillRegisterSpy });

      forkCode = await ctx.plugin(codeAnalysisPlugin, { registerTools: false });
      forkGraph = await ctx.plugin(workbenchGraphPlugin, { dbPath: ':memory:', registerTools: false });
      forkRoles = await ctx.plugin(rolesEpicPlugin, { defaultPlanOnly: true });

      const graphSvc = (ctx as unknown as { workbenchGraph: InstanceType<typeof workbenchGraphPlugin.WorkbenchGraphService> }).workbenchGraph;
      await graphSvc.writeArchitecture(repo, {
        modules: ['core-mod'],
        crossWorkspace: { dependsOn: [], contains: [] },
      });
      await graphSvc.writeModule(repo, {
        id: 'core-mod',
        name: 'Core Module',
        responsibility: 'Handles core calculations',
        paths: ['src'],
        interfaces: [],
        dependsOn: [],
      });

      const advisorRestrict = vi.fn();
      const advisorSections: unknown[] = [];
      const advisorContexts: Array<{ name: string; text: string | (() => string | Promise<string>) }> = [];
      const advisorAgent = {
        id: 'advisor-1',
        preset: 'dsh-workbench-advisor',
        session: { id: 'sess-adv', header: { cwd: repo } },
        ctx: {
          tools: { restrict: advisorRestrict },
          systemPrompt: {
            section: (s: unknown) => {
              advisorSections.push(s);
            },
            context: (spec: { name: string; text: string | (() => string | Promise<string>) }) => {
              advisorContexts.push(spec);
              return () => undefined;
            },
          },
        },
      };

      const reviewerRestrict = vi.fn();
      const reviewerContexts: unknown[] = [];
      const reviewerAgent = {
        id: 'reviewer-1',
        preset: 'dsh-workbench-reviewer',
        session: { id: 'sess-rev', header: { cwd: repo } },
        ctx: {
          tools: { restrict: reviewerRestrict },
          systemPrompt: {
            section: () => undefined,
            context: (spec: unknown) => {
              reviewerContexts.push(spec);
              return () => undefined;
            },
          },
        },
      };

      const workerAgent = {
        id: 'worker-T-9',
        session: { id: 'sess-w', header: { cwd: repo } },
        ctx: {},
      };

      const emit = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
      // 同一 Agent 连续触发两次 agent/created 不得重复装配。
      emit('agent/created', { agent: advisorAgent });
      emit('agent/created', { agent: advisorAgent });
      emit('agent/created', { agent: reviewerAgent });
      emit('agent/created', { agent: workerAgent });
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(advisorRestrict).toHaveBeenCalledTimes(1);
      expect(advisorSections).toHaveLength(1);
      // workbenchGraphPlugin 也会注入 stale-knowledge 上下文，这里按名称精确过滤角色上下文。
      const advisorRoleContexts = advisorContexts.filter(
        c => (c as { name?: string }).name === 'dsh-workbench-role-context',
      );
      expect(advisorRoleContexts).toHaveLength(1);
      const renderedAdvisorCtx =
        typeof advisorRoleContexts[0]!.text === 'function'
          ? await advisorRoleContexts[0]!.text()
          : advisorRoleContexts[0]!.text;
      expect(renderedAdvisorCtx).toContain('[architecture_summary @');
      expect(renderedAdvisorCtx).toContain('core-mod');

      // Reviewer 排除 graph_look/graph_find 且绝不挂载 .workbench/ 动态上下文。
      expect(reviewerRestrict).toHaveBeenCalledWith({
        allow: ['read', 'glob', 'grep', 'bash', 'code_symbols', 'workspace_diff'],
      });
      expect(reviewerContexts).toHaveLength(0);

      // 3 次技能注册：advisor + reviewer + worker（未污染重复次数）。
      expect(skillRegisterSpy).toHaveBeenCalledTimes(3);

      // 卸载 roles-epic 后必须释放监听器与技能，后续 agent/created 不再响应。
      await forkRoles.dispose();
      forkRoles = undefined;
      expect(skillDisposeSpy).toHaveBeenCalledTimes(3);

      emit('agent/created', {
        agent: {
          id: 'advisor-after-dispose',
          preset: 'dsh-workbench-advisor',
          ctx: { tools: { restrict: advisorRestrict } },
        },
      });
      expect(advisorRestrict).toHaveBeenCalledTimes(1);
    } finally {
      await forkRoles?.dispose();
      await forkGraph?.dispose();
      await forkCode?.dispose();
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('mounts cleanly on real Cordis Context without blocking inject array', async () => {
    const ctx = new Context();
    const registerSpy = vi.fn(async () => async () => undefined);
    ctx.provide('agentPresets', { register: registerSpy });

    const fork = await ctx.plugin(rolesEpicPlugin, { defaultPlanOnly: true });
    // Allow microtasks for async preset registration to settle.
    await new Promise(resolve => setTimeout(resolve, 20));

    const rolesEpic = ctx.get('rolesEpic');
    expect(rolesEpic).toBeDefined();
    expect(rolesEpic?.presets).toHaveLength(4);
    expect(registerSpy).toHaveBeenCalledTimes(4);

    const created = rolesEpic!.createEpic({
      repoKey: 'cordis-repo',
      title: 'Cordis mounted epic',
      nodes: [{ id: 'step1', title: 'Step 1' }],
    });
    expect(created.mode).toBe('plan_only');
    expect(rolesEpic!.getEpic(created.id)?.title).toBe('Cordis mounted epic');

    await fork.dispose();
  });
});
