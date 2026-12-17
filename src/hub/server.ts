/**
 * The hub's HTTP + WebSocket server.
 *   GET  /            the UI (static files from dist/web)
 *   GET  /clamux.mjs  this very program, so other machines can fetch the helper
 *   WS   /ws          UI clients
 *   WS   /agent       agents on other machines (token required)
 *
 * Safety:
 * - WebSockets ignore CORS, so a random web page could otherwise drive a localhost server.
 *   Host and Origin must match an allowed host:port exactly (DNS rebinding, cross-site WS).
 * - Only a request that is literally local (loopback address AND a localhost Host) skips the
 *   token; anything else, including traffic arriving through a local proxy, needs it. (A tunnel
 *   that also arrives from loopback with a localhost Host, e.g. `tailcat serve 7370` used with
 *   `tailcat forward ... 7370`, cannot be told apart: use Remote access instead.)
 * - Remote access (remote.ts) has its own loopback port, the tunnel door: tailcat lets only paired
 *   devices through, so its browsers need no token, but they are never "this PC". Host must be
 *   a loopback name and Origin the same origin (the other computer forwards to its own localhost).
 * - Every handler is wrapped: malformed input gets a 400, never a crash.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentHello, AgentToHub, HubToAgent, HubToUi, RpcCall, RpcReply } from '../shared/protocol.js';
import { PROTOCOL_VERSION } from '../shared/protocol.js';
import { VERSION } from '../util/config.js';
import { logger } from '../util/log.js';
import type { AgentConn, Hub, UiClient } from './hub.js';
import type { TunnelDoor } from './remote.js';

const log = logger('server');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/** The UI inside clamux.mjs (build-server.mjs): path -> text, or base64 for what is not text. */
export type WebFiles = Record<string, string | { b64: string }>;

export interface ServerOptions {
  port: number;
  host: string;
  token: string;
  webDir: string | undefined;
  /** used when there is no webDir */
  webFiles?: WebFiles;
  bundlePath: string | undefined;
  dev: boolean;
}

function isLoopback(addr: string | undefined): boolean {
  return !!addr && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1');
}

function tokenOk(given: string | undefined | null, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeDecode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

function parseUrl(raw: string | undefined): URL | undefined {
  try {
    return new URL(raw ?? '/', 'http://localhost');
  } catch {
    return undefined;
  }
}

function cookieToken(req: http.IncomingMessage): string | undefined {
  const m = /(?:^|;\s*)clamux_token=([^;]+)/.exec(req.headers.cookie ?? '');
  return m ? safeDecode(m[1]!) : undefined;
}

export interface HostRules {
  /** host:port values accepted in Host and Origin headers. */
  allowed: Set<string>;
  /** host:port values that count as "this machine" (no token needed from loopback). */
  local: Set<string>;
}

export function hostRules(port: number, dev: boolean, extra = process.env.CLAMUX_ALLOWED_HOSTS ?? ''): HostRules {
  const names = new Set<string>(['localhost', '127.0.0.1', '[::1]', os.hostname().toLowerCase()]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) names.add(a.family === 'IPv6' ? `[${a.address.toLowerCase()}]` : a.address);
  }
  const allowed = new Set([...names].map((n) => `${n}:${port}`));
  const local = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (dev) {
    for (const h of ['localhost:5173', '127.0.0.1:5173']) {
      allowed.add(h);
      local.add(h);
    }
  }
  // user-listed names (e.g. a Tailscale host). Exact host:port, or a bare name meaning
  // "this name on the hub port, or on 80/443 behind a proxy"
  for (const h of extra.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (/:\d+$/.test(h)) allowed.add(h);
    else {
      allowed.add(`${h}:${port}`);
      allowed.add(h);
    }
  }
  return { allowed, local };
}

/** The browser's own localhost on the other computer (`tailcat forward` listens there). */
const TUNNEL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/;

/** Host and Origin rules of the tunnel door: a loopback Host, and a same-origin Origin if any. */
export function tunnelHostOk(host: string): boolean {
  return TUNNEL_HOST.test(host.toLowerCase());
}

export function tunnelOriginOk(origin: string, host: string): boolean {
  const o = parseUrl(origin);
  return !!o && o.protocol === 'http:' && `${o.hostname}:${o.port || '80'}`.toLowerCase() === host.toLowerCase();
}

/** How one listening port judges requests. */
interface Door {
  hostOk(req: http.IncomingMessage): boolean;
  originOk(origin: string, req: http.IncomingMessage): boolean;
  /** "this PC": no token needed, and the UI may get it */
  isLocal(req: http.IncomingMessage): boolean;
  /** may use the UI without the token */
  trusted(req: http.IncomingMessage): boolean;
  client(req: http.IncomingMessage): NonNullable<UiClient['client']>;
}

const hostOf = (req: http.IncomingMessage) => (req.headers.host ?? '').toLowerCase();

export function startServer(hub: Hub, opts: ServerOptions): Promise<http.Server> {
  const rules = hostRules(opts.port, opts.dev);
  const isLocal = (req: http.IncomingMessage) => isLoopback(req.socket.remoteAddress) && rules.local.has(hostOf(req));
  const mainDoor: Door = {
    hostOk: (req) => rules.allowed.has(hostOf(req)),
    originOk: (origin) => {
      const o = parseUrl(origin);
      return !!o && rules.allowed.has(`${o.hostname}:${o.port || (o.protocol === 'https:' ? '443' : '80')}`.toLowerCase());
    },
    isLocal,
    trusted: isLocal,
    client: (req) => (isLocal(req) ? 'local' : 'remote'),
  };
  const tunnel: Door = {
    hostOk: (req) => tunnelHostOk(hostOf(req)),
    originOk: (origin, req) => tunnelOriginOk(origin, hostOf(req)),
    isLocal: () => false,
    // tailcat connects from this PC, after checking the device (--allow)
    trusted: (req) => isLoopback(req.socket.remoteAddress),
    client: () => 'tunnel',
  };
  const { handleHttp, handleUpgrade } = handlers(hub, opts);

  const server = http.createServer((req, res) => handleHttp(mainDoor, req, res));
  server.on('upgrade', (req, socket, head) => handleUpgrade(mainDoor, req, socket, head));

  // remote access: the tunnel's port, opened while it is on
  let tunnelServer: http.Server | undefined;
  const door: TunnelDoor = {
    open: (port) =>
      new Promise((resolve, reject) => {
        const s = http.createServer((req, res) => handleHttp(tunnel, req, res));
        s.on('upgrade', (req, socket, head) => handleUpgrade(tunnel, req, socket, head));
        s.once('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE' ? new Error(`port ${port} on this PC is in use (remote access needs it)`) : err));
        s.listen(port, '127.0.0.1', () => {
          tunnelServer = s;
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        const s = tunnelServer;
        tunnelServer = undefined;
        if (!s) return resolve();
        s.close(() => resolve());
        s.closeAllConnections();
        hub.dropTunnelClients();
      }),
  };
  server.on('close', () => void door.close());

  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') reject(new Error(`port ${opts.port} is in use: is clamux already running?`));
      else reject(err);
    });
    server.listen(opts.port, opts.host, () => {
      hub.remote.attachDoor(door);
      resolve(server);
    });
  });
}

/** The HTTP and WebSocket handlers, judged by the door the request came through. */
function handlers(hub: Hub, opts: ServerOptions) {
  const authed = (door: Door, req: http.IncomingMessage, url: URL) => door.trusted(req) || tokenOk(url.searchParams.get('token'), opts.token) || tokenOk(cookieToken(req), opts.token);
  const uiWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  const handleHttp = (door: Door, req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      serveHttp(door, req, res);
    } catch (err) {
      log.debug('request failed', err);
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' }).end('bad request');
      else res.destroy();
    }
  };

  const serveHttp = (door: Door, req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = parseUrl(req.url);
    if (!url) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('bad request');
      return;
    }
    if (!door.hostOk(req)) {
      res.writeHead(421, { 'content-type': 'text/plain' }).end('unknown host');
      return;
    }
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, app: 'clamux', version: VERSION }));
      return;
    }
    if (url.pathname === '/clamux.mjs') {
      if (!authed(door, req, url)) {
        res.writeHead(401).end('token required');
        return;
      }
      if (!opts.bundlePath || !existsSync(opts.bundlePath)) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('run `npm run build` on the hub machine first');
        return;
      }
      pipeFile(opts.bundlePath, res, { 'content-type': 'text/javascript; charset=utf-8', 'content-disposition': 'attachment; filename="clamux.mjs"' });
      return;
    }
    if (!authed(door, req, url)) {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' }).end(
        '<!doctype html><meta charset="utf-8"><title>clamux</title><body style="font:15px system-ui;padding:3rem;max-width:40rem">' +
          '<h2>clamux needs its token</h2><p>Open the address shown by <code>clamux token</code> on the hub machine, e.g. <code>http://this-host:' +
          opts.port +
          '/?token=…</code></p></body>',
      );
      return;
    }
    const given = url.searchParams.get('token');
    if (given && tokenOk(given, opts.token)) {
      // remember the token in a cookie and drop it from the address bar
      res.writeHead(302, { 'set-cookie': `clamux_token=${encodeURIComponent(given)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`, location: '/' }).end();
      return;
    }
    if (!opts.webDir && opts.webFiles?.['index.html']) serveEmbedded(opts.webFiles, url.pathname, res);
    else serveStatic(opts.webDir, url.pathname, res, opts.dev);
  };

  const handleUpgrade = (door: Door, req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const reject = (code: number, msg: string) => {
      try {
        socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      } finally {
        socket.destroy();
      }
    };
    try {
      const url = parseUrl(req.url);
      if (!url) return reject(400, 'Bad Request');
      if (url.pathname === '/ws') {
        if (!door.hostOk(req)) return reject(421, 'Misdirected Request');
        const origin = req.headers.origin;
        if (origin && !door.originOk(origin, req)) return reject(403, 'Forbidden');
        if (!authed(door, req, url)) return reject(401, 'Unauthorized');
        const local = door.isLocal(req);
        const client = door.client(req);
        uiWss.handleUpgrade(req, socket, head, (ws) => onUi(hub, ws, local, client));
        return;
      }
      if (url.pathname === '/agent') {
        const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
        if (!tokenOk(bearer ?? url.searchParams.get('token'), opts.token)) return reject(401, 'Unauthorized');
        agentWss.handleUpgrade(req, socket, head, (ws) => onAgent(hub, ws, req.socket.remoteAddress ?? 'remote'));
        return;
      }
      reject(404, 'Not Found');
    } catch (err) {
      log.debug('upgrade failed', err);
      socket.destroy();
    }
  };

  return { handleHttp, handleUpgrade };
}

function pipeFile(file: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders): void {
  const stream = createReadStream(file);
  stream.once('open', () => {
    res.writeHead(200, headers);
    stream.pipe(res);
  });
  stream.once('error', () => {
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  });
}

/** The UI from inside clamux.mjs. Only its own files can be named; anything else is the app's page. */
function serveEmbedded(files: WebFiles, pathname: string, res: http.ServerResponse): void {
  const decoded = safeDecode(pathname);
  if (decoded === undefined || decoded.includes('\0')) {
    res.writeHead(400).end();
    return;
  }
  const name = decoded.replace(/^\/+/, '');
  const file = Object.hasOwn(files, name) ? name : 'index.html';
  const body = files[file]!;
  res
    .writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': file.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    .end(typeof body === 'string' ? body : Buffer.from(body.b64, 'base64'));
}

function serveStatic(webDir: string | undefined, pathname: string, res: http.ServerResponse, dev: boolean): void {
  if (!webDir || !existsSync(path.join(webDir, 'index.html'))) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      `<!doctype html><meta charset="utf-8"><title>clamux</title><body style="font:15px system-ui;padding:3rem">` +
        (dev ? '<p>Dev mode: open the Vite server at <a href="http://localhost:5173">http://localhost:5173</a>.</p>' : '<p>This build has no UI. Run <code>npm run build</code>.</p>') +
        '</body>',
    );
    return;
  }
  const decoded = safeDecode(pathname);
  if (decoded === undefined || decoded.includes('\0')) {
    res.writeHead(400).end();
    return;
  }
  const root = path.resolve(webDir);
  const full = path.resolve(root, decoded.replace(/^[\\/]+/, '') || 'index.html');
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403).end();
    return;
  }
  let file = path.join(root, 'index.html');
  try {
    if (statSync(full).isFile()) file = full;
  } catch {
    /* SPA route: serve index.html */
  }
  const isAsset = file.includes(`${path.sep}assets${path.sep}`);
  pipeFile(file, res, {
    'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
}

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function parseFrame(data: unknown): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(String(data)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { t?: unknown }).t === 'string' ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function onUi(hub: Hub, ws: WebSocket, local: boolean, kind: NonNullable<UiClient['client']>): void {
  const client: UiClient = { local, client: kind, send: (m: HubToUi) => send(ws, m), close: () => ws.close(4003, 'remote access changed') };
  hub.addUi(client);
  ws.on('message', (data) => {
    const frame = parseFrame(data);
    if (!frame || frame.t !== 'call' || typeof frame.method !== 'string' || typeof frame.id !== 'number') return;
    const call = frame as unknown as RpcCall;
    hub
      .handleUiCall(call.method, call.params)
      .then((result) => send(ws, { t: 'reply', id: call.id, ok: true, data: result } satisfies RpcReply))
      .catch((err: unknown) => send(ws, { t: 'reply', id: call.id, ok: false, error: errorText(err) } satisfies RpcReply));
  });
  ws.on('close', () => hub.removeUi(client));
  ws.on('error', () => undefined);
  const ping = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 25_000);
  ws.on('close', () => clearInterval(ping));
}

function validHello(m: Record<string, unknown>): m is Record<string, unknown> & AgentHello {
  const machine = m.machine as Record<string, unknown> | undefined;
  return (
    typeof m.protocol === 'number' &&
    !!machine &&
    typeof machine === 'object' &&
    typeof machine.id === 'string' &&
    /^[\w.-]{1,100}$/.test(machine.id) &&
    typeof machine.label === 'string' &&
    typeof machine.hostname === 'string' &&
    typeof machine.platform === 'string' &&
    !!machine.capabilities &&
    typeof machine.capabilities === 'object'
  );
}

function onAgent(hub: Hub, ws: WebSocket, address: string): void {
  let conn: AgentConn | undefined;
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const helloTimer = setTimeout(() => ws.close(4000, 'no hello'), 15_000);
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on('pong', () => (alive = true));

  const handle = async (msg: AgentToHub | RpcCall) => {
    switch (msg.t) {
      case 'hello': {
        if (conn) return;
        clearTimeout(helloTimer);
        if (!validHello(msg as unknown as Record<string, unknown>)) {
          send(ws, { t: 'reject', reason: 'malformed hello' } satisfies HubToAgent);
          ws.close();
          return;
        }
        if (msg.protocol !== PROTOCOL_VERSION) {
          send(ws, { t: 'reject', reason: `protocol ${msg.protocol} not supported (hub speaks ${PROTOCOL_VERSION}); update clamux on that machine` } satisfies HubToAgent);
          ws.close();
          return;
        }
        const conflict = hub.attachConflict(msg.machine.id, false);
        if (conflict === 'hub') {
          send(ws, { t: 'reject', reason: 'this machine has the same id as the hub (was ~/.clamux/config.json copied?). Delete "machineId" from config.json on this machine and start again.' } satisfies HubToAgent);
          ws.close();
          return;
        }
        if (conflict === 'connected') {
          // probably our own previous connection that has not timed out yet: try again later
          ws.close(4002, 'machine id already connected');
          return;
        }
        conn = {
          machineId: msg.machine.id,
          address,
          local: false,
          call: (method, params) =>
            new Promise((resolve, reject) => {
              const id = nextId++;
              const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`${method} timed out`));
              }, 120_000);
              pending.set(id, { resolve, reject, timer });
              send(ws, { t: 'call', id, method, params } satisfies HubToAgent);
            }),
          close: (reason) => ws.close(4001, reason ?? 'closed'),
        };
        hub.attachAgent(conn, msg);
        send(ws, { t: 'welcome', hubVersion: VERSION, hubMachineId: hub.opts.machineId } satisfies HubToAgent);
        return;
      }
      case 'snapshot':
        if (conn) hub.onSnapshot(conn.machineId, msg);
        return;
      case 'delta':
        if (conn) hub.onDelta(conn.machineId, msg);
        return;
      case 'event':
        if (conn && msg.event && typeof msg.event === 'object') hub.onAgentEvent(conn.machineId, msg.event);
        return;
      case 'reply': {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(typeof msg.error === 'string' ? msg.error : 'failed'));
        return;
      }
      case 'call': {
        if (!conn || typeof msg.method !== 'string' || typeof msg.id !== 'number') return;
        try {
          const data = await hub.handleAgentCall(conn.machineId, msg.method, msg.params);
          send(ws, { t: 'reply', id: msg.id, ok: true, data } satisfies RpcReply);
        } catch (err) {
          send(ws, { t: 'reply', id: msg.id, ok: false, error: errorText(err) } satisfies RpcReply);
        }
        return;
      }
      default:
        return;
    }
  };

  ws.on('message', (data) => {
    const frame = parseFrame(data);
    if (!frame) return;
    handle(frame as unknown as AgentToHub | RpcCall).catch((err: unknown) => log.warn(`bad message from ${conn?.machineId ?? address}: ${errorText(err)}`));
  });
  ws.on('close', () => {
    clearTimeout(helloTimer);
    clearInterval(ping);
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('machine disconnected'));
    }
    pending.clear();
    if (conn) hub.detachAgent(conn);
  });
  ws.on('error', (err) => log.debug('agent socket error', err));
}
