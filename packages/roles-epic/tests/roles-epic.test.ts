import { Context } from '@deepseek-ai/cordis';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import * as rolesEpicPlugin from '../src/index.js';
import {
  EpicDagService,
  READONLY_ASK_TOOLS,
  WORKBENCH_ROLE_PRESETS,
  askReadOnly,
  interveneSafepoint,
  registerWorkbenchPresets,
} from '../src/index.js';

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
    expect(reviewer.systemPromptRole).toContain('.workbench/');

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

      expect(svc.getReadyNodes(epic.id).map(n => n.id)).toEqual(['schema']);

      svc.updateNodeStatus(epic.id, 'schema', 'done', 't-1');
      expect(svc.getReadyNodes(epic.id).map(n => n.id)).toEqual(['impl']);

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

    expect(res).toEqual({
      status: 'intervened',
      agentId: 'worker-1',
      instruction: 'Switch to OAuth PKCE flow.',
      canceled: true,
      steered: true,
      requiresK3Check: true,
    });
    expect(cancelSpy).toHaveBeenCalledWith('user_intervene', { keepInbox: true });
    expect(promptSpy).toHaveBeenCalledWith('worker-1', 'Switch to OAuth PKCE flow.', 'steer');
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
