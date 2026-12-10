import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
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

export type WorktreesRootResolver = (repoRoot: string) => string;

export interface GitWorktreeRebaseResult {
  status: 'rebased' | 'conflict' | 'error';
  commitOid?: string;
  conflictingPaths?: string[];
  reason?: string;
}

interface CheckpointResult {
  status: 'committed' | 'clean' | 'error';
  commitOid?: string;
  reason?: string;
}

const gitIdentity = ['-c', 'user.name=DSH Workbench', '-c', 'user.email=workbench@local'];

export function sanitizeWorktreeId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error(`Invalid worktree id: ${JSON.stringify(raw)}`);
  }
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new Error(`Invalid worktree id after normalization: ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

export function isValidWorktreeBaseRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 256
    && !ref.startsWith('-') && !/[\s\x00-\x1f\x7f-\x9f]/u.test(ref);
}

function leaseKey(resolvedRoot: string, worktreeId: string): string {
  return `${resolvedRoot}\0${worktreeId}`;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { timeout: GIT_TIMEOUT_MS, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
  );
  return stdout.trim();
}

async function readHeadBranch(root: string): Promise<string | null> {
  try {
    return await runGit(root, ['symbolic-ref', '--quiet', 'HEAD']);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return null;
    throw error;
  }
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 仅把 Git 明确报告的“引用不存在”视为缺失；基础设施错误必须向上传播。 */
function isMissingRevisionError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ETIMEDOUT' || code === 'EACCES' || code === 'EPERM') return false;
  }
  return /fatal:\s*(not a git repository|needed a single revision|ambiguous argument|bad revision|invalid object name)|unknown revision/i
    .test(errorDetail(error));
}

async function listRegisteredWorktreePaths(resolvedRoot: string): Promise<Set<string>> {
  const raw = await runGit(resolvedRoot, ['worktree', 'list', '--porcelain']);
  const paths = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const target = line.slice('worktree '.length).trim();
    if (!target) continue;
    try {
      paths.add(await realpath(target));
    } catch {
      paths.add(resolve(target));
    }
  }
  return paths;
}

function resolveManagedWorktreePaths(worktreesDir: string, worktreeId: string): {
  worktreesDir: string;
  worktreePath: string;
  branchName: string;
} {
  const worktreePath = resolve(worktreesDir, worktreeId);
  if (worktreePath !== worktreesDir && !worktreePath.startsWith(worktreesDir + sep)) {
    throw new Error(`Worktree path escapes managed directory: ${worktreePath}`);
  }
  return { worktreesDir, worktreePath, branchName: `wb/${worktreeId}` };
}

/**
 * 多 Worker 并发写隔离工作树管理器：
 * 将各并发任务节点的隔离目录落在 `<repoRoot>/.workbench/local/worktrees/<id>`，
 * 分支名为 `wb/<id>`，按规范化仓库根 + 隔离 ID 索引租约并提供差异查看、冲突安全合并与回收。
 */
export class GitWorktreeManager {
  private readonly leases = new Map<string, GitWorktreeLease>();

  private readonly worktreesRootResolver: WorktreesRootResolver;

  constructor(opts?: { worktreesRootResolver?: WorktreesRootResolver }) {
    this.worktreesRootResolver = opts?.worktreesRootResolver
      ?? (realRoot => resolve(realRoot, '.workbench', 'local', 'worktrees'));
  }

  getWorktreesDir(repoRoot: string): string {
    const realRoot = realpathSync(resolve(repoRoot));
    const dir = resolve(this.worktreesRootResolver(realRoot));
    let ancestor = dir;
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error(`Cannot resolve managed worktree directory: ${dir}`);
      ancestor = parent;
    }
    const canonical = resolve(realpathSync(ancestor), relative(ancestor, dir));
    if (canonical === realRoot) throw new Error(`Managed worktree directory equals repository root: ${dir}`);
    if (dir.startsWith(realRoot + sep) && canonical !== dir) {
      throw new Error(`Symlink in managed worktree directory: ${dir}`);
    }
    return canonical;
  }

  getWorktreePath(repoRoot: string, worktreeId: string): string {
    return resolve(this.getWorktreesDir(repoRoot), sanitizeWorktreeId(worktreeId));
  }

  private async verifyManagedCheckoutPath(realRoot: string, worktreeId: string, worktreePath: string): Promise<string> {
    const expected = this.getWorktreePath(realRoot, worktreeId);
    const realPath = await realpath(worktreePath);
    if (resolve(worktreePath) !== expected || realPath !== expected || !(await listRegisteredWorktreePaths(realRoot)).has(realPath)) {
      throw new Error(`Existing directory is not a registered git worktree for ${realRoot}: ${worktreePath}`);
    }
    return realPath;
  }

  private async verifyBranchCheckout(realRoot: string, worktreeId: string, worktreePath: string, branchName: string): Promise<string> {
    const checkout = await this.verifyManagedCheckoutPath(realRoot, worktreeId, worktreePath);
    if (await readHeadBranch(checkout) !== `refs/heads/${branchName}`) {
      throw new Error(`Worktree ${worktreeId} is detached or not on expected branch ${branchName}`);
    }
    return checkout;
  }

  getLease(rawWorktreeId: string, repoRoot?: string): GitWorktreeLease | null {
    let worktreeId: string;
    try {
      worktreeId = sanitizeWorktreeId(rawWorktreeId);
    } catch {
      return null;
    }
    if (repoRoot) {
      return this.leases.get(leaseKey(resolve(repoRoot), worktreeId)) ?? null;
    }
    for (const lease of this.leases.values()) {
      if (lease.worktreeId === worktreeId) return lease;
    }
    return null;
  }

  listLeases(repoRoot?: string): GitWorktreeLease[] {
    const target = repoRoot ? resolve(repoRoot) : null;
    return [...this.leases.values()].filter(l => !target || l.repoRoot === target);
  }

  /** 为任务节点创建（或经校验后复用）独立 git worktree 与 `wb/<id>` 分支。 */
  async ensureWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { baseRef?: string } = {},
  ): Promise<GitWorktreeLease> {
    const resolvedRoot = resolve(repoRoot);
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const key = leaseKey(realRoot, worktreeId);
    const { worktreesDir, worktreePath, branchName } = resolveManagedWorktreePaths(this.getWorktreesDir(realRoot), worktreeId);

    const refSpec = opts.baseRef === undefined ? 'HEAD' : opts.baseRef;
    if (!isValidWorktreeBaseRef(refSpec)) {
      throw new Error(`Invalid baseRef: ${JSON.stringify(opts.baseRef)}`);
    }

    if (existsSync(worktreePath)) {
      const realWorktreePath = await this.verifyBranchCheckout(realRoot, worktreeId, worktreePath, branchName);
      const baseCommit = await runGit(realWorktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
      const existing = this.leases.get(key);
      if (existing && existing.worktreePath === realWorktreePath) {
        existing.baseCommit = baseCommit;
        return existing;
      }
      const lease: GitWorktreeLease = {
        worktreeId,
        repoRoot: realRoot,
        worktreePath: realWorktreePath,
        branchName,
        baseCommit,
        createdAt: new Date().toISOString(),
      };
      this.leases.set(key, lease);
      return lease;
    }

    let branchTip: string | undefined;
    try {
      branchTip = await runGit(realRoot, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branchName}^{commit}`]);
    } catch (error) {
      if (!isMissingRevisionError(error)) throw error;
    }
    const baseCommit = branchTip ?? await runGit(realRoot, ['rev-parse', '--verify', '--end-of-options', `${refSpec}^{commit}`]);
    await mkdir(worktreesDir, { recursive: true });
    if (branchTip) {
      await runGit(realRoot, ['worktree', 'add', '--', worktreePath, branchName]);
    } else {
      await runGit(realRoot, ['worktree', 'add', '-b', branchName, '--', worktreePath, baseCommit]);
    }

    const realWorktreePath = await realpath(worktreePath).catch(() => worktreePath);
    const lease: GitWorktreeLease = {
      worktreeId,
      repoRoot: realRoot,
      worktreePath: realWorktreePath,
      branchName,
      baseCommit,
      createdAt: new Date().toISOString(),
    };
    this.leases.set(key, lease);
    return lease;
  }

  /** 查看隔离工作树相对基线的变更文件与汇总。 */
  async diffWorktree(repoRoot: string, rawWorktreeId: string): Promise<GitWorktreeDiffResult> {
    const resolvedRoot = resolve(repoRoot);
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const lease = this.leases.get(leaseKey(realRoot, worktreeId));
    const managed = resolveManagedWorktreePaths(this.getWorktreesDir(realRoot), worktreeId);
    const worktreePath = lease?.worktreePath ?? managed.worktreePath;
    const branchName = lease?.branchName ?? managed.branchName;
    const baseCommit = lease?.baseCommit ?? (await runGit(realRoot, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']));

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

  async checkpointWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { commitMessage?: string } = {},
  ): Promise<CheckpointResult> {
    try {
      const root = await realpath(repoRoot);
      const id = sanitizeWorktreeId(rawWorktreeId);
      const path = resolve(this.getWorktreesDir(root), id);
      if (!existsSync(path)) return { status: 'error', reason: `Worktree not found: ${path}` };
      const checkout = await this.verifyBranchCheckout(root, id, path, `wb/${id}`);
      const dirty = await runGit(checkout, ['status', '--porcelain=v1', '--untracked-files=all']);
      if (dirty) {
        await runGit(checkout, ['add', '-A']);
        await runGit(checkout, [...gitIdentity, 'commit', '-m', opts.commitMessage ?? `chore(worktree): checkpoint ${id}`]);
      }
      const commitOid = await runGit(checkout, ['rev-parse', '--verify', 'HEAD']);
      return { status: dirty ? 'committed' : 'clean', commitOid };
    } catch (error) {
      return { status: 'error', reason: errorDetail(error) };
    }
  }

  async rebaseWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    targetRef: string,
    opts: { commitMessage?: string; abortOnConflict?: boolean } = {},
  ): Promise<GitWorktreeRebaseResult> {
    try {
      const ref = targetRef.trim();
      if (!ref || ref.startsWith('-')) throw new Error(`Invalid targetRef: ${JSON.stringify(targetRef)}`);
      const root = await realpath(repoRoot);
      const id = sanitizeWorktreeId(rawWorktreeId);
      const target = await runGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
      const path = resolve(this.getWorktreesDir(root), id);
      const checkpoint = await this.checkpointWorktree(root, id, opts);
      if (checkpoint.status === 'error') return { status: 'error', reason: checkpoint.reason };
      try {
        await runGit(path, [...gitIdentity, 'rebase', '--', target]);
      } catch (error) {
        const unmerged = await runGit(path, ['diff', '--name-only', '-z', '--diff-filter=U']).catch(() => '');
        const conflictingPaths = unmerged.split('\0').filter(Boolean);
        if (opts.abortOnConflict !== false) await runGit(path, ['rebase', '--abort']).catch(() => undefined);
        return conflictingPaths.length
          ? { status: 'conflict', conflictingPaths, reason: errorDetail(error) }
          : { status: 'error', reason: errorDetail(error) };
      }
      const commitOid = await runGit(path, ['rev-parse', '--verify', 'HEAD']);
      const lease = this.leases.get(leaseKey(root, id));
      if (lease) lease.baseCommit = target;
      return { status: 'rebased', commitOid };
    } catch (error) {
      return { status: 'error', reason: errorDetail(error) };
    }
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
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const branchName = `wb/${worktreeId}`;
    try {
      if (await readHeadBranch(realRoot) === null) {
        return { status: 'error', reason: 'Main repository is in detached HEAD state; checkout a branch before merging worktree.' };
      }
    } catch (error) {
      return { status: 'error', reason: errorDetail(error) };
    }
    const checkpoint = await this.checkpointWorktree(realRoot, worktreeId, opts);
    if (checkpoint.status === 'error') return { status: 'error', reason: checkpoint.reason };

    try {
      await runGit(realRoot, [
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
      const commitOid = await runGit(realRoot, ['rev-parse', 'HEAD']);
      return { status: 'merged', commitOid };
    } catch (error) {
      let conflictingPaths: string[] = [];
      try {
        const unmerged = await runGit(realRoot, ['diff', '--name-only', '--diff-filter=U']);
        conflictingPaths = unmerged
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
      } catch {
        // 忽略提取冲突路径时的次级报错。
      }

      if (opts.abortOnConflict !== false) {
        await runGit(realRoot, ['merge', '--abort']).catch(() => undefined);
      }

      return {
        status: conflictingPaths.length > 0 ? 'conflict' : 'error',
        ...(conflictingPaths.length > 0 ? { conflictingPaths } : {}),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 校验指定工作树对应的 `wb/<id>` 分支是否已合并至主干 `HEAD` 或已不存在：
   * - 分支不存在时返回 `{ mergedOrAbsent: true, branchExists: false }`；
   * - 分支存在时通过 `git merge-base --is-ancestor` 判断是否已全部合入，未合入时返回 `{ mergedOrAbsent: false, branchExists: true, reason }`。
   */
  async isBranchMergedOrAbsent(
    repoRoot: string,
    rawWorktreeId: string,
  ): Promise<{ mergedOrAbsent: boolean; branchExists: boolean; reason?: string }> {
    const resolvedRoot = resolve(repoRoot);
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const branchName = `wb/${worktreeId}`;

    let branchExists = false;
    try {
      await runGit(realRoot, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branchName}^{commit}`]);
      branchExists = true;
    } catch (error) {
      if (!isMissingRevisionError(error)) throw error;
    }

    if (!branchExists) {
      return { mergedOrAbsent: true, branchExists: false };
    }

    try {
      await runGit(realRoot, ['merge-base', '--is-ancestor', `refs/heads/${branchName}`, 'HEAD']);
      return { mergedOrAbsent: true, branchExists: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        mergedOrAbsent: false,
        branchExists: true,
        reason: `分支 ${branchName} 仍有未合入主干的提交: ${detail}`,
      };
    }
  }

  /** 移除受管工作树并清理可选临时分支；Git 卸载失败时保留租约并向上抛错，严禁盲删目录。 */
  async removeWorktree(
    repoRoot: string,
    rawWorktreeId: string,
    opts: { deleteBranch?: boolean } = {},
  ): Promise<void> {
    const resolvedRoot = resolve(repoRoot);
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
    const worktreeId = sanitizeWorktreeId(rawWorktreeId);
    const key = leaseKey(realRoot, worktreeId);
    const { worktreePath, branchName } = resolveManagedWorktreePaths(this.getWorktreesDir(realRoot), worktreeId);

    if (existsSync(worktreePath)) {
      try {
        await this.verifyManagedCheckoutPath(realRoot, worktreeId, worktreePath);
      } catch (error) {
        throw new Error(`Refusing to remove unregistered directory outside git worktree list: ${worktreePath}: ${errorDetail(error)}`, { cause: error });
      }
      try {
        await runGit(realRoot, ['worktree', 'remove', '--force', worktreePath]);
      } catch (error) {
        throw new Error(`Git worktree remove failed for ${worktreePath}: ${errorDetail(error)}`, { cause: error });
      }
    } else {
      try {
        await runGit(realRoot, ['worktree', 'prune']);
      } catch (error) {
        throw new Error(`Git worktree prune failed for ${realRoot}: ${errorDetail(error)}`, { cause: error });
      }
    }

    if (opts.deleteBranch) {
      let branchExists = false;
      try {
        await runGit(realRoot, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branchName}^{commit}`]);
        branchExists = true;
      } catch (error) {
        if (!isMissingRevisionError(error)) throw error;
      }
      if (branchExists) {
        try {
          await runGit(realRoot, ['branch', '-D', branchName]);
        } catch (error) {
          throw new Error(`Git branch delete failed for ${branchName}: ${errorDetail(error)}`, { cause: error });
        }
      }
    }
    this.leases.delete(key);
  }
}
