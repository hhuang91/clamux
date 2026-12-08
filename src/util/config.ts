import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_AGENT_PORT, DEFAULT_HUB_PORT } from '../shared/protocol.js';
import { readJson, writeJson } from './jsonFile.js';

declare const __CLAMUX_VERSION__: string | undefined;
export const VERSION: string = typeof __CLAMUX_VERSION__ === 'string' ? __CLAMUX_VERSION__ : '0.1.0-dev';

export type TerminalKind = 'auto' | 'wt' | 'cmd' | 'terminal' | 'iterm' | 'ghostty' | 'gnome-terminal' | 'konsole' | 'kitty' | 'wezterm' | 'custom';

export interface TerminalConfig {
  kind?: TerminalKind;
  /** Shell to run inside the terminal (default: pwsh/powershell on Windows, $SHELL elsewhere). */
  shell?: string;
  /** For kind=custom: argv; tokens {cwd} {title} {command} are substituted. */
  custom?: string[];
  /** wt: open a new tab in the current window (default) or a new window. */
  newWindow?: boolean;
}

export interface ClamuxConfig {
  machineId: string;
  machineLabel?: string;
  hub: { port: number; host: string; token: string };
  agent: { port: number; hubUrl?: string; token?: string };
  terminal?: TerminalConfig;
  /**
   * "Open in editor" command as argv; {path} is replaced by the folder. Default: VS Code.
   * e.g. ["wt.exe", "-w", "0", "nt", "-d", "{path}", "nvim", "."] or ["zed", "{path}"]
   */
  editor?: string[];
  /** Extra repo folders to always show, even without Claude sessions. */
  extraRepos?: string[];
}

export function clamuxHome(): string {
  return process.env.CLAMUX_HOME ?? path.join(os.homedir(), '.clamux');
}

export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
}

export function configPath(): string {
  return path.join(clamuxHome(), 'config.json');
}

export function newToken(): string {
  return randomBytes(18).toString('base64url');
}

export function loadConfig(persist = true): ClamuxConfig {
  const file = configPath();
  const raw = readJson<Partial<ClamuxConfig>>(file, {});
  const cfg: ClamuxConfig = {
    machineId: raw.machineId ?? randomUUID(),
    machineLabel: raw.machineLabel,
    hub: {
      port: raw.hub?.port ?? DEFAULT_HUB_PORT,
      host: raw.hub?.host ?? '127.0.0.1',
      token: raw.hub?.token ?? newToken(),
    },
    agent: {
      port: raw.agent?.port ?? DEFAULT_AGENT_PORT,
      hubUrl: raw.agent?.hubUrl,
      token: raw.agent?.token,
    },
    terminal: raw.terminal,
    editor: raw.editor,
    extraRepos: raw.extraRepos,
  };
  if (persist && JSON.stringify(raw) !== JSON.stringify(cfg)) {
    try {
      writeJson(file, cfg, true, 0o600); // holds the hub token: owner-only on POSIX
    } catch {
      /* read-only home? keep going */
    }
  }
  return cfg;
}

export function saveConfig(cfg: ClamuxConfig): void {
  writeJson(configPath(), cfg, true, 0o600);
}
