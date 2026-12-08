// Artifact previews: what previewFile returns, and that an agent only reads files the session's
// own transcript says it shared or wrote.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { previewFile } from '../src/agent/artifacts.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-artifacts-'));
process.env.CLAMUX_HOME = path.join(root, 'home');

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('previewFile', () => {
  it('returns text whole, or only its head for thumbnails', async () => {
    const f = path.join(root, 'notes.md');
    writeFileSync(f, `# Title\n${'x'.repeat(5000)}`);
    expect(await previewFile(f)).toMatchObject({ type: 'text', truncated: false, size: 5008 });
    const head = await previewFile(f, 1000);
    expect(head).toMatchObject({ type: 'text', truncated: true, size: 5008 });
    expect(head.type === 'text' ? head.text.length : 0).toBe(1000);
    // a head larger than the file is just the file
    expect(await previewFile(f, 64 * 1024)).toMatchObject({ truncated: false });
  });

  it('inlines images and says why it cannot show something', async () => {
    const png = path.join(root, 'a.png');
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(await previewFile(png)).toEqual({ type: 'image', mime: 'image/png', data: 'iVBORw==', size: 4 });
    expect(await previewFile(path.join(root, 'gone.md'))).toMatchObject({ type: 'none' });
    expect(await previewFile(root)).toMatchObject({ type: 'none' });
    const bin = path.join(root, 'blob.bin');
    writeFileSync(bin, 'x');
    expect(await previewFile(bin)).toMatchObject({ type: 'none', size: 1 });
  });
});

describe('agent artifact requests', () => {
  it('only touch files the session itself shared or wrote', async () => {
    const claudeDir = path.join(root, 'claude');
    const work = path.join(root, 'work');
    mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
    mkdirSync(work, { recursive: true });
    const shared = path.join(work, 'chart.svg');
    const secret = path.join(work, 'secret.txt');
    writeFileSync(shared, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(secret, 'not yours');
    const S = 'cccccccc-0000-4000-8000-000000000003';
    const other = 'dddddddd-0000-4000-8000-000000000004';
    const project = path.join(claudeDir, 'projects', work.replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(project, { recursive: true });
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ sessionId: S, cwd: work, timestamp: new Date().toISOString(), ...o })}\n`;
    writeFileSync(
      path.join(project, `${S}.jsonl`),
      line({ type: 'user', message: { content: 'Plot it' } }) +
        line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'SendUserFile', input: { files: [shared], caption: 'The chart' } }] } }),
    );

    const { Agent } = await import('../src/agent/agent.js');
    const { loadConfig } = await import('../src/util/config.js');
    const agent = new Agent({ config: loadConfig(), isHub: true, claudeDir });
    await agent.start();
    try {
      expect(await agent.call('artifact.preview', { sessionId: S, path: shared })).toMatchObject({ type: 'image', mime: 'image/svg+xml' });
      // same file, spelled differently (case, separators): still the session's own file
      const respelled = process.platform === 'win32' ? shared.toUpperCase().replace(/\\/g, '/') : shared;
      expect(await agent.call('artifact.preview', { sessionId: S, path: respelled })).toMatchObject({ type: 'image' });
      await expect(agent.call('artifact.preview', { sessionId: S, path: secret })).rejects.toThrow(/not a file this session/);
      await expect(agent.call('artifact.open', { sessionId: S, path: secret })).rejects.toThrow(/not a file this session/);
      await expect(agent.call('artifact.preview', { sessionId: S, path: path.join(work, '..', 'work', 'secret.txt') })).rejects.toThrow();
      // another session cannot borrow this session's files
      await expect(agent.call('artifact.preview', { sessionId: other, path: shared })).rejects.toThrow();
      await expect(agent.call('artifact.preview', { sessionId: '../etc', path: shared })).rejects.toThrow();
    } finally {
      agent.stop();
    }
  }, 30_000);
});
