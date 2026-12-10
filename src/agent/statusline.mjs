#!/usr/bin/env node
// clamux's status line for Claude Code (optional: see "Plan limits" in the clamux README).
//
// Claude Code runs it after each reply, with the session's state as JSON on stdin. It saves the
// plan's usage limits (the 5-hour and weekly windows, which Claude Code reports for Pro, Max and
// Ultra plans after a session's first reply) next to itself in plan-limits.json, where the clamux
// agent picks them up, and prints a short status line: model, context used, the two limits.
//
//   --quiet   save only, print nothing (for a status line of your own that passes its input on)
//
// The clamux agent installs it as ~/.clamux/statusline.mjs and keeps it current. Claude Code's
// input format is internal and changes between versions: every field is optional. No
// dependencies, and quick: Claude Code cancels a run that is still going when the next starts.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'plan-limits.json');
const quiet = process.argv.includes('--quiet');

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A window as clamux keeps it: the share used (0-100) and when it resets (ms). */
function windowOf(w) {
  const used = num(w?.used_percentage);
  if (used === undefined) return undefined;
  const resets = num(w?.resets_at);
  const out = { usedPct: Math.round(Math.min(100, Math.max(0, used)) * 10) / 10 };
  if (resets !== undefined && resets > 0) out.resetsAt = Math.round(resets * 1000);
  return out;
}

/** For the agent: when they change, else at most once a minute (so it can tell they are current). */
function save(limits) {
  const now = Date.now();
  try {
    const prev = JSON.parse(readFileSync(FILE, 'utf8'));
    const same = JSON.stringify([prev.fiveHour, prev.sevenDay]) === JSON.stringify([limits.fiveHour, limits.sevenDay]);
    if (same && now - (num(prev.at) ?? 0) < 60_000) return;
  } catch {
    /* none yet, or unreadable: write it */
  }
  try {
    writeFileSync(FILE, JSON.stringify({ ...limits, at: now }));
  } catch {
    /* best effort */
  }
}

const ESC = '\x1b[';
/** Close to a limit: yellow from 75%, red from 90%. */
function tone(pct, text) {
  if (pct >= 90) return `${ESC}31m${text}${ESC}0m`;
  if (pct >= 75) return `${ESC}33m${text}${ESC}0m`;
  return text;
}
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dayClock = (ms) => `${new Date(ms).toLocaleDateString([], { weekday: 'short' })} ${clock(ms)}`;

function limit(label, w, when) {
  if (!w) return undefined;
  const resets = w.resetsAt && w.resetsAt > Date.now() ? ` (resets ${when(w.resetsAt)})` : '';
  return tone(w.usedPct, `${label} ${Math.round(w.usedPct)}%`) + resets;
}

function line(input, fiveHour, sevenDay) {
  const parts = [];
  const model = input?.model?.display_name;
  if (typeof model === 'string' && model.trim()) parts.push(model.trim());
  const ctx = num(input?.context_window?.used_percentage);
  if (ctx !== undefined) parts.push(`ctx ${Math.round(ctx)}%`);
  for (const p of [limit('5h', fiveHour, clock), limit('week', sevenDay, dayClock)]) if (p) parts.push(p);
  return parts.join(' · ');
}

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  input = undefined;
}
const limits = input && typeof input === 'object' ? input.rate_limits : undefined;
const fiveHour = windowOf(limits?.five_hour);
const sevenDay = windowOf(limits?.seven_day);
if (fiveHour || sevenDay) save({ fiveHour, sevenDay });
if (!quiet) {
  const text = line(input, fiveHour, sevenDay);
  if (text) process.stdout.write(`${text}\n`);
}
