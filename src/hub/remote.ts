/**
 * Remote access: this dashboard on the user's other computers, through tailcat
 * (github.com/tailscale/tailcat: WireGuard tunnels over Tailscale's relays, no account, no VPN).
 *
 * The hub runs `tailcat serve --key=<saved key> --allow=<paired devices> <tunnel port>`:
 * - The saved key (<data>/tailcat/hub.private.json, region fixed when made) keeps the address the
 *   same across restarts, so a command saved on the other computer keeps working. "New address"
 *   makes a new key: every old command stops working.
 * - --allow: only computers the user added (their tailcat client key) get through, so the
 *   command alone, leaked or not, opens nothing. No device: --allow=none (an empty list would
 *   let everyone in).
 * - The tunnel arrives on its own loopback port (server.ts, tunnelDoor): browsers there need no
 *   token (tailcat checked the device) but are not "this PC".
 * - A hub that died without stopping tailcat leaves it running, still letting in devices removed
 *   since: its pid is kept in a file and it is stopped on the next start.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deviceKey } from '../shared/remote.js';
import type { RemoteAccessView, RemoteDevice } from '../shared/types.js';
import { run, which } from '../util/exec.js';
import { JsonStore } from '../util/jsonFile.js';
import { logger } from '../util/log.js';

const log = logger('remote');

/** Opens and closes the tunnel's port on this PC (server.ts). */
export interface TunnelDoor {
  open(port: number): Promise<void>;
  close(): Promise<void>;
}

interface RemoteData {
  enabled: boolean;
  devices: RemoteDevice[];
  /** where tailcat is, when it is not on PATH */
  tailcatPath?: string;
}

/** The tunnel's port: the hub's + 2 (the agent's hook endpoint has + 1). */
export const tunnelPortFor = (hubPort: number): number => hubPort + 2;

/** tailcat reads --key as a path only when it has a "/" (a backslash path would be a key name). */
export function keyArg(file: string): string {
  return file.replace(/\\/g, '/');
}

export function serveArgs(keyFile: string, devices: RemoteDevice[], port: number): string[] {
  const allow = devices.length ? devices.map((d) => d.key).join(',') : 'none';
  return ['serve', '--json', `--key=${keyArg(keyFile)}`, `--allow=${allow}`, String(port)];
}

/** The address from `serve --json`'s first line: {"listenAddr":"tc..."} */
export function listenAddr(line: string): string | undefined {
  try {
    const v = JSON.parse(line) as { listenAddr?: unknown };
    return typeof v?.listenAddr === 'string' && /^tc[\w-]{20,}$/.test(v.listenAddr) ? v.listenAddr : undefined;
  } catch {
    return undefined;
  }
}

const RETRY_MS = [5_000, 15_000, 60_000, 300_000];
const DEMO_ADDRESS = 'tcpDEMOxQm4Ka2vR9cZ7nHwL3sBtY8eFjU1gP6dXkV0oNrA5iSyMhC2lTzW-made-up-for-the-demo';

export class RemoteAccess {
  private readonly store: JsonStore<RemoteData>;
  private readonly dir: string;
  private readonly keyFile: string;
  private readonly pidFile: string;
  private door: TunnelDoor | undefined;
  private doorOpen = false;
  private child: ChildProcess | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private failures = 0;
  private state: RemoteAccessView['state'] = 'off';
  private address: string | undefined;
  private error: string | undefined;
  /** up / down / restart run one at a time */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    readonly port: number,
    private readonly onChange: () => void,
    /** the demo hub: shows remote access on, runs nothing */
    private readonly demo = false,
  ) {
    this.dir = path.join(dataDir, 'tailcat');
    this.keyFile = path.join(this.dir, 'hub.private.json');
    this.pidFile = path.join(this.dir, 'serve.pid');
    this.store = new JsonStore<RemoteData>(path.join(dataDir, 'remote.json'), { enabled: false, devices: [] }, 0);
    const d = this.store.data;
    d.enabled = d.enabled === true;
    d.devices = (Array.isArray(d.devices) ? d.devices : []).filter((x) => x && deviceKey(x.key)).map((x) => ({ key: deviceKey(x.key)!, name: String(x.name ?? 'Computer').slice(0, 40), addedAt: Number(x.addedAt) || Date.now() }));
    if (demo) {
      d.enabled = true;
      d.devices = [{ key: `nodekey:${'5e'.repeat(32)}`, name: 'Laptop', addedAt: Date.now() - 3 * 86_400_000 }];
    }
  }

  view(): RemoteAccessView {
    const d = this.store.data;
    return { tailcat: this.demo ? 'tailcat' : (this.tailcat() ?? undefined), enabled: d.enabled, state: this.state, address: this.address, error: this.error, port: this.port, devices: d.devices };
  }

  /** server.ts hands over the tunnel's port; remote access starts if it was on. */
  attachDoor(door: TunnelDoor): void {
    this.door = door;
    this.killStale();
    if (this.store.data.enabled) this.enqueue(() => this.up());
  }

  /** For tests: the tunnel's port. */
  get tunnelDoor(): TunnelDoor | undefined {
    return this.door;
  }

  /** The hub is exiting: stop tailcat now (synchronous; the server closes the port). */
  stop(): void {
    clearTimeout(this.retryTimer);
    this.killChild();
  }

  async setEnabled(on: boolean): Promise<RemoteAccessView> {
    this.store.data.enabled = on;
    this.store.flush();
    this.failures = 0;
    await this.enqueue(() => (on ? this.up() : this.down()));
    return this.view();
  }

  async setTailcatPath(file: string): Promise<RemoteAccessView> {
    const f = file.trim();
    if (f && (!/^tailcat(\.exe)?$/i.test(path.basename(f)) || !existsSync(f))) throw new Error('that is not a tailcat program (tailcat, or tailcat.exe on Windows)');
    this.store.data.tailcatPath = f || undefined;
    this.store.flush();
    if (this.store.data.enabled) await this.enqueue(() => this.restart());
    else this.onChange();
    return this.view();
  }

  async addDevice(rawKey: unknown, rawName: unknown): Promise<RemoteAccessView> {
    const key = deviceKey(rawKey);
    if (!key) throw new Error('that is not a tailcat device key: it looks like nodekey: and 64 letters and digits');
    const d = this.store.data;
    const name = String(rawName ?? '').trim().slice(0, 40) || `Computer ${d.devices.length + 1}`;
    if (d.devices.some((x) => x.key === key)) throw new Error('that computer is already on the list');
    d.devices = [...d.devices, { key, name, addedAt: Date.now() }];
    this.store.flush();
    await this.afterDevices();
    return this.view();
  }

  async removeDevice(rawKey: unknown): Promise<RemoteAccessView> {
    const key = deviceKey(rawKey);
    const d = this.store.data;
    d.devices = d.devices.filter((x) => x.key !== key);
    this.store.flush();
    await this.afterDevices();
    return this.view();
  }

  /** A new key, so a new address: every command made with the old one stops working. */
  async newAddress(): Promise<RemoteAccessView> {
    await this.enqueue(async () => {
      this.killChild();
      if (!this.demo) rmSync(this.keyFile, { force: true });
      this.address = undefined;
      if (this.store.data.enabled) await this.up();
      else this.onChange();
    });
    return this.view();
  }

  // ───────────────────────────── internals ─────────────────────────────

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private tailcat(): string | null {
    const p = this.store.data.tailcatPath;
    if (p && existsSync(p)) return p;
    return which('tailcat');
  }

  /** Device changes apply at once: tailcat restarts with the new --allow (cutting off a removed one). */
  private async afterDevices(): Promise<void> {
    if (this.store.data.enabled) await this.enqueue(() => this.restart());
    else this.onChange();
  }

  private set(state: RemoteAccessView['state'], error?: string): void {
    this.state = state;
    this.error = error;
    this.onChange();
  }

  private async restart(): Promise<void> {
    this.killChild();
    await this.up();
  }

  private async up(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (!this.store.data.enabled || this.child) return;
    if (this.demo) {
      this.address = DEMO_ADDRESS;
      return this.set('on');
    }
    const tc = this.tailcat();
    if (!tc) return this.set('error', 'tailcat is not installed on this PC (or not on PATH)');
    if (!this.door) return this.set('error', 'the hub is not serving yet');
    this.set('starting');
    if (!existsSync(this.keyFile)) {
      mkdirSync(this.dir, { recursive: true });
      // the nearest relay region, baked into the key: the address stays the same at every start
      const r = await run(tc, ['genkey', `--key=${keyArg(this.keyFile)}`, '--fixed-region'], { timeoutMs: 60_000 });
      if (!existsSync(this.keyFile)) return this.set('error', `could not make a tailcat key: ${lastLine(r.stderr || r.stdout) || `exit ${r.code}`}`);
    }
    if (!this.doorOpen) {
      try {
        await this.door.open(this.port);
        this.doorOpen = true;
      } catch (err) {
        return this.set('error', (err as Error).message);
      }
    }
    let child: ChildProcess;
    try {
      child = spawn(tc, serveArgs(this.keyFile, this.store.data.devices, this.port), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return this.set('error', `could not run tailcat: ${(err as Error).message}`);
    }
    this.child = child;
    if (child.pid) {
      try {
        writeFileSync(this.pidFile, String(child.pid));
      } catch {
        /* best effort */
      }
    }
    let errText = '';
    let outBuf = '';
    child.stdout?.on('data', (b: Buffer) => {
      outBuf += b.toString();
      let nl: number;
      while ((nl = outBuf.indexOf('\n')) >= 0) {
        const addr = listenAddr(outBuf.slice(0, nl).trim());
        outBuf = outBuf.slice(nl + 1);
        if (addr && this.child === child) {
          this.address = addr;
          this.failures = 0;
          log.info(`remote access on (tunnel port ${this.port}, ${this.store.data.devices.length} device(s) allowed)`);
          this.set('on');
        }
      }
    });
    child.stderr?.on('data', (b: Buffer) => (errText = (errText + b.toString()).slice(-4000)));
    const ended = (why: string) => {
      if (this.child !== child) return; // stopped on purpose
      this.child = undefined;
      rmSync(this.pidFile, { force: true });
      log.warn(`tailcat stopped: ${why}`);
      this.set('error', `tailcat stopped: ${why}`);
      const delay = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]!;
      this.retryTimer = setTimeout(() => void this.enqueue(() => this.up()), delay);
    };
    child.on('error', (err) => ended(err.message));
    child.on('exit', (code) => ended(lastLine(errText) || `exit ${code}`));
  }

  private async down(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.killChild();
    this.address = undefined;
    if (this.doorOpen && this.door) {
      this.doorOpen = false;
      await this.door.close().catch(() => undefined);
    }
    this.set('off');
  }

  private killChild(): void {
    const c = this.child;
    this.child = undefined;
    if (c && c.exitCode === null) c.kill();
    rmSync(this.pidFile, { force: true });
  }

  /** A tailcat a previous hub left running (it would still let in devices removed since). */
  private killStale(): void {
    if (this.demo || !existsSync(this.pidFile)) return;
    const pid = Number(readFileSync(this.pidFile, 'utf8').trim());
    rmSync(this.pidFile, { force: true });
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isTailcat(pid)) return;
    try {
      process.kill(pid);
      log.info(`stopped the tailcat a previous hub left running (pid ${pid})`);
    } catch {
      /* already gone */
    }
  }
}

function isTailcat(pid: number): boolean {
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
        : execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 5000 });
    return /tailcat/i.test(out);
  } catch {
    return false;
  }
}

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#\s*/, '').trim())
    .filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
}
