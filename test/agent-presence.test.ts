// Integration test of the live / ended / interrupted logic with real processes and a fake
// ~/.claude: a registry file pointing at a running process means live; the file disappearing
// is a clean exit; the process dying with the file left behind is a crash.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-presence-'));
process.env.CLAMUX_HOME = path.join(root, 'home');
const claudeDir = path.join(root, 'claude');
const work = path.join(root, 'work');
mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
mkdirSync(work, { recursive: true });

const children: ChildProcess[] = [];
function sleeper(): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  children.push(c);
  return c;
}

function register(pid: number, sessionId: string): string {
  const file = path.join(claudeDir, 'sessions', `${pid}.json`);
  writeFileSync(file, JSON.stringify({ pid, sessionId, cwd: work, startedAt: Date.now(), status: 'idle', updatedAt: Date.now(), name: 'work-1a', kind: 'interactive' }));
  return file;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterAll(() => {
  for (const c of children) c.kill();
  rmSync(root, { recursive: true, force: true });
});

describe('session presence', () => {
  it('tells a clean exit from a crash', async () => {
    const { Agent } = await import('../src/agent/agent.js');
    const { loadConfig } = await import('../src/util/config.js');
    const agent = new Agent({ config: loadConfig(), isHub: true, claudeDir });
    const transitions: string[] = [];
    agent.on('delta', (d: { upsert: { sessions?: { sessionId: string; presence: string }[] } }) => {
      for (const s of d.upsert.sessions ?? []) transitions.push(`${s.sessionId}:${s.presence}`);
    });
    await agent.start();
    try {
      const A = 'aaaaaaaa-0000-4000-8000-000000000001';
      const B = 'bbbbbbbb-0000-4000-8000-000000000002';
      const a = sleeper();
      const b = sleeper();
      const fileA = register(a.pid!, A);
      register(b.pid!, B);
      await agent.registry.refresh();
      await sleep(400);
      expect(agent.sessionById(A)?.presence).toBe('live');
      expect(agent.sessionById(B)?.presence).toBe('live');

      // A exits normally: Claude Code removes its registry file
      rmSync(fileA);
      await agent.registry.refresh();
      await sleep(400);
      expect(agent.sessionById(A)?.presence ?? 'ended').toBe('ended');
      expect(transitions).not.toContain(`${A}:interrupted`);

      // B's process dies and leaves its registry file behind (crash, forced reboot)
      b.kill();
      await sleep(500);
      await agent.registry.refresh();
      await sleep(400);
      expect(agent.sessionById(B)?.presence).toBe('interrupted');
    } finally {
      agent.stop();
    }
  }, 30_000);
});
