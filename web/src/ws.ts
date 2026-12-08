/** WebSocket link to the hub: state stream + request/response calls. */
import type { HubToUi, RpcReply } from '@shared/protocol';

type Handler = (msg: HubToUi) => void;

export class HubSocket {
  private ws: WebSocket | undefined;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private backoff = 500;
  private closed = false;

  constructor(
    private readonly onMessage: Handler,
    private readonly onStatus: (connected: boolean) => void,
  ) {}

  connect(): void {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 500;
      this.onStatus(true);
    };
    ws.onmessage = (ev) => {
      let msg: HubToUi;
      try {
        msg = JSON.parse(String(ev.data)) as HubToUi;
      } catch {
        return;
      }
      if (msg.t === 'reply') return this.settle(msg);
      this.onMessage(msg);
    };
    ws.onclose = () => {
      this.onStatus(false);
      for (const p of this.pending.values()) p.reject(new Error('connection lost'));
      this.pending.clear();
      if (!this.closed) {
        setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 1.7, 8000);
      }
    };
  }

  close(): void {
    this.closed = true;
    this.ws?.close();
  }

  private settle(r: RpcReply): void {
    const p = this.pending.get(r.id);
    if (!p) return;
    this.pending.delete(r.id);
    if (r.ok) p.resolve(r.data);
    else p.reject(new Error(r.error ?? 'request failed'));
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('not connected to clamux'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ t: 'call', id, method, params }));
    });
  }
}
