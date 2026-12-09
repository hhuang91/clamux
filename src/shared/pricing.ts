/**
 * What a Claude API call would cost at Anthropic's list prices (USD), used to weigh each
 * session's share of usage: heavier models, output and cache writes count for more, cache
 * reads for little. Not a bill: a subscription is not charged per token, and the plan limits'
 * exact formula is not published. Prices are per million tokens (Claude API, 2026-11).
 */

interface Price {
  input: number;
  output: number;
  /** cache read price where the model has its own; otherwise 0.1 × input */
  cacheRead?: number;
}

/** First match wins. Unknown models of a family fall back to that family's oldest listed price. */
const PRICES: [RegExp, Price][] = [
  [/(fable|mythos)-5-2/, { input: 8, output: 40, cacheRead: 0.2 }],
  [/(fable|mythos)-5/, { input: 10, output: 50 }],
  [/opus-5-5/, { input: 4, output: 20, cacheRead: 0.2 }],
  [/opus/, { input: 5, output: 25 }],
  [/sonnet-5-5/, { input: 2, output: 10, cacheRead: 0.1 }],
  [/sonnet-5/, { input: 2, output: 10 }],
  [/sonnet/, { input: 3, output: 15 }],
  [/haiku-5-5/, { input: 0.1, output: 0.5 }],
  [/haiku/, { input: 1, output: 5 }],
];

/** Claude Haiku 5.5 costs more for prompts over 100K tokens. */
const HAIKU_55_LONG: Price = { input: 0.5, output: 2.5 };

/** "claude-opus-5-5[1m]" -> "claude-opus-5-5" */
function normModel(model: string): string {
  return model.toLowerCase().replace(/\[[^\]]*\]$/, '');
}

export function priceOf(model: string | undefined): Price | undefined {
  return model ? PRICES.find(([re]) => re.test(normModel(model)))?.[1] : undefined;
}

/** The usage object of an assistant message in a transcript (every field optional). */
export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  speed?: string;
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** Tokens the call processed (all input kinds plus output). */
export function tokensOf(u: TokenUsage): number {
  return n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
}

/** USD at list price; 0 for unknown models (such as Claude Code's own "<synthetic>" messages). */
export function costOf(model: string | undefined, u: TokenUsage): number {
  let p = priceOf(model);
  if (!p) return 0;
  const input = n(u.input_tokens);
  const read = n(u.cache_read_input_tokens);
  const write = n(u.cache_creation_input_tokens);
  const write1h = Math.min(write, n(u.cache_creation?.ephemeral_1h_input_tokens));
  const write5m = write - write1h;
  if (/haiku-5-5/.test(normModel(model!)) && input + read + write > 100_000) p = HAIKU_55_LONG;
  const perToken = (x: number) => x / 1_000_000;
  const cost =
    input * perToken(p.input) +
    write5m * perToken(p.input * 1.25) +
    write1h * perToken(p.input * 2) +
    read * perToken(p.cacheRead ?? p.input * 0.1) +
    n(u.output_tokens) * perToken(p.output);
  // fast mode runs at twice the price
  return u.speed === 'fast' ? cost * 2 : cost;
}
