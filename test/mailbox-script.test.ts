// The plugin's mailbox hook script, run for real against a fake agent: it must survive the
// agent being away, deliver with exit code 2, and stop once its session is gone.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-mbx-'));
const script = path.resolve('plugin/clamux/scripts/clamux-mailbox.mjs');
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

/** A fake agent answering each /mailbox/wait with the next status (and body). */
async function fakeAgent(answers: [number, unknown?][]) {
  const urls: string[] = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url ?? '');
    const [status, body] = answers.shift() ?? [204];
    if (body === undefined) res.writeHead(status).end();
    else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as AddressInfo).port, urls, close: () => server.close() };
}

function runMailbox(sessionId: string, env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, CLAMUX_MAILBOX_RETRY_MS: '40', CLAMUX_HOME: path.join(root, 'home'), ...env }, windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 15_000);
    child.on('exit', (code) => (clearTimeout(timer), resolve({ code, stderr })));
    child.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: 'Stop' }));
  });
}

/** A Claude Code registry with this test process standing in for the session. */
function registry(sessionId?: string): string {
  const dir = mkdtempSync(path.join(root, 'claude-'));
  mkdirSync(path.join(dir, 'sessions'));
  if (sessionId) writeFileSync(path.join(dir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId }));
  return dir;
}

describe('mailbox hook script', () => {
  it('keeps trying while the agent is away, then wakes Claude with the message', async () => {
    const S = '11111111-0000-4000-8000-000000000001';
    const agent = await fakeAgent([[503], [503], [200, { messages: [{ messageId: 'm1', text: '[clamux] Message from the user:\nhello' }] }]]);
    try {
      const r = await runMailbox(S, { CLAMUX_AGENT_PORT: String(agent.port), CLAUDE_CONFIG_DIR: registry(S) });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('hello');
      expect(agent.urls).toHaveLength(3);
      expect(agent.urls[0]).toMatch(new RegExp(`session=${S}&waiter=[0-9a-f-]+&v=\\d+\\.\\d+\\.\\d+`));
    } finally {
      agent.close();
    }
  }, 20_000);

  it('stops when superseded, and when its session is gone', async () => {
    const S = '22222222-0000-4000-8000-000000000002';
    const superseded = await fakeAgent([[410]]);
    try {
      expect((await runMailbox(S, { CLAMUX_AGENT_PORT: String(superseded.port), CLAUDE_CONFIG_DIR: registry(S) })).code).toBe(0);
    } finally {
      superseded.close();
    }
    // the agent is unreachable and Claude Code's registry no longer lists the session
    const away = await fakeAgent([[503], [503], [503]]);
    try {
      const r = await runMailbox(S, { CLAMUX_AGENT_PORT: String(away.port), CLAUDE_CONFIG_DIR: registry() });
      expect(r.code).toBe(0);
      expect(away.urls).toHaveLength(1);
    } finally {
      away.close();
    }
  }, 30_000);
});
