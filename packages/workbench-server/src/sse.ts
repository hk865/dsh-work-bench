/**
 * M4 实时变更推送流（SSE ChangeFeed）。
 *
 * 协议与前端 `src/web/api/change-stream.ts` + `change-hub.ts` 完全对齐：
 * - 单调游标格式：`h0000000001`, `h0000000002`, ...；
 * - 保存最近 512 条事件用于断线重连时的 `Last-Event-ID` 重放；
 * - 若客户端携带过期、未知或非法游标，发送 `reset` 事件后紧接 `ready` 事件；
 * - 默认限制最多 4 个并发 SSE 连接，超出返回 HTTP 429 `capacity`；
 * - 每 15s 发送 `: hb\n\n` 心跳（`.unref()` 避免阻塞进程退出），并监控 64 KiB 背压上限。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ChangeKind,
  ChangeNotice,
  ChangeReady,
  ChangeReset,
  ChangeResetReason,
  CoreScope,
  WorkbenchCommandState,
} from '@dsh-workbench/workbench-contracts/host-http';
import { LAST_EVENT_ID_HEADER } from '@dsh-workbench/workbench-contracts/host-http';
import { SECURITY_HEADERS, sendJsonResponse } from './security.js';

const DEFAULT_BUFFER_SIZE = 512;
const DEFAULT_MAX_STREAMS = 4;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_BACKLOG_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 1_000;

/** 内部 SSE 帧表示。 */
export interface SseFrame {
  name: 'ready' | 'change' | 'reset';
  id: string | null;
  data: ChangeReady | ChangeNotice | ChangeReset;
}

interface BufferedEvent {
  seq: number;
  id: string;
  notice: ChangeNotice;
}

export interface WorkbenchChangeFeedOptions {
  /** 环形重放缓冲区大小（默认 512）。 */
  bufferSize?: number;
  /** 最大并发 SSE 连接数（默认 4）。 */
  maxStreams?: number;
  /** 心跳间隔毫秒数（默认 15000）。 */
  heartbeatMs?: number;
  /** 单连接发送缓冲区背压阈值字节数（默认 65536）。 */
  maxBacklogBytes?: number;
}

/** 格式化单调宿主游标，例如 `h0000000001`。 */
export function formatHostCursor(seq: number): string {
  return `h${String(seq).padStart(10, '0')}`;
}

/** 解析客户端提交的 `Last-Event-ID`（支持 `h0000000001` 或纯非负数字）。 */
export function parseHostCursor(raw: string | string[] | undefined):
  | { kind: 'fresh' }
  | { kind: 'invalid' }
  | { kind: 'resume'; seq: number } {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val === undefined || val.trim() === '') return { kind: 'fresh' };
  const trimmed = val.trim();
  const match = /^h(\d{1,12})$/.exec(trimmed) ?? /^(\d{1,12})$/.exec(trimmed);
  if (!match) return { kind: 'invalid' };
  const seq = Number.parseInt(match[1]!, 10);
  if (!Number.isSafeInteger(seq) || seq < 0) return { kind: 'invalid' };
  return { kind: 'resume', seq };
}

/** 将一条事件序列化为标准 SSE 文本块。 */
export function serializeSseFrame(frame: SseFrame): string {
  const idLine = frame.id === null ? '' : `id: ${frame.id}\n`;
  return `event: ${frame.name}\n${idLine}data: ${JSON.stringify(frame.data)}\n\n`;
}

/**
 * 工作台 SSE 变更推送中心。
 */
export class WorkbenchChangeFeed {
  private readonly bufferSize: number;
  private readonly maxStreams: number;
  private readonly heartbeatMs: number;
  private readonly maxBacklogBytes: number;
  private readonly buffer: BufferedEvent[] = [];
  private readonly activeStreams = new Set<() => void>();
  private readonly listeners = new Set<(frame: SseFrame) => void>();
  private headSeq = 0;
  private evictedFloor = 0;

  constructor(options: WorkbenchChangeFeedOptions = {}) {
    this.bufferSize = Math.max(1, Math.floor(options.bufferSize ?? DEFAULT_BUFFER_SIZE));
    this.maxStreams = Math.max(1, Math.floor(options.maxStreams ?? DEFAULT_MAX_STREAMS));
    this.heartbeatMs = Math.max(50, Math.floor(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));
    this.maxBacklogBytes = Math.max(1024, Math.floor(options.maxBacklogBytes ?? DEFAULT_MAX_BACKLOG_BYTES));
  }

  /** 返回当前最新游标；尚无变更时返回 `null`。 */
  head(): string | null {
    return this.headSeq === 0 ? null : formatHostCursor(this.headSeq);
  }

  /** 当前活跃 SSE 连接数。 */
  activeCount(): number {
    return this.activeStreams.size;
  }

  /**
   * 发布一条项目级变更通知并广播给所有订阅客户端。
   */
  publish(
    projectId: string,
    kinds: readonly ChangeKind[],
    extra?: {
      projects?: string[];
      cursor?: string | null;
      scope?: CoreScope;
      goalId?: string;
      taskId?: string | null;
      commandId?: string;
      state?: WorkbenchCommandState;
    },
  ): string {
    this.headSeq += 1;
    const id = formatHostCursor(this.headSeq);
    const uniqueKinds: ChangeKind[] = [...new Set(kinds.length > 0 ? kinds : (['other'] as ChangeKind[]))].sort();
    const projects = extra?.projects && extra.projects.length > 0 ? [...new Set(extra.projects)] : [projectId];

    const notice: ChangeNotice = {
      projectId,
      cursor: extra?.cursor ?? id,
      kinds: uniqueKinds,
      projects,
      ...(extra?.scope !== undefined ? { scope: extra.scope } : {}),
      ...(extra?.goalId !== undefined ? { goalId: extra.goalId } : {}),
      ...(extra?.taskId !== undefined ? { taskId: extra.taskId } : {}),
      ...(extra?.commandId !== undefined ? { commandId: extra.commandId } : {}),
      ...(extra?.state !== undefined ? { state: extra.state } : {}),
    };

    this.buffer.push({ seq: this.headSeq, id, notice });
    while (this.buffer.length > this.bufferSize) {
      const dropped = this.buffer.shift()!;
      this.evictedFloor = dropped.seq;
    }

    const frame: SseFrame = { name: 'change', id, data: notice };
    for (const listener of [...this.listeners]) {
      try {
        listener(frame);
      } catch {
        // 单个失败的监听器不影响其余连接
      }
    }
    return id;
  }

  /**
   * 计算刚建连时的开场帧序列：
   * - 无 `Last-Event-ID`：仅发送 `ready`；
   * - 合法且仍在缓冲窗口内的游标：重放漏掉的 `change` 帧后发送 `ready`；
   * - 非法/超前/已驱逐的游标：发送 `reset` 帧后发送 `ready`。
   */
  private buildOpeningFrames(lastEventId: string | string[] | undefined): SseFrame[] {
    const current = this.head();
    const readyFrame: SseFrame = { name: 'ready', id: current, data: { cursor: current } };
    const parsed = parseHostCursor(lastEventId);
    if (parsed.kind === 'fresh') return [readyFrame];

    const resetFrames = (reason: ChangeResetReason): SseFrame[] => [
      { name: 'reset', id: current, data: { cursor: current, reason } },
      readyFrame,
    ];

    if (parsed.kind === 'invalid') return resetFrames('cursor_invalid');
    if (parsed.seq > this.headSeq) return resetFrames('cursor_unknown');
    if (parsed.seq === this.headSeq) return [readyFrame];
    if (parsed.seq < this.evictedFloor) return resetFrames('cursor_too_old');

    const missed = this.buffer
      .filter((entry) => entry.seq > parsed.seq)
      .map((entry): SseFrame => ({ name: 'change', id: entry.id, data: entry.notice }));
    return [...missed, readyFrame];
  }

  /**
   * 处理 `GET /workbench/api/real/core/changes` SSE 请求。
   */
  async handleSseRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.activeStreams.size >= this.maxStreams) {
      sendJsonResponse(res, 429, {
        status: 'rejected',
        code: 'capacity',
        reason: 'too many open change streams',
      });
      return;
    }

    const opening = this.buildOpeningFrames(req.headers[LAST_EVENT_ID_HEADER]);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.flushHeaders?.();
    req.socket?.setNoDelay?.(true);
    req.socket?.setTimeout?.(0);

    let closed = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      if (!res.writableEnded) {
        res.end();
      }
      graceTimer = setTimeout(() => {
        if (!res.destroyed) res.destroy();
      }, CLOSE_GRACE_MS);
      graceTimer.unref?.();
    };

    const writeChunk = (chunk: string): void => {
      if (closed || res.destroyed || res.writableEnded) return;
      res.write(chunk);
      if (res.writableLength > this.maxBacklogBytes) {
        closeStream();
      }
    };

    const listener = (frame: SseFrame): void => {
      writeChunk(serializeSseFrame(frame));
    };

    this.activeStreams.add(closeStream);
    this.listeners.add(listener);

    const heartbeat = setInterval(() => {
      writeChunk(': hb\n\n');
    }, this.heartbeatMs);
    heartbeat.unref?.();

    const waitClosed = new Promise<void>((resolvePromise) => {
      const done = () => resolvePromise();
      res.once('close', done);
      res.once('error', done);
      req.once('close', done);
    });

    try {
      for (const frame of opening) {
        writeChunk(serializeSseFrame(frame));
      }
      await waitClosed;
    } finally {
      clearInterval(heartbeat);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      this.listeners.delete(listener);
      this.activeStreams.delete(closeStream);
    }
  }

  /** 关闭所有活跃 SSE 连接（用于停服清理）。 */
  closeAll(): void {
    for (const close of [...this.activeStreams]) {
      close();
    }
  }
}
