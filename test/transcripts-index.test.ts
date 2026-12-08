import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptIndex } from '../src/agent/transcripts.js';

const S = '11111111-2222-3333-4444-555555555555';
const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: S, cwd: 'C:\repo', isSidechain: false, ...o }) + '\n';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('TranscriptIndex', () => {
  it('indexes, tails appends (including a half-written line) and forgets deleted files', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-tx-'));
    dirs.push(root);
    const proj = path.join(root, 'projects', 'C--repo');
    mkdirSync(proj, { recursive: true });
    const file = path.join(proj, `${S}.jsonl`);
    writeFileSync(file, line({ type: 'user', timestamp: '2026-12-07T10:00:00Z', message: { content: 'first prompt' } }) + line({ type: 'ai-title', aiTitle: 'Title one' }));
    const idx = new TranscriptIndex(path.join(root, 'projects'), path.join(root, 'cache.json'));
    await idx.start();
    try {
      expect(idx.bySession(S)?.meta).toMatchObject({ firstPrompt: 'first prompt', aiTitle: 'Title one', promptCount: 1 });
      expect([...idx.sessionIds()]).toEqual([S]);

      // an append that ends mid-line: only the complete line counts
      const next = line({ type: 'user', timestamp: '2026-12-07T10:05:00Z', message: { content: 'second prompt' } });
      appendFileSync(file, next + line({ type: 'ai-title', aiTitle: 'Title two' }).slice(0, 20));
      await (idx as unknown as { update(f: string): Promise<void> }).update(file);
      expect(idx.bySession(S)?.meta).toMatchObject({ lastPrompt: 'second prompt', aiTitle: 'Title one', promptCount: 2 });

      // the rest of the line arrives
      appendFileSync(file, line({ type: 'ai-title', aiTitle: 'Title two' }).slice(20));
      await (idx as unknown as { update(f: string): Promise<void> }).update(file);
      expect(idx.bySession(S)?.meta.aiTitle).toBe('Title two');

      const convo = await idx.conversation(S);
      expect(convo.items.map((c) => c.text)).toEqual(['first prompt', 'second prompt']);
      expect(convo.more).toBe(false);

      rmSync(file);
      await (idx as unknown as { update(f: string): Promise<void> }).update(file);
      expect(idx.bySession(S)).toBeUndefined();
      expect(idx.sessionIds().size).toBe(0);
    } finally {
      idx.stop();
    }
  });
});
