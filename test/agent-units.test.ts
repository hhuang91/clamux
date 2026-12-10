import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { assertUuid, cleanEnv, humanCommand, sanitizeEffort, sanitizeModel, sanitizeName } from '../src/agent/launcher.js';
import { Mailbox } from '../src/agent/mailbox.js';
import { mapStatus } from '../src/agent/agent.js';

class FakeRes extends EventEmitter {
  status = 0;
  body = '';
  writableEnded = false;
  writeHead(status: number) {
    this.status = status;
    return this;
  }
  end(body?: string) {
    this.body = body ?? '';
    this.writableEnded = true;
    this.emit('close');
    return this;
  }
}
const res = () => new FakeRes() as unknown as ServerResponse & FakeRes;
const S = '5e55a0d0-1111-4222-8333-444455556666';

describe('registry status', () => {
  it('never reads an unknown status as "needs you"', () => {
    expect(mapStatus('busy')).toBe('working');
    // the turn ended; only a background task still runs
    expect(mapStatus('shell')).toBe('idle');
    expect(mapStatus('idle')).toBe('idle');
    expect(mapStatus('waiting')).toBe('waiting');
    expect(mapStatus(undefined)).toBe('unknown');
    expect(mapStatus('some-future-status')).toBe('unknown');
  });
});

describe('launcher helpers', () => {
  it('only accepts real session ids', () => {
    expect(() => assertUuid(S)).not.toThrow();
    expect(() => assertUuid('5e55a0d0; rm -rf /')).toThrow();
  });
  it('keeps session names shell-safe', () => {
    expect(sanitizeName('#42 login fix')).toBe('#42 login fix');
    expect(sanitizeName(`x"; Remove-Item $env:USERPROFILE -Recurse; "`)).toBe("x Remove-Item env:USERPROFILE -Recurse");
    expect(sanitizeName('   ')).toBeUndefined();
  });
  it('strips variables a parent Claude Code session would leak', () => {
    process.env.CLAUDE_CODE_MESSAGING_TOKEN = 'secret';
    process.env.CLAUDECODE = '1';
    process.env.CLAUDE_CONFIG_DIR = 'keep-me';
    const env = cleanEnv();
    expect(env.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBe('keep-me');
    delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CONFIG_DIR;
  });
  it('shows a resume command for each platform', () => {
    expect(humanCommand('win32', 'C:\\dev\\x', { resume: S })).toBe(`cd "C:\\\\dev\\\\x"; claude --resume '${S}'`);
    expect(humanCommand('linux', "/home/me/it's", { resume: S })).toBe(`cd '/home/me/it'\\''s' && claude --resume '${S}'`);
  });
  it('passes a model and effort only when they are safe', () => {
    expect(humanCommand('win32', 'C:\\w', { resume: S, model: 'sonnet', effort: 'high' })).toBe(`cd "C:\\\\w"; claude --resume '${S}' --model 'sonnet' --effort 'high'`);
    expect(sanitizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5[1m]');
    expect(sanitizeModel(' opus ')).toBe('opus');
    for (const bad of ['--dangerously-skip-permissions', 'opus; rm -rf ~', "o'pus", '', 'x'.repeat(80), 42]) expect(sanitizeModel(bad)).toBeUndefined();
    expect(sanitizeEffort('max')).toBe('max');
    expect(sanitizeEffort('ultra')).toBeUndefined();
  });
  it('turns Remote Control on first, so its optional name never takes the prompt', () => {
    expect(humanCommand('win32', 'C:\\w', { resume: S, remoteControl: true, model: 'opus' })).toBe(`cd "C:\\\\w"; claude --remote-control --resume '${S}' --model 'opus'`);
    // a new session: named after the session, then the rest as before
    expect(humanCommand('linux', '/w', { sessionId: S, name: "web it's", remoteControl: true })).toBe(`cd '/w' && claude --remote-control 'web it'\\''s' --session-id '${S}' --name 'web it'\\''s'`);
    expect(humanCommand('linux', '/w', { resume: S, remoteControl: false })).toBe(`cd '/w' && claude --resume '${S}'`);
  });
  it('builds background session commands: --bg picks its own id, attach and plain subcommands are quoted', () => {
    // no name: --remote-control is followed by --bg, so nothing after it is taken as its name
    expect(humanCommand('linux', '/w', { background: true, sessionId: S, remoteControl: true, model: 'haiku' })).toBe(`cd '/w' && claude --remote-control --bg --model 'haiku'`);
    expect(humanCommand('linux', '/w', { background: true, resume: S, name: 'web' })).toBe(`cd '/w' && claude --bg --resume '${S}' --name 'web'`);
    expect(humanCommand('win32', 'C:\\w', { attach: '710c661b', resume: S })).toBe(`cd "C:\\\\w"; claude attach '710c661b'`);
    expect(humanCommand('linux', '/w', { args: ['stop', "71'0c"] })).toBe(`cd '/w' && claude 'stop' '71'\\''0c'`);
  });
});

describe('mailbox', () => {
  it('delivers to a waiting hook immediately', () => {
    const mb = new Mailbox();
    const r = res();
    mb.wait(S, 'w1', r);
    expect(mb.hasWaiter(S)).toBe(true);
    expect(mb.deliver(S, { messageId: 'm1', text: 'hello', at: 1 })).toBe('delivered');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).messages[0].text).toBe('hello');
    expect(mb.hasWaiter(S)).toBe(false);
  });
  it('queues until the hook polls again', () => {
    const mb = new Mailbox();
    const delivered: string[][] = [];
    mb.on('delivered', (_s: string, ids: string[]) => delivered.push(ids));
    expect(mb.deliver(S, { messageId: 'm1', text: 'a', at: 1 })).toBe('queued');
    expect(mb.deliver(S, { messageId: 'm2', text: 'b', at: 2 })).toBe('queued');
    const r = res();
    mb.wait(S, 'w1', r);
    expect(JSON.parse(r.body).messages.map((m: { text: string }) => m.text)).toEqual(['a', 'b']);
    expect(delivered).toEqual([['m1', 'm2']]);
  });
  it('a newer hook supersedes the older one; closing releases it', () => {
    const mb = new Mailbox();
    const old = res();
    const next = res();
    mb.wait(S, 'w1', old);
    mb.wait(S, 'w2', next);
    expect(old.status).toBe(410);
    expect(mb.hasWaiter(S)).toBe(true);
    mb.close(S);
    expect(next.status).toBe(410);
    expect(mb.hasWaiter(S)).toBe(false);
  });
});

describe('autostart', () => {
  it('writes a hidden, logged launch line with correct quoting', async () => {
    const { autostartVbs } = await import('../src/autostart.js');
    const vbs = autostartVbs('C:\Program Files\nodejs\node.exe', 'C:\Users\me\clamux\dist\clamux.mjs', ['hub', '--lan'], 'C:\Users\me\.clamux\hub.log');
    expect(vbs).toContain(
      'CreateObject("WScript.Shell").Run "cmd.exe /d /s /c """"C:\Program Files\nodejs\node.exe"" ""C:\Users\me\clamux\dist\clamux.mjs"" hub --lan > ""C:\Users\me\.clamux\hub.log"" 2>&1""", 0, False',
    );
  });
});
