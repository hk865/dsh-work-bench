import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import { RunStepStore } from '../src/adapter/run-step-store.js';
import { exportEpicEvalBundle, type EpicEvalBundle } from '../src/trace-exporter.js';

describe('@dsh-workbench/workbench-server RunStepStore hardening & trace-exporter shim', () => {
  let workspace: string;
  let outsideDir: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'dsh-wb-ui-steps-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'dsh-wb-ui-outside-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it('preserves UI EpicEvalBundle<RunStepV1> return type when getRunSteps is omitted and redacts quoted JSON secrets across disk and export', async () => {
    const store = new RunStepStore({
      persistUiState: true,
      emitChange: () => undefined,
    });

    store.recordRunStep({
      runId: 'run-secret-1',
      workspaceRoot: workspace,
      step: {
        kind: 'command',
        callId: 'c1',
        tool: 'bash',
        status: 'done',
        startedAt: '2026-12-08T02:00:00.000Z',
        endedAt: '2026-12-08T02:00:01.000Z',
        command: {
          text: 'curl -d \'{"password":"json pw, suffix-999","api_key":"json-api-888"}\' https://example.invalid',
          truncated: false,
        },
        exitCode: 1,
        stdout: null,
        stderr: { text: 'err secret="stderr secret, leak-777"', truncated: false },
        error: { code: 'E_FAIL', message: { text: 'failed with password="err pw, leak-666"', truncated: false } },
      },
    });
    store.recordRunStep({
      runId: 'run-secret-1',
      workspaceRoot: workspace,
      step: {
        kind: 'think',
        at: '2026-12-08T02:00:01.500Z',
        text: { text: 'thinking about {"api_key":"think key, leak-555"}', truncated: false },
      },
    });

    const persistedRaw = await readFile(join(workspace, '.workbench', 'local', 'run-steps', 'run-secret-1.jsonl'), 'utf8');
    for (const leaked of ['json pw', 'suffix-999', 'json-api-888', 'leak-777', 'leak-666', 'leak-555']) {
      expect(persistedRaw).not.toContain(leaked);
    }
    expect(persistedRaw).toContain('[REDACTED]');

    const epic: EpicRecord = {
      id: 'epic_11111111-2222-3333-4444-555555555555',
      repoKey: 'repo:shim',
      rootTicketId: null,
      title: 'Shim Check',
      status: 'active',
      mode: 'execute',
      baseCommitOid: null,
      baseArchSnapshotId: null,
      contracts: [],
      phases: [],
      nodes: [
        {
          id: 'n1',
          title: 'Node 1',
          dependsOn: [],
          status: 'done',
          ticketId: 't1',
          attempts: [
            {
              runId: 'run-secret-1',
              attempt: 1,
              sessionId: 'worker-1',
              status: 'passed',
              startedAt: '2026-12-08T02:00:00.000Z',
              finishedAt: '2026-12-08T02:00:02.000Z',
            },
          ],
        },
      ],
      createdAt: '2026-12-08T02:00:00.000Z',
      updatedAt: '2026-12-08T02:00:02.000Z',
    };
    const rolesEpic = {
      getEpic: (id: string) => (id === epic.id ? epic : null),
    } as unknown as RolesEpicService;

    // Omitting getRunSteps must still satisfy UI's EpicEvalBundle (= EpicEvalBundle<RunStepV1>).
    const acceptUiBundle = (b: EpicEvalBundle): number => b.attempts.length;
    const bundleWithoutSteps = await exportEpicEvalBundle({ rolesEpic }, { epicId: epic.id, workspaceRoot: workspace });
    expect(acceptUiBundle(bundleWithoutSteps)).toBe(1);

    const bundleWithSteps = await exportEpicEvalBundle(
      {
        rolesEpic,
        getRunSteps: (runId, root) => store.getEntry(runId, root)?.steps ?? [],
      },
      { epicId: epic.id, workspaceRoot: workspace },
    );
    const serialized = JSON.stringify(bundleWithSteps);
    for (const leaked of ['json pw', 'suffix-999', 'json-api-888', 'leak-777', 'leak-666', 'leak-555']) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it('refuses symlink targets and symlinked run-steps directories on read and write', async () => {
    const outsideSecret = join(outsideDir, 'outside.jsonl');
    await writeFile(outsideSecret, '{"kind":"think","position":1,"at":"2026-12-08T02:00:00.000Z","text":{"text":"OUTSIDE","truncated":false}}\n', 'utf8');

    const runStepsDir = join(workspace, '.workbench', 'local', 'run-steps');
    await mkdir(runStepsDir, { recursive: true });
    await symlink(outsideSecret, join(runStepsDir, 'run-sym.jsonl'));

    const store = new RunStepStore({
      persistUiState: true,
      emitChange: () => undefined,
    });

    // Symlink target must not be read into memory.
    expect(store.getEntry('run-sym', workspace)).toBeNull();

    // Recording a step must not append to the symlink target outside workspace.
    store.recordRunStep({
      runId: 'run-sym',
      workspaceRoot: workspace,
      step: {
        kind: 'think',
        at: '2026-12-08T02:00:05.000Z',
        text: { text: 'SHOULD_NOT_LEAK_OUTSIDE', truncated: false },
      },
    });
    const outsideAfter = await readFile(outsideSecret, 'utf8');
    expect(outsideAfter).not.toContain('SHOULD_NOT_LEAK_OUTSIDE');

    // Symlinked run-steps directory itself must also be rejected.
    const ws2 = await mkdtemp(join(tmpdir(), 'dsh-wb-ui-steps-dirsym-'));
    try {
      await mkdir(join(ws2, '.workbench', 'local'), { recursive: true });
      await symlink(outsideDir, join(ws2, '.workbench', 'local', 'run-steps'));
      const store2 = new RunStepStore({ persistUiState: true, emitChange: () => undefined });
      expect(store2.getEntry('outside', ws2)).toBeNull();
      store2.recordRunStep({
        runId: 'escape-write',
        workspaceRoot: ws2,
        step: { kind: 'think', at: '2026-12-08T02:00:06.000Z', text: { text: 'NO_ESCAPE', truncated: false } },
      });
      await expect(readFile(join(outsideDir, 'escape-write.jsonl'), 'utf8')).rejects.toThrow();
    } finally {
      await rm(ws2, { recursive: true, force: true });
    }
  });
});
