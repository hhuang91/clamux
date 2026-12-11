import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Hub, type AgentConn } from '../src/hub/hub.js';
import type { RepoInfo, SessionInfo, WorktreeInfo } from '../src/shared/types.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeHub() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clamux-hub-test-'));
  dirs.push(dir);
  return new Hub({ dataDir: dir, machineId: 'm1', port: 0, host: '127.0.0.1', token: 't', bundleAvailable: false });
}

function machine(id: string, label: string) {
  return {
    id,
    hostname: label,
    label,
    platform: 'win32',
    user: 'me',
    homeDir: 'C:\\Users\\me',
    claudeDir: 'C:\\Users\\me\\.claude',
    agentVersion: 'test',
    capabilities: { git: true, gh: false, claude: true, terminal: true, editor: false },
  };
}

const repo = (m: string): RepoInfo => ({ key: `${m}|c:\\dev\\app\\.git`, id: 'github.com/acme/app', machineId: m, name: 'app', mainPath: 'C:\\dev\\app', commonDir: 'C:\\dev\\app\\.git', github: { host: 'github.com', owner: 'acme', name: 'app' } });
const wt = (m: string): WorktreeInfo => ({ id: `${m}|c:\\dev\\app-wt\\42`, machineId: m, repoId: 'github.com/acme/app', path: 'C:\\dev\\app-wt\\42', branch: 'fix/42-login', isMain: false, exists: true });
const session = (m: string, id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  key: `${m}|${id}`,
  sessionId: id,
  machineId: m,
  presence: 'live',
  activity: 'idle',
  cwd: 'C:\\dev\\app-wt\\42\\web',
  cwdExists: true,
  repoId: 'github.com/acme/app',
  worktreeId: `${m}|c:\\dev\\app-wt\\42`,
  subpath: 'web',
  peerName: 'web-1a',
  ...extra,
});

function connect(hub: Hub, id: string, label: string, calls: { method: string; params: unknown }[] = []): AgentConn {
  const conn: AgentConn = { machineId: id, local: false, call: async (method, params) => (calls.push({ method, params }), { state: 'delivered' }), close: () => undefined };
  hub.attachAgent(conn, { t: 'hello', protocol: 1, machine: machine(id, label) });
  return conn;
}

describe('hub', () => {
  it('merges one repo across machines and gives sessions stable handles', () => {
    const hub = makeHub();
    connect(hub, 'm1', 'DESKTOP');
    connect(hub, 'm2', 'LAPTOP');
    hub.onSnapshot('m1', { repos: [repo('m1')], worktrees: [wt('m1')], sessions: [session('m1', 'aaaa1111-0000-0000-0000-000000000000')] });
    hub.onSnapshot('m2', { repos: [repo('m2')], worktrees: [wt('m2')], sessions: [session('m2', 'bbbb2222-0000-0000-0000-000000000000', { peerName: 'api-2b' })] });
    const st = hub.uiState(true);
    expect(st.repos).toHaveLength(1);
    expect(st.repos[0]!.checkouts.map((c) => c.machineId).sort()).toEqual(['m1', 'm2']);
    expect(st.sessions.map((s) => s.handle).sort()).toEqual(['web-aaaa', 'web-bbbb']);
    // branch fix/42-login suggests issue 42 (GitHub data not loaded, so it is not filtered)
    expect(st.sessions[0]!.suggestions[0]).toMatchObject({ number: 42, source: 'branch' });
    hub.stop();
  });

  it('resolves message targets by handle, peer name or id, preferring live sessions', () => {
    const hub = makeHub();
    connect(hub, 'm1', 'DESKTOP');
    hub.onSnapshot('m1', {
      repos: [repo('m1')],
      worktrees: [wt('m1')],
      sessions: [session('m1', 'aaaa1111-0000-0000-0000-000000000000'), session('m1', 'cccc3333-0000-0000-0000-000000000000', { presence: 'ended', peerName: 'old-name' })],
    });
    expect(hub.resolveTarget('web-aaaa')?.sessionId).toMatch(/^aaaa/);
    expect(hub.resolveTarget('@WEB-1A')?.sessionId).toMatch(/^aaaa/);
    expect(hub.resolveTarget('old-name')?.sessionId).toMatch(/^cccc/);
    expect(hub.resolveTarget('cccc3333')?.sessionId).toMatch(/^cccc/);
    expect(hub.resolveTarget('nobody')).toBeUndefined();
    hub.stop();
  });

  it('routes a message to the right machine and links the two sessions', async () => {
    const hub = makeHub();
    const calls: { method: string; params: unknown }[] = [];
    connect(hub, 'm1', 'DESKTOP');
    connect(hub, 'm2', 'LAPTOP', calls);
    hub.onSnapshot('m1', { repos: [repo('m1')], worktrees: [wt('m1')], sessions: [session('m1', 'aaaa1111-0000-0000-0000-000000000000')] });
    hub.onSnapshot('m2', { repos: [repo('m2')], worktrees: [wt('m2')], sessions: [session('m2', 'bbbb2222-0000-0000-0000-000000000000', { peerName: 'api-2b' })] });
    const r = (await hub.handleAgentCall('m1', 'message.send', { fromKey: 'm1|aaaa1111-0000-0000-0000-000000000000', to: 'web-bbbb', text: 'ping' })) as { state: string };
    expect(r.state).toBe('delivered');
    expect(calls[0]!.method).toBe('mailbox.deliver');
    expect((calls[0]!.params as { text: string }).text).toContain('Reply with: clamux-msg send web-aaaa');
    const links = hub.uiState(true).links;
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ kind: 'messages', messageCount: 1 });
    await expect(hub.handleAgentCall('m2', 'message.send', { fromKey: 'm1|aaaa1111-0000-0000-0000-000000000000', to: 'web-bbbb', text: 'x' })).rejects.toThrow('unknown sender');
    hub.stop();
  });
});

describe('plan limits', () => {
  it('keeps the plan limits an agent reports on its machine, and only usable ones', () => {
    const hub = makeHub();
    connect(hub, 'm2', 'lab');
    const limits = { fiveHour: { usedPct: 42, resetsAt: 2_000_000 }, sevenDay: { usedPct: 18 }, at: 1_000_000 };
    hub.onAgentEvent('m2', { type: 'machine', patch: { limits, statusLine: 'clamux', statusLineScript: '/home/me/.clamux/statusline.mjs' } });
    expect(hub.machines.get('m2')).toMatchObject({ limits, statusLine: 'clamux', statusLineScript: '/home/me/.clamux/statusline.mjs' });
    // a broken report changes nothing
    hub.onAgentEvent('m2', { type: 'machine', patch: { limits: { at: 'soon' }, statusLine: 'maybe' } } as never);
    expect(hub.machines.get('m2')).toMatchObject({ limits, statusLine: 'clamux' });
    // and an unknown machine is ignored
    hub.onAgentEvent('nope', { type: 'machine', patch: { limits } });
    expect(hub.machines.has('nope')).toBe(false);
  });
});

describe('resume with Remote Control', () => {
  it('passes Remote Control on to the agent only when asked', async () => {
    const hub = makeHub();
    const calls: { method: string; params: unknown }[] = [];
    connect(hub, 'm2', 'lab', calls);
    const id = 'cccc3333-0000-0000-0000-000000000000';
    hub.onSnapshot('m2', { repos: [repo('m2')], worktrees: [wt('m2')], sessions: [session('m2', id, { presence: 'ended' })] });
    await hub.handleUiCall('session.resume', { key: `m2|${id}`, remoteControl: true, model: 'opus' });
    await hub.handleUiCall('session.resume', { key: `m2|${id}`, remoteControl: 'yes' });
    const resumes = calls.filter((c) => c.method === 'session.resume').map((c) => c.params as { remoteControl?: boolean; model?: string });
    expect(resumes.map((r) => r.remoteControl)).toEqual([true, false]);
    expect(resumes[0]!.model).toBe('opus');
  });
});

describe('worktrees that have been on the map', () => {
  it('are kept until archived, through settings changes and back out of the archive', async () => {
    const hub = makeHub();
    connect(hub, 'm2', 'lab');
    hub.onSnapshot('m2', { repos: [repo('m2')], worktrees: [wt('m2')], sessions: [session('m2', 'aaaa1111-0000-0000-0000-000000000000')] });
    const settings = () => (hub as unknown as { store: { data: { settings: { keptWorktrees?: string[] } } } }).store.data.settings;
    expect(settings().keptWorktrees).toEqual([wt('m2').id]);
    // another setting changes: they stay
    await hub.handleUiCall('settings.update', { patch: { recentHours: 12 } });
    expect(settings().keptWorktrees).toEqual([wt('m2').id]);
    // archived, then taken out of the archive: still kept
    await hub.handleUiCall('settings.update', { patch: { archivedWorktrees: [wt('m2').id] } });
    await hub.handleUiCall('settings.update', { patch: { archivedWorktrees: [] } });
    expect(settings().keptWorktrees).toEqual([wt('m2').id]);
    // and the dashboard cannot set them
    await hub.handleUiCall('settings.update', { patch: { keptWorktrees: [] } });
    expect(settings().keptWorktrees).toEqual([wt('m2').id]);
  });
});
