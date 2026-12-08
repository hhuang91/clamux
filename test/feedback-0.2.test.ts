// Conversation paging, taking messages back out of the queue, the plugin's install state, and
// switching an existing worktree to another branch.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Mailbox } from '../src/agent/mailbox.js';
import { readPluginInstall } from '../src/agent/pluginState.js';
import { TranscriptIndex } from '../src/agent/transcripts.js';
import { Hub, type AgentConn } from '../src/hub/hub.js';
import type { ConversationPage } from '../src/shared/protocol.js';
import type { SessionInfo } from '../src/shared/types.js';
import { cmpVersion } from '../src/shared/version.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-fb-'));
process.env.CLAMUX_HOME = path.join(root, 'home');
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('conversation paging', () => {
  it('pages back through a long transcript without gaps or repeats, past lines bigger than a read chunk', async () => {
    const projects = path.join(root, 'claude', 'projects');
    const dir = path.join(projects, 'C--work');
    mkdirSync(dir, { recursive: true });
    const S = 'eeeeeeee-0000-4000-8000-000000000005';
    const file = path.join(dir, `${S}.jsonl`);
    const t0 = Date.UTC(2026, 11, 1);
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ sessionId: S, cwd: 'C:\\work', ...o })}\n`;
    writeFileSync(file, '');
    for (let i = 0; i < 300; i++) {
      appendFileSync(file, line({ type: 'user', timestamp: new Date(t0 + i * 60_000).toISOString(), message: { content: `prompt ${i}` } }));
      // a huge tool result (3 MB) now and then, like a big file read
      if (i % 100 === 50) appendFileSync(file, line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'z'.repeat(3 * 1024 * 1024) }] } }));
      appendFileSync(file, line({ type: 'assistant', timestamp: new Date(t0 + i * 60_000 + 1000).toISOString(), message: { content: [{ type: 'text', text: `reply ${i}` }, { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i}` } }] } }));
    }
    const idx = new TranscriptIndex(projects, path.join(root, 'home', 'tc.json'));
    await idx.start();
    try {
      const texts: string[] = [];
      let page: ConversationPage = await idx.conversation(S, { limit: 100 });
      expect(page.items.length).toBeGreaterThanOrEqual(100);
      expect(page.more).toBe(true);
      expect(page.items.at(-1)!.text).toBe('echo 299');
      texts.unshift(...page.items.map((i) => i.text));
      let rounds = 0;
      while (page.more && rounds++ < 20) {
        page = await idx.conversation(S, { limit: 100, before: page.start });
        texts.unshift(...page.items.map((i) => i.text));
      }
      expect(page.more).toBe(false);
      // every prompt, reply and tool call exactly once, in order
      const expected: string[] = [];
      for (let i = 0; i < 300; i++) expected.push(`prompt ${i}`, `reply ${i}`, `echo ${i}`);
      expect(texts).toEqual(expected);
      // positions only grow, and an entry's items are never split across pages
      const first = await idx.conversation(S, { limit: 2 });
      expect(first.items.map((i) => i.text)).toEqual(['reply 299', 'echo 299']);
      expect(first.items[0]!.pos).toBe(first.items[1]!.pos);
      expect(first.start).toBe(first.items[0]!.pos);
    } finally {
      idx.stop();
    }
  }, 60_000);
});

describe('taking a message back', () => {
  it('the agent mailbox drops a queued message, and knows when it is too late', () => {
    const mb = new Mailbox();
    const S = 'ffffffff-0000-4000-8000-000000000006';
    expect(mb.deliver(S, { messageId: 'm1', text: 'one', at: 1 })).toBe('queued');
    expect(mb.deliver(S, { messageId: 'm2', text: 'two', at: 2 })).toBe('queued');
    expect(mb.cancel(S, 'm1')).toBe('removed');
    expect(mb.queued(S)).toBe(1);
    expect(mb.cancel(S, 'nope')).toBe('absent');
    // the hook picks up what is left
    let body = '';
    const res = { writableEnded: false, on: () => undefined, writeHead: () => ({ end: (b: string) => (body = b) }) };
    mb.wait(S, 'w1', res as never);
    expect(JSON.parse(body).messages.map((m: { text: string }) => m.text)).toEqual(['two']);
    expect(mb.cancel(S, 'm2')).toBe('delivered');
  });

  it('the hub cancels undelivered messages, also on agents that are away or too old', async () => {
    const dir = mkdtempSync(path.join(root, 'hub-'));
    const hub = new Hub({ dataDir: dir, machineId: 'm1', port: 0, host: '127.0.0.1', token: 't', bundleAvailable: false });
    const calls: string[] = [];
    let answer: unknown = { state: 'queued' };
    const conn: AgentConn = { machineId: 'm2', local: false, call: async (method) => (calls.push(method), method === 'mailbox.cancel' ? answer : { state: 'queued' }), close: () => undefined };
    hub.attachAgent(conn, {
      t: 'hello',
      protocol: 1,
      machine: { id: 'm2', hostname: 'lab', label: 'lab', platform: 'linux', user: 'me', homeDir: '/home/me', claudeDir: '/home/me/.claude', agentVersion: 'test', capabilities: { git: true, gh: false, claude: true, terminal: true, editor: false } },
    });
    const s = (id: string): SessionInfo => ({ key: `m2|${id}`, sessionId: id, machineId: 'm2', presence: 'live', activity: 'idle', cwd: '/w', cwdExists: true });
    hub.onSnapshot('m2', { repos: [], worktrees: [], sessions: [s('aaaaaaaa-0000-4000-8000-000000000001')] });
    const key = 'm2|aaaaaaaa-0000-4000-8000-000000000001';

    const m1 = (await hub.handleUiCall('message.send', { to: key, text: 'first' })) as { id: string; state: string };
    expect(m1.state).toBe('queued');
    answer = { result: 'removed' };
    expect(await hub.handleUiCall('message.cancel', { id: m1.id })).toMatchObject({ state: 'cancelled' });
    expect(calls).toContain('mailbox.cancel');

    // the session got it while we asked: it stays delivered
    const m2 = (await hub.handleUiCall('message.send', { to: key, text: 'second' })) as { id: string };
    answer = { result: 'delivered' };
    await expect(hub.handleUiCall('message.cancel', { id: m2.id })).rejects.toThrow(/too late/);
    expect(hub.uiState(true).messages.find((m) => m.id === m2.id)?.state).toBe('delivered');
    await expect(hub.handleUiCall('message.cancel', { id: m2.id })).rejects.toThrow(/already delivered/);

    // an agent that does not know mailbox.cancel: cancelled here, confirmed later
    const m3 = (await hub.handleUiCall('message.send', { to: key, text: 'third' })) as { id: string };
    answer = undefined;
    expect(await hub.handleUiCall('message.cancel', { id: m3.id })).toMatchObject({ state: 'cancelled', cancelPending: true });
    hub.stop();
  });
});

describe('plugin install state', () => {
  it("reads Claude Code's plugin files defensively", () => {
    const claude = path.join(root, 'claude-plugins');
    mkdirSync(path.join(claude, 'plugins'), { recursive: true });
    expect(readPluginInstall(claude)).toEqual({ installed: false, enabled: false });
    writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), '{ not json');
    expect(readPluginInstall(claude).installed).toBe(false);
    writeFileSync(
      path.join(claude, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'clamux@clamux': [{ scope: 'user', version: '0.1.0', installedAt: '2026-12-08T02:49:11.608Z' }] } }),
    );
    expect(readPluginInstall(claude)).toEqual({ installed: true, enabled: true, version: '0.1.0', installedAt: Date.parse('2026-12-08T02:49:11.608Z') });
    writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'clamux@clamux': false } }));
    expect(readPluginInstall(claude).enabled).toBe(false);
  });

  it('compares plugin versions numerically', () => {
    expect(cmpVersion('0.1.0', '0.2.0')).toBe(-1);
    expect(cmpVersion('0.10.0', '0.9.3')).toBe(1);
    expect(cmpVersion('1.0', '1.0.0')).toBe(0);
    expect(cmpVersion(undefined, '0.0.1')).toBe(-1);
  });
});

describe('switching an existing worktree to another branch', () => {
  it('lists branches, refuses one checked out elsewhere, switches and creates', async () => {
    const work = path.join(root, 'gitwork');
    const repoDir = path.join(work, 'app');
    const featureWt = path.join(work, 'app-feature');
    mkdirSync(repoDir, { recursive: true });
    const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', windowsHide: true }).trim();
    g(repoDir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repoDir, 'a.txt'), 'a');
    g(repoDir, 'add', '.');
    g(repoDir, 'commit', '-q', '-m', 'one');
    g(repoDir, 'branch', 'other');
    g(repoDir, 'worktree', 'add', '-q', '-b', 'feature', featureWt);

    const claudeDir = path.join(root, 'claude-git');
    mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
    mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    const { Agent } = await import('../src/agent/agent.js');
    const { loadConfig } = await import('../src/util/config.js');
    const agent = new Agent({ config: { ...loadConfig(), extraRepos: [repoDir] }, isHub: true, claudeDir });
    await agent.start();
    try {
      const list = (await agent.call('git.branches', { path: repoDir })) as { current?: string; local: { name: string; worktree?: string }[] };
      expect(list.current).toBe('main');
      expect(list.local.map((b) => b.name).sort()).toEqual(['feature', 'main', 'other']);
      expect(list.local.find((b) => b.name === 'feature')?.worktree?.replace(/\\/g, '/').toLowerCase()).toBe(featureWt.replace(/\\/g, '/').toLowerCase());

      await expect(agent.call('worktree.checkout', { path: repoDir, branch: 'feature', create: false })).rejects.toThrow(/checked out in another worktree/);
      await expect(agent.call('worktree.checkout', { path: repoDir, branch: 'nope', create: false })).rejects.toThrow(/no branch called/);
      await expect(agent.call('worktree.checkout', { path: repoDir, branch: 'other', create: true })).rejects.toThrow(/already exists/);
      await expect(agent.call('worktree.checkout', { path: repoDir, branch: '--force', create: true })).rejects.toThrow();
      await expect(agent.call('worktree.checkout', { path: work, branch: 'other', create: false })).rejects.toThrow(/not a worktree/);

      expect(await agent.call('worktree.checkout', { path: repoDir, branch: 'other', create: false })).toMatchObject({ ok: true, branch: 'other' });
      expect(g(repoDir, 'branch', '--show-current')).toBe('other');
      expect(await agent.call('worktree.checkout', { path: repoDir, branch: 'fix/42-login', create: true, base: 'main' })).toMatchObject({ ok: true });
      expect(g(repoDir, 'branch', '--show-current')).toBe('fix/42-login');
      // a new branch does not take its base as upstream
      expect(() => g(repoDir, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow();
      // what clamux shows follows the switch
      const wtNow = agent.snapshot().worktrees.find((w) => w.path.replace(/\\/g, '/').toLowerCase() === repoDir.replace(/\\/g, '/').toLowerCase());
      expect(wtNow?.branch).toBe('fix/42-login');
    } finally {
      agent.stop();
    }
  }, 60_000);
});
