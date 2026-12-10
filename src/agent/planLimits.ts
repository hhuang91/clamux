/**
 * Plan usage limits from clamux's status line. The agent installs the script as
 * ~/.clamux/statusline.mjs (clamux's own folder; it never edits ~/.claude), the user adds it to
 * their Claude Code settings (see the README), and the script saves what Claude Code reports to
 * plan-limits.json next to itself, which the agent reads here.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlanLimits } from '../shared/planLimits.js';
import type { PlanLimits, StatusLineSetup } from '../shared/types.js';

declare const __CLAMUX_STATUSLINE__: string | undefined;

export const STATUS_LINE_FILE = 'statusline.mjs';
export const LIMITS_FILE = 'plan-limits.json';

/** The script's source (bundled into dist/clamux.mjs; read from src/agent when run from source). */
export function statusLineScript(): string {
  if (typeof __CLAMUX_STATUSLINE__ !== 'undefined' && __CLAMUX_STATUSLINE__) return __CLAMUX_STATUSLINE__;
  return readFileSync(fileURLToPath(new URL('./statusline.mjs', import.meta.url)), 'utf8');
}

/** Write the script to clamux's folder when it is missing or out of date; its path, or undefined. */
export function installStatusLine(home: string): string | undefined {
  const file = path.join(home, STATUS_LINE_FILE);
  try {
    const content = statusLineScript();
    let current: string | undefined;
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      current = undefined;
    }
    if (current !== content) writeFileSync(file, content);
    return file;
  } catch {
    return undefined;
  }
}

export function readPlanLimits(file: string): PlanLimits | undefined {
  try {
    return parsePlanLimits(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

/** Does Claude Code's user settings run clamux's status line? Read only. */
export function statusLineSetup(claudeDir: string, script?: string): StatusLineSetup {
  let command: unknown;
  try {
    command = (JSON.parse(readFileSync(path.join(claudeDir, 'settings.json'), 'utf8')) as { statusLine?: { command?: unknown } })?.statusLine?.command;
  } catch {
    return 'none';
  }
  if (typeof command !== 'string' || !command.trim()) return 'none';
  const cmd = norm(command);
  return /\.clamux\/statusline\.mjs/.test(cmd) || (!!script && cmd.includes(norm(script))) ? 'clamux' : 'other';
}
