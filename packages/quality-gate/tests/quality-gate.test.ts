import { Context } from '@deepseek-ai/cordis';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import * as qualityGatePlugin from '../src/index.js';
import {
  QualityGateService,
  containedByHostStop,
  effectsOf,
  runWitnessCheck,
  unknownCallKindOf,
} from '../src/index.js';

describe('@dsh-workbench/quality-gate', () => {
  let workspace: string;
  let db: DatabaseSync;
  let gate: QualityGateService;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'dsh-wb-gate-'));
    db = new DatabaseSync(':memory:');
    gate = new QualityGateService({ store: wrapDatabaseSync(db) });
  });

  afterEach(async () => {
    gate.close();
    db.close();
    await rm(workspace, { recursive: true, force: true });
  });

  it('classifies K3 tool kinds, containment, effectsOf, and runWitnessCheck accurately', () => {
    expect(unknownCallKindOf('read')).toBe('read_only');
    expect(unknownCallKindOf('code_symbols')).toBe('read_only');
    expect(unknownCallKindOf('graph_look')).toBe('read_only');
    expect(unknownCallKindOf('note_record')).toBe('platform');
    expect(unknownCallKindOf('edit')).toBe('file_edit');
    expect(unknownCallKindOf('write')).toBe('file_edit');
    expect(unknownCallKindOf('bash')).toBe('process');
    expect(unknownCallKindOf('pwsh')).toBe('process');
    expect(unknownCallKindOf('unregistered_tool')).toBe('process');

    expect(containedByHostStop('bash')).toBe(true);
    expect(containedByHostStop('unregistered_tool')).toBe(false);

    expect(
      effectsOf({
        status: 'counted',
        window: { turnTerminal: true, unresolvedCalls: 0 },
        changedFiles: { definite: [], possible: [], definiteOmitted: 0, possibleOmitted: 0 },
        changedLines: { added: 0, deleted: 0 },
      }),
    ).toBe('none');

    expect(
      effectsOf({
        status: 'counted',
        window: { turnTerminal: true, unresolvedCalls: 0 },
        changedFiles: { definite: ['src/a.ts'] },
      }),
    ).toBe('changed');

    expect(
      effectsOf({
        status: 'counted',
        window: { turnTerminal: false, unresolvedCalls: 1 },
        changedFiles: { definite: [] },
      }),
    ).toBe('unknown');

    expect(
      runWitnessCheck({
        run: { state: 'applicable' },
        report: { state: 'present' },
        reads: { state: 'known', paths: ['src/a.ts'] },
        paths: [{ path: 'src/a.ts', state: 'present' }],
        source: 'matched',
        effects: 'none',
      }).outcome,
    ).toBe('PASS');

    expect(
      runWitnessCheck({
        run: { state: 'applicable' },
        report: { state: 'present' },
        reads: { state: 'known', paths: ['src/a.ts'] },
        paths: [{ path: 'src/a.ts', state: 'present' }],
        source: 'not_matched',
        effects: 'none',
      }),
    ).toMatchObject({ outcome: 'INCONCLUSIVE', incompleteCause: 'source_not_matched' });
  });

  it('matches only pre-PR targets and enforces Reviewer path isolation', () => {
    expect(gate.isPrePrInterceptTarget('bash', { command: 'gh pr create --title test' })).toBe(true);
    expect(gate.isPrePrInterceptTarget('pwsh', { command: 'git push origin feat/x' })).toBe(true);
    expect(gate.isPrePrInterceptTarget('bash', { command: 'pnpm test' })).toBe(false);
    expect(gate.isPrePrInterceptTarget('bash', { command: 'git status' })).toBe(false);
    expect(gate.isPrePrInterceptTarget('orchestrator_report', { pr_number: 42 })).toBe(true);
    expect(gate.isPrePrInterceptTarget('orchestrator_report', { state: 'ready' })).toBe(true);
    expect(gate.isPrePrInterceptTarget('orchestrator_report', { state: 'working' })).toBe(false);

    expect(gate.isReviewerPathAllowed('.workbench')).toBe(false);
    expect(gate.isReviewerPathAllowed('.workbench/architecture.json')).toBe(false);
    expect(gate.isReviewerPathAllowed('.git/config')).toBe(false);
    expect(gate.isReviewerPathAllowed('.env')).toBe(false);
    expect(gate.isReviewerPathAllowed('.env.local')).toBe(false);
    expect(gate.isReviewerPathAllowed('src/service.ts')).toBe(true);
  });

  it('persists retry with verbatim truncated stderr -> escalated at maxRetries -> pass in :memory: SQLite', async () => {
    const failingCmd = `node -e "process.stderr.write('BOOM_ERR:' + 'x'.repeat(10000)); process.exit(2)"`;

    const r1 = await gate.evaluatePrePrGate({
      ticketId: 'T-100',
      workspaceRoot: workspace,
      commands: [failingCmd],
      maxRetries: 2,
    });
    expect(r1.attempt).toBe(1);
    expect(r1.verdict).toBe('retry');
    expect(r1.failedCommand).toBe(failingCmd);
    expect(r1.exitCode).toBe(2);
    expect(r1.stderrTail).toBeDefined();
    expect(Buffer.byteLength(r1.stderrTail!, 'utf8')).toBeLessThanOrEqual(8192);
    expect(r1.feedback).toContain(failingCmd);

    const r2 = await gate.evaluatePrePrGate({
      ticketId: 'T-100',
      workspaceRoot: workspace,
      commands: [failingCmd],
      maxRetries: 2,
    });
    expect(r2.attempt).toBe(2);
    expect(r2.verdict).toBe('escalated');
    expect(r2.feedback).toContain('ESCALATED');

    const r3 = await gate.evaluatePrePrGate({
      ticketId: 'T-100',
      workspaceRoot: workspace,
      prNumber: 77,
      commands: ['node -e "process.exit(0)"'],
      maxRetries: 2,
    });
    expect(r3.attempt).toBe(3);
    expect(r3.verdict).toBe('pass');
    expect(r3.k3Effects).toBe('none');

    const runs = gate.listGateRuns('T-100');
    expect(runs).toHaveLength(3);
    expect(runs.map(r => [r.attempt, r.verdict, r.prNumber])).toEqual([
      [1, 'retry', null],
      [2, 'escalated', null],
      [3, 'pass', 77],
    ]);
  });

  it('intercepts worker-* pre-PR calls via Cordis tools/pre-execute waterfall and allows normal commands', async () => {
    const ctx = new Context();
    const fork = await ctx.plugin(qualityGatePlugin, {
      maxRetries: 2,
      commands: [`node -e "process.stderr.write('RAW_FAIL_STDERR'); process.exit(1)"`],
      runFormalDiff: false,
      runDuplicateCheck: false,
      defaultWorkspaceRoot: workspace,
    });

    expect(ctx.get('qualityGate')).toBeDefined();

    // Normal test command should pass through tools/pre-execute untouched.
    const normalDecision = await (ctx as unknown as {
      waterfall: (event: string, exec: unknown, next: () => Promise<{ kind: string }>) => Promise<{ kind: string; reason?: string }>;
    }).waterfall(
      'tools/pre-execute',
      {
        name: 'bash',
        arguments: { command: 'pnpm test' },
        agent: { id: 'worker-T-200' },
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'allow' }),
    );
    expect(normalDecision.kind).toBe('allow');

    // gh pr create on worker-T-200 should be denied with verbatim stderr on attempt 1 (retry) and escalated on attempt 2.
    const d1 = await (ctx as unknown as {
      waterfall: (event: string, exec: unknown, next: () => Promise<{ kind: string }>) => Promise<{ kind: string; reason?: string }>;
    }).waterfall(
      'tools/pre-execute',
      {
        name: 'bash',
        arguments: { command: 'gh pr create --title demo' },
        agent: { id: 'worker-T-200' },
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'allow' }),
    );
    expect(d1.kind).toBe('deny');
    expect(d1.reason).toContain('RAW_FAIL_STDERR');

    const d2 = await (ctx as unknown as {
      waterfall: (event: string, exec: unknown, next: () => Promise<{ kind: string }>) => Promise<{ kind: string; reason?: string }>;
    }).waterfall(
      'tools/pre-execute',
      {
        name: 'orchestrator_report',
        arguments: { state: 'ready', pr_number: 88 },
        agent: { id: 'worker-T-200' },
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'allow' }),
    );
    expect(d2.kind).toBe('deny');
    expect(d2.reason).toContain('ESCALATED');

    await fork.dispose();
  });
});
