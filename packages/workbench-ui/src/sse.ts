import type { IncomingMessage, ServerResponse } from 'node:http';

export type WorkbenchEventType =
  | 'connected'
  | 'architecture.updated'
  | 'knowledge.reconciled'
  | 'note.recorded'
  | 'epic.updated'
  | 'gate.evaluated'
  | 'intervention.requested';

export interface WorkbenchEventEnvelope {
  id: number;
  type: WorkbenchEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

/**
 * Lightweight incremental SSE event bus. Uses `Content-Type: text/event-stream` which bypasses
 * compression in `@deepseek-ai/dsh-host-webserver`.
 */
export class WorkbenchEventBus {
  private readonly clients = new Set<ServerResponse>();
  private nextId = 1;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(heartbeatMs = 25_000) {
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.broadcastRaw(': ping\n\n');
      }, heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
  }

  get clientCount(): number {
    return this.clients.size;
  }

  attach(req: IncomingMessage, res: ServerResponse): void {
    if (this.closed) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'workbench event bus closed' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    this.clients.add(res);
    const connectedId = this.nextId++;
    const initial: WorkbenchEventEnvelope = {
      id: connectedId,
      type: 'connected',
      timestamp: new Date().toISOString(),
      payload: { ok: true },
    };
    this.writeEvent(res, initial);

    const detach = () => {
      this.clients.delete(res);
    };
    req.on('close', detach);
    res.on('close', detach);
    res.on('error', detach);
  }

  publish(type: Exclude<WorkbenchEventType, 'connected'>, payload: Record<string, unknown>): WorkbenchEventEnvelope {
    const envelope: WorkbenchEventEnvelope = {
      id: this.nextId++,
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    const frame = this.formatFrame(envelope);
    this.broadcastRaw(frame);
    return envelope;
  }

  private formatFrame(event: WorkbenchEventEnvelope): string {
    return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  private writeEvent(res: ServerResponse, event: WorkbenchEventEnvelope): void {
    try {
      res.write(this.formatFrame(event));
    } catch {
      this.clients.delete(res);
    }
  }

  private broadcastRaw(chunk: string): void {
    for (const res of [...this.clients]) {
      try {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
          continue;
        }
        res.write(chunk);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of [...this.clients]) {
      try {
        res.end();
      } catch {
        // ignore closed sockets
      }
    }
    this.clients.clear();
  }
}
