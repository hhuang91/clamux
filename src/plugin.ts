/** Installs the clamux Claude Code plugin (hooks + mailbox + clamux-msg) from a local marketplace. */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { clamuxHome } from './util/config.js';
import { run, which } from './util/exec.js';

declare const __CLAMUX_PLUGIN_FILES__: Record<string, string> | undefined;

function collect(root: string, base = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) collect(full, base, out);
    else out[path.relative(base, full).split(path.sep).join('/')] = readFileSync(full, 'utf8');
  }
  return out;
}

export function pluginFiles(): Record<string, string> {
  if (typeof __CLAMUX_PLUGIN_FILES__ !== 'undefined' && __CLAMUX_PLUGIN_FILES__) return __CLAMUX_PLUGIN_FILES__;
  const root = fileURLToPath(new URL('../plugin/', import.meta.url));
  if (!existsSync(root)) throw new Error('plugin files not found');
  return collect(root);
}

export function pluginDir(): string {
  return path.join(clamuxHome(), 'claude-plugin');
}

/** Write the marketplace + plugin to ~/.clamux/claude-plugin. */
export function writePlugin(dir = pluginDir()): string {
  for (const [rel, content] of Object.entries(pluginFiles())) {
    const full = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    if (/\/(bin|scripts)\//.test(`/${rel}`)) {
      try {
        chmodSync(full, 0o755);
      } catch {
        /* windows */
      }
    }
  }
  return dir;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}

export async function installPlugin(opts: { yes: boolean }): Promise<void> {
  const dir = writePlugin();
  console.log(`Plugin files written to ${dir}`);
  if (!which('claude')) {
    console.log('\nThe `claude` CLI is not on PATH. Inside Claude Code run:');
    console.log(`  /plugin marketplace add ${dir}`);
    console.log('  /plugin install clamux@clamux');
    return;
  }
  const markets = await run('claude', ['plugin', 'marketplace', 'list'], { timeoutMs: 60_000 });
  const hasMarket = /\bclamux\b/.test(markets.stdout);
  const plugins = await run('claude', ['plugin', 'list'], { timeoutMs: 60_000 });
  const hasPlugin = /clamux@clamux/.test(plugins.stdout);
  const steps: string[][] = [];
  steps.push(hasMarket ? ['plugin', 'marketplace', 'update', 'clamux'] : ['plugin', 'marketplace', 'add', dir]);
  steps.push(hasPlugin ? ['plugin', 'update', 'clamux@clamux'] : ['plugin', 'install', 'clamux@clamux', '--scope', 'user']);
  console.log('\nThis changes your Claude Code configuration (user scope) by running:');
  for (const s of steps) console.log(`  claude ${s.join(' ')}`);
  console.log('\nThe plugin adds async hooks (status for the dashboard; nothing blocks Claude), a background');
  console.log('mailbox hook for clamux messages, `clamux-msg` on the Bash PATH and a small skill.');
  console.log('Disable any time with: claude plugin disable clamux@clamux');
  if (!opts.yes && !(await confirm('\nProceed?'))) {
    console.log('Nothing changed. Re-run with --yes to skip this question.');
    return;
  }
  for (const s of steps) {
    const r = await run('claude', s, { timeoutMs: 120_000 });
    const out = (r.stdout + r.stderr).trim();
    console.log(`$ claude ${s.join(' ')}\n${out}`);
    if (r.code !== 0) {
      console.log('\nThat step failed. You can run the commands above yourself, or inside Claude Code use /plugin.');
      return;
    }
  }
  console.log('\nDone. New Claude sessions pick the plugin up automatically; in running ones, type /reload-plugins.');
}
