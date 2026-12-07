/**
 * `@dsh-workbench/workbench-graph` Worktree 叠加层投影、零 Token 碰撞雷达与共享契约操作。
 * 严格复用 `workbench_knowledge_files`（`schema v3` 6 表约束），严禁向主工作区磁盘 `.workbench/` 写入临时叠加层文件。
 */

import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { gitBlobId, type ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import { isSafeNoteIdSegment } from './codec.js';
import { pathOwnershipOf } from './formal-diff.js';
import { compareAscii, readGitHeadOid, repoKeyFor, unicodeCaseFold } from './note-helpers.js';
import {
  captureWorkspaceSnapshotWindow,
  persistObservedFileGraphSnapshot,
} from './knowledge-store-ops.js';
import {
  CURRENT_CODEC_REV,
  type GraphServiceHost,
  type OverlayCollisionItem,
  type OverlayCollisionKind,
  type OverlayCollisionReport,
  type SharedContractNoteInput,
  type SharedContractNoteRecord,
  type WorktreeOverlayInput,
  type WorktreeOverlayRecord,
  type WorktreeOverlaySymbolTouch,
} from './service-types.js';

export type {
  OverlayCollisionItem,
  OverlayCollisionKind,
  OverlayCollisionReport,
  SharedContractNoteInput,
  SharedContractNoteRecord,
  WorktreeOverlayInput,
  WorktreeOverlayRecord,
  WorktreeOverlaySymbolTouch,
} from './service-types.js';

/** SQLite `workbench_knowledge_files` 中 Worktree 叠加层状态行的虚拟路径标识。 */
export const OVERLAY_STATE_PATH = '.workbench/overlay/state.json';

/** SQLite `workbench_knowledge_files` 中共享契约笔记的虚拟路径前缀。 */
export const OVERLAY_CONTRACTS_PREFIX = '.workbench/overlay/contracts/';

function safeRealpathSync(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function safeRealpathAsync(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function normalizeRelPath(raw: string): string | null {
  const replaced = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!replaced || replaced === '..' || replaced.startsWith('../')) return null;
  if (replaced === '.') return '.';
  const normalized = posix.normalize(replaced);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

function normalizeRelPaths(paths?: readonly string[]): string[] {
  if (!paths || paths.length === 0) return [];
  const unique = new Set<string>();
  for (const item of paths) {
    if (typeof item !== 'string') continue;
    const norm = normalizeRelPath(item);
    if (norm) unique.add(norm);
  }
  return [...unique].sort(compareAscii);
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === '.' || b === '.') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function narrowerPath(a: string, b: string): string {
  if (a === '.') return b;
  if (b === '.') return a;
  if (a === b) return a;
  if (a.startsWith(`${b}/`)) return a;
  if (b.startsWith(`${a}/`)) return b;
  return a.length >= b.length ? a : b;
}

function resolveFilesToInspect(
  changedPaths: readonly string[],
  claimPaths: readonly string[],
  fileGraph: ProjectFileGraphV1 | null,
): string[] {
  if (changedPaths.length > 0) {
    return [...changedPaths];
  }
  if (claimPaths.length === 0) {
    return [];
  }
  const collected = new Set<string>();
  const graphNodes = fileGraph?.nodes ?? [];
  for (const claim of claimPaths) {
    let matchedNode = false;
    for (const node of graphNodes) {
      if (claim === '.' || node.path === claim || node.path.startsWith(`${claim}/`)) {
        collected.add(node.path);
        matchedNode = true;
      }
    }
    if (!matchedNode && claim !== '.') {
      collected.add(claim);
    }
  }
  return [...collected].sort(compareAscii);
}

function parseOverlayRecord(rawJson: string): WorktreeOverlayRecord | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<WorktreeOverlayRecord>;
    if (typeof rec.repoKey !== 'string' || typeof rec.lineRef !== 'string' || typeof rec.worktreePath !== 'string') {
      return null;
    }
    return {
      repoKey: rec.repoKey,
      lineRef: rec.lineRef,
      worktreePath: rec.worktreePath,
      ...(typeof rec.epicId === 'string' && rec.epicId.length > 0 ? { epicId: rec.epicId } : {}),
      ...(typeof rec.nodeId === 'string' && rec.nodeId.length > 0 ? { nodeId: rec.nodeId } : {}),
      ...(typeof rec.moduleId === 'string' && rec.moduleId.length > 0 ? { moduleId: rec.moduleId } : {}),
      claimPaths: Array.isArray(rec.claimPaths) ? rec.claimPaths : [],
      changedPaths: Array.isArray(rec.changedPaths) ? rec.changedPaths : [],
      deletedPaths: Array.isArray(rec.deletedPaths) ? rec.deletedPaths : [],
      touchedSymbols: Array.isArray(rec.touchedSymbols) ? rec.touchedSymbols : [],
      crossModuleImports: Array.isArray(rec.crossModuleImports) ? rec.crossModuleImports : [],
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    };
  } catch {
    return null;
  }
}

function parseSharedContractRecord(rawJson: string): SharedContractNoteRecord | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<SharedContractNoteRecord>;
    if (
      typeof rec.contractId !== 'string'
      || typeof rec.lineRef !== 'string'
      || typeof rec.moduleId !== 'string'
      || typeof rec.summary !== 'string'
      || rec.summary.trim().length === 0
      || typeof rec.version !== 'number'
    ) {
      return null;
    }
    return {
      contractId: rec.contractId,
      ...(typeof rec.epicId === 'string' && rec.epicId.length > 0 ? { epicId: rec.epicId } : {}),
      lineRef: rec.lineRef,
      moduleId: rec.moduleId,
      summary: rec.summary,
      paths: Array.isArray(rec.paths) ? rec.paths : [],
      version: rec.version,
      ...(typeof rec.authorRole === 'string' && rec.authorRole.length > 0 ? { authorRole: rec.authorRole } : {}),
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    };
  } catch {
    return null;
  }
}

function overlayPayloadWithoutTimestamp(record: Omit<WorktreeOverlayRecord, 'updatedAt'>): string {
  return JSON.stringify({
    repoKey: record.repoKey,
    lineRef: record.lineRef,
    worktreePath: record.worktreePath,
    epicId: record.epicId ?? null,
    nodeId: record.nodeId ?? null,
    moduleId: record.moduleId ?? null,
    claimPaths: record.claimPaths,
    changedPaths: record.changedPaths,
    deletedPaths: record.deletedPaths ?? [],
    touchedSymbols: record.touchedSymbols,
    crossModuleImports: record.crossModuleImports,
  });
}

function upsertOverlayKnowledgeRow(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  relPath: string,
  kind: 'overlay' | 'shared_contract',
  metaJson: string,
  entityId: string | null,
  updatedAt: string,
): void {
  const blobSha = gitBlobId(Buffer.from(metaJson, 'utf8'), 'sha1');
  host.store.atomic(() => {
    host.store.db
      .prepare(
        `INSERT INTO workbench_knowledge_files
          (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, 1)
         ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
           kind = excluded.kind,
           blob_sha = excluded.blob_sha,
           verify_state = NULL,
           verify_reason = NULL,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at,
           entity_id = excluded.entity_id,
           codec_rev = excluded.codec_rev,
           write_rev = workbench_knowledge_files.write_rev + 1`,
      )
      .run(
        repoKey,
        lineRef,
        relPath,
        kind,
        blobSha,
        metaJson,
        updatedAt,
        entityId,
        CURRENT_CODEC_REV,
      );
  });
}

/**
 * 零 LLM Token 扫描指定 Worktree 的变更/删除/声明文件、被外部引用导出符号及跨模块导入边，
 * 并以 `kind = 'overlay'` 持久化至 `workbench_knowledge_files`（不修改磁盘 `.workbench/`）。
 */
export async function runProjectWorktreeOverlay(
  host: GraphServiceHost,
  input: WorktreeOverlayInput,
  signal?: AbortSignal,
): Promise<WorktreeOverlayRecord> {
  signal?.throwIfAborted();
  const lineRef = input.lineRef.trim();
  if (!lineRef) {
    throw new Error('lineRef 不能为空');
  }

  const realRoot = await realpath(resolve(input.workspaceRoot));
  const repoKey = repoKeyFor(realRoot);
  const worktreePath = input.worktreePath
    ? await safeRealpathAsync(input.worktreePath)
    : realRoot;

  const codeAnalysis = host.getCodeAnalysis();
  const claimPaths = normalizeRelPaths(input.claimPaths);
  let changedPaths = normalizeRelPaths(input.changedPaths);
  let deletedPaths: string[] = [];
  const baseHeadRaw = await readGitHeadOid(realRoot);
  const baseCommit = /^[a-f0-9]{40,64}$/.test(baseHeadRaw) ? baseHeadRaw : undefined;
  let wtHeadOid: string | null = null;
  let probedWorktreeStatus: 'ready' | 'not_git' | 'failed' | null = null;

  // 若调用方未显式指定 changedPaths，使用 `merge_base`（`baseCommit...HEAD` + 工作树）只归属工作线自身改动，
  // 防止主线单侧新增文件被误归属为 Worktree 删除而引发虚假碰撞。
  if (input.changedPaths === undefined) {
    let resolvedByFastProbe = false;
    try {
      if (typeof codeAnalysis.listWorktreeChangedPaths === 'function') {
        const fastRes = await codeAnalysis.listWorktreeChangedPaths(worktreePath, {
          excludeKnowledgeDir: true,
          ...(baseCommit ? { baseCommit, diffMode: 'merge_base' as const } : {}),
        });
        probedWorktreeStatus = fastRes.status;
        wtHeadOid = fastRes.headOid;
        if (fastRes.status === 'ready') {
          changedPaths = normalizeRelPaths(fastRes.changedPaths);
          deletedPaths = normalizeRelPaths(fastRes.deletedPaths);
          resolvedByFastProbe = true;
        }
      }
      if (!resolvedByFastProbe) {
        const diffRes = await codeAnalysis.analyzeWorkspaceDiff(
          worktreePath,
          { excludeKnowledgeDir: true, includeDuplicates: false },
          signal,
        );
        if (diffRes.status === 'ready' && diffRes.changes.length > 0) {
          const active: string[] = [];
          const deleted: string[] = [];
          for (const ch of diffRes.changes) {
            if (ch.kind === 'deleted') {
              deleted.push(ch.path);
            } else {
              active.push(ch.path);
            }
          }
          changedPaths = normalizeRelPaths(active);
          deletedPaths = normalizeRelPaths(deleted);
        }
      }
    } catch {
      // 非 Git 工作区或探测失败时保守保持空变更集。
    }
  }

  let fileGraph: ProjectFileGraphV1 | null = null;
  try {
    let canUseIncremental = worktreePath !== realRoot && typeof codeAnalysis.captureIncrementalFileGraph === 'function';
    let graphChangedPaths = changedPaths;
    let graphDeletedPaths = deletedPaths;
    if (canUseIncremental && input.changedPaths === undefined) {
      if (probedWorktreeStatus !== 'ready') {
        canUseIncremental = false;
      } else if (baseCommit && wtHeadOid !== baseCommit) {
        // 增量构图需使用与 Base 图 OID 对齐的两树精确 `direct` 差异（`baseCommit..HEAD` + 工作树），而非 `...`。
        if (typeof codeAnalysis.listWorktreeChangedPaths === 'function') {
          try {
            const directRes = await codeAnalysis.listWorktreeChangedPaths(worktreePath, {
              excludeKnowledgeDir: true,
              baseCommit,
              diffMode: 'direct',
            });
            if (directRes.status === 'ready') {
              graphChangedPaths = normalizeRelPaths(directRes.changedPaths);
              graphDeletedPaths = normalizeRelPaths(directRes.deletedPaths);
            } else {
              canUseIncremental = false;
            }
          } catch {
            canUseIncremental = false;
          }
        } else {
          canUseIncremental = false;
        }
      } else if (!baseCommit && wtHeadOid !== null) {
        canUseIncremental = false;
      }
    }

    let graphRes: Awaited<ReturnType<typeof codeAnalysis.captureFileGraph>> | null = null;
    if (canUseIncremental && typeof codeAnalysis.captureIncrementalFileGraph === 'function') {
      try {
        const incRes = await codeAnalysis.captureIncrementalFileGraph(
          worktreePath,
          {
            baseWorkspaceRoot: realRoot,
            ...(baseCommit ? { baseHeadOid: baseCommit } : {}),
            changedPaths: graphChangedPaths,
            deletedPaths: graphDeletedPaths,
          },
          signal,
        );
        if (incRes.status === 'ready' || ('code' in incRes && incRes.code === 'cancelled')) {
          graphRes = incRes;
        }
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        graphRes = null;
      }
    }
    if (!graphRes) {
      signal?.throwIfAborted();
      const shouldPersist = worktreePath === realRoot;
      const beforeWindow = shouldPersist
        ? await captureWorkspaceSnapshotWindow(host, realRoot, { repoKey, allocateTicket: true, signal })
        : undefined;
      graphRes = await codeAnalysis.captureFileGraph(
        worktreePath,
        worktreePath !== realRoot || shouldPersist ? { freshnessMode: 'strict' } : {},
        signal,
      );
      if (graphRes.status === 'ready') {
        fileGraph = graphRes.value;
        if (shouldPersist && beforeWindow?.valid) {
          const afterWindow = await captureWorkspaceSnapshotWindow(host, realRoot, { signal });
          await persistObservedFileGraphSnapshot(host, realRoot, repoKey, graphRes.value, {
            beforeWindow,
            afterWindow,
            captureMode: 'fresh',
            signal,
          });
        }
      }
    } else if (graphRes.status === 'ready') {
      // 增量图不作为主工作区全量 file_graph 快照落库，避免与全量 strict 语义混用。
      fileGraph = graphRes.value;
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    fileGraph = null;
  }

  // 一次构图线性预构建目标文件反向邻接索引，避免对每个变更文件重复遍历全部边。
  let importersByTarget: Map<string, string[]> | undefined;
  if (fileGraph) {
    const rev = new Map<string, Set<string>>();
    for (const edge of fileGraph.edges) {
      if (edge.from === edge.to) continue;
      let bucket = rev.get(edge.to);
      if (!bucket) {
        bucket = new Set<string>();
        rev.set(edge.to, bucket);
      }
      bucket.add(edge.from);
    }
    importersByTarget = new Map<string, string[]>();
    for (const [to, froms] of rev.entries()) {
      importersByTarget.set(to, [...froms].sort(compareAscii));
    }
  }

  const filesToInspect = resolveFilesToInspect(changedPaths, claimPaths, fileGraph);
  const touchedSymbols: WorktreeOverlaySymbolTouch[] = [];
  const seenSymbols = new Set<string>();

  for (const relPath of filesToInspect) {
    signal?.throwIfAborted();
    try {
      const extRes = await codeAnalysis.listFileExternalSymbols(worktreePath, relPath, {
        ...(fileGraph ? { fileGraph } : {}),
        ...(importersByTarget ? { importersByTarget } : {}),
        signal,
      });
      if (extRes.status === 'ready') {
        for (const sym of extRes.symbols) {
          const key = `${relPath}\0${sym.name}`;
          if (seenSymbols.has(key)) continue;
          seenSymbols.add(key);
          touchedSymbols.push({
            filePath: relPath,
            symbolName: sym.name,
            kind: sym.kind,
            isExported: true,
            callersCount: sym.refCount,
          });
        }
      }
    } catch {
      // 单文件静态分析不可用时跳过该文件符号提取，不影响其余文件。
    }
  }

  // 对工作树内已删除文件，从主仓 Base 提取曾被外部引用的导出符号，防止 Worktree A 删接口与 Worktree B 改接口漏报。
  if (deletedPaths.length > 0 && worktreePath !== realRoot) {
    for (const delPath of deletedPaths) {
      signal?.throwIfAborted();
      try {
        const baseExtRes = await codeAnalysis.listFileExternalSymbols(realRoot, delPath, { signal });
        if (baseExtRes.status === 'ready') {
          for (const sym of baseExtRes.symbols) {
            const key = `${delPath}\0${sym.name}`;
            if (seenSymbols.has(key)) continue;
            seenSymbols.add(key);
            touchedSymbols.push({
              filePath: delPath,
              symbolName: sym.name,
              kind: sym.kind,
              isExported: true,
              callersCount: sym.refCount,
            });
          }
        }
      } catch {
        // Base 不存在该文件或不可解析时跳过。
      }
    }
  }

  touchedSymbols.sort(
    (a, b) => compareAscii(a.filePath, b.filePath) || compareAscii(a.symbolName, b.symbolName),
  );

  // 对照正式 `.workbench/` 模块归属计算该 Worktree 涉及的跨模块导入边（单次调用内按路径记忆化归属查询）。
  let catalog = await host.loadArchitecture(realRoot, signal);
  if (catalog.status === 'missing') {
    const cached = host.loadCatalogFromSqlCache(repoKey, host.defaultLineRef);
    if (cached) catalog = cached;
  }
  const modules = catalog.adopted?.modules ?? catalog.modules;
  const candidates = modules.map(mod => ({ value: mod, paths: mod.paths }));
  const ownerMemo = new Map<string, string | null>();
  const ownerModuleId = (filePath: string): string | null => {
    if (candidates.length === 0) return null;
    if (ownerMemo.has(filePath)) return ownerMemo.get(filePath)!;
    const own = pathOwnershipOf(filePath, candidates);
    const id = own.status === 'owner' ? own.owner.id : null;
    ownerMemo.set(filePath, id);
    return id;
  };

  const relevantFiles = new Set(filesToInspect);
  const crossModuleImports: Array<{
    fromFile: string;
    toFile: string;
    fromModule: string | null;
    toModule: string | null;
  }> = [];
  const seenEdges = new Set<string>();

  if (fileGraph && relevantFiles.size > 0) {
    for (const edge of fileGraph.edges) {
      if (!relevantFiles.has(edge.from)) continue;
      const fromModule = ownerModuleId(edge.from);
      const toModule = ownerModuleId(edge.to);
      if (fromModule !== toModule && (fromModule !== null || toModule !== null)) {
        const edgeKey = `${edge.from}\0${edge.to}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        crossModuleImports.push({
          fromFile: edge.from,
          toFile: edge.to,
          fromModule,
          toModule,
        });
      }
    }
  }
  crossModuleImports.sort(
    (a, b) => compareAscii(a.fromFile, b.fromFile) || compareAscii(a.toFile, b.toFile),
  );

  const now = new Date().toISOString();
  const record: WorktreeOverlayRecord = {
    repoKey,
    lineRef,
    worktreePath,
    ...(input.epicId?.trim() ? { epicId: input.epicId.trim() } : {}),
    ...(input.nodeId?.trim() ? { nodeId: input.nodeId.trim() } : {}),
    ...(input.moduleId?.trim() ? { moduleId: input.moduleId.trim() } : {}),
    claimPaths,
    changedPaths,
    deletedPaths,
    touchedSymbols,
    crossModuleImports,
    updatedAt: now,
  };

  // 若业务字段与已持久化行完全一致，跳过无意义 UPSERT 与 write_rev 自增。
  const existingRow = host.store.db
    .prepare(
      `SELECT meta_json
       FROM workbench_knowledge_files
       WHERE repo_key = ? AND line_ref = ? AND path = ? AND kind = 'overlay'`,
    )
    .get(repoKey, lineRef, OVERLAY_STATE_PATH) as { meta_json: string } | undefined;
  if (existingRow) {
    const prevRecord = parseOverlayRecord(existingRow.meta_json);
    if (prevRecord && overlayPayloadWithoutTimestamp(prevRecord) === overlayPayloadWithoutTimestamp(record)) {
      return prevRecord;
    }
  }

  upsertOverlayKnowledgeRow(
    host,
    repoKey,
    lineRef,
    OVERLAY_STATE_PATH,
    'overlay',
    JSON.stringify(record),
    record.nodeId ?? record.epicId ?? null,
    now,
  );

  return record;
}

/**
 * 列出指定工作区下所有活跃 Worktree 叠加层记录（可按 `epicId` 过滤）。
 */
export function runListWorktreeOverlays(
  host: GraphServiceHost,
  workspaceRoot: string,
  filter?: { epicId?: string },
): readonly WorktreeOverlayRecord[] {
  const realRoot = safeRealpathSync(workspaceRoot);
  const repoKey = repoKeyFor(realRoot);
  const rows = host.store.db
    .prepare(
      `SELECT meta_json
       FROM workbench_knowledge_files
       WHERE repo_key = ? AND kind = 'overlay' AND path = ?
       ORDER BY line_ref ASC`,
    )
    .all(repoKey, OVERLAY_STATE_PATH) as Array<{ meta_json: string }>;

  const out: WorktreeOverlayRecord[] = [];
  const epicFilter = filter?.epicId?.trim();
  for (const row of rows) {
    const rec = parseOverlayRecord(row.meta_json);
    if (!rec) continue;
    if (epicFilter && rec.epicId !== epicFilter) continue;
    out.push(rec);
  }
  return out;
}

/**
 * 清理指定 `lineRef` 对应的 Worktree 叠加层行（仅删除 `kind = 'overlay'`，不触及主线知识与共享契约）。
 */
export function runClearWorktreeOverlay(
  host: GraphServiceHost,
  workspaceRoot: string,
  lineRef: string,
): { cleared: number } {
  const trimmed = lineRef.trim();
  if (!trimmed) return { cleared: 0 };
  const realRoot = safeRealpathSync(workspaceRoot);
  const repoKey = repoKeyFor(realRoot);
  let cleared = 0;
  host.store.atomic(() => {
    const res = host.store.db
      .prepare(
        `DELETE FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'overlay'`,
      )
      .run(repoKey, trimmed);
    cleared = Number(res.changes);
  });
  return { cleared };
}

/**
 * 跨活跃 Worktree 叠加层执行确定性碰撞检测（零 LLM Token）：
 * 1. `exported_symbol_conflict`：多个并发工作树修改同一导出符号；
 * 2. `boundary_file_conflict`：多个工作树重叠修改/认领同一边界文件，或越界修改其他模块的声明接口文件；
 * 3. `undeclared_cross_module_edge`：工作树引入未在 `.workbench/` 声明的跨模块依赖边。
 */
export function runDetectOverlayCollisions(
  host: GraphServiceHost,
  workspaceRoot: string,
  filter?: { epicId?: string },
): OverlayCollisionReport {
  const realRoot = safeRealpathSync(workspaceRoot);
  const repoKey = repoKeyFor(realRoot);
  const overlays = runListWorktreeOverlays(host, realRoot, filter);
  const collisions: OverlayCollisionItem[] = [];
  const seenKeys = new Set<string>();

  const pushCollision = (item: OverlayCollisionItem): void => {
    const key = [
      item.kind,
      item.target,
      item.symbolName ?? '',
      item.lineRefs.join('\u0001'),
    ].join('\u0002');
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    collisions.push(item);
  };

  // 1) 导出符号碰撞：同一 (filePath, symbolName) 被 >= 2 条不同 lineRef 触及。
  const symbolTouches = new Map<string, { filePath: string; symbolName: string; overlays: WorktreeOverlayRecord[] }>();
  for (const ov of overlays) {
    for (const sym of ov.touchedSymbols) {
      if (!sym.isExported) continue;
      const key = `${sym.filePath}\0${sym.symbolName}`;
      const bucket = symbolTouches.get(key) ?? { filePath: sym.filePath, symbolName: sym.symbolName, overlays: [] };
      if (!bucket.overlays.some(existing => existing.lineRef === ov.lineRef)) {
        bucket.overlays.push(ov);
      }
      symbolTouches.set(key, bucket);
    }
  }
  for (const entry of symbolTouches.values()) {
    if (entry.overlays.length < 2) continue;
    const lineRefs = [...new Set(entry.overlays.map(o => o.lineRef))].sort(compareAscii);
    const nodeIds = [...new Set(entry.overlays.map(o => o.nodeId).filter((id): id is string => Boolean(id)))].sort(compareAscii);
    pushCollision({
      kind: 'exported_symbol_conflict',
      lineRefs,
      nodeIds,
      target: entry.filePath,
      symbolName: entry.symbolName,
      reason: `多个并发工作树修改同一导出符号 ${entry.filePath}#${entry.symbolName}（涉及分支线：${lineRefs.join(', ')}）`,
    });
  }

  // 2a) 边界文件碰撞（跨 Worktree）：多个不同 lineRef 修改/删除同一文件或声明重叠的 claimPaths 边界。
  const fileTouches = new Map<string, WorktreeOverlayRecord[]>();
  for (const ov of overlays) {
    const touchedFiles = new Set<string>([
      ...ov.changedPaths,
      ...(ov.deletedPaths ?? []),
      ...ov.touchedSymbols.map(s => s.filePath),
    ]);
    for (const fp of touchedFiles) {
      const list = fileTouches.get(fp) ?? [];
      if (!list.some(existing => existing.lineRef === ov.lineRef)) {
        list.push(ov);
      }
      fileTouches.set(fp, list);
    }
  }
  for (const [filePath, list] of fileTouches.entries()) {
    if (list.length < 2) continue;
    const lineRefs = [...new Set(list.map(o => o.lineRef))].sort(compareAscii);
    const nodeIds = [...new Set(list.map(o => o.nodeId).filter((id): id is string => Boolean(id)))].sort(compareAscii);
    pushCollision({
      kind: 'boundary_file_conflict',
      lineRefs,
      nodeIds,
      target: filePath,
      reason: `多个并发工作树修改同一边界文件 ${filePath}（涉及分支线：${lineRefs.join(', ')}）`,
    });
  }

  // 检查两两工作树的 claimPaths / changedPaths / deletedPaths 前缀重叠。
  for (let i = 0; i < overlays.length; i += 1) {
    const left = overlays[i]!;
    const leftPaths = new Set<string>([...left.claimPaths, ...left.changedPaths, ...(left.deletedPaths ?? [])]);
    for (let j = i + 1; j < overlays.length; j += 1) {
      const right = overlays[j]!;
      if (left.lineRef === right.lineRef) continue;
      const rightPaths = new Set<string>([...right.claimPaths, ...right.changedPaths, ...(right.deletedPaths ?? [])]);
      for (const lp of leftPaths) {
        for (const rp of rightPaths) {
          if (!pathsOverlap(lp, rp)) continue;
          const target = narrowerPath(lp, rp);
          const lineRefs = [left.lineRef, right.lineRef].sort(compareAscii);
          const nodeIds = [...new Set([left.nodeId, right.nodeId].filter((id): id is string => Boolean(id)))].sort(compareAscii);
          pushCollision({
            kind: 'boundary_file_conflict',
            lineRefs,
            nodeIds,
            target,
            reason: `并发工作树边界路径重叠 ${target}（${left.lineRef} 与 ${right.lineRef}）`,
          });
        }
      }
    }
  }

  // 2b & 3) 仅消费经过 PathBoundary 验证并缓存的 `.workbench/` 正式架构目录快照；缺失时显式标记 catalogIncomplete，绝不绕过统一边界同步裸读磁盘。
  const sqlCatalog = host.loadCatalogFromSqlCache(repoKey, host.defaultLineRef);
  const catalog =
    sqlCatalog && sqlCatalog.status !== 'missing'
      ? sqlCatalog
      : host.getVerifiedCatalogSnapshot(repoKey);
  const catalogIncomplete = !catalog || catalog.status === 'missing';
  const modules = catalogIncomplete ? [] : (catalog.adopted?.modules ?? catalog.modules);
  const declaredPairs = new Set(
    catalogIncomplete ? [] : (catalog.adopted?.dependencies ?? []).map(dep => `${dep.from}\0${dep.to}`),
  );

  if (!catalogIncomplete && modules.length > 0) {
    const interfaceOwnerCandidates = modules.flatMap(mod =>
      mod.interfaces.flatMap(iface => iface.paths.map(p => ({ moduleId: mod.id, interfaceId: iface.id, path: p }))),
    );
    for (const ov of overlays) {
      if (!ov.moduleId) continue;
      const touchedFiles = [...new Set([...ov.changedPaths, ...(ov.deletedPaths ?? []), ...ov.touchedSymbols.map(s => s.filePath)])];
      for (const fp of touchedFiles) {
        for (const iface of interfaceOwnerCandidates) {
          if (iface.moduleId === ov.moduleId) continue;
          if (pathsOverlap(fp, iface.path)) {
            pushCollision({
              kind: 'boundary_file_conflict',
              lineRefs: [ov.lineRef],
              nodeIds: ov.nodeId ? [ov.nodeId] : [],
              target: fp,
              reason: `模块 ${ov.moduleId} 的工作树 ${ov.lineRef} 修改了模块 ${iface.moduleId} 的接口边界文件 ${fp}（interface=${iface.interfaceId}）`,
            });
          }
        }
      }
    }
  }

  // 3) 未声明跨模块导入边：仅在拥有已验证正式目录快照时判定，聚合相同 `fromModule -> toModule` 目标。
  if (!catalogIncomplete) {
    const undeclaredEdges = new Map<string, { target: string; lineRefs: Set<string>; nodeIds: Set<string>; samples: string[] }>();
    for (const ov of overlays) {
      for (const edge of ov.crossModuleImports) {
        if (!edge.fromModule || !edge.toModule || edge.fromModule === edge.toModule) continue;
        if (declaredPairs.has(`${edge.fromModule}\0${edge.toModule}`)) continue;
        const target = `${edge.fromModule} -> ${edge.toModule}`;
        const bucket = undeclaredEdges.get(target) ?? {
          target,
          lineRefs: new Set<string>(),
          nodeIds: new Set<string>(),
          samples: [],
        };
        bucket.lineRefs.add(ov.lineRef);
        if (ov.nodeId) bucket.nodeIds.add(ov.nodeId);
        const sample = `${edge.fromFile} -> ${edge.toFile}`;
        if (bucket.samples.length < 3 && !bucket.samples.includes(sample)) {
          bucket.samples.push(sample);
        }
        undeclaredEdges.set(target, bucket);
      }
    }
    for (const bucket of undeclaredEdges.values()) {
      const lineRefs = [...bucket.lineRefs].sort(compareAscii);
      const nodeIds = [...bucket.nodeIds].sort(compareAscii);
      pushCollision({
        kind: 'undeclared_cross_module_edge',
        lineRefs,
        nodeIds,
        target: bucket.target,
        reason: `发现未在 .workbench/ 声明的跨模块依赖边 ${bucket.target}（样本：${bucket.samples.slice(0, 3).join('; ')}）`,
      });
    }
  }

  collisions.sort(
    (a, b) =>
      compareAscii(a.kind, b.kind)
      || compareAscii(a.target, b.target)
      || compareAscii(a.symbolName ?? '', b.symbolName ?? '')
      || compareAscii(a.lineRefs.join(','), b.lineRefs.join(',')),
  );

  return {
    ...(filter?.epicId?.trim() ? { epicId: filter.epicId.trim() } : {}),
    overlays,
    collisions,
    ...(catalogIncomplete ? { catalogIncomplete: true } : {}),
    detectedAt: new Date().toISOString(),
  };
}

/**
 * 发布或更新共享契约笔记至 `workbench_knowledge_files`（`kind = 'shared_contract'`），
 * 版本号在未显式指定时自动递增，供非 Reviewer 角色通过 `shared_contracts` 切片实时消费。
 */
export function runPublishSharedContractNote(
  host: GraphServiceHost,
  input: SharedContractNoteInput,
): SharedContractNoteRecord {
  const contractId = input.contractId.trim();
  if (!isSafeNoteIdSegment(contractId)) {
    throw new Error(`非法的 contractId: ${input.contractId}`);
  }
  const moduleId = input.moduleId.trim();
  if (!moduleId) {
    throw new Error('moduleId 不能为空');
  }
  const effectiveLineRef = input.lineRef?.trim() || host.defaultLineRef;
  const realRoot = safeRealpathSync(input.workspaceRoot);
  const repoKey = repoKeyFor(realRoot);
  const relPath = `${OVERLAY_CONTRACTS_PREFIX}${contractId}.json`;
  const normalizedPaths = normalizeRelPaths(input.paths);
  const now = new Date().toISOString();

  let savedRecord!: SharedContractNoteRecord;
  host.store.atomic(() => {
    const existing = host.store.db
      .prepare(
        `SELECT meta_json
         FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND path = ?`,
      )
      .get(repoKey, effectiveLineRef, relPath) as { meta_json: string } | undefined;

    let nextVersion = 1;
    if (typeof input.version === 'number' && Number.isSafeInteger(input.version) && input.version >= 1) {
      nextVersion = input.version;
    } else if (existing) {
      const prev = parseSharedContractRecord(existing.meta_json);
      if (prev) nextVersion = prev.version + 1;
    }

    savedRecord = {
      contractId,
      ...(input.epicId?.trim() ? { epicId: input.epicId.trim() } : {}),
      lineRef: effectiveLineRef,
      moduleId,
      summary: input.summary,
      paths: normalizedPaths,
      version: nextVersion,
      ...(input.authorRole?.trim() ? { authorRole: input.authorRole.trim() } : {}),
      updatedAt: now,
    };

    const metaJson = JSON.stringify(savedRecord);
    const blobSha = gitBlobId(Buffer.from(metaJson, 'utf8'), 'sha1');
    host.store.db
      .prepare(
        `INSERT INTO workbench_knowledge_files
          (repo_key, line_ref, path, kind, blob_sha, verify_state, verify_reason, meta_json, updated_at, entity_id, codec_rev, write_rev)
         VALUES (?, ?, ?, 'shared_contract', ?, NULL, NULL, ?, ?, ?, ?, 1)
         ON CONFLICT(repo_key, line_ref, path) DO UPDATE SET
           kind = 'shared_contract',
           blob_sha = excluded.blob_sha,
           verify_state = NULL,
           verify_reason = NULL,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at,
           entity_id = excluded.entity_id,
           codec_rev = excluded.codec_rev,
           write_rev = workbench_knowledge_files.write_rev + 1`,
      )
      .run(
        repoKey,
        effectiveLineRef,
        relPath,
        blobSha,
        metaJson,
        now,
        contractId,
        CURRENT_CODEC_REV,
      );
  });

  return savedRecord;
}

/**
 * 列出工作区下持久化的共享契约笔记（可按 `epicId` / `lineRef` 过滤）。
 */
export function runListSharedContractNotes(
  host: GraphServiceHost,
  workspaceRoot: string,
  filter?: { epicId?: string; lineRef?: string },
): readonly SharedContractNoteRecord[] {
  const realRoot = safeRealpathSync(workspaceRoot);
  const repoKey = repoKeyFor(realRoot);
  const lineFilter = filter?.lineRef?.trim();
  const epicFilter = filter?.epicId?.trim();

  const rows = (
    lineFilter
      ? host.store.db
          .prepare(
            `SELECT meta_json
             FROM workbench_knowledge_files
             WHERE repo_key = ? AND line_ref = ? AND kind = 'shared_contract'
             ORDER BY path ASC`,
          )
          .all(repoKey, lineFilter)
      : host.store.db
          .prepare(
            `SELECT meta_json
             FROM workbench_knowledge_files
             WHERE repo_key = ? AND kind = 'shared_contract'
             ORDER BY line_ref ASC, path ASC`,
          )
          .all(repoKey)
  ) as Array<{ meta_json: string }>;

  const out: SharedContractNoteRecord[] = [];
  for (const row of rows) {
    const rec = parseSharedContractRecord(row.meta_json);
    if (!rec) continue;
    if (epicFilter && rec.epicId !== epicFilter) continue;
    out.push(rec);
  }
  out.sort((a, b) => compareAscii(a.contractId, b.contractId) || compareAscii(a.lineRef, b.lineRef));
  return out;
}

/**
 * 为 `RoleContextProvider` 投影提供共享契约记录（优先精确匹配 `lineRef`，并自动包含主线 `defaultLineRef` 共享契约）。
 */
export function runListSharedContractsForProjection(
  host: GraphServiceHost,
  repoKey: string,
  lineRef: string,
  query?: string,
): readonly SharedContractNoteRecord[] {
  const rows = (
    lineRef !== host.defaultLineRef
      ? host.store.db
          .prepare(
            `SELECT meta_json
             FROM workbench_knowledge_files
             WHERE repo_key = ? AND kind = 'shared_contract' AND (line_ref = ? OR line_ref = ?)
             ORDER BY path ASC`,
          )
          .all(repoKey, lineRef, host.defaultLineRef)
      : host.store.db
          .prepare(
            `SELECT meta_json
             FROM workbench_knowledge_files
             WHERE repo_key = ? AND kind = 'shared_contract' AND line_ref = ?
             ORDER BY path ASC`,
          )
          .all(repoKey, lineRef)
  ) as Array<{ meta_json: string }>;

  const q = query === undefined ? '' : unicodeCaseFold(query.trim());
  const byContractId = new Map<string, SharedContractNoteRecord>();

  // 先确定每个 contractId 的有效胜出版本（工作线优先于主线，同线取最高 version），再按 query 过滤，防止被覆盖旧版本借搜索词复活。
  for (const row of rows) {
    const rec = parseSharedContractRecord(row.meta_json);
    if (!rec) continue;
    const existing = byContractId.get(rec.contractId);
    if (!existing) {
      byContractId.set(rec.contractId, rec);
      continue;
    }
    const recIsExact = rec.lineRef === lineRef;
    const existingIsExact = existing.lineRef === lineRef;
    if ((recIsExact && !existingIsExact) || (recIsExact === existingIsExact && rec.version > existing.version)) {
      byContractId.set(rec.contractId, rec);
    }
  }

  const winners = [...byContractId.values()];
  const filtered = q.length > 0
    ? winners.filter(rec => {
        const hay = unicodeCaseFold(`${rec.contractId}\0${rec.moduleId}\0${rec.summary}\0${rec.epicId ?? ''}\0${rec.paths.join('\0')}`);
        return hay.includes(q);
      })
    : winners;

  return filtered.sort((a, b) => compareAscii(a.contractId, b.contractId));
}
