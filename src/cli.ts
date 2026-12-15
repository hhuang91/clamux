#!/usr/bin/env node
/**
 * clamux: command center for Claude Code sessions.
 *
 *   clamux hub     [--port 7370] [--lan] [--open] [--no-agent]   run the command center (+ this machine's agent)
 *   clamux agent   --hub <url> --token <token> [--label name]     run the helper on another machine
 *   clamux token                                                 show how to pair another machine
 *   clamux status                                                is clamux running here?
 *   clamux doctor                                                check git / gh / claude / terminal
 *   clamux plugin install [--yes]                                add the Claude Code plugin (hooks + messaging)
 *   clamux msg peers | send <handle> <text>                      message sessions from a shell
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from './agent/agent.js';
import { STATUS_LINE_FILE, statusLineSetup } from './agent/planLimits.js';
import { startLocalServer } from './agent/localServer.js';
import { HubClient } from './agent/remote.js';
import { Hub, type AgentConn } from './hub/hub.js';
import { startServer } from './hub/server.js';
import { startDemo } from './hub/demo.js';
import { autostartVbs } from './autostart.js';
import { installPlugin, writePlugin } from './plugin.js';
import { PROTOCOL_VERSION } from './shared/protocol.js';
import { claudeDir, clamuxHome, loadConfig, newToken, saveConfig, VERSION, type ClamuxConfig } from './util/config.js';
import { launchDetached, run, which } from './util/exec.js';
import { logger } from './util/log.js';

const log = logger('clamux');

interface Args {
  _: string[];
  [k: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) out[k] = v;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith('-')) out[k] = argv[++i]!;
      else out[k] = true;
    } else if (a === '-h') out.help = true;
    else out._.push(a);
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function thisFile(): string {
  return fileURLToPath(import.meta.url);
}

/** dist/clamux.mjs when bundled, src/cli.ts when run with tsx. */
function isBundle(): boolean {
  return thisFile().endsWith('.mjs');
}

declare const __CLAMUX_WEB_FILES__: Record<string, string> | undefined;

/**
 * The UI on disk, in clamux's own checkout only (a rebuilt page shows up without a hub restart).
 * A lone clamux.mjs uses the UI inside it, never a "web" folder that happens to be next to it.
 */
function webDir(): string | undefined {
  const root = path.join(path.dirname(thisFile()), '..'); // of dist/clamux.mjs and of src/cli.ts
  const dir = path.join(root, 'dist', 'web');
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: string };
    return pkg.name === 'clamux' && existsSync(path.join(dir, 'index.html')) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** The UI inside clamux.mjs: path -> text. */
function webFiles(): Record<string, string> | undefined {
  return typeof __CLAMUX_WEB_FILES__ !== 'undefined' ? __CLAMUX_WEB_FILES__ : undefined;
}

function openBrowser(url: string): void {
  const p =
    process.platform === 'win32'
      ? launchDetached('rundll32', ['url.dll,FileProtocolHandler', url])
      : launchDetached(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
  p.catch(() => undefined);
}

function attachLocalAgent(hub: Hub, agent: Agent): AgentConn {
  const conn: AgentConn = {
    machineId: agent.machine.id,
    local: true,
    call: (m, p) => agent.call(m, p),
    close: () => undefined,
  };
  agent.on('delta', (d) => hub.onDelta(conn.machineId, d));
  agent.on('event', (e) => hub.onAgentEvent(conn.machineId, e));
  agent.hub = { call: (m, p) => hub.handleAgentCall(conn.machineId, m, p) };
  hub.attachAgent(conn, { t: 'hello', protocol: PROTOCOL_VERSION, machine: agent.machine });
  return conn;
}

function onExit(fn: () => void): void {
  let done = false;
  const handler = () => {
    if (done) return;
    done = true;
    try {
      fn();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  process.on('SIGHUP', handler);
}

/** A long-running hub / agent logs unexpected errors instead of dying (and taking sessions' mailboxes with it). */
function stayAlive(): void {
  process.on('unhandledRejection', (err) => log.error('unexpected error (still running)', err));
  process.on('uncaughtException', (err) => log.error('unexpected error (still running)', err));
}

/**
 * A hub full of made-up machines, repos, issues and sessions (for trying the UI and for
 * screenshots). Uses a throwaway data folder; never reads ~/.claude, git or gh.
 */
async function cmdDemo(args: Args): Promise<void> {
  const port = Number(str(args.port) ?? 7390);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'clamux-demo-'));
  const token = newToken();
  const hub = new Hub({ dataDir, machineId: 'demo-studio', port, host: '127.0.0.1', token, bundleAvailable: false, demo: true });
  const server = await startServer(hub, { port, host: '127.0.0.1', token, webDir: webDir(), webFiles: webFiles(), bundlePath: undefined, dev: !!args.dev });
  startDemo(hub);
  const url = `http://127.0.0.1:${port}`;
  console.log(`
  [1m[38;5;209m◆ clamux[0m ${VERSION}  demo with made-up data
    UI        ${url}
`);
  if (args.open) openBrowser(url);
  onExit(() => {
    hub.stop();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
}

async function cmdHub(args: Args): Promise<void> {
  if (args.demo) return cmdDemo(args);
  stayAlive();
  const cfg = loadConfig();
  if (str(args.label)) {
    // the label is remembered; --port / --lan / --host only apply to this run
    cfg.machineLabel = str(args.label);
    saveConfig(cfg);
  }
  if (str(args.port)) cfg.hub.port = Number(args.port);
  if (args.lan) cfg.hub.host = '0.0.0.0';
  else if (str(args.host)) cfg.hub.host = str(args.host)!;
  const dev = !!args.dev;
  const hub = new Hub({
    dataDir: clamuxHome(),
    machineId: cfg.machineId,
    port: cfg.hub.port,
    host: cfg.hub.host,
    token: cfg.hub.token,
    bundleAvailable: isBundle(),
  });
  const server = await startServer(hub, {
    port: cfg.hub.port,
    host: cfg.hub.host,
    token: cfg.hub.token,
    webDir: webDir(),
    webFiles: webFiles(),
    bundlePath: isBundle() ? thisFile() : undefined,
    dev,
  });
  const url = `http://${cfg.hub.host === '0.0.0.0' ? '127.0.0.1' : cfg.hub.host}:${cfg.hub.port}`;
  let agent: Agent | undefined;
  if (!args['no-agent']) {
    agent = new Agent({ config: cfg, isHub: true, claudeDir: claudeDir() });
    attachLocalAgent(hub, agent);
    try {
      await startLocalServer(agent, cfg.agent.port);
    } catch (err) {
      log.warn(`hook endpoint not started: ${(err as Error).message}`);
    }
  }
  void hub.start().catch((err) => log.warn('github init failed', err));
  if (agent) {
    await agent.start();
    hub.onSnapshot(agent.machine.id, agent.snapshot());
  }
  const lines = [
    '',
    `  \x1b[1m\x1b[38;5;209m◆ clamux\x1b[0m ${VERSION}  command center is up`,
    `    UI        ${url}${dev ? '   (dev: use http://localhost:5173)' : ''}`,
    agent ? `    machine   ${agent.machine.label} · hooks on 127.0.0.1:${cfg.agent.port}` : '    machine   (no local agent)',
    cfg.hub.host === '0.0.0.0' ? '    remote    other machines can connect; run `clamux token` for the pairing command' : '    remote    local only; restart with --lan to let other machines connect',
    '',
  ];
  console.log(lines.join('\n'));
  if (args.open) openBrowser(dev ? 'http://localhost:5173' : url);
  onExit(() => {
    agent?.stop();
    hub.stop();
    server.close();
  });
}

async function cmdAgent(args: Args): Promise<void> {
  stayAlive();
  const cfg = loadConfig();
  const hubUrl = str(args.hub) ?? cfg.agent.hubUrl;
  const token = str(args.token) ?? cfg.agent.token;
  if (!hubUrl || !token) {
    console.error('usage: clamux agent --hub ws://<hub-host>:7370 --token <token>   (see `clamux token` on the hub)');
    process.exitCode = 2;
    return;
  }
  if (str(args.label)) cfg.machineLabel = str(args.label);
  if (str(args.port)) cfg.agent.port = Number(args.port);
  cfg.agent.hubUrl = hubUrl;
  cfg.agent.token = token;
  saveConfig(cfg);
  const agent = new Agent({ config: cfg, isHub: false, claudeDir: claudeDir() });
  try {
    await startLocalServer(agent, cfg.agent.port);
  } catch (err) {
    log.warn(`hook endpoint not started: ${(err as Error).message}`);
  }
  const client = new HubClient(agent, hubUrl, token);
  client.start();
  await agent.start();
  console.log(`\n  \x1b[1m\x1b[38;5;209m◆ clamux agent\x1b[0m ${VERSION}  ${agent.machine.label} → ${hubUrl}\n`);
  onExit(() => {
    client.stop();
    agent.stop();
  });
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

function cmdToken(cfg: ClamuxConfig): void {
  const ips = lanAddresses();
  const host = ips[0] ?? '<this-machine-ip>';
  const base = `http://${host}:${cfg.hub.port}`;
  console.log(`\nHub token: ${cfg.hub.token}\n`);
  if (cfg.hub.host !== '0.0.0.0') console.log('Note: the hub only listens on 127.0.0.1. Start it with `clamux hub --lan` so other machines can connect.\n');
  console.log('On the other machine (needs Node.js 22+), PowerShell:');
  console.log(`  Invoke-WebRequest "${base}/clamux.mjs?token=${cfg.hub.token}" -OutFile clamux.mjs`);
  console.log(`  node clamux.mjs agent --hub ws://${host}:${cfg.hub.port} --token ${cfg.hub.token}`);
  console.log('\nmacOS / Linux:');
  console.log(`  curl -fLo clamux.mjs "${base}/clamux.mjs?token=${cfg.hub.token}"`);
  console.log(`  node clamux.mjs agent --hub ws://${host}:${cfg.hub.port} --token ${cfg.hub.token}`);
  if (ips.length > 1) console.log(`\nThis machine's addresses: ${ips.join(', ')}`);
  console.log(`\nDashboard from another device: ${base}/?token=${cfg.hub.token}\n`);
}

function get(port: number, p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function cmdStatus(cfg: ClamuxConfig): Promise<void> {
  const hub = await get(cfg.hub.port, '/api/health').catch(() => undefined);
  const agent = await get(cfg.agent.port, '/health').catch(() => undefined);
  console.log(`hub    ${hub?.status === 200 ? `running on port ${cfg.hub.port}` : 'not running'}`);
  console.log(`agent  ${agent?.status === 200 ? `running (hooks on port ${cfg.agent.port})` : 'not running'}`);
  console.log(`data   ${clamuxHome()}`);
}

async function cmdDoctor(cfg: ClamuxConfig): Promise<void> {
  const check = (ok: boolean, label: string, hint = '') => console.log(`${ok ? '\x1b[32m✔\x1b[0m' : '\x1b[33m!\x1b[0m'} ${label}${!ok && hint ? `  — ${hint}` : ''}`);
  const cd = claudeDir();
  check(existsSync(cd), `Claude Code data folder ${cd}`, 'set CLAUDE_CONFIG_DIR if you moved it');
  check(existsSync(path.join(cd, 'sessions')), 'live session registry (~/.claude/sessions)', 'needs a recent Claude Code (2.1.2xx+)');
  check(existsSync(path.join(cd, 'projects')), 'transcripts (~/.claude/projects)');
  check(!!which('git'), 'git on PATH');
  const gh = which('gh');
  check(!!gh, 'GitHub CLI (gh) on PATH', 'install it for issues / PRs');
  if (gh) {
    const r = await run('gh', ['auth', 'status'], { timeoutMs: 15_000 });
    check(r.code === 0, 'gh is logged in', 'run: gh auth login');
  }
  check(!!which('claude'), 'claude on PATH', 'needed to resume / start sessions');
  if (process.platform === 'win32') check(!!which('wt'), 'Windows Terminal (wt)', 'falls back to a classic console window');
  check(!!which('code'), 'VS Code (code) on PATH', 'only for "open in editor"');
  const plugin = existsSync(path.join(cd, 'plugins'))
    ? (await run('claude', ['plugin', 'list'], { timeoutMs: 30_000 }).catch(() => ({ stdout: '' }))).stdout.includes('clamux@clamux')
    : false;
  check(plugin, 'clamux Claude Code plugin installed', 'optional: `clamux plugin install` for permission alerts and messaging');
  const statusLine = statusLineSetup(cd, path.join(clamuxHome(), STATUS_LINE_FILE));
  check(
    statusLine === 'clamux',
    statusLine === 'other' ? 'status line: another command' : "clamux's status line in Claude Code's settings",
    statusLine === 'other' ? `pass its input on to clamux's too for plan limits (README: "Plan limits")` : 'optional: for plan limits (README: "Plan limits")',
  );
  await cmdStatus(cfg);
}

async function cmdMsg(args: Args): Promise<void> {
  const script = path.join(writePlugin(), 'clamux', 'scripts', 'clamux-msg.mjs');
  const r = await run(process.execPath, [script, ...args._.slice(1)], {});
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code ?? 1;
}

async function cmdAutostart(args: Args): Promise<void> {
  const sub = args._[1] ?? 'status';
  const mode = args.agent ? 'agent' : 'hub';
  const argv = [mode, ...(mode === 'hub' && args.lan ? ['--lan'] : [])];
  if (process.platform !== 'win32') {
    const cmd = `${process.execPath} ${thisFile()} ${argv.join(' ')}`;
    console.log(process.platform === 'darwin'
      ? `Add a LaunchAgent (~/Library/LaunchAgents/dev.clamux.plist) running:\n  ${cmd}\nor add it to System Settings › General › Login Items.`
      : `Add a systemd user service (~/.config/systemd/user/clamux.service) with:\n  ExecStart=${cmd}\nthen: systemctl --user enable --now clamux`);
    return;
  }
  const file = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'clamux.vbs');
  if (sub === 'on') {
    if (!isBundle()) {
      console.error('Build first (npm run build) and run this from dist/clamux.mjs (or the clamux command).');
      process.exitCode = 1;
      return;
    }
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, autostartVbs(process.execPath, thisFile(), argv, path.join(clamuxHome(), `${mode}.log`)));
    console.log(`clamux ${mode} will start hidden when you log in (${file}).\nLog: ${path.join(clamuxHome(), `${mode}.log`)}. Undo with: clamux autostart off`);
  } else if (sub === 'off') {
    const { rmSync } = await import('node:fs');
    rmSync(file, { force: true });
    console.log('clamux no longer starts at login.');
  } else {
    console.log(existsSync(file) ? `on (${file})` : 'off   (enable with: clamux autostart on [--lan] [--agent])');
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] ?? 'hub';
  if (args.help || cmd === 'help') {
    console.log(`clamux ${VERSION}

  clamux hub [--port 7370] [--lan] [--open]     run the command center (UI + this machine's agent)
  clamux hub --demo [--port 7390]               try the UI with made-up machines, repos and sessions
  clamux agent --hub <url> --token <token>      run the helper on another machine
  clamux token                                  print the pairing command for another machine
  clamux status | doctor                        check what is running / what is missing
  clamux plugin install [--yes]                 add the Claude Code plugin (status hooks + messaging)
  clamux msg peers | send <handle> <text>       message Claude sessions from a shell
  clamux autostart on|off [--lan] [--agent]     start clamux when you log in (Windows)
`);
    return;
  }
  if (args.version) {
    console.log(VERSION);
    return;
  }
  // only commands that need a stable machine id / token create ~/.clamux
  const cfg = loadConfig(cmd === 'hub' || cmd === 'agent' || cmd === 'token');
  switch (cmd) {
    case 'hub':
      return cmdHub(args);
    case 'agent':
      return cmdAgent(args);
    case 'token':
      return cmdToken(cfg);
    case 'status':
      return cmdStatus(cfg);
    case 'doctor':
      return cmdDoctor(cfg);
    case 'plugin':
      if (args._[1] === 'install') return installPlugin({ yes: !!args.yes });
      if (args._[1] === 'path') {
        console.log(writePlugin());
        return;
      }
      console.log('usage: clamux plugin install [--yes] | clamux plugin path');
      return;
    case 'msg':
      return cmdMsg(args);
    case 'autostart':
      return cmdAutostart(args);
    default:
      console.error(`unknown command: ${cmd} (try clamux --help)`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`clamux: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
