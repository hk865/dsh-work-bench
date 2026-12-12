/**
 * `@dsh-workbench/workbench-server` DSH 历史归档会话只读适配器：
 * 为 `lines/archived` 提供真实历史 DSH 会话源（优先消费宿主 `sessions` 服务，
 * 否则只读扫描 `<DSH_HOME>/sessions/<id>/{session.v4.jsonl,meta.json}` 的头部元信息），
 * 并严格按 `ArchivedLinePageV1.withoutArchivedAt` 语义诚实区分无归档源 `unavailable` 与精确 `exact` 计数。
 *
 * 安全红线：严禁读取 `~/.dsh` 凭据/配置文件；拒绝全部符号链接；单文件正文上限 `<= 8 KiB`（最多多读 1 字节判定超限）。
 */
import { realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import {
  ArchivedSessionReadError,
  MAX_ARCHIVED_HEADER_BYTES,
  assertRegularFileInDirectory,
  closeArchivedDirectory,
  openArchivedChildDirectory,
  readArchivedDirectoryEntries,
  readFirstJsonLineFromDirectory,
  readSmallJsonFromDirectory,
  withArchivedDirectoryRoot,
  type ArchivedDirectoryFd,
  type ArchivedSessionReadErrorCode,
} from './archived-session-read.js';
import * as path from 'node:path';
import type { SessionRef } from '@dsh-workbench/workbench-contracts/core/identity';
import type { LineRowV1 } from '@dsh-workbench/workbench-contracts/work-line';
import { cursorFromIso } from './shared.js';

const MAX_SCAN_DIRS = 500;

export interface ArchivedSessionEntry {
  readonly sessionId: string;
  readonly cwd: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly lastActivityAt?: string;
  readonly title?: string;
  readonly preset?: string;
}

export type ArchivedSessionsQueryResult =
  | {
      readonly status: 'ready';
      readonly sessions: readonly ArchivedSessionEntry[];
      readonly withoutArchivedAtCount: number;
      readonly incomplete?: boolean;
      readonly incompleteReason?: string;
      /** 无法判定的目标文件数；只用于解释 incomplete，不增加 withoutArchivedAtCount。 */
      readonly unreadableFileCount?: number;
      readonly readDiagnostics?: readonly ArchivedSessionReadDiagnostic[];
    }
  | {
      readonly status: 'unavailable';
      readonly reason: string;
    };

export interface ArchivedSessionReadDiagnostic {
  readonly path: string;
  readonly code: ArchivedSessionReadErrorCode;
  readonly message: string;
}

export interface ArchivedSessionsSource {
  listArchivedSessions(workspaceRoot: string): Promise<ArchivedSessionsQueryResult>;
}

function isSameOrInsideWorkspace(candidateCwd: string, realWorkspaceRoot: string): boolean {
  const resolved = path.resolve(candidateCwd);
  return resolved === realWorkspaceRoot || resolved.startsWith(realWorkspaceRoot + path.sep);
}

function parseEntryFromRecord(raw: unknown): ArchivedSessionEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const header = (rec['header'] && typeof rec['header'] === 'object'
    ? rec['header']
    : rec) as Record<string, unknown>;
  const sessionId =
    (typeof rec['sessionId'] === 'string' && rec['sessionId'].trim())
    || (typeof rec['id'] === 'string' && rec['id'].trim())
    || (typeof header['sessionId'] === 'string' && header['sessionId'].trim())
    || (typeof header['id'] === 'string' && header['id'].trim())
    || '';
  const cwd =
    (typeof rec['cwd'] === 'string' && rec['cwd'].trim())
    || (typeof header['cwd'] === 'string' && header['cwd'].trim())
    || '';
  if (!sessionId || !cwd) return null;

  const lifecycle =
    (typeof rec['lifecycle'] === 'string' && rec['lifecycle'])
    || (typeof rec['status'] === 'string' && rec['status'])
    || '';
  const archivedAtRaw =
    typeof rec['archivedAt'] === 'string' && rec['archivedAt'].trim()
      ? rec['archivedAt'].trim()
      : typeof header['archivedAt'] === 'string' && header['archivedAt'].trim()
        ? header['archivedAt'].trim()
        : null;
  const isArchived =
    archivedAtRaw !== null
    || rec['archived'] === true
    || lifecycle === 'archived'
    || lifecycle === 'retired'
    || lifecycle === 'closed';
  if (!isArchived) return null;

  const createdAt =
    (typeof rec['createdAt'] === 'string' && rec['createdAt'])
    || (typeof header['createdAt'] === 'string' && header['createdAt'])
    || archivedAtRaw
    || new Date(0).toISOString();
  const lastActivityAt =
    (typeof rec['lastActivityAt'] === 'string' && rec['lastActivityAt'])
    || (typeof rec['updatedAt'] === 'string' && rec['updatedAt'])
    || archivedAtRaw
    || createdAt;
  const title =
    (typeof rec['title'] === 'string' && rec['title'].trim())
    || (typeof header['title'] === 'string' && header['title'].trim())
    || undefined;
  const preset =
    (typeof rec['agentPreset'] === 'string' && rec['agentPreset'].trim())
    || (typeof header['agentPreset'] === 'string' && header['agentPreset'].trim())
    || (typeof rec['preset'] === 'string' && rec['preset'].trim())
    || undefined;

  return {
    sessionId,
    cwd,
    createdAt,
    archivedAt: archivedAtRaw,
    lastActivityAt,
    ...(title ? { title } : {}),
    ...(preset ? { preset } : {}),
  };
}

function hasUsableArchivedAt(entry: ArchivedSessionEntry): boolean {
  return Boolean(entry.archivedAt && Number.isFinite(Date.parse(entry.archivedAt)));
}

function classifyArchivedResult(
  rawEntries: readonly ArchivedSessionEntry[],
  realWorkspaceRoot: string,
  opts: {
    incomplete?: boolean;
    incompleteReason?: string;
    unreadableFileCount?: number;
    readDiagnostics?: readonly ArchivedSessionReadDiagnostic[];
  } = {},
): ArchivedSessionsQueryResult {
  const dedup = new Map<string, ArchivedSessionEntry>();
  for (const entry of rawEntries) {
    if (!isSameOrInsideWorkspace(entry.cwd, realWorkspaceRoot)) continue;
    const existing = dedup.get(entry.sessionId);
    if (!existing || (!hasUsableArchivedAt(existing) && hasUsableArchivedAt(entry))) {
      dedup.set(entry.sessionId, entry);
    }
  }
  const sessions: ArchivedSessionEntry[] = [];
  // 只统计当前 workspace 去重后、结构有效但确实缺少可用 archivedAt 的会话。
  // 读取失败可能属于任意 workspace，绝不能冒充 withoutArchivedAt 的下界。
  let withoutArchivedAtCount = 0;
  for (const entry of dedup.values()) {
    if (hasUsableArchivedAt(entry)) {
      sessions.push(entry);
    } else {
      withoutArchivedAtCount += 1;
    }
  }
  sessions.sort((a, b) => {
    const tA = Date.parse(a.archivedAt ?? a.createdAt);
    const tB = Date.parse(b.archivedAt ?? b.createdAt);
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tB - tA;
    return a.sessionId.localeCompare(b.sessionId);
  });
  return {
    status: 'ready',
    sessions,
    withoutArchivedAtCount,
    ...(opts.incomplete || opts.unreadableFileCount || opts.readDiagnostics?.length
      ? {
          incomplete: true,
          ...(opts.incompleteReason ? { incompleteReason: opts.incompleteReason } : {}),
          ...(opts.unreadableFileCount ? { unreadableFileCount: opts.unreadableFileCount } : {}),
          ...(opts.readDiagnostics?.length ? { readDiagnostics: opts.readDiagnostics } : {}),
        }
      : {}),
  };
}

function coerceIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    const iso = new Date(raw).toISOString();
    return iso;
  }
  return undefined;
}

/**
 * 读取 DSH 0.2.3 SQLite 会话库（`<DSH_HOME>/sessions/.segments/sessions.sqlite`）中的已归档会话：
 * 先基于既有目录 fd 校验 `.segments` 与数据库文件（含 `-wal`/`-shm`）均为非符号链接普通文件，
 * 再以只读模式查询 `sessions` 与 `cold_segments` 合并投影。
 */
async function readSqliteArchivedSessions(
  sessionsDirectory: ArchivedDirectoryFd,
  maxRows: number,
  collected: ArchivedSessionEntry[],
  recordDiagnostic: (diagnosticPath: string, code: ArchivedSessionReadErrorCode, message: string) => void,
): Promise<{
  truncated: boolean;
  unreadableFileCount: number;
  invalidEntryCount: number;
  unreadableDirectoryCount: number;
}> {
  let truncated = false;
  let unreadableFileCount = 0;
  let invalidEntryCount = 0;
  let unreadableDirectoryCount = 0;

  let segmentsDir: ArchivedDirectoryFd;
  try {
    segmentsDir = await openArchivedChildDirectory(sessionsDirectory, '.segments');
  } catch (error) {
    const code = error instanceof ArchivedSessionReadError ? error.code : 'directory_read_failed';
    if (code === 'symlink_blocked') invalidEntryCount += 1;
    else unreadableDirectoryCount += 1;
    recordDiagnostic(path.join(sessionsDirectory.path, '.segments'), code, error instanceof Error ? error.message : String(error));
    return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
  }

  try {
    let entries;
    try {
      entries = await readArchivedDirectoryEntries(segmentsDir);
    } catch (error) {
      unreadableDirectoryCount += 1;
      recordDiagnostic(
        segmentsDir.path,
        error instanceof ArchivedSessionReadError ? error.code : 'directory_read_failed',
        error instanceof Error ? error.message : String(error),
      );
      return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
    }

    const dbFiles = ['sessions.sqlite', 'sessions.sqlite-wal', 'sessions.sqlite-shm'] as const;
    const byName = new Map(entries.map(ent => [ent.name, ent]));
    for (const fileName of dbFiles) {
      const ent = byName.get(fileName);
      if (!ent) continue;
      const fullPath = path.join(segmentsDir.path, fileName);
      if (ent.isSymbolicLink()) {
        invalidEntryCount += 1;
        recordDiagnostic(fullPath, 'symlink_blocked', 'SQLite 归档文件是符号链接，已拒绝打开');
        return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
      }
      try {
        await assertRegularFileInDirectory(segmentsDir, fileName);
      } catch (error) {
        const code = error instanceof ArchivedSessionReadError ? error.code : 'read_failed';
        if (code === 'symlink_blocked') invalidEntryCount += 1;
        else unreadableFileCount += 1;
        recordDiagnostic(fullPath, code, error instanceof Error ? error.message : String(error));
        return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
      }
    }

    if (!byName.has('sessions.sqlite')) {
      return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
    }

    const sqlitePath = path.join(segmentsDir.path, 'sessions.sqlite');
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const hasSessionsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get(),
      );
      if (!hasSessionsTable) {
        return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
      }
      const hasColdTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cold_segments'").get(),
      );
      const sql = hasColdTable
        ? `SELECT s.session_id, s.header, s.created_at, s.cwd, s.agent_preset, s.last_opened_at,
                  CASE WHEN cs.segment_id IS NOT NULL THEN 1 ELSE 0 END AS is_cold
             FROM sessions s
             LEFT JOIN cold_segments cs ON cs.segment_id = s.head_segment_id
             ORDER BY s.last_opened_at DESC, s.session_id ASC
             LIMIT ?`
        : `SELECT s.session_id, s.header, s.created_at, s.cwd, s.agent_preset, s.last_opened_at,
                  0 AS is_cold
             FROM sessions s
             ORDER BY s.last_opened_at DESC, s.session_id ASC
             LIMIT ?`;
      const rows = db.prepare(sql).all(maxRows + 1) as unknown as Array<{
        readonly session_id: string;
        readonly header: string;
        readonly created_at: number | null;
        readonly cwd: string | null;
        readonly agent_preset: string | null;
        readonly last_opened_at: number;
        readonly is_cold: number;
      }>;
      if (rows.length > maxRows) {
        truncated = true;
        rows.length = maxRows;
      }
      for (const row of rows) {
        let headerRec: Record<string, unknown> = {};
        if (typeof row.header === 'string' && row.header.trim()) {
          try {
            const parsedHeader = JSON.parse(row.header) as unknown;
            if (parsedHeader && typeof parsedHeader === 'object' && !Array.isArray(parsedHeader)) {
              headerRec = parsedHeader as Record<string, unknown>;
            } else {
              unreadableFileCount += 1;
              recordDiagnostic(sqlitePath, 'invalid_structure', `SQLite 会话 ${row.session_id} 的 header 不是对象`);
              continue;
            }
          } catch (error) {
            unreadableFileCount += 1;
            recordDiagnostic(sqlitePath, 'invalid_json', error instanceof Error ? error.message : String(error));
            continue;
          }
        }
        const mergedRecord: Record<string, unknown> = {
          ...headerRec,
          sessionId: row.session_id,
          ...(typeof row.cwd === 'string' && row.cwd.trim() ? { cwd: row.cwd.trim() } : {}),
          ...(coerceIsoTimestamp(headerRec['createdAt']) ?? coerceIsoTimestamp(row.created_at)
            ? { createdAt: coerceIsoTimestamp(headerRec['createdAt']) ?? coerceIsoTimestamp(row.created_at) }
            : {}),
          ...(coerceIsoTimestamp(row.last_opened_at && row.last_opened_at > 0 ? row.last_opened_at : undefined)
            ? { lastActivityAt: coerceIsoTimestamp(row.last_opened_at) }
            : {}),
          ...(typeof row.agent_preset === 'string' && row.agent_preset.trim()
            ? { agentPreset: row.agent_preset.trim() }
            : {}),
          ...(row.is_cold === 1 ? { archived: true } : {}),
        };
        const parsed = parseEntryFromRecord(mergedRecord);
        if (parsed) {
          collected.push(parsed);
        }
      }
    } catch (error) {
      unreadableFileCount += 1;
      recordDiagnostic(sqlitePath, 'read_failed', error instanceof Error ? error.message : String(error));
    } finally {
      try {
        db?.close();
      } catch {
        // 忽略只读关闭清理错误。
      }
    }
  } finally {
    await closeArchivedDirectory(segmentsDir);
  }

  return { truncated, unreadableFileCount, invalidEntryCount, unreadableDirectoryCount };
}

/**
 * 构建真实 DSH 历史归档会话读取源：
 * - 若宿主挂载了 `sessions.listArchived` / `sessions.list`，优先读取真实宿主归档索引；
 * - 否则在给定 `dshHome` 且存在 `sessions/` 子目录时，以单文件正文 `<= 8 KiB` + 禁符号链接边界扫描历史会话头。
 */
export function createDshArchivedSessionsSource(opts: {
  hostSessions?: unknown;
  dshHome?: string;
  maxScanDirs?: number;
} = {}): ArchivedSessionsSource {
  const host = opts.hostSessions as
    | {
        listArchived?: (opts?: { cwd?: string }) => Promise<unknown> | unknown;
        list?: (opts?: { cwd?: string; includeArchived?: boolean }) => Promise<unknown> | unknown;
      }
    | undefined;
  const dshHome = opts.dshHome?.trim() || '';
  const maxScanDirs = typeof opts.maxScanDirs === 'number' && opts.maxScanDirs > 0
    ? Math.max(1, Math.trunc(opts.maxScanDirs))
    : MAX_SCAN_DIRS;

  return {
    async listArchivedSessions(workspaceRoot: string): Promise<ArchivedSessionsQueryResult> {
      let realRoot: string;
      try {
        realRoot = await realpath(path.resolve(workspaceRoot));
      } catch {
        return { status: 'unavailable', reason: '无法解析工作区真实路径' };
      }

      if (host && typeof host.listArchived === 'function') {
        try {
          const raw = await host.listArchived({ cwd: realRoot });
          if (Array.isArray(raw)) {
            const parsed = raw.map(parseEntryFromRecord).filter((x): x is ArchivedSessionEntry => x !== null);
            return classifyArchivedResult(parsed, realRoot);
          }
        } catch {
          // 宿主列表读取失败时不阻断后续磁盘目录探测。
        }
      } else if (host && typeof host.list === 'function') {
        try {
          const raw = await host.list({ cwd: realRoot, includeArchived: true });
          if (Array.isArray(raw)) {
            const parsed = raw.map(parseEntryFromRecord).filter((x): x is ArchivedSessionEntry => x !== null);
            return classifyArchivedResult(parsed, realRoot);
          }
        } catch {
          // 同上
        }
      }

      if (!dshHome) {
        return {
          status: 'unavailable',
          reason: '未提供 DSH_HOME 或宿主 sessions 服务，无法读取历史归档会话索引',
        };
      }

      const sessionsDir = path.join(path.resolve(dshHome), 'sessions');
      const collected: ArchivedSessionEntry[] = [];
      const readDiagnostics: ArchivedSessionReadDiagnostic[] = [];
      const recordDiagnostic = (
        diagnosticPath: string,
        code: ArchivedSessionReadErrorCode,
        message: string,
      ): void => {
        readDiagnostics.push({ path: diagnosticPath, code, message });
      };
      let unreadableFileCount = 0;
      let invalidEntryCount = 0;
      let unreadableDirectoryCount = 0;
      let scannedDirs = 0;

      try {
        // 从文件系统根到 dshHome/sessions 的整条 fd 链在扫描期间始终存活；
        // 子目录枚举与目标文件读取全部复用该链，不重新按绝对路径打开中间目录。
        return await withArchivedDirectoryRoot(sessionsDir, async sessionsDirectory => {
          const queue: Array<{ path: string; directory: ArchivedDirectoryFd }> = [
            { path: sessionsDir, directory: sessionsDirectory },
          ];
          const openedDirectories: ArchivedDirectoryFd[] = [];
          let hasSegmentsDir = false;
          let sqliteTruncated = false;
          try {
            while (queue.length > 0 && scannedDirs < maxScanDirs) {
              const current = queue.shift()!;
              scannedDirs += 1;
              let entries;
              try {
                entries = await readArchivedDirectoryEntries(current.directory);
              } catch (error) {
                unreadableDirectoryCount += 1;
                recordDiagnostic(
                  current.path,
                  error instanceof ArchivedSessionReadError ? error.code : 'directory_read_failed',
                  error instanceof Error ? error.message : String(error),
                );
                continue;
              }
              for (const ent of entries) {
                const full = path.join(current.path, ent.name);
                if (ent.isSymbolicLink()) {
                  invalidEntryCount += 1;
                  recordDiagnostic(full, 'symlink_blocked', '归档目录条目是符号链接，已拒绝遍历或读取');
                  continue;
                }
                const isSessionLog = ent.name === 'session.v4.jsonl';
                const isMeta = ent.name === 'meta.json';
                // 保留文件名先于目录判断：同名目录/FIFO 等必须是显式文件异常，
                // 不能被当作普通子目录遍历后静默返回 exact。
                if ((isSessionLog || isMeta) && !ent.isFile()) {
                  unreadableFileCount += 1;
                  recordDiagnostic(full, 'not_regular_file', '归档目标不是普通文件');
                  continue;
                }
                if (ent.isDirectory()) {
                  if (current.path === sessionsDir && ent.name === '.segments') {
                    hasSegmentsDir = true;
                    continue;
                  }
                  try {
                    const child = await openArchivedChildDirectory(current.directory, ent.name);
                    openedDirectories.push(child);
                    queue.push({ path: full, directory: child });
                  } catch (error) {
                    unreadableDirectoryCount += 1;
                    recordDiagnostic(
                      full,
                      error instanceof ArchivedSessionReadError ? error.code : 'directory_read_failed',
                      error instanceof Error ? error.message : String(error),
                    );
                  }
                  continue;
                }
                if (!isSessionLog && !isMeta) continue;
                let raw: unknown;
                try {
                  raw = isSessionLog
                    ? await readFirstJsonLineFromDirectory(current.directory, ent.name, MAX_ARCHIVED_HEADER_BYTES)
                    : await readSmallJsonFromDirectory(current.directory, ent.name, MAX_ARCHIVED_HEADER_BYTES);
                } catch (error) {
                  unreadableFileCount += 1;
                  recordDiagnostic(
                    full,
                    error instanceof ArchivedSessionReadError ? error.code : 'read_failed',
                    error instanceof Error ? error.message : String(error),
                  );
                  continue;
                }
                const parsed = parseEntryFromRecord(raw);
                if (parsed) {
                  collected.push(parsed);
                } else {
                  // 任何合法 JSON 只要无法识别为归档会话（包括缺 lifecycle/archived 字段）
                  // 都是不可判定条目，必须显式降级为 incomplete，不能静默跳过后返回 exact。
                  unreadableFileCount += 1;
                  recordDiagnostic(full, 'invalid_structure', '归档 JSON 缺少有效的归档会话识别字段');
                }
              }
            }

            if (hasSegmentsDir) {
              const sqliteStats = await readSqliteArchivedSessions(
                sessionsDirectory,
                maxScanDirs,
                collected,
                recordDiagnostic,
              );
              sqliteTruncated = sqliteStats.truncated;
              unreadableFileCount += sqliteStats.unreadableFileCount;
              invalidEntryCount += sqliteStats.invalidEntryCount;
              unreadableDirectoryCount += sqliteStats.unreadableDirectoryCount;
            }

            const truncated = queue.length > 0 || sqliteTruncated;
            const reasons: string[] = [];
            if (truncated) reasons.push(`历史会话目录超过单次扫描上限 (${maxScanDirs})`);
            if (unreadableFileCount > 0) reasons.push(`${unreadableFileCount} 个归档文件空白、读取失败、损坏、超限或结构非法`);
            if (invalidEntryCount > 0) reasons.push(`${invalidEntryCount} 个归档目录条目为符号链接`);
            if (unreadableDirectoryCount > 0) reasons.push(`${unreadableDirectoryCount} 个会话目录无法读取`);
            return classifyArchivedResult(collected, realRoot, {
              incomplete: reasons.length > 0,
              incompleteReason: reasons.length > 0 ? `${reasons.join('；')}，计数仅反映可判定部分` : undefined,
              unreadableFileCount,
              readDiagnostics,
            });
          } finally {
            for (const directory of openedDirectories.reverse()) {
              await closeArchivedDirectory(directory);
            }
          }
        });
      } catch (error) {
        return {
          status: 'unavailable',
          reason: error instanceof Error ? `无法安全打开 DSH sessions 目录: ${error.message}` : '无法安全打开 DSH sessions 目录',
        };
      }
    },
  };
}

/** 将一条 `ArchivedSessionEntry` 映射为前端工作线列表直接消费的 `LineRowV1`。 */
export function projectArchivedSessionToLineRow(
  projectId: string,
  entry: ArchivedSessionEntry,
): LineRowV1 {
  const key = { projectId, sessionId: entry.sessionId } as unknown as SessionRef;
  const label = entry.title || entry.sessionId;
  const ts = entry.archivedAt ?? entry.lastActivityAt ?? entry.createdAt;
  const cursor = cursorFromIso(ts) as unknown as NonNullable<LineRowV1['retired']>['since'];
  return {
    key,
    duty: 'unknown',
    name: {
      source: 'stored_name',
      primary: label,
      extraCount: 0,
      ordinal: null,
      tasks: [],
      goalRef: null,
      complete: true,
    },
    status: {
      own: 'done',
      ownReason: { code: 'archived', params: {}, refs: [] },
      attention: null,
      attentionCounts: { decide: 0, failed: 0, blocked: 0, unknown: 0 },
      attentionComplete: true,
      doneEvidence: 'complete',
      partialParts: [],
      markers: [],
      bucket: 'archived',
      archivedTag: 'done',
      readOnly: true,
    },
    runningCap: null,
    responsibleNow: [],
    doneTasks: null,
    retired: { conclusion: null, history: 'readable', since: cursor },
    groups: { duty: 'unknown', module: null, task: null, alsoMaintains: [] },
    sessionCount: { status: 'exact', value: 1 },
    chainSessions: [key],
    pinned: false,
    pinnedBy: [],
    lastActivityAt: ts,
    sortKey: `1-${entry.sessionId}`,
    wokenBy: null,
    controls: [],
    problem: null,
  };
}
