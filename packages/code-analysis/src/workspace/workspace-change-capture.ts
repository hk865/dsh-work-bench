/**
 * 只读 Git 基础辅助函数：提供顶层目录判定、Blob 哈希计算、引用/HEAD 解析与提交树枚举。
 * 所有 Git 调用均禁用 optional locks 与 fsmonitor，不执行任何仓库钩子或外部 diff。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);

type TreeEntry = { mode: string; blobId: string };
type ObjectFormat = 'sha1' | 'sha256';

/** 树列表格式异常或不完整时抛出的只读捕获错误。 */
class WorkspaceCaptureReadError extends Error {}

const GIT_TIMEOUT_MS = 15_000;
const COMPLETE_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root: string, args: readonly string[], timeout: number = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execute(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root, ...args],
    {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      // 固定英文输出，便于 failedReadAnswer 稳定识别 "not a git repository" 文案。
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8' },
    },
  );
  return stdout;
}

/** 仅当 `root` 本身就是工作树顶层目录时返回其顶层路径，否则返回 `null`。 */
export async function gitTopLevel(root: string): Promise<string | null> {
  try {
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
    if (top === '') return null;
    return (await realpath(top)) === (await realpath(root)) ? top : null;
  } catch {
    return null;
  }
}

export function gitBlobId(body: Uint8Array, format: ObjectFormat): string {
  return createHash(format).update(`blob ${body.length}\0`).update(body).digest('hex');
}

/**
 * 区分确定不存在（退出码 1，或退出码 128 且明确提示无 Git 仓库）与不可读故障。
 */
function failedReadAnswer(error: unknown): 'absent' | 'unreadable' {
  const { code, stderr } = error as { code?: unknown; stderr?: unknown };
  return code === 1 || (code === 128 && /not a git repository \(or any/i.test(String(stderr))) ? 'absent' : 'unreadable';
}

/** 通过 `rev-parse --verify -q <ref>` 解析提交 OID，并区分 `absent` 与 `unreadable`。 */
export async function readRef(root: string, ref: string):
  Promise<{ status: 'commit'; oid: string } | { status: 'absent' } | { status: 'unreadable' }> {
  try {
    const value = (await git(root, ['rev-parse', '--verify', '-q', ref])).trim();
    return COMPLETE_OID.test(value) ? { status: 'commit', oid: value } : { status: 'unreadable' };
  } catch (error) {
    return { status: failedReadAnswer(error) };
  }
}

/** 返回 HEAD 对应的提交 OID；不存在或不可读时返回 `null`。 */
export async function readHead(root: string): Promise<string | null> {
  const head = await readRef(root, 'HEAD');
  return head.status === 'commit' ? head.oid : null;
}

export function pickObjectFormat(commit: string): ObjectFormat {
  return commit.length === 64 ? 'sha256' : 'sha1';
}

/**
 * 读取指定提交的树项（mode + blobId）。未传 `paths` 时递归列出整棵树（拒绝非 blob/gitlink）；
 * 传入 `paths` 时以字面路径模式仅读取目标路径条目，并保留目录/子模块/符号链接自身 mode。
 */
export async function readTree(
  root: string, commit: string, format: ObjectFormat, paths?: readonly string[],
): Promise<Map<string, TreeEntry>> {
  const output = await git(root, paths === undefined
    ? ['ls-tree', '-r', '-z', '--full-tree', commit]
    : ['--literal-pathspecs', 'ls-tree', '-t', '-z', '--full-tree', commit, '--', ...paths]);
  const wanted = paths === undefined ? null : new Set(paths);
  const tree = new Map<string, TreeEntry>();
  for (const raw of output.split('\0')) {
    if (raw.length === 0) continue;
    const tab = raw.indexOf('\t');
    if (tab < 0) throw new WorkspaceCaptureReadError('the git tree listing is malformed');
    const meta = raw.slice(0, tab);
    const path = raw.slice(tab + 1);
    const match = /^([0-9]{6}) ([a-z]+) ([a-f0-9]{40,64})$/.exec(meta);
    const mode = match?.[1];
    const kind = match?.[2];
    const blobId = match?.[3];
    if (wanted !== null && mode !== undefined && blobId !== undefined) {
      if (wanted.has(path)) tree.set(path, { mode, blobId });
      continue;
    }
    if (mode === undefined || kind !== 'blob' || blobId === undefined || mode === '160000') {
      throw new WorkspaceCaptureReadError('the git tree has no complete file comparison');
    }
    tree.set(path, { mode, blobId });
  }
  void format;
  return tree;
}
