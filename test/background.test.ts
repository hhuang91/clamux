import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBgId, lastLine, notTrusted, parseBackgrounded, plainScreen, startupQuestion } from '../src/agent/background.js';
import { Hub, type AgentConn } from '../src/hub/hub.js';
import type { SessionInfo } from '../src/shared/types.js';

describe('reading claude --bg output', () => {
  it('finds the short id it prints', () => {
    const out = 'Starting background service…\nbackgrounded · 710c661b · clamux-bg-test (idle — send a prompt to start)\n  claude agents             list sessions\n  claude attach 710c661b    open in this terminal\n';
    expect(parseBackgrounded(out)).toBe('710c661b');
    expect(parseBackgrounded('something else entirely')).toBeUndefined();
  });

  it('tells a folder Claude Code has not been told to trust', () => {
    const out = 'Workspace not trusted. Run `claude` in C:\\scratch\\x once and accept the trust prompt, then retry.\n';
    expect(notTrusted(out)).toBe(true);
    expect(parseBackgrounded(out)).toBeUndefined();
    expect(lastLine(out)).toMatch(/^Workspace not trusted/);
  });

  it('accepts only short hex ids', () => {
    expect(isBgId('710c661b')).toBe(true);
    for (const bad of ['', '710c661b; rm -rf ~', '--force', 'x'.repeat(8), 42, undefined]) expect(isBgId(bad)).toBe(false);
  });

  it('turns a terminal screen into plain lines, keeping the spaces drawn as cursor moves', () => {
    const raw = '\u001b[38;2;87;105;247mNew\u001b[1CMCP\u001b[1Cserver\u001b[1Cfound\u001b[K\u001b[m\r\n\u001b[2C────────\r\n';
    expect(plainScreen(raw)).toEqual(['New MCP server found']);
  });

  it('says what a session waits for before it starts', () => {
    const mcp = '\u001b[1mNew\u001b[1CMCP\u001b[1Cserver\u001b[1Cfound\u001b[1Cin\u001b[1Cthis\u001b[1Cproject:\u001b[1Cclamux-dummy-test\u001b[m\n Use this MCP server\n ❯ Continue without using this MCP server\n enter to confirm · esc to reject\n';
    expect(startupQuestion(mcp)).toBe('Asks whether to use a new MCP server from this project: clamux-dummy-test');
    // as Claude Code draws it: the next line starts after a cursor-position code, not a newline
    const drawn = 'found\u001b[1Cin\u001b[1Cthis\u001b[1Cproject:\u001b[1Cclamux-dummy-test\u001b[m\u001b[5;3HMCP\u001b[1Cservers\u001b[1Cmay\u001b[1Cexecute';
    expect(startupQuestion(`New\u001b[1CMCP\u001b[1Cserver\u001b[1C${drawn}`)).toBe('Asks whether to use a new MCP server from this project: clamux-dummy-test');
    expect(startupQuestion(' Bash command\n node -e "console.log(42)"\n Do you want to proceed?\n ❯ 1. Yes\n')).toBe('Asks: Do you want to proceed?');
    expect(startupQuestion('just some output\n')).toBeUndefined();
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeHub() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clamux-bg-test-'));
  dirs.push(dir);
  return new Hub({ dataDir: dir, machineId: 'm1', port: 0, host: '127.0.0.1', token: 't', bundleAvailable: false });
}

const machine = (id: string) => ({
  id,
  hostname: id,
  label: id,
  platform: 'win32',
  user: 'me',
  homeDir: 'C:\\Users\\me',
  claudeDir: 'C:\\Users\\me\\.claude',
  agentVersion: 'test',
  capabilities: { git: true, gh: false, claude: true, terminal: true, editor: false },
});

describe('background sessions on the hub', () => {
  it('keeps what a background session was started with under the id Claude Code gives it', async () => {
    const hub = makeHub();
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const real = 'dddd4444-0000-0000-0000-000000000000';
    const conn: AgentConn = {
      machineId: 'm2',
      local: false,
      call: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> });
        return method === 'session.start' ? { ok: true, key: `m2|${real}`, sessionId: real, bgId: 'dddd4444' } : {};
      },
      close: () => undefined,
    };
    hub.attachAgent(conn, { t: 'hello', protocol: 1, machine: machine('m2') });
    const r = (await hub.handleUiCall('session.start', { machineId: 'm2', cwd: 'C:\\dev\\app', label: 'Fix login', background: true })) as { key?: string };
    expect(r.key).toBe(`m2|${real}`);
    expect(calls.find((c) => c.method === 'session.start')?.params.background).toBe(true);
    const pending = (hub as unknown as { store: { data: { pending: Record<string, { meta: { label?: string } }> } } }).store.data.pending;
    expect(Object.keys(pending)).toEqual([`m2|${real}`]);
    expect(pending[`m2|${real}`]!.meta.label).toBe('Fix login');
  });

  it('sends Show and Close to the machine the session runs on', async () => {
    const hub = makeHub();
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const conn: AgentConn = { machineId: 'm2', local: false, call: async (method, params) => (calls.push({ method, params: params as Record<string, unknown> }), { ok: true }), close: () => undefined };
    hub.attachAgent(conn, { t: 'hello', protocol: 1, machine: machine('m2') });
    const id = 'eeee5555-0000-0000-0000-000000000000';
    const s: SessionInfo = { key: `m2|${id}`, sessionId: id, machineId: 'm2', presence: 'live', activity: 'idle', cwd: 'C:\\dev\\app', cwdExists: true, bgId: 'eeee5555', aiTitle: 'Fix login' };
    hub.onSnapshot('m2', { repos: [], worktrees: [], sessions: [s] });
    await hub.handleUiCall('session.show', { key: s.key });
    await hub.handleUiCall('session.close', { key: s.key });
    expect(calls.map((c) => [c.method, c.params.sessionId])).toEqual([
      ['session.show', id],
      ['session.close', id],
    ]);
    expect(calls[0]!.params.title).toBe('Fix login');
  });
});
