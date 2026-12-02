import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  gitBlobId,
  type ProjectFileGraphV1,
  type SymbolQueryResult,
} from '@dsh-workbench/code-analysis';
import {
  ARCHITECTURE_FILE_PATH,
  KNOWLEDGE_DIRECTORY,
  MODULES_DIRECTORY,
  NOTES_DIRECTORY,
  buildAdoptedArchitecture,
  decodeArchitectureFile,
  decodeModuleFile,
  decodeNoteFile,
  encodeArchitectureFile,
  encodeModuleFile,
  encodeNoteFile,
  formatAnchorString,
  isSafeCatalogPath,
  moduleIdFromFilePath,
  noteRefFromFilePath,
  parseAnchorString,
  withinLocalKnowledgeDirectory,
  type AdoptedArchitectureV1,
  type ArchitectureFileV1,
  type KnowledgeConflictV1,
  type ModuleFileV1,
  type NoteAnchorV1,
  type NoteFileV1,
  type NoteKindV1,
} from './codec.js';
import {
  compareFormalObservedGraphs,
  pathOwnershipOf,
  summarizeFormalDiff,
  type FormalDiffSummary,
  type FormalObservedFindingV1,
} from './formal-diff.js';
import type { WorkbenchSqlStore } from './schema.js';

const execFileAsync = promisify(execFile);

export type VerifyState = 'needs_verification' | null;
export type VerifyReason = 'external_edit' | 'merged' | 'joined_existing_checkout' | null;
export type ReconcileTrigger = 'startup' | 'run_end' | 'joined' | 'line_merged' | 'manual';

export interface KnowledgeFileRow {
  repoKey: string;
  lineRef: string;
  path: string;
  kind: 'architecture' | 'module' | 'note';
  blobSha: string;
  verifyState: VerifyState;
  verifyReason: VerifyReason;
  meta: Record<string, unknown>;
  updatedAt: string;
}

export interface LoadedArchitectureCatalog {
  status: 'ready' | 'missing' | 'invalid';
  architecture: ArchitectureFileV1 | null;
  modules: ModuleFileV1[];
  adopted: AdoptedArchitectureV1 | null;
  conflicts: KnowledgeConflictV1[];
  issues: { path: string; reason: string }[];
}

export interface ReconcileReport {
  repoKey: string;
  lineRef: string;
  trigger: ReconcileTrigger;
  scanned: number;
  changed: number;
  removed: number;
  staleCount: number;
  stalePaths: string[];
  issues: { path: string; reason: string }[];
}

export interface RecordNoteInput {
  noteId?: string;
  bucket?: string;
  anchor: string | NoteAnchorV1;
  extraAnchors?: (string | NoteAnchorV1)[];
  kind?: NoteKindV1;
  topic: string;
  conclusion: string;
  body: string;
  basisPaths?: string[];
}

export interface RecordNoteResult {
  status: 'recorded' | 'rejected';
  path?: string;
  noteId?: string;
  blobSha?: string;
  reason?: string;
}

export interface CompareArchitectureResult {
  status: 'ready' | 'missing' | 'invalid' | 'rejected';
  snapshotId?: string;
  commitOid?: string;
  catalogConflicts: KnowledgeConflictV1[];
  findings: FormalObservedFindingV1[];
  summary: FormalDiffSummary;
  languages: ProjectFileGraphV1['languages'];
  issues: { path: string; reason: string }[];
  reason?: string;
}

export interface GraphFindHit {
  kind: 'note' | 'module' | 'file';
  id: string;
  title: string;
  subtitle: string;
  snippet: string;
  path?: string;
  verifyState?: VerifyState;
}

export interface GraphFindResult {
  query: string;
  kind: 'module' | 'file' | 'note' | 'all';
  total: number;
  hits: GraphFindHit[];
}

export interface GraphLookResult {
  status: 'ready' | 'not_found' | 'invalid';
  target: string;
  resolvedKind: 'architecture' | 'module' | 'note' | 'file';
  data: Record<string, unknown>;
  summary: string;
  truncated: boolean;
}

export interface BootstrapArchitectureOptions {
  maxModules?: number;
  lineRef?: string;
}

export interface BootstrapArchitectureResult {
  modules: number;
  dependencies: number;
  filesWritten: string[];
}

export interface WorkbenchGraphServiceOptions {
  store: WorkbenchSqlStore;
  resolveCodeAnalysis?: () => CodeAnalysisService;
  defaultLineRef?: string;
}

type ScannedKnowledgeFile = {
  relPath: string;
  kind: 'architecture' | 'module' | 'note';
  bytes: Uint8Array;
  blobSha: string;
};

const MAX_OUTPUT_BYTES = 16 * 1024;

function truncateMarkdown(text: string, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const notice = '\n\n...(truncated to byte limit)';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return { text: out + notice, truncated: true };
}

function repoKeyFor(realRoot: string): string {
  return createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 16);
}

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii.length > 0 ? ascii : 'note';
}

function validateSafeRelativeSegment(segment: string): boolean {
  return (
    typeof segment === 'string'
    && segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
    && !segment.startsWith('.')
  );
}

function escapeSqlLike(input: string): string {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function ftsTrigramPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function sanitizeModuleId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_.]+|[-_]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'module';
}

function moduleGroupingForPath(relPath: string): { id: string; pathPrefix: string } {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return { id: 'root', pathPrefix: relPath };
  }
  if (parts[0] === 'packages' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(parts[1]),
      pathPrefix: `packages/${parts[1]}`,
    };
  }
  if (parts[0] === 'src' && parts.length >= 3 && parts[1]) {
    return {
      id: sanitizeModuleId(`src-${parts[1]}`),
      pathPrefix: `src/${parts[1]}`,
    };
  }
  return {
    id: sanitizeModuleId(parts[0]!),
    pathPrefix: parts[0]!,
  };
}

async function readGitHeadOid(root: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', '-q', 'HEAD'],
      { timeout: 5000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return /^[a-f0-9]{40,64}$/.test(trimmed) ? trimmed : 'working-tree';
  } catch {
    return 'working-tree';
  }
}

async function resolveContainment(root: string, relPath: string): Promise<{ realRoot: string; target: string }> {
  const realRoot = await realpath(resolve(root));
  const normalized = posix.normalize(relPath);
  if (!isSafeCatalogPath(normalized) && normalized !== ARCHITECTURE_FILE_PATH) {
    throw new Error(`unsafe relative path: ${relPath}`);
  }
  const parts = normalized.split('/');
  let ancestor = realRoot;
  for (const part of parts) {
    ancestor = join(ancestor, part);
    try {
      const st = await lstat(ancestor);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink blocked inside workspace: ${relPath}`);
      }
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
  const target = join(realRoot, ...parts);
  if (!target.startsWith(realRoot + sep) && target !== realRoot) {
    throw new Error(`path escaped workspace root: ${relPath}`);
  }
  return { realRoot, target };
}

async function writeFileAtomicUnderRoot(root: string, relPath: string, bytes: Uint8Array): Promise<{ realRoot: string }> {
  const { realRoot, target } = await resolveContainment(root, relPath);
  const parentDir = resolve(target, '..');
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    throw new Error(`parent directory escaped workspace root: ${relPath}`);
  }
  const tmpTarget = join(realParent, `.tmp-${randomUUID()}`);
  await writeFile(tmpTarget, bytes);
  try {
    await rename(tmpTarget, target);
  } catch (error) {
    await unlink(tmpTarget).catch(() => undefined);
    throw error;
  }
  return { realRoot };
}

/**
 * M2 `.workbench/` knowledge repository, SQLite FTS5 trigram index, gitBlobId staleness tracker,
 * and formal-vs-observed architecture comparison service.
 */
export class WorkbenchGraphService {
  private readonly store: WorkbenchSqlStore;
  private readonly resolveCodeAnalysis?: () => CodeAnalysisService;
  private ownedCodeAnalysis: CodeAnalysisService | null = null;
  private readonly defaultLineRef: string;

  constructor(options: WorkbenchGraphServiceOptions) {
    this.store = options.store;
    this.resolveCodeAnalysis = options.resolveCodeAnalysis;
    this.defaultLineRef = options.defaultLineRef ?? 'main';
  }

  getSqlStore(): WorkbenchSqlStore {
    return this.store;
  }

  private getCodeAnalysis(): CodeAnalysisService {
    const provided = this.resolveCodeAnalysis?.();
    if (provided) return provided;
    if (!this.ownedCodeAnalysis) {
      this.ownedCodeAnalysis = new CodeAnalysisService();
    }
    return this.ownedCodeAnalysis;
  }

  private async scanKnowledgeFiles(realRoot: string, signal?: AbortSignal): Promise<ScannedKnowledgeFile[]> {
    const knowledgeDir = join(realRoot, KNOWLEDGE_DIRECTORY);
    let rootStat;
    try {
      rootStat = await lstat(knowledgeDir);
    } catch {
      return [];
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

    const results: ScannedKnowledgeFile[] = [];

    const readSafe = async (relPath: string, kind: 'architecture' | 'module' | 'note'): Promise<void> => {
      signal?.throwIfAborted();
      if (withinLocalKnowledgeDirectory(relPath)) return;
      const fullPath = join(realRoot, relPath);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) return;
      const realFile = await realpath(fullPath).catch(() => null);
      if (!realFile || (!realFile.startsWith(realRoot + sep) && realFile !== realRoot)) return;
      const bytes = await readFile(realFile);
      const blobSha = gitBlobId(bytes, 'sha1');
      results.push({ relPath, kind, bytes, blobSha });
    };

    await readSafe(ARCHITECTURE_FILE_PATH, 'architecture');

    const modulesDir = join(realRoot, MODULES_DIRECTORY);
    const modStat = await lstat(modulesDir).catch(() => null);
    if (modStat && !modStat.isSymbolicLink() && modStat.isDirectory()) {
      const entries = (await readdir(modulesDir)).sort();
      for (const name of entries) {
        if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
        await readSafe(`${MODULES_DIRECTORY}/${name}`, 'module');
      }
    }

    const notesDir = join(realRoot, NOTES_DIRECTORY);
    const notesStat = await lstat(notesDir).catch(() => null);
    if (notesStat && !notesStat.isSymbolicLink() && notesStat.isDirectory()) {
      const buckets = (await readdir(notesDir)).sort();
      for (const bucket of buckets) {
        if (!validateSafeRelativeSegment(bucket) || bucket === 'local') continue;
        const bucketPath = join(notesDir, bucket);
        const bStat = await lstat(bucketPath).catch(() => null);
        if (!bStat || bStat.isSymbolicLink() || !bStat.isDirectory()) continue;
        const files = (await readdir(bucketPath)).sort();
        for (const file of files) {
          if (!file.endsWith('.md') || file.startsWith('.tmp-')) continue;
          await readSafe(`${NOTES_DIRECTORY}/${bucket}/${file}`, 'note');
        }
      }
    }

    return results;
  }

  /**
   * Reconcile `.workbench/` disk files against `workbench_knowledge_files` (`gitBlobId` staleness)
   * and refresh `workbench_notes_fts` cleanly inside `store.atomic()`.
   */
  async reconcile(
    workspaceRoot: string,
    opts: { lineRef?: string; trigger?: ReconcileTrigger } = {},
    signal?: AbortSignal,
  ): Promise<ReconcileReport> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const trigger: ReconcileTrigger = opts.trigger ?? 'manual';
    const scanned = await this.scanKnowledgeFiles(realRoot, signal);
    const now = new Date().toISOString();

    const issues: { path: string; reason: string }[] = [];
    const scannedMap = new Map(scanned.map(item => [item.relPath, item]));

    let changed = 0;
    let removed = 0;
    const stalePaths: string[] = [];

    this.store.atomic(() => {
      const existingRows = this.store.db
        .prepare(
          'SELECT path, kind, blob_sha, verify_state, verify_reason FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ?',
        )
        .all(repoKey, lineRef) as Array<{
          path: string;
          kind: string;
          blob_sha: string;
          verify_state: string | null;
          verify_reason: string | null;
        }>;
      const existingByPath = new Map(existingRows.map(r => [r.path, r]));

      for (const row of existingRows) {
        if (!scannedMap.has(row.path)) {
          this.store.db
            .prepare('DELETE FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND path = ?')
            .run(repoKey, lineRef, row.path);
          if (row.kind === 'note') {
            const noteRef = noteRefFromFilePath(row.path);
            if (noteRef) {
              this.store.db
                .prepare('DELETE FROM workbench_notes_fts WHERE repo_key = ? AND note_id = ?')
                .run(repoKey, noteRef.noteId);
            }
          }
          removed += 1;
        }
      }

      const upsertFile = this.store.db.prepare(
        `INSERT INTO workbench_knowledge_files (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
           kind = excluded.kind,
           blob_sha = excluded.blob_sha,
           verify_state = excluded.verify_state,
           verify_reason = excluded.verify_reason,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      );
      const deleteFts = this.store.db.prepare('DELETE FROM workbench_notes_fts WHERE repo_key = ? AND note_id = ?');
      const insertFts = this.store.db.prepare(
        'INSERT INTO workbench_notes_fts (repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?)',
      );

      for (const file of scanned) {
        const prev = existingByPath.get(file.relPath);
        const meta: Record<string, unknown> = {};
        let decodedNote: NoteFileV1 | null = null;

        if (file.kind === 'architecture') {
          const decoded = decodeArchitectureFile(file.bytes);
          if (typeof decoded === 'string') {
            issues.push({ path: file.relPath, reason: decoded });
            meta['decodeError'] = decoded;
          } else {
            meta['moduleCount'] = decoded.modules.length;
          }
        } else if (file.kind === 'module') {
          const decoded = decodeModuleFile(file.relPath, file.bytes);
          if (typeof decoded === 'string') {
            issues.push({ path: file.relPath, reason: decoded });
            meta['decodeError'] = decoded;
          } else {
            meta['moduleId'] = decoded.id;
            meta['name'] = decoded.name;
          }
        } else {
          const decoded = decodeNoteFile(file.relPath, file.bytes);
          if (typeof decoded === 'string') {
            issues.push({ path: file.relPath, reason: decoded });
            meta['decodeError'] = decoded;
          } else {
            decodedNote = decoded;
            meta['noteId'] = decoded.id;
            meta['noteKind'] = decoded.kind;
            meta['anchor'] = formatAnchorString(decoded.anchor);
            meta['topic'] = decoded.topic;
          }
        }

        let verifyState: VerifyState = null;
        let verifyReason: VerifyReason = null;
        const hashChanged = !prev || prev.blob_sha !== file.blobSha;

        if (!prev) {
          verifyState = 'needs_verification';
          verifyReason =
            trigger === 'joined'
              ? 'joined_existing_checkout'
              : trigger === 'line_merged'
                ? 'merged'
                : 'external_edit';
          changed += 1;
        } else if (prev.blob_sha !== file.blobSha) {
          verifyState = 'needs_verification';
          verifyReason = trigger === 'line_merged' ? 'merged' : 'external_edit';
          changed += 1;
        } else {
          verifyState = (prev.verify_state as VerifyState) ?? null;
          verifyReason = (prev.verify_reason as VerifyReason) ?? null;
        }

        if (meta['decodeError']) {
          verifyState = 'needs_verification';
          verifyReason = verifyReason ?? 'external_edit';
        }

        if (verifyState === 'needs_verification') {
          stalePaths.push(file.relPath);
        }

        upsertFile.run(
          repoKey,
          lineRef,
          file.relPath,
          file.kind,
          file.blobSha,
          verifyState,
          verifyReason,
          JSON.stringify(meta),
          now,
        );

        if (file.kind === 'note' && decodedNote && hashChanged) {
          deleteFts.run(repoKey, decodedNote.id);
          insertFts.run(
            repoKey,
            decodedNote.id,
            formatAnchorString(decodedNote.anchor),
            decodedNote.topic,
            decodedNote.conclusion,
            decodedNote.body,
          );
        } else if (file.kind === 'note' && decodedNote) {
          // Ensure FTS row exists even if pre-existing file hash stayed constant.
          const existsFts = this.store.db
            .prepare('SELECT 1 FROM workbench_notes_fts WHERE repo_key = ? AND note_id = ? LIMIT 1')
            .get(repoKey, decodedNote.id);
          if (!existsFts) {
            insertFts.run(
              repoKey,
              decodedNote.id,
              formatAnchorString(decodedNote.anchor),
              decodedNote.topic,
              decodedNote.conclusion,
              decodedNote.body,
            );
          }
        }
      }
    });

    stalePaths.sort();
    return {
      repoKey,
      lineRef,
      trigger,
      scanned: scanned.length,
      changed,
      removed,
      staleCount: stalePaths.length,
      stalePaths,
      issues,
    };
  }

  /**
   * Read and validate the formal catalog from `.workbench/architecture.json` and `.workbench/modules/*.json`.
   */
  async loadArchitecture(workspaceRoot: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const scanned = await this.scanKnowledgeFiles(realRoot, signal);
    const archScanned = scanned.find(f => f.relPath === ARCHITECTURE_FILE_PATH);
    const modScanned = scanned.filter(f => f.kind === 'module');

    if (!archScanned && modScanned.length === 0) {
      return {
        status: 'missing',
        architecture: null,
        modules: [],
        adopted: null,
        conflicts: [],
        issues: [],
      };
    }

    const issues: { path: string; reason: string }[] = [];
    let architecture: ArchitectureFileV1 = { modules: [], crossWorkspace: { dependsOn: [], contains: [] } };
    if (archScanned) {
      const decodedArch = decodeArchitectureFile(archScanned.bytes);
      if (typeof decodedArch === 'string') {
        issues.push({ path: archScanned.relPath, reason: decodedArch });
      } else {
        architecture = decodedArch;
      }
    } else {
      issues.push({ path: ARCHITECTURE_FILE_PATH, reason: 'missing .workbench/architecture.json' });
    }

    const moduleEntries: { path: string; module: ModuleFileV1 }[] = [];
    for (const file of modScanned) {
      const decodedMod = decodeModuleFile(file.relPath, file.bytes);
      if (typeof decodedMod === 'string') {
        issues.push({ path: file.relPath, reason: decodedMod });
      } else {
        const expectedId = moduleIdFromFilePath(file.relPath);
        if (expectedId && expectedId !== decodedMod.id) {
          issues.push({
            path: file.relPath,
            reason: `module id "${decodedMod.id}" does not match filename "${expectedId}.json"`,
          });
        }
        moduleEntries.push({ path: file.relPath, module: decodedMod });
      }
    }

    const built = buildAdoptedArchitecture(architecture, moduleEntries);
    const hasFatalConflict = built.conflicts.some(
      c => c.kind === 'duplicate_module_id' || c.kind === 'dangling_reference' || c.kind === 'cycle',
    );
    const status: LoadedArchitectureCatalog['status'] =
      issues.length > 0 || hasFatalConflict ? 'invalid' : 'ready';

    return {
      status,
      architecture,
      modules: built.catalog.modules,
      adopted: built.catalog,
      conflicts: built.conflicts,
      issues,
    };
  }

  /**
   * Persist `.workbench/architecture.json` atomically and record clean platform state in SQLite.
   */
  async writeArchitecture(
    workspaceRoot: string,
    arch: ArchitectureFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    const bytes = encodeArchitectureFile(arch);
    const { realRoot } = await writeFileAtomicUnderRoot(workspaceRoot, ARCHITECTURE_FILE_PATH, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    this.upsertCleanKnowledgeRow(realRoot, opts.lineRef ?? this.defaultLineRef, ARCHITECTURE_FILE_PATH, 'architecture', blobSha, {
      moduleCount: arch.modules.length,
    });
    return { path: ARCHITECTURE_FILE_PATH, blobSha };
  }

  /**
   * Persist `.workbench/modules/<id>.json` atomically and record clean platform state in SQLite.
   */
  async writeModule(
    workspaceRoot: string,
    mod: ModuleFileV1,
    opts: { lineRef?: string } = {},
  ): Promise<{ path: string; blobSha: string }> {
    if (!validateSafeRelativeSegment(mod.id)) {
      throw new Error(`unsafe module id: ${mod.id}`);
    }
    const relPath = `${MODULES_DIRECTORY}/${mod.id}.json`;
    const bytes = encodeModuleFile(mod);
    const { realRoot } = await writeFileAtomicUnderRoot(workspaceRoot, relPath, bytes);
    const blobSha = gitBlobId(bytes, 'sha1');
    this.upsertCleanKnowledgeRow(realRoot, opts.lineRef ?? this.defaultLineRef, relPath, 'module', blobSha, {
      moduleId: mod.id,
      name: mod.name,
    });
    return { path: relPath, blobSha };
  }

  private upsertCleanKnowledgeRow(
    realRoot: string,
    lineRef: string,
    relPath: string,
    kind: 'architecture' | 'module' | 'note',
    blobSha: string,
    meta: Record<string, unknown>,
  ): void {
    const repoKey = repoKeyFor(realRoot);
    const now = new Date().toISOString();
    this.store.atomic(() => {
      this.store.db
        .prepare(
          `INSERT INTO workbench_knowledge_files (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
           ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
             kind = excluded.kind,
             blob_sha = excluded.blob_sha,
             verify_state = NULL,
             verify_reason = NULL,
             meta_json = excluded.meta_json,
             updated_at = excluded.updated_at`,
        )
        .run(repoKey, lineRef, relPath, kind, blobSha, JSON.stringify(meta), now);
    });
  }

  /**
   * Write a structured `.workbench/notes/<bucket>/<noteId>.md` file atomically and index it in FTS5.
   */
  async recordNote(
    workspaceRoot: string,
    input: RecordNoteInput,
    opts: { lineRef?: string } = {},
  ): Promise<RecordNoteResult> {
    const anchor = typeof input.anchor === 'string' ? parseAnchorString(input.anchor) : input.anchor;
    if (!anchor) {
      return {
        status: 'rejected',
        reason: 'invalid anchor; expected module:<id>, interface:<mod>/<iface>, or file:<path>',
      };
    }

    const kind: NoteKindV1 = input.kind ?? 'understanding';
    const extraAnchors: NoteAnchorV1[] = [];
    for (const rawExtra of input.extraAnchors ?? []) {
      const parsed = typeof rawExtra === 'string' ? parseAnchorString(rawExtra) : rawExtra;
      if (!parsed) {
        return { status: 'rejected', reason: 'invalid extra anchor' };
      }
      extraAnchors.push(parsed);
    }

    const basisFiles = [...new Set(input.basisPaths ?? [])];
    for (const bp of basisFiles) {
      if (!isSafeCatalogPath(bp)) {
        return { status: 'rejected', reason: `invalid basis path: ${bp}` };
      }
    }

    const bucket = input.bucket
      ? slugify(input.bucket)
      : anchor.kind === 'module' || anchor.kind === 'interface'
        ? slugify(anchor.moduleId)
        : 'files';

    const noteId =
      input.noteId && validateSafeRelativeSegment(input.noteId)
        ? input.noteId
        : `${slugify(input.topic)}-${createHash('sha1').update(`${formatAnchorString(anchor)}\0${input.topic}\0${Date.now()}`).digest('hex').slice(0, 8)}`;

    const relPath = `${NOTES_DIRECTORY}/${bucket}/${noteId}.md`;
    const bytes = encodeNoteFile({
      anchor,
      extraAnchors,
      kind,
      topic: input.topic.trim(),
      conclusion: input.conclusion.trim(),
      basisFiles,
      body: input.body,
    });

    const { realRoot } = await writeFileAtomicUnderRoot(workspaceRoot, relPath, bytes);
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const blobSha = gitBlobId(bytes, 'sha1');
    const now = new Date().toISOString();
    const anchorStr = formatAnchorString(anchor);

    this.store.atomic(() => {
      this.store.db
        .prepare(
          `INSERT INTO workbench_knowledge_files (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at)
           VALUES (?, ?, ?, 'note', ?, NULL, NULL, ?, ?)
           ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
             blob_sha = excluded.blob_sha,
             verify_state = NULL,
             verify_reason = NULL,
             meta_json = excluded.meta_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          repoKey,
          lineRef,
          relPath,
          blobSha,
          JSON.stringify({ noteId, noteKind: kind, anchor: anchorStr, topic: input.topic.trim() }),
          now,
        );
      this.store.db
        .prepare('DELETE FROM workbench_notes_fts WHERE repo_key = ? AND note_id = ?')
        .run(repoKey, noteId);
      this.store.db
        .prepare('INSERT INTO workbench_notes_fts (repo_key, note_id, anchor, topic, conclusion, body) VALUES (?, ?, ?, ?, ?, ?)')
        .run(repoKey, noteId, anchorStr, input.topic.trim(), input.conclusion.trim(), input.body);
    });

    return { status: 'recorded', path: relPath, noteId, blobSha };
  }

  /**
   * Compare `.workbench/` formal catalog against M1 observed multi-language dependency graph.
   */
  async compareArchitecture(
    workspaceRoot: string,
    opts: { prefix?: string; persistSnapshot?: boolean; maxBytes?: number } = {},
    signal?: AbortSignal,
  ): Promise<CompareArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const catalog = await this.loadArchitecture(realRoot, signal);
    if (catalog.status === 'missing' || !catalog.adopted) {
      return {
        status: 'missing',
        catalogConflicts: catalog.conflicts,
        findings: [],
        summary: summarizeFormalDiff([]),
        languages: [],
        issues: catalog.issues,
        reason: 'no .workbench/architecture.json found in workspace',
      };
    }

    const graphRes = await this.getCodeAnalysis().captureFileGraph(
      realRoot,
      opts.prefix ? { prefix: opts.prefix } : {},
      signal,
    );
    if (graphRes.status !== 'ready') {
      return {
        status: 'rejected',
        catalogConflicts: catalog.conflicts,
        findings: [],
        summary: summarizeFormalDiff([]),
        languages: [],
        issues: catalog.issues,
        reason: graphRes.reason,
      };
    }

    const findings = compareFormalObservedGraphs(catalog.adopted, graphRes.value);
    const summary = summarizeFormalDiff(findings, opts.maxBytes ?? MAX_OUTPUT_BYTES);
    const commitOid = await readGitHeadOid(realRoot);
    let snapshotId: string | undefined;

    if (opts.persistSnapshot !== false) {
      snapshotId = `arch_${randomUUID()}`;
      const repoKey = repoKeyFor(realRoot);
      const now = new Date().toISOString();
      this.store.atomic(() => {
        this.store.db
          .prepare(
            `INSERT INTO workbench_arch_snapshots (id, repo_key, commit_oid, kind, summary_json, payload_json, created_at)
             VALUES (?, ?, ?, 'formal_diff', ?, ?, ?)`,
          )
          .run(
            snapshotId!,
            repoKey,
            commitOid,
            JSON.stringify({ total: summary.total, byKind: summary.byKind, conflictCount: catalog.conflicts.length }),
            JSON.stringify({ findings, catalogConflicts: catalog.conflicts }),
            now,
          );
      });
    }

    return {
      status: catalog.status === 'invalid' ? 'invalid' : 'ready',
      ...(snapshotId ? { snapshotId } : {}),
      commitOid,
      catalogConflicts: catalog.conflicts,
      findings,
      summary,
      languages: graphRes.value.languages,
      issues: catalog.issues,
    };
  }

  /**
   * Search tracked `.workbench/` notes (via FTS5 trigram / short-query fallback), modules, and files.
   */
  async find(
    workspaceRoot: string,
    query: string,
    opts: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string } = {},
  ): Promise<GraphFindResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const kind = opts.kind ?? 'all';
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const trimmed = query.trim();
    const hits: GraphFindHit[] = [];

    if (trimmed.length > 0 && (kind === 'note' || kind === 'all')) {
      const charCount = Array.from(trimmed).length;
      const rows = (
        charCount >= 3
          ? this.store.db
              .prepare(
                `SELECT note_id, anchor, topic, conclusion, substr(body, 1, 240) AS snippet
                 FROM workbench_notes_fts
                 WHERE repo_key = ? AND workbench_notes_fts MATCH ?
                 LIMIT ?`,
              )
              .all(repoKey, ftsTrigramPhrase(trimmed), limit)
          : this.store.db
              .prepare(
                `SELECT note_id, anchor, topic, conclusion, substr(body, 1, 240) AS snippet
                 FROM workbench_notes_fts
                 WHERE repo_key = ?
                   AND (
                     LOWER(anchor) LIKE ? ESCAPE '\\'
                     OR LOWER(topic) LIKE ? ESCAPE '\\'
                     OR LOWER(conclusion) LIKE ? ESCAPE '\\'
                     OR LOWER(body) LIKE ? ESCAPE '\\'
                   )
                 LIMIT ?`,
              )
              .all(
                repoKey,
                `%${escapeSqlLike(trimmed.toLowerCase())}%`,
                `%${escapeSqlLike(trimmed.toLowerCase())}%`,
                `%${escapeSqlLike(trimmed.toLowerCase())}%`,
                `%${escapeSqlLike(trimmed.toLowerCase())}%`,
                limit,
              )
      ) as Array<{
        note_id: string;
        anchor: string;
        topic: string;
        conclusion: string;
        snippet: string;
      }>;

      for (const row of rows) {
        hits.push({
          kind: 'note',
          id: row.note_id,
          title: row.topic,
          subtitle: `${row.anchor} — ${row.conclusion}`,
          snippet: row.snippet,
        });
      }
    }

    if (kind === 'module' || kind === 'all') {
      const catalog = await this.loadArchitecture(realRoot);
      const needle = trimmed.toLowerCase();
      for (const mod of catalog.modules) {
        if (
          needle.length === 0
          || mod.id.toLowerCase().includes(needle)
          || mod.name.toLowerCase().includes(needle)
          || mod.responsibility.toLowerCase().includes(needle)
          || mod.paths.some(p => p.toLowerCase().includes(needle))
        ) {
          hits.push({
            kind: 'module',
            id: mod.id,
            title: mod.name,
            subtitle: mod.paths.join(', '),
            snippet: mod.responsibility,
            path: `${MODULES_DIRECTORY}/${mod.id}.json`,
          });
        }
      }
    }

    if (kind === 'file' || kind === 'all') {
      const pattern = `%${escapeSqlLike(trimmed.toLowerCase())}%`;
      const rows = this.store.db
        .prepare(
          `SELECT path, kind, verify_state, meta_json
           FROM workbench_knowledge_files
           WHERE repo_key = ? AND line_ref = ? AND LOWER(path) LIKE ? ESCAPE '\\'
           ORDER BY path ASC
           LIMIT ?`,
        )
        .all(repoKey, lineRef, pattern, limit) as Array<{
          path: string;
          kind: string;
          verify_state: VerifyState;
          meta_json: string;
        }>;
      for (const row of rows) {
        hits.push({
          kind: 'file',
          id: row.path,
          title: row.path,
          subtitle: row.kind,
          snippet: row.verify_state ? `verify_state=${row.verify_state}` : 'clean',
          path: row.path,
          verifyState: row.verify_state,
        });
      }
    }

    const bounded = hits.slice(0, limit);
    return {
      query,
      kind,
      total: bounded.length,
      hits: bounded,
    };
  }

  /**
   * Inspect a knowledge target: `architecture` / `overview`, `module:<id>`, `note:<id>`, or a file path.
   */
  async look(
    workspaceRoot: string,
    target: string,
    opts: { depth?: number; lineRef?: string } = {},
    signal?: AbortSignal,
  ): Promise<GraphLookResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? this.defaultLineRef;
    const trimmed = target.trim();
    const depth = Math.max(1, Math.min(opts.depth ?? 1, 3));

    const catalog = await this.loadArchitecture(realRoot, signal);
    const staleRows = this.listStaleRows(repoKey, lineRef);

    if (trimmed === '' || trimmed === 'architecture' || trimmed === 'overview' || trimmed === '.') {
      const lines = [
        `## Architecture Overview (${catalog.status})`,
        `- Modules: ${catalog.modules.length}`,
        `- Dependencies: ${catalog.adopted?.dependencies.length ?? 0}`,
        `- Catalog conflicts: ${catalog.conflicts.length}`,
        `- Stale .workbench files: ${staleRows.length}`,
      ];
      for (const mod of catalog.modules) {
        lines.push(`- **${mod.id}** (${mod.name}): ${mod.responsibility} [${mod.paths.join(', ')}]`);
      }
      if (staleRows.length > 0) {
        lines.push(``);
        lines.push(`### Needs Verification`);
        for (const s of staleRows.slice(0, 12)) {
          lines.push(`- \`${s.path}\` (${s.verifyReason ?? 'external_edit'})`);
        }
      }
      const bounded = truncateMarkdown(lines.join('\n'));
      return {
        status: 'ready',
        target: trimmed || 'architecture',
        resolvedKind: 'architecture',
        data: {
          catalogStatus: catalog.status,
          modules: catalog.modules,
          dependencies: catalog.adopted?.dependencies ?? [],
          conflicts: catalog.conflicts,
          issues: catalog.issues,
          staleFiles: staleRows,
        },
        summary: bounded.text,
        truncated: bounded.truncated,
      };
    }

    if (trimmed.startsWith('note:')) {
      const noteId = trimmed.slice('note:'.length).trim();
      const scanned = await this.scanKnowledgeFiles(realRoot, signal);
      for (const file of scanned) {
        if (file.kind !== 'note') continue;
        const decoded = decodeNoteFile(file.relPath, file.bytes);
        if (typeof decoded !== 'string' && decoded.id === noteId) {
          const text = `# Note: ${decoded.topic}\n- ID: ${decoded.id}\n- Anchor: ${formatAnchorString(decoded.anchor)}\n- Kind: ${decoded.kind}\n- Conclusion: ${decoded.conclusion}\n\n${decoded.body}`;
          const bounded = truncateMarkdown(text);
          return {
            status: 'ready',
            target,
            resolvedKind: 'note',
            data: { path: file.relPath, note: decoded },
            summary: bounded.text,
            truncated: bounded.truncated,
          };
        }
      }
      return {
        status: 'not_found',
        target,
        resolvedKind: 'note',
        data: {},
        summary: `Note not found: ${noteId}`,
        truncated: false,
      };
    }

    const explicitModuleId = trimmed.startsWith('module:') ? trimmed.slice('module:'.length).trim() : null;
    const matchedModule = catalog.modules.find(
      m => m.id === (explicitModuleId ?? trimmed),
    );
    if (matchedModule || explicitModuleId !== null) {
      if (!matchedModule) {
        return {
          status: 'not_found',
          target,
          resolvedKind: 'module',
          data: {},
          summary: `Module not found: ${explicitModuleId}`,
          truncated: false,
        };
      }
      const relatedNotes = await this.find(realRoot, `module:${matchedModule.id}`, { kind: 'note', limit: 20, lineRef });
      const lines = [
        `## Module \`${matchedModule.id}\` (${matchedModule.name})`,
        `- Responsibility: ${matchedModule.responsibility}`,
        `- Paths: ${matchedModule.paths.join(', ') || '(none)'}`,
        `- DependsOn: ${matchedModule.dependsOn.map(d => `${d.to} (${d.reason})`).join('; ') || '(none)'}`,
        `- Interfaces: ${matchedModule.interfaces.map(i => `${i.id}: ${i.paths.join(', ')}`).join('; ') || '(none)'}`,
        `- Linked notes: ${relatedNotes.hits.length}`,
      ];
      let observed: Partial<Record<'symbols', SymbolQueryResult>> | undefined;
      if (depth >= 2 && matchedModule.paths[0] && matchedModule.paths[0] !== '.') {
        observed = {
          symbols: await this.getCodeAnalysis().querySymbols(
            realRoot,
            { prefix: matchedModule.paths[0], limit: 20 },
            signal,
          ),
        };
      }
      const bounded = truncateMarkdown(lines.join('\n'));
      return {
        status: 'ready',
        target,
        resolvedKind: 'module',
        data: { module: matchedModule, notes: relatedNotes.hits, ...(observed ? { observed } : {}) },
        summary: bounded.text,
        truncated: bounded.truncated,
      };
    }

    const filePath = trimmed.startsWith('file:') ? trimmed.slice('file:'.length).trim() : trimmed;
    if (!isSafeCatalogPath(filePath)) {
      return {
        status: 'invalid',
        target,
        resolvedKind: 'file',
        data: {},
        summary: `Invalid file path target: ${filePath}`,
        truncated: false,
      };
    }

    const ownership = pathOwnershipOf(
      filePath,
      catalog.modules.map(m => ({ value: m, paths: m.paths })),
    );
    const notes = await this.find(realRoot, filePath, { kind: 'note', limit: 10, lineRef });
    const symbols = await this.getCodeAnalysis().querySymbols(realRoot, { path: filePath, limit: 30 }, signal);

    const ownerSummary =
      ownership.status === 'owner'
        ? `${ownership.owner.id} (via ${ownership.prefix})`
        : ownership.status === 'tie'
          ? `ambiguous (${ownership.owners.map(o => o.id).join(', ')})`
          : 'ungrouped';

    const lines = [
      `## File \`${filePath}\``,
      `- Module owner: ${ownerSummary}`,
      `- Symbols (${symbols.items.length}): ${symbols.items.slice(0, 12).map(s => s.name ?? s.expression ?? '').filter(Boolean).join(', ') || '(none)'}`,
      `- Matching notes: ${notes.hits.length}`,
    ];
    const bounded = truncateMarkdown(lines.join('\n'));
    return {
      status: 'ready',
      target,
      resolvedKind: 'file',
      data: {
        path: filePath,
        ownership:
          ownership.status === 'owner'
            ? { status: 'owner', moduleId: ownership.owner.id, prefix: ownership.prefix }
            : ownership.status === 'tie'
              ? { status: 'tie', moduleIds: ownership.owners.map(o => o.id), prefix: ownership.prefix }
              : { status: 'none' },
        symbols: symbols.items,
        notes: notes.hits,
      },
      summary: bounded.text,
      truncated: bounded.truncated,
    };
  }

  private listStaleRows(
    repoKey: string,
    lineRef: string,
  ): Array<{ path: string; kind: string; verifyReason: VerifyReason }> {
    const rows = this.store.db
      .prepare(
        `SELECT path, kind, verify_reason
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND verify_state = 'needs_verification'
         ORDER BY path ASC`,
      )
      .all(repoKey, lineRef) as Array<{ path: string; kind: string; verify_reason: VerifyReason }>;
    return rows.map(r => ({ path: r.path, kind: r.kind, verifyReason: r.verify_reason }));
  }

  /**
   * Compact dynamic summary of stale `.workbench/` files for `systemPrompt.context()`. Returns null when clean.
   */
  async getStaleSummary(workspaceRoot: string, lineRef?: string): Promise<string | null> {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(workspaceRoot));
    } catch {
      return null;
    }
    const rows = this.listStaleRows(repoKeyFor(realRoot), lineRef ?? this.defaultLineRef);
    if (rows.length === 0) return null;
    const listed = rows
      .slice(0, 8)
      .map(r => `- ${r.path} (${r.verifyReason ?? 'external_edit'})`)
      .join('\n');
    const suffix = rows.length > 8 ? `\n- ...and ${rows.length - 8} more` : '';
    return `[.workbench/ verification needed]\n${listed}${suffix}`;
  }

  /**
   * Cold-start bootstrap: infer `.workbench/architecture.json` and `.workbench/modules/<id>.json`
   * from M1 `captureFileGraph`, grouped by module path and capped at `maxModules` (default 20).
   */
  async bootstrapArchitecture(
    workspaceRoot: string,
    opts: BootstrapArchitectureOptions = {},
    signal?: AbortSignal,
  ): Promise<BootstrapArchitectureResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const graphRes = await this.getCodeAnalysis().captureFileGraph(realRoot, {}, signal);
    if (graphRes.status !== 'ready') {
      throw new Error(`captureFileGraph failed: ${graphRes.reason}`);
    }

    const sourceNodes = graphRes.value.nodes.filter(
      node => node.language !== 'other' && isSafeCatalogPath(node.path),
    );

    type ModuleBucket = { id: string; paths: Set<string>; files: Set<string> };
    const buckets = new Map<string, ModuleBucket>();
    for (const node of sourceNodes) {
      const { id, pathPrefix } = moduleGroupingForPath(node.path);
      if (!isSafeCatalogPath(pathPrefix)) continue;
      let bucket = buckets.get(id);
      if (!bucket) {
        bucket = { id, paths: new Set(), files: new Set() };
        buckets.set(id, bucket);
      }
      bucket.paths.add(pathPrefix);
      bucket.files.add(node.path);
    }

    const maxModules = Math.max(1, opts.maxModules ?? 20);
    const sorted = [...buckets.values()].sort((a, b) => {
      if (b.files.size !== a.files.size) return b.files.size - a.files.size;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let finalBuckets: ModuleBucket[];
    if (sorted.length > maxModules) {
      const keepCount = maxModules === 1 ? 0 : maxModules - 1;
      const kept = sorted.slice(0, keepCount);
      const overflow = sorted.slice(keepCount);
      const existingMisc = kept.find(b => b.id === 'misc');
      const miscBucket: ModuleBucket = existingMisc ?? { id: 'misc', paths: new Set(), files: new Set() };
      for (const extra of overflow) {
        for (const p of extra.paths) miscBucket.paths.add(p);
        for (const f of extra.files) miscBucket.files.add(f);
      }
      finalBuckets = existingMisc ? kept : [...kept, miscBucket];
    } else {
      finalBuckets = sorted;
    }

    finalBuckets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const fileToModule = new Map<string, string>();
    const dependsByModule = new Map<string, Set<string>>();
    for (const bucket of finalBuckets) {
      dependsByModule.set(bucket.id, new Set());
      for (const f of bucket.files) {
        fileToModule.set(f, bucket.id);
      }
    }

    for (const edge of graphRes.value.edges) {
      const fromMod = fileToModule.get(edge.from);
      const toMod = fileToModule.get(edge.to);
      if (fromMod && toMod && fromMod !== toMod) {
        dependsByModule.get(fromMod)?.add(toMod);
      }
    }

    const writeOpts = opts.lineRef !== undefined ? { lineRef: opts.lineRef } : {};
    const filesWritten: string[] = [];

    const archRes = await this.writeArchitecture(
      realRoot,
      {
        modules: finalBuckets.map(b => b.id),
        crossWorkspace: { dependsOn: [], contains: [] },
      },
      writeOpts,
    );
    filesWritten.push(archRes.path);

    let dependencies = 0;
    for (const bucket of finalBuckets) {
      const sortedPaths = [...bucket.paths].sort();
      const sortedDeps = [...(dependsByModule.get(bucket.id) ?? [])].sort();
      dependencies += sortedDeps.length;
      const modRes = await this.writeModule(
        realRoot,
        {
          id: bucket.id,
          name: bucket.id,
          responsibility: `Bootstrapped module covering ${sortedPaths.join(', ')} (${bucket.files.size} source files)`,
          paths: sortedPaths,
          interfaces: [],
          dependsOn: sortedDeps.map(to => ({ to, reason: 'observed import dependency' })),
        },
        writeOpts,
      );
      filesWritten.push(modRes.path);
    }

    return {
      modules: finalBuckets.length,
      dependencies,
      filesWritten,
    };
  }

  async close(): Promise<void> {
    if (this.ownedCodeAnalysis) {
      await this.ownedCodeAnalysis.close();
      this.ownedCodeAnalysis = null;
    }
  }
}
