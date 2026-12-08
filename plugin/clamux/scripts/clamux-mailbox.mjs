#!/usr/bin/env node
// clamux mailbox for this session. Runs as an async + asyncRewake hook (armed at
// SessionStart and again after every turn). It long-polls the local clamux agent; when a
// message for this session arrives it prints it to stderr and exits 2, which wakes Claude
// (even when the session is idle) with the message. Any other outcome exits 0 silently.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { agentPort, readStdin } from './common.mjs';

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
let failures = 0;

function poll() {
  const req = http.get(
    { host: '127.0.0.1', port, path: `/mailbox/wait?session=${sessionId}&waiter=${waiter}`, timeout: 11 * 60_000 },
    (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => {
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
        if (res.statusCode === 204) return poll();
        process.exit(0); // 410: superseded by a newer mailbox, or the session ended
      });
    },
  );
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', () => {
    failures++;
    if (failures > 120) process.exit(0); // agent away for about an hour: give up quietly
    setTimeout(poll, 30_000);
  });
}
poll();
