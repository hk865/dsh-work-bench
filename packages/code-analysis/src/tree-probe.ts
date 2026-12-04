/**
 * M5-A Git 工作区非破坏性快照（tree OID）采集与 bash/pwsh 增量 diff 探测。
 * 通过进程级隔离临时对象库（`GIT_OBJECT_DIRECTORY`）与路径边界预筛，确保不会污染真实 `.git/objects`。
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PathBoundary } from './path-boundary.js';
import {
  BASH_PROBE_MAX_INCREMENTAL_PATHS,
  normalizeWorkspaceRelPath,
  TREE_CAPTURE_TIMEOUT_MS,
  type BashProbeDirtyResult,
} from './service-types.js';
import { WORKSPACE_DENIED_PREFIXES } from './workspace/denied-prefixes.js';
import { gitTopLevel, readHead } from './workspace/workspace-change-capture.js';

const execFileAsync = promisify(execFile);

// 每个工作区维护独立的临时对象目录，使树快照与 diff-tree / numstat 可读写同一套隔离对象而不污染主库。
const probeStoreByRoot = new Map<string, { baseDir: string; objectsDir: string; realObjectsDir: string }>();

async function ensureWorkspaceProbeStore(resolvedRoot: string): Promise<{ objectsDir: string; realObjectsDir: string } | null> {
  const existing = probeStoreByRoot.get(resolvedRoot);
  if (existing) {
    await mkdir(existing.objectsDir, { recursive: true });
    return { objectsDir: existing.objectsDir, realObjectsDir: existing.realObjectsDir };
  }

  let gitDirRaw: string;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', resolvedRoot, 'rev-parse', '--git-common-dir'],
      { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8' },
    );
    gitDirRaw = stdout.trim();
  } catch {
    return null;
  }
  if (!gitDirRaw) return null;

  const realGitDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(resolvedRoot, gitDirRaw);
  const realObjectsDir = join(realGitDir, 'objects');
  const hash = createHash('sha256').update(resolvedRoot, 'utf8').digest('hex').slice(0, 12);
  const baseDir = join(tmpdir(), `dsh-wb-probe-${process.pid}-${hash}`);
  const objectsDir = join(baseDir, 'objects');
  await mkdir(objectsDir, { recursive: true });
  probeStoreByRoot.set(resolvedRoot, { baseDir, objectsDir, realObjectsDir });
  return { objectsDir, realObjectsDir };
}

/** 构造可读取隔离探测对象与真实 Git 对象库的环境变量（用于 diff-tree / numstat 等只读查询）。 */
export function getWorkspaceProbeGitEnv(workspaceRoot: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const resolvedRoot = resolve(workspaceRoot);
  const entry = probeStoreByRoot.get(resolvedRoot);
  if (!entry) return baseEnv;
  return {
    ...baseEnv,
    GIT_OBJECT_DIRECTORY: entry.objectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: entry.realObjectsDir,
  };
}

/** 清理单个工作区或全部工作区的进程级临时探测对象目录。 */
export async function cleanupWorkspaceProbeEnv(workspaceRoot?: string): Promise<void> {
  if (workspaceRoot) {
    const resolvedRoot = resolve(workspaceRoot);
    const entry = probeStoreByRoot.get(resolvedRoot);
    if (!entry) return;
    probeStoreByRoot.delete(resolvedRoot);
    await rm(entry.baseDir, { recursive: true, force: true }).catch(() => {});
    return;
  }
  const all = [...probeStoreByRoot.values()];
  probeStoreByRoot.clear();
  await Promise.all(all.map(e => rm(e.baseDir, { recursive: true, force: true }).catch(() => {})));
}

function execGitWithStdin(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdinBuffer: Buffer,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      [...args],
      { env, timeout: TREE_CAPTURE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      err => {
        if (err) rejectPromise(err);
        else resolvePromise();
      },
    );
    child.stdin?.end(stdinBuffer);
  });
}

export async function captureWorktreeTreeOid(workspaceRoot: string): Promise<string | null> {
  const resolvedRoot = resolve(workspaceRoot);
  const topLevel = await gitTopLevel(resolvedRoot).catch(() => null);
  if (!topLevel) return null;

  let tmpDir: string | null = null;
  const baseArgs = [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false',
    '-c', 'filter.lfs.clean=',
    '-c', 'filter.lfs.smudge=',
    '-C', resolvedRoot,
  ];

  try {
    const probeStore = await ensureWorkspaceProbeStore(resolvedRoot);
    if (!probeStore) return null;
    tmpDir = await mkdtemp(join(tmpdir(), 'dsh-wb-tree-'));
    const tmpIndex = join(tmpDir, 'index');
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndex,
      GIT_OBJECT_DIRECTORY: probeStore.objectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: probeStore.realObjectsDir,
    };

    const headOid = await readHead(resolvedRoot).catch(() => null);
    if (headOid) {
      await execFileAsync('git', [...baseArgs, 'read-tree', 'HEAD'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    }

    // 先收集候选路径并通过 PathBoundary 过滤，禁止将拒绝前缀或越界路径写入隔离索引/对象。
    const boundary = await PathBoundary.create(resolvedRoot, { deniedPrefixes: WORKSPACE_DENIED_PREFIXES });
    const { stdout: lsOut } = await execFileAsync(
      'git',
      [...baseArgs, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
      { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    const allowedPaths = lsOut
      .split('\0')
      .map(p => normalizeWorkspaceRelPath(resolvedRoot, p))
      .filter((p): p is string => p !== null && boundary.isAllowedPath(p));

    // 移除索引中被拒绝前缀的已跟踪项（若有），再批量增量更新白名单路径。
    if (allowedPaths.length > 0) {
      const pathspecPayload = Buffer.from(allowedPaths.join('\0') + '\0', 'utf8');
      await execGitWithStdin(
        [...baseArgs, 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
        gitEnv,
        pathspecPayload,
      );
    }

    const { stdout } = await execFileAsync('git', [...baseArgs, 'write-tree'], { env: gitEnv, timeout: TREE_CAPTURE_TIMEOUT_MS });
    const oid = stdout.trim();
    return oid.length > 0 ? oid : null;
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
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
        {
          timeout: TREE_CAPTURE_TIMEOUT_MS,
          encoding: 'utf8',
          env: getWorkspaceProbeGitEnv(resolvedRoot),
        },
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
