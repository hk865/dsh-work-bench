import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ARCHITECTURE_FILE_PATH, MODULES_DIRECTORY, NOTES_DIRECTORY } from './codec.js';

const execFileAsync = promisify(execFile);

const MAX_PROBE_PATHS = 20_000;
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type GitKnowledgeProbeResult =
  | { kind: 'git'; oid: string | null; head: string | null; dirtyPaths: string[]; truncated: boolean }
  | { kind: 'not_git' }
  | { kind: 'unknown'; reason: string };

/** 判断路径是否属于受跟踪的 `.workbench/` 正式知识目录（排除 `.workbench/local`）。 */
export function isTrackedKnowledgePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (normalized === '.workbench') return true;
  if (!normalized.startsWith('.workbench/')) return false;
  return normalized !== '.workbench/local' && !normalized.startsWith('.workbench/local/');
}

function skipSpaceSeparatedFields(buf: Buffer, start: number, fieldCount: number): number | null {
  let pos = start;
  for (let i = 0; i < fieldCount; i += 1) {
    const space = buf.indexOf(0x20, pos);
    if (space === -1) return null;
    pos = space + 1;
  }
  return pos;
}

/**
 * 解析 `git status --porcelain=v2 -z --branch` 原始 NUL 分隔字节流。
 * 按字段计数精准切分，完整保留路径中的空格、制表符和引号。
 */
export function parseGitPorcelainV2Z(raw: Buffer): GitKnowledgeProbeResult {
  let oid: string | null = null;
  let head: string | null = null;
  const dirtyPaths: string[] = [];
  let truncated = false;

  let pos = 0;
  while (pos < raw.length) {
    const nul = raw.indexOf(0x00, pos);
    if (nul === -1) {
      return { kind: 'unknown', reason: 'git status output truncated before NUL terminator' };
    }
    const rec = raw.subarray(pos, nul);
    pos = nul + 1;
    if (rec.length === 0) continue;

    const tag = String.fromCharCode(rec[0]!);
    if (tag === '#') {
      const line = rec.toString('utf8');
      if (line.startsWith('# branch.oid ')) {
        const val = line.slice('# branch.oid '.length).trim();
        oid = val === '(initial)' ? null : val;
      } else if (line.startsWith('# branch.head ')) {
        head = line.slice('# branch.head '.length).trim();
      }
      continue;
    }

    if (tag === '1' && rec[1] === 0x20) {
      const pathStart = skipSpaceSeparatedFields(rec, 2, 7);
      if (pathStart === null) {
        return { kind: 'unknown', reason: 'malformed porcelain v2 type-1 record' };
      }
      if (dirtyPaths.length < MAX_PROBE_PATHS) {
        dirtyPaths.push(rec.subarray(pathStart).toString('utf8'));
      } else {
        truncated = true;
      }
      continue;
    }

    if (tag === '2' && rec[1] === 0x20) {
      const pathStart = skipSpaceSeparatedFields(rec, 2, 8);
      if (pathStart === null) {
        return { kind: 'unknown', reason: 'malformed porcelain v2 type-2 record' };
      }
      const nextNul = raw.indexOf(0x00, pos);
      if (nextNul === -1) {
        return { kind: 'unknown', reason: 'truncated rename original path in git status output' };
      }
      const newPath = rec.subarray(pathStart).toString('utf8');
      const origPath = raw.subarray(pos, nextNul).toString('utf8');
      pos = nextNul + 1;
      for (const p of [newPath, origPath]) {
        if (dirtyPaths.length < MAX_PROBE_PATHS) {
          dirtyPaths.push(p);
        } else {
          truncated = true;
        }
      }
      continue;
    }

    if (tag === 'u' && rec[1] === 0x20) {
      const pathStart = skipSpaceSeparatedFields(rec, 2, 9);
      if (pathStart === null) {
        return { kind: 'unknown', reason: 'malformed porcelain v2 unmerged record' };
      }
      if (dirtyPaths.length < MAX_PROBE_PATHS) {
        dirtyPaths.push(rec.subarray(pathStart).toString('utf8'));
      } else {
        truncated = true;
      }
      continue;
    }

    if ((tag === '?' || tag === '!') && rec[1] === 0x20) {
      if (tag === '?') {
        if (dirtyPaths.length < MAX_PROBE_PATHS) {
          dirtyPaths.push(rec.subarray(2).toString('utf8'));
        } else {
          truncated = true;
        }
      }
      continue;
    }

    return { kind: 'unknown', reason: `unrecognized porcelain v2 record prefix: ${tag}` };
  }

  return { kind: 'git', oid, head, dirtyPaths, truncated };
}

/**
 * 受控只读 Git 状态探针：使用 `--no-optional-locks` 与 porcelain v2 获取分支、HEAD OID 与工作区脏路径。
 */
export async function probeGitStatusV2(
  realRoot: string,
  signal?: AbortSignal,
): Promise<GitKnowledgeProbeResult> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        '-C',
        realRoot,
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--no-ahead-behind',
        '--untracked-files=all',
      ],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: 'buffer',
        signal,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
      },
    );
    return parseGitPorcelainV2Z(stdout);
  } catch (error) {
    const stderr =
      error && typeof error === 'object' && 'stderr' in error
        ? String((error as { stderr?: unknown }).stderr ?? '')
        : '';
    if (/not a git repository|不是\s*git\s*仓库/i.test(stderr)) {
      return { kind: 'not_git' };
    }
    return {
      kind: 'unknown',
      reason: error instanceof Error ? error.message : 'git status probe failed',
    };
  }
}

/** 检查当前仓库是否在 HEAD 提交中记录过指定相对路径。 */
export async function gitHeadHasPath(
  realRoot: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      ['--no-optional-locks', '-C', realRoot, 'cat-file', '-e', `HEAD:${relPath}`],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 4096,
        signal,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
      },
    );
    return true;
  } catch {
    return false;
  }
}

export type GitIgnoredProbeResult =
  | { kind: 'ok'; ignored: Set<string> }
  | { kind: 'not_git' }
  | { kind: 'unknown'; reason: string };

/**
 * 批量检测给定相对路径是否被 `.gitignore` 等忽略规则命中，防止受忽略的 `basisFiles` 在 `git status` 探针中被静默跳过。
 */
export async function probeGitIgnoredPaths(
  realRoot: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
): Promise<GitIgnoredProbeResult> {
  if (relPaths.length === 0) {
    return { kind: 'ok', ignored: new Set() };
  }
  if (signal?.aborted) {
    return { kind: 'unknown', reason: 'git check-ignore aborted' };
  }

  return new Promise(resolveProbe => {
    const child = spawn(
      'git',
      ['--no-optional-locks', '-C', realRoot, 'check-ignore', '-z', '--stdin'],
      {
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let spawned = false;
    let forcedErrorReason: string | null = null;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;

    child.once('spawn', () => {
      spawned = true;
    });

    const finish = (res: GitIgnoredProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sigkillTimer) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      resolveProbe(res);
    };

    const terminateChild = (reason: string): void => {
      if (forcedErrorReason === null) {
        forcedErrorReason = reason;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略已退出子进程信号异常。
      }
      if (!sigkillTimer) {
        sigkillTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // 忽略已退出子进程信号异常。
          }
        }, 250);
        sigkillTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      terminateChild('git check-ignore aborted');
    };

    const timer = setTimeout(() => {
      terminateChild('git check-ignore timed out');
    }, GIT_TIMEOUT_MS);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > GIT_MAX_BUFFER_BYTES) {
        terminateChild('git check-ignore output exceeded max buffer');
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });

    child.stdin.on('error', () => undefined);
    // 仅在未 spawn 成功或子进程 close 时落定 Promise；已 spawn 后的 error 仅记录原因并等 close 收尾，防止 close() 提前返回。
    child.on('error', err => {
      const reason = err instanceof Error ? err.message : 'git check-ignore spawn failed';
      if (!spawned) {
        finish({
          kind: 'unknown',
          reason: forcedErrorReason ?? reason,
        });
        return;
      }
      if (forcedErrorReason === null) {
        forcedErrorReason = reason;
      }
    });

    child.on('close', code => {
      if (forcedErrorReason !== null) {
        finish({ kind: 'unknown', reason: forcedErrorReason });
        return;
      }
      if (code === 0) {
        const raw = Buffer.concat(outChunks).toString('utf8');
        const ignored = new Set(
          raw
            .split('\0')
            .filter(Boolean)
            .map(p => p.replace(/\\/g, '/')),
        );
        finish({ kind: 'ok', ignored });
        return;
      }
      if (code === 1) {
        finish({ kind: 'ok', ignored: new Set() });
        return;
      }
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (/not a git repository|不是\s*git\s*仓库/i.test(stderr)) {
        finish({ kind: 'not_git' });
        return;
      }
      finish({
        kind: 'unknown',
        reason: stderr || `git check-ignore exited with code ${String(code)}`,
      });
    });

    child.stdin.end(Buffer.from(`${relPaths.join('\0')}\0`, 'utf8'));
  });
}

/**
 * 非 Git 仓库兜底指纹：扫描 `.workbench/` 下受跟踪的知识文件元信息 `(relPath, size, mtimeMs)`，
 * 避免仅检查根目录 mtime 而漏掉子文件原地改写。
 */
export async function computeKnowledgeDirFingerprint(
  realRoot: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const entries: string[] = [];
  const statFile = async (relPath: string): Promise<boolean> => {
    signal?.throwIfAborted();
    try {
      const st = await lstat(join(realRoot, relPath));
      if (st.isSymbolicLink() || !st.isFile()) return false;
      entries.push(`${relPath}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      return true;
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      return code === 'ENOENT';
    }
  };

  try {
    const wbStat = await lstat(join(realRoot, '.workbench'));
    if (wbStat.isSymbolicLink() || !wbStat.isDirectory()) return null;
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
    return code === 'ENOENT' ? 'missing' : null;
  }

  if (!(await statFile(ARCHITECTURE_FILE_PATH))) return null;

  try {
    const modStat = await lstat(join(realRoot, MODULES_DIRECTORY));
    if (modStat.isSymbolicLink() || !modStat.isDirectory()) return null;
    for (const name of (await readdir(join(realRoot, MODULES_DIRECTORY))).sort()) {
      if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
      if (!(await statFile(`${MODULES_DIRECTORY}/${name}`))) return null;
    }
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
    if (code !== 'ENOENT') return null;
  }

  try {
    const notesStat = await lstat(join(realRoot, NOTES_DIRECTORY));
    if (notesStat.isSymbolicLink() || !notesStat.isDirectory()) return null;
    for (const bucket of (await readdir(join(realRoot, NOTES_DIRECTORY))).sort()) {
      if (bucket === 'local' || bucket.startsWith('.')) continue;
      const bPath = join(realRoot, NOTES_DIRECTORY, bucket);
      const bStat = await lstat(bPath);
      if (bStat.isSymbolicLink() || !bStat.isDirectory()) return null;
      for (const file of (await readdir(bPath)).sort()) {
        if (!file.endsWith('.md') || file.startsWith('.tmp-')) continue;
        if (!(await statFile(`${NOTES_DIRECTORY}/${bucket}/${file}`))) return null;
      }
    }
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
    if (code !== 'ENOENT') return null;
  }

  return createHash('sha256').update(entries.join('\n'), 'utf8').digest('hex').slice(0, 24);
}
