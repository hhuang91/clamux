#!/usr/bin/env node
// Forwards one Claude Code hook event to the local clamux agent.
// Runs as an async hook: it never blocks Claude and always exits 0.
// If the agent is not running, lifecycle events are spooled to ~/.clamux/spool and
// replayed when it starts (so a clean exit is not mistaken for a crash).
import http from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { agentPort, clamuxHome, pluginVersion, readStdin } from './common.mjs';

const eventArg = process.argv[2] || 'unknown';
const SPOOLED = new Set(['SessionStart', 'SessionEnd', 'Stop', 'UserPromptSubmit']);

function slim(p) {
  const out = { ...p };
  delete out.tool_response;
  delete out.tool_calls;
  for (const k of ['last_assistant_message', 'prompt', 'message']) {
    if (typeof out[k] === 'string' && out[k].length > 2000) out[k] = out[k].slice(0, 2000);
  }
  if (out.tool_input && typeof out.tool_input === 'object') {
    const ti = {};
    for (const k of ['command', 'description', 'file_path', 'url', 'pattern']) if (typeof out.tool_input[k] === 'string') ti[k] = out.tool_input[k].slice(0, 300);
    out.tool_input = ti;
  }
  return out;
}

function spool(event, body) {
  if (!SPOOLED.has(event)) return;
  try {
    const dir = join(clamuxHome(), 'spool');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), body + '\n');
  } catch {
    /* best effort */
  }
}

const raw = await readStdin();
let payload = {};
try {
  payload = JSON.parse(raw || '{}');
} catch {
  process.exit(0);
}
const event = payload.hook_event_name || eventArg;
const body = JSON.stringify({ event, payload: slim(payload), ppid: process.ppid, socket: process.env.CLAUDE_CODE_MESSAGING_SOCKET, at: Date.now(), v: pluginVersion() });
const req = http.request(
  { host: '127.0.0.1', port: agentPort(), path: '/hook', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 1500 },
  (res) => {
    res.resume();
    res.on('end', () => process.exit(0));
  },
);
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', () => {
  spool(event, body);
  process.exit(0);
});
req.end(body);
