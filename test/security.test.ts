import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startLocalServer } from '../src/agent/localServer.js';
import type { Agent } from '../src/agent/agent.js';
import { Hub } from '../src/hub/hub.js';
import { startServer } from '../src/hub/server.js';

const TOKEN = 'test-token-123';
const port = 40000 + Math.floor(Math.random() * 15000);
const dir = mkdtempSync(path.join(os.tmpdir(), 'clamux-sec-'));
let hub: Hub;
let server: http.Server;

function req(p: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    r.on('error', reject);
    r.end();
  });
}

function ws(p: string, opts: WebSocket.ClientOptions = {}): Promise<{ open: boolean; status?: number; socket?: WebSocket }> {
  return new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}${p}`, opts);
    s.on('open', () => resolve({ open: true, socket: s }));
    s.on('unexpected-response', (_q, res) => resolve({ open: false, status: res.statusCode }));
    s.on('error', () => resolve({ open: false }));
  });
}

beforeAll(async () => {
  const web = path.join(dir, 'web');
  mkdirSync(web);
  writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>t</title>');
  hub = new Hub({ dataDir: path.join(dir, 'data'), machineId: 'hub-machine', port, host: '127.0.0.1', token: TOKEN, bundleAvailable: false });
  server = await startServer(hub, { port, host: '127.0.0.1', token: TOKEN, webDir: web, bundlePath: undefined, dev: false });
});

afterAll(() => {
  server?.close();
  hub?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('hub server', () => {
  it('answers malformed input with 400 and keeps running', async () => {
    expect((await req('//')).status).toBe(400);
    expect((await req('/%E0')).status).toBe(400);
    expect((await req('/', { cookie: 'clamux_token=%' })).status).toBe(200); // local request: the bad cookie is just ignored
    expect((await req('/api/health')).status).toBe(200);
  });

  it('refuses unknown Host headers (DNS rebinding)', async () => {
    expect((await req('/', { host: 'evil.example.com' })).status).toBe(421);
    expect((await req('/', { host: `evil.example.com:${port}` })).status).toBe(421);
  });

  it('needs the token when the Host is not literally localhost, even from loopback (tunnels, proxies)', async () => {
    const viaName = { host: `${os.hostname().toLowerCase()}:${port}` };
    expect((await req('/', viaName)).status).toBe(401);
    const withToken = await req(`/?token=${TOKEN}`, viaName);
    expect(withToken.status).toBe(302);
    expect(String(withToken.headers['set-cookie'])).toContain('HttpOnly');
    expect((await req('/', { ...viaName, cookie: `clamux_token=${TOKEN}` })).status).toBe(200);
  });

  it('does not serve files outside the UI folder', async () => {
    writeFileSync(path.join(dir, 'secret.txt'), 'nope');
    const r = await req('/..%2fsecret.txt');
    expect(r.status === 403 || r.headers['content-type']?.toString().startsWith('text/html')).toBe(true);
  });

  it('checks the WebSocket Origin exactly', async () => {
    expect((await ws('/ws', { origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await ws('/ws', { origin: 'http://localhost' })).status).toBe(403); // right name, wrong port
    expect((await ws('/ws', { origin: 'http://localhost:5173' })).status).toBe(403); // dev origin only with --dev
    const ok = await ws('/ws', { origin: `http://127.0.0.1:${port}` });
    expect(ok.open).toBe(true);
    ok.socket?.close();
  });

  it('agents need the token, cannot claim the hub id, and junk frames do not crash anything', async () => {
    expect((await ws('/agent')).status).toBe(401);
    const a = await ws('/agent', { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(a.open).toBe(true);
    const replies: string[] = [];
    a.socket!.on('message', (d) => replies.push(String(d)));
    for (const junk of ['null', '[]', '42', '{"t":"snapshot"}', '{"t":"hello","machine":null}']) a.socket!.send(junk);
    await new Promise((r) => setTimeout(r, 200));
    const b = await ws('/agent', { headers: { authorization: `Bearer ${TOKEN}` } });
    const gotReject = new Promise<string>((resolve) => b.socket!.on('message', (d) => resolve(String(d))));
    b.socket!.send(JSON.stringify({ t: 'hello', protocol: 1, machine: { id: 'hub-machine', label: 'x', hostname: 'x', platform: 'win32', capabilities: {} } }));
    expect(JSON.parse(await gotReject)).toMatchObject({ t: 'reject' });
    expect((await req('/api/health')).status).toBe(200);
    a.socket?.close();
  });
});

describe('remote access: the tunnel door', () => {
  const tport = () => hub.remote.port;
  const treq = (p: string, host = `localhost:${tport()}`) =>
    new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: tport(), path: p, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end();
    });
  /** a WebSocket to the tunnel port, with its first message (the state) */
  const tws = (p: string, opts: WebSocket.ClientOptions = {}) =>
    new Promise<{ open: boolean; status?: number; socket?: WebSocket; first?: Promise<string> }>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${tport()}${p}`, opts);
      const first = new Promise<string>((r) => s.once('message', (d) => r(String(d))));
      s.on('open', () => resolve({ open: true, socket: s, first }));
      s.on('unexpected-response', (_q, res) => resolve({ open: false, status: res.statusCode }));
      s.on('error', () => resolve({ open: false }));
    });

  it('is closed until remote access opens it', async () => {
    await expect(treq('/')).rejects.toThrow();
  });

  it('lets browsers in without the token but never as this PC, and checks Host and Origin', async () => {
    await hub.remote.tunnelDoor!.open(tport());
    expect(await treq('/')).toBe(200);
    expect(await treq('/', `127.0.0.1:${tport()}`)).toBe(200);
    expect(await treq('/', `evil.example.com:${tport()}`)).toBe(421); // DNS rebinding
    expect(await treq('/', `${os.hostname().toLowerCase()}:${tport()}`)).toBe(421); // only the other computer's own localhost

    const ok = await tws('/ws', { origin: `http://127.0.0.1:${tport()}` });
    expect(ok.open).toBe(true);
    const state = JSON.parse(await ok.first!) as { t: string; state: { hub: { client?: string; token?: string } } };
    expect(state.t).toBe('state');
    expect(state.state.hub.client).toBe('tunnel');
    expect(state.state.hub.token).toBeUndefined(); // the hub's token stays on the hub PC

    expect((await tws('/ws', { origin: 'http://localhost:3000' })).status).toBe(403); // another page on that computer
    expect((await tws('/ws', { origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await tws('/agent')).status).toBe(401); // agents still need the token

    // turning remote access off disconnects the browsers that came through it and closes the port
    const closed = new Promise<number>((r) => ok.socket!.on('close', (code) => r(code)));
    await hub.remote.tunnelDoor!.close();
    expect(await closed).toBe(4003);
    await expect(treq('/')).rejects.toThrow();
    // the hub's own port is unchanged
    expect((await req('/')).status).toBe(200);
  });
});

describe('the UI inside clamux.mjs', () => {
  it('serves its own files, the page for anything else, and nothing from disk', async () => {
    const p2 = port + 5;
    const h2 = new Hub({ dataDir: path.join(dir, 'data2'), machineId: 'm2', port: p2, host: '127.0.0.1', token: TOKEN, bundleAvailable: false });
    const s2 = await startServer(h2, { port: p2, host: '127.0.0.1', token: TOKEN, webDir: undefined, webFiles: { 'index.html': '<title>inside</title>', 'assets/a.js': 'ok()', 'assets/f.woff2': { b64: Buffer.from([0x77, 0x4f, 0x46, 0x32, 0xff]).toString('base64') } }, bundlePath: undefined, dev: false });
    const get = async (p: string, headers: Record<string, string> = {}) => {
      const r = await new Promise<{ status?: number; type?: string; body: string }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: p2, path: p, headers: { host: `localhost:${p2}`, ...headers } }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
        }).on('error', reject);
      });
      return r;
    };
    try {
      expect(await get('/')).toMatchObject({ status: 200, body: '<title>inside</title>' });
      expect(await get('/assets/a.js')).toMatchObject({ status: 200, body: 'ok()', type: 'text/javascript; charset=utf-8' });
      const font = await fetch(`http://127.0.0.1:${p2}/assets/f.woff2`);
      expect(font.headers.get('content-type')).toBe('font/woff2');
      expect([...new Uint8Array(await font.arrayBuffer())]).toEqual([0x77, 0x4f, 0x46, 0x32, 0xff]); // byte for byte
      for (const p of ['/some/route', '/..%2fpackage.json', '/__proto__', '/constructor']) expect((await get(p)).body).toBe('<title>inside</title>');
      expect((await get('/', { host: `evil.example.com:${p2}` })).status).toBe(421);
    } finally {
      s2.close();
      h2.stop();
    }
  });
});

describe('agent hook endpoint', () => {
  it('only answers requests addressed to localhost on its port', async () => {
    const lport = port + 1;
    const fakeAgent = { machine: { id: 'm', label: 'm' }, ingestHook: () => undefined } as unknown as Agent;
    const local = await startLocalServer(fakeAgent, lport);
    try {
      const get = (host: string) =>
        new Promise<number>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port: lport, path: '/health', headers: { host } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on('error', reject);
        });
      expect(await get(`127.0.0.1:${lport}`)).toBe(200);
      expect(await get(`attacker.example.com:${lport}`)).toBe(403);
    } finally {
      local.close();
    }
  });
});
