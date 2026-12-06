import { constants as fsConstants, type Stats } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';

/** 归档元信息正文上限：8 KiB；读取时最多多取 1 字节用于判定超限。 */
export const MAX_ARCHIVED_HEADER_BYTES = 8 * 1024;

/** Linux 上逐级打开目录的 flags：拒绝符号链接，且只接受目录。 */
const DIRECTORY_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
/** 最终文件只读、拒绝符号链接；O_NONBLOCK 避免 FIFO 等特殊文件阻塞打开。 */
const FILE_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const FD_ROOT = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
const SAFE_OPEN_SUPPORTED = [fsConstants.O_DIRECTORY, fsConstants.O_NOFOLLOW, fsConstants.O_NONBLOCK]
  .every(value => typeof value === 'number');

/** 归档元信息单次读取的失败分类，供调用方诚实降级计数。 */
export type ArchivedSessionReadErrorCode =
  | 'outside_root'
  | 'symlink_blocked'
  | 'not_regular_file'
  | 'too_large'
  | 'invalid_json'
  | 'invalid_structure'
  | 'directory_read_failed'
  | 'read_failed';

export class ArchivedSessionReadError extends Error {
  readonly code: ArchivedSessionReadErrorCode;

  constructor(code: ArchivedSessionReadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArchivedSessionReadError';
    this.code = code;
  }
}

function isSameOrInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
}

/**
 * /proc/self/fd 是 Linux 的目录句柄引用：子路径解析以已打开 fd 为锚点，
 * 不会在 lstat/realpath 与 open 之间重新按字符串路径解析父目录。
 */
function descriptorPath(handle: FileHandle): string {
  return `${FD_ROOT}/${handle.fd}`;
}

function assertSafeOpenSupported(): void {
  // 安全 fallback：非 Linux 使用 /dev/fd；若平台连目录/禁链接/非阻塞常量都不足，
  // 必须拒绝读取，绝不能退化为 lstat/realpath 后再按裸字符串路径 open。
  if (!SAFE_OPEN_SUPPORTED) {
    throw new ArchivedSessionReadError('read_failed', '当前平台缺少安全目录遍历所需的 open 常量');
  }
}

async function openDirectoryNoFollow(
  directoryPath: string,
  message: string,
  notDirectoryCode: 'outside_root' | 'symlink_blocked' = 'symlink_blocked',
): Promise<FileHandle> {
  assertSafeOpenSupported();
  try {
    return await open(directoryPath, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      // Linux 对 O_DIRECTORY | O_NOFOLLOW 的符号链接通常返回 ENOTDIR。
      throw new ArchivedSessionReadError(notDirectoryCode, message, { cause: error });
    }
    throw new ArchivedSessionReadError('read_failed', message, { cause: error });
  }
}

async function openFileNoFollow(filePath: string): Promise<FileHandle> {
  assertSafeOpenSupported();
  try {
    return await open(filePath, FILE_OPEN_FLAGS);
  } catch (error) {
    if (errorCode(error) === 'ELOOP') {
      throw new ArchivedSessionReadError('symlink_blocked', '归档文件是符号链接', { cause: error });
    }
    throw new ArchivedSessionReadError('read_failed', '打开归档文件失败', { cause: error });
  }
}

/**
 * 从文件系统根开始逐级以 O_DIRECTORY | O_NOFOLLOW 打开目录，并始终持有父级 fd。
 * 唯一按绝对路径打开的是文件系统根；root 自身及其所有中间父目录也都通过 fd 子路径打开，
 * 因而 realpath/lstat 之后替换中间目录的攻击窗口同样被覆盖。
 * includeTarget=false 时停在目标父目录；true 时把目标本身也作为目录打开。
 */
async function withDirectoryFd<T>(
  rootPath: string,
  targetPath: string,
  includeTarget: boolean,
  operation: (directoryFdPath: string, finalPart: string | undefined) => Promise<T>,
): Promise<T> {
  const resolvedRoot = path.resolve(rootPath);
  const absoluteTarget = path.resolve(targetPath);
  if (!isSameOrInside(absoluteTarget, resolvedRoot)) {
    throw new ArchivedSessionReadError('outside_root', '归档路径越出会话根目录');
  }

  const filesystemRoot = path.parse(resolvedRoot).root;
  const rootParts = path.relative(filesystemRoot, resolvedRoot).split(path.sep).filter(Boolean);
  const relative = path.relative(resolvedRoot, absoluteTarget);
  const targetParts = relative ? relative.split(path.sep) : [];
  const parts = [...rootParts, ...targetParts];
  let current = await openDirectoryNoFollow(
    filesystemRoot,
    '无法安全打开文件系统根目录',
    'outside_root',
  );
  const handles: FileHandle[] = [current];
  try {
    const directoryPartCount = includeTarget ? parts.length : Math.max(0, parts.length - 1);
    for (const part of parts.slice(0, directoryPartCount)) {
      current = await openDirectoryNoFollow(
        path.join(descriptorPath(current), part),
        '归档文件父目录是符号链接或不是目录',
      );
      handles.push(current);
    }
    return await operation(descriptorPath(current), includeTarget ? undefined : parts.at(-1));
  } finally {
    for (const handle of handles.reverse()) {
      await handle.close().catch(() => undefined);
    }
  }
}

/** 已从受信任文件系统根逐级持有到 root 的目录句柄。 */
export interface ArchivedDirectoryFd {
  readonly path: string;
  readonly fdPath: string;
  /** 子目录由扫描器负责关闭；根目录由 withArchivedDirectoryRoot 的 finally 统一关闭。 */
  readonly handle?: FileHandle;
}

/**
 * 在完整目录 fd 链存活期间执行操作。扫描与文件读取必须复用这里返回的目录 fd，
 * 不得为每个子目录或文件重新按绝对路径打开 sessions/dshHome。
 */
export async function withArchivedDirectoryRoot<T>(
  rootPath: string,
  operation: (directory: ArchivedDirectoryFd) => Promise<T>,
): Promise<T> {
  const resolvedRoot = path.resolve(rootPath);
  return withDirectoryFd(resolvedRoot, resolvedRoot, true, async fdPath => operation({
    path: resolvedRoot,
    fdPath,
  }));
}

/** 仅从父目录已持有的 fd 打开一个子目录，并继续持有该子目录 fd。 */
export async function openArchivedChildDirectory(
  parent: ArchivedDirectoryFd,
  childName: string,
): Promise<ArchivedDirectoryFd> {
  if (!childName || childName === '.' || childName === '..' || childName.includes('/') || childName.includes('\\')) {
    throw new ArchivedSessionReadError('outside_root', '归档子目录名非法');
  }
  const handle = await openDirectoryNoFollow(
    path.join(parent.fdPath, childName),
    '归档子目录是符号链接或不是目录',
  );
  return { path: path.join(parent.path, childName), fdPath: descriptorPath(handle), handle };
}

/** 关闭由 openArchivedChildDirectory 持有的目录 fd；根目录由外层 finally 关闭。 */
export async function closeArchivedDirectory(directory: ArchivedDirectoryFd): Promise<void> {
  await directory.handle?.close().catch(() => undefined);
}

/** 安全枚举目录；返回的 Dirent 只用于决策，后续读取仍复用同一目录 fd。 */
export async function readArchivedDirectoryEntries(directory: ArchivedDirectoryFd) {
  try {
    return await readdir(directory.fdPath, { withFileTypes: true });
  } catch (error) {
    throw new ArchivedSessionReadError('directory_read_failed', '读取归档目录失败', { cause: error });
  }
}

/** 兼容单次读取入口：仍从文件系统根建立完整 fd 链。 */
export async function readDirectoryEntriesSafe(rootPath: string, directoryPath: string) {
  return withDirectoryFd(rootPath, directoryPath, true, async directoryFdPath =>
    readArchivedDirectoryEntries({ path: path.resolve(directoryPath), fdPath: directoryFdPath }));
}

/** 在同一组目录 fd 上打开最终文件，并只信任该 FileHandle.stat() 的类型判定。 */
async function openBoundedFileInDirectory(
  directory: ArchivedDirectoryFd,
  finalPart: string,
): Promise<{ handle: FileHandle; stat: Stats }> {
  const handle = await openFileNoFollow(path.join(directory.fdPath, finalPart));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ArchivedSessionReadError('not_regular_file', '归档目标不是普通文件');
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof ArchivedSessionReadError) throw error;
    throw new ArchivedSessionReadError('read_failed', '读取归档文件句柄状态失败', { cause: error });
  }
}

/** 在已持有目录 fd 上校验目标为非符号链接普通文件（如 DSH 0.2.3 SQLite 会话库），校验后立即关闭句柄。 */
export async function assertRegularFileInDirectory(
  directory: ArchivedDirectoryFd,
  fileName: string,
): Promise<void> {
  if (!fileName || fileName === '.' || fileName === '..' || fileName.includes('/') || fileName.includes('\\')) {
    throw new ArchivedSessionReadError('outside_root', '归档文件名非法');
  }
  const { handle } = await openBoundedFileInDirectory(directory, fileName);
  await handle.close().catch(() => undefined);
}

async function openBoundedFile(rootPath: string, filePath: string): Promise<{ handle: FileHandle; stat: Stats }> {
  return withDirectoryFd(rootPath, filePath, false, async (directoryFdPath, finalPart) =>
    openBoundedFileInDirectory({ path: path.dirname(filePath), fdPath: directoryFdPath }, finalPart ?? ''));
}

function assertReadLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= Number.MAX_SAFE_INTEGER) {
    throw new ArchivedSessionReadError('too_large', '归档读取上限无效');
  }
}

/**
 * 在同一文件句柄上循环读取，最多触碰 maxBytes + 1 字节以判定超限。
 * 不依赖 stat 的初始大小，因此并发追加也不会造成无界读取。
 */
async function readBounded(handle: FileHandle, maxBytes: number, stopAtNewline: boolean): Promise<Buffer> {
  assertReadLimit(maxBytes);
  const limit = maxBytes + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const length = Math.min(8192, limit - total);
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, length, null));
    } catch (error) {
      throw new ArchivedSessionReadError('read_failed', '循环读取归档文件失败', { cause: error });
    }
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    chunks.push(chunk);
    total += bytesRead;
    if (stopAtNewline && chunk.includes(0x0a)) break;
  }
  return Buffer.concat(chunks, total);
}

function parseJsonBytes(bytes: Buffer, maxBytes: number): unknown {
  if (bytes.byteLength > maxBytes) {
    throw new ArchivedSessionReadError('too_large', `归档内容超过 ${maxBytes} 字节上限`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new ArchivedSessionReadError('invalid_json', '归档内容不是合法 UTF-8', { cause: error });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ArchivedSessionReadError('invalid_json', '归档内容不是合法 JSON', { cause: error });
  }
}

async function readFirstJsonLineFromHandle(handle: FileHandle, maxBytes: number): Promise<unknown> {
  assertReadLimit(maxBytes);
  const bytes = await readBounded(handle, maxBytes, true);
  if (bytes.byteLength === 0) {
    throw new ArchivedSessionReadError('invalid_json', 'JSONL 首行为空白');
  }
  const newline = bytes.indexOf(0x0a);
  const lineBytes = newline >= 0 ? bytes.subarray(0, newline) : bytes;
  if (lineBytes.byteLength > maxBytes || (newline < 0 && bytes.byteLength > maxBytes)) {
    throw new ArchivedSessionReadError('too_large', `JSONL 首行超过 ${maxBytes} 字节上限`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(lineBytes);
  } catch (error) {
    throw new ArchivedSessionReadError('invalid_json', 'JSONL 首行不是合法 UTF-8', { cause: error });
  }
  const line = text.trim();
  if (!line) {
    throw new ArchivedSessionReadError('invalid_json', 'JSONL 首行为空白');
  }
  return parseJsonBytes(lineBytes, maxBytes);
}

/** 复用扫描目录已持有的 fd 读取 JSONL 首行，不重新解析任何父目录。 */
export async function readFirstJsonLineFromDirectory(
  directory: ArchivedDirectoryFd,
  fileName: string,
  maxBytes = MAX_ARCHIVED_HEADER_BYTES,
): Promise<unknown> {
  assertReadLimit(maxBytes);
  const { handle } = await openBoundedFileInDirectory(directory, fileName);
  try {
    return await readFirstJsonLineFromHandle(handle, maxBytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 单句柄严格有界读取 JSONL 首行；空白、超限或损坏都必须抛错。 */
export async function readFirstJsonLineSafe(
  rootPath: string,
  filePath: string,
  maxBytes = MAX_ARCHIVED_HEADER_BYTES,
): Promise<unknown> {
  const { handle } = await openBoundedFile(rootPath, filePath);
  try {
    return await readFirstJsonLineFromHandle(handle, maxBytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readSmallJsonFromHandle(handle: FileHandle, stat: Stats, maxBytes: number): Promise<unknown> {
  assertReadLimit(maxBytes);
  if (stat.size > maxBytes) {
    throw new ArchivedSessionReadError('too_large', `归档 JSON 超过 ${maxBytes} 字节上限`);
  }
  const bytes = await readBounded(handle, maxBytes, false);
  return parseJsonBytes(bytes, maxBytes);
}

/** 复用扫描目录已持有的 fd 读取小 JSON，不重新解析任何父目录。 */
export async function readSmallJsonFromDirectory(
  directory: ArchivedDirectoryFd,
  fileName: string,
  maxBytes = MAX_ARCHIVED_HEADER_BYTES,
): Promise<unknown> {
  const { handle, stat } = await openBoundedFileInDirectory(directory, fileName);
  try {
    return await readSmallJsonFromHandle(handle, stat, maxBytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 单句柄严格有界读取小 JSON；超过 maxBytes 时必须抛错，不能静默当作空结果。 */
export async function readSmallJsonFileSafe(
  rootPath: string,
  filePath: string,
  maxBytes = MAX_ARCHIVED_HEADER_BYTES,
): Promise<unknown> {
  const { handle, stat } = await openBoundedFile(rootPath, filePath);
  try {
    return await readSmallJsonFromHandle(handle, stat, maxBytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}
