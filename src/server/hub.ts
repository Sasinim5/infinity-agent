import type { ServerWebSocket } from "bun";

export type WsData = { id: number };

type Socket = ServerWebSocket<WsData>;

/** WebSocket connection registry: multi-tab fan-out (single-user local server). */
export class Hub {
  private readonly sockets = new Set<Socket>();
  private nextId = 1;

  add(ws: Socket): void {
    ws.data.id = this.nextId++;
    this.sockets.add(ws);
  }

  remove(ws: Socket): void {
    this.sockets.delete(ws);
  }

  get size(): number {
    return this.sockets.size;
  }

  /** Send to every connected tab (events carry sessionId; clients filter). */
  broadcast(event: Record<string, unknown>): void {
    const payload = JSON.stringify(event);
    for (const ws of this.sockets) {
      try {
        ws.send(payload);
      } catch {
        this.sockets.delete(ws);
      }
    }
  }

  /** Send to a single connection. */
  send(ws: Socket, event: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // connection is going away; close handler cleans up
    }
  }
}
