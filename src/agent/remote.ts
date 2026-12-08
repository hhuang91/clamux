/** Connects an agent on a secondary machine to the hub (outbound WebSocket, auto-reconnect). */
import WebSocket from 'ws';
import type { AgentDelta, AgentEvent, AgentToHub, HubToAgent, RpcCall, RpcReply } from '../shared/protocol.js';
import { PROTOCOL_VERSION } from '../shared/protocol.js';
import { logger } from '../util/log.js';
import type { Agent } from './agent.js';

const log = logger('link');

export class HubClient {
  private ws: WebSocket | undefined;
  private backoff = 1000;
  private stopped = false;
  private welcomed = false;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly onDelta = (d: AgentDelta) => this.welcomed && this.send(d);
  private readonly onEvent = (event: AgentEvent) => this.welcomed && this.send({ t: 'event', event });

  constructor(
    private readonly agent: Agent,
    private readonly url: string,
    private readonly token: string,
  ) {}

  start(): void {
    this.agent.on('delta', this.onDelta);
    this.agent.on('event', this.onEvent);
    this.agent.hub = { call: (method, params) => this.call(method, params) };
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.agent.off('delta', this.onDelta);
    this.agent.off('event', this.onEvent);
    this.ws?.close();
  }

  private agentUrl(): string {
    const u = new URL(this.url.replace(/^http/, 'ws'));
    if (!u.pathname || u.pathname === '/') u.pathname = '/agent';
    return u.toString();
  }

  private connect(): void {
    if (this.stopped) return;
    const url = this.agentUrl();
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.token}` }, handshakeTimeout: 10_000 });
    this.ws = ws;
    ws.on('open', () => {
      this.backoff = 1000;
      this.send({ t: 'hello', protocol: PROTOCOL_VERSION, machine: this.agent.machine });
    });
    ws.on('message', (data) => {
      this.onMessage(String(data)).catch((err: unknown) => log.warn(`bad message from hub: ${err instanceof Error ? err.message : String(err)}`));
    });
    ws.on('close', (code, reason) => {
      if (this.welcomed) log.warn(`disconnected from hub (${code}${reason.length ? ` ${reason}` : ''}); reconnecting`);
      this.welcomed = false;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('hub disconnected'));
      }
      this.pending.clear();
      if (!this.stopped) {
        setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30_000);
      }
    });
    ws.on('error', (err) => {
      if (this.backoff <= 2000) log.warn(`cannot reach hub at ${url}: ${err.message}`);
    });
  }

  private send(msg: AgentToHub | RpcCall): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  call(method: string, params: unknown): Promise<unknown> {
    if (!this.welcomed) return Promise.reject(new Error('not connected to the hub'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ t: 'call', id, method, params });
    });
  }

  private async onMessage(text: string): Promise<void> {
    let msg: HubToAgent | RpcReply;
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== 'object' || typeof (v as { t?: unknown }).t !== 'string') return;
      msg = v as HubToAgent | RpcReply;
    } catch {
      return;
    }
    if ((msg.t === 'call' || msg.t === 'reply') && typeof msg.id !== 'number') return;
    if (msg.t === 'call' && typeof msg.method !== 'string') return;
    switch (msg.t) {
      case 'welcome':
        this.welcomed = true;
        log.info(`connected to hub ${this.url} (hub v${msg.hubVersion})`);
        this.send({ t: 'snapshot', ...this.agent.snapshot() });
        return;
      case 'reject':
        log.error(`hub refused this agent: ${msg.reason}`);
        this.stopped = true;
        this.ws?.close();
        return;
      case 'call':
        try {
          const data = await this.agent.call(msg.method, msg.params);
          this.send({ t: 'reply', id: msg.id, ok: true, data });
        } catch (err) {
          this.send({ t: 'reply', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      case 'reply': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      default:
        return;
    }
  }
}
