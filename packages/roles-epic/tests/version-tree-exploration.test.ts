import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EpicDispatcher } from '../src/dispatcher.js';
import { EpicDagService, type EpicNodeInput } from '../src/epic-service.js';
import { createAdvisorEpicTools } from '../src/tools.js';
import { GitWorktreeManager } from '../src/worktree-manager.js';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(root: string, file: string, content: string): string {
  writeFileSync(join(root, file), content);
  git(root, 'add', '--', file);
  git(root, 'commit', '-m', `Update ${file}`);
  return git(root, 'rev-parse', 'HEAD');
}

describe('version-tree exploration', () => {
  let dir: string;
  let repo: string;
  let baseline: string;
  let epics: EpicDagService;
  let manager: GitWorktreeManager;
  let dispatcher: EpicDispatcher;
  let cleared: string[];
  let reconciled: string[];

  function createDispatcher(worktreeManager: GitWorktreeManager) {
    return new EpicDispatcher(epics, {
      worktreeManager, isolationMode: 'worktree', captureTreeOid: async () => null,
      launcher: { launch: async request => ({ sessionId: `session-${request.node.id}` }) },
      overlayService: {
        clearWorktreeOverlay: (_root, ref) => { cleared.push(ref); return { cleared: 1 }; },
        reconcile: async (_root, opts) => { reconciled.push(opts?.lineRef ?? ''); },
      },
    });
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'epic-version-tree-')));
    repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'Workbench Tests');
    git(repo, 'config', 'user.email', 'tests@local');
    git(repo, 'config', 'commit.gpgsign', 'false');
    baseline = commitFile(repo, 'seed', 'baseline\n');
    epics = new EpicDagService();
    manager = new GitWorktreeManager();
    cleared = [];
    reconciled = [];
    dispatcher = createDispatcher(manager);
  });

  afterEach(() => {
    epics?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function launch(nodes: EpicNodeInput[]) {
    const epic = epics.createEpic({ title: 'Experiment', repoKey: repo, baseCommitOid: baseline, mode: 'execute', nodes });
    const dispatch = await dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo });
    expect(dispatch.status).toBe('dispatched');
    return { epicId: epic.id, first: dispatch.launched[0]! };
  }

  async function inspect(epicId: string) {
    const [tool] = createAdvisorEpicTools(epics, () => repo);
    return (await tool!.execute({ action: 'inspect', epic_id: epicId }, { signal: new AbortController().signal })).summary;
  }

  it('checkpoints dirty and clean worktrees and advances their diff baseline after rebase', async () => {
    const lease = await manager.ensureWorktree(repo, 'trial');
    expect(lease.worktreePath).toBe(join(repo, '.workbench', 'local', 'worktrees', 'trial'));
    expect(await manager.checkpointWorktree(repo, 'trial')).toEqual({ status: 'clean', commitOid: baseline });
    writeFileSync(join(lease.worktreePath, 'trial.txt'), 'result');
    const cp = await manager.checkpointWorktree(repo, 'trial', { commitMessage: 'Measure trial' });
    expect(cp).toEqual({ status: 'committed', commitOid: git(repo, 'rev-parse', lease.branchName) });
    expect(git(lease.worktreePath, 'log', '-1', '--format=%s')).toBe('Measure trial');
    const target = commitFile(repo, 'upstream.txt', 'upstream');
    const result = await manager.rebaseWorktree(repo, 'trial', 'main');
    expect(result).toEqual({ status: 'rebased', commitOid: git(lease.worktreePath, 'rev-parse', 'HEAD') });
    expect(git(lease.worktreePath, 'rev-parse', 'HEAD^')).toBe(target);
    expect(manager.getLease('trial', repo)?.baseCommit).toBe(target);
    expect((await manager.diffWorktree(repo, 'trial')).changedPaths).toEqual(['trial.txt']);
    expect(await manager.rebaseWorktree(repo, 'trial', ' --all')).toMatchObject({ status: 'error' });
  });

  it('checkpoints before a conflicting rebase, aborts and preserves both versions', async () => {
    const lease = await manager.ensureWorktree(repo, 'conflicting');
    writeFileSync(join(lease.worktreePath, 'seed'), 'trial\n');
    const target = commitFile(repo, 'seed', 'main\n');
    const result = await manager.rebaseWorktree(repo, lease.worktreeId, target);
    expect(result).toMatchObject({ status: 'conflict', conflictingPaths: ['seed'] });
    expect(git(lease.worktreePath, 'status', '--porcelain')).toBe('');
    expect(git(lease.worktreePath, 'branch', '--show-current')).toBe(lease.branchName);
    expect(git(lease.worktreePath, 'show', 'HEAD:seed')).toBe('trial');
    expect(git(lease.worktreePath, 'rev-parse', 'HEAD^')).toBe(baseline);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(target);
  });

  it('forks a kept result, rebases the child after restart, then promotes only the winner', async () => {
    const { epicId, first } = await launch([{ id: 'parent', title: 'First hypothesis', mergePolicy: 'keep_branch' }]);
    writeFileSync(join(first.worktreePath!, 'prediction'), 'verified');
    await dispatcher.handleNodeOutcome(epicId, 'parent', first.runId, { outcome: 'passed', metrics: { score: 4 } });
    const parent = epics.getEpic(epicId)!.nodes[0]!.attempts![0]!;
    expect(parent).toMatchObject({ status: 'passed', parentCommitOid: baseline, worktreeMerged: false, commitOid: git(repo, 'rev-parse', first.branchName!) });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(existsSync(first.worktreePath!)).toBe(true);
    expect(cleared).toEqual([]);
    epics.reviseEpic(epicId, { reason: 'Refine the best result', nodes: [
      { id: 'parent', title: 'First hypothesis' },
      { id: 'child', title: 'Refinement', dependsOn: ['parent'], baseRef: parent.commitOid!, mergePolicy: 'keep_branch' },
    ] });
    const child = (await dispatcher.dispatchRunnable(epicId, { workspaceRoot: repo })).launched[0]!;
    expect(readFileSync(join(child.worktreePath!, 'prediction'), 'utf8')).toBe('verified');
    expect(git(child.worktreePath!, 'rev-parse', 'HEAD')).toBe(parent.commitOid);
    writeFileSync(join(child.worktreePath!, 'refinement'), 'winner');
    await dispatcher.settleNodeAttempt(epicId, 'child', child.runId, { outcome: 'passed', metrics: { score: 9 } });
    const before = epics.getEpic(epicId)!.nodes[1]!.attempts![0]!;
    expect(before.parentCommitOid).toBe(parent.commitOid);
    expect(await inspect(epicId)).toContain('branch-kept');
    commitFile(repo, 'intervening', 'new main work');
    const restarted = createDispatcher(new GitWorktreeManager());
    expect(await restarted.rebaseNodeWorktree(epicId, 'child', 'main', { runId: child.runId })).toMatchObject({ status: 'rebased' });
    expect(git(child.worktreePath!, 'show', 'HEAD:intervening')).toBe('new main work');
    const promoted = await restarted.promoteNodeWorktree(epicId, 'child');
    expect(promoted).toEqual({ status: 'promoted', commitOid: git(repo, 'rev-parse', 'HEAD') });
    expect(git(repo, 'show', 'HEAD:refinement')).toBe('winner');
    expect(existsSync(child.worktreePath!)).toBe(false);
    expect(git(repo, 'branch', '--list', child.branchName!)).toBe('');
    expect(existsSync(first.worktreePath!)).toBe(true);
    expect(cleared).toEqual([child.branchName]);
    expect(reconciled).toEqual([child.branchName]);
    const saved = epics.getEpic(epicId)!;
    expect(saved.status).toBe('done');
    expect(saved.nodes[0]!.mergePolicy).toBe('keep_branch');
    expect(saved.nodes[1]).toMatchObject({ status: 'done', attempts: [{ ...before, worktreeMerged: true, commitOid: promoted.commitOid }] });
    expect(await inspect(epicId)).toContain(`commit=${promoted.commitOid!.slice(0, 8)} merged`);
  });

  it('discards a branch while retaining the summary and finite metrics', async () => {
    const { epicId, first } = await launch([{ id: 'loser', title: 'Competing hypothesis', mergePolicy: 'discard', baseRef: 'main' }]);
    const tip = commitFile(first.worktreePath!, 'experiment', 'refuted');
    await dispatcher.settleNodeAttempt(epicId, 'loser', first.runId, {
      outcome: 'passed', summary: 'Prediction refuted', metrics: { score: 0, delta: -2, invalid: NaN, unbounded: Infinity },
    });
    expect(existsSync(first.worktreePath!)).toBe(false);
    expect(git(repo, 'branch', '--list', first.branchName!)).toBe('');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline);
    const run = epics.getEpic(epicId)!.nodes[0]!.attempts![0]!;
    expect(run).toMatchObject({ status: 'passed', worktreeMerged: false, commitOid: tip, summary: 'Prediction refuted' });
    expect(run.metrics).toEqual({ score: 0, delta: -2 });
    const summary = await inspect(epicId);
    expect(summary).toContain('[discard] base=main');
    expect(summary).toContain('discarded metrics={score=0, delta=-2}');
    expect(summary).not.toContain('branch-kept');
    expect(cleared).toEqual([first.branchName]);
    epics.updateNodeAttemptSettlement(epicId, 'loser', first.runId, { metrics: { invalid: NaN } });
    expect(epics.getEpic(epicId)!.nodes[0]!.attempts![0]).not.toHaveProperty('metrics');
  });

  it('starts a dependent worktree at the kept upstream commit', async () => {
    const { epicId, first } = await launch([
      { id: 'parent', title: 'Measure' }, { id: 'child', title: 'Extend', dependsOn: ['parent'] },
    ]);
    const tip = commitFile(first.worktreePath!, 'result', 'kept');
    const settled = await dispatcher.settleNodeAttempt(epicId, 'parent', first.runId, { outcome: 'passed', mergePolicy: 'keep_branch' });
    const child = settled.dispatchedNext!.launched[0]!;
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(git(child.worktreePath!, 'rev-parse', 'HEAD')).toBe(tip);
    expect(settled.epic.nodes[1]!.attempts![0]!.parentCommitOid).toBe(tip);
  });

  it('requires an explicit base for distinct unmerged upstream commits', async () => {
    const { epicId, first } = await launch([
      { id: 'a', title: 'First', mergePolicy: 'keep_branch' },
      { id: 'b', title: 'Second', mergePolicy: 'keep_branch' },
      { id: 'child', title: 'Compare', dependsOn: ['a', 'b'] },
    ]);
    const b = epics.getEpic(epicId)!.nodes[1]!.attempts![0]!;
    commitFile(first.worktreePath!, 'a', 'first');
    commitFile(b.worktreePath!, 'b', 'second');
    await dispatcher.settleNodeAttempt(epicId, 'a', first.runId, { outcome: 'passed' });
    const result = await dispatcher.settleNodeAttempt(epicId, 'b', b.runId, { outcome: 'passed' });
    expect(result.dispatchedNext?.launched).toEqual([]);
    expect(result.dispatchedNext?.skippedReason).toMatch(/ambiguous unmerged upstream branches/i);
    expect(result.epic.nodes[2]!.status).toBe('pending');
  });

  it('rejects rebase while the worker is running and leaves its edits uncommitted', async () => {
    const { epicId, first } = await launch([{ id: 'trial', title: 'Measure' }]);
    writeFileSync(join(first.worktreePath!, 'pending'), 'measurement');
    expect(await dispatcher.rebaseNodeWorktree(epicId, 'trial', 'main')).toMatchObject({ status: 'error', reason: expect.stringMatching(/running/i) });
    expect(git(first.worktreePath!, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(git(first.worktreePath!, 'status', '--porcelain')).toContain('?? pending');
  });

  it('rejects merge into a detached main checkout', async () => {
    const lease = await manager.ensureWorktree(repo, 'trial');
    const tip = commitFile(lease.worktreePath, 'result', 'trial');
    git(repo, 'checkout', '--detach', baseline);
    expect(await manager.mergeWorktree(repo, 'trial')).toMatchObject({ status: 'error', reason: expect.stringMatching(/detached HEAD/) });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(git(repo, 'rev-parse', lease.branchName)).toBe(tip);
  });

  it('records the current checkout tip when explicitly discarding a kept branch', async () => {
    const { epicId, first } = await launch([{ id: 'trial', title: 'Measure', mergePolicy: 'keep_branch' }]);
    await dispatcher.settleNodeAttempt(epicId, 'trial', first.runId, { outcome: 'passed' });
    const tip = commitFile(first.worktreePath!, 'result', 'refuted');
    expect(await dispatcher.discardNodeWorktree(epicId, 'trial')).toEqual({ status: 'discarded', commitOid: tip });
    expect(epics.getEpic(epicId)!.nodes[0]!.attempts![0]).toMatchObject({ status: 'passed', mergePolicy: 'discard', worktreeMerged: false, commitOid: tip });
    expect(existsSync(first.worktreePath!)).toBe(false);
    expect(git(repo, 'branch', '--list', first.branchName!)).toBe('');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(cleared).toEqual([first.branchName]);
  });

  it('escalates a late settlement after a newer owner has already finished', async () => {
    const { epicId, first } = await launch([{ id: 'trial', title: 'Measure' }]);
    const newer = epics.recordNodeAttemptStart(epicId, 'trial', {
      sessionId: 'newer', repoRoot: repo, worktreeId: first.branchName!.slice(3), worktreePath: first.worktreePath,
    }).run;
    epics.recordNodeAttemptFinish(epicId, 'trial', newer.runId, { outcome: 'failed' });
    writeFileSync(join(first.worktreePath!, 'newer-result'), 'preserve');
    const result = await dispatcher.settleNodeAttempt(epicId, 'trial', first.runId, { outcome: 'passed', mergePolicy: 'discard' });
    expect(result.epic.nodes[0]!.attempts![0]).toMatchObject({ status: 'escalated', summary: expect.stringContaining(newer.runId) });
    expect(readFileSync(join(first.worktreePath!, 'newer-result'), 'utf8')).toBe('preserve');
    expect(cleared).toEqual([]);
  });

  it('uses the actual head for cached and recovered leases', async () => {
    const lease = await manager.ensureWorktree(repo, 'reuse');
    const tip = commitFile(lease.worktreePath, 'progress', 'saved');
    for (const owner of [manager, new GitWorktreeManager()]) {
      expect((await owner.ensureWorktree(repo, 'reuse', { baseRef: baseline })).baseCommit).toBe(tip);
    }
  });

  it('validates metric keys and count before discarding a checkout', async () => {
    const { epicId, first } = await launch([{ id: 'trial', title: 'Measure', mergePolicy: 'discard' }]);
    for (const metrics of [{ ' score ': 1 }, { ['k'.repeat(65)]: 1 }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`m${i}`, i]))]) {
      await expect(dispatcher.settleNodeAttempt(epicId, 'trial', first.runId, { outcome: 'passed', metrics })).rejects.toThrow(/metrics/);
      expect(existsSync(first.worktreePath!)).toBe(true);
    }
  });

  it('launches wave two from the merged HEAD while retaining the epic baseline', async () => {
    const { epicId, first } = await launch([{ id: 'one', title: 'Implement' }, { id: 'two', title: 'Extend', dependsOn: ['one'] }]);
    writeFileSync(join(first.worktreePath!, 'first-wave'), 'available');
    const settled = await dispatcher.handleNodeOutcome(epicId, 'one', first.runId, { outcome: 'passed' });
    const second = settled.dispatchedNext!.launched[0]!;
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(head).not.toBe(baseline);
    expect(settled.epic.baseCommitOid).toBe(baseline);
    expect(settled.epic.nodes[0]!.attempts![0]).toMatchObject({ worktreeMerged: true, commitOid: head });
    expect(settled.epic.nodes[1]!.attempts![0]!.parentCommitOid).toBe(head);
    expect(git(second.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(second.worktreePath!, 'first-wave'), 'utf8')).toBe('available');
  });

  it('settles a persisted shadow worktree after restart without creating .workbench/ inside repo root', async () => {
    const shadowDir = join(dir, 'shadow', '.workbench', 'local', 'worktrees');
    dispatcher = createDispatcher(new GitWorktreeManager({ worktreesRootResolver: () => shadowDir }));
    const { epicId, first } = await launch([{ id: 'external', title: 'External checkout' }]);
    expect(first.worktreePath).toBe(join(shadowDir, first.branchName!.slice(3)));
    expect(existsSync(join(repo, '.workbench'))).toBe(false);
    writeFileSync(join(first.worktreePath!, 'feature'), 'implemented');
    const restarted = createDispatcher(new GitWorktreeManager({ worktreesRootResolver: () => shadowDir }));
    const result = await restarted.handleNodeOutcome(epicId, 'external', first.runId, { outcome: 'passed' });
    expect(result.epic.nodes[0]!.attempts![0]).toMatchObject({ status: 'passed', worktreeMerged: true });
    expect(git(repo, 'show', 'HEAD:feature')).toBe('implemented');
    expect(existsSync(first.worktreePath!)).toBe(false);
    expect(existsSync(join(repo, '.workbench'))).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('accepts both planning spellings and rejects unsafe refs and unknown policies', async () => {
    const tools = createAdvisorEpicTools(epics, () => repo);
    expect(tools.map(t => t.name)).toEqual(['epic_plan']);
    const propose = (options: Record<string, unknown>) => tools[0]!.execute({ action: 'propose', title: 'Plan', nodes: [{ id: 'a', title: 'Trial', ...options }] }, { signal: new AbortController().signal });
    for (const options of [{ base_ref: 'main', merge_policy: 'keep_branch' }, { baseRef: 'main', mergePolicy: 'keep_branch' }]) {
      const result = await propose(options);
      expect(result.status).toBe('ready');
      expect(result.summary).toContain('[keep_branch] base=main');
    }
    for (const options of [{ base_ref: '-b' }, { baseRef: ' ' }, { base_ref: ' main ' }, { baseRef: 'main\n' }, { baseRef: 'a\x01b' }, { base_ref: 'a'.repeat(257) }, { merge_policy: 'unknown' }, { mergePolicy: null }]) {
      expect((await propose(options)).status).toBe('rejected');
    }
  });
});
