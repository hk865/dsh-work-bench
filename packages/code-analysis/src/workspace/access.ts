import { realpath } from 'node:fs/promises';
import { PathBoundary } from '../path-boundary.js';
import type { WorkspaceRef } from '../contracts/ledger.js';
import type { CoreCallContext } from '../contracts/core/call-context.js';
import { messageOf } from '../contracts/error-message.js';
import type { GitFileIdentity, WorkspaceResult } from './ports.js';
import { createWorkspaceGitReadAccess, type GitProjectFileListing } from './git-read.js';
import { WORKSPACE_DENIED_PREFIXES } from './denied-prefixes.js';
import { CONFIG_DATABASE_FILE_BYTES } from './project-source-snapshot.js';
import { readSourceIdentity } from './source-identity.js';

/**
 * Host bindings for one workspace read access. The Host resolves the real root and the
 * current authorization; the returned identity/authorization is what the registry binds
 * a capture to. Nothing here is model-supplied.
 */
export type WorkspaceAuthorization = {
  subjectKey: string;
  permissionRevision: string;
  allowsRead(path: string): boolean;
};
export type WorkspaceHostBindings = {
  /**
   * The workspace's root, or with `line` that line's folder as this Host registered it (kls-design §2.3.3): a Run
   * or a QueryRun runs in its line. A line this Host did not register is `not_found`, never guessed.
   */
  resolveRoot(workspace: WorkspaceRef, line?: { folder: string }):
    Promise<WorkspaceResult<{ root: string; workspaceRevision: number }>>;
  authorize(ctx: CoreCallContext, workspace: WorkspaceRef): Promise<WorkspaceResult<WorkspaceAuthorization>>;
};
/**
 * Trusted Git capability bound to one already-authorized access. It never accepts a root,
 * argv, environment or permission from the model; the real factory supplies the exact root
 * handle getter and the same allowed predicate used for ordinary reads.
 */
export interface WorkspaceGitReadAccess {
  readFile(input: { commit: string; path: string; maxBytes: number }):
    Promise<WorkspaceResult<{ commit: string; bytes: Uint8Array }>>;
  readTree(input: { commit: string; prefix: string | null; maxEntries: number; maxBytes: number }):
    Promise<WorkspaceResult<{ commit: string; files: readonly ({ path: string } & GitFileIdentity)[] }>>;
  /** Optional batch blob reader (`git cat-file --batch`) eliminating per-file git subprocess storms. */
  readBlobsBatch?(input: {
    commit: string;
    objectIds: readonly string[];
    maxFileBytes: number;
    maxTotalBytes: number;
  }): Promise<WorkspaceResult<Map<string, Uint8Array>>>;
  /** §10 item 1 observation inventory at the authorized root (which may be a repo subdirectory). */
  listProjectFiles(): Promise<GitProjectFileListing>;
  /** §11.4 ignored compile databases in a git work tree; outside one the caller must not use them. */
  listIgnoredCompileDatabases(): Promise<GitProjectFileListing>;
}

/** §10 item 1: either Git supplied the inventory or the fixed skip-list walk must supply it. */
export type ObservationInventoryListing =
  | { source: 'git'; paths: string[] }
  | { source: 'skip_list'; reason: string };

export interface WorkspaceReadAccess {
  readonly workspace: WorkspaceRef;
  /** Workspace registration revision from the trusted Host record. */
  readonly workspaceRevision: number;
  /** Canonical bound-root identity; a rebound root must change it. */
  readonly workspaceIdentity: string;
  readonly authorization: WorkspaceAuthorization;
  /** Host absolute workspace root as resolved for this access (spec §11.5 C/C++ header). */
  readonly hostRoot?: string;
  /** `realpath` of `hostRoot`; falls back to `hostRoot` when it cannot be resolved. */
  readonly hostRealRoot?: string;
  /** Present only when the access can derive a trusted, root-bound Git reader. */
  readonly git?: WorkspaceGitReadAccess;
  /** §10 item 1. Optional so existing hand-built accesses keep type-checking. */
  listObservationFiles?(signal: AbortSignal): Promise<ObservationInventoryListing>;
  /** §11.4; empty outside a git work tree (no separate listing applies there). */
  listIgnoredCompileDatabases?(signal: AbortSignal): Promise<readonly string[]>;
  listFiles(limit: number): Promise<{ paths: string[]; truncated: boolean }>;
  /** `byteLength`/`revision` are the Kernel's real raw-byte facts, not a re-hash of `content`.
   * `mode` is the Kernel's real file mode when the reader exposes it; a mixed comparison treats a
   * missing mode as unsupported rather than guessing 100644. */
  read(path: string, maxBytes: number): Promise<{ content: string; revision: string; byteLength: number; mode?: number }>;
  /**
   * Several reads of one access in one Kernel batch (`WorkspaceSandbox.readMany`): same order as
   * `paths`, each item what `read` returns or throws. Optional like `listObservationFiles`, so a
   * hand-built access keeps type-checking; callers then read one by one.
   */
  readMany?(paths: readonly string[], maxBytes: number): Promise<WorkspaceBatchRead[]>;
  sourceIdentity(): Promise<{ workspace: string; commit: string | null }>;
  /** Releases this adapter's own resources; the Kernel sandbox has no same-named method. */
  release(): Promise<void>;
}
export type WorkspaceBatchRead =
  | { ok: true; file: { content: string; revision: string; byteLength: number; mode?: number } }
  | { ok: false; error: unknown };
export interface WorkspaceAccessFactory {
  open(ctx: CoreCallContext, workspace: WorkspaceRef): Promise<WorkspaceResult<WorkspaceReadAccess>>;
}

const rejected = (code: 'cancelled' | 'forbidden' | 'unavailable', reason: string): WorkspaceResult<never> => ({ status: 'rejected', code, reason });
/** A batch path outside the current read scope; `readFailure` maps the Kernel code to `forbidden`. */
const outsideScope = (): Error => Object.assign(new Error('path outside readable scope'), { code: 'permission_denied' });

/**
 * Every `open` re-runs resolveRoot + authorize and creates a fresh sandbox; the kernel
 * still enforces denied prefixes and symlink/path boundaries, and `allowsRead` adds the
 * current authorization domain on top. The returned access is bound to `ctx.signal`.
 */
export function createWorkspaceAccessFactory(bindings: WorkspaceHostBindings): WorkspaceAccessFactory {
  return {
    async open(ctx: CoreCallContext, workspace: WorkspaceRef): Promise<WorkspaceResult<WorkspaceReadAccess>> {
      if (ctx.signal.aborted) return rejected('cancelled', 'request cancelled');
      const resolved = await bindings.resolveRoot(workspace);
      if (resolved.status !== 'ready') return resolved;
      if (ctx.signal.aborted) return rejected('cancelled', 'request cancelled');
      const authorized = await bindings.authorize(ctx, workspace);
      if (authorized.status !== 'ready') return authorized;
      if (ctx.signal.aborted) return rejected('cancelled', 'request cancelled');
      const root = resolved.value.root;
      let hostRealRoot: string;
      try { hostRealRoot = await realpath(root); }
      catch { hostRealRoot = root; }
      let sandbox: PathBoundary;
      // §11.4: an ordinary file is bounded by the capture limit, but a compile database gets a
      // separate 32 MiB read (and still counts against the one 128 MiB observation total). The
      // sandbox caps every read at its own construction limit, so it must allow that request.
      try { sandbox = await PathBoundary.create(root, { deniedPrefixes: [...WORKSPACE_DENIED_PREFIXES], maxFileBytes: CONFIG_DATABASE_FILE_BYTES }); }
      catch (error) { return rejected('unavailable', 'workspace root unavailable: ' + messageOf(error)); }
      const allowed = (path: string) => authorized.value.allowsRead(path) && sandbox.isAllowedPath(path);
      let released = false;
      const live = () => { if (released) throw Error('workspace read access released'); ctx.signal.throwIfAborted(); };
      // Built lazily: the bound object only stores the root-handle getter, so ordinary
      // reads/captures never probe Git and no handle is acquired before a real Git call.
      const git = createWorkspaceGitReadAccess({ acquireRootHandle: () => sandbox.acquireRootHandleForProcess(),
        allowsRead: allowed, signal: ctx.signal, live });
      return { status: 'ready', value: {
        workspace, workspaceRevision: resolved.value.workspaceRevision, workspaceIdentity: sandbox.identity,
        hostRoot: root, hostRealRoot, git,
        authorization: { subjectKey: authorized.value.subjectKey, permissionRevision: authorized.value.permissionRevision, allowsRead: allowed },
        async listFiles(limit) {
          live();
          const listed = await sandbox.listFiles(limit, { signal: ctx.signal });
          // Intersect the trusted read scope with the sandbox's own path/link policy: a revoked
          // path must not be visible through inventory either.
          return { paths: listed.paths.filter(path => allowed(path)), truncated: listed.truncated };
        },
        async listObservationFiles(signal) {
          live();
          signal.throwIfAborted();
          const listed = await git.listProjectFiles();
          // §10 item 1: the two skip-list literals are chosen here, once, for the whole layer.
          if (listed.kind === 'listed') return { source: 'git', paths: listed.paths };
          return { source: 'skip_list', reason: listed.kind === 'not_repository' ? '不是 git 仓库' : 'git 不能用：' + listed.reason };
        },
        async listIgnoredCompileDatabases(signal) {
          live();
          signal.throwIfAborted();
          const listed = await git.listIgnoredCompileDatabases();
          // Outside a git work tree there is no second listing: the build directory is already
          // part of the ordinary skip-list inventory.
          return listed.kind === 'listed' ? listed.paths : [];
        },
        async read(path, maxBytes) {
          live();
          if (!allowed(path)) throw Error('path outside readable scope');
          const file = await sandbox.read(path, maxBytes);
          ctx.signal.throwIfAborted();
          return { content: file.content, revision: file.revision, byteLength: file.byteLength, mode: file.mode };
        },
        async readMany(paths, maxBytes) {
          live();
          const results: WorkspaceBatchRead[] = paths.map(() => ({ ok: false, error: outsideScope() }));
          const readable = paths.flatMap((path, index) => allowed(path) ? [index] : []);
          const read = await sandbox.readMany(readable.map(index => paths[index]!), maxBytes, { signal: ctx.signal });
          ctx.signal.throwIfAborted();
          read.forEach((item, at) => {
            results[readable[at]!] = item.ok ? { ok: true, file: { content: item.file.content, revision: item.file.revision,
              byteLength: item.file.byteLength, mode: item.file.mode } } : { ok: false, error: item.error };
          });
          return results;
        },
        async sourceIdentity() { live(); return readSourceIdentity(root, sandbox.identity); },
        async release() { released = true; },
      } };
    },
  };
}
