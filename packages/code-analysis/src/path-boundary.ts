import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, sep } from 'node:path';

export type PathBoundaryOptions = {
  deniedPrefixes?: readonly string[];
  maxFileBytes?: number;
};

export type BoundaryReadFile = {
  content: string;
  revision: string;
  byteLength: number;
  mode: number;
};

export type BoundaryBatchResult =
  | { ok: true; file: BoundaryReadFile }
  | { ok: false; error: unknown };

function normalizePrefix(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
}

function hasDeniedPrefix(relPath: string, deniedPrefixes: readonly string[]): boolean {
  const normalized = relPath.toLowerCase();
  for (const prefix of deniedPrefixes) {
    if (!prefix) continue;
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function validateRelativePath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) throw codedError('invalid_path', 'empty path');
  if (relPath.includes('\0') || relPath.includes('\\')) throw codedError('invalid_path', 'invalid path characters');
  if (isAbsolute(relPath) || relPath.startsWith('/')) throw codedError('invalid_path', 'absolute path not allowed');
  const normalized = posix.normalize(relPath);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw codedError('invalid_path', `path escapes root: ${relPath}`);
  }
  const parts = normalized.split('/');
  if (parts.some(p => p.length === 0 || p === '.' || p === '..')) {
    throw codedError('invalid_path', `invalid path segment: ${relPath}`);
  }
  return normalized;
}

/**
 * Lightweight read-only workspace boundary replacing `vendor/coding-agent`'s `WorkspaceSandbox`.
 * Enforces realpath containment, symlink/O_NOFOLLOW checks, denied prefixes, and byte bounds.
 */
export class PathBoundary {
  readonly root: string;
  readonly realRoot: string;
  readonly identity: string;
  readonly deniedPrefixes: readonly string[];
  readonly maxFileBytes: number;

  private constructor(
    root: string,
    realRoot: string,
    deniedPrefixes: readonly string[],
    maxFileBytes: number,
  ) {
    this.root = root;
    this.realRoot = realRoot;
    this.identity = createHash('sha256').update(realRoot, 'utf8').digest('hex');
    this.deniedPrefixes = deniedPrefixes;
    this.maxFileBytes = maxFileBytes;
  }

  static async create(rootPath: string, options: PathBoundaryOptions = {}): Promise<PathBoundary> {
    const resolved = resolve(rootPath);
    const realRoot = await realpath(resolved);
    const st = await stat(realRoot);
    if (!st.isDirectory()) {
      throw new Error(`workspace root is not a directory: ${rootPath}`);
    }
    const denied = (options.deniedPrefixes ?? []).map(normalizePrefix).filter(Boolean);
    const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
    return new PathBoundary(resolved, realRoot, denied, maxFileBytes);
  }

  isAllowedPath(relPath: string): boolean {
    try {
      const normalized = validateRelativePath(relPath);
      return !hasDeniedPrefix(normalized, this.deniedPrefixes);
    } catch {
      return false;
    }
  }

  async acquireRootHandleForProcess(): Promise<FileHandle> {
    const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
    return open(this.realRoot, flags);
  }

  private async resolveSafeFile(relPath: string): Promise<string> {
    const normalized = validateRelativePath(relPath);
    if (hasDeniedPrefix(normalized, this.deniedPrefixes)) {
      throw codedError('permission_denied', `path denied: ${relPath}`);
    }
    const parts = normalized.split('/');
    let current = this.realRoot;
    try {
      for (const part of parts) {
        current = join(current, part);
        const st = await lstat(current);
        if (st.isSymbolicLink()) {
          throw codedError('permission_denied', `symlink blocked: ${relPath}`);
        }
      }
      const realTarget = await realpath(current);
      if (realTarget !== this.realRoot && !realTarget.startsWith(this.realRoot + sep)) {
        throw codedError('permission_denied', `path escaped realRoot: ${relPath}`);
      }
      return realTarget;
    } catch (error) {
      const errno = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (errno === 'ENOENT') throw codedError('not_found', `file not found: ${relPath}`);
      if (errno === 'ENOTDIR') throw codedError('parent_missing', `parent is not a directory: ${relPath}`);
      if (errno === 'ELOOP') throw codedError('permission_denied', `symlink loop blocked: ${relPath}`);
      throw error;
    }
  }

  async listFiles(limit: number, options?: { signal?: AbortSignal }): Promise<{ paths: string[]; truncated: boolean }> {
    const paths: string[] = [];
    let truncated = false;

    const walk = async (dir: string, prefix: string): Promise<void> => {
      options?.signal?.throwIfAborted();
      const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const entry of entries) {
        options?.signal?.throwIfAborted();
        if (entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (hasDeniedPrefix(rel, this.deniedPrefixes)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
          if (truncated) return;
        } else if (entry.isFile()) {
          if (paths.length >= limit) {
            truncated = true;
            return;
          }
          paths.push(rel);
        }
      }
    };

    await walk(this.realRoot, '');
    return { paths, truncated };
  }

  private async readRawWithStat(relPath: string, maxBytes: number): Promise<{ buf: Buffer; mode: number }> {
    const effectiveLimit = Math.min(maxBytes, this.maxFileBytes);
    const target = await this.resolveSafeFile(relPath);
    let handle: FileHandle;
    try {
      handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (error) {
      const errno = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (errno === 'ENOENT') throw codedError('not_found', `file not found: ${relPath}`);
      if (errno === 'ELOOP') throw codedError('permission_denied', `symlink blocked: ${relPath}`);
      throw error;
    }
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        throw codedError('not_file', `not a regular file: ${relPath}`);
      }
      if (st.size > effectiveLimit) {
        throw codedError('too_large', `file exceeds ${effectiveLimit} bytes: ${relPath}`);
      }
      const buf = await handle.readFile();
      if (buf.byteLength > effectiveLimit) {
        throw codedError('too_large', `file exceeds ${effectiveLimit} bytes: ${relPath}`);
      }
      return { buf, mode: st.mode & 0o777 };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /**
   * Read raw bytes for a validated workspace-relative path using O_NOFOLLOW without UTF-8/NUL rejection.
   */
  async readRaw(relPath: string, maxBytes: number): Promise<Buffer> {
    const { buf } = await this.readRawWithStat(relPath, maxBytes);
    return buf;
  }

  async read(relPath: string, maxBytes: number): Promise<BoundaryReadFile> {
    const { buf, mode } = await this.readRawWithStat(relPath, maxBytes);
    if (buf.includes(0)) {
      throw codedError('binary_file', `binary file rejected: ${relPath}`);
    }
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw codedError('invalid_encoding', `invalid UTF-8 encoding: ${relPath}`);
    }
    return {
      content,
      revision: createHash('sha256').update(buf).digest('hex'),
      byteLength: buf.byteLength,
      mode,
    };
  }

  async readMany(
    relPaths: readonly string[],
    maxBytes: number,
    options?: { signal?: AbortSignal },
  ): Promise<BoundaryBatchResult[]> {
    const out: BoundaryBatchResult[] = [];
    for (const relPath of relPaths) {
      options?.signal?.throwIfAborted();
      try {
        const file = await this.read(relPath, maxBytes);
        out.push({ ok: true, file });
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        out.push({ ok: false, error });
      }
    }
    return out;
  }
}
