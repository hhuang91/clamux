// Shared helpers for the clamux plugin scripts. No dependencies; must start fast.
import { readFileSync } from 'node:fs';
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
