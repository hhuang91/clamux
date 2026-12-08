/**
 * The agent's localhost-only HTTP endpoint, used by processes running inside
 * Claude sessions on this machine:
 *   POST /hook            hook events from the clamux plugin
 *   GET  /mailbox/wait    long-poll used by the mailbox hook (messages to a session)
 *   POST /send            `clamux-msg send` from inside a session
 *   GET  /peers           `clamux-msg peers`
 *   GET  /whoami          `clamux-msg whoami`
 *   GET  /health
 * Requests carrying an Origin header (i.e. from a web page) are refused.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Agent } from './agent.js';
import type { HookEnvelope } from './hooks.js';
import { VERSION } from '../util/config.js';
import { logger } from '../util/log.js';

const log = logger('local');
const MAX_BODY = 2 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export function startLocalServer(agent: Agent, port: number): Promise<http.Server> {
  // Only requests addressed to this port on localhost. A page that rebinds its own domain to
  // 127.0.0.1 sends its own name as Host (and same-origin GETs carry no Origin header).
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.origin) return json(res, 403, { error: 'browser requests are not accepted' });
      if (!hosts.has((req.headers.host ?? '').toLowerCase())) return json(res, 403, { error: 'unexpected host' });
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /health':
          return json(res, 200, { ok: true, app: 'clamux', version: VERSION, machineId: agent.machine.id, label: agent.machine.label });
        case 'POST /hook': {
          const env = JSON.parse(await readBody(req)) as HookEnvelope;
          agent.ingestHook(env);
          return json(res, 200, {});
        }
        case 'GET /mailbox/wait': {
          const session = url.searchParams.get('session') ?? '';
          const waiter = url.searchParams.get('waiter') ?? randomUUID();
          if (!/^[0-9a-f-]{36}$/i.test(session)) return json(res, 400, { error: 'session required' });
          req.socket.setTimeout(0);
          agent.notePlugin(session, url.searchParams.get('v') ?? undefined);
          agent.mailbox.wait(session, waiter, res);
          return;
        }
        case 'GET /whoami': {
          const me = agent.identify({
            session: url.searchParams.get('session') ?? undefined,
            socket: url.searchParams.get('socket') ?? undefined,
            cwd: url.searchParams.get('cwd') ?? undefined,
          });
          if (!me) return json(res, 404, { error: 'could not tell which Claude session this is' });
          return json(res, 200, { key: me.key, sessionId: me.sessionId, machine: agent.machine.label, cwd: me.cwd, title: me.agentName ?? me.aiTitle });
        }
        case 'GET /peers': {
          const peers = await agent.listPeers();
          return json(res, 200, { peers });
        }
        case 'POST /send': {
          const body = JSON.parse(await readBody(req)) as { to?: string; text?: string; session?: string; socket?: string; cwd?: string };
          if (!body.to || !body.text) return json(res, 400, { error: 'to and text are required' });
          const me = agent.identify({ session: body.session, socket: body.socket, cwd: body.cwd });
          if (!me) return json(res, 404, { error: 'could not tell which Claude session is sending (run it from inside a Claude Code session)' });
          const result = await agent.sendFrom(me.sessionId, body.to, body.text);
          return json(res, 200, result);
        }
        default:
          return json(res, 404, { error: 'not found' });
      }
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  server.keepAliveTimeout = 5000;
  server.requestTimeout = 0; // mailbox long-polls
  server.headersTimeout = 10_000;
  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') reject(new Error(`port ${port} is in use: is another clamux agent or hub running on this machine?`));
      else reject(err);
    });
    server.listen(port, '127.0.0.1', () => {
      log.info(`hook endpoint on http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}
