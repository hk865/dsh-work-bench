/**
 * M1 文件依赖图（`ProjectFileGraphV1`）工作区级失效缓存与 Worktree 增量修补引擎：
 * 1. 基于 `git status --porcelain=v2 --branch -z` + 脏文件 `lstat` 指纹（非 Git 工作区回退为轻量目录指纹）在 ~4–7ms 内校验新鲜度；
 * 2. Worktree 仅变更少量 TS/JS 或文档文件时，直接复用主仓 Base 图并按 `ExternalFileFactCache` 增量重算变更节点的出边，避免 N 路重复冷扫。
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { withinKnowledgeDirectory } from './contracts/knowledge.js';
import type { ExternalFileFactCache } from './external-symbols.js';
import { extractQuickFileImports } from './external-symbols.js';
import {
  normalizeWorkspaceRelPath,
  TREE_CAPTURE_TIMEOUT_MS,
  type FileGraphCacheStats,
  type WorkspaceEntry,
} from './service-types.js';
import { languageOfPath, type ProjectFileGraphNodeV1, type ProjectFileGraphV1 } from './workspace/architecture-language-provider.js';
import { readContinuationCurrentFile } from './workspace/continuation-diff-reads.js';

const execFileAsync = promisify(execFile);

const MAX_FILE_GRAPH_CACHE_ENTRIES = 16;
const MAX_FILE_GRAPH_CACHE_WEIGHT = 150_000;
const MAX_SINGLE_FILE_GRAPH_WEIGHT = 100_000;
const MAX_TRACKED_DIRTY_STATS = 256;
const MAX_NONGIT_STAT_FILES = 2000;
const MAX_INCREMENTAL_CHANGED_FILES = 64;
const MAX_INCREMENTAL_CHANGED_BYTES = 2 * 1024 * 1024;

const CONFIG_PATH_RE =
  /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|jsconfig(?:\.[^/]+)?\.json|package\.json|pyproject\.toml|pyrightconfig\.json|setup\.cfg|compile_commands\.json)$/i;
const TS_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TS_TARGET_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const EXT_SWAP_SUFFIXES = ['.d.mts', '.d.cts', '.d.ts', '.mjs', '.cjs', '.jsx', '.js', '.mts', '.cts', '.tsx', '.ts'] as const;
const EXT_SWAP_TARGETS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts', '.js'],
  '.jsx': ['.tsx', '.ts', '.d.ts', '.jsx'],
  '.mjs': ['.mts', '.d.mts', '.mjs'],
  '.cjs': ['.cts', '.d.cts', '.cjs'],
  '.ts': ['.ts', '.d.ts'],
  '.tsx': ['.tsx', '.ts', '.d.ts'],
  '.mts': ['.mts', '.d.mts'],
  '.cts': ['.cts', '.d.cts'],
};

export interface FileGraphCacheRecord {
  readonly gen: number;
  readonly freshnessSig: string | null;
  readonly headOid: string | null;
  readonly baseClean: boolean;
  readonly weight: number;
  readonly graph: ProjectFileGraphV1;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function cloneFileGraphShallow(graph: ProjectFileGraphV1): ProjectFileGraphV1 {
  return {
    ...graph,
    nodes: [...graph.nodes],
    edges: [...graph.edges],
    unresolved: [...graph.unresolved],
    languages: [...graph.languages],
  };
}

export function filterFileGraphByPrefix(graph: ProjectFileGraphV1, prefix?: string): ProjectFileGraphV1 {
  if (!prefix) return graph;
  const keep = (p: string): boolean => p === prefix || p.startsWith(`${prefix}/`);
  return {
    ...graph,
    nodes: graph.nodes.filter(n => keep(n.path)),
    edges: graph.edges.filter(e => keep(e.from) || keep(e.to)),
    unresolved: graph.unresolved.filter(u => keep(u.from)),
  };
}

export function computeFileGraphWeight(graph: ProjectFileGraphV1): number {
  return graph.nodes.length + graph.edges.length + graph.unresolved.length;
}

/**
 * 进程内有界工作区文件图缓存，按 `resolvedRoot` 维护最近使用顺序、边/节点总权重上限与失效代次。
 */
export class FileGraphLruCache {
  private readonly entries = new Map<string, FileGraphCacheRecord>();
  private totalWeight = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  get(resolvedRoot: string): FileGraphCacheRecord | undefined {
    const existing = this.entries.get(resolvedRoot);
    if (!existing) return undefined;
    this.entries.delete(resolvedRoot);
    this.entries.set(resolvedRoot, existing);
    return existing;
  }

  recordHit(): void {
    this.hits += 1;
  }

  recordMiss(): void {
    this.misses += 1;
  }

  put(resolvedRoot: string, record: FileGraphCacheRecord): string[] {
    if (record.weight > MAX_SINGLE_FILE_GRAPH_WEIGHT) {
      return [];
    }
    const existing = this.entries.get(resolvedRoot);
    if (existing) {
      this.totalWeight -= existing.weight;
      this.entries.delete(resolvedRoot);
    }

    const evictedRoots: string[] = [];
    while (
      this.entries.size > 0
      && (this.entries.size >= MAX_FILE_GRAPH_CACHE_ENTRIES || this.totalWeight + record.weight > MAX_FILE_GRAPH_CACHE_WEIGHT)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalWeight -= oldest.weight;
      }
      this.evictions += 1;
      evictedRoots.push(oldestKey);
    }

    this.entries.set(resolvedRoot, record);
    this.totalWeight += record.weight;
    return evictedRoots;
  }

  delete(resolvedRoot: string): void {
    const existing = this.entries.get(resolvedRoot);
    if (!existing) return;
    this.totalWeight -= existing.weight;
    this.entries.delete(resolvedRoot);
  }

  clear(): void {
    this.entries.clear();
    this.totalWeight = 0;
  }

  stats(): FileGraphCacheStats {
    return {
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      weight: this.totalWeight,
      maxWeight: MAX_FILE_GRAPH_CACHE_WEIGHT,
    };
  }
}

function parsePorcelainV2Path(token: string, expectedSpacesBeforePath: number): string {
  let pos = 0;
  for (let i = 0; i < expectedSpacesBeforePath; i += 1) {
    const sp = token.indexOf(' ', pos);
    if (sp < 0) return '';
    pos = sp + 1;
  }
  return token.slice(pos);
}

interface ParsedPorcelainEntry {
  readonly kind: 'modified' | 'deleted' | 'renamed';
  readonly tag: string;
  readonly path: string;
  readonly origPath?: string;
}

interface ParsedPorcelainV2 {
  readonly headOid: string;
  readonly entries: readonly ParsedPorcelainEntry[];
}

async function readGitPorcelainV2(
  resolvedRoot: string,
  entry: WorkspaceEntry,
): Promise<ParsedPorcelainV2 | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-C',
        resolvedRoot,
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '--untracked-files=all',
      ],
      { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );

    const tokens = stdout.split('\0');
    let headOid = 'none';
    const entries: ParsedPorcelainEntry[] = [];

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!tok) continue;
      if (tok.startsWith('# branch.oid ')) {
        headOid = tok.slice('# branch.oid '.length).trim();
        continue;
      }
      if (tok.startsWith('# ')) continue;

      if (tok.startsWith('? ')) {
        const p = normalizeWorkspaceRelPath(resolvedRoot, tok.slice(2));
        if (p && entry.boundary.isAllowedPath(p)) {
          entries.push({ kind: 'modified', tag: '?', path: p });
        }
      } else if (tok.startsWith('1 ') || tok.startsWith('u ')) {
        const expectedSpaces = tok.startsWith('1 ') ? 8 : 10;
        const p = normalizeWorkspaceRelPath(resolvedRoot, parsePorcelainV2Path(tok, expectedSpaces));
        const xy = tok.slice(2, 4);
        if (p && entry.boundary.isAllowedPath(p)) {
          entries.push({
            kind: tok.startsWith('1 ') && xy.includes('D') ? 'deleted' : 'modified',
            tag: tok.slice(0, 4),
            path: p,
          });
        }
      } else if (tok.startsWith('2 ')) {
        // porcelain v2 格式：`2 XY sub mH mI mW hH hI Xscore path\0origPath`；仅 R 开头视为重命名，C 开头视为复制（不删原路径）。
        const p = normalizeWorkspaceRelPath(resolvedRoot, parsePorcelainV2Path(tok, 9));
        const scoreField = tok.split(' ', 9)[8] ?? '';
        const isRename = scoreField.startsWith('R');
        const rawOrig = tokens[i + 1] ?? '';
        i += 1;
        const origPath = isRename ? normalizeWorkspaceRelPath(resolvedRoot, rawOrig) : null;
        if (p && entry.boundary.isAllowedPath(p)) {
          entries.push({
            kind: isRename ? 'renamed' : 'modified',
            tag: tok.slice(0, 4),
            path: p,
            ...(origPath && entry.boundary.isAllowedPath(origPath) ? { origPath } : {}),
          });
        }
      }
    }

    return { headOid, entries };
  } catch {
    return null;
  }
}

/**
 * 轻量探测 Git 工作区/Worktree 真实改动与删除路径（合并已提交未合入差异与工作树状态），
 * `merge_base`（默认）使用 `baseCommit...HEAD` 仅提取工作分支相对共同祖先的自有改动；
 * `direct` 使用 `baseCommit..HEAD` 提取精确两树差异供与指定 Base OID 对齐的增量构图。
 */
export async function listGitWorktreeChangedPaths(
  resolvedRoot: string,
  entry: WorkspaceEntry,
  opts: { excludeKnowledgeDir?: boolean; baseCommit?: string; diffMode?: 'merge_base' | 'direct' } = {},
): Promise<{ status: 'ready' | 'not_git' | 'failed'; headOid: string | null; changedPaths: string[]; deletedPaths: string[] }> {
  const parsed = await readGitPorcelainV2(resolvedRoot, entry);
  if (!parsed) {
    return { status: 'not_git', headOid: null, changedPaths: [], deletedPaths: [] };
  }

  const normalizedHead = parsed.headOid && !parsed.headOid.startsWith('(') ? parsed.headOid : null;
  const changed = new Set<string>();
  const deleted = new Set<string>();
  const skipPath = (p: string): boolean => Boolean(opts.excludeKnowledgeDir && withinKnowledgeDirectory(p));

  const baseCommit = opts.baseCommit?.trim();
  const rangeExpr = opts.diffMode === 'direct' ? `${baseCommit}..HEAD` : `${baseCommit}...HEAD`;
  if (baseCommit && normalizedHead && baseCommit !== normalizedHead) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.fsmonitor=false',
          '-C',
          resolvedRoot,
          'diff',
          '--name-status',
          '-z',
          rangeExpr,
        ],
        { timeout: TREE_CAPTURE_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      );
      const tokens = stdout.split('\0');
      for (let i = 0; i < tokens.length; i += 1) {
        const statusTok = tokens[i];
        if (!statusTok) continue;
        const kindChar = statusTok[0];
        if (kindChar === 'R' || kindChar === 'C') {
          const rawOld = tokens[i + 1] ?? '';
          const rawNew = tokens[i + 2] ?? '';
          i += 2;
          const oldPath = normalizeWorkspaceRelPath(resolvedRoot, rawOld);
          const newPath = normalizeWorkspaceRelPath(resolvedRoot, rawNew);
          if (kindChar === 'R' && oldPath && entry.boundary.isAllowedPath(oldPath) && !skipPath(oldPath)) {
            deleted.add(oldPath);
            changed.delete(oldPath);
          }
          if (newPath && entry.boundary.isAllowedPath(newPath) && !skipPath(newPath)) {
            changed.add(newPath);
            deleted.delete(newPath);
          }
        } else {
          const rawPath = tokens[i + 1] ?? '';
          i += 1;
          const p = normalizeWorkspaceRelPath(resolvedRoot, rawPath);
          if (!p || !entry.boundary.isAllowedPath(p) || skipPath(p)) continue;
          if (kindChar === 'D') {
            deleted.add(p);
            changed.delete(p);
          } else {
            changed.add(p);
            deleted.delete(p);
          }
        }
      }
    } catch {
      return { status: 'failed', headOid: normalizedHead, changedPaths: [], deletedPaths: [] };
    }
  }

  for (const item of parsed.entries) {
    if (item.kind === 'deleted') {
      if (!skipPath(item.path)) {
        deleted.add(item.path);
        changed.delete(item.path);
      }
    } else if (item.kind === 'renamed') {
      if (!skipPath(item.path)) {
        changed.add(item.path);
        deleted.delete(item.path);
      }
      if (item.origPath && !skipPath(item.origPath)) {
        deleted.add(item.origPath);
        changed.delete(item.origPath);
      }
    } else if (!skipPath(item.path)) {
      changed.add(item.path);
      deleted.delete(item.path);
    }
  }

  return {
    status: 'ready',
    headOid: normalizedHead,
    changedPaths: [...changed].sort(compareAscii),
    deletedPaths: [...deleted].sort(compareAscii),
  };
}

export interface WorkspaceFreshnessState {
  readonly sig: string | null;
  readonly headOid: string | null;
  readonly isClean: boolean;
}

/**
 * 在 Git 仓库内通过单次 `git status --porcelain=v2 --branch -z --untracked-files=all`
 * 结合脏路径的 `lstat(size, mtimeMs, ctimeMs)` 构造精确新鲜度指纹（约 4–7ms），并记录 HEAD 与是否干净。
 * 非 Git 工作区回退为轻量目录树 `lstat` 指纹，确保外部直接修改文件也能及时发现。
 */
export async function computeWorkspaceFreshnessState(
  resolvedRoot: string,
  entry: WorkspaceEntry,
): Promise<WorkspaceFreshnessState> {
  const parsed = await readGitPorcelainV2(resolvedRoot, entry);
  if (!parsed) {
    return {
      sig: await computeNonGitDirSig(resolvedRoot, entry),
      headOid: null,
      isClean: false,
    };
  }
  const normalizedHead = parsed.headOid && !parsed.headOid.startsWith('(') ? parsed.headOid : null;
  if (parsed.entries.length > MAX_TRACKED_DIRTY_STATS) {
    return { sig: null, headOid: normalizedHead, isClean: false };
  }

  const dirtyRecords = [...parsed.entries].sort(
    (a, b) => compareAscii(a.path, b.path) || compareAscii(a.tag, b.tag),
  );
  const hasher = createHash('sha256').update(`git\0${parsed.headOid}\0`);
  for (const rec of dirtyRecords) {
    let statKey = 'missing';
    try {
      const st = await lstat(join(resolvedRoot, rec.path));
      statKey = st.isDirectory() ? `dir:${st.mtimeMs}` : `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      statKey = 'missing';
    }
    hasher.update(`${rec.tag}\0${rec.path}\0${statKey}\0`);
  }
  return {
    sig: `git:${hasher.digest('hex').slice(0, 24)}`,
    headOid: normalizedHead,
    isClean: dirtyRecords.length === 0 && normalizedHead !== null,
  };
}

async function computeNonGitDirSig(resolvedRoot: string, entry: WorkspaceEntry): Promise<string | null> {
  const entries: string[] = [];
  let count = 0;

  const walk = async (absDir: string, relDir: string): Promise<boolean> => {
    let dirStat;
    try {
      dirStat = await lstat(absDir);
    } catch {
      return true;
    }
    entries.push(`D\0${relDir || '.'}\0${dirStat.mtimeMs}`);
    let children;
    try {
      children = await readdir(absDir, { withFileTypes: true });
    } catch {
      return true;
    }
    children.sort((a, b) => compareAscii(a.name, b.name));
    for (const child of children) {
      if (child.name === '.git' || child.name === 'node_modules') continue;
      const relPath = relDir ? `${relDir}/${child.name}` : child.name;
      if (!entry.boundary.isAllowedPath(relPath)) continue;
      const absChild = join(absDir, child.name);
      if (child.isDirectory()) {
        if (!(await walk(absChild, relPath))) return false;
      } else if (child.isFile()) {
        count += 1;
        if (count > MAX_NONGIT_STAT_FILES) return false;
        try {
          const st = await lstat(absChild);
          entries.push(`F\0${relPath}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
        } catch {
          entries.push(`F\0${relPath}\0missing`);
        }
      }
    }
    return true;
  };

  if (!(await walk(resolvedRoot, ''))) {
    return null;
  }
  const digest = createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 24);
  return `dir:${digest}`;
}

function normalizeCandidateRelative(baseDir: string, spec: string): string | null {
  const cleaned = spec.split('?')[0]?.split('#')[0]?.trim() ?? '';
  if (!cleaned || (!cleaned.startsWith('./') && !cleaned.startsWith('../') && cleaned !== '.')) {
    return null;
  }
  const joined = baseDir === '.' ? posix.normalize(cleaned) : posix.normalize(posix.join(baseDir, cleaned));
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../')) {
    return null;
  }
  return joined;
}

function resolveRelativeTarget(
  importerRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  const dir = posix.dirname(importerRelPath);
  const candidate = normalizeCandidateRelative(dir, specifier);
  if (!candidate) return null;

  if (knownFiles.has(candidate)) {
    return candidate;
  }

  for (const suffix of EXT_SWAP_SUFFIXES) {
    if (!candidate.endsWith(suffix)) continue;
    const stem = candidate.slice(0, -suffix.length);
    const targets = EXT_SWAP_TARGETS[suffix] ?? [];
    for (const ext of targets) {
      const hit = `${stem}${ext}`;
      if (knownFiles.has(hit)) return hit;
    }
  }

  if (!posix.extname(candidate)) {
    for (const ext of TS_TARGET_EXTENSIONS) {
      const direct = `${candidate}${ext}`;
      if (knownFiles.has(direct)) return direct;
    }
    for (const ext of TS_TARGET_EXTENSIONS) {
      const barrel = `${candidate}/index${ext}`;
      if (knownFiles.has(barrel)) return barrel;
    }
  }

  return null;
}

async function buildWorkspacePackageTargetMap(
  worktreeRoot: string,
  entry: WorkspaceEntry,
  deniedPrefixes: readonly string[],
  knownFiles: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const pkgEntries = new Map<string, string>();
  const packageJsonPaths = [...knownFiles].filter(p => p === 'package.json' || p.endsWith('/package.json')).sort(compareAscii);

  for (const pkgPath of packageJsonPaths) {
    signal?.throwIfAborted();
    if (!entry.boundary.isAllowedPath(pkgPath)) continue;
    const readRes = await readContinuationCurrentFile(worktreeRoot, pkgPath, deniedPrefixes, {
      allowsRead: p => entry.boundary.isAllowedPath(p),
      signal: signal ?? new AbortController().signal,
    });
    if (readRes.status !== 'ready') continue;
    let parsed: Record<string, unknown>;
    try {
      const jsonText = Buffer.from(readRes.bytes.buffer, readRes.bytes.byteOffset, readRes.bytes.byteLength).toString('utf8');
      parsed = JSON.parse(jsonText) as Record<string, unknown>;
    } catch {
      continue;
    }
    const pkgName = typeof parsed['name'] === 'string' ? parsed['name'].trim() : '';
    if (!pkgName) continue;
    const pkgDir = posix.dirname(pkgPath);
    const joinPkg = (rel: string): string => {
      const cleaned = rel.replace(/^\.\//, '');
      return pkgDir === '.' ? posix.normalize(cleaned) : posix.normalize(posix.join(pkgDir, cleaned));
    };

    const probeTargets: string[] = ['src/index.ts', 'src/index.tsx', 'index.ts', 'index.tsx'];
    if (typeof parsed['main'] === 'string') {
      probeTargets.push(parsed['main']);
    }
    for (const rawTarget of probeTargets) {
      const base = joinPkg(rawTarget);
      if (knownFiles.has(base)) {
        pkgEntries.set(pkgName, base);
        break;
      }
      // 将 `./dist/index.js` 等构建产物路径映射回对应源码入口。
      const fromDist = base
        .replace(/(?:^|\/)(?:dist|build|lib|out)\//, match => (match.startsWith('/') ? '/src/' : 'src/'))
        .replace(/\.js$/i, '.ts');
      if (knownFiles.has(fromDist)) {
        pkgEntries.set(pkgName, fromDist);
        break;
      }
      const swapped = base.replace(/\.js$/i, '.ts');
      if (knownFiles.has(swapped)) {
        pkgEntries.set(pkgName, swapped);
        break;
      }
    }
  }

  return pkgEntries;
}

/**
 * 尝试基于主仓 Base `ProjectFileGraphV1` 增量构建当前 Worktree 文件图：
 * - 若未改动任何文件，直接浅拷贝返回；
 * - 若变更数 <= 64 且未触及工程配置（`tsconfig.json` / `package.json` 等）或 C/C++ / Python 导入配置，
 *   仅读取变更文件并通过 `ExternalFileFactCache` 提取出边后增量替换节点与邻接边；
 * - 否则返回 `null` 由调用方保守回退到完整扫描。
 */
export async function tryBuildIncrementalFileGraph(opts: {
  baseGraph: ProjectFileGraphV1;
  baseClean?: boolean;
  worktreeRoot: string;
  entry: WorkspaceEntry;
  deniedPrefixes: readonly string[];
  changedPaths: readonly string[];
  deletedPaths: readonly string[];
  factCache: ExternalFileFactCache;
  signal?: AbortSignal;
}): Promise<ProjectFileGraphV1 | null> {
  const { baseGraph, baseClean = true, worktreeRoot, entry, deniedPrefixes, factCache, signal } = opts;
  // 包含 `.md`/`.yml` 等 `other` 类型文件的真实仓库 `baseGraph.complete` 常为 `false`，不应误触发整仓回退。
  if (baseGraph.nodes.length === 0) return null;
  // 若主仓 Base 图捕获时处于未提交脏状态或无法验证干净，保守回退避免主仓脏改动串入隔离 Worktree。
  if (!baseClean) return null;

  const normChanged = [...new Set(
    opts.changedPaths
      .map(p => normalizeWorkspaceRelPath(worktreeRoot, p))
      .filter((p): p is string => p !== null && entry.boundary.isAllowedPath(p)),
  )].sort(compareAscii);

  const normDeleted = [...new Set(
    opts.deletedPaths
      .map(p => normalizeWorkspaceRelPath(worktreeRoot, p))
      .filter((p): p is string => p !== null && entry.boundary.isAllowedPath(p)),
  )].sort(compareAscii);

  if (normChanged.length === 0 && normDeleted.length === 0) {
    return cloneFileGraphShallow(baseGraph);
  }
  if (normChanged.length + normDeleted.length > MAX_INCREMENTAL_CHANGED_FILES) {
    return null;
  }

  let hasTsChanges = false;
  for (const relPath of [...normChanged, ...normDeleted]) {
    if (CONFIG_PATH_RE.test(relPath)) return null;
    const lang = languageOfPath(relPath);
    if (lang === 'cpp' || lang === 'python') return null;
    if (lang === 'typescript' || TS_SOURCE_EXT_RE.test(relPath)) hasTsChanges = true;
  }
  if (hasTsChanges && baseGraph.languages.find(l => l.language === 'typescript')?.edges === 'failed') {
    return null;
  }

  const nodeMap = new Map<string, ProjectFileGraphNodeV1>();
  for (const node of baseGraph.nodes) {
    nodeMap.set(node.path, node);
  }
  // 仅当新增文件可能命中原本未解析的相对路径导入时才回退冷扫；外部包/node:* 裸说明符不可能因新增本地文件而改变解析结果。
  const hasNewFile = normChanged.some(p => !nodeMap.has(p));
  const hasRelativeUnresolved = baseGraph.unresolved.some(
    u => u.specifier.startsWith('.') || u.specifier.startsWith('/'),
  );
  if (hasNewFile && hasRelativeUnresolved) {
    return null;
  }

  for (const delPath of normDeleted) {
    nodeMap.delete(delPath);
  }

  // 先预读取各修改文件真实字节；若文件已从磁盘删除则并入 deletedSet。
  const changedBytes = new Map<string, { bytes: Uint8Array; text: string }>();
  const deletedSet = new Set(normDeleted);
  const affectedSet = new Set<string>([...normChanged, ...normDeleted]);
  let totalChangedBytes = 0;

  for (const relPath of normChanged) {
    signal?.throwIfAborted();
    const readRes = await readContinuationCurrentFile(worktreeRoot, relPath, deniedPrefixes, {
      allowsRead: p => entry.boundary.isAllowedPath(p),
      signal: signal ?? new AbortController().signal,
    });
    if (readRes.status !== 'ready') {
      nodeMap.delete(relPath);
      deletedSet.add(relPath);
      continue;
    }
    totalChangedBytes += readRes.bytes.byteLength;
    if (totalChangedBytes > MAX_INCREMENTAL_CHANGED_BYTES) {
      return null;
    }
    const text = Buffer.from(readRes.bytes.buffer, readRes.bytes.byteOffset, readRes.bytes.byteLength).toString('utf8');
    changedBytes.set(relPath, { bytes: readRes.bytes, text });
    const digest = createHash('sha256').update(text, 'utf8').digest('hex');
    const lang = languageOfPath(relPath);
    const nonBlankLines = text.split('\n').filter(line => /\S/.test(line)).length;
    nodeMap.set(relPath, {
      path: relPath,
      digest,
      byteSize: Buffer.byteLength(text, 'utf8'),
      language: lang,
      nonBlankLines,
      indexed: TS_SOURCE_EXT_RE.test(relPath) || lang === 'typescript',
    });
  }

  // 若被删除的目标存在未修改的引用方（importer），必须回退以让该未改引用方的导入重新进入 unresolved。
  if (deletedSet.size > 0 && baseGraph.edges.some(e => deletedSet.has(e.to) && !affectedSet.has(e.from))) {
    return null;
  }

  const knownFiles = new Set(nodeMap.keys());
  let pkgTargets: Map<string, string> | null = null;

  const newEdges: Array<{ from: string; to: string; count: number; typeOnly?: boolean }> = [];
  const newUnresolved: Array<{ from: string; specifier: string; reason: string | null }> = [];

  for (const [relPath, fileData] of changedBytes.entries()) {
    const lang = languageOfPath(relPath);
    if (lang !== 'typescript' || !TS_SOURCE_EXT_RE.test(relPath)) continue;

    const specs = extractQuickFileImports('typescript', relPath, fileData.bytes, factCache, fileData.text);
    const edgeAgg = new Map<string, { count: number; allTypeOnly: boolean }>();

    for (const item of specs) {
      let target: string | null = null;
      if (item.specifier.startsWith('./') || item.specifier.startsWith('../') || item.specifier === '.') {
        target = resolveRelativeTarget(relPath, item.specifier, knownFiles);
      } else {
        pkgTargets ??= await buildWorkspacePackageTargetMap(worktreeRoot, entry, deniedPrefixes, knownFiles, signal);
        target = pkgTargets.get(item.specifier) ?? null;
        // 遇到未知 TS paths/subpath 别名（如 @/...、~/...、#...）时保守回退冷扫读取 tsconfig paths。
        if (
          !target
          && (item.specifier.startsWith('@/') || item.specifier.startsWith('~/') || item.specifier.startsWith('#'))
        ) {
          return null;
        }
      }

      if (target && target !== relPath) {
        const prev = edgeAgg.get(target);
        if (prev) {
          prev.count += 1;
          prev.allTypeOnly = prev.allTypeOnly && item.typeOnly;
        } else {
          edgeAgg.set(target, { count: 1, allTypeOnly: item.typeOnly });
        }
      } else if (!target) {
        newUnresolved.push({ from: relPath, specifier: item.specifier, reason: null });
      }
    }

    for (const [to, agg] of edgeAgg.entries()) {
      newEdges.push({
        from: relPath,
        to,
        count: agg.count,
        ...(agg.allTypeOnly ? { typeOnly: true } : {}),
      });
    }
  }

  const mergedEdges = [
    ...baseGraph.edges.filter(e => !affectedSet.has(e.from) && !deletedSet.has(e.to)),
    ...newEdges,
  ].sort((a, b) => compareAscii(a.from, b.from) || compareAscii(a.to, b.to));

  const mergedUnresolved = [
    ...baseGraph.unresolved.filter(u => !affectedSet.has(u.from)),
    ...newUnresolved,
  ].sort((a, b) => compareAscii(a.from, b.from) || compareAscii(a.specifier, b.specifier));

  const mergedNodes = [...nodeMap.values()].sort((a, b) => compareAscii(a.path, b.path));

  return {
    ...baseGraph,
    nodes: mergedNodes,
    edges: mergedEdges,
    unresolved: mergedUnresolved,
  };
}
