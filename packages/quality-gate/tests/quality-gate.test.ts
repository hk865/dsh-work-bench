import { execFile } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeAnalysisService } from '@dsh-workbench/code-analysis';
import * as workbenchGraphPlugin from '@dsh-workbench/workbench-graph';
import {
  captureWorkspaceAnchor,
  wrapDatabaseSync,
  type WorkbenchGraphService,
  type WorkspaceAnchor,
} from '@dsh-workbench/workbench-graph';
import * as qualityGatePlugin from '../src/index.js';
import {
  QualityGateService,
  canRelease,
  containedByHostStop,
  createAgentK3Tracker,
  effectsOf,
  reduceVerification,
  runWitnessCheck,
  summarizeNodeStates,
  unknownCallKindOf,
  type CheckRunView,
  type NodeSummaryInput,
  type VerificationPolicy,
} from '../src/index.js';

function reviewerGuardDecision(guards: Array<(exec: unknown) => unknown>, name: string, args: Record<string, unknown> = {}) {
  const exec = { name, arguments: args, agent: { id: 'reviewer-main', preset: 'dsh-workbench-reviewer' } };
  return guards.map(guard => guard(exec)).find(Boolean);
}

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
    expect(unknownCallKindOf('graph_lint')).toBe('read_only');
    expect(unknownCallKindOf('note_record')).toBe('platform');
    expect(unknownCallKindOf('graph_maintain')).toBe('platform');
    expect(containedByHostStop('graph_lint')).toBe(true);
    expect(containedByHostStop('graph_maintain')).toBe(true);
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

    for (const path of ['.workbench/architecture.json', '.workbench/modules/auth.md', '.workbench/notes/n1.md', '.workbench/skills/rework-triage.md']) {
      expect(gate.isReviewerPathAllowed(path), path).toBe(true);
    }
    expect(gate.isReviewerPathAllowed('.workbench/architecture.json', { allowKnowledgeDir: false })).toBe(false);
    expect(gate.isReviewerPathAllowed('.workbench', { allowKnowledgeDir: false })).toBe(false);
    expect(gate.isReviewerPathAllowed('.workbench/local')).toBe(false);
    expect(gate.isReviewerPathAllowed('.workbench/local/state.db')).toBe(false);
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

  it.each([
    ['advisory', 'blocking', 'advisory', 'failed'],
    ['blocking', 'advisory', 'failed', 'advisory'],
  ] as const)('enforces formal=%s and duplicates=%s with filtered Reviewer evidence', async (
    formalDiffMode, duplicateCheckMode, formalStatus, duplicateStatus,
  ) => {
    const finding = { kind: 'import_undeclared', moduleId: 'core', path: 'src/a.ts', detail: 'undeclared import' };
    const cycle = { kind: 'cycle', moduleId: null, path: null, detail: 'module cycle' };
    const findings = [finding, cycle, { ...finding, path: '.workbench/local/state' }];
    const first = { path: 'src/a.ts', line: 1 };
    const second = { path: 'src/b.ts', line: 2 };
    const pair = { kind: 'definition', name: 'shared', first, second };
    const flat = { fileA: first.path, fileB: second.path };
    const candidates = [
      pair, flat,
      { path: '.env' },
      { ...flat, fileA: '.git/config' },
      { ...flat, fileB: '.env.local' },
      { paths: [first.path, '.workbench/local/state'] },
      { ...pair, first: { ...first, path: '.git/HEAD' } },
      { ...pair, second: { ...second, path: '.env' } },
    ];
    const graph = {
      compareArchitecture: async () => ({
        status: 'ready', catalogConflicts: [], findings: findings.map(f => ({ ...f, certainty: 'proven' })),
      }),
    } as unknown as WorkbenchGraphService;
    const analysis = {
      analyzeWorkspaceDiff: async () => ({ status: 'ready', duplicates: { candidates } }),
    } as unknown as CodeAnalysisService;
    const invokeReviewer = vi.fn(async (_input: qualityGatePlugin.ReviewerJudgeInput) => ({ verdict: 'pass' as const }));
    const mixedGate = new QualityGateService({
      store: wrapDatabaseSync(db), resolveWorkbenchGraph: () => graph, resolveCodeAnalysis: () => analysis, invokeReviewer,
    });
    try {
      const result = await mixedGate.evaluatePrePrGate({
        ticketId: 'T-MIXED', workspaceRoot: workspace, runFormalDiff: true, runDuplicateCheck: true,
        formalDiffMode, duplicateCheckMode,
      });
      expect(result.verdict).toBe('retry');
      expect(result.formalDiffCheck).toMatchObject({ status: formalStatus, count: findings.length });
      expect(result.duplicateCheck).toMatchObject({ status: duplicateStatus, count: candidates.length });
      expect(invokeReviewer).toHaveBeenCalledTimes(1);
      const [input] = invokeReviewer.mock.calls[0]!;
      expect(input.deterministicPassed).toBe(false);
      expect(input.advisoryEvidence).toStrictEqual({
        formalDiffCheck: result.formalDiffCheck,
        archFindings: [finding, cycle],
        duplicateCheck: result.duplicateCheck,
        duplicateCandidates: [pair, flat],
      });
    } finally {
      mixedGate.close();
    }
  });

  it('门禁默认向 Reviewer 提供 advisory 证据，显式 blocking 时 fail-closed，未初始化仓库返回 not_applicable', async () => {
    const execFileAsync = promisify(execFile);
    const invokeReviewer = vi.fn(async () => ({
      verdict: 'pass' as const,
      reviewerSessionId: 'rev-advisory',
      findingsCount: 0,
    }));
    const missingServicesGate = new QualityGateService({ store: wrapDatabaseSync(db), invokeReviewer });
    try {
      const checks = { workspaceRoot: workspace, runFormalDiff: true, runDuplicateCheck: true, maxRetries: 2 };
      const advisory = await missingServicesGate.evaluatePrePrGate({ ...checks, ticketId: 'T-ADVISORY-1' });
      expect(advisory.verdict).toBe('pass');
      expect(advisory.formalDiffCheck?.status).toBe('advisory');
      expect(advisory.duplicateCheck?.status).toBe('advisory');
      expect(advisory.feedback).toContain('[ADVISORY]');
      expect(invokeReviewer).toHaveBeenCalledWith(expect.objectContaining({
        advisoryEvidence: {
          formalDiffCheck: advisory.formalDiffCheck,
          archFindings: [],
          duplicateCheck: advisory.duplicateCheck,
          duplicateCandidates: [],
        },
      }));

      const missingRes = await missingServicesGate.evaluatePrePrGate({
        ...checks,
        ticketId: 'T-STRICT-1',
        formalDiffMode: 'blocking',
        duplicateCheckMode: 'blocking',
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
        formalDiffMode: 'blocking',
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
        formalDiffMode: 'blocking',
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
        duplicateCheckMode: 'blocking',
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

  it('双轴归约器与节点摘要：防缺项/重复/在途/过时误放行，防第 #13 号失败节点被折叠隐藏', () => {
    const anchorA: WorkspaceAnchor = {
      kind: 'git',
      scope: 'workspace',
      branch: 'feat/demo',
      headOid: '1111111111111111111111111111111111111111',
      worktreeDirty: false,
      capturedAt: '2026-12-03T05:00:00.000Z',
    };
    const anchorB: WorkspaceAnchor = {
      ...anchorA,
      headOid: '2222222222222222222222222222222222222222',
    };
    const policy: VerificationPolicy = {
      requiredDeterministicKeys: ['cmd:checks', 'arch:formal_diff', 'code:duplicates'],
      requiredInvariantKeys: ['inv:contract'],
    };

    const basePassedRun: CheckRunView = {
      runId: 'gate_1',
      ticketId: 'T-RED-1',
      attempt: 1,
      inFlight: false,
      verdict: 'pass',
      k3Effects: 'none',
      anchor: anchorA,
      outcomes: [
        { key: 'cmd:checks', tier: 'deterministic', status: 'passed', count: 1 },
        { key: 'arch:formal_diff', tier: 'deterministic', status: 'passed', count: 0 },
        { key: 'code:duplicates', tier: 'deterministic', status: 'passed', count: 0 },
        { key: 'inv:contract', tier: 'invariants', status: 'passed', count: 0 },
        { key: 'judge:reviewer', tier: 'model_judge', status: 'passed', count: 0 },
      ],
    };

    expect(reduceVerification(basePassedRun, anchorA, policy)).toMatchObject({
      conclusion: 'verified_pass',
      coverage: 'complete',
      anchorFreshness: 'current',
    });
    expect(canRelease(basePassedRun, anchorA, policy)).toMatchObject({
      allowed: true,
      via: 'verified_pass',
    });

    // 1) 缺失、disabled 或重复必需键必须标记 partial 并阻断放行。
    const missingOutcomeRun: CheckRunView = {
      ...basePassedRun,
      outcomes: basePassedRun.outcomes.filter(o => o.key !== 'arch:formal_diff'),
    };
    expect(reduceVerification(missingOutcomeRun, anchorA, policy)).toMatchObject({
      coverage: 'partial',
      conclusion: 'unverified',
      missingRequiredKeys: ['arch:formal_diff'],
    });
    expect(canRelease(missingOutcomeRun, anchorA, policy).allowed).toBe(false);

    const disabledOutcomeRun: CheckRunView = {
      ...basePassedRun,
      outcomes: basePassedRun.outcomes.map(o =>
        o.key === 'code:duplicates' ? { ...o, status: 'disabled' as const } : o,
      ),
    };
    expect(reduceVerification(disabledOutcomeRun, anchorA, policy)).toMatchObject({
      coverage: 'partial',
      disabledKeys: ['code:duplicates'],
    });
    expect(canRelease(disabledOutcomeRun, anchorA, policy).allowed).toBe(false);

    const duplicateOutcomeRun: CheckRunView = {
      ...basePassedRun,
      outcomes: [
        ...basePassedRun.outcomes,
        { key: 'cmd:checks', tier: 'deterministic', status: 'passed', count: 1 },
      ],
    };
    expect(reduceVerification(duplicateOutcomeRun, anchorA, policy)).toMatchObject({
      coverage: 'partial',
      duplicateKeys: ['cmd:checks'],
    });
    expect(canRelease(duplicateOutcomeRun, anchorA, policy).allowed).toBe(false);

    // 2) 在途状态拒绝回退且拒绝任何放行（含人工审批）；过时锚点阻断；K3 非 none 阻断。
    const inFlightRun: CheckRunView = { ...basePassedRun, inFlight: true };
    expect(reduceVerification(inFlightRun, anchorA, policy).conclusion).toBe('in_flight');
    expect(
      canRelease(inFlightRun, anchorA, policy, {
        approvedBy: 'alice',
        approvedAt: '2026-12-03T05:01:00.000Z',
        anchor: anchorA,
      }).allowed,
    ).toBe(false);

    expect(reduceVerification(basePassedRun, anchorB, policy).conclusion).toBe('stale');
    expect(canRelease(basePassedRun, anchorB, policy).allowed).toBe(false);

    for (const k3 of ['unknown', 'changed'] as const) {
      const k3Blocked: CheckRunView = { ...basePassedRun, k3Effects: k3 };
      expect(canRelease(k3Blocked, anchorA, policy).allowed).toBe(false);
    }

    // 3) 模型裁判通过永不能覆盖确定性失败；人工审批仅在匹配同一 currentAnchor 时生效。
    const detFailJudgePassRun: CheckRunView = {
      ...basePassedRun,
      verdict: 'escalated',
      outcomes: basePassedRun.outcomes.map(o =>
        o.key === 'cmd:checks' ? { ...o, status: 'failed' as const, count: 1, reason: 'exit 1' } : o,
      ),
    };
    const detFailSummary = reduceVerification(detFailJudgePassRun, anchorA, policy);
    expect(detFailSummary.conclusion).toBe('verified_fail');
    expect(detFailSummary.judgePassed).toBe(true);
    expect(detFailSummary.deterministicOrInvariantFailed).toBe(true);
    expect(canRelease(detFailJudgePassRun, anchorA, policy).allowed).toBe(false);

    expect(
      canRelease(detFailJudgePassRun, anchorB, policy, {
        approvedBy: 'hyh',
        approvedAt: '2026-12-03T05:02:00.000Z',
        anchor: anchorA,
        reason: 'old commit approval',
      }),
    ).toMatchObject({
      allowed: false,
      blockers: expect.arrayContaining(['human_approval_anchor_mismatch']),
    });
    expect(
      canRelease(detFailJudgePassRun, anchorB, policy, {
        approvedBy: 'hyh',
        approvedAt: '2026-12-03T05:03:00.000Z',
        anchor: anchorB,
        reason: 'verified after reviewing stale diff on branch HEAD',
      }),
    ).toMatchObject({ allowed: true, via: 'human_approval' });

    // 4) 15 个节点中第 #13 号为 failed，即便分页折叠 limit=5 也必须置顶感知。
    const nodes15: NodeSummaryInput[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `node-${idx + 1}`,
      title: `Task ${idx + 1}`,
      status: idx + 1 === 13 ? 'failed' : 'done',
    }));
    const subtreeSummary = summarizeNodeStates(nodes15, { limit: 5 });
    expect(subtreeSummary.total).toBe(15);
    expect(subtreeSummary.counts.failed).toBe(1);
    expect(subtreeSummary.counts.done).toBe(14);
    expect(subtreeSummary.topSeverityNodeId).toBe('node-13');
    expect(subtreeSummary.attentionNodeIds).toEqual(['node-13']);
    expect(subtreeSummary.visibleNodes).toHaveLength(5);
    expect(subtreeSummary.foldedCount).toBe(10);
  });

  it('QualityGateService 集成 InvariantChecker、盲审路径隔离、Tier1/Tier2 升级与在途视图锁定', async () => {
    const execFileAsync = promisify(execFile);
    await execFileAsync('git', ['init'], { cwd: workspace });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace });
    await writeFile(join(workspace, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: workspace });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: workspace });

    const reviewerInputs = vi.fn();
    let releaseReviewer!: () => void;
    let notifyReviewerEntered: (() => void) | undefined;
    let holdReviewer = false;

    const svc = new QualityGateService({
      store: wrapDatabaseSync(db),
      invokeReviewer: async input => {
        reviewerInputs(input);
        if (holdReviewer) {
          await new Promise<void>(resolve => {
            releaseReviewer = resolve;
            notifyReviewerEntered?.();
          });
        }
        return { verdict: 'pass', reviewerSessionId: 'rev-sess-42', findingsCount: 0 };
      },
    });

    try {
      let allowInvariant = false;
      const disposeChecker = svc.registerInvariantChecker({
        key: 'inv:no-forbidden-export',
        run: () => (allowInvariant ? { status: 'passed', count: 0 } : { status: 'failed', count: 1, reason: 'bad export' }),
      });

      // Attempt 1 & 2 (maxRetries=2): 不变量失败 + 裁判 pass 绝不可覆盖失败；第2次升级 tier1_direction。
      const changed = ['src/core.ts', '.workbench/architecture.json', '.workbench/notes/a.md', '.workbench/local/state.db', '.git/HEAD', '.env.local'];
      const r1 = await svc.evaluatePrePrGate({
        ticketId: 'T-SVC-1',
        workspaceRoot: workspace,
        runDuplicateCheck: true,
        changedPaths: changed,
        maxRetries: 2,
      });
      expect(r1.verdict).toBe('retry');
      expect(r1.rescueTier).toBeUndefined();
      expect(r1.reviewerSessionId).toBe('rev-sess-42');
      expect(r1.duplicateCheck?.status).toBe('advisory');
      expect(reviewerInputs).toHaveBeenNthCalledWith(1, expect.objectContaining({
        changedPaths: expect.arrayContaining(['src/core.ts', '.workbench/architecture.json', '.workbench/notes/a.md']),
        advisoryEvidence: expect.anything(),
      }));
      expect(reviewerInputs.mock.calls[0]![0].changedPaths).toHaveLength(3);

      const r2 = await svc.evaluatePrePrGate({
        ticketId: 'T-SVC-1',
        workspaceRoot: workspace,
        changedPaths: changed,
        maxRetries: 2,
      });
      expect(r2.verdict).toBe('escalated');
      expect(r2.rescueTier).toBe('tier1_direction');

      // Attempt 3 仍失败（attempt > maxRetries）升级为 tier2_handoff。
      const r3 = await svc.evaluatePrePrGate({
        ticketId: 'T-SVC-1',
        workspaceRoot: workspace,
        changedPaths: changed,
        maxRetries: 2,
      });
      expect(r3.verdict).toBe('escalated');
      expect(r3.rescueTier).toBe('tier2_handoff');

      // 恢复通过并写入历史 pass 记录，随后启动在途运行并确认视图禁止回退。
      allowInvariant = true;
      const r4 = await svc.evaluatePrePrGate({
        ticketId: 'T-SVC-1',
        workspaceRoot: workspace,
        changedPaths: changed,
        commands: ['node -e "process.exit(0)"'],
        maxRetries: 2,
      });
      expect(r4.verdict).toBe('pass');
      const settledView = svc.getLatestCheckRunView('T-SVC-1');
      expect(settledView?.inFlight).toBe(false);
      expect(settledView?.verdict).toBe('pass');
      expect(settledView?.anchor?.kind).toBe('git');

      const currentAnchor = await captureWorkspaceAnchor(workspace, 'workspace');
      // 未开启 runFormalDiff/runDuplicateCheck 时若策略强制要求它们，则必须判定为 partial/unverified。
      expect(
        reduceVerification(settledView, currentAnchor, {
          requiredDeterministicKeys: ['cmd:checks', 'arch:formal_diff', 'code:duplicates'],
          requiredInvariantKeys: ['inv:no-forbidden-export'],
        }),
      ).toMatchObject({
        conclusion: 'unverified',
        coverage: 'partial',
        disabledKeys: ['arch:formal_diff', 'code:duplicates'],
      });
      // 策略与实际开启的确定性检查对齐时，同一锚点下归约为 verified_pass。
      expect(
        reduceVerification(settledView, currentAnchor, {
          requiredDeterministicKeys: ['cmd:checks'],
          requiredInvariantKeys: ['inv:no-forbidden-export'],
          requireModelJudge: true,
        }).conclusion,
      ).toBe('verified_pass');

      holdReviewer = true;
      const enteredReviewer = new Promise<void>(resolve => {
        notifyReviewerEntered = resolve;
      });
      const inFlightPromise = svc.evaluatePrePrGate({
        ticketId: 'T-SVC-1',
        workspaceRoot: workspace,
        changedPaths: ['src/core.ts'],
        commands: ['node -e "process.exit(0)"'],
        maxRetries: 2,
      });
      // 确定性等待进入 invokeReviewer 挂起点，避免子进程启动耗时导致的定时器竞态。
      await enteredReviewer;
      expect(svc.hasInFlightEvaluation('T-SVC-1')).toBe(true);
      const liveView = svc.getLatestCheckRunView('T-SVC-1');
      expect(liveView).toMatchObject({
        inFlight: true,
        verdict: null,
        outcomes: [],
        anchor: null,
      });

      releaseReviewer();
      await inFlightPromise;
      expect(svc.hasInFlightEvaluation('T-SVC-1')).toBe(false);
      disposeChecker();
      expect(svc.listInvariantCheckers()).toHaveLength(0);
    } finally {
      svc.close();
    }
  });

  it('Cordis tools.guard 允许 Reviewer 只读查验并拦截写入与受限路径，Per-Agent K3 采集器按窗口精确配对', async () => {
    const tracker = createAgentK3Tracker();
    expect(effectsOf(tracker.snapshot('cold-agent'))).toBe('unknown');

    const callKey = tracker.recordPreExecute('worker-1', 'read', 'call-1');
    expect(callKey).toBe('id:call-1');
    expect(effectsOf(tracker.snapshot('worker-1'))).toBe('unknown');

    tracker.recordToolResult('worker-1', 'read', { callId: 'call-1', isError: false });
    expect(effectsOf(tracker.snapshot('worker-1'))).toBe('none');

    const ctx = new Context();
    const guards: Array<(exec: unknown) => unknown> = [];
    (ctx as unknown as { provide(name: string, val: unknown): void }).provide('tools', {
      guard: (fn: (exec: unknown) => unknown) => {
        guards.push(fn);
        return () => undefined;
      },
    });
    const fork = await ctx.plugin(qualityGatePlugin, {
      maxRetries: 2,
      commands: ['node -e "process.exit(0)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      defaultWorkspaceRoot: workspace,
    });

    try {
      const toolDenied = { info: { code: 'REVIEWER_TOOL_DENIED' } };
      const pathDenied = { info: { code: 'REVIEWER_PATH_DENIED' } };
      for (const name of ['graph_look', 'graph_find', 'graph_lint']) {
        expect(reviewerGuardDecision(guards, name), name).toBeUndefined();
      }
      expect(reviewerGuardDecision(guards, 'read', { path: '.workbench/architecture.json' })).toBeUndefined();
      for (const name of ['note_record', 'graph_maintain', 'write', 'edit', 'patch']) {
        expect(reviewerGuardDecision(guards, name), name).toMatchObject(toolDenied);
      }

      for (const shell of ['bash', 'pwsh', 'sh', 'shell', 'exec']) {
        for (const command of ['pnpm test', 'git diff', 'tsc --noEmit', 'rg foo src']) {
          expect(reviewerGuardDecision(guards, shell, { command }), `${shell}: ${command}`).toBeUndefined();
        }
        for (const command of ['rm -rf tmp', 'git commit -m x', 'echo a > src/a.ts', 'bash -c pwd']) {
          expect(reviewerGuardDecision(guards, shell, { command }), `${shell}: ${command}`).toMatchObject(toolDenied);
        }
        for (const command of [
          'cat .env', 'ls .workbench/local', 'cat .git/config',
          'cat ../secret', 'cat /etc/passwd', 'grep -f/etc/passwd src/a.ts',
        ]) {
          expect(reviewerGuardDecision(guards, shell, { command }), `${shell}: ${command}`).toMatchObject(pathDenied);
        }
      }

      for (const path of ['.workbench/local/db.sqlite', '.git/config']) {
        expect(reviewerGuardDecision(guards, 'read', { paths: ['src/a.ts', path] }), path).toMatchObject(pathDenied);
      }
      expect(reviewerGuardDecision(guards, 'grep', { cwd: '.workbench/local', query: 'state' })).toMatchObject(pathDenied);
      for (const name of ['workspace_diff', 'code_symbols']) {
        expect(reviewerGuardDecision(guards, name, { prefix: '.workbench/local' }), name).toMatchObject(pathDenied);
      }

      // 显式非 reviewer preset 优先于 reviewer-* ID 前缀，不应误触发 Reviewer 禁令。
      const nonReviewerAllowed = guards
        .map(fn =>
          fn({
            name: 'note_record',
            arguments: {},
            agent: { id: 'reviewer-named-scribe', preset: 'dsh-workbench-scribe' },
          }),
        )
        .find(Boolean);
      expect(nonReviewerAllowed).toBeUndefined();

      const wf = (ctx as unknown as {
        waterfall: (event: string, exec: unknown, next: () => Promise<{ kind: string }>) => Promise<{ kind: string }>;
      }).waterfall.bind(ctx);
      const emit = (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit.bind(ctx);

      // 1) 冷启动无观测活动时触发 gh pr create -> K3 判为 unknown 并拒绝（retry）。
      const coldDecision = await wf(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title cold' },
          agent: { id: 'worker-K3-1' },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(coldDecision.kind).toBe('deny');
      expect(ctx.qualityGate.getLatestGateRun('K3-1')?.k3Effects).toBe('unknown');

      // 2) 未配对 read (仅 pre-execute 无 result) -> 仍为 unknown。
      await wf(
        'tools/pre-execute',
        {
          id: 'c-unpaired',
          name: 'read',
          arguments: { path: 'src/a.ts' },
          agent: { id: 'worker-K3-2' },
        },
        async () => ({ kind: 'allow' }),
      );
      const unpairedDecision = await wf(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title unpaired' },
          agent: { id: 'worker-K3-2' },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(unpairedDecision.kind).toBe('deny');
      expect(ctx.qualityGate.getLatestGateRun('K3-2')?.k3Effects).toBe('unknown');

      // 3) 干净配对 read (pre-execute + result) 后触发 gh pr create -> k3Effects=none 且放行；随后窗口自动轮转。
      await wf(
        'tools/pre-execute',
        {
          id: 'c-clean-read',
          name: 'read',
          arguments: { path: 'src/a.ts' },
          agent: { id: 'worker-K3-3' },
        },
        async () => ({ kind: 'allow' }),
      );
      emit(
        'tools/result',
        { id: 'c-clean-read', name: 'read', arguments: { path: 'src/a.ts' }, agent: { id: 'worker-K3-3' } },
        { isError: false },
      );
      const cleanDecision = await wf(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title clean' },
          agent: { id: 'worker-K3-3' },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(cleanDecision.kind).toBe('allow');
      expect(ctx.qualityGate.getLatestGateRun('K3-3')?.k3Effects).toBe('none');

      // 窗口轮转后再次未观测任何调用直接推 PR -> 必须重新回到 unknown。
      const afterRotateDecision = await wf(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title stale-window' },
          agent: { id: 'worker-K3-3' },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(afterRotateDecision.kind).toBe('deny');
      expect(ctx.qualityGate.getLatestGateRun('K3-3')?.k3Effects).toBe('unknown');

      // 4) 同窗口即使存在一次干净 read，只要后续出现结构化 { status: 'rejected' } 返回，K3 仍须记为 unknown 并阻断放行。
      await wf(
        'tools/pre-execute',
        {
          id: 'c-clean-before-rej',
          name: 'read',
          arguments: { path: 'src/a.ts' },
          agent: { id: 'worker-K3-4' },
        },
        async () => ({ kind: 'allow' }),
      );
      emit(
        'tools/result',
        { id: 'c-clean-before-rej', name: 'read', arguments: { path: 'src/a.ts' }, agent: { id: 'worker-K3-4' } },
        { isError: false },
      );
      await wf(
        'tools/pre-execute',
        {
          id: 'c-rejected',
          name: 'note_record',
          arguments: { note_id: 'n1' },
          agent: { id: 'worker-K3-4' },
        },
        async () => ({ kind: 'allow' }),
      );
      emit(
        'tools/result',
        { id: 'c-rejected', name: 'note_record', arguments: { note_id: 'n1' }, agent: { id: 'worker-K3-4' } },
        { status: 'rejected', reason: 'stale write_rev' },
      );
      const rejectedDecision = await wf(
        'tools/pre-execute',
        {
          name: 'bash',
          arguments: { command: 'gh pr create --title rejected-k3' },
          agent: { id: 'worker-K3-4' },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'allow' }),
      );
      expect(rejectedDecision.kind).toBe('deny');
      expect(ctx.qualityGate.getLatestGateRun('K3-4')?.k3Effects).toBe('unknown');
    } finally {
      await fork.dispose();
    }
  });

  it('qualityGate 先于 workbenchGraph 加载时，待图服务就绪后自动重绑至同一共享 SQLite 存储', async () => {
    const ctx = new Context();
    const gateFork = await ctx.plugin(qualityGatePlugin, {
      maxRetries: 2,
      commands: ['node -e "process.exit(0)"'],
      runFormalDiff: false,
      runDuplicateCheck: false,
      defaultWorkspaceRoot: workspace,
    });
    const graphFork = await ctx.plugin(workbenchGraphPlugin, {
      dbPath: ':memory:',
      registerTools: false,
    });

    try {
      // 等待 Cordis inject(['workbenchGraph']) 完成回调。
      await new Promise(resolve => setTimeout(resolve, 20));
      const sharedStore = ctx.workbenchGraph.getSqlStore();
      expect(ctx.qualityGate.getSqlStore()).toBe(sharedStore);

      await ctx.qualityGate.evaluatePrePrGate({
        ticketId: 'T-REBIND-1',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(0)"'],
      });
      const row = sharedStore.db
        .prepare('SELECT ticket_id FROM workbench_gate_runs WHERE ticket_id = ?')
        .get('T-REBIND-1') as { ticket_id?: string } | undefined;
      expect(row?.ticket_id).toBe('T-REBIND-1');
    } finally {
      await gateFork.dispose();
      await graphFork.dispose();
    }
  });

  it('M5-B 串联多轮验证链、触发 3 轮自动返工封顶并持久化未知副作用复核与 release 阻断', async () => {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    const gate = new QualityGateService({ store });
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: workspace });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace });
      await writeFile(join(workspace, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(workspace, 'index.ts'), 'export const a = 1;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: workspace });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: workspace });
      const r1 = await gate.evaluatePrePrGate({
        ticketId: 'T-CHAIN-1',
        repoKey: 'repo-chain',
        epicId: 'epic-chain',
        nodeId: 'n-chain',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(1)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        reworkCap: 3,
      });
      expect(r1.ordinal).toBe(1);
      expect(r1.predecessorRunId).toBeNull();
      expect(r1.verdict).toBe('retry');
      expect(r1.stopReason).toBeNull();

      const r2 = await gate.evaluatePrePrGate({
        ticketId: 'T-CHAIN-1',
        repoKey: 'repo-chain',
        epicId: 'epic-chain',
        nodeId: 'n-chain',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(1)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        reworkCap: 3,
      });
      expect(r2.ordinal).toBe(2);
      expect(r2.predecessorRunId).toBe(r1.id);
      expect(r2.verdict).toBe('retry');

      // 第 3 轮触发自动返工上限并输出 stopReason=auto_rework_cap_reached。
      const r3 = await gate.evaluatePrePrGate({
        ticketId: 'T-CHAIN-1',
        repoKey: 'repo-chain',
        epicId: 'epic-chain',
        nodeId: 'n-chain',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(1)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        reworkCap: 3,
      });
      expect(r3.ordinal).toBe(3);
      expect(r3.predecessorRunId).toBe(r2.id);
      expect(r3.verdict).toBe('escalated');
      expect(r3.stopReason).toBe('auto_rework_cap_reached');

      const chain = gate.listVerificationChain({
        repoKey: 'repo-chain',
        epicId: 'epic-chain',
        nodeId: 'n-chain',
        workspaceRoot: workspace,
      });
      expect(chain.rounds.map(r => [r.ordinal, r.predecessorRunId, r.stopReason])).toEqual([
        [1, null, null],
        [2, r1.id, null],
        [3, r2.id, 'auto_rework_cap_reached'],
      ]);

      // 未知副作用（k3Effects === 'unknown'）自动创建持久化复核单并阻断放行。
      const rUnknown = await gate.evaluatePrePrGate({
        ticketId: 'T-UNK-M5B',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(0)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        k3Facts: {
          status: 'unknown',
          window: { turnTerminal: false, unresolvedCalls: 2 },
          changedFiles: { possible: ['src/dirty.ts'] },
        },
      });
      expect(rUnknown.k3Effects).toBe('unknown');
      expect(rUnknown.unknownCallReview?.status).toBe('open');
      expect(rUnknown.unknownCallReview?.observations.length).toBeGreaterThanOrEqual(2);

      // 重新构造一个服务实例，验证磁盘 .workbench/local/unknown-call-reviews/ 持久化可重读。
      const freshGate = new QualityGateService({ store });
      const reloaded = freshGate.getUnknownCallReview(rUnknown.id, workspace);
      expect(reloaded?.status).toBe('open');

      const policy: qualityGatePlugin.VerificationPolicy = {
        requiredDeterministicKeys: ['cmd:checks'],
        allowHumanApproval: true,
      };
      const approval: qualityGatePlugin.HumanApprovalRecord = {
        approvedBy: 'reviewer-human',
        approvedAt: new Date().toISOString(),
        anchor: rUnknown.anchor!,
      };

      // open/held 状态即使附带 humanApproval 也必须被 canRelease/evaluateReleaseGate 阻断。
      const blockedOpen = freshGate.evaluateReleaseGate({
        ticketId: 'T-UNK-M5B',
        policy,
        humanApproval: approval,
        workspaceRoot: workspace,
      });
      expect(blockedOpen.allowed).toBe(false);
      expect(blockedOpen.blockers).toContain('unknown_call_review_pending');

      const held = freshGate.holdUnknownCallReview(rUnknown.id, {
        reason: '暂停核对 dirty.ts',
        workspaceRoot: workspace,
      });
      expect(held?.status).toBe('held');
      const releasedHold = freshGate.releaseHoldUnknownCallReview(rUnknown.id, { workspaceRoot: workspace });
      expect(releasedHold?.status).toBe('open');

      // 决断 rework 后依然阻断；决断 approve 并带 humanApproval 后放行。
      freshGate.resolveUnknownCallReview(rUnknown.id, {
        decision: 'rework',
        reason: '需先清理残留调用',
        resolvedBy: 'human',
        workspaceRoot: workspace,
      });
      const blockedRework = freshGate.evaluateReleaseGate({
        ticketId: 'T-UNK-M5B',
        policy,
        humanApproval: approval,
        workspaceRoot: workspace,
      });
      expect(blockedRework.allowed).toBe(false);
      expect(blockedRework.blockers).toContain('unknown_call_review_rework_requested');

      freshGate.resolveUnknownCallReview(rUnknown.id, {
        decision: 'approve',
        reason: '人工确认无副作用',
        resolvedBy: 'human',
        workspaceRoot: workspace,
      });
      const released = freshGate.evaluateReleaseGate({
        ticketId: 'T-UNK-M5B',
        policy,
        humanApproval: approval,
        workspaceRoot: workspace,
      });
      expect(released.allowed).toBe(true);
      expect(released.via).toBe('human_approval');
    } finally {
      gate.close();
      db.close();
    }
  });

  it('M5 加固：历史 pass 不污染连续返工计数、null 锚点禁止回退、SQLite 恢复损坏 JSON、PR 拦截受未决复核与 Reviewer skill 守卫', async () => {
    const db = new DatabaseSync(':memory:');
    const store = wrapDatabaseSync(db);
    const gate = new QualityGateService({ store });
    const execAsync = promisify(execFile);

    try {
      await execAsync('git', ['init'], { cwd: workspace });
      await execAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
      await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace });
      await writeFile(join(workspace, '.gitignore'), '.workbench/local/\n', 'utf8');
      await writeFile(join(workspace, 'mod.ts'), 'export const x = 1;\n', 'utf8');
      await execAsync('git', ['add', '.'], { cwd: workspace });
      await execAsync('git', ['commit', '-m', 'init'], { cwd: workspace });

      // 1) 历史有 2 次 pass 后再首次失败，reworkCap=2 不得误触发 auto_rework_cap_reached；第 2 次连续失败才触发。
      for (let i = 0; i < 2; i += 1) {
        const p = await gate.evaluatePrePrGate({
          ticketId: 'T-CONSEC-1',
          workspaceRoot: workspace,
          commands: ['node -e "process.exit(0)"'],
          runFormalDiff: false,
          runDuplicateCheck: false,
          reworkCap: 2,
          maxRetries: 5,
        });
        expect(p.verdict).toBe('pass');
      }
      const f1 = await gate.evaluatePrePrGate({
        ticketId: 'T-CONSEC-1',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(1)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        reworkCap: 2,
        maxRetries: 5,
      });
      expect(f1.stopReason).toBeNull();
      expect(f1.verdict).toBe('retry');

      const f2 = await gate.evaluatePrePrGate({
        ticketId: 'T-CONSEC-1',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(1)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        reworkCap: 2,
        maxRetries: 5,
      });
      expect(f2.stopReason).toBe('auto_rework_cap_reached');
      expect(f2.verdict).toBe('escalated');

      // 2) 损坏磁盘 unknown-call-reviews JSON 时，仍可由 SQLite workbench_gate_runs.evidence_json 恢复权威复核单；
      // 且显式传入 currentAnchor: null 必须按 anchor_unknown 阻断放行。
      const rUnk = await gate.evaluatePrePrGate({
        ticketId: 'T-AUTH-1',
        workspaceRoot: workspace,
        commands: ['node -e "process.exit(0)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
        k3Facts: { status: 'unknown', window: { turnTerminal: false } },
      });
      await writeFile(join(workspace, '.workbench', 'local', 'unknown-call-reviews', `${rUnk.id}.json`), '{broken json', 'utf8');
      const freshGate = new QualityGateService({ store });
      expect(freshGate.getUnknownCallReview(rUnk.id, workspace)?.status).toBe('open');

      const nullAnchorBlocked = freshGate.evaluateReleaseGate({
        ticketId: 'T-CONSEC-1',
        currentAnchor: null,
        policy: { requiredDeterministicKeys: ['cmd:checks'], allowHumanApproval: false },
        workspaceRoot: workspace,
      });
      expect(nullAnchorBlocked.allowed).toBe(false);
      expect(nullAnchorBlocked.blockers).toContain('anchor_unknown');

      // 3) 真实 Cordis 插件：codeAnalysis + qualityGate 共存时普通工具放行；PR 拦截若仍有历史 open 复核则拒绝；
      // Reviewer 可以读取工作区规范，守卫拦截写入角色的内置技能。
      const ctx = new Context();
      const guards: Array<(exec: unknown) => unknown> = [];
      ctx.provide('tools', {
        guard: (fn: (exec: unknown) => unknown) => {
          guards.push(fn);
          return () => undefined;
        },
      });
      const codeAnalysisMod = await import('@dsh-workbench/code-analysis');
      const fCode = await ctx.plugin(codeAnalysisMod, { defaultWorkspaceRoot: workspace, registerTools: false });
      const fGate = await ctx.plugin(qualityGatePlugin, {
        defaultWorkspaceRoot: workspace,
        commands: ['node -e "process.exit(0)"'],
        runFormalDiff: false,
        runDuplicateCheck: false,
      });
      try {
        const wf = (ctx as unknown as {
          waterfall: (ev: string, exec: unknown, next: () => Promise<unknown>) => Promise<{ kind: string; reason?: string }>;
          emit: (ev: string, exec: unknown, result?: unknown) => void;
        }).waterfall.bind(ctx);
        const emit = (ctx as unknown as {
          emit: (ev: string, exec: unknown, result?: unknown) => void;
        }).emit.bind(ctx);

        const readRes = await wf(
          'tools/pre-execute',
          { id: 'r-1', name: 'read_file', arguments: { path: 'mod.ts' }, agent: { id: 'worker-T-PR-UNK' } },
          async () => ({ kind: 'allow' }),
        );
        expect(readRes.kind).toBe('allow');

        // 第 1 轮在存在未完成工具调用时触发 gh pr create -> 生成 open 复核并拦截。
        await wf('tools/pre-execute', { id: 'c-pend', name: 'bash', arguments: { command: 'echo 1' }, agent: { id: 'worker-T-PR-UNK' } }, async () => ({ kind: 'allow' }));
        const pr1 = await wf('tools/pre-execute', { name: 'bash', arguments: { command: 'gh pr create --title x' }, agent: { id: 'worker-T-PR-UNK' } }, async () => ({ kind: 'allow' }));
        expect(pr1.kind).toBe('deny');

        // 即使第 2 轮存在干净配对 read（新窗口 K3=none 且检查 pass），历史未裁决的 open 未知复核仍必须阻断 PR。
        await wf('tools/pre-execute', { id: 'c-clean-2', name: 'read', arguments: { path: 'mod.ts' }, agent: { id: 'worker-T-PR-UNK' } }, async () => ({ kind: 'allow' }));
        emit('tools/result', { id: 'c-clean-2', name: 'read', arguments: { path: 'mod.ts' }, agent: { id: 'worker-T-PR-UNK' } }, { isError: false });
        const pr2 = await wf('tools/pre-execute', { name: 'bash', arguments: { command: 'gh pr create --title x' }, agent: { id: 'worker-T-PR-UNK' } }, async () => ({ kind: 'allow' }));
        expect(pr2.kind).toBe('deny');
        expect(pr2.reason).toContain('unknown_call_review_pending');

        for (const name of ['dsh-workbench-reviewer-skill', 'rework-triage']) {
          expect(reviewerGuardDecision(guards, 'skill', { name }), name).toBeUndefined();
        }
        for (const name of ['dsh-workbench-worker-skill', 'dsh-workbench-scribe-skill', 'dsh-workbench-advisor-skill', 'dsh-workbench-secretary-skill', '']) {
          expect(reviewerGuardDecision(guards, 'skill', { name }), `skill '${name}'`).toMatchObject({
            info: { code: 'REVIEWER_TOOL_DENIED' },
          });
        }
        expect(reviewerGuardDecision(guards, 'bash', { command: 'rm -rf /tmp/x' })).toMatchObject({
          info: { code: 'REVIEWER_TOOL_DENIED' },
        });
        expect(reviewerGuardDecision(guards, 'bash', { command: 'cat .workbench/local/state.db' })).toMatchObject({
          info: { code: 'REVIEWER_PATH_DENIED' },
        });

        // 4) 显式设置 excludeKnowledgeDir 时，混合变更的 diff 仅包含源码。

        const mixedDir = await mkdtemp(join(tmpdir(), 'dsh-wb-rev-mixed-'));
        try {
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execAsync = promisify(execFile);
          await execAsync('git', ['init'], { cwd: mixedDir });
          await execAsync('git', ['config', 'user.name', 'Test'], { cwd: mixedDir });
          await execAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mixedDir });
          await mkdir(join(mixedDir, 'src'), { recursive: true });
          await mkdir(join(mixedDir, '.workbench/notes'), { recursive: true });
          await writeFile(join(mixedDir, 'src/app.ts'), 'export const a = 1;\n', 'utf8');
          await writeFile(join(mixedDir, '.workbench/notes/secret.md'), 'initial secret\n', 'utf8');
          await execAsync('git', ['add', '.'], { cwd: mixedDir });
          await execAsync('git', ['commit', '-m', 'init mixed'], { cwd: mixedDir });
          await writeFile(join(mixedDir, 'src/app.ts'), 'export const a = 2;\n', 'utf8');
          await writeFile(join(mixedDir, '.workbench/notes/secret.md'), 'leaked hypothesis!\n', 'utf8');

          const caService = new codeAnalysisMod.CodeAnalysisService({ resolveCodeIndexStore: () => undefined });
          try {
            const revDiff = await caService.analyzeWorkspaceDiff(mixedDir, { excludeKnowledgeDir: true });
            expect(revDiff.changes.map(c => c.path)).toEqual(['src/app.ts']);
            expect(JSON.stringify(revDiff)).not.toContain('.workbench');
            expect(JSON.stringify(revDiff)).not.toContain('leaked hypothesis');
          } finally {
            await caService.close();
          }
        } finally {
          await rm(mixedDir, { recursive: true, force: true });
        }

        // 5) 真实 Pre-PR 拦截入口联动 rolesEpic.requestPrePrScribeBatch（按触发 sessionId 精确匹配主仓 repoRoot，忽略旧 attempt）。
        const prePrScribeSpy = vi.fn(async () => null);
        const ctxPrePr = new Context();
        const worktreeSubdir = join(workspace, '.wt-worker-1');
        ctxPrePr.provide('rolesEpic', {
          findNodeBySession: (sid: string) =>
            sid === 'worker-prepr-1'
              ? {
                  epicId: 'epic-prepr-99',
                  node: {
                    attempts: [
                      { sessionId: 'worker-old', repoRoot: join(tmpdir(), 'old-wrong-repo'), worktreePath: join(tmpdir(), 'old-wrong-wt') },
                      { sessionId: 'worker-prepr-1', repoRoot: workspace, worktreePath: worktreeSubdir },
                    ],
                  },
                }
              : null,
          getEpic: () => null,
          requestPrePrScribeBatch: prePrScribeSpy,
        });
        const fGate2 = await ctxPrePr.plugin(qualityGatePlugin, {
          defaultWorkspaceRoot: worktreeSubdir,
          commands: ['node -e "process.exit(0)"'],
          runFormalDiff: false,
          runDuplicateCheck: false,
        });
        try {
          const wf2 = (ctxPrePr as unknown as {
            waterfall: (ev: string, exec: unknown, next: () => Promise<unknown>) => Promise<{ kind: string }>;
          }).waterfall.bind(ctxPrePr);
          await wf2(
            'tools/pre-execute',
            {
              name: 'bash',
              arguments: { command: 'gh pr create --title ok' },
              agent: { id: 'worker-prepr-1', session: { header: { cwd: worktreeSubdir } } },
            },
            async () => ({ kind: 'allow' }),
          );
          expect(prePrScribeSpy).toHaveBeenCalledWith('epic-prepr-99', workspace, {
            scanWorkspaceRoot: worktreeSubdir,
            signal: undefined,
          });
        } finally {
          await fGate2.dispose();
        }
      } finally {
        await fGate.dispose();
        await fCode.dispose();
      }
    } finally {
      gate.close();
      db.close();
    }
  });
});
