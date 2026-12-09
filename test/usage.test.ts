// Weighted usage: list-price weights and the per-session index over transcripts.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { UsageIndex } from '../src/agent/usage.js';
import { costOf, priceOf, tokensOf } from '../src/shared/pricing.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'clamux-usage-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('pricing', () => {
  it('weighs input, cache writes (5 min / 1 h), cache reads and output by model', () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read; writes 1.25x / 2x input
    const u = { input_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 }, cache_read_input_tokens: 10_000_000, output_tokens: 1_000_000 };
    expect(costOf('claude-opus-5-5', u)).toBeCloseTo(4 + 4 * 1.25 + 4 * 2 + 0.2 * 10 + 20, 6);
    expect(costOf('claude-opus-5-5[1m]', u)).toBeCloseTo(costOf('claude-opus-5-5', u), 9);
    // no own cache-read price: 0.1 x input
    expect(costOf('claude-sonnet-4-6', { cache_read_input_tokens: 1_000_000 })).toBeCloseTo(0.3, 9);
    // fast mode costs twice as much
    expect(costOf('claude-opus-5-5', { output_tokens: 1_000_000, speed: 'fast' })).toBeCloseTo(40, 9);
    // Haiku 5.5: higher price past 100K prompt tokens
    expect(costOf('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1_000_000 })).toBeCloseTo(0.05 * 0.1 + 0.5, 9);
    expect(costOf('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 1_000_000 })).toBeCloseTo(0.2 * 0.5 + 2.5, 9);
    // a heavier model weighs more for the same tokens
    expect(costOf('claude-fable-5-2', { output_tokens: 1000 })).toBeGreaterThan(costOf('claude-sonnet-5-5', { output_tokens: 1000 }));
    // unknown models (Claude Code's own "<synthetic>" lines) weigh nothing
    expect(costOf('<synthetic>', { output_tokens: 1000 })).toBe(0);
    expect(priceOf(undefined)).toBeUndefined();
    expect(tokensOf({ input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 })).toBe(10);
  });
});

describe('usage index', () => {
  it('counts each response once, adds subagents to their session, keeps 5-hour and 7-day windows', async () => {
    const projects = path.join(root, 'projects');
    const dir = path.join(projects, 'C--work');
    const S = 'aaaaaaaa-0000-4000-8000-000000000001';
    mkdirSync(path.join(dir, S, 'subagents'), { recursive: true });
    const now = Date.now();
    const assistant = (id: string, at: number, output: number, block = 'text') =>
      `${JSON.stringify({ type: 'assistant', sessionId: S, timestamp: new Date(at).toISOString(), message: { id, model: 'claude-opus-5-5', content: [{ type: block }], usage: { input_tokens: 0, output_tokens: output } } })}\n`;
    const file = path.join(dir, `${S}.jsonl`);
    // one response written as three lines (thinking, text, tool use), all with the same usage
    writeFileSync(file, assistant('m1', now - 60_000, 1_000_000, 'thinking') + assistant('m1', now - 60_000, 1_000_000) + assistant('m1', now - 60_000, 1_000_000, 'tool_use'));
    // a response from two days ago (inside 7 days, outside 5 hours)
    appendFileSync(file, assistant('m2', now - 2 * 86_400_000, 1_000_000));
    // older than 7 days: ignored
    appendFileSync(file, assistant('m0', now - 8 * 86_400_000, 5_000_000));
    // a huge user line in between, and a line still being written
    appendFileSync(file, `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(5 * 1024 * 1024) } })}\n`);
    writeFileSync(path.join(dir, S, 'subagents', 'agent-1.jsonl'), assistant('s1', now - 120_000, 500_000));
    const cache = path.join(root, 'usage-cache.json');
    const idx = new UsageIndex(projects, cache);
    await idx.scan();
    let u = idx.totals().get(S)!;
    expect(u.h5.cost).toBeCloseTo(20 + 10, 6); // m1 + the subagent's s1
    expect(u.d7.cost).toBeCloseTo(20 + 10 + 20, 6); // + m2
    expect(u.h5.tokens).toBe(1_500_000);

    // new lines are read from where the last scan stopped; a half-written line waits
    const half = assistant('m3', now - 30_000, 2_000_000);
    appendFileSync(file, half.slice(0, 40));
    await idx.scan();
    expect(idx.totals().get(S)!.h5.cost).toBeCloseTo(30, 6);
    appendFileSync(file, half.slice(40));
    await idx.scan();
    expect(idx.totals().get(S)!.h5.cost).toBeCloseTo(30 + 40, 6);
    idx.stop();

    // a restart starts from the cache, without counting anything twice
    const again = new UsageIndex(projects, cache);
    await again.scan();
    u = again.totals().get(S)!;
    expect(u.h5.cost).toBeCloseTo(70, 6);
    expect(u.d7.cost).toBeCloseTo(90, 6);
    again.stop();
  });
});
