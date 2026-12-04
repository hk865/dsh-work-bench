import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;

export interface GitWorktreeLease {
  worktreeId: string;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  createdAt: string;
}

export interface GitWorktreeDiffResult {
  worktreeId: string;
  worktreePath: string;
  branchName: string;
  changedPaths: string[];
  summary: string;
}

export interface GitWorktreeMergeResult {
  status: 'merged' | 'conflict' | 'error';
  commitOid?: string;
  conflictingPaths?: string[];
  reason?: string;
}

function sanitizeWorktreeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'wt';
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' },
  );
  return stdout.trim();
}

/**
 * 多 Worker 并发写隔离工作树管理器：
 * 将各并发任务节点的隔离目录落在 `<repoRoot>/.workbench/local/worktrees/<id>`，
 * 分支名为 `wb/<id>`，并提供差异查看、冲突安全回滚合并与回收清理。
 */
export class GitWorktreeManager {
  private readonly leases = new Map<string, GitWorktreeLease>();

  getLease(worktreeId: string): GitWorktreeLease | null {
    return this.leases.get(sanitizeWorktreeId(worktreeId)) ?? null;
  }

  listLeases(repoRoot?: string): GitWorktreeLease[] {
    const target = repoRoot ? resolve(repoRoot) : null;
    return [...this.leases.values()].filter(l => !target || l.repoRoot === target);
  }

  /** 为任务节点创建（或复用）独立 git worktree 与 `wb/<id>` 分支。 */
  async ensureWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { baseRef?: string } = {},
  ): Promise<GitWorktreeLease> {
    const resolvedRoot = resolve(repoRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const branchName = `wb/${worktreeId}`;
    const worktreesDir = join(resolvedRoot, '.workbench', 'local', 'worktrees');
    const worktreePath = join(worktreesDir, worktreeId);

    const baseCommit = await runGit(resolvedRoot, ['rev-parse', '--verify', opts.baseRef ?? 'HEAD']);

    if (existsSync(worktreePath)) {
      const existing = this.leases.get(worktreeId);
      if (existing) return existing;
      const lease: GitWorktreeLease = {
        worktreeId,
        repoRoot: resolvedRoot,
        worktreePath,
        branchName,
        baseCommit,
        createdAt: new Date().toISOString(),
      };
      this.leases.set(worktreeId, lease);
      return lease;
    }

    await mkdir(worktreesDir, { recursive: true });
    let branchExists = false;
    try {
      await runGit(resolvedRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await runGit(resolvedRoot, ['worktree', 'add', worktreePath, branchName]);
    } else {
      await runGit(resolvedRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit]);
    }

    const lease: GitWorktreeLease = {
      worktreeId,
      repoRoot: resolvedRoot,
      worktreePath,
      branchName,
      baseCommit,
      createdAt: new Date().toISOString(),
    };
    this.leases.set(worktreeId, lease);
    return lease;
  }

  /** 查看隔离工作树相对基线的变更文件与汇总。 */
  async diffWorktree(repoRoot: string, rawWorktreeId: string): Promise<GitWorktreeDiffResult> {
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const lease = this.leases.get(worktreeId);
    const resolvedRoot = resolve(repoRoot);
    const worktreePath = lease?.worktreePath ?? join(resolvedRoot, '.workbench', 'local', 'worktrees', worktreeId);
    const branchName = lease?.branchName ?? `wb/${worktreeId}`;
    const baseCommit = lease?.baseCommit ?? (await runGit(resolvedRoot, ['rev-parse', '--verify', 'HEAD']));

    const committedRaw = await runGit(worktreePath, ['diff', '--name-only', `${baseCommit}..HEAD`]).catch(() => '');
    const statusStdout = await execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', worktreePath, 'status', '--porcelain=v1', '-z', '-uall'],
      { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' },
    ).then(r => r.stdout).catch(() => '');
    const changed = new Set<string>();
    for (const line of committedRaw.split(/\r?\n/)) {
      const p = line.trim();
      if (p) changed.add(p);
    }
    const statusTokens = statusStdout.split('\0').filter(Boolean);
    for (let i = 0; i < statusTokens.length; i += 1) {
      const entry = statusTokens[i]!;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const p = entry.slice(3).trim();
      if (p) changed.add(p);
      if ((xy.includes('R') || xy.includes('C')) && i + 1 < statusTokens.length) {
        i += 1;
        const prev = statusTokens[i]!.trim();
        if (prev) changed.add(prev);
      }
    }
    const statRaw = await runGit(worktreePath, ['diff', '--stat', baseCommit]).catch(() => '');
    return {
      worktreeId,
      worktreePath,
      branchName,
      changedPaths: [...changed].sort(),
      summary: statRaw || (changed.size > 0 ? `${changed.size} changed path(s)` : 'clean'),
    };
  }

  /**
   * 将隔离工作树改动合并回主检出分支：
   * - 若隔离工作树仍有未提交变更，先自动提交到其独立分支 `wb/<id>`；
   * - 若主分支合入遇到冲突，立即执行 `git merge --abort` 保持主工作区干净，并返回冲突路径清单。
   */
  async mergeWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { commitMessage?: string; abortOnConflict?: boolean } = {},
  ): Promise<GitWorktreeMergeResult> {
    const resolvedRoot = resolve(repoRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const lease = this.leases.get(worktreeId);
    const worktreePath = lease?.worktreePath ?? join(resolvedRoot, '.workbench', 'local', 'worktrees', worktreeId);
    const branchName = lease?.branchName ?? `wb/${worktreeId}`;

    if (!existsSync(worktreePath)) {
      return { status: 'error', reason: `Worktree not found: ${worktreePath}` };
    }

    try {
      const dirty = await runGit(worktreePath, ['status', '--porcelain=v1']);
      if (dirty.length > 0) {
        await runGit(worktreePath, ['add', '-A']);
        await runGit(worktreePath, [
          '-c',
          'user.name=DSH Workbench',
          '-c',
          'user.email=workbench@local',
          'commit',
          '-m',
          opts.commitMessage ?? `chore(worktree): checkpoint ${worktreeId}`,
        ]);
      }
    } catch (error) {
      return {
        status: 'error',
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    try {
      await runGit(resolvedRoot, [
        '-c',
        'user.name=DSH Workbench',
        '-c',
        'user.email=workbench@local',
        'merge',
        '--no-ff',
        branchName,
        '-m',
        opts.commitMessage ?? `merge(${branchName}): integrate worker changes`,
      ]);
      const commitOid = await runGit(resolvedRoot, ['rev-parse', 'HEAD']);
      return { status: 'merged', commitOid };
    } catch (error) {
      let conflictingPaths: string[] = [];
      try {
        const unmerged = await runGit(resolvedRoot, ['diff', '--name-only', '--diff-filter=U']);
        conflictingPaths = unmerged
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
      } catch {
        // 忽略提取冲突路径时的次级报错。
      }

      if (opts.abortOnConflict !== false) {
        await runGit(resolvedRoot, ['merge', '--abort']).catch(() => undefined);
      }

      return {
        status: conflictingPaths.length > 0 ? 'conflict' : 'error',
        ...(conflictingPaths.length > 0 ? { conflictingPaths } : {}),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** 移除工作树并清理可选临时分支。 */
  async removeWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { deleteBranch?: boolean } = {},
  ): Promise<void> {
    const resolvedRoot = resolve(repoRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const lease = this.leases.get(worktreeId);
    const worktreePath = lease?.worktreePath ?? join(resolvedRoot, '.workbench', 'local', 'worktrees', worktreeId);
    const branchName = lease?.branchName ?? `wb/${worktreeId}`;

    await runGit(resolvedRoot, ['worktree', 'remove', '--force', worktreePath]).catch(async () => {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(resolvedRoot, ['worktree', 'prune']).catch(() => undefined);
    });
    if (opts.deleteBranch) {
      await runGit(resolvedRoot, ['branch', '-D', branchName]).catch(() => undefined);
    }
    this.leases.delete(worktreeId);
  }
}
