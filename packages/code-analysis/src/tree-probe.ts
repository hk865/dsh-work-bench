/**
 * M5-A Git 工作区非破坏性快照（tree OID）采集与 bash/pwsh 增量 diff 探测。
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  BASH_PROBE_MAX_INCREMENTAL_PATHS,
  normalizeWorkspaceRelPath,
  TREE_CAPTURE_TIMEOUT_MS,
  type BashProbeDirtyResult,
} from './service-types.js';
import { gitTopLevel, readHead } from './workspace/workspace-change-capture.js';

const execFileAsync = promisify(execFile);

export async function captureWorktreeTreeOid(workspaceRoot: string): Promise<string | null> {
  const resolvedRoot = resolve(workspaceRoot);
  const topLevel = await gitTopLevel(resolvedRoot).catch(() => null);
  if (!topLevel) return null;

  const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-wb-tree-'));
  const tmpIndex = join(tmpDir, 'index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const baseArgs = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', resolvedRoot];

  try {
    const headOid = await readHead(resolvedRoot).catch(() => null);
    if (headOid) {
      await execFileAsync('git', [...baseArgs, 'read-tree', 'HEAD'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    }
    await execFileAsync('git', [...baseArgs, 'add', '-A', '--', '.'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    const { stdout } = await execFileAsync('git', [...baseArgs, 'write-tree'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    const oid = stdout.trim();
    return oid.length > 0 ? oid : null;
  } catch {
    return null;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}


export async function probeDirtyPathsCore(opts: {
  workspaceRoot: string;
  baselineTreeOid?: string | null;
  lastShellTreeByWorkspace: Map<string, string>;
  invalidatePath: (root: string, path: string) => void;
  invalidateWorkspace: (root: string) => void;
  recordShellDiff: (root: string, path: string) => void;
}): Promise<BashProbeDirtyResult> {
  const { workspaceRoot, baselineTreeOid, lastShellTreeByWorkspace, invalidatePath, invalidateWorkspace, recordShellDiff } = opts;
    const resolvedRoot = resolve(workspaceRoot);
    const currentTreeOid = await captureWorktreeTreeOid(resolvedRoot);
    if (!currentTreeOid) {
      invalidateWorkspace(resolvedRoot);
      return {
        mode: 'full_fallback',
        dirtyPaths: [],
        baselineTreeOid: baselineTreeOid ?? null,
        currentTreeOid: null,
        reason: 'tree_capture_unavailable',
      };
    }

    const effectiveBaseline = baselineTreeOid !== undefined
      ? baselineTreeOid
      : (lastShellTreeByWorkspace.get(resolvedRoot) ?? null);
    lastShellTreeByWorkspace.set(resolvedRoot, currentTreeOid);

    let dirtyPaths: string[] = [];
    if (effectiveBaseline) {
      if (effectiveBaseline === currentTreeOid) {
        return {
          mode: 'clean',
          dirtyPaths: [],
          baselineTreeOid: effectiveBaseline,
          currentTreeOid,
        };
      }
      try {
        const { stdout } = await execFileAsync(
          'git',
          [
            '--no-optional-locks',
            '-c',
            'core.fsmonitor=false',
            '-C',
            resolvedRoot,
            'diff-tree',
            '-r',
            '--name-only',
            '-z',
            '--no-commit-id',
            '--relative',
            effectiveBaseline,
            currentTreeOid,
          ],
          { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8' },
        );
        dirtyPaths = stdout
          .split('\0')
          .map(p => normalizeWorkspaceRelPath(resolvedRoot, p))
          .filter((p): p is string => Boolean(p));
      } catch {
        invalidateWorkspace(resolvedRoot);
        return {
          mode: 'full_fallback',
          dirtyPaths: [],
          baselineTreeOid: effectiveBaseline,
          currentTreeOid,
          reason: 'diff_tree_failed',
        };
      }
    } else {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', resolvedRoot, 'status', '--porcelain=v1', '-z', '-uall'],
          { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8' },
        );
        const tokens = stdout.split('\0').filter(Boolean);
        const parsed = new Set<string>();
        for (let i = 0; i < tokens.length; i += 1) {
          const entry = tokens[i]!;
          if (entry.length < 4) continue;
          const status = entry.slice(0, 2);
          const rawPath = entry.slice(3);
          const norm = normalizeWorkspaceRelPath(resolvedRoot, rawPath);
          if (norm) parsed.add(norm);
          if ((status.includes('R') || status.includes('C')) && i + 1 < tokens.length) {
            i += 1;
            const prevNorm = normalizeWorkspaceRelPath(resolvedRoot, tokens[i]!);
            if (prevNorm) parsed.add(prevNorm);
          }
        }
        dirtyPaths = [...parsed];
      } catch {
        invalidateWorkspace(resolvedRoot);
        return {
          mode: 'full_fallback',
          dirtyPaths: [],
          baselineTreeOid: null,
          currentTreeOid,
          reason: 'git_status_failed',
        };
      }
    }

    const deduped = [...new Set(dirtyPaths)];
    if (deduped.length === 0) {
      return {
        mode: 'clean',
        dirtyPaths: [],
        baselineTreeOid: effectiveBaseline,
        currentTreeOid,
      };
    }

    if (deduped.length > BASH_PROBE_MAX_INCREMENTAL_PATHS) {
      invalidateWorkspace(resolvedRoot);
      return {
        mode: 'full_fallback',
        dirtyPaths: deduped,
        baselineTreeOid: effectiveBaseline,
        currentTreeOid,
        reason: 'exceeded_incremental_threshold',
      };
    }

    for (const p of deduped) {
      invalidatePath(resolvedRoot, p);
      recordShellDiff(resolvedRoot, p);
    }
    return {
      mode: 'incremental',
      dirtyPaths: deduped,
      baselineTreeOid: effectiveBaseline,
      currentTreeOid,
    };
}

  /** 对单个工作区路径立即标脏并清理内存 LRU（异步写库延迟到后续校验或显式清理）。 */
