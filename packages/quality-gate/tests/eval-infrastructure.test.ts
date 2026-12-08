import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EpicRecord, OverlapGateRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import {
  candidateSlugOf,
  createAgentK3Tracker,
  deriveWorkspaceSkillCandidates,
  effectsOf,
  exportEpicEvalBundle,
  extractSkillCandidatesFromEvidence,
  formatEvalBundleJsonl,
  redactSecretText,
  renderSkillOverrideMarkdown,
  sanitizeSkillSlug,
  writeWorkspaceSkillOverrideSafe,
  type EvalRunStepLike,
  type GateRunRecord,
  type QualityGateService,
  type UnknownCallReviewRecord,
} from '../src/index.js';

describe('@dsh-workbench/quality-gate online Eval infrastructure', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'dsh-wb-eval-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('redacts common secret patterns including quoted JSON keys and spaces/commas inside quoted values', () => {
    const raw =
      'Authorization: Bearer abcdef1234567890 api_key=sk-testsecret1234567890 token=ghp_1234567890abcdef1234 {"password":"json secret, suffix-999","api_key":"json key; 888"}';
    const clean = redactSecretText(raw);
    expect(clean).not.toContain('abcdef1234567890');
    expect(clean).not.toContain('sk-testsecret1234567890');
    expect(clean).not.toContain('ghp_1234567890abcdef1234');
    expect(clean).not.toContain('json secret');
    expect(clean).not.toContain('suffix-999');
    expect(clean).not.toContain('json key');
    expect(clean).not.toContain('888');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(clean).toContain('"password":"[REDACTED]"');
    expect(clean).toContain('"api_key":"[REDACTED]"');
  });

  it('exports dual-track EpicEvalBundle with metrics, timeline, skill candidates, and JSONL serialization', async () => {
    const epic: EpicRecord = {
      id: 'epic-eval-0001',
      repoKey: 'repo:test',
      rootTicketId: null,
      title: 'Eval Consolidation secret=topsecret123',
      status: 'active',
      mode: 'execute',
      baseCommitOid: 'abc1234',
      baseArchSnapshotId: null,
      contracts: [],
      phases: [],
      nodes: [
        {
          id: 'node-a',
          title: 'Fix module A',
          moduleId: 'quality-gate',
          dependsOn: [],
          status: 'done',
          ticketId: 'tkt-a',
          attempts: [
            {
              runId: 'run-a1',
              attempt: 1,
              sessionId: 'worker-a',
              status: 'failed',
              startedAt: '2026-12-08T01:00:00.000Z',
              finishedAt: '2026-12-08T01:01:00.000Z',
              gateRunId: 'gate-1',
            },
            {
              runId: 'run-a2',
              attempt: 2,
              sessionId: 'worker-a',
              status: 'passed',
              startedAt: '2026-12-08T01:02:00.000Z',
              finishedAt: '2026-12-08T01:03:00.000Z',
              gateRunId: 'gate-2',
            },
          ],
        },
        {
          id: 'node-b',
          title: 'Add helper B',
          moduleId: 'workbench-ui',
          dependsOn: ['node-a'],
          status: 'done',
          ticketId: 'tkt-b',
          attempts: [
            {
              runId: 'run-b1',
              attempt: 1,
              sessionId: 'worker-b',
              status: 'passed',
              startedAt: '2026-12-08T01:04:00.000Z',
              finishedAt: '2026-12-08T01:05:00.000Z',
              gateRunId: 'gate-3',
            },
          ],
        },
      ],
      createdAt: '2026-12-08T01:00:00.000Z',
      updatedAt: '2026-12-08T01:05:00.000Z',
    };

    const overlapGates: OverlapGateRecord[] = [
      {
        gateId: 'og-1',
        epicId: epic.id,
        candidateNodeId: 'node-b',
        conflictingNodeIds: ['node-a'],
        overlappingPaths: ['packages/quality-gate/src'],
        overlappingModules: ['quality-gate'],
        status: 'approved',
        createdAt: '2026-12-08T01:03:30.000Z',
      },
    ];

    const rolesEpic = {
      getEpic: (id: string) => (id === epic.id ? epic : null),
      listOverlapGates: () => overlapGates,
    } as unknown as RolesEpicService;

    const qualityGate = {
      listVerificationChain: ({ ticketId }: { ticketId: string }) => ({
        rounds:
          ticketId === 'tkt-a'
            ? [
                {
                  runId: 'gate-1',
                  ordinal: 1,
                  verdict: 'escalated',
                  k3Effects: 'unknown',
                  stopReason: 'auto_rework_cap_reached',
                  createdAt: '2026-12-08T01:01:10.000Z',
                },
                {
                  runId: 'gate-2',
                  ordinal: 2,
                  verdict: 'pass',
                  k3Effects: 'none',
                  stopReason: null,
                  createdAt: '2026-12-08T01:03:10.000Z',
                },
              ]
            : [
                {
                  runId: 'gate-3',
                  ordinal: 1,
                  verdict: 'pass',
                  k3Effects: 'none',
                  stopReason: null,
                  createdAt: '2026-12-08T01:05:10.000Z',
                },
              ],
      }),
      listUnknownCallReviews: ({ ticketId }: { ticketId: string }) =>
        ticketId === 'tkt-a'
          ? [
              {
                runId: 'gate-1',
                ticketId: 'tkt-a',
                epicId: epic.id,
                nodeId: 'node-a',
                status: 'resolved',
                decision: 'approve',
                createdAt: '2026-12-08T01:01:15.000Z',
                updatedAt: '2026-12-08T01:01:20.000Z',
              } as unknown as UnknownCallReviewRecord,
            ]
          : [],
    } as unknown as QualityGateService;

    const stepsByRun: Record<string, EvalRunStepLike[]> = {
      'run-a1': [{ kind: 'read', startedAt: '2026-12-08T01:00:10.000Z', position: 1 }],
      'run-b1': [{ kind: 'think', at: '2026-12-08T01:04:05.000Z', position: 1 }],
    };

    const bundle = await exportEpicEvalBundle(
      {
        rolesEpic,
        qualityGate,
        getRunSteps: runId => stepsByRun[runId] ?? [],
      },
      {
        epicId: epic.id,
        workspaceRoot: workspace,
        projectId: 'proj-1',
      },
    );

    expect(bundle.epic.title).not.toContain('topsecret123');
    expect(bundle.workspaceRoot).not.toBe(workspace);
    expect(bundle.metrics.totalNodes).toBe(2);
    expect(bundle.metrics.doneNodes).toBe(2);
    expect(bundle.metrics.totalAttempts).toBe(3);
    expect(bundle.metrics.firstPassRate).toBe(0.5);
    expect(bundle.metrics.unknownCallCount).toBe(1);
    expect(bundle.metrics.overlapGateCount).toBe(1);
    expect(bundle.metrics.autoReworkCapHitCount).toBe(1);
    expect(bundle.skillCandidates.map(c => c.kind)).toEqual([
      'rework_pattern',
      'unknown_side_effect',
      'concurrency_overlap',
    ]);
    expect(bundle.timeline.length).toBeGreaterThanOrEqual(8);

    const jsonlLines = formatEvalBundleJsonl(bundle)
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { recordType: string });
    expect(jsonlLines[0]?.recordType).toBe('header');
    expect(jsonlLines.at(-1)?.recordType).toBe('metrics');
    expect(jsonlLines.filter(l => l.recordType === 'skill_candidate')).toHaveLength(3);
  });

  it('derives skill candidates, validates slugs, renders Markdown, and writes safely under .workbench/skills/', async () => {
    expect(() => sanitizeSkillSlug('../escape')).toThrow();
    expect(() => sanitizeSkillSlug('UPPER/BAD')).toThrow();

    const extracted = extractSkillCandidatesFromEvidence({
      epicId: 'epic-9999-test',
      multiAttemptNodeIds: ['n1'],
      autoReworkCapHitCount: 1,
      unknownCallCount: 0,
      activeOrAttemptedNodeIds: ['n1'],
      overlapGateNodeIds: [],
      overlapGateCount: 0,
    });
    expect(extracted).toHaveLength(1);

    const epic = {
      id: 'epic-9999-test',
      title: 'Test Epic',
      nodes: [
        {
          id: 'n1',
          attempts: [{ status: 'failed' }, { status: 'passed' }],
        },
      ],
    } as unknown as EpicRecord;
    const gateRuns = new Map<string, GateRunRecord[]>([
      [
        epic.id,
        [
          {
            id: 'gr-1',
            verdict: 'escalated',
            evidence: { stopReason: 'auto_rework_cap_reached' },
          } as unknown as GateRunRecord,
        ],
      ],
    ]);

    const derived = deriveWorkspaceSkillCandidates({
      epics: [epic],
      gateRunsByEpic: gateRuns,
      workspaceRoot: workspace,
    });
    expect(derived).toHaveLength(1);
    const slug = candidateSlugOf(epic.id, derived[0]!.candidate);
    expect(slug).toMatch(/^eval-rework-[0-9a-f]{16}$/);
    // Production epic_<UUID> IDs sharing the first 8 characters must not collide.
    const slugA = candidateSlugOf('epic_123e4567-e89b-12d3-a456-426614174000', derived[0]!.candidate);
    const slugB = candidateSlugOf('epic_123f9999-e89b-12d3-a456-426614174111', derived[0]!.candidate);
    expect(slugA).not.toBe(slugB);

    const md = renderSkillOverrideMarkdown(derived[0]!.candidate, slug, {
      epicId: epic.id,
      epicTitle: epic.title,
      humanNote: 'Verified Bearer secret1234567890 ok',
    });
    expect(md).toContain(`name: ${slug}`);
    expect(md).not.toContain('secret1234567890');

    const written = await writeWorkspaceSkillOverrideSafe(workspace, slug, md);
    expect(written.relPath).toBe(`.workbench/skills/${slug}.md`);
    expect(await readFile(written.filePath, 'utf8')).toBe(md);

    // Reject symlink target to block traversal overwrite.
    const symlinkTarget = join(workspace, '.workbench', 'skills', 'eval-symlink.md');
    await symlink('/etc/hosts', symlinkTarget);
    await expect(writeWorkspaceSkillOverrideSafe(workspace, 'eval-symlink', md)).rejects.toThrow(/符号链接/);

    // Once installed in .workbench/skills/, deriving candidates again skips duplicate rework boilerplate.
    const derivedAfterInstall = deriveWorkspaceSkillCandidates({
      epics: [epic, { ...epic, id: 'epic-9999-second' } as unknown as EpicRecord],
      gateRunsByEpic: gateRuns,
      workspaceRoot: workspace,
    });
    expect(derivedAfterInstall).toHaveLength(0);
  });

  it('deduplicates skill candidates across multiple epics and prevents K3 false-positives on read-only/contained errors', () => {
    const epic1 = {
      id: 'epic_aaa',
      title: 'Epic 1',
      nodes: [{ id: 'n1', attempts: [{ status: 'failed' }, { status: 'passed' }] }],
    } as unknown as EpicRecord;
    const epic2 = {
      id: 'epic_bbb',
      title: 'Epic 2',
      nodes: [{ id: 'n2', attempts: [{ status: 'failed' }, { status: 'passed' }] }],
    } as unknown as EpicRecord;

    const deduped = deriveWorkspaceSkillCandidates({
      epics: [epic1, epic2],
      gateRunsByEpic: new Map(),
      workspaceRoot: workspace,
    });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.candidate.evidenceNodeIds).toEqual(['n1', 'n2']);

    const tracker = createAgentK3Tracker();
    // Read-only error (e.g. missing file / grep 0 matches) must NOT lock K3 to unknown.
    tracker.recordPreExecute('w-k3', 'read', 'r1');
    tracker.recordToolResult('w-k3', 'read', { callId: 'r1', isError: true });
    expect(effectsOf(tracker.snapshot('w-k3'))).toBe('none');

    // Contained test error (e.g. TDD red vitest run) must NOT lock K3 to unknown.
    tracker.recordPreExecute('w-k3', 'bash', 'b1');
    tracker.recordToolResult('w-k3', 'bash', { callId: 'b1', isError: true, containedError: true });
    expect(effectsOf(tracker.snapshot('w-k3'))).toBe('none');

    // Uncontained mutating process error STILL locks K3 to unknown.
    tracker.recordPreExecute('w-k3', 'bash', 'b2');
    tracker.recordToolResult('w-k3', 'bash', { callId: 'b2', isError: true });
    expect(effectsOf(tracker.snapshot('w-k3'))).toBe('unknown');
  });
});
