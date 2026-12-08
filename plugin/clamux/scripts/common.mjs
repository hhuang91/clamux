// Shared helpers for the clamux plugin scripts. No dependencies; must start fast.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function clamuxHome() {
  return process.env.CLAMUX_HOME || join(homedir(), '.clamux');
}

/** Port of the local clamux agent (from ~/.clamux/config.json, default 7371). */
export function agentPort() {
  if (process.env.CLAMUX_AGENT_PORT) return Number(process.env.CLAMUX_AGENT_PORT);
  try {
    const cfg = JSON.parse(readFileSync(join(clamuxHome(), 'config.json'), 'utf8'));
    if (cfg?.agent?.port) return Number(cfg.agent.port);
  } catch {
    /* defaults */
  }
  return 7371;
}

/** This plugin's version (from its manifest), sent along so clamux can tell sessions running old hooks. */
export function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version || '';
  } catch {
    return '';
  }
}

/**
 * Whether the Claude Code session is still running, from Claude Code's own registry
 * (~/.claude/sessions/<pid>.json, read only). Unknown counts as alive.
 */
export function sessionAlive(sessionId) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions');
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return true;
  }
  for (const n of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(dir, n), 'utf8'));
    } catch {
      continue;
    }
    if (entry?.sessionId !== sessionId) continue;
    const pid = Number(entry.pid ?? n.replace(/\.json$/, ''));
    if (!pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }
  return false;
}

export function readStdin() {
  return new Promise((resolve) => {
    let input = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (input += d));
    process.stdin.on('end', () => resolve(input));
    process.stdin.on('error', () => resolve(input));
  });
}
