#!/usr/bin/env node
// clamux mailbox for this session. Runs as an async + asyncRewake hook (armed at
// SessionStart, when a prompt is submitted and after every turn). It long-polls the local
// clamux agent; when a message for this session arrives it prints it to stderr and exits 2,
// which wakes Claude (even when the session is idle) with the message. Any other outcome
// exits 0 silently.
//
// Claude Code enforces the hook's `timeout` on asyncRewake hooks (default 10 minutes), so
// hooks.json gives it 7 days. While the session runs, the poll survives the agent being
// restarted or away: it keeps retrying, and only stops once Claude Code's registry says
// the session is gone.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { agentPort, pluginVersion, readStdin, sessionAlive } from './common.mjs';

const raw = await readStdin();
let sessionId = '';
try {
  sessionId = JSON.parse(raw || '{}').session_id || '';
} catch {
  /* ignore */
}
if (!/^[0-9a-f-]{36}$/i.test(sessionId)) process.exit(0);

const port = agentPort();
const waiter = randomUUID();
const version = encodeURIComponent(pluginVersion());
const startedAt = Date.now();
/** first retry delay; doubles up to a minute (tests shorten it) */
const RETRY_MS = Number(process.env.CLAMUX_MAILBOX_RETRY_MS) || 5_000;
let failures = 0;

function retry() {
  failures++;
  if (!sessionAlive(sessionId)) process.exit(0); // the session ended while the agent was away
  if (Date.now() - startedAt > 8 * 86_400_000) process.exit(0); // past Claude Code's timeout anyway
  setTimeout(poll, Math.min(60_000, RETRY_MS * 2 ** Math.min(failures - 1, 4)));
}

function poll() {
  // one outcome per request: an aborted response can raise more than one event
  let settled = false;
  const once =
    (fn) =>
    (...args) => {
      if (settled) return;
      settled = true;
      fn(...args);
    };
  const fail = once(retry);
  const req = http.get(
    { host: '127.0.0.1', port, path: `/mailbox/wait?session=${sessionId}&waiter=${waiter}&v=${version}`, timeout: 11 * 60_000 },
    (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('error', fail);
      res.on('aborted', fail);
      res.on('end', once(() => {
        failures = 0;
        if (res.statusCode === 200) {
          try {
            const { messages } = JSON.parse(body);
            if (Array.isArray(messages) && messages.length) {
              process.stderr.write(messages.map((m) => m.text).join('\n\n-----\n\n') + '\n');
              process.exit(2);
            }
          } catch {
            /* fall through */
          }
          return poll();
        }
        if (res.statusCode === 204) return sessionAlive(sessionId) ? poll() : process.exit(0);
        if (res.statusCode === 410) process.exit(0); // superseded by a newer mailbox, or the session ended
        retry(); // anything else (a starting or misbehaving agent): try again later
      }));
    },
  );
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', fail);
}
poll();
