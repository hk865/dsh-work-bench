import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import * as codeAnalysisPlugin from '@dsh-workbench/code-analysis';
import * as workbenchGraphPlugin from '@dsh-workbench/workbench-graph';
import { ensureWorkbenchSchema, wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import * as rolesEpicPlugin from '../src/index.js';
import {
  EpicDagService,
  MAX_ROLE_CONTEXT_TOTAL_BYTES,
  READONLY_ASK_TOOLS,
  WORKBENCH_ROLE_PRESETS,
  WORKBENCH_ROLE_SKILLS,
  askReadOnly,
  buildRoleContextText,
  detectClaimOverlaps,
  interveneSafepoint,
  loadWorkspaceSkillOverrides,
  registerWorkbenchSkillProvider,
  registerWorkbenchPresets,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

describe('@dsh-workbench/roles-epic', () => {
  it('keeps all four presets within 6–10 tools and gives Reviewer on-demand access to workspace knowledge', async () => {
    expect(WORKBENCH_ROLE_PRESETS).toHaveLength(4);
    expect(WORKBENCH_ROLE_PRESETS.map(p => [p.id, p.order])).toEqual([
      ['dsh-workbench-secretary', 92],
      ['dsh-workbench-advisor', 93],
      ['dsh-workbench-scribe', 94],
      ['dsh-workbench-reviewer', 95],
    ]);

    for (const preset of WORKBENCH_ROLE_PRESETS) {
      expect(preset.allowTools.length).toBeGreaterThanOrEqual(6);
      expect(preset.allowTools.length).toBeLessThanOrEqual(10);
      expect(preset.allowTools).toContain('skill');
    }

    const reviewer = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-reviewer')!;
    expect(reviewer.hideKnowledgeDir).toBe(false);
    expect([...reviewer.allowTools].sort()).toEqual([
      'bash', 'code_symbols', 'glob', 'graph_find', 'graph_look', 'grep', 'read', 'skill', 'workspace_diff',
    ]);

    const secretary = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-secretary')!;
    expect(secretary.hideKnowledgeDir).toBe(false);
    expect(secretary.allowTools).toHaveLength(9);
    expect(secretary.allowTools).toContain('note_record');
    expect(secretary.allowTools).not.toContain('graph_maintain');
    expect(reviewer.defaultContextSlices).toEqual([]);
    expect(reviewer.communicationPolicy.canRequestHumanDecision).toBe(false);
    expect(reviewer.communicationPolicy.notifyChannel).toBe('folded_notify');
    expect(reviewer.systemPromptRole).toContain('.workbench/');

    // 书记应保有完整的 10 项工具（含按需巡检、全量替换维护工具及渐进式 skill 工具）与对应 SKILL 指引。
    const scribe = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-scribe')!;
    expect(scribe.allowTools).toHaveLength(10);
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
      { sessionId: 'sess-1', seq: 4, question: 'Why is token cached?', workspaceRoot: join(tmpdir(), 'repo') },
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
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'secretary')?.content).toContain('权衡矩阵');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'secretary')?.content).toContain('已验证事实');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'secretary')?.content).toContain('Mermaid');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('不知道清单');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('四分法');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('Non-goals');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('<type>/<pkg-scope>-<topic>');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')?.content).toContain('Mermaid');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('倒金字塔');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('阶段收口');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('主动放弃的保障');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('核心不变量');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('docs/modules/*.md');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('因果叙述顺序');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')?.content).toContain('Mermaid');
    const reviewerSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'reviewer')!.content;
    expect(reviewerSkill).toMatch(/Pass\s*1[\s\S]*Pass\s*2/i);
    expect(reviewerSkill).toMatch(/bash|shell/i);
    expect(reviewerSkill).toMatch(/验证|核验|verif/i);
    expect(reviewerSkill).toMatch(/只读|read[- ]only/i);
    expect(reviewerSkill).toContain('graph_look');
    expect(reviewerSkill).toContain('graph_find');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')?.content).toContain('blocked');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')?.content).toContain('observed');
    expect(WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')?.content).toContain('平实因果语言');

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
      expect((advisorRoleContexts[0] as { interpolate?: boolean }).interpolate).toBe(false);
      const renderedAdvisorCtx =
        typeof advisorRoleContexts[0]!.text === 'function'
          ? advisorRoleContexts[0]!.text()
          : advisorRoleContexts[0]!.text;
      // 严禁返回 Promise（DSH SystemPrompt.context 为同步装配协议）
      expect(typeof renderedAdvisorCtx).toBe('string');
      expect(renderedAdvisorCtx).toContain('[architecture_summary @');
      expect(renderedAdvisorCtx).toContain('core-mod');

      const reviewerPreset = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-reviewer')!;
      expect(reviewerRestrict).toHaveBeenCalledWith({ allow: reviewerPreset.allowTools });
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

  it('支持 v2 阶段/分支/架构锚点、Advisor epic_plan 工具、EpicDispatcher 并行调度与真实 DSH 接口防泄露', async () => {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    ensureWorkbenchSchema(store);

    try {
      // 1) 向后兼容写入一条 v1 纯数组 dag_json 行，确认 hydrateRow 正常读取。
      store.db
        .prepare(
          `INSERT INTO workbench_epics (id, repo_key, root_ticket_id, title, status, mode, dag_json, contracts_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'epic_legacy_v1',
          'repo-v2',
          null,
          'Legacy v1',
          'active',
          'execute',
          JSON.stringify([{ id: 'n1', title: 'Legacy node', dependsOn: [], status: 'pending', ticketId: null }]),
          '[]',
          '2026-12-04T00:00:00.000Z',
          '2026-12-04T00:00:00.000Z',
        );

      const svc = new EpicDagService(store);
      expect(svc.getEpic('epic_legacy_v1')?.nodes[0]?.title).toBe('Legacy node');

      // 2) 创建多阶段 + 多分支架构锚点 + 并发冲突检测 + reviseEpic 影响计算。
      const epic = svc.createEpic({
        repoKey: 'repo-v2',
        title: 'Parallel Engine Upgrade',
        objective: 'Split engine & UI workstreams cleanly.',
        acceptanceCriteria: ['All unit tests pass', 'Zero cycle violations'],
        lineRef: 'main',
        baseCommitOid: 'abc1234',
        baseArchSnapshotId: 'arch_base_1',
        phases: [
          { id: 'p1', title: '核心阶段', order: 0 },
          { id: 'p2', title: '收口阶段', order: 1 },
        ],
        nodes: [
          { id: 'a', title: 'Parser Fix', phaseId: 'p1', batchId: 'b1', moduleId: 'code-analysis', claimPaths: ['packages/code-analysis/src'], lineRef: 'feat/parser' },
          { id: 'b', title: 'UI Shell', phaseId: 'p1', batchId: 'b1', moduleId: 'workbench-ui', claimPaths: ['packages/workbench-ui/src'] },
          { id: 'c', title: 'Overlap Check', phaseId: 'p1', batchId: 'b1', moduleId: 'code-analysis', claimPaths: ['packages/code-analysis/src/service.ts'] },
          { id: 'd', title: 'Final Integration', phaseId: 'p2', dependsOn: ['a', 'b', 'c'], moduleId: 'workbench-ui' },
        ],
      });
      expect(epic.status).toBe('awaiting_confirm');
      expect(epic.phases).toHaveLength(2);
      expect(epic.objective).toBe('Split engine & UI workstreams cleanly.');
      expect(epic.acceptanceCriteria).toEqual(['All unit tests pass', 'Zero cycle violations']);

      const overlaps = detectClaimOverlaps(epic.nodes);
      expect(overlaps.some(w => w.nodeA === 'a' && w.nodeB === 'c' && w.reason === 'overlapping_claim_path')).toBe(true);

      const revised = svc.reviseEpic(epic.id, {
        reason: '补加 E2E 验证节点',
        nodes: [
          ...epic.nodes,
          { id: 'e', title: 'E2E Smoke', phaseId: 'p2', dependsOn: ['d'], moduleId: 'workbench-ui' },
        ],
      });
      expect(revised.revision).toBe(2);
      expect(revised.revisions?.at(-1)?.addedNodes).toEqual(['e']);

      // 3) 反向查找：按模块/路径 & 按 sessionId 定位节点与 Agent。
      svc.confirmEpic(epic.id);
      const launchedCalls: Array<{ nodeId: string; ticketId: string }> = [];
      const launcher: rolesEpicPlugin.WorkerLauncherPort = {
        async launch(req) {
          launchedCalls.push({ nodeId: req.node.id, ticketId: req.ticketId });
          return {
            sessionId: `sess-${req.node.id}`,
            lineRef: req.lineRef,
            workspaceRoot: req.workspaceRoot,
            archSnapshotId: `arch_${req.node.id}`,
          };
        },
      };

      const events: string[] = [];
      const dispatcher = new rolesEpicPlugin.EpicDispatcher(svc, { launcher, maxConcurrency: 3 });
      dispatcher.onEvent(ev => events.push(ev.type));

      // 尽管 maxConcurrency=3 且 a/b/c 同时 runnable，但 a 与 c 重叠，dispatcher 只并行派发 a 与 b，跳过 c！
      const d1 = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: join(tmpdir(), 'work') });
      expect(d1.status).toBe('dispatched');
      expect(d1.launched.map(l => l.nodeId).sort()).toEqual(['a', 'b']);

      const byMod = svc.findNodesByModuleOrPath('repo-v2', { moduleId: 'code-analysis' });
      expect(byMod.find(hit => hit.node.id === 'a')?.node.sessionId).toBe('sess-a');
      expect(svc.findNodeBySession('sess-a', 'repo-v2')?.node.lineRef).toBe('feat/parser');

      // a passed 后自动解锁并派发 c；b escalated 后仅挂起 b 分支，不影响其它节点。
      const aRunId = d1.launched.find(l => l.nodeId === 'a')!.runId;
      const bRunId = d1.launched.find(l => l.nodeId === 'b')!.runId;
      const afterA = await dispatcher.handleNodeOutcome(epic.id, 'a', aRunId, {
        outcome: 'passed',
        gateRunId: 'gate_a_1',
        summary: 'Parser verified',
      });
      expect(afterA.dispatchedNext?.launched.map(l => l.nodeId)).toEqual(['c']);

      await dispatcher.handleNodeOutcome(epic.id, 'b', bRunId, {
        outcome: 'escalated',
        gateRunId: 'gate_b_1',
        summary: 'UI gate escalated',
      });
      expect(svc.getEpic(epic.id)?.nodes.find(n => n.id === 'b')?.status).toBe('blocked');
      expect(svc.getEpic(epic.id)?.nodes.find(n => n.id === 'c')?.status).toBe('active');
      expect(events).toContain('node_escalated');

      // 4) Advisor 注册 epic_plan 工具且严格限白名单 9 项，Worker/Reviewer 不挂载 epic_plan；
      // 且真实 DSH 全局 SkillRegistry (含 registerProvider 且单参 register) 不泄露技能，SessionController 两参正常调用。
      const ctx = new Context();
      const globalSkillSpy = vi.fn((_skill: unknown) => () => undefined);
      Object.defineProperty(globalSkillSpy, 'length', { value: 1 });
      ctx.provide('skills', { register: globalSkillSpy, registerProvider: vi.fn() });

      const dshPromptSpy = vi.fn(async (_req: unknown, _sig: unknown) => ({ accepted: true }));
      ctx.provide('sessionController', { create: vi.fn(), prompt: dshPromptSpy });

      const fork = await ctx.plugin(rolesEpicPlugin, { defaultPlanOnly: true, dbPath: ':memory:' });
      const advisorTools: rolesEpicPlugin.AdvisorToolDefinition[] = [];
      const secretaryTools: rolesEpicPlugin.AdvisorToolDefinition[] = [];
      const emit = (ctx as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ctx);
      emit('agent/created', {
        agent: {
          id: 'adv-live',
          preset: 'dsh-workbench-advisor',
          session: { header: { cwd: join(tmpdir(), 'advisor-repo') } },
          ctx: {
            tools: {
              register: (t: rolesEpicPlugin.AdvisorToolDefinition) => {
                advisorTools.push(t);
                return () => undefined;
              },
              restrict: vi.fn(),
            },
          },
        },
      });
      emit('agent/created', {
        agent: {
          id: 'sec-live',
          preset: 'dsh-workbench-secretary',
          session: { header: { cwd: join(tmpdir(), 'advisor-repo') } },
          ctx: {
            tools: {
              register: (t: rolesEpicPlugin.AdvisorToolDefinition) => {
                secretaryTools.push(t);
                return () => undefined;
              },
              restrict: vi.fn(),
            },
          },
        },
      });

      expect(advisorTools.map(t => t.name)).toEqual(['epic_plan']);
      expect(secretaryTools).toEqual([]);
      // 全局 SkillRegistry 未被缺少 agent.ctx.skills 的实例污染。
      expect(globalSkillSpy).not.toHaveBeenCalled();

      const proposeRes = await advisorTools[0]!.execute(
        {
          action: 'propose',
          title: 'Tool Proposed Epic',
          phases: [{ id: 'p1', title: 'Phase 1', order: 0 }],
          nodes: [{ id: 't1', title: 'Task 1', phase_id: 'p1', module_id: 'core' }],
        },
        { signal: new AbortController().signal },
      );
      expect(proposeRes['status']).toBe('ready');
      expect(proposeRes['mode']).toBe('plan_only');
      expect(proposeRes['epicStatus']).toBe('awaiting_confirm');

      await interveneSafepoint(ctx as unknown as rolesEpicPlugin.StructuralContextLike, {
        agentId: 'worker-dsh-1',
        instruction: 'Use 2-arg DSH prompt',
      });
      expect(dshPromptSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'worker-dsh-1',
          mode: 'steer',
          content: [{ type: 'text', text: 'Use 2-arg DSH prompt' }],
        }),
        expect.any(AbortSignal),
      );

      await fork.dispose();
    } finally {
      db.close();
    }
  });

  it('支持全部 9 种 EpicNodeStatus、5 种正交 disposition 处置及 epic_plan 详细语义字段持久化', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const dag = new EpicDagService(store);

      const epic = dag.createEpic({
        repoKey: join(tmpdir(), 'ext-states-repo'),
        title: 'M3 扩展状态与处置测试',
        mode: 'execute',
        nodes: [
          { id: 'n_done', title: 'Done', status: 'done', description: '已完成节点详情', acceptanceCriteria: ['构建通过'] },
          { id: 'n_dropped', title: 'Deferred', status: 'pending', disposition: 'deferred', dispositionReason: '延后到下期' },
          { id: 'n_down', title: 'Downstream Active', dependsOn: ['n_done', 'n_dropped'], description: '验证延后上游不阻断下游', acceptanceCriteria: ['可直接派发'] },
          { id: 'n_future', title: 'Future Intent', disposition: 'future_intent', description: '未来意图任务' },
          { id: 'n_verify', title: 'Verifying', status: 'verifying', statusReason: '正在运行 Pre-PR 检查' },
          { id: 'n_decide', title: 'Need Decide', status: 'awaiting_decision', statusReason: '等待人类确认重做' },
          { id: 'n_paused', title: 'Paused', status: 'paused', statusReason: '人工暂停' },
        ],
      });

      const hydrated = dag.getEpic(epic.id)!;
      expect(hydrated.nodes.find(n => n.id === 'n_verify')?.status).toBe('verifying');
      expect(hydrated.nodes.find(n => n.id === 'n_decide')?.status).toBe('awaiting_decision');
      expect(hydrated.nodes.find(n => n.id === 'n_paused')?.status).toBe('paused');
      expect(hydrated.nodes.find(n => n.id === 'n_done')?.acceptanceCriteria).toEqual(['构建通过']);

      // 上游包含 deferred 节点时，下游 active 节点 n_down 依然可运行；future_intent 不会被自动调度。
      const runnable = dag.getRunnableNodes(epic.id);
      expect(runnable.map(n => n.id)).toEqual(['n_down']);

      // setNodeDisposition 支持 cancelled / superseded，更新 revision 与 replacedByTaskId。
      const updated = dag.setNodeDisposition(epic.id, 'n_future', 'superseded', {
        reason: '已由新节点替代',
        replacedByTaskId: 'n_down',
      });
      const futureAfter = updated.nodes.find(n => n.id === 'n_future')!;
      expect(futureAfter.disposition).toBe('superseded');
      expect(futureAfter.replacedByTaskId).toBe('n_down');
      expect(updated.revision).toBeGreaterThan(epic.revision ?? 1);

      // epic_plan propose 正确透传 description / acceptance_criteria / disposition / status_reason。
      const ctx = new Context();
      ctx.provide('database', db);
      const fork = await ctx.plugin(rolesEpicPlugin, { defaultPlanOnly: true });
      const [advisorTool] = rolesEpicPlugin.createAdvisorEpicTools(ctx.rolesEpic, () => join(tmpdir(), 'ext-tool-repo'));
      const res = await advisorTool!.execute(
        {
          action: 'propose',
          title: 'Rich Node Plan',
          nodes: [
            {
              id: 'r1',
              title: '实现语义链接',
              description: '解析跨模块关系并生成链接索引',
              acceptance_criteria: ['支持符号行号校验', '支持单测覆盖'],
              disposition: 'future_intent',
              disposition_reason: '留作后续阶段',
            },
          ],
        },
        { signal: new AbortController().signal },
      );
      expect(res['status']).toBe('ready');
      const createdId = String(res['epicId']);
      const nodeR1 = ctx.rolesEpic.getEpic(createdId)?.nodes[0];
      expect(nodeR1?.description).toBe('解析跨模块关系并生成链接索引');
      expect(nodeR1?.acceptanceCriteria).toEqual(['支持符号行号校验', '支持单测覆盖']);
      expect(nodeR1?.disposition).toBe('future_intent');
      await fork.dispose();
    } finally {
      db.close();
    }
  });

  it('M5-A 注册渐进式 SkillProvider（.workbench/skills/ 覆盖优先）并在调度结算时捕获 startTreeOid/endTreeOid', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-m5a-epic-'));
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
      await mkdir(join(tmpRepo, '.workbench', 'skills', 'dsh-workbench-worker-skill'), { recursive: true });
      await writeFile(
        join(tmpRepo, '.workbench', 'skills', 'dsh-workbench-worker-skill', 'SKILL.md'),
        [
          '---',
          'name: dsh-workbench-worker-skill',
          'description: 工作区定制执行者规程',
          '---',
          '',
          '# Override Worker Skill Body',
          '- Custom check rule',
        ].join('\n'),
        'utf8',
      );
      await writeFile(join(tmpRepo, 'app.ts'), 'export const v = 1;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: tmpRepo });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      let registeredProvider: rolesEpicPlugin.DshSkillProviderLike | null = null;
      const disposeProvider = registerWorkbenchSkillProvider(
        {
          get: (key: string) =>
            key === 'skills'
              ? {
                  registerProvider: (create: (ctrl: { signal: AbortSignal; invalidate: () => void }) => rolesEpicPlugin.DshSkillProviderLike) => {
                    registeredProvider = create({ signal: new AbortController().signal, invalidate: () => undefined });
                    return () => undefined;
                  },
                }
              : undefined,
        },
        { defaultWorkspaceRoot: tmpRepo },
      );

      expect(registeredProvider).not.toBeNull();
      const candidates = await registeredProvider!.list({ cwd: tmpRepo });
      const workerCand = candidates.find(c => c.name === 'dsh-workbench-worker-skill')!;
      expect(workerCand.rank).toBe(180);
      expect(workerCand.source).toBe('project-dsh');
      const loaded = await registeredProvider!.get(workerCand, { cwd: tmpRepo });
      expect(loaded?.content).toContain('# Override Worker Skill Body');
      disposeProvider();

      // 验证 Dispatcher 在派发和结算时自动采集 startTreeOid 与 endTreeOid。
      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: 'repo-tree',
        title: 'Tree OID Epic',
        mode: 'execute',
        nodes: [{ id: 'n1', title: 'Write change', moduleId: 'core' }],
      });
      epics.confirmEpic(epic.id);

      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        launcher: {
          launch: async () => ({ sessionId: 'sess-tree-1' }),
        },
      });
      const dispatchRes = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: tmpRepo });
      expect(dispatchRes.status).toBe('dispatched');
      const runId = dispatchRes.launched[0]!.runId;

      await writeFile(join(tmpRepo, 'app.ts'), 'export const v = 2;\n', 'utf8');
      await dispatcher.handleNodeOutcome(epic.id, 'n1', runId, {
        outcome: 'passed',
        workspaceRoot: tmpRepo,
      });

      const finishedAttempt = epics.getEpic(epic.id)?.nodes[0]?.attempts?.[0];
      expect(finishedAttempt?.startTreeOid).toMatch(/^[0-9a-f]{40,64}$/);
      expect(finishedAttempt?.endTreeOid).toMatch(/^[0-9a-f]{40,64}$/);
      expect(finishedAttempt?.startTreeOid).not.toBe(finishedAttempt?.endTreeOid);
    } finally {
      db.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it('M5-C 支持重叠门禁放行解锁及 GitWorktreeManager 多 Worker 写隔离、合并与冲突自动中止', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-m5c-wt-'));
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
      await writeFile(join(tmpRepo, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(tmpRepo, 'shared.ts'), 'export const line = "base";\n', 'utf8');
      await writeFile(join(tmpRepo, 'feature.ts'), 'export const f = 0;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: tmpRepo });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      // 1) GitWorktreeManager: 创建两个工作树，一个无冲突合入，另一个制造冲突验证 git merge --abort 保持主干干净。
      const wtMgr = new rolesEpicPlugin.GitWorktreeManager();
      const leaseClean = await wtMgr.ensureWorktree(tmpRepo, 'worker-clean');
      const leaseConflict = await wtMgr.ensureWorktree(tmpRepo, 'worker-conflict');
      expect(leaseClean.branchName).toBe('wb/worker-clean');
      expect(leaseConflict.branchName).toBe('wb/worker-conflict');

      await writeFile(join(leaseClean.worktreePath, 'feature.ts'), 'export const f = 42;\n', 'utf8');
      const diffRes = await wtMgr.diffWorktree(tmpRepo, 'worker-clean');
      expect(diffRes.changedPaths).toContain('feature.ts');

      const mergedClean = await wtMgr.mergeWorktree(tmpRepo, 'worker-clean');
      expect(mergedClean.status).toBe('merged');
      expect(mergedClean.commitOid).toMatch(/^[0-9a-f]{40,64}$/);

      // 在主干修改 shared.ts 并提交，再在 leaseConflict 修改同文件同位置以触发真实合并冲突。
      await writeFile(join(tmpRepo, 'shared.ts'), 'export const line = "main-edit";\n', 'utf8');
      await execAsync('git', ['add', 'shared.ts'], { cwd: tmpRepo });
      await execAsync('git', ['commit', '-m', 'main edit'], { cwd: tmpRepo });

      await writeFile(join(leaseConflict.worktreePath, 'shared.ts'), 'export const line = "worker-edit";\n', 'utf8');
      const mergedConflict = await wtMgr.mergeWorktree(tmpRepo, 'worker-conflict');
      expect(mergedConflict.status).toBe('conflict');
      expect(mergedConflict.conflictingPaths).toContain('shared.ts');

      // 主干状态必须干净（merge --abort 已回滚冲突现场）。
      const { stdout: mainStatus } = await execAsync('git', ['status', '--porcelain'], { cwd: tmpRepo });
      expect(mainStatus.trim()).toBe('');

      await wtMgr.removeWorktree(tmpRepo, 'worker-clean', { deleteBranch: true });
      await wtMgr.removeWorktree(tmpRepo, 'worker-conflict', { deleteBranch: true });

      // 2) EpicDispatcher: overlap_gate 模式打开重叠门禁并在放行后解锁；worktree 模式直接隔离并发派发。
      const epics = new EpicDagService(store);
      const epicGate = epics.createEpic({
        repoKey: 'repo-m5c',
        title: 'Overlap Gate Epic',
        mode: 'execute',
        nodes: [
          { id: 'n1', title: 'Node 1', moduleId: 'core', claimPaths: ['src/core/'] },
          { id: 'n2', title: 'Node 2', moduleId: 'core', claimPaths: ['src/core/sub.ts'] },
        ],
      });
      epics.confirmEpic(epicGate.id);

      const gateDispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        isolationMode: 'overlap_gate',
        maxConcurrency: 2,
        launcher: { launch: async req => ({ sessionId: `sess-${req.node.id}` }) },
      });
      const firstDispatch = await gateDispatcher.dispatchRunnable(epicGate.id, { workspaceRoot: tmpRepo });
      expect(firstDispatch.launched.map(l => l.nodeId)).toEqual(['n1']);

      const gates = gateDispatcher.listOverlapGates(epicGate.id, tmpRepo);
      expect(gates).toHaveLength(1);
      expect(gates[0]!.candidateNodeId).toBe('n2');
      expect(gates[0]!.conflictingNodeIds).toEqual(['n1']);
      expect(gates[0]!.status).toBe('open');

      const releasedGate = gateDispatcher.releaseOverlapGate(epicGate.id, gates[0]!.gateId, {
        releasedBy: 'human',
        resolution: 'approved concurrent edit',
        workspaceRoot: tmpRepo,
      });
      expect(releasedGate?.status).toBe('released');

      const secondDispatch = await gateDispatcher.dispatchRunnable(epicGate.id, { workspaceRoot: tmpRepo });
      expect(secondDispatch.launched.map(l => l.nodeId)).toEqual(['n2']);

      // 3) worktree 模式：同模块多节点可并发在各自 worktree 中直接启动。
      const epicWt = epics.createEpic({
        repoKey: 'repo-m5c',
        title: 'Worktree Isolated Epic',
        mode: 'execute',
        nodes: [
          { id: 'w1', title: 'WT Node 1', moduleId: 'core' },
          { id: 'w2', title: 'WT Node 2', moduleId: 'core' },
        ],
      });
      epics.confirmEpic(epicWt.id);

      const wtDispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        isolationMode: 'worktree',
        maxConcurrency: 2,
        launcher: { launch: async req => ({ sessionId: `sess-${req.node.id}`, workspaceRoot: req.workspaceRoot, lineRef: req.lineRef }) },
      });
      const wtDispatch = await wtDispatcher.dispatchRunnable(epicWt.id, { workspaceRoot: tmpRepo });
      expect(wtDispatch.launched).toHaveLength(2);
      expect(wtDispatch.launched[0]!.worktreePath).toContain('.workbench/local/worktrees/');
      expect(wtDispatch.launched[1]!.worktreePath).toContain('.workbench/local/worktrees/');
      expect(wtDispatch.launched[0]!.branchName).not.toBe(wtDispatch.launched[1]!.branchName);

      await wtDispatcher.getWorktreeManager().removeWorktree(tmpRepo, `${epicWt.id.slice(0, 8)}-w1`, { deleteBranch: true });
      await wtDispatcher.getWorktreeManager().removeWorktree(tmpRepo, `${epicWt.id.slice(0, 8)}-w2`, { deleteBranch: true });
    } finally {
      db.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it('M5 加固：Worktree 跨仓租约与路径穿越防护、并发原子认领、结算自动合并以及 Reviewer 技能与符号链接隔离', async () => {
    const repoA = await mkdtemp(join(tmpdir(), 'dsh-wb-wt-a-'));
    const repoB = await mkdtemp(join(tmpdir(), 'dsh-wb-wt-b-'));
    const outsideFile = join(tmpdir(), `dsh-wb-outside-skill-${Date.now()}.md`);
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);
    const execAsync = promisify(execFile);

    try {
      for (const r of [repoA, repoB]) {
        await execAsync('git', ['init'], { cwd: r });
        await execAsync('git', ['config', 'user.name', 'Test'], { cwd: r });
        await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: r });
        await writeFile(join(r, '.gitignore'), '.workbench/local/\n', 'utf8');
        await writeFile(join(r, 'base.ts'), 'export const base = 1;\n', 'utf8');
        await execAsync('git', ['add', '.'], { cwd: r });
        await execAsync('git', ['commit', '-m', 'init'], { cwd: r });
      }

      // 1) 同名 worktreeId 在两仓库互相隔离，拒绝 .. / 点段及非法 ref。
      const wtMgr = new rolesEpicPlugin.GitWorktreeManager();
      await expect(wtMgr.ensureWorktree(repoA, '..')).rejects.toThrow();
      await expect(wtMgr.ensureWorktree(repoA, 'valid-id', { baseRef: '--all' })).rejects.toThrow();

      const leaseA = await wtMgr.ensureWorktree(repoA, 'same-id');
      const leaseB = await wtMgr.ensureWorktree(repoB, 'same-id');
      expect(leaseA.worktreePath).not.toBe(leaseB.worktreePath);
      expect(wtMgr.getLease('same-id', repoA)?.worktreePath).toBe(leaseA.worktreePath);
      expect(wtMgr.getLease('same-id', repoB)?.worktreePath).toBe(leaseB.worktreePath);

      // 拒绝误删未注册普通目录。
      await mkdir(join(repoA, '.workbench', 'local', 'worktrees', 'rogue-dir'), { recursive: true });
      await expect(wtMgr.removeWorktree(repoA, 'rogue-dir')).rejects.toThrow();

      await wtMgr.removeWorktree(repoA, 'same-id', { deleteBranch: true });
      await wtMgr.removeWorktree(repoB, 'same-id', { deleteBranch: true });

      // 2) 并发 dispatchRunnable 原子认领（绝不重复启动同一节点）+ 结算后自动合入清理。
      const epics = new EpicDagService(store);
      const epicAtomic = epics.createEpic({
        repoKey: repoA,
        title: 'Atomic Dispatch & Merge',
        mode: 'execute',
        nodes: [{ id: 'n1', title: 'Single Launch Node', moduleId: 'core' }],
      });
      epics.confirmEpic(epicAtomic.id);

      let launchCount = 0;
      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        isolationMode: 'worktree',
        maxConcurrency: 2,
        launcher: {
          launch: async req => {
            launchCount += 1;
            await writeFile(join(req.workspaceRoot, 'delivered.ts'), 'export const delivered = true;\n', 'utf8');
            await new Promise(resolve => setTimeout(resolve, 25));
            return { sessionId: `sess-${launchCount}`, workspaceRoot: req.workspaceRoot, lineRef: req.lineRef };
          },
        },
      });
      const [d1, d2] = await Promise.all([
        dispatcher.dispatchRunnable(epicAtomic.id, { workspaceRoot: repoA }),
        dispatcher.dispatchRunnable(epicAtomic.id, { workspaceRoot: repoA }),
      ]);
      expect(launchCount).toBe(1);
      expect(d1.launched.length + d2.launched.length).toBe(1);
      const runId = (d1.launched[0] ?? d2.launched[0])!.runId;

      await dispatcher.handleNodeOutcome(epicAtomic.id, 'n1', runId, { outcome: 'passed' });
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(repoA, 'delivered.ts'))).toBe(true);

      // 3) Reviewer 可加载工作区项目规范，且不能通过符号链接读取工作区外的技能。
      const { symlink } = await import('node:fs/promises');
      await mkdir(join(repoA, '.workbench', 'skills'), { recursive: true });
      await writeFile(join(repoA, '.workbench', 'skills', 'review-norms.md'), '---\nname: review-norms\ndescription: Project review conventions\n---\nCheck public API changes against the contract.', 'utf8');
      await writeFile(outsideFile, '---\nname: escape\ndescription: Outside the workspace\n---\n# Outside Skill', 'utf8');
      await symlink(outsideFile, join(repoA, '.workbench', 'skills', 'escape.md'));

      for (const role of ['reviewer', 'worker']) {
        await writeFile(
          join(repoA, '.workbench', 'skills', `custom-${role}.md`),
          `---\nname: dsh-workbench-${role}-skill\n---\nWorkspace replacement`,
          'utf8',
        );
      }

      let revProvider: rolesEpicPlugin.DshSkillProviderLike | null = null;
      const offRev = registerWorkbenchSkillProvider(
        {
          get: (k: string) =>
            k === 'skills'
              ? {
                  registerProvider: (fn: (ctrl: { signal: AbortSignal; invalidate: () => void }) => rolesEpicPlugin.DshSkillProviderLike) => {
                    revProvider = fn({ signal: new AbortController().signal, invalidate: () => undefined });
                    return () => undefined;
                  },
                }
              : undefined,
        },
        { defaultWorkspaceRoot: repoA, roleKind: 'reviewer' },
      );
      const revList = await revProvider!.list({ cwd: repoA });
      expect(revList.filter(c => c.source === 'custom').map(c => c.name)).toEqual(['dsh-workbench-reviewer-skill']);
      const norms = revList.find(c => c.source === 'project-dsh' && c.name === 'review-norms');
      const reviewerSkill = WORKBENCH_ROLE_SKILLS.find(skill => skill.roleKind === 'reviewer')!;
      const reviewerCandidates = revList.filter(candidate => candidate.name === reviewerSkill.name);
      expect(reviewerCandidates).toHaveLength(1);
      expect(reviewerCandidates[0]).toMatchObject({ source: 'custom', rank: 550 });
      expect((await revProvider!.get(reviewerCandidates[0]!, { cwd: repoA }))?.content).toBe(reviewerSkill.content);
      expect(revList.map(candidate => candidate.name)).not.toContain('dsh-workbench-worker-skill');
      expect(norms?.rank).toBe(180);
      const loadedNorms = await revProvider!.get(norms!, { cwd: repoA });
      expect(loadedNorms?.content).toContain('Check public API changes against the contract.');
      expect(revList.map(c => c.name)).not.toContain('escape');
      offRev();

      let workerProvider: rolesEpicPlugin.DshSkillProviderLike | null = null;
      const offWorker = registerWorkbenchSkillProvider(
        {
          get: (k: string) =>
            k === 'skills'
              ? {
                  registerProvider: (fn: (ctrl: { signal: AbortSignal; invalidate: () => void }) => rolesEpicPlugin.DshSkillProviderLike) => {
                    workerProvider = fn({ signal: new AbortController().signal, invalidate: () => undefined });
                    return () => undefined;
                  },
                }
              : undefined,
        },
        { defaultWorkspaceRoot: repoA, roleKind: 'worker' },
      );
      const workerList = await workerProvider!.list({ cwd: repoA });
      expect(workerList.some(c => c.name === 'escape')).toBe(false);
      offWorker();
    } finally {
      db.close();
      await rm(repoA, { recursive: true, force: true });
      await rm(repoB, { recursive: true, force: true });
      await rm(outsideFile, { force: true });
    }
  }, 20_000);

  it('worktree 重启恢复：宿主重启后新 Dispatcher 仍可正常合入改动并清理工作树与 wb/* 分支', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-wt-restart-ok-'));
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
      await writeFile(join(tmpRepo, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(tmpRepo, 'base.ts'), 'export const base = 1;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: tmpRepo });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      const epics1 = new EpicDagService(store);
      const epic = epics1.createEpic({
        repoKey: tmpRepo,
        title: '重启恢复正常合入 Epic',
        mode: 'execute',
        nodes: [{ id: 'n1', title: '在独立工作树修改文件', moduleId: 'core' }],
      });
      epics1.confirmEpic(epic.id);

      // 使用 Dispatcher-1 在 worktree 模式下派发并修改/新建文件。
      const dispatcher1 = new rolesEpicPlugin.EpicDispatcher(epics1, {
        isolationMode: 'worktree',
        launcher: {
          launch: async req => {
            await writeFile(join(req.workspaceRoot, 'base.ts'), 'export const base = 2;\n', 'utf8');
            await writeFile(join(req.workspaceRoot, 'recovered.ts'), 'export const recovered = true;\n', 'utf8');
            return { sessionId: 'sess-restart-ok', workspaceRoot: req.workspaceRoot, lineRef: req.lineRef };
          },
        },
      });

      const d1 = await dispatcher1.dispatchRunnable(epic.id, { workspaceRoot: tmpRepo });
      expect(d1.status).toBe('dispatched');
      expect(d1.launched).toHaveLength(1);
      const launched = d1.launched[0]!;
      expect(launched.worktreePath).toBeTruthy();
      expect(launched.branchName).toMatch(/^wb\//);

      // 验证持久化记录中已写入 repoRoot / worktreeId / worktreePath。
      const persistedRun = epics1.getEpic(epic.id)?.nodes[0]?.attempts?.[0];
      expect(persistedRun?.repoRoot).toBe(tmpRepo);
      expect(persistedRun?.worktreeId).toBe(`${epic.id.slice(0, 8)}-n1`);
      expect(persistedRun?.worktreePath).toBe(launched.worktreePath);

      // 丢弃 Dispatcher-1，模拟宿主进程重启：共享同一 SQLite store 重建全新服务与空内存 Map。
      const epics2 = new EpicDagService(store);
      const wtMgr2 = new rolesEpicPlugin.GitWorktreeManager();
      const dispatcher2 = new rolesEpicPlugin.EpicDispatcher(epics2, {
        isolationMode: 'worktree',
        worktreeManager: wtMgr2,
      });

      const settled = await dispatcher2.handleNodeOutcome(epic.id, 'n1', launched.runId, {
        outcome: 'passed',
      });

      // 验证主仓已合入新增/修改的文件，worktree 目录与 wb/* 分支已清理，节点与 Epic 均进入 done。
      const { existsSync } = await import('node:fs');
      const { readFile } = await import('node:fs/promises');
      expect(existsSync(join(tmpRepo, 'recovered.ts'))).toBe(true);
      expect(await readFile(join(tmpRepo, 'base.ts'), 'utf8')).toBe('export const base = 2;\n');
      expect(existsSync(launched.worktreePath!)).toBe(false);

      const { stdout: branches } = await execAsync('git', ['branch', '--list', 'wb/*'], { cwd: tmpRepo });
      expect(branches.trim()).toBe('');

      expect(settled.epic.status).toBe('done');
      expect(settled.epic.nodes.find(n => n.id === 'n1')?.status).toBe('done');
    } finally {
      db.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('worktree 重启恢复：工作树目录缺失但 wb/* 分支仍有未合并提交时必须 Fail-Closed 升级为 escalated/blocked', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-wt-restart-fc-'));
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
      await writeFile(join(tmpRepo, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(tmpRepo, 'base.ts'), 'export const base = 1;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: tmpRepo });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      const epics1 = new EpicDagService(store);
      const epic = epics1.createEpic({
        repoKey: tmpRepo,
        title: '工作树缺失 Fail-Closed Epic',
        mode: 'execute',
        nodes: [{ id: 'n1', title: '提交到隔离分支后工作树丢失', moduleId: 'core' }],
      });
      epics1.confirmEpic(epic.id);

      const dispatcher1 = new rolesEpicPlugin.EpicDispatcher(epics1, {
        isolationMode: 'worktree',
        launcher: {
          launch: async req => {
            await writeFile(join(req.workspaceRoot, 'unmerged.ts'), 'export const unmerged = true;\n', 'utf8');
            await execAsync('git', ['add', 'unmerged.ts'], { cwd: req.workspaceRoot });
            await execAsync('git', ['commit', '-m', 'unmerged worktree commit'], { cwd: req.workspaceRoot });
            return { sessionId: 'sess-restart-fc', workspaceRoot: req.workspaceRoot, lineRef: req.lineRef };
          },
        },
      });

      const d1 = await dispatcher1.dispatchRunnable(epic.id, { workspaceRoot: tmpRepo });
      expect(d1.status).toBe('dispatched');
      const launched = d1.launched[0]!;
      expect(launched.worktreePath).toBeTruthy();

      // 手动删除 worktree 目录，保留未合入主干的 wb/* 分支提交。
      await rm(launched.worktreePath!, { recursive: true, force: true });
      const { existsSync } = await import('node:fs');
      expect(existsSync(launched.worktreePath!)).toBe(false);

      // 模拟宿主重启后的全新 Dispatcher 进行结算。
      const epics2 = new EpicDagService(store);
      const wtMgr2 = new rolesEpicPlugin.GitWorktreeManager();
      const dispatcher2 = new rolesEpicPlugin.EpicDispatcher(epics2, {
        isolationMode: 'worktree',
        worktreeManager: wtMgr2,
      });

      const events: rolesEpicPlugin.EpicLifecycleEvent[] = [];
      dispatcher2.onEvent(ev => events.push(ev));

      const settled = await dispatcher2.handleNodeOutcome(epic.id, 'n1', launched.runId, {
        outcome: 'passed',
      });

      // 严禁静默标为 done，必须升级为 escalated（节点变为 blocked），并附带明确失败摘要。
      const node = settled.epic.nodes.find(n => n.id === 'n1')!;
      const run = node.attempts?.find(a => a.runId === launched.runId)!;
      expect(settled.epic.status).not.toBe('done');
      expect(node.status).toBe('blocked');
      expect(run.status).toBe('escalated');
      expect(run.summary).toContain('工作树缺失且分支尚未合入主干');
      expect(existsSync(join(tmpRepo, 'unmerged.ts'))).toBe(false);
      expect(events.some(e => e.type === 'node_escalated')).toBe(true);
    } finally {
      db.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('尾部动态上下文预算提升至 12 KiB，并支持无效切片退让与注水式动态重分配', async () => {
    expect(MAX_ROLE_CONTEXT_TOTAL_BYTES).toBe(12288);

    const advisor = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-advisor')!;
    const scribe = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-scribe')!;
    const reviewer = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-reviewer')!;

    // 1) Advisor 订阅 4 切片，其中 domain_knowledge / project_memory 不可用时，不应浪费 2048 B 配额。
    const archChinese = '架构核心约束。'.repeat(240); // ~5040 B UTF-8 中文
    const staleText = '待核对节点说明：'.repeat(50); // ~1200 B UTF-8 中文
    const advisorRes = await buildRoleContextText(
      {
        binding: { role: 'advisor', repoKey: 'r1', workspaceRoot: join(tmpdir(), 'r1') },
        project: async ({ slice, maxBytes }) => {
          const text =
            slice === 'architecture_summary'
              ? archChinese
              : slice === 'stale_knowledge'
                ? staleText
                : '';
          if (!text) {
            return {
              slice,
              availability: 'unavailable',
              text: '',
              byteLength: 0,
              sourceVersion: 'v0',
              truncated: false,
            };
          }
          const out = text.slice(0, maxBytes);
          return {
            slice,
            availability: 'ready',
            text: out,
            byteLength: Buffer.byteLength(out, 'utf8'),
            sourceVersion: 'v1',
            truncated: Buffer.byteLength(text, 'utf8') > maxBytes,
          };
        },
      },
      advisor,
    );
    expect(advisorRes).toContain(archChinese);
    expect(advisorRes).toContain(staleText);
    expect(Buffer.byteLength(advisorRes, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_CONTEXT_TOTAL_BYTES);

    // 2) Scribe 3 切片总需求超 12 KiB 时，短切片完整保留，两个超长切片均分余下配额且不切碎多字节中文。
    const shortStale = '短漂移清单'.repeat(65); // ~975 B
    const hugeArch = '模'.repeat(4000); // 12000 B
    const hugeDigest = '记'.repeat(3333); // 9999 B
    const clipUtf8 = (input: string, maxBytes: number): string => {
      let acc = '';
      let b = 0;
      for (const ch of input) {
        const cb = Buffer.byteLength(ch, 'utf8');
        if (b + cb > maxBytes) break;
        acc += ch;
        b += cb;
      }
      return acc;
    };
    const reprojectedLimits: Array<{ slice: string; maxBytes: number }> = [];
    const scribeRes = await buildRoleContextText(
      {
        binding: { role: 'scribe', repoKey: 'r1', workspaceRoot: join(tmpdir(), 'r1') },
        project: async ({ slice, maxBytes }) => {
          reprojectedLimits.push({ slice, maxBytes });
          const raw =
            slice === 'stale_knowledge'
              ? shortStale
              : slice === 'architecture_summary'
                ? hugeArch
                : slice === 'notes_digest'
                  ? hugeDigest
                  : '';
          const clipped = clipUtf8(raw, maxBytes);
          return {
            slice,
            availability: 'ready',
            text: clipped,
            byteLength: Buffer.byteLength(clipped, 'utf8'),
            sourceVersion: 'v2',
            truncated: Buffer.byteLength(raw, 'utf8') > Buffer.byteLength(clipped, 'utf8'),
          };
        },
      },
      scribe,
    );
    expect(scribeRes).toContain(shortStale);
    expect(Buffer.byteLength(scribeRes, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_CONTEXT_TOTAL_BYTES);
    expect(scribeRes).not.toContain('\uFFFD');
    expect(
      reprojectedLimits.some(
        r => (r.slice === 'architecture_summary' || r.slice === 'notes_digest') && r.maxBytes > 4096 && r.maxBytes < 12288,
      ),
    ).toBe(true);

    // 3) Reviewer 严禁触发任何上下文投影读取。
    const revProjectSpy = vi.fn();
    const revRes = await buildRoleContextText(
      {
        binding: { role: 'reviewer', repoKey: 'r1', workspaceRoot: join(tmpdir(), 'r1') },
        project: revProjectSpy,
      },
      reviewer,
    );
    expect(revRes).toBe('');
    expect(revProjectSpy).not.toHaveBeenCalled();
  });

  it('discovers the workspace documentation skill and honors an explicit workspace override opt-out', async () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const overrides = await loadWorkspaceSkillOverrides(repoRoot);
    const docStyle = overrides.find(s => s.name === 'dsh-workbench-doc-style');
    expect(docStyle).toBeDefined();
    expect(docStyle?.description).toContain('Mermaid');
    expect(docStyle?.content).toContain('因果叙述');
    expect(docStyle?.content).toContain('docs/modules/<pkg>.md');

    let reviewerProvider: { list: (opts: { cwd?: string }) => Promise<readonly { name: string }[]> } | undefined;
    const disposeRev = registerWorkbenchSkillProvider(
      {
        get: key =>
          key === 'skills'
            ? {
                registerProvider: (factory: (ctrl: { signal: AbortSignal; invalidate: () => void }) => typeof reviewerProvider) => {
                  reviewerProvider = factory({ signal: new AbortController().signal, invalidate: () => undefined });
                  return () => undefined;
                },
              }
            : undefined,
      },
      { roleKind: 'reviewer', includeWorkspaceOverrides: false, defaultWorkspaceRoot: repoRoot },
    );
    try {
      const revList = await reviewerProvider!.list({ cwd: repoRoot });
      expect(revList.some(c => c.name === 'dsh-workbench-doc-style')).toBe(false);
    } finally {
      disposeRev();
    }
  });

  it('upsertEpicContract 自动递增契约版本号并严格复用 6 张 SQLite 表（contracts_json）', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const svc = new EpicDagService(store);

      const epic = svc.createEpic({
        repoKey: 'repo-contracts',
        title: '契约版本演进测试',
        contracts: [{ id: 'c_init', moduleId: 'graph', summary: '初始基线契约', paths: ['packages/workbench-graph/src'] }],
        nodes: [{ id: 'n1', title: '核心任务', moduleId: 'graph' }],
      });

      // 新增契约从 v1 起步，再次更新递增至 v2。
      const afterNew = svc.upsertEpicContract(
        epic.id,
        {
          id: 'c_overlay',
          moduleId: 'roles-epic',
          summary: '暴露 WorktreeOverlayServicePort',
          paths: ['packages/roles-epic/src/dispatcher.ts'],
        },
        { updatedBy: 'advisor' },
      );
      const cOverlayV1 = afterNew.contracts.find(c => c.id === 'c_overlay');
      expect(cOverlayV1?.version).toBe(1);
      expect(cOverlayV1?.updatedBy).toBe('advisor');
      expect(cOverlayV1?.updatedAt).toBeTruthy();

      const afterBump = svc.upsertEpicContract(
        epic.id,
        {
          id: 'c_overlay',
          moduleId: 'roles-epic',
          summary: '新增 OverlayCollisionEvent 冲突雷达契约',
          paths: ['packages/roles-epic/src/dispatcher.ts', 'packages/roles-epic/src/index.ts'],
        },
        { updatedBy: 'coordinator' },
      );
      const cOverlayV2 = afterBump.contracts.find(c => c.id === 'c_overlay');
      expect(cOverlayV2?.version).toBe(2);
      expect(cOverlayV2?.updatedBy).toBe('coordinator');
      expect(cOverlayV2?.paths).toEqual([
        'packages/roles-epic/src/dispatcher.ts',
        'packages/roles-epic/src/index.ts',
      ]);

      // 更新未显式声明版本的既有契约时，将其视为基线 v1 并递增到 v2。
      const afterInitBump = svc.upsertEpicContract(epic.id, {
        id: 'c_init',
        moduleId: 'graph',
        summary: '补充共享契约投影接口',
      });
      expect(afterInitBump.contracts.find(c => c.id === 'c_init')?.version).toBe(2);

      // 校验严格 6 表不变量（排除 SQLite FTS5 内部影子表），未新增任何 SQLite 表。
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'workbench_notes_fts_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      expect(tables.map(t => t.name)).toEqual([
        'workbench_arch_snapshots',
        'workbench_code_files',
        'workbench_epics',
        'workbench_gate_runs',
        'workbench_knowledge_files',
        'workbench_notes_fts',
      ]);
    } finally {
      db.close();
    }
  });

  it('epic_plan(steer_node) 保持 Advisor 工具数 <= 10 并路由到 interveneSafepoint', async () => {
    const advisorPreset = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-advisor')!;
    expect(advisorPreset.allowTools.length).toBeLessThanOrEqual(10);
    expect(advisorPreset.allowTools).toHaveLength(10);

    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-repo'),
        title: '下行安全点纠偏测试',
        mode: 'execute',
        nodes: [
          { id: 'n1', title: '实现认证模块', moduleId: 'auth' },
          { id: 'n2', title: '无会话节点', moduleId: 'ui' },
        ],
      });
      epics.recordNodeAttemptStart(epic.id, 'n1', {
        sessionId: 'worker-sess-n1',
        ticketId: 't-n1',
      });

      const cancelSpy = vi.fn();
      const promptSpy = vi.fn(async (_req: unknown, _sig: unknown) => ({ accepted: true }));
      const ctxLike: rolesEpicPlugin.StructuralContextLike = {
        get: key => {
          if (key === 'agents') {
            return { get: (id: string) => (id === 'worker-sess-n1' ? { cancel: cancelSpy } : undefined) };
          }
          if (key === 'sessionController') {
            return { create: vi.fn(), prompt: promptSpy };
          }
          return undefined;
        },
      };

      // 1) 默认路由到 interveneSafepoint（steer 模式中断当前轮次并发送纠偏指令）。
      const tools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-repo'), { ctx: ctxLike });
      expect(tools).toHaveLength(1);
      const epicPlan = tools[0]!;
      const actionEnum = (epicPlan.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum;
      expect(actionEnum).toEqual(['propose', 'revise', 'inspect', 'steer_node']);

      const steerRes = await epicPlan.execute(
        {
          action: 'steer_node',
          epic_id: epic.id,
          node_id: 'n1',
          intervention_mode: 'steer',
          message: '请对齐 v2 共享契约后再导出符号',
        },
        { signal: new AbortController().signal },
      );
      expect(steerRes['status']).toBe('ready');
      expect(steerRes['action']).toBe('steer_node');
      expect(steerRes['mode']).toBe('steer');
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'worker-sess-n1',
          mode: 'steer',
          content: [{ type: 'text', text: '请对齐 v2 共享契约后再导出符号' }],
        }),
        expect.any(AbortSignal),
      );

      // 2) queue 模式不取消当前轮次（cancelActive=false），仅投递指引。
      cancelSpy.mockClear();
      promptSpy.mockClear();
      const queueRes = await epicPlan.execute(
        {
          action: 'steer_node',
          epic_id: epic.id,
          node_id: 'n1',
          intervention_mode: 'queue',
          message: '下个检查点补充边界路径单测',
        },
        { signal: new AbortController().signal },
      );
      expect(queueRes['status']).toBe('ready');
      expect(queueRes['mode']).toBe('queue');
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(promptSpy).toHaveBeenCalledTimes(1);

      // 3) 未绑定 Worker 会话的节点诚实返回 unavailable，不伪造成功。
      const noSessionRes = await epicPlan.execute(
        {
          action: 'steer_node',
          epic_id: epic.id,
          node_id: 'n2',
          message: '尝试纠偏未启动节点',
        },
        { signal: new AbortController().signal },
      );
      expect(noSessionRes['status']).toBe('unavailable');

      // 4) 支持注入自定义 intervene 回调，且向后兼容两参调用。
      const customIntervene = vi.fn(async () => ({ status: 'dispatched', custom: true }));
      const customTools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-repo'), {
        ctx: ctxLike,
        intervene: customIntervene,
      });
      const customRes = await customTools[0]!.execute(
        {
          action: 'steer_node',
          epic_id: epic.id,
          node_id: 'n1',
          message: '自定义纠偏回调验证',
        },
        { signal: new AbortController().signal },
      );
      expect(customRes['status']).toBe('ready');
      expect(customIntervene).toHaveBeenCalledWith(ctxLike, epics, {
        epicId: epic.id,
        nodeId: 'n1',
        mode: 'steer',
        message: '自定义纠偏回调验证',
      });

      const legacyTools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-repo'));
      expect(legacyTools).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('checkOverlayCollisions 事件驱动派发 OverlayCollisionEvent 并在合同变更时联动冲突雷达', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: join(tmpdir(), 'radar-repo'),
        title: '双工作树冲突雷达验证',
        mode: 'execute',
        nodes: [
          { id: 'n1', title: '工作树 1', moduleId: 'core', lineRef: 'wb/e1-n1' },
          { id: 'n2', title: '工作树 2', moduleId: 'api', lineRef: 'wb/e1-n2' },
        ],
      });

      let simulatedCollisions: rolesEpicPlugin.OverlayCollisionItem[] = [];
      const overlayPort: rolesEpicPlugin.WorktreeOverlayServicePort = {
        detectOverlayCollisions: (_root, filter) => ({
          ...(filter?.epicId ? { epicId: filter.epicId } : {}),
          overlays: [],
          collisions: simulatedCollisions,
          detectedAt: '2026-12-05T01:00:00.000Z',
        }),
      };

      const callbackEvents: rolesEpicPlugin.OverlayCollisionEvent[] = [];
      const lifecycleEvents: rolesEpicPlugin.EpicLifecycleEvent[] = [];
      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        overlayService: overlayPort,
        onOverlayCollision: ev => {
          callbackEvents.push(ev);
        },
      });
      dispatcher.onEvent(ev => lifecycleEvents.push(ev));

      // 无冲突时不触发任何事件且返回 null。
      expect(dispatcher.checkOverlayCollisions(epic.id, join(tmpdir(), 'radar-repo'))).toBeNull();
      expect(callbackEvents).toHaveLength(0);
      expect(dispatcher.listOverlayCollisions(epic.id)).toHaveLength(0);

      // 模拟两并发工作树修改同一导出符号 -> 触发 OverlayCollisionEvent。
      simulatedCollisions = [
        {
          kind: 'exported_symbol_conflict',
          lineRefs: ['wb/e1-n1', 'wb/e1-n2'],
          nodeIds: ['n1', 'n2'],
          target: 'packages/core/src/index.ts',
          symbolName: 'buildToken',
          reason: '两个并发工作树同时修改了导出符号 buildToken',
        },
      ];
      const detected = dispatcher.checkOverlayCollisions(epic.id, join(tmpdir(), 'radar-repo'), {
        trigger: 'boundary_changed',
      });
      expect(detected).not.toBeNull();
      expect(detected?.type).toBe('overlay_collision');
      expect(detected?.trigger).toBe('boundary_changed');
      expect(detected?.affectedNodeIds).toEqual(['n1', 'n2']);
      expect(detected?.collisions[0]?.symbolName).toBe('buildToken');
      expect(callbackEvents).toHaveLength(1);
      expect(lifecycleEvents.some(e => e.type === 'overlay_collision')).toBe(true);
      expect(dispatcher.listOverlayCollisions(epic.id)).toHaveLength(1);
      expect(dispatcher.listOverlayCollisions()).toHaveLength(1);

      // 通过 Cordis 插件验证 RolesEpicService.upsertEpicContract 自动同步共享契约并触发 contract_changed 雷达。
      const publishSpy = vi.fn(() => ({ contractId: 'c_api' }));
      const ctx = new Context();
      ctx.provide('workbenchGraph', {
        getSqlStore: () => store,
        publishSharedContractNote: publishSpy,
        detectOverlayCollisions: overlayPort.detectOverlayCollisions,
      });
      const fork = await ctx.plugin(rolesEpicPlugin, { defaultWorkspaceRoot: join(tmpdir(), 'radar-repo') });
      try {
        const updatedEpic = ctx.rolesEpic.upsertEpicContract(
          epic.id,
          { id: 'c_api', moduleId: 'api', summary: '统一 buildToken 返回结构' },
          { updatedBy: 'advisor', workspaceRoot: join(tmpdir(), 'radar-repo') },
        );
        expect(updatedEpic.contracts[0]?.version).toBe(1);
        expect(publishSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceRoot: join(tmpdir(), 'radar-repo'),
            contractId: 'c_api',
            moduleId: 'api',
            epicId: epic.id,
            version: 1,
            authorRole: 'advisor',
          }),
        );
        const serviceCollisions = ctx.rolesEpic.listOverlayCollisions(epic.id);
        expect(serviceCollisions).toHaveLength(1);
        expect(serviceCollisions[0]?.trigger).toBe('contract_changed');
      } finally {
        await fork.dispose();
      }
    } finally {
      db.close();
    }
  });

  it('worktree 合入成功时清理 wb/ 覆盖层并触发 line_merged 对账，合入冲突时发射 worktree_merge_conflict 事件', async () => {
    const tmpRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-wt-overlay-clean-'));
    const db = new DatabaseSync(':memory:');
    ensureWorkbenchSchema(wrapDatabaseSync(db));
    const store = wrapDatabaseSync(db);

    try {
      await execFileAsync('git', ['init'], { cwd: tmpRepo });
      await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
      await writeFile(join(tmpRepo, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(tmpRepo, 'shared.ts'), 'export const value = "base";\n', 'utf8');
      await writeFile(join(tmpRepo, 'clean.ts'), 'export const clean = 0;\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: tmpRepo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      const projectSpy = vi.fn(async () => ({ ok: true }));
      const clearSpy = vi.fn(() => ({ cleared: 1 }));
      const reconcileSpy = vi.fn(async () => ({ status: 'ok' }));
      const overlayPort: rolesEpicPlugin.WorktreeOverlayServicePort = {
        projectWorktreeOverlay: projectSpy,
        detectOverlayCollisions: (_root, filter) => ({
          ...(filter?.epicId ? { epicId: filter.epicId } : {}),
          overlays: [],
          collisions: [],
          detectedAt: new Date().toISOString(),
        }),
        clearWorktreeOverlay: clearSpy,
        reconcile: reconcileSpy,
      };

      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: tmpRepo,
        title: 'Worktree 覆盖层生命周期验证',
        mode: 'execute',
        nodes: [
          { id: 'n_clean', title: '干净合入节点', moduleId: 'core' },
          { id: 'n_conflict', title: '冲突合入节点', moduleId: 'shared' },
        ],
      });
      epics.confirmEpic(epic.id);

      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        isolationMode: 'worktree',
        maxConcurrency: 2,
        overlayService: overlayPort,
        launcher: {
          launch: async req => {
            if (req.node.id === 'n_clean') {
              await writeFile(join(req.workspaceRoot, 'clean.ts'), 'export const clean = 1;\n', 'utf8');
            } else {
              await writeFile(join(req.workspaceRoot, 'shared.ts'), 'export const value = "worker-conflict";\n', 'utf8');
            }
            return { sessionId: `sess-${req.node.id}`, workspaceRoot: req.workspaceRoot, lineRef: req.lineRef };
          },
        },
      });

      const d = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: tmpRepo });
      expect(d.launched).toHaveLength(2);
      expect(projectSpy).toHaveBeenCalledTimes(2);

      const cleanLaunch = d.launched.find(l => l.nodeId === 'n_clean')!;
      const conflictLaunch = d.launched.find(l => l.nodeId === 'n_conflict')!;

      // 1) n_clean 合入成功 -> 必须清理 wb/ 覆盖层并调用 reconcile(..., { lineRef, trigger: 'line_merged' })。
      await dispatcher.handleNodeOutcome(epic.id, 'n_clean', cleanLaunch.runId, { outcome: 'passed' });
      expect(clearSpy).toHaveBeenCalledWith(tmpRepo, cleanLaunch.branchName);
      expect(reconcileSpy).toHaveBeenCalledWith(
        tmpRepo,
        { lineRef: cleanLaunch.branchName, trigger: 'line_merged' },
        undefined,
      );

      // 2) 主干提交同文件改动以制造真实合并冲突 -> 必须发射 worktree_merge_conflict 事件且不清理冲突分支覆盖层。
      await writeFile(join(tmpRepo, 'shared.ts'), 'export const value = "main-ahead";\n', 'utf8');
      await execFileAsync('git', ['add', 'shared.ts'], { cwd: tmpRepo });
      await execFileAsync('git', ['commit', '-m', 'main edit'], { cwd: tmpRepo });

      clearSpy.mockClear();
      const collisionEvents: rolesEpicPlugin.OverlayCollisionEvent[] = [];
      dispatcher.onEvent(ev => {
        if (ev.type === 'overlay_collision') collisionEvents.push(ev);
      });

      const settledConflict = await dispatcher.handleNodeOutcome(epic.id, 'n_conflict', conflictLaunch.runId, {
        outcome: 'passed',
      });
      expect(settledConflict.epic.nodes.find(n => n.id === 'n_conflict')?.status).toBe('blocked');
      expect(clearSpy).not.toHaveBeenCalled();
      expect(collisionEvents).toHaveLength(1);
      expect(collisionEvents[0]?.trigger).toBe('worktree_merge_conflict');
      expect(collisionEvents[0]?.affectedNodeIds).toEqual(['n_conflict']);
      expect(collisionEvents[0]?.collisions.some(c => c.target === 'shared.ts' && c.kind === 'boundary_file_conflict')).toBe(
        true,
      );
      expect(dispatcher.listOverlayCollisions(epic.id)).toHaveLength(1);
    } finally {
      db.close();
      await rm(tmpRepo, { recursive: true, force: true });
    }
  }, 20_000);

  it('非 Reviewer 角色订阅 shared_contracts 切片，Reviewer 严格排除 shared_contracts 且角色规程禁止 Worker 自由群聊', async () => {
    const advisor = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-advisor')!;
    const secretary = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-secretary')!;
    const scribe = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-scribe')!;
    const reviewer = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-reviewer')!;

    for (const nonRev of [secretary, advisor, scribe]) {
      expect(rolesEpicPlugin.resolveRoleContextSlices(nonRev) as readonly string[]).toContain('shared_contracts');
    }
    expect(rolesEpicPlugin.resolveRoleContextSlices(reviewer)).toEqual([]);

    // 即便传入异常构造的 reviewer 预设（强行附带切片），仍必须严格排除 shared_contracts。
    const forgedReviewer: rolesEpicPlugin.WorkbenchRolePreset = {
      ...reviewer,
      hideKnowledgeDir: false,
      defaultContextSlices: ['architecture_summary'],
    };
    expect(rolesEpicPlugin.resolveRoleContextSlices(forgedReviewer)).toEqual([]);

    // 验证 Advisor 正常接收 shared_contracts 内容并保持在 12 KiB 预算内，Reviewer 零调用。
    const advisorProjectSpy = vi.fn(async ({ slice }: { slice: string; maxBytes: number }) => {
      if (slice === 'shared_contracts') {
        const text = 'contract c_api (v2): export buildToken()';
        return {
          slice: slice as workbenchGraphPlugin.ContextSliceKind,
          availability: 'ready' as const,
          text,
          byteLength: Buffer.byteLength(text, 'utf8'),
          sourceVersion: 'sc-v2',
          truncated: false,
        };
      }
      return {
        slice: slice as workbenchGraphPlugin.ContextSliceKind,
        availability: 'unavailable' as const,
        text: '',
        byteLength: 0,
        sourceVersion: 'v0',
        truncated: false,
      };
    });
    const advisorContext = await buildRoleContextText(
      {
        binding: { role: 'advisor', repoKey: 'r-sc', workspaceRoot: join(tmpdir(), 'r-sc') },
        project: advisorProjectSpy,
      },
      advisor,
    );
    expect(advisorContext).toContain('[shared_contracts @ sc-v2]');
    expect(advisorContext).toContain('contract c_api (v2)');
    expect(Buffer.byteLength(advisorContext, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_CONTEXT_TOTAL_BYTES);

    const reviewerProjectSpy = vi.fn();
    const reviewerContext = await buildRoleContextText(
      {
        binding: { role: 'reviewer', repoKey: 'r-sc', workspaceRoot: join(tmpdir(), 'r-sc') },
        project: reviewerProjectSpy,
      },
      reviewer,
    );
    expect(reviewerContext).toBe('');
    expect(reviewerProjectSpy).not.toHaveBeenCalled();

    // 校验 Worker 与 Advisor 行为规程包含禁自由群聊、契约上行回报、OverlayCollisionEvent 与 steer_node 指引。
    const workerSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')!;
    const advisorSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'advisor')!;
    expect(workerSkill.content).toContain('禁止 Worker ↔ Worker 自由群聊');
    expect(workerSkill.content).toContain('contracts_json');
    expect(workerSkill.content).toContain('shared_contracts');
    expect(advisorSkill.content).toContain('OverlayCollisionEvent');
    expect(advisorSkill.content).toContain('steer_node');
    expect(advisorSkill.content).toContain('contracts_json');
  });

  it('steer_node 拒绝跨工作区与已结算节点误纠偏，且碰撞历史去重并随 Epic 完成回收', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-scope-a'),
        title: '纠偏边界测试',
        mode: 'execute',
        nodes: [{ id: 'n1', title: '执行节点', moduleId: 'core' }],
      });
      const started = epics.recordNodeAttemptStart(epic.id, 'n1', {
        sessionId: 'sess-run-1',
        ticketId: 'tk-1',
      });
      epics.recordNodeAttemptFinish(epic.id, 'n1', started.run.runId, {
        outcome: 'passed',
      });

      const promptSpy = vi.fn();
      const ctxLike: rolesEpicPlugin.StructuralContextLike = {
        get: key => (key === 'sessionController' ? { prompt: promptSpy } : undefined),
      };

      // 1) 跨工作区调用必须被拒绝。
      const crossRepoTools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-scope-b'), { ctx: ctxLike });
      const crossRes = await crossRepoTools[0]!.execute(
        { action: 'steer_node', epic_id: epic.id, node_id: 'n1', message: '越界纠偏' },
        { signal: new AbortController().signal },
      );
      expect(crossRes['status']).toBe('rejected');
      expect(promptSpy).not.toHaveBeenCalled();

      // 2) 同工作区但节点已结算（done）必须返回 unavailable，绝不回投历史 sess-run-1。
      const sameRepoTools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-scope-a'), { ctx: ctxLike });
      const settledRes = await sameRepoTools[0]!.execute(
        { action: 'steer_node', epic_id: epic.id, node_id: 'n1', message: '尝试纠偏已结束节点' },
        { signal: new AbortController().signal },
      );
      expect(settledRes['status']).toBe('unavailable');
      expect(promptSpy).not.toHaveBeenCalled();

      // 2b) active 节点若无带 sessionId 的 running attempt（即便节点残存历史 sessionId），仍必须拒绝回退并阻断投递。
      const epicNoAttempt = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-scope-a'),
        title: '无活动 attempt 阻断回退测试',
        mode: 'execute',
        nodes: [{ id: 'n_active_no_sess', title: '无会话活动节点', moduleId: 'core' }],
      });
      const startedOld = epics.recordNodeAttemptStart(epicNoAttempt.id, 'n_active_no_sess', {
        sessionId: 'stale-legacy-sess',
        ticketId: 'tk-old',
      });
      epics.recordNodeAttemptFinish(epicNoAttempt.id, 'n_active_no_sess', startedOld.run.runId, {
        outcome: 'failed',
      });
      epics.updateNodeStatus(epicNoAttempt.id, 'n_active_no_sess', 'active');
      const noAttemptRes = await sameRepoTools[0]!.execute(
        { action: 'steer_node', epic_id: epicNoAttempt.id, node_id: 'n_active_no_sess', message: '拒绝回退历史会话' },
        { signal: new AbortController().signal },
      );
      expect(noAttemptRes['status']).toBe('unavailable');
      expect(promptSpy).not.toHaveBeenCalled();

      // 2c) 下游介入返回值非明确成功白名单时（例如缺失 status 或未知字符串）不得伪造 status='ready'。
      const weirdTools = rolesEpicPlugin.createAdvisorEpicTools(epics, () => join(tmpdir(), 'steer-scope-a'), {
        intervene: async () => ({ unexpected: true }),
      });
      const weirdRes = await weirdTools[0]!.execute(
        { action: 'steer_node', epic_id: epicNoAttempt.id, node_id: 'n_active_no_sess', message: '校验未知状态映射' },
        { signal: new AbortController().signal },
      );
      expect(weirdRes['status']).toBe('error');

      // 3) 重复碰撞报告合并去重，并在 Epic 全部 done 结算后清理历史事件。
      const epic2 = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-scope-a'),
        title: '碰撞历史回收测试',
        mode: 'execute',
        nodes: [{ id: 'n_only', title: '唯一节点', moduleId: 'core' }],
      });
      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        overlayService: {
          detectOverlayCollisions: () => ({
            epicId: epic2.id,
            overlays: [],
            collisions: [
              {
                kind: 'exported_symbol_conflict',
                lineRefs: ['wb/a', 'wb/b'],
                nodeIds: ['n_only'],
                target: 'src/a.ts',
                symbolName: 'fnA',
                reason: 'dup',
              },
            ],
            detectedAt: new Date().toISOString(),
          }),
        },
      });
      dispatcher.checkOverlayCollisions(epic2.id, join(tmpdir(), 'steer-scope-a'));
      dispatcher.checkOverlayCollisions(epic2.id, join(tmpdir(), 'steer-scope-a'));
      expect(dispatcher.listOverlayCollisions(epic2.id)).toHaveLength(1);

      const started2 = epics.recordNodeAttemptStart(epic2.id, 'n_only', { sessionId: 'sess-2', ticketId: 'tk-2' });
      await dispatcher.handleNodeOutcome(epic2.id, 'n_only', started2.run.runId, { outcome: 'passed' });
      expect(dispatcher.listOverlayCollisions(epic2.id)).toHaveLength(0);

      // 4) 其他 Epic 刷入超 200 条普通告警时，仍处于 blocked 的未解决 worktree_merge_conflict 绝不得被全局淘汰。
      const epicA = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-scope-a'),
        title: '受保护合入冲突测试 A',
        mode: 'execute',
        nodes: [{ id: 'na', title: '阻塞节点', moduleId: 'core' }],
      });
      epics.updateNodeStatus(epicA.id, 'na', 'blocked');
      const epicB = epics.createEpic({
        repoKey: join(tmpdir(), 'steer-scope-a'),
        title: '高频噪声测试 B',
        mode: 'execute',
        nodes: [{ id: 'nb', title: '噪声节点', moduleId: 'api' }],
      });
      let floodSeq = 0;
      const floodDispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        overlayService: {
          detectOverlayCollisions: (_root, opts) => {
            if (opts?.epicId === epicA.id) {
              return {
                epicId: epicA.id,
                overlays: [],
                collisions: [
                  {
                    kind: 'worktree_merge_conflict',
                    lineRefs: ['wb/na'],
                    nodeIds: ['na'],
                    target: 'src/conflict.ts',
                    reason: '未解决合入冲突',
                  },
                ],
                detectedAt: new Date().toISOString(),
              };
            }
            floodSeq += 1;
            return {
              epicId: epicB.id,
              overlays: [],
              collisions: [
                {
                  kind: 'boundary_file_conflict',
                  lineRefs: ['wb/b1', 'wb/b2'],
                  nodeIds: ['nb'],
                  target: `src/flood-${floodSeq}.ts`,
                  reason: `flood-${floodSeq}`,
                },
              ],
              detectedAt: new Date().toISOString(),
            };
          },
        },
      });
      floodDispatcher.checkOverlayCollisions(epicA.id, join(tmpdir(), 'steer-scope-a'), {
        trigger: 'worktree_merge_conflict',
      });
      for (let i = 0; i < 210; i += 1) {
        floodDispatcher.checkOverlayCollisions(epicB.id, join(tmpdir(), 'steer-scope-a'), {
          trigger: 'boundary_changed',
        });
      }
      const retainedA = floodDispatcher.listOverlayCollisions(epicA.id);
      expect(retainedA).toHaveLength(1);
      expect(retainedA[0]!.trigger).toBe('worktree_merge_conflict');

      const startedNa = epics.recordNodeAttemptStart(epicA.id, 'na', { sessionId: 'sess-na', ticketId: 'tk-na' });
      await floodDispatcher.handleNodeOutcome(epicA.id, 'na', startedNa.run.runId, { outcome: 'passed' });
      expect(floodDispatcher.listOverlayCollisions(epicA.id)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('Scribe 批整理仅在阶段收口 / epic_completed / Pre-PR 触发，不在普通节点高频唤醒，且角色规程与隔离保持完整', async () => {
    const advisorPreset = WORKBENCH_ROLE_PRESETS.find(p => p.id === 'dsh-workbench-advisor')!;
    expect(advisorPreset.allowTools.length).toBeLessThanOrEqual(10);

    const workerSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'worker')!;
    const scribeSkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'scribe')!;
    const secretarySkill = WORKBENCH_ROLE_SKILLS.find(s => s.roleKind === 'secretary')!;
    expect(workerSkill.content).toContain('observed');
    expect(scribeSkill.content).toContain('ScribeInvalidationBatch');
    expect(secretarySkill.content).toContain('细粒度语义笔记');

    const db = new DatabaseSync(':memory:');
    try {
      const store = wrapDatabaseSync(db);
      ensureWorkbenchSchema(store);
      const epics = new EpicDagService(store);
      const epic = epics.createEpic({
        repoKey: join(tmpdir(), 'scribe-repo'),
        title: '多阶段 Scribe 收口触发测试',
        mode: 'execute',
        phases: [
          { id: 'phase-1', title: '阶段一', objective: '基础设施' },
          { id: 'phase-2', title: '阶段二', objective: '收尾验证' },
        ],
        nodes: [
          { id: 'p1_a', title: '任务 1A', phaseId: 'phase-1', moduleId: 'core' },
          { id: 'p1_b', title: '任务 1B', phaseId: 'phase-1', moduleId: 'core' },
          { id: 'p2_a', title: '任务 2A', phaseId: 'phase-2', moduleId: 'api', dependsOn: ['p1_a', 'p1_b'] },
        ],
      });

      let wakeFlag = true;
      const buildSpy = vi.fn(async (_root: string, opts?: { trigger?: string; phaseId?: string; epicId?: string }) => ({
        trigger: (opts?.trigger ?? 'phase_completed') as 'phase_completed',
        shouldWakeScribe: wakeFlag,
        reason: wakeFlag ? '存在签名变更与 observed 草稿' : '纯实现改动降级跳过',
        lineRef: 'main',
        ...(opts?.phaseId ? { phaseId: opts.phaseId } : {}),
        ...(opts?.epicId ? { epicId: opts.epicId } : {}),
        totalBytes: 512,
        maxBytes: 16 * 1024,
        truncated: false,
        symbolSignatureDeltas: [],
        suspectNotes: wakeFlag ? [{ noteId: 'n1' }] : [],
        observedDrafts: [],
        promptText: '## Scribe Batch',
        createdAt: '2026-12-05T03:00:00.000Z',
      }));

      const emitted: rolesEpicPlugin.EpicLifecycleEvent[] = [];
      const dispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        scribeInvalidationService: { buildScribeInvalidationBatch: buildSpy },
      });
      dispatcher.onEvent(ev => emitted.push(ev));

      // 1) 普通中间节点 p1_a 完成：phase-1 尚未结束，绝不调用 buildScribeInvalidationBatch。
      const r1 = epics.recordNodeAttemptStart(epic.id, 'p1_a', { sessionId: 's1', ticketId: 't1' });
      await dispatcher.handleNodeOutcome(epic.id, 'p1_a', r1.run.runId, {
        outcome: 'passed',
        workspaceRoot: join(tmpdir(), 'scribe-repo'),
      });
      expect(buildSpy).not.toHaveBeenCalled();

      // 2) p1_b 完成使 phase-1 全绿：触发恰好一次 phase_completed Scribe 批次。
      const r2 = epics.recordNodeAttemptStart(epic.id, 'p1_b', { sessionId: 's2', ticketId: 't2' });
      await dispatcher.handleNodeOutcome(epic.id, 'p1_b', r2.run.runId, {
        outcome: 'passed',
        workspaceRoot: join(tmpdir(), 'scribe-repo'),
      });
      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(buildSpy).toHaveBeenLastCalledWith(
        join(tmpdir(), 'scribe-repo'),
        expect.objectContaining({ trigger: 'phase_completed', phaseId: 'phase-1', epicId: epic.id }),
        undefined,
      );

      // 3) 若 shouldWakeScribe === false（纯实现改动），Pre-PR 请求不广播事件。
      wakeFlag = false;
      const skipped = await dispatcher.requestPrePrScribeBatch(epic.id, join(tmpdir(), 'scribe-repo'));
      expect(skipped).toBeNull();
      expect(dispatcher.listScribeBatches(epic.id)).toHaveLength(1);

      // 3b) 跨工作区错配请求（epicA 配 rootB）必须被严格拒绝，严禁注入其他仓库统计或广播事件。
      wakeFlag = true;
      const crossRepoRejected = await dispatcher.requestPrePrScribeBatch(epic.id, join(tmpdir(), 'unrelated-other-repo'));
      expect(crossRepoRejected).toBeNull();
      expect(dispatcher.listScribeBatches(epic.id)).toHaveLength(1);

      // 4) p2_a 完成使整个 Epic done：仅发射一次 epic_completed（不与 phase-2 重复触发两次）。
      wakeFlag = true;
      const r3 = epics.recordNodeAttemptStart(epic.id, 'p2_a', { sessionId: 's3', ticketId: 't3' });
      await dispatcher.handleNodeOutcome(epic.id, 'p2_a', r3.run.runId, {
        outcome: 'passed',
        workspaceRoot: join(tmpdir(), 'scribe-repo'),
      });
      expect(buildSpy).toHaveBeenCalledTimes(3); // phase-1 + pre_pr(false) + epic_completed
      const readyEvents = emitted.filter((e): e is rolesEpicPlugin.ScribeBatchReadyEvent => e.type === 'scribe_batch_ready');
      expect(readyEvents.map(e => e.trigger)).toEqual(['phase_completed', 'epic_completed']);
      expect(dispatcher.listScribeBatches(epic.id)).toHaveLength(2);

      // 5) 16 位十六进制摘要 repoKey 不得与同名相对路径混比，且 baseCommitOid 会透传为 baseRef。
      const digestEpic = epics.createEpic({
        repoKey: '0123456789abcdef',
        title: '16hex 摘要键隔离测试',
        mode: 'execute',
        baseCommitOid: 'deadbeef12345678',
        nodes: [{ id: 'n1', title: '唯一节点', moduleId: 'core' }],
      });
      const digestSpy = vi.fn(async (root: string, opts?: { trigger?: string; phaseId?: string; epicId?: string; baseRef?: string }) => buildSpy(root, opts));
      const digestDispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
        scribeInvalidationService: { buildScribeInvalidationBatch: digestSpy },
      });
      // 与 '0123456789abcdef' 同名的虚假目录路径（其真实 sha256 不是 '0123456789abcdef'），绝不可通过校验。
      const spoofedDirRejected = await digestDispatcher.requestPrePrScribeBatch(digestEpic.id, resolve('0123456789abcdef'));
      expect(spoofedDirRejected).toBeNull();
      expect(digestSpy).not.toHaveBeenCalled();

      // 给与实际测试目录真实 sha256 匹配的摘要 Epic，验证透传 baseCommitOid 为 baseRef。
      const realWsPath = await mkdtemp(join(tmpdir(), 'dsh-wb-digest-repo-'));
      try {
        const { createHash } = await import('node:crypto');
        const { realpathSync } = await import('node:fs');
        const realCanonical = realpathSync(resolve(realWsPath));
        const realDigest16 = createHash('sha256').update(realCanonical, 'utf8').digest('hex').slice(0, 16);
        const realDigestEpic = epics.createEpic({
          repoKey: realDigest16,
          title: '真实摘要键透传 baseRef 测试',
          mode: 'execute',
          baseCommitOid: 'abc123456789def0',
          nodes: [{ id: 'n1', title: '唯一节点', moduleId: 'core' }],
        });
        await digestDispatcher.requestPrePrScribeBatch(realDigestEpic.id, realWsPath);
        expect(digestSpy).toHaveBeenLastCalledWith(
          realCanonical,
          expect.objectContaining({ baseRef: 'abc123456789def0', trigger: 'pre_pr' }),
          undefined,
        );
      } finally {
        await rm(realWsPath, { recursive: true, force: true });
      }

      // 6) 未显式指定 baseCommitOid 的 Epic 首次派发时将初始 HEAD 持久化到 SQLite，重启重建 Dispatcher 后仍能带出原 baseRef。
      const gitWs = await mkdtemp(join(tmpdir(), 'dsh-wb-persist-base-'));
      try {
        await execFileAsync('git', ['init'], { cwd: gitWs });
        await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitWs });
        await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitWs });
        await writeFile(join(gitWs, 'app.ts'), 'export const v = 1;\n', 'utf8');
        await execFileAsync('git', ['add', '.'], { cwd: gitWs });
        await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitWs });
        const { stdout: oidOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: gitWs });
        const initialOid = oidOut.trim();
        const { realpathSync } = await import('node:fs');
        const gitCanonical = realpathSync(resolve(gitWs));

        const persistEpic = epics.createEpic({
          repoKey: gitCanonical,
          title: '重启保留初始 baseCommitOid 测试',
          mode: 'execute',
          nodes: [{ id: 'only', title: '执行并提交', moduleId: 'core' }],
        });
        expect(persistEpic.baseCommitOid).toBeUndefined();

        const launcher1: rolesEpicPlugin.WorkerLauncherPort = {
          launch: async req => ({ sessionId: `sess-${req.node.id}`, workspaceRoot: req.workspaceRoot }),
        };
        const dispBeforeRestart = new rolesEpicPlugin.EpicDispatcher(epics, { launcher: launcher1 });
        const dispatched = await dispBeforeRestart.dispatchRunnable(persistEpic.id, { workspaceRoot: gitWs });
        expect(dispatched.launched).toHaveLength(1);
        expect(epics.getEpic(persistEpic.id)?.baseCommitOid).toBe(initialOid);

        // 模拟阶段内再提交一次新 commit，然后模拟重启：换用全新 EpicDispatcher 实例结算完成。
        await writeFile(join(gitWs, 'app.ts'), 'export const v = 2;\n', 'utf8');
        await execFileAsync('git', ['add', '.'], { cwd: gitWs });
        await execFileAsync('git', ['commit', '-m', 'second commit'], { cwd: gitWs });

        const restartSpy = vi.fn(async (root: string, opts?: { trigger?: string; phaseId?: string; epicId?: string; baseRef?: string }) => buildSpy(root, opts));
        const dispAfterRestart = new rolesEpicPlugin.EpicDispatcher(epics, {
          scribeInvalidationService: { buildScribeInvalidationBatch: restartSpy },
        });
        const runId = dispatched.launched[0]!.runId;
        await dispAfterRestart.handleNodeOutcome(persistEpic.id, 'only', runId, {
          outcome: 'passed',
          workspaceRoot: gitWs,
        });
        expect(restartSpy).toHaveBeenCalledWith(
          gitCanonical,
          expect.objectContaining({ trigger: 'epic_completed', baseRef: initialOid }),
          undefined,
        );
      } finally {
        await rm(gitWs, { recursive: true, force: true });
      }

      // 7) Worktree Pre-PR 未合入主仓前扫描隔离工作树，且非本 Epic 的任意 scanWorkspaceRoot 必须 Fail-Closed；阶段批构建短暂失败不永久吞掉 phaseKey。
      const wtRepo = await mkdtemp(join(tmpdir(), 'dsh-wb-prepr-wt-'));
      try {
        await execFileAsync('git', ['init'], { cwd: wtRepo });
        await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: wtRepo });
        await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: wtRepo });
        await writeFile(join(wtRepo, 'api.ts'), 'export function fetchItem(id: string): string { return id; }\n', 'utf8');
        await execFileAsync('git', ['add', '.'], { cwd: wtRepo });
        await execFileAsync('git', ['commit', '-m', 'init api'], { cwd: wtRepo });

        const { realpathSync } = await import('node:fs');
        const wtMainCanonical = realpathSync(resolve(wtRepo));
        const { WorkbenchGraphService, ensureWorkbenchSchema } = await import('@dsh-workbench/workbench-graph');
        const wtDb = new DatabaseSync(':memory:');
        const wtStore = wrapDatabaseSync(wtDb);
        ensureWorkbenchSchema(wtStore);
        ensureWorkbenchSchema(store);
        const wtGraph = new WorkbenchGraphService({ store: wtStore });
        try {
          await wtGraph.recordNote(wtRepo, {
            noteId: 'note-wt-api',
            kind: 'decision',
            anchor: 'file:api.ts',
            topic: 'worktree Pre-PR 契约检测',
            conclusion: 'fetchItem 返回项描述。',
            basisPaths: ['api.ts'],
            trustState: 'verified',
            actorRole: 'scribe',
            updatedBy: 'scribe',
            body: '检验合入主仓前在工作树目录检测签名变更。',
          });

          const wtEpic = epics.createEpic({
            repoKey: wtMainCanonical,
            title: 'Worktree Pre-PR 未合入扫描回归',
            mode: 'execute',
            nodes: [
              { id: 'w1', title: '子工作树改动', moduleId: 'core', phaseId: 'p1' },
              { id: 'w2', title: '收尾节点', moduleId: 'core', phaseId: 'p2', dependsOn: ['w1'] },
            ],
          });

          let wtRootCaptured = '';
          const wtLauncher: rolesEpicPlugin.WorkerLauncherPort = {
            launch: async req => {
              wtRootCaptured = req.workspaceRoot;
              return { sessionId: `wt-sess-${req.node.id}`, workspaceRoot: req.workspaceRoot };
            },
          };
          const wtDispatcher = new rolesEpicPlugin.EpicDispatcher(epics, {
            launcher: wtLauncher,
            isolationMode: 'worktree',
            scribeInvalidationService: wtGraph,
          });
          const wtDispatch = await wtDispatcher.dispatchRunnable(wtEpic.id, { workspaceRoot: wtRepo });
          expect(wtDispatch.launched).toHaveLength(1);
          expect(wtRootCaptured).not.toBe('');
          expect(realpathSync(resolve(wtRootCaptured))).not.toBe(wtMainCanonical);

          // 保持主仓完全干净，仅在 Worker 工作树修改公开导出签名并提交前触发 Pre-PR。
          await writeFile(
            join(wtRootCaptured, 'api.ts'),
            'export function fetchItem(id: string, includeMeta: boolean): string { return includeMeta ? id : ""; }\n',
            'utf8',
          );
          const prePrEvent = await wtDispatcher.requestPrePrScribeBatch(wtEpic.id, wtRepo, {
            scanWorkspaceRoot: wtRootCaptured,
          });
          expect(prePrEvent?.batch.shouldWakeScribe).toBe(true);
          expect(prePrEvent?.batch.symbolSignatureDeltas).toEqual([
            expect.objectContaining({ filePath: 'api.ts', modified: ['fetchItem'] }),
          ]);

          // 未绑定到该 Epic 的任意工作树路径必须被 Fail-Closed 拒绝。
          const untrustedRejected = await wtDispatcher.requestPrePrScribeBatch(wtEpic.id, wtRepo, {
            scanWorkspaceRoot: tmpdir(),
          });
          expect(untrustedRejected).toBeNull();

          // 阶段收口短暂失败不得消耗 emittedPhaseBatches；恢复后同阶段重试仍应派发。
          let failFirstPhase = true;
          const resilientEpics = new rolesEpicPlugin.EpicDagService(wtStore);
          const resilientEpic = resilientEpics.createEpic({
            repoKey: wtMainCanonical,
            title: '阶段批失败重试不丢键测试',
            mode: 'execute',
            nodes: [
              { id: 's1', title: '一阶段', moduleId: 'core', phaseId: 'p1' },
              { id: 's2', title: '二阶段', moduleId: 'core', phaseId: 'p2' },
            ],
          });
          const sBatchSpy = vi.fn(async (root: string, opts?: { trigger?: string; phaseId?: string; epicId?: string }) => {
            if (failFirstPhase) {
              failFirstPhase = false;
              throw new Error('transient batch failure');
            }
            return buildSpy(root, opts);
          });
          const resilientDisp = new rolesEpicPlugin.EpicDispatcher(resilientEpics, {
            scribeInvalidationService: { buildScribeInvalidationBatch: sBatchSpy },
          });
          const r1 = resilientEpics.recordNodeAttemptStart(resilientEpic.id, 's1', {
            runId: 'r-s1',
            sessionId: 'sess-s1',
            repoRoot: wtRepo,
          });
          await resilientDisp.handleNodeOutcome(resilientEpic.id, 's1', r1.run.runId, {
            outcome: 'passed',
            workspaceRoot: wtRepo,
          });
          expect(sBatchSpy).toHaveBeenCalledTimes(1);
          expect(resilientDisp.listScribeBatches(resilientEpic.id)).toHaveLength(0);
          const r1Retry = resilientEpics.recordNodeAttemptStart(resilientEpic.id, 's1', {
            runId: 'r-s1-retry',
            sessionId: 'sess-s1-retry',
            repoRoot: wtRepo,
          });
          await resilientDisp.handleNodeOutcome(resilientEpic.id, 's1', r1Retry.run.runId, {
            outcome: 'passed',
            workspaceRoot: wtRepo,
          });
          expect(sBatchSpy).toHaveBeenCalledTimes(2);
          expect(resilientDisp.listScribeBatches(resilientEpic.id)).toHaveLength(1);
        } finally {
          await wtGraph.close();
          wtDb.close();
        }
      } finally {
        await rm(wtRepo, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  it('attaches static dsh-workbench-tool-guide to default & worker-* sessions without disabling bash or leaking to reviewer', async () => {
    const tmpCtx = new Context();
    const fork = await tmpCtx.plugin(rolesEpicPlugin, { dbPath: ':memory:' });
    try {
      const defaultSections: Array<{ name: string; interpolate?: boolean; text: string }> = [];
      const workerSections: Array<{ name: string; interpolate?: boolean; text: string }> = [];
      const reviewerSections: Array<{ name: string; interpolate?: boolean; text: string }> = [];

      const emitCreated = (tmpCtx as unknown as { emit(e: string, p: unknown): void }).emit.bind(tmpCtx);
      emitCreated('agent/created', {
        agent: {
          id: 'session-plain-1',
          ctx: {
            systemPrompt: {
              section: (s: { name: string; interpolate?: boolean; text: string }) => defaultSections.push(s),
            },
          },
        },
      });
      emitCreated('agent/created', {
        agent: {
          id: 'worker-node-1',
          ctx: {
            systemPrompt: {
              section: (s: { name: string; interpolate?: boolean; text: string }) => workerSections.push(s),
            },
          },
        },
      });
      emitCreated('agent/created', {
        agent: {
          id: 'reviewer-blind-1',
          ctx: {
            systemPrompt: {
              section: (s: { name: string; interpolate?: boolean; text: string }) => reviewerSections.push(s),
            },
          },
        },
      });

      expect(defaultSections).toHaveLength(1);
      expect(defaultSections[0]?.name).toBe('dsh-workbench-tool-guide');
      expect(defaultSections[0]?.interpolate).toBe(false);
      expect(defaultSections[0]?.text).toContain('code_symbols');
      expect(defaultSections[0]?.text).toContain('workspace_diff');
      // Plain workspace without .workbench/ receives code-only guide (no spurious .workbench/ probing)
      expect(defaultSections[0]?.text).toContain('no `.workbench/` knowledge base');

      // Workspace with .workbench/architecture.json receives full workbench guide
      const wbDir = await mkdtemp(join(tmpdir(), 'dsh-roles-wb-guide-'));
      try {
        await mkdir(join(wbDir, '.workbench'), { recursive: true });
        await writeFile(join(wbDir, '.workbench/architecture.json'), '{}', 'utf8');
        const wbSections: Array<{ name: string; interpolate?: boolean; text: string }> = [];
        emitCreated('agent/created', {
          agent: {
            id: 'session-wb-1',
            session: { header: { cwd: wbDir } },
            ctx: {
              systemPrompt: {
                section: (s: { name: string; interpolate?: boolean; text: string }) => wbSections.push(s),
              },
            },
          },
        });
        expect(wbSections).toHaveLength(1);
        expect(wbSections[0]?.text).toContain('graph_look');
        expect(wbSections[0]?.text).toContain('note_record');
      } finally {
        await rm(wbDir, { recursive: true, force: true });
      }

      expect(workerSections.some(s => s.name === 'dsh-workbench-tool-guide' && s.interpolate === false)).toBe(true);
      expect(reviewerSections.some(s => s.name === 'dsh-workbench-tool-guide')).toBe(false);
      expect(reviewerSections.some(s => s.name === 'dsh-workbench-role')).toBe(true);
    } finally {
      await fork.dispose();
    }
  });
});
