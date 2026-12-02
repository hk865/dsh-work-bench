import { execFile } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import { wrapDatabaseSync, type WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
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

  it('strict 门禁检查在缺少服务、半初始化知识库、已提交但被删除及重复检测 rejected 时 fail-closed，未初始化仓库返回 not_applicable', async () => {
    const execFileAsync = promisify(execFile);

    // 1) 缺少 workbenchGraph / codeAnalysis 服务时必须判定失败，不得 silently pass。
    const missingServicesGate = new QualityGateService({ store: wrapDatabaseSync(db) });
    try {
      const missingRes = await missingServicesGate.evaluatePrePrGate({
        ticketId: 'T-STRICT-1',
        workspaceRoot: workspace,
        runFormalDiff: true,
        runDuplicateCheck: true,
        maxRetries: 2,
      });
      expect(missingRes.verdict).toBe('retry');
      expect(missingRes.formalDiffCheck?.status).toBe('failed');
      expect(missingRes.duplicateCheck?.status).toBe('failed');
    } finally {
      missingServicesGate.close();
    }

    // 2) 未初始化的空仓库应明确标记 formalDiffCheck=not_applicable 且 verdict=pass。
    const fakeGraph = {
      compareArchitecture: async () => ({
        status: 'missing',
        issues: [],
        findings: [],
        catalogConflicts: [],
      }),
    } as unknown as WorkbenchGraphService;
    const fakeAnalysis = {
      analyzeWorkspaceDiff: async () => ({ status: 'not_git', reason: 'not git repo' }),
    } as unknown as CodeAnalysisService;

    const okUninitializedGate = new QualityGateService({
      store: wrapDatabaseSync(db),
      resolveWorkbenchGraph: () => fakeGraph,
      resolveCodeAnalysis: () => fakeAnalysis,
    });
    try {
      const uninitRes = await okUninitializedGate.evaluatePrePrGate({
        ticketId: 'T-STRICT-2',
        workspaceRoot: workspace,
        runFormalDiff: true,
        runDuplicateCheck: true,
      });
      expect(uninitRes.verdict).toBe('pass');
      expect(uninitRes.formalDiffCheck?.status).toBe('not_applicable');
      expect(uninitRes.duplicateCheck?.status).toBe('not_applicable');
    } finally {
      okUninitializedGate.close();
    }

    // 3) 若 .workbench 目录存在但缺少 architecture.json（半初始化），或 HEAD 曾提交后被删，必须失败。
    await mkdir(join(workspace, '.workbench'), { recursive: true });
    const halfInitGate = new QualityGateService({
      store: wrapDatabaseSync(db),
      resolveWorkbenchGraph: () => fakeGraph,
      resolveCodeAnalysis: () => fakeAnalysis,
    });
    try {
      const halfRes = await halfInitGate.evaluatePrePrGate({
        ticketId: 'T-STRICT-3',
        workspaceRoot: workspace,
        runFormalDiff: true,
        runDuplicateCheck: false,
      });
      expect(halfRes.verdict).toBe('retry');
      expect(halfRes.formalDiffCheck?.status).toBe('failed');
    } finally {
      halfInitGate.close();
    }

    // 在真实 Git 仓库中提交 .workbench/architecture.json 后整目录删除 -> gitHeadHasPath 命中 -> failed。
    await execFileAsync('git', ['init'], { cwd: workspace });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace });
    await writeFile(join(workspace, '.workbench/architecture.json'), '{"modules":[]}', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: workspace });
    await execFileAsync('git', ['commit', '-m', 'init kb'], { cwd: workspace });
    await rm(join(workspace, '.workbench'), { recursive: true, force: true });

    const deletedKbGate = new QualityGateService({
      store: wrapDatabaseSync(db),
      resolveWorkbenchGraph: () => fakeGraph,
      resolveCodeAnalysis: () => fakeAnalysis,
    });
    try {
      const deletedRes = await deletedKbGate.evaluatePrePrGate({
        ticketId: 'T-STRICT-4',
        workspaceRoot: workspace,
        runFormalDiff: true,
        runDuplicateCheck: false,
      });
      expect(deletedRes.verdict).toBe('retry');
      expect(deletedRes.formalDiffCheck?.status).toBe('failed');
    } finally {
      deletedKbGate.close();
    }

    // 4) analyzeWorkspaceDiff 返回 rejected 时必须失败。
    const rejectedAnalysis = {
      analyzeWorkspaceDiff: async () => ({ status: 'rejected', reason: 'scan timeout' }),
    } as unknown as CodeAnalysisService;
    const dupFailGate = new QualityGateService({
      store: wrapDatabaseSync(db),
      resolveWorkbenchGraph: () => fakeGraph,
      resolveCodeAnalysis: () => rejectedAnalysis,
    });
    try {
      const dupRes = await dupFailGate.evaluatePrePrGate({
        ticketId: 'T-STRICT-5',
        workspaceRoot: workspace,
        runFormalDiff: false,
        runDuplicateCheck: true,
      });
      expect(dupRes.verdict).toBe('retry');
      expect(dupRes.duplicateCheck?.status).toBe('failed');
    } finally {
      dupFailGate.close();
    }
  });

  it('tools/pre-execute 信号已中止时返回 cancel 且不写入 gate_runs 失败记录', async () => {
    const ctx = new Context();
    const fork = await ctx.plugin(qualityGatePlugin, {
      maxRetries: 2,
      commands: ['node -e "process.exit(0)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
    });
    try {
      const ac = new AbortController();
      ac.abort(new Error('caller cancelled'));
      const decision = await (ctx as unknown as {
        waterfall: (event: string, exec: unknown, next: () => Promise<{ kind: string }>) => Promise<{ kind: string }>;
      }).waterfall(
        'tools/pre-execute',
        {
          name: 'orchestrator_report',
          arguments: { state: 'ready' },
          agent: { id: 'worker-T-CANCEL' },
          signal: ac.signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(decision.kind).toBe('cancel');
      expect(ctx.qualityGate.listGateRuns('T-CANCEL')).toHaveLength(0);
    } finally {
      await fork.dispose();
    }
  });
});
