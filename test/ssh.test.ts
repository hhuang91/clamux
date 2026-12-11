import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sshAttachCommand, sshShellCommand } from '../src/agent/background.js';
import { humanCommand } from '../src/agent/launcher.js';
import { Hub, type AgentConn } from '../src/hub/hub.js';
import { sshTarget } from '../src/shared/ssh.js';
import type { SessionInfo } from '../src/shared/types.js';

describe('ssh targets', () => {
  it('takes an alias, user@host and a port, and nothing ssh could read as an option', () => {
    expect(sshTarget('lab-ws')).toBe('lab-ws');
    expect(sshTarget(' me@lab.local ')).toBe('me@lab.local');
    expect(sshTarget('me@10.0.0.7:2222')).toBe('ssh://me@10.0.0.7:2222');
    expect(sshTarget('ssh://me@lab:22')).toBe('ssh://me@lab:22');
    for (const bad of ['', '-oProxyCommand=calc', '-v', 'me@-x', 'lab ws', 'lab;calc', "lab'x", 'me@lab:port', 42, undefined]) expect(sshTarget(bad)).toBeUndefined();
  });

  it('runs claude where that machine found it, else through a login shell', () => {
    expect(sshAttachCommand('710C661B', 'linux', '/home/me/.local/bin/claude')).toBe('/home/me/.local/bin/claude attach 710c661b');
    expect(sshAttachCommand('710c661b', 'linux')).toBe("exec $SHELL -lic 'claude attach 710c661b'");
    expect(sshAttachCommand('710c661b', 'win32', 'C:\\Users\\me\\.local\\bin\\claude.exe')).toBe('C:\\Users\\me\\.local\\bin\\claude.exe attach 710c661b');
    // a path that would need quoting: plain claude instead
    expect(sshAttachCommand('710c661b', 'win32', 'C:\\Program Files\\claude.exe')).toBe('claude attach 710c661b');
    expect(() => sshAttachCommand('710c661b; calc', 'linux')).toThrow();
  });

  it('opens a shell in a folder over there, in whatever shell its ssh server uses', () => {
    expect(sshShellCommand("/home/me/it's", 'linux')).toBe(`cd '/home/me/it'\\''s' && exec $SHELL -l`);
    expect(sshShellCommand('C:\\dev\\my app', 'win32', true)).toBe('pwsh -NoLogo -WorkingDirectory "C:\\dev\\my app"');
    expect(sshShellCommand("C:\\dev\\bob's\\", 'win32', false)).toBe(`powershell -NoLogo -NoExit -Command "Set-Location -LiteralPath 'C:\\dev\\bob''s'"`);
    // a drive root: no trailing backslash to escape the closing quote
    expect(sshShellCommand('D:\\', 'win32', true)).toBe('pwsh -NoLogo -WorkingDirectory "D:\\."');
    for (const bad of ['C:\\%PATH%', 'C:\\a"b']) expect(() => sshShellCommand(bad, 'win32', true)).toThrow();
    expect(() => sshShellCommand('', 'linux')).toThrow();
    expect(() => sshShellCommand('/a\nrm -rf ~', 'linux')).toThrow();
  });

  it('quotes both for the local shell', () => {
    expect(humanCommand('linux', '/home/me', { ssh: { target: 'me@lab', remote: "exec $SHELL -lic 'claude attach 710c661b'" } })).toBe(
      `cd '/home/me' && ssh -t -- 'me@lab' 'exec $SHELL -lic '\\''claude attach 710c661b'\\'''`,
    );
    expect(humanCommand('win32', 'C:\\Users\\me', { ssh: { target: 'lab', remote: "exec $SHELL -lic 'claude attach 710c661b'" } })).toBe(
      `cd "C:\\\\Users\\\\me"; ssh -t -- 'lab' 'exec $SHELL -lic ''claude attach 710c661b'''`,
    );
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const machine = (id: string, platform = 'win32') => ({
  id,
  hostname: id,
  label: id,
  platform,
  user: 'me',
  homeDir: '/home/me',
  claudeDir: '/home/me/.claude',
  agentVersion: 'test',
  capabilities: { git: true, gh: false, claude: true, terminal: true, editor: false },
});

describe('Show across machines', () => {
  it('opens a session of a machine with an ssh target on the hub PC, and keeps the target across reconnects', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'clamux-ssh-test-'));
    dirs.push(dir);
    const hub = new Hub({ dataDir: dir, machineId: 'hub', port: 0, host: '127.0.0.1', token: 't', bundleAvailable: false });
    const calls: { on: string; method: string; params: Record<string, unknown> }[] = [];
    const conn = (id: string): AgentConn => ({ machineId: id, local: id === 'hub', call: async (method, params) => (calls.push({ on: id, method, params: params as Record<string, unknown> }), { ok: true }), close: () => undefined });
    hub.attachAgent(conn('hub'), { t: 'hello', protocol: 1, machine: machine('hub') });
    hub.attachAgent(conn('lab'), { t: 'hello', protocol: 1, machine: { ...machine('lab', 'linux'), claudePath: '/home/me/.local/bin/claude' } });
    const id = 'ffff6666-0000-0000-0000-000000000000';
    const s: SessionInfo = { key: `lab|${id}`, sessionId: id, machineId: 'lab', presence: 'live', activity: 'idle', cwd: '/home/me/app', cwdExists: true, bgId: 'ffff6666' };
    hub.onSnapshot('lab', { repos: [], worktrees: [], sessions: [s] });

    // no target: Show opens it over there
    await hub.handleUiCall('session.show', { key: s.key });
    // a bad target is refused; a good one sticks, also when the machine reconnects
    await expect(hub.handleUiCall('machine.update', { machineId: 'lab', ssh: '-oProxyCommand=calc' })).rejects.toThrow(/not an ssh target/);
    await hub.handleUiCall('machine.update', { machineId: 'lab', ssh: 'me@lab.local' });
    hub.attachAgent(conn('lab'), { t: 'hello', protocol: 1, machine: { ...machine('lab', 'linux'), claudePath: '/home/me/.local/bin/claude' } });
    expect(hub.machines.get('lab')?.ssh).toBe('me@lab.local');
    await hub.handleUiCall('session.show', { key: s.key });

    expect(calls.filter((c) => c.method !== 'mailbox.deliver').map((c) => [c.on, c.method])).toEqual([
      ['lab', 'session.show'],
      ['hub', 'ssh.attach'],
    ]);
    expect(calls[1]!.params).toMatchObject({ target: 'me@lab.local', bgId: 'ffff6666', platform: 'linux', claudePath: '/home/me/.local/bin/claude' });

    // Terminal here goes the same way: over ssh from the hub PC once there is a target
    calls.length = 0;
    await hub.handleUiCall('session.terminal', { key: s.key });
    await hub.handleUiCall('machine.update', { machineId: 'lab', ssh: '' });
    await hub.handleUiCall('session.terminal', { key: s.key });
    expect(calls.map((c) => [c.on, c.method, c.params.cwd])).toEqual([
      ['hub', 'ssh.shell', '/home/me/app'],
      ['lab', 'terminal.open', '/home/me/app'],
    ]);
    expect(calls[0]!.params).toMatchObject({ target: 'me@lab.local', platform: 'linux' });
  });
});
