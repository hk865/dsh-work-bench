/**
 * `@dsh-workbench/workbench-ui` DSH 历史归档会话只读适配器：
 * 为 `lines/archived` 提供真实历史 DSH 会话源（优先消费宿主 `sessions` 服务，
 * 否则只读扫描 `<DSH_HOME>/sessions/<id>/{session.v4.jsonl,meta.json}` 的头部元信息），
 * 并严格按 `ArchivedLinePageV1.withoutArchivedAt` 语义诚实区分无归档源 `unavailable` 与精确 `exact` 计数。
 *
 * 安全红线：严禁读取 `~/.dsh` 凭据/配置文件；跳过全部符号链接；单文件仅读取头部 `<= 8 KiB`。
 */
import { existsSync } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionRef } from '../contracts/core/identity.js';
import type { LineRowV1 } from '../contracts/work-line.js';
import { cursorFromIso } from './shared.js';

const MAX_HEADER_BYTES = 8 * 1024;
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
    }
  | {
      readonly status: 'unavailable';
      readonly reason: string;
    };

export interface ArchivedSessionsSource {
  listArchivedSessions(workspaceRoot: string): Promise<ArchivedSessionsQueryResult>;
}

interface HostSessionsLike {
  listArchived?: (opts?: { cwd?: string }) => Promise<unknown> | unknown;
  list?: (opts?: { cwd?: string; includeArchived?: boolean }) => Promise<unknown> | unknown;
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

async function readFirstJsonLineSafe(filePath: string): Promise<unknown | null> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const fh = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(MAX_HEADER_BYTES);
      const { bytesRead } = await fh.read(buf, 0, MAX_HEADER_BYTES, 0);
      if (bytesRead <= 0) return null;
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const nl = text.indexOf('\n');
      const line = (nl >= 0 ? text.slice(0, nl) : text).trim();
      return line ? JSON.parse(line) : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

async function readSmallJsonFileSafe(filePath: string): Promise<unknown | null> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HEADER_BYTES) return null;
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function classifyArchivedResult(
  rawEntries: readonly ArchivedSessionEntry[],
  realWorkspaceRoot: string,
  opts: { incomplete?: boolean; incompleteReason?: string } = {},
): ArchivedSessionsQueryResult {
  const dedup = new Map<string, ArchivedSessionEntry>();
  for (const entry of rawEntries) {
    if (!isSameOrInsideWorkspace(entry.cwd, realWorkspaceRoot)) continue;
    dedup.set(entry.sessionId, entry);
  }
  const sessions: ArchivedSessionEntry[] = [];
  let withoutArchivedAtCount = 0;
  for (const entry of dedup.values()) {
    if (entry.archivedAt && Number.isFinite(Date.parse(entry.archivedAt))) {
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
    ...(opts.incomplete ? { incomplete: true, ...(opts.incompleteReason ? { incompleteReason: opts.incompleteReason } : {}) } : {}),
  };
}

/**
 * 构建真实 DSH 历史归档会话读取源：
 * - 若宿主挂载了 `sessions.listArchived` / `sessions.list`，优先读取真实宿主归档索引；
 * - 否则在给定 `dshHome` 且存在 `sessions/` 子目录时，以单文件 `<= 8 KiB` + 禁符号链接边界扫描历史会话头。
 */
export function createDshArchivedSessionsSource(opts: {
  hostSessions?: unknown;
  dshHome?: string;
  maxScanDirs?: number;
} = {}): ArchivedSessionsSource {
  const host = opts.hostSessions as HostSessionsLike | undefined;
  const dshHome = opts.dshHome?.trim() || '';
  const maxScanDirs = typeof opts.maxScanDirs === 'number' && opts.maxScanDirs > 0 ? Math.trunc(opts.maxScanDirs) : MAX_SCAN_DIRS;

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
      if (!existsSync(sessionsDir)) {
        return {
          status: 'unavailable',
          reason: `DSH_HOME 会话目录不存在：${sessionsDir}`,
        };
      }

      let realSessionsDir: string;
      try {
        const st = await lstat(sessionsDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return { status: 'unavailable', reason: 'DSH sessions 目录为非法符号链接或非目录' };
        }
        realSessionsDir = await realpath(sessionsDir);
      } catch {
        return { status: 'unavailable', reason: '无法打开 DSH sessions 目录' };
      }

      const collected: ArchivedSessionEntry[] = [];
      let scannedDirs = 0;
      const queue = [realSessionsDir];
      while (queue.length > 0 && scannedDirs < maxScanDirs) {
        const dir = queue.shift()!;
        scannedDirs += 1;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            queue.push(full);
            continue;
          }
          if (!ent.isFile()) continue;
          let raw: unknown | null = null;
          if (ent.name === 'session.v4.jsonl') {
            raw = await readFirstJsonLineSafe(full);
          } else if (ent.name === 'meta.json') {
            raw = await readSmallJsonFileSafe(full);
          }
          if (!raw) continue;
          const parsed = parseEntryFromRecord(raw);
          if (parsed) collected.push(parsed);
        }
      }

      const truncated = queue.length > 0;
      return classifyArchivedResult(
        collected,
        realRoot,
        truncated ? { incomplete: true, incompleteReason: `历史会话目录超过单次扫描上限 (${maxScanDirs})，计数仅反映已扫描部分` } : {},
      );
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
