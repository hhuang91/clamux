/**
 * Whether the clamux plugin is installed and enabled in this machine's Claude Code, read
 * (never written) from Claude Code's own files. The formats are internal: every field is
 * optional and anything unexpected reads as "not installed".
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pluginFiles } from '../plugin.js';

export const PLUGIN_ID = 'clamux@clamux';

export interface PluginInstall {
  installed: boolean;
  enabled: boolean;
  version?: string;
  installedAt?: number;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readPluginInstall(claudeDir: string): PluginInstall {
  const reg = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json')) as { plugins?: Record<string, unknown> } | undefined;
  const raw = reg?.plugins?.[PLUGIN_ID];
  const entries = (Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []) as Record<string, unknown>[];
  const entry = entries.find((e) => e?.scope === 'user') ?? entries[0];
  if (!entry) return { installed: false, enabled: false };
  const settings = readJson(path.join(claudeDir, 'settings.json')) as { enabledPlugins?: Record<string, unknown> } | undefined;
  const at = typeof entry.installedAt === 'string' ? Date.parse(entry.installedAt) : NaN;
  return {
    installed: true,
    // Claude Code records `false` when a plugin is disabled; a missing entry means it never was
    enabled: settings?.enabledPlugins?.[PLUGIN_ID] !== false,
    version: typeof entry.version === 'string' ? entry.version : undefined,
    installedAt: Number.isFinite(at) ? at : undefined,
  };
}

let bundled: string | undefined;

/** The plugin version this clamux build ships (and `clamux plugin install` installs). */
export function bundledPluginVersion(): string | undefined {
  if (bundled === undefined) {
    try {
      const manifest = pluginFiles()['clamux/.claude-plugin/plugin.json'];
      bundled = manifest ? String(JSON.parse(manifest).version ?? '') : '';
    } catch {
      bundled = '';
    }
  }
  return bundled || undefined;
}
