/**
 * `@dsh-workbench/workbench-graph` 零 Token 疑似漂移账本（1-hop Suspect Notes）与阶段收口 Scribe 紧凑批组装（`<= 16 KiB`）。
 * 严禁按单次小改高频唤醒 Scribe；仅通过符号声明指纹预筛与 1 跳依赖传播记账，并在阶段收口 / Pre-PR / 积压阈值命中时组装受控批次。
 */

import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  PathBoundary,
  computeSymbolSignatureMapFromBytes,
  diffSymbolSignatureMaps,
  extractQuickFileImports,
  type FileSymbolSignatureMapResult,
  type ProjectFileGraphV1,
} from '@dsh-workbench/code-analysis';
import { parseAnchorString, type NoteKindV1 } from './codec.js';
import { computeBasisHashes, compareAscii, repoKeyFor, truncateUtf8 } from './note-helpers.js';
import {
  KNOWLEDGE_DENIED_PREFIXES,
  MAX_KNOWLEDGE_FILE_BYTES,
  MAX_SCRIBE_BATCH_BYTES,
  type GraphServiceHost,
  type IndexedNoteSummary,
  type ObservedDraftEntry,
  type ScribeInvalidationBatch,
  type ScribeInvalidationBatchOptions,
  type ScribeInvalidationTrigger,
  type SuspectLedgerReport,
  type SuspectNoteEntry,
  type SymbolSignatureDeltaItem,
} from './service-types.js';

const execFileAsync = promisify(execFile);
const HIGH_PRIORITY_KINDS = new Set<NoteKindV1>(['decision', 'flow', 'link']);

function sanitizeGitBaseRef(baseRef: string | undefined): string {
  const trimmed = baseRef?.trim() ?? '';
  if (trimmed && !trimmed.startsWith('-') && /^[A-Za-z0-9._/~^-]+$/.test(trimmed)) {
    return trimmed;
  }
  return 'HEAD';
}

function detectLangForQuickImports(relPath: string): 'typescript' | 'python' | null {
  const lower = relPath.toLowerCase();
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) return 'typescript';
  if (/\.(?:py|pyi)$/.test(lower)) return 'python';
  return null;
}

function resolveImportAgainstSet(
  lang: 'typescript' | 'python',
  fromFile: string,
  specifier: string,
  targetSet: ReadonlySet<string>,
): string | null {
  const fromDir = posix.dirname(fromFile);
  if (lang === 'typescript') {
    if (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..') {
      return null;
    }
    const raw = posix.normalize(posix.join(fromDir, specifier));
    if (targetSet.has(raw)) return raw;
    const stem = raw.replace(/\.(?:[cm]?js|jsx)$/i, '');
    const exts = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
    for (const ext of exts) {
      const candidate = `${stem}${ext}`;
      if (targetSet.has(candidate)) return candidate;
    }
    for (const ext of exts) {
      const candidate = `${stem}/index${ext}`;
      if (targetSet.has(candidate)) return candidate;
    }
    return null;
  }

  // Python relative & dotted imports
  const dotMatch = /^(\.+)(.*)$/.exec(specifier);
  if (dotMatch) {
    const dots = dotMatch[1]!.length;
    const modPath = dotMatch[2]!.replace(/\./g, '/');
    let baseDir = fromDir;
    for (let k = 1; k < dots; k += 1) {
      baseDir = posix.dirname(baseDir);
    }
    const rel = modPath ? posix.normalize(posix.join(baseDir, modPath)) : baseDir;
    for (const suffix of ['.py', '.pyi', '/__init__.py', '/__init__.pyi']) {
      const candidate = `${rel}${suffix}`;
      if (targetSet.has(candidate)) return candidate;
    }
    return null;
  }

  const modRel = specifier.replace(/\./g, '/');
  for (const suffix of ['.py', '.pyi', '/__init__.py', '/__init__.pyi']) {
    const exact = `${modRel}${suffix}`;
    if (targetSet.has(exact)) return exact;
    const tail = `/${exact}`;
    for (const cand of targetSet) {
      if (cand.endsWith(tail)) return cand;
    }
  }
  return null;
}

type GitRefReadResult =
  | { status: 'ok'; bytes: Buffer }
  | { status: 'absent' }
  | { status: 'error' };

async function readGitFileAtRef(
  scanRoot: string,
  ref: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<GitRefReadResult> {
  const cEnv = { ...process.env, LC_ALL: 'C' };
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['show', `${ref}:${relPath}`],
      { cwd: scanRoot, env: cEnv, encoding: 'buffer', timeout: 5000, maxBuffer: 2 * 1024 * 1024, signal },
    );
    return { status: 'ok', bytes: stdout };
  } catch (err) {
    const e = err as { code?: string; killed?: boolean; stderr?: Buffer | string };
    if (
      signal?.aborted
      || e?.killed === true
      || e?.code === 'ETIMEDOUT'
      || e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ) {
      return { status: 'error' };
    }
    try {
      const { stdout: treeOut } = await execFileAsync(
        'git',
        ['ls-tree', '--name-only', ref, '--', relPath],
        { cwd: scanRoot, env: cEnv, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, signal },
      );
      if (treeOut.trim() === '') {
        return { status: 'absent' };
      }
      return { status: 'error' };
    } catch {
      return { status: 'error' };
    }
  }
}

async function isInsideGitWorkTree(scanRoot: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd: scanRoot, encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024, signal },
    );
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function runSingleGitBatchChunk(
  scanRoot: string,
  ref: string,
  chunk: readonly string[],
  maxBatchBytes: number,
  signal?: AbortSignal,
): Promise<{ status: 'ok'; buffer: Buffer } | { status: 'overflow' | 'error' }> {
  return new Promise(resolveBatch => {
    const child = spawn('git', ['cat-file', '--batch'], {
      cwd: scanRoot,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const outChunks: Buffer[] = [];
    let totalBytes = 0;
    let overflowed = false;
    let settled = false;
    const finish = (val: { status: 'ok'; buffer: Buffer } | { status: 'overflow' | 'error' }): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolveBatch(val);
    };
    const onAbort = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish({ status: 'error' });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d: Buffer) => {
      totalBytes += d.length;
      if (totalBytes > maxBatchBytes) {
        overflowed = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish({ status: 'overflow' });
        return;
      }
      outChunks.push(d);
    });
    child.on('error', () => finish({ status: 'error' }));
    child.on('close', code => {
      if (overflowed) {
        finish({ status: 'overflow' });
        return;
      }
      if (code !== 0) {
        finish({ status: 'error' });
        return;
      }
      finish({ status: 'ok', buffer: Buffer.concat(outChunks) });
    });
    child.stdin.write(chunk.map(p => `${ref}:${p}\n`).join(''));
    child.stdin.end();
  });
}

async function readGitFilesAtRefBatch(
  scanRoot: string,
  ref: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
  maxBatchBytes = 64 * 1024 * 1024,
): Promise<{ blobs: Map<string, Buffer>; failedPaths: string[] }> {
  const blobs = new Map<string, Buffer>();
  const failedPaths: string[] = [];
  const INITIAL_CHUNK_SIZE = 50;

  const processChunk = async (chunk: readonly string[]): Promise<void> => {
    if (chunk.length === 0) return;
    signal?.throwIfAborted();
    const res = await runSingleGitBatchChunk(scanRoot, ref, chunk, maxBatchBytes, signal);
    if (res.status !== 'ok') {
      // 单批因含大文件超限或异常时自动二分拆批，防止大文件连带拖垮同批小已删文件的反向依赖解析。
      if (chunk.length > 1) {
        const mid = Math.ceil(chunk.length / 2);
        await processChunk(chunk.slice(0, mid));
        await processChunk(chunk.slice(mid));
        return;
      }
      failedPaths.push(chunk[0]!);
      return;
    }

    const batchBuf = res.buffer;
    let offset = 0;
    let idx = 0;
    while (offset < batchBuf.length && idx < chunk.length) {
      const nl = batchBuf.indexOf(10, offset);
      if (nl === -1) break;
      const header = batchBuf.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const specPath = chunk[idx]!;
      idx += 1;
      if (header.endsWith(' missing')) continue;
      const parts = header.split(' ');
      const type = parts[1];
      const size = Number(parts[parts.length - 1]);
      if (!Number.isFinite(size) || size < 0 || offset + size > batchBuf.length) {
        failedPaths.push(specPath);
        break;
      }
      if (type === 'blob' && size <= MAX_KNOWLEDGE_FILE_BYTES) {
        blobs.set(specPath, Buffer.from(batchBuf.subarray(offset, offset + size)));
      }
      offset += size + 1;
    }
    if (idx < chunk.length) {
      failedPaths.push(...chunk.slice(idx));
    }
  };

  for (let start = 0; start < relPaths.length; start += INITIAL_CHUNK_SIZE) {
    await processChunk(relPaths.slice(start, start + INITIAL_CHUNK_SIZE));
  }
  return { blobs, failedPaths };
}

async function detectBaselineDeletedNeighborEdges(
  scanRoot: string,
  boundary: PathBoundary | null,
  baseRef: string | undefined,
  noteAssociatedFiles: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ edges: Array<{ from: string; to: string }>; deletedCandidates: string[]; failed: boolean }> {
  if (noteAssociatedFiles.size === 0 || !boundary) return { edges: [], deletedCandidates: [], failed: false };
  const ref = sanitizeGitBaseRef(baseRef);
  let deletedPaths: string[] = [];
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['diff', '-z', '--no-renames', '--name-only', '--diff-filter=D', ref],
      { cwd: scanRoot, timeout: 5000, maxBuffer: 8 * 1024 * 1024, signal },
    );
    deletedPaths = stdout
      .split('\0')
      .map(s => s.replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(p => Boolean(p) && boundary.isAllowedPath(p));
  } catch {
    return {
      edges: [],
      deletedCandidates: [],
      failed: await isInsideGitWorkTree(scanRoot, signal),
    };
  }
  if (deletedPaths.length === 0) return { edges: [], deletedCandidates: [], failed: false };

  const deletedSet = new Set(deletedPaths);
  const edges: Array<{ from: string; to: string }> = [];
  const seenEdgeKeys = new Set<string>();
  const candidateSet = new Set<string>();
  const pushEdge = (from: string, to: string, candidate: string): void => {
    const key = `${from}\0${to}`;
    if (!seenEdgeKeys.has(key)) {
      seenEdgeKeys.add(key);
      edges.push({ from, to });
    }
    candidateSet.add(candidate);
  };

  for (const notedFile of noteAssociatedFiles) {
    signal?.throwIfAborted();
    if (!boundary.isAllowedPath(notedFile)) continue;
    const lang = detectLangForQuickImports(notedFile);
    if (!lang) continue;

    // 1) 优先从基准 `<ref>` 提取消费方旧导入边（防止同步删除依赖并移除导入后旧边彻底消失）。
    const baseRead = await readGitFileAtRef(scanRoot, ref, notedFile, signal);
    if (baseRead.status === 'ok') {
      try {
        const baseSpecs = extractQuickFileImports(lang, notedFile, baseRead.bytes);
        for (const spec of baseSpecs) {
          const hit = resolveImportAgainstSet(lang, notedFile, spec.specifier, deletedSet);
          if (hit) pushEdge(notedFile, hit, hit);
        }
      } catch {
        // 忽略单文件解析异常，保留后续 live 读取。
      }
    }

    // 2) 再经由 PathBoundary 安全读取工作树实时版本补齐新建/未提交边。
    try {
      const liveBuf = await boundary.readRaw(notedFile, MAX_KNOWLEDGE_FILE_BYTES);
      const liveBytes = new Uint8Array(liveBuf.buffer, liveBuf.byteOffset, liveBuf.byteLength);
      const liveSpecs = extractQuickFileImports(lang, notedFile, liveBytes);
      for (const spec of liveSpecs) {
        const hit = resolveImportAgainstSet(lang, notedFile, spec.specifier, deletedSet);
        if (hit) pushEdge(notedFile, hit, hit);
      }
    } catch {
      // 文件缺失、越界或超出大小上限时保守忽略。
    }
  }

  // 使用可二分拆批的 git cat-file 扫描全部已删文件（不再截断前 200 项，也不因单个超大文件丢弃同批小文件）。
  const candidateDeleted = deletedPaths.filter(
    delPath => boundary.isAllowedPath(delPath) && detectLangForQuickImports(delPath) !== null,
  );
  let batchFailed = false;
  if (candidateDeleted.length > 0) {
    const batchRes = await readGitFilesAtRefBatch(scanRoot, ref, candidateDeleted, signal);
    batchFailed = batchRes.failedPaths.length > 0;
    for (const delPath of candidateDeleted) {
      signal?.throwIfAborted();
      const lang = detectLangForQuickImports(delPath);
      const blob = batchRes.blobs.get(delPath);
      if (!lang || !blob) continue;
      try {
        const specs = extractQuickFileImports(lang, delPath, blob);
        for (const spec of specs) {
          const hit = resolveImportAgainstSet(lang, delPath, spec.specifier, noteAssociatedFiles);
          if (hit && boundary.isAllowedPath(hit)) {
            pushEdge(delPath, hit, delPath);
          }
        }
      } catch {
        // 忽略已删文件解析异常。
      }
    }
  }

  return { edges, deletedCandidates: [...candidateSet].sort(compareAscii), failed: batchFailed };
}

async function detectDirtyNeighborSignatureDeltas(
  realRoot: string,
  boundary: PathBoundary | null,
  candidates: readonly string[],
  getLiveSymbolMap: (relPath: string) => Promise<FileSymbolSignatureMapResult | null>,
  baseRef?: string,
  signal?: AbortSignal,
): Promise<SymbolSignatureDeltaItem[]> {
  const allowedCandidates = boundary
    ? candidates.filter(p => boundary.isAllowedPath(p))
    : candidates;
  if (allowedCandidates.length === 0) return [];
  const ref = sanitizeGitBaseRef(baseRef);
  const dirtySet = new Set<string>();
  try {
    // 1) 检出相对基准 `ref` 的已提交/已暂存/工作区变更与删除文件。
    const { stdout } = await execFileAsync(
      'git',
      ['diff', '-z', '--no-renames', '--name-only', ref, '--', ...allowedCandidates],
      { cwd: realRoot, timeout: 5000, maxBuffer: 512 * 1024, signal },
    );
    for (const s of stdout.split('\0')) {
      const norm = s.replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm && (!boundary || boundary.isAllowedPath(norm))) {
        dirtySet.add(norm);
      }
    }
  } catch {
    if (await isInsideGitWorkTree(realRoot, signal)) {
      // Git 仓库内枚举失败时 Fail-Closed 对候选邻接文件保守标疑，避免将未知异常误判为干净。
      return allowedCandidates.map(filePath => ({
        filePath,
        added: [],
        removed: [],
        modified: ['*'],
      }));
    }
    return [];
  }
  try {
    // 2) 同步纳入尚未暂存的新增未跟踪文件（`?? <path>`），确保新建导入方触发双向 1-hop 唤醒。
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...allowedCandidates],
      { cwd: realRoot, timeout: 5000, maxBuffer: 512 * 1024, signal },
    );
    for (const rec of statusOut.split('\0')) {
      if (rec.startsWith('?? ')) {
        const norm = rec.slice(3).replace(/\\/g, '/').replace(/^\.\//, '');
        if (norm && (!boundary || boundary.isAllowedPath(norm))) {
          dirtySet.add(norm);
        }
      }
    }
  } catch {
    // status 辅助补充失败时不阻断 diff 已有候选。
  }
  if (dirtySet.size === 0) return [];

  const deltas: SymbolSignatureDeltaItem[] = [];
  for (const relPath of [...dirtySet].sort(compareAscii)) {
    signal?.throwIfAborted();
    if (boundary && !boundary.isAllowedPath(relPath)) continue;
    const headRead = await readGitFileAtRef(realRoot, ref, relPath, signal);
    const liveSym = await getLiveSymbolMap(relPath);

    if (headRead.status === 'error') {
      // 基线读取遇超时/超限等异常时 Fail-Closed 保守标疑，绝不按无变化吞掉。
      deltas.push({
        filePath: relPath,
        added: [],
        removed: [],
        modified: ['*'],
      });
      continue;
    }

    if (headRead.status === 'absent') {
      // 基线确认不存在（本轮新增邻接文件）：以空符号表 `{}` 对照实时导出签名报告 added。
      if (liveSym?.status === 'ready') {
        const added = Object.keys(liveSym.byName).sort(compareAscii);
        deltas.push({
          filePath: relPath,
          added: added.length > 0 ? added : ['*'],
          removed: [],
          modified: [],
        });
      } else if (liveSym?.status !== 'missing') {
        deltas.push({
          filePath: relPath,
          added: ['*'],
          removed: [],
          modified: [],
        });
      }
      continue;
    }

    const headSym = computeSymbolSignatureMapFromBytes(relPath, headRead.bytes);
    if (liveSym?.status === 'missing') {
      const removed = headSym.status === 'ready' ? Object.keys(headSym.byName).sort(compareAscii) : [];
      deltas.push({
        filePath: relPath,
        added: [],
        removed: removed.length > 0 ? removed : ['*'],
        modified: [],
      });
      continue;
    }
    if (headSym.status === 'ready' && liveSym?.status === 'ready') {
      const diff = diffSymbolSignatureMaps(headSym.byName, liveSym.byName);
      if (diff.changed) {
        deltas.push({
          filePath: relPath,
          added: diff.added,
          removed: diff.removed,
          modified: diff.modified,
        });
      }
      continue;
    }
    // 对已相对基线改动但回退为 unsupported（如改成 `export =`）或无法比较的邻接依赖保守标疑，绝不静默漏报。
    deltas.push({
      filePath: relPath,
      added: [],
      removed: [],
      modified: ['*'],
    });
  }
  return deltas;
}

export interface DetectSuspectNotesOptions {
  readonly lineRef?: string;
  /** 可选 Git 基准引用或提交 OID（默认 `HEAD`）。 */
  readonly baseRef?: string;
  /** 可选外部传入的声明签名变化摘要（当破坏文件本身尚无 0-hop 笔记锚定时仍可向 1-hop 依赖方传播）。 */
  readonly extraSymbolDeltas?: readonly SymbolSignatureDeltaItem[];
  /** 可选实际源码与 Git 状态扫描目录（如 Pre-PR 未合入前的 Worker worktree 路径）。 */
  readonly scanWorkspaceRoot?: string;
}

function collectNoteAssociatedPaths(note: IndexedNoteSummary): string[] {
  const paths = new Set<string>(note.basisFiles);
  if (note.anchor?.kind === 'file') {
    paths.add(note.anchor.path);
  }
  for (const rawExtra of note.extraAnchors) {
    const parsed = parseAnchorString(rawExtra);
    if (parsed?.kind === 'file') {
      paths.add(parsed.path);
    }
  }
  return [...paths].sort(compareAscii);
}

/**
 * 确定性 0-hop + 1-hop 疑似漂移账本检测（零 LLM Token）：
 * 1. 基于 `basisHashes` + `basisSymbolDigests` 区分“纯实现内部改动（降级不标脏）”与“公开导出签名破坏变更”；
 * 2. 沿 `ProjectFileGraphV1` 从破坏变更文件严格向外传播 **1 跳**（直接导入方 & 直接依赖方，绝不扩散 2 跳）；
 * 3. 同步盘点一线 Worker 节点内写入的未核验 `observed` 草稿。
 */
export async function runDetectSuspectNotes(
  host: GraphServiceHost,
  workspaceRoot: string,
  opts: DetectSuspectNotesOptions = {},
  signal?: AbortSignal,
): Promise<SuspectLedgerReport> {
  const realRoot = await realpath(resolve(workspaceRoot));
  const scanRoot = opts.scanWorkspaceRoot ? await realpath(resolve(opts.scanWorkspaceRoot)) : realRoot;
  const repoKey = repoKeyFor(realRoot);
  const lineRef = opts.lineRef ?? host.defaultLineRef;

  const notes = host.listIndexedNotes(repoKey, lineRef);
  const allCheckedPaths = new Set<string>();
  const noteAssociatedFiles = new Set<string>();
  for (const note of notes) {
    for (const p of collectNoteAssociatedPaths(note)) {
      allCheckedPaths.add(p);
      noteAssociatedFiles.add(p);
    }
  }

  const liveBasis = await computeBasisHashes(scanRoot, [...allCheckedPaths]);
  const missingSet = new Set(liveBasis.missing);
  const accessErrorSet = new Set(liveBasis.errors.map(e => e.path));
  const codeAnalysis = host.getCodeAnalysis();
  const liveSigCache = new Map<string, FileSymbolSignatureMapResult>();
  const getLiveSymbolMap = async (relPath: string): Promise<FileSymbolSignatureMapResult | null> => {
    if (typeof codeAnalysis.computeSymbolSignatureMap !== 'function') return null;
    if (liveSigCache.has(relPath)) return liveSigCache.get(relPath)!;
    try {
      const res = await codeAnalysis.computeSymbolSignatureMap(scanRoot, relPath, signal);
      liveSigCache.set(relPath, res);
      return res;
    } catch {
      return null;
    }
  };

  const deltasByFile = new Map<string, SymbolSignatureDeltaItem>();
  for (const ext of opts.extraSymbolDeltas ?? []) {
    deltasByFile.set(ext.filePath, ext);
  }

  const directSuspects = new Map<string, SuspectNoteEntry>();
  const implOnlyNoteIds = new Set<string>();
  const observedDrafts: ObservedDraftEntry[] = [];

  for (const note of notes) {
    signal?.throwIfAborted();
    if (note.trustState === 'observed') {
      observedDrafts.push({
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
        ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
      });
    }

    const brokenAnchorPaths: string[] = [];
    if (note.anchor?.kind === 'file' && missingSet.has(note.anchor.path)) {
      brokenAnchorPaths.push(note.anchor.path);
    }
    for (const rawExtra of note.extraAnchors) {
      const parsedExtra = parseAnchorString(rawExtra);
      if (parsedExtra?.kind === 'file' && missingSet.has(parsedExtra.path) && !brokenAnchorPaths.includes(parsedExtra.path)) {
        brokenAnchorPaths.push(parsedExtra.path);
      }
    }

    const missingPaths: string[] = [];
    const unbaselinedPaths: string[] = [];
    const breakingSigPaths: string[] = [];
    const plainChangedPaths: string[] = [];
    const implOnlyPaths: string[] = [];
    let matchedDelta: SymbolSignatureDeltaItem | undefined;

    for (const bp of note.basisFiles) {
      if (missingSet.has(bp)) {
        missingPaths.push(bp);
        continue;
      }
      const expected = note.basisHashes[bp];
      const actual = liveBasis.hashes[bp];
      if (typeof expected !== 'string') {
        unbaselinedPaths.push(bp);
        continue;
      }
      if (accessErrorSet.has(bp) || actual === undefined) {
        // basis 文件读取受阻/超限或访问失败时 Fail-Closed 保守标疑，严禁静默当成未变化放行。
        plainChangedPaths.push(bp);
        continue;
      }
      if (actual === expected) {
        continue;
      }

      const baselineSyms = note.basisSymbolDigests?.[bp];
      if (baselineSyms && Object.keys(baselineSyms).length > 0) {
        const liveSymRes = await getLiveSymbolMap(bp);
        if (liveSymRes?.status === 'ready') {
          const diff = diffSymbolSignatureMaps(baselineSyms, liveSymRes.byName);
          if (!diff.changed) {
            if (note.basisPolicy === 'export-contract') {
              implOnlyPaths.push(bp);
              continue;
            }
            plainChangedPaths.push(bp);
            continue;
          }
          const delta: SymbolSignatureDeltaItem = {
            filePath: bp,
            added: diff.added,
            removed: diff.removed,
            modified: diff.modified,
          };
          deltasByFile.set(bp, delta);
          matchedDelta ??= delta;
          breakingSigPaths.push(bp);
          continue;
        }
      }
      plainChangedPaths.push(bp);
    }

    if (brokenAnchorPaths.length > 0) {
      directSuspects.set(note.noteId, {
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.trustState ? { trustState: note.trustState } : {}),
        hopDistance: 0,
        reason: 'broken_anchor',
        changedPaths: brokenAnchorPaths,
      });
    } else if (missingPaths.length > 0) {
      directSuspects.set(note.noteId, {
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.trustState ? { trustState: note.trustState } : {}),
        hopDistance: 0,
        reason: 'basis_missing',
        changedPaths: missingPaths,
      });
    } else if (breakingSigPaths.length > 0) {
      directSuspects.set(note.noteId, {
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.trustState ? { trustState: note.trustState } : {}),
        hopDistance: 0,
        reason: 'direct_signature_change',
        changedPaths: breakingSigPaths,
        ...(matchedDelta ? { symbolDelta: matchedDelta } : {}),
      });
    } else if (plainChangedPaths.length > 0 || note.verifyReasons.includes('basis_changed')) {
      directSuspects.set(note.noteId, {
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.trustState ? { trustState: note.trustState } : {}),
        hopDistance: 0,
        reason: 'basis_changed',
        changedPaths: plainChangedPaths,
      });
    } else if (unbaselinedPaths.length > 0) {
      directSuspects.set(note.noteId, {
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        anchorStr: note.anchorStr,
        conclusion: note.conclusion,
        ...(note.trustState ? { trustState: note.trustState } : {}),
        hopDistance: 0,
        reason: 'basis_unbaselined',
        changedPaths: unbaselinedPaths,
      });
    } else if (implOnlyPaths.length > 0 || (note.implOnlyChangedPaths?.length ?? 0) > 0) {
      implOnlyNoteIds.add(note.noteId);
    }
  }

  // 借助缓存静态文件图与基线删文件边：即使上游被依赖文件无 0-hop 笔记、被删除或降级为 `export =`，仍计入 deltasByFile 并严格传播 1 跳。
  const oneHopSuspects: SuspectNoteEntry[] = [];
  if (notes.length > 0) {
    let fileGraph: ProjectFileGraphV1 | null = null;
    try {
      const fgRes = await codeAnalysis.captureFileGraph(scanRoot, {}, signal);
      if (fgRes.status === 'ready') {
        fileGraph = fgRes.value;
      }
    } catch {
      fileGraph = null;
    }

    let scanBoundary: PathBoundary | null = null;
    try {
      scanBoundary = await PathBoundary.create(scanRoot, {
        deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
        maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
      });
    } catch {
      scanBoundary = null;
    }

    const baselineDeleted = await detectBaselineDeletedNeighborEdges(
      scanRoot,
      scanBoundary,
      opts.baseRef,
      noteAssociatedFiles,
      signal,
    );
    const effectiveEdges: Array<{ from: string; to: string }> = [
      ...(fileGraph?.edges ?? []),
      ...baselineDeleted.edges,
    ];

    if (effectiveEdges.length > 0 || baselineDeleted.deletedCandidates.length > 0) {
      // 1) 找出与既有笔记直接相邻且尚未产出签名 delta 的 1-hop 邻居文件，独立于单条笔记核验时间对照 baseRef 检查阶段签名变化。
      const unbaselinedNeighbors = new Set<string>(baselineDeleted.deletedCandidates);
      for (const edge of effectiveEdges) {
        if (edge.from === edge.to) continue;
        if (noteAssociatedFiles.has(edge.from) && !deltasByFile.has(edge.to)) {
          unbaselinedNeighbors.add(edge.to);
        }
        if (noteAssociatedFiles.has(edge.to) && !deltasByFile.has(edge.from)) {
          unbaselinedNeighbors.add(edge.from);
        }
      }
      if (unbaselinedNeighbors.size > 0) {
        const neighborDeltas = await detectDirtyNeighborSignatureDeltas(
          scanRoot,
          scanBoundary,
          [...unbaselinedNeighbors].sort(compareAscii),
          getLiveSymbolMap,
          opts.baseRef,
          signal,
        );
        for (const d of neighborDeltas) {
          if (!deltasByFile.has(d.filePath)) {
            deltasByFile.set(d.filePath, d);
          }
        }
      }

      if (deltasByFile.size > 0 && effectiveEdges.length > 0) {
        // 2) 记录每个 1-hop 邻接文件被哪个签名破坏文件触及（允许均有 delta 的相邻文件互相传播，由后续 directSuspects 去重且不继续展开 2-hop）。
        const oneHopSourcesByFile = new Map<string, { fromFile: string; delta: SymbolSignatureDeltaItem }>();
        for (const edge of effectiveEdges) {
          if (edge.from === edge.to) continue;
          const deltaFrom = deltasByFile.get(edge.to);
          if (deltaFrom && !oneHopSourcesByFile.has(edge.from)) {
            oneHopSourcesByFile.set(edge.from, { fromFile: edge.to, delta: deltaFrom });
          }
          const deltaTo = deltasByFile.get(edge.from);
          if (deltaTo && !oneHopSourcesByFile.has(edge.to)) {
            oneHopSourcesByFile.set(edge.to, { fromFile: edge.from, delta: deltaTo });
          }
        }

        if (oneHopSourcesByFile.size > 0) {
          for (const note of notes) {
            if (directSuspects.has(note.noteId)) continue;
            const touchedPaths = collectNoteAssociatedPaths(note);
            for (const tp of touchedPaths) {
              const hit = oneHopSourcesByFile.get(tp);
              if (!hit) continue;
              oneHopSuspects.push({
                noteId: note.noteId,
                path: note.path,
                kind: note.kind,
                anchorStr: note.anchorStr,
                conclusion: note.conclusion,
                ...(note.trustState ? { trustState: note.trustState } : {}),
                hopDistance: 1,
                reason: 'one_hop_dependency_signature_change',
                changedPaths: [tp],
                propagatedFrom: hit.fromFile,
                symbolDelta: hit.delta,
              });
              break;
            }
          }
        }
      }
    }

    if (baselineDeleted.failed) {
      // Git 已删文件扫描超时/超限失败时 Fail-Closed 保守标疑（无法确认已删消费方旧依赖边时绝不静默漏报）。
      const alreadySuspect = new Set<string>([
        ...directSuspects.keys(),
        ...oneHopSuspects.map(s => s.noteId),
      ]);
      for (const note of notes) {
        if (alreadySuspect.has(note.noteId)) continue;
        const touchedPaths = collectNoteAssociatedPaths(note);
        if (touchedPaths.length === 0) continue;
        oneHopSuspects.push({
          noteId: note.noteId,
          path: note.path,
          kind: note.kind,
          anchorStr: note.anchorStr,
          conclusion: note.conclusion,
          ...(note.trustState ? { trustState: note.trustState } : {}),
          hopDistance: 1,
          reason: 'one_hop_dependency_signature_change',
          changedPaths: touchedPaths,
          propagatedFrom: '<git-deleted-scan-failed>',
        });
      }
    }
  }

  const suspectNotes = [...directSuspects.values(), ...oneHopSuspects].sort((a, b) => {
    const score = (e: SuspectNoteEntry): number => {
      if (e.reason === 'basis_missing' || e.reason === 'broken_anchor') return 0;
      if (e.hopDistance === 0 && HIGH_PRIORITY_KINDS.has(e.kind)) return 1;
      if (e.hopDistance === 0 && e.reason === 'direct_signature_change') return 2;
      if (e.hopDistance === 0) return 3;
      if (HIGH_PRIORITY_KINDS.has(e.kind)) return 4;
      return 5;
    };
    return score(a) - score(b) || compareAscii(a.noteId, b.noteId);
  });

  observedDrafts.sort((a, b) => compareAscii(a.noteId, b.noteId));
  const symbolSignatureDeltas = [...deltasByFile.values()].sort((a, b) => compareAscii(a.filePath, b.filePath));

  return {
    repoKey,
    lineRef,
    symbolSignatureDeltas,
    suspectNotes,
    oneHopSuspectCount: oneHopSuspects.length,
    observedDrafts,
    implOnlyNoteCount: implOnlyNoteIds.size,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * 为 Scribe 构建严格 `<= 16 KiB` 的紧凑批整理上下文，并判定低噪音收敛唤醒条件：
 * 仅在阶段收口 / Pre-PR / 积压超限 / P0 破坏时返回 `shouldWakeScribe: true`；纯实现改动不唤醒 Scribe。
 */
export async function runBuildScribeInvalidationBatch(
  host: GraphServiceHost,
  workspaceRoot: string,
  opts: ScribeInvalidationBatchOptions = {},
  signal?: AbortSignal,
): Promise<ScribeInvalidationBatch> {
  const trigger: ScribeInvalidationTrigger = opts.trigger ?? 'phase_completed';
  const rawMaxBytes = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes)
    ? opts.maxBytes
    : MAX_SCRIBE_BATCH_BYTES;
  const maxBytes = Math.min(Math.max(1024, Math.floor(rawMaxBytes)), MAX_SCRIBE_BATCH_BYTES);
  const rawSuspectThresh = typeof opts.suspectThreshold === 'number' && Number.isFinite(opts.suspectThreshold)
    ? opts.suspectThreshold
    : 5;
  const rawObservedThresh = typeof opts.observedThreshold === 'number' && Number.isFinite(opts.observedThreshold)
    ? opts.observedThreshold
    : 16;
  const suspectThreshold = Math.max(1, Math.floor(rawSuspectThresh));
  const observedThreshold = Math.max(1, Math.floor(rawObservedThresh));

  const ledger = await runDetectSuspectNotes(host, workspaceRoot, {
    ...(opts.lineRef ? { lineRef: opts.lineRef } : {}),
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
    ...(opts.extraSymbolDeltas ? { extraSymbolDeltas: opts.extraSymbolDeltas } : {}),
    ...(opts.scanWorkspaceRoot ? { scanWorkspaceRoot: opts.scanWorkspaceRoot } : {}),
  }, signal);

  const staleRows = host.listStaleRows(ledger.repoKey, ledger.lineRef);
  const decodeOrP0Exists =
    staleRows.some(r => r.verifyReason === 'decode_error' || r.verifyReason === 'basis_missing')
    || ledger.suspectNotes.some(n => n.reason === 'broken_anchor' || n.reason === 'basis_missing');
  const highPrioritySuspectCount = ledger.suspectNotes.filter(n => HIGH_PRIORITY_KINDS.has(n.kind)).length;

  let shouldWakeScribe = false;
  let reason = '无需要 Scribe 介入的签名漂移或待核验草稿';

  if (trigger === 'phase_completed' || trigger === 'epic_completed' || trigger === 'pre_pr' || trigger === 'manual') {
    if (decodeOrP0Exists || ledger.suspectNotes.length > 0 || ledger.observedDrafts.length > 0) {
      shouldWakeScribe = true;
      reason = `${trigger} 收敛点存在 ${ledger.suspectNotes.length} 条疑似漂移笔记（含 1-hop ${ledger.oneHopSuspectCount} 条）与 ${ledger.observedDrafts.length} 条 observed 草稿`;
    } else if (ledger.implOnlyNoteCount > 0) {
      reason = `仅存在 ${ledger.implOnlyNoteCount} 条纯实现改动降级笔记，声明签名未变，跳过 Scribe 唤醒`;
    }
  } else {
    // backlog_threshold / p0_contract_break
    if (
      decodeOrP0Exists
      || highPrioritySuspectCount >= 1
      || ledger.suspectNotes.length >= suspectThreshold
      || ledger.observedDrafts.length >= observedThreshold
    ) {
      shouldWakeScribe = true;
      reason = `命中积压/高危阈值（highPriority=${highPrioritySuspectCount}, suspect=${ledger.suspectNotes.length}/${suspectThreshold}, observed=${ledger.observedDrafts.length}/${observedThreshold}）`;
    } else if (ledger.implOnlyNoteCount > 0) {
      reason = `仅存在 ${ledger.implOnlyNoteCount} 条纯实现改动且未达积压阈值，保持零 Token 常驻记账`;
    }
  }

  const headerLines = [
    `## Scribe 阶段收口批整理清单 (${trigger})`,
    `- 状态: ${shouldWakeScribe ? '建议拉起 Scribe 一次性批核验' : '干净/纯实现改动降级，无需唤醒 Scribe'}`,
    `- 触发说明: ${reason}`,
    `- 统计: 签名变更文件=${ledger.symbolSignatureDeltas.length} · Suspect=${ledger.suspectNotes.length}（1-hop=${ledger.oneHopSuspectCount}）· Observed=${ledger.observedDrafts.length} · 免疫实现改动=${ledger.implOnlyNoteCount}`,
    ...(opts.epicId ? [`- Epic: \`${opts.epicId}\`${opts.phaseId ? ` · Phase: \`${opts.phaseId}\`` : ''}`] : []),
    '',
    '### 批处理整理动作约束',
    '- 结论仍成立 → `graph_maintain(verify_note)` 刷新基线并转 `verified`；',
    '- 契约/行为变化 → `note_record` 修订并建立 `supersedes` 链路；',
    '- 职责消亡 → `graph_maintain(archive_note)` 归档；结构膨胀时按需 `deepen_architecture`。',
    '',
  ];

  const baseText = headerLines.join('\n');
  let promptText = truncateUtf8(baseText, maxBytes).text;
  let truncated = Buffer.byteLength(baseText, 'utf8') > maxBytes;
  const includedDeltas: SymbolSignatureDeltaItem[] = [];
  const includedSuspects: SuspectNoteEntry[] = [];
  const includedDrafts: ObservedDraftEntry[] = [];

  const tryAppendSection = (heading: string, lines: readonly { text: string; onInclude: () => void }[]): void => {
    if (truncated || lines.length === 0) return;
    const notice = '\n...(truncated to <= 16 KiB Scribe batch budget)';
    const noticeBytes = Buffer.byteLength(notice, 'utf8');
    const secHead = `\n${heading}\n`;
    if (Buffer.byteLength(promptText + secHead, 'utf8') + noticeBytes > maxBytes) {
      truncated = true;
      return;
    }
    let nextText = promptText + secHead;
    for (const item of lines) {
      const candidate = `${nextText}${item.text}\n`;
      if (Buffer.byteLength(candidate, 'utf8') + noticeBytes > maxBytes) {
        truncated = true;
        break;
      }
      nextText = candidate;
      item.onInclude();
    }
    promptText = nextText;
  };

  tryAppendSection(
    '### 1. 公开声明签名破坏变更',
    ledger.symbolSignatureDeltas.map(d => {
      const parts = [
        ...(d.added.length > 0 ? [`+ [${d.added.join(', ')}]`] : []),
        ...(d.modified.length > 0 ? [`~ [${d.modified.join(', ')}]`] : []),
        ...(d.removed.length > 0 ? [`- [${d.removed.join(', ')}]`] : []),
      ].join(' ');
      return {
        text: `- \`${d.filePath}\`: ${parts || 'export surface changed'}`,
        onInclude: () => includedDeltas.push(d),
      };
    }),
  );

  tryAppendSection(
    '### 2. Suspect Notes（0-hop 直达 + 1-hop 依赖传播）',
    ledger.suspectNotes.map(n => {
      const hopLabel = n.hopDistance === 1 && n.propagatedFrom
        ? `1-hop <- \`${n.propagatedFrom}\``
        : `0-hop (${n.reason})`;
      return {
        text: `- [${n.kind}] \`${n.noteId}\` (\`${n.anchorStr}\`, ${hopLabel}): ${n.conclusion}`,
        onInclude: () => includedSuspects.push(n),
      };
    }),
  );

  tryAppendSection(
    '### 3. 待核验一线 Observed 草稿',
    ledger.observedDrafts.map(d => ({
      text: `- [${d.kind}] \`${d.noteId}\` (\`${d.anchorStr}\`): ${d.conclusion}`,
      onInclude: () => includedDrafts.push(d),
    })),
  );

  if (truncated) {
    const notice = '\n...(truncated to <= 16 KiB Scribe batch budget)';
    if (Buffer.byteLength(promptText + notice, 'utf8') <= maxBytes) {
      promptText = `${promptText}${notice}`;
    } else {
      promptText = truncateUtf8(promptText, maxBytes, notice).text;
    }
  }

  return {
    trigger,
    shouldWakeScribe,
    reason,
    lineRef: ledger.lineRef,
    ...(opts.phaseId ? { phaseId: opts.phaseId } : {}),
    ...(opts.epicId ? { epicId: opts.epicId } : {}),
    totalBytes: Buffer.byteLength(promptText, 'utf8'),
    maxBytes,
    truncated,
    totalDeltaCount: ledger.symbolSignatureDeltas.length,
    totalSuspectCount: ledger.suspectNotes.length,
    totalObservedCount: ledger.observedDrafts.length,
    symbolSignatureDeltas: includedDeltas,
    suspectNotes: includedSuspects,
    observedDrafts: includedDrafts,
    promptText,
    createdAt: new Date().toISOString(),
  };
}
