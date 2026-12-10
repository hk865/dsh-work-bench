import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type KnowledgeStorageMode = 'auto' | 'repo' | 'shadow' | 'off';
export type EffectiveKnowledgeStorageMode = 'repo' | 'shadow' | 'off';

export interface KnowledgeStorageOptions {
  mode?: KnowledgeStorageMode;
  shadowBaseDir?: string;
}

export interface ResolvedKnowledgeStorage {
  configuredMode: KnowledgeStorageMode;
  effectiveMode: EffectiveKnowledgeStorageMode;
  workspaceRoot: string;
  repoHash: string;
  shadowBaseRoot: string;
  knowledgeBaseRoot: string | null;
  knowledgeDir: string | null;
  repoHasKnowledge: boolean;
  shadowHasKnowledge: boolean;
}

export interface MigrateKnowledgeOptions {
  shadowBaseDir?: string;
  removeSource?: boolean;
  overwrite?: boolean;
}

export interface MigrateKnowledgeResult {
  direction: 'shadow_to_repo' | 'repo_to_shadow';
  sourceDir: string;
  targetDir: string;
  copiedFiles: string[];
  skippedFiles: string[];
  removedSource: boolean;
}

export function parseKnowledgeStorageMode(raw: unknown): KnowledgeStorageMode | undefined {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  switch (value) {
    case 'auto': case 'repo': case 'shadow': case 'off': return value;
    default: return undefined;
  }
}

export function resolveShadowBaseDir(override?: string): string {
  return resolve(override?.trim() || process.env.DSH_WORKBENCH_SHADOW_DIR?.trim() ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'workbench-shadows'));
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function statEntry(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

function sameLocation(left: string, right: string): boolean {
  return relative(left, right) === '';
}

export function hasWorkbenchKnowledgeAtRoot(baseRoot: string): boolean {
  const dir = join(resolve(baseRoot), '.workbench');
  try {
    if (!statEntry(dir)?.isDirectory() || !sameLocation(realpathSync.native(dir), dir)) return false;
    return ['architecture.json', 'architecture.md'].some(name => statEntry(join(dir, name))?.isFile()) ||
      ['notes', 'modules'].some(name => statEntry(join(dir, name))?.isDirectory());
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR') || hasCode(error, 'ELOOP')) return false;
    throw error;
  }
}

export function resolveKnowledgeStorage(workspaceRoot: string, opts?: KnowledgeStorageOptions): ResolvedKnowledgeStorage {
  let realRoot = resolve(workspaceRoot);
  try {
    realRoot = realpathSync.native(realRoot);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  const repoHash = createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
  const shadowBaseRoot = join(resolveShadowBaseDir(opts?.shadowBaseDir), repoHash);
  const repoHasKnowledge = hasWorkbenchKnowledgeAtRoot(realRoot);
  const shadowHasKnowledge = hasWorkbenchKnowledgeAtRoot(shadowBaseRoot);
  const configuredMode = opts?.mode ?? parseKnowledgeStorageMode(process.env.DSH_WORKBENCH_KNOWLEDGE_MODE) ?? 'repo';
  const effectiveMode = configuredMode === 'auto' ? (repoHasKnowledge ? 'repo' : 'shadow') : configuredMode;
  const knowledgeBaseRoot = effectiveMode === 'repo' ? realRoot : effectiveMode === 'shadow' ? shadowBaseRoot : null;
  return {
    configuredMode, effectiveMode, workspaceRoot: realRoot, repoHash, shadowBaseRoot,
    knowledgeBaseRoot, knowledgeDir: knowledgeBaseRoot && join(knowledgeBaseRoot, '.workbench'),
    repoHasKnowledge, shadowHasKnowledge,
  };
}

interface Directory {
  path: string;
  access: string;
  fd?: number;
}

function verifyLocation(access: string, expected: string): void {
  if (!sameLocation(realpathSync.native(access), expected)) {
    throw new Error(`Refusing redirected knowledge path: ${expected}`);
  }
}

function checkedEntry(access: string, path: string): Stats | undefined {
  const stat = statEntry(access);
  if (stat?.isSymbolicLink()) throw new Error(`Refusing symlink: ${path}`);
  if (stat) verifyLocation(access, path);
  return stat;
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

// Walk one component at a time, including when creating a previously missing root.
// On Linux, all child operations are relative to an open parent directory handle.
function visitDirectory<T>(path: string, access: string, create: boolean, visit: (dir: Directory) => T): T | undefined {
  let stat = checkedEntry(access, path);
  if (!stat && create) {
    try {
      mkdirSync(access, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    stat = checkedEntry(access, path);
  }
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw new Error(`Expected a directory: ${path}`);
  if (process.platform !== 'linux') return visit({ path, access });
  const fd = openSync(access, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = `/proc/self/fd/${fd}`;
    if (!sameFile(stat, fstatSync(fd))) throw new Error(`Directory changed: ${path}`);
    verifyLocation(pinned, path);
    return visit({ path, access: pinned, fd });
  } finally {
    closeSync(fd);
  }
}

function atDirectory<T>(path: string, create: boolean, visit: (dir: Directory) => T): T | undefined {
  const parent = dirname(path);
  if (parent === path) return visitDirectory(path, path, false, visit);
  return atDirectory(parent, create, dir => visitDirectory(path, join(dir.access, basename(path)), create, visit));
}

function makePrivate(dir: Directory): void {
  verifyLocation(dir.access, dir.path);
  if (dir.fd !== undefined) fchmodSync(dir.fd, 0o700);
  else chmodSync(dir.access, 0o700);
}

export function ensureKnowledgeBaseRootReady(storage: ResolvedKnowledgeStorage): string | null {
  if (!storage.knowledgeBaseRoot || !storage.knowledgeDir) return null;
  if (storage.effectiveMode === 'shadow') {
    const root = resolve(storage.shadowBaseRoot);
    const knowledge = join(root, '.workbench');
    if (!sameLocation(root, storage.knowledgeBaseRoot) || !sameLocation(knowledge, storage.knowledgeDir)) {
      throw new Error('Inconsistent shadow knowledge paths');
    }
    atDirectory(root, true, dir => {
      makePrivate(dir);
      visitDirectory(knowledge, join(dir.access, '.workbench'), true, makePrivate);
    });
  }
  return storage.knowledgeBaseRoot;
}

// Depth is counted in path components below each named directory. A note has
// exactly two components (bucket/file). Skills allow both file and skill/file.
function listArtifacts(root: string): string[] {
  const files: string[] = [];
  function walk(dir: Directory, prefix: string, minDepth: number, maxDepth: number): void {
    verifyLocation(dir.access, dir.path);
    for (const name of readdirSync(dir.access).sort()) {
      if (name.startsWith('.tmp-')) continue;
      const path = join(dir.path, name);
      const access = join(dir.access, name);
      const stat = checkedEntry(access, path);
      const rel = `${prefix}/${name}`;
      if (stat?.isFile() && minDepth <= 1) files.push(rel);
      if (stat?.isDirectory() && maxDepth > 1) {
        visitDirectory(path, access, false, child => walk(child, rel, minDepth - 1, maxDepth - 1));
      }
    }
  }
  atDirectory(root, false, dir => {
    for (const name of ['architecture.json', 'architecture.md']) {
      if (checkedEntry(join(dir.access, name), join(root, name))?.isFile()) files.push(name);
    }
    for (const [name, min, max] of [['modules', 1, 1], ['notes', 2, 2], ['skills', 1, 2]] as const) {
      const path = join(root, name);
      const access = join(dir.access, name);
      if (checkedEntry(access, path)?.isDirectory()) {
        visitDirectory(path, access, false, child => walk(child, name, min, max));
      }
    }
  });
  return files.sort();
}

function readArtifact(dir: Directory, name: string): { bytes: Buffer; stat: Stats } {
  const path = join(dir.path, name);
  const access = join(dir.access, name);
  const entry = checkedEntry(access, path);
  if (!entry?.isFile()) throw new Error(`Expected a regular knowledge file: ${path}`);
  const fd = openSync(access, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || !sameFile(entry, before)) throw new Error(`Knowledge file changed: ${path}`);
    const bytes = readFileSync(fd);
    const stat = fstatSync(fd);
    if (before.size !== bytes.length || before.ctimeMs !== stat.ctimeMs || before.mtimeMs !== stat.mtimeMs) {
      throw new Error(`Knowledge file changed during read: ${path}`);
    }
    return { bytes, stat };
  } finally {
    closeSync(fd);
  }
}

function targetExists(dir: Directory, name: string): boolean {
  const path = join(dir.path, name);
  const stat = checkedEntry(join(dir.access, name), path);
  if (stat && !stat.isFile()) throw new Error(`Expected a regular migration target: ${path}`);
  return stat !== undefined;
}

function unlinkOwned(dir: Directory, name: string, owner: Stats): void {
  const access = join(dir.access, name);
  const stat = checkedEntry(access, join(dir.path, name));
  if (stat) {
    if (!sameFile(stat, owner)) throw new Error(`File replaced before cleanup: ${join(dir.path, name)}`);
    unlinkSync(access);
  }
}

function writeArtifact(dir: Directory, name: string, bytes: Buffer, overwrite: boolean): boolean {
  if (targetExists(dir, name) && !overwrite) return false;
  verifyLocation(dir.access, dir.path);
  const tempName = `.tmp-${randomUUID()}`;
  const temp = join(dir.access, tempName);
  const target = join(dir.access, name);
  const fd = openSync(temp, 'wx', 0o600);
  const owner = fstatSync(fd);
  let cleanup = tempName;
  try {
    writeFileSync(fd, bytes);
    verifyLocation(dir.access, dir.path);
    if (targetExists(dir, name) && !overwrite) return false;
    const current = checkedEntry(temp, join(dir.path, tempName));
    if (!current || !sameFile(owner, current)) throw new Error(`Migration temporary file changed: ${tempName}`);
    if (overwrite) {
      renameSync(temp, target);
      cleanup = '';
    } else {
      // Node has no rename-without-replace flag. Seal the temporary file by
      // rename, then publish that complete inode with an exclusive hard link.
      const readyName = `${tempName}.ready`;
      const ready = join(dir.access, readyName);
      if (checkedEntry(ready, join(dir.path, readyName))) throw new Error(`Temporary name collision: ${readyName}`);
      renameSync(temp, ready);
      cleanup = readyName;
      try {
        linkSync(ready, target);
      } catch (error) {
        if (hasCode(error, 'EEXIST') && targetExists(dir, name)) return false;
        throw error;
      }
    }
    return true;
  } finally {
    try {
      if (cleanup) unlinkOwned(dir, cleanup, owner);
    } finally {
      closeSync(fd);
    }
  }
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function migrateKnowledgeStorage(
  workspaceRoot: string,
  direction: 'shadow_to_repo' | 'repo_to_shadow',
  opts?: MigrateKnowledgeOptions,
): Promise<MigrateKnowledgeResult> {
  const toShadow = direction === 'repo_to_shadow';
  if (!toShadow && direction !== 'shadow_to_repo') throw new Error(`Invalid migration direction: ${direction}`);
  const storage = resolveKnowledgeStorage(workspaceRoot, { ...opts, mode: toShadow ? 'shadow' : 'repo' });
  if (!sameLocation(resolve(workspaceRoot), storage.workspaceRoot)) throw new Error(`Refusing symlinked workspace: ${workspaceRoot}`);
  const repoDir = join(storage.workspaceRoot, '.workbench');
  const shadowDir = join(storage.shadowBaseRoot, '.workbench');
  if (contains(repoDir, shadowDir) || contains(shadowDir, repoDir)) throw new Error('Knowledge directories overlap');
  const sourceDir = toShadow ? repoDir : shadowDir;
  const targetDir = toShadow ? shadowDir : repoDir;
  const result: MigrateKnowledgeResult = { direction, sourceDir, targetDir, copiedFiles: [], skippedFiles: [], removedSource: false };
  const paths = listArtifacts(sourceDir);
  listArtifacts(targetDir); // Refuse symlinks in either authoritative tree before writing.
  const removals: { rel: string; stat: Stats; hash: string }[] = [];
  let ready = false;
  for (const rel of paths) {
    const source = join(sourceDir, rel);
    const target = join(targetDir, rel);
    const name = basename(source);
    const snapshot = atDirectory(dirname(source), false, dir => readArtifact(dir, name));
    if (!snapshot) throw new Error(`Missing migration source: ${source}`);
    if (snapshot.bytes.includes(0) || !isUtf8(snapshot.bytes)) {
      result.skippedFiles.push(rel);
      continue;
    }
    if (!ready) {
      ensureKnowledgeBaseRootReady(storage);
      ready = true;
    }
    const copied = atDirectory(dirname(target), true, dir => writeArtifact(dir, name, snapshot.bytes, opts?.overwrite === true));
    if (copied) {
      result.copiedFiles.push(rel);
      if (opts?.removeSource === true) removals.push({ rel, stat: snapshot.stat, hash: digest(snapshot.bytes) });
    } else {
      result.skippedFiles.push(rel);
    }
  }
  for (const { rel, stat, hash } of removals) {
    const source = join(sourceDir, rel);
    const target = join(targetDir, rel);
    const name = basename(source);
    const intact = atDirectory(dirname(target), false, dir => digest(readArtifact(dir, name).bytes) === hash);
    if (!intact) throw new Error(`Migration target changed before source removal: ${target}`);
    const removed = atDirectory(dirname(source), false, dir => {
      const current = readArtifact(dir, name);
      if (!sameFile(stat, current.stat) || digest(current.bytes) !== hash) throw new Error(`Migration source changed: ${source}`);
      unlinkOwned(dir, name, stat);
      return true;
    });
    if (!removed) throw new Error(`Missing migration source: ${source}`);
    result.removedSource = true;
  }
  return result;
}
