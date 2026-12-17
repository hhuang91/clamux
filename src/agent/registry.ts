/**
 * Claude Code's live-session registry: ~/.claude/sessions/<pid>.json
 *
 * Each interactive claude process writes a small JSON file with its pid, session id,
 * cwd, display name (the one peers use with SendMessage) and busy/idle/waiting status.
 * The format is internal to Claude Code; every field is treated as optional.
 *
 * A file whose process is gone means the session died without exiting cleanly
 * (crash, forced reboot), which is exactly when the user wants a "resume" button.
 */
import { EventEmitter } from 'node:events';
import { promises as fsp, readFileSync, readlinkSync, watch, existsSync, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { run } from '../util/exec.js';
import { logger } from '../util/log.js';

const log = logger('registry');

export interface RegistryEntry {
  pid: number;
  sessionId: string;
  cwd: string;
  startedAt?: number;
  procStart?: string;
  version?: string;
  kind?: string;
  entrypoint?: string;
  name?: string;
  nameSource?: string;
  status?: string;
  updatedAt?: number;
  statusUpdatedAt?: number;
  bridgeSessionId?: string;
  messagingSocketPath?: string;
  /** background sessions (kind bg): their short id */
  jobId?: string;
  file: string;
  alive: boolean;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export function parseRegistryEntry(raw: unknown, file: string): Omit<RegistryEntry, 'alive'> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const pid = num(o.pid);
  const sessionId = str(o.sessionId);
  const cwd = str(o.cwd);
  if (!pid || !sessionId || !cwd) return undefined;
  return {
    pid,
    sessionId,
    cwd,
    startedAt: num(o.startedAt),
    procStart: str(o.procStart),
    version: str(o.version),
    kind: str(o.kind),
    entrypoint: str(o.entrypoint),
    name: str(o.name),
    nameSource: str(o.nameSource),
    status: str(o.status),
    updatedAt: num(o.updatedAt),
    statusUpdatedAt: num(o.statusUpdatedAt),
    bridgeSessionId: str(o.bridgeSessionId),
    messagingSocketPath: str(o.messagingSocketPath),
    jobId: str(o.jobId),
    file,
  };
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const CLAUDE_IMAGE = /claude|node|bun|deno/i;
/** The program file behind it: .../claude/versions/2.1.352, or one called claude, node, ... */
const CLAUDE_EXE = /[\\/]claude[\\/]versions[\\/]|[\\/](?:claude|node|bun|deno)[^\\/]*$/i;

/** When a process started (clock ticks since boot): field 22 of Linux's /proc/<pid>/stat. */
export function startTicks(stat: string): string | undefined {
  // the name, field 2, is in parentheses and may itself hold spaces and parentheses
  const v = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
  return v && /^\d+$/.test(v) ? v : undefined;
}

/** What Linux tells about a process; nothing elsewhere, or where it may not be read. */
function linuxProcess(pid: number): { exe?: string; started?: string } {
  if (process.platform !== 'linux') return {};
  const out: { exe?: string; started?: string } = {};
  try {
    out.started = startTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    /* gone, or hidden */
  }
  try {
    out.exe = readlinkSync(`/proc/${pid}/exe`);
  } catch {
    /* another user's */
  }
  return out;
}

/**
 * Is the process with a session's pid that session, or has the pid been reused? On Linux the name
 * alone is not enough: Claude Code starts background sessions from its own program file, named
 * after its version, so ps calls them "2.1.352". Linux registry files hold the start time, though,
 * and the path of the program file says claude.
 */
export function isSessionProcess(p: { image?: string; exe?: string; started?: string }, procStart?: string): boolean {
  if (p.started && p.started === procStart) return true;
  if (p.image === undefined || CLAUDE_IMAGE.test(p.image)) return true;
  return !!p.exe && CLAUDE_EXE.test(p.exe);
}

/** pid -> process image name, for every process on the machine. */
async function processImages(): Promise<Map<number, string> | undefined> {
  const map = new Map<number, string>();
  if (process.platform === 'win32') {
    const r = await run('tasklist', ['/FO', 'CSV', '/NH'], { timeoutMs: 8000 });
    if (r.code !== 0) return undefined;
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^"([^"]*)","(\d+)"/.exec(line);
      if (m) map.set(Number(m[2]), m[1]!);
    }
  } else {
    const r = await run('ps', ['-A', '-o', 'pid=,comm='], { timeoutMs: 8000 });
    if (r.code !== 0) return undefined;
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) map.set(Number(m[1]), m[2]!.trim());
    }
  }
  return map;
}

export class SessionRegistry extends EventEmitter {
  /** by pid */
  readonly entries = new Map<number, RegistryEntry>();
  private watcher: FSWatcher | undefined;
  private timers: NodeJS.Timeout[] = [];
  private refreshing = false;
  private again = false;
  private images: Map<number, string> | undefined;
  private imagesAt = 0;

  constructor(readonly dir: string) {
    super();
  }

  async start(): Promise<void> {
    await this.refreshImages();
    await this.refresh();
    if (existsSync(this.dir)) {
      try {
        this.watcher = watch(this.dir, () => void this.refresh());
        this.watcher.on('error', () => undefined);
      } catch {
        /* polling only */
      }
    }
    this.timers.push(setInterval(() => void this.refresh(), 2000));
    this.timers.push(setInterval(() => void this.refreshImages().then(() => this.refresh()), 15000));
  }

  stop(): void {
    this.watcher?.close();
    for (const t of this.timers) clearInterval(t);
  }

  /** Live entry for a session (newest if several). */
  liveBySession(sessionId: string): RegistryEntry | undefined {
    let best: RegistryEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.sessionId === sessionId && e.alive && (!best || (e.updatedAt ?? 0) > (best.updatedAt ?? 0))) best = e;
    }
    return best;
  }

  staleBySession(sessionId: string): RegistryEntry | undefined {
    for (const e of this.entries.values()) if (e.sessionId === sessionId && !e.alive) return e;
    return undefined;
  }

  bySocket(socketPath: string): RegistryEntry | undefined {
    const norm = (s: string) => s.toLowerCase().replace(/^uds:/, '');
    for (const e of this.entries.values()) if (e.messagingSocketPath && norm(e.messagingSocketPath) === norm(socketPath)) return e;
    return undefined;
  }

  byPid(pid: number): RegistryEntry | undefined {
    return this.entries.get(pid);
  }

  sessionIds(): Set<string> {
    return new Set([...this.entries.values()].map((e) => e.sessionId));
  }

  private async refreshImages(): Promise<void> {
    try {
      this.images = await processImages();
      this.imagesAt = Date.now();
    } catch {
      this.images = undefined;
    }
  }

  /** `${pid}:${procStart}` -> whether that process really started at procStart. */
  private readonly startChecks = new Map<string, boolean>();

  private isAlive(pid: number, procStart?: string): boolean {
    if (pid === process.pid || !pidExists(pid)) return false;
    // Guard against pid reuse (e.g. after a reboot): the pid must belong to a claude-like process…
    if (this.images && Date.now() - this.imagesAt < 60_000) {
      if (!isSessionProcess({ image: this.images.get(pid), ...linuxProcess(pid) }, procStart)) return false;
    }
    // …and, where we could check it, one that started when the registry says it did.
    if (procStart && this.startChecks.get(`${pid}:${procStart}`) === false) return false;
    return true;
  }

  /**
   * Windows: Claude Code records procStart as the process creation time (FILETIME). Compare it
   * with the real start time of each pid once, so a reused pid (another node.exe after a reboot)
   * is not mistaken for the session.
   */
  private async verifyStarts(entries: Omit<RegistryEntry, 'alive'>[]): Promise<void> {
    if (process.platform !== 'win32') return;
    const todo = entries.filter((e) => e.procStart && /^\d{10,20}$/.test(e.procStart) && !this.startChecks.has(`${e.pid}:${e.procStart}`) && pidExists(e.pid));
    if (!todo.length) return;
    const ids = [...new Set(todo.map((e) => e.pid))].join(',');
    const r = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ForEach-Object { try { '{0} {1}' -f $_.Id, $_.StartTime.ToFileTimeUtc() } catch {} }`],
      { timeoutMs: 20_000 },
    );
    const actual = new Map<number, bigint>();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(\d+) (\d+)$/.exec(line.trim());
      if (m) actual.set(Number(m[1]), BigInt(m[2]!));
    }
    for (const e of todo) {
      const a = actual.get(e.pid);
      // unknown (no permission to read it): rely on the image-name check alone
      if (a === undefined) {
        this.startChecks.set(`${e.pid}:${e.procStart}`, true);
        continue;
      }
      const diff = a - BigInt(e.procStart!);
      this.startChecks.set(`${e.pid}:${e.procStart}`, (diff < 0n ? -diff : diff) < 50_000_000n); // within 5 s
    }
    if (this.startChecks.size > 500) this.startChecks.clear();
  }

  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.again = false;
        await this.refreshOnce();
      } while (this.again);
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshOnce(): Promise<void> {
    let names: string[] = [];
    try {
      names = (await fsp.readdir(this.dir)).filter((n) => /^\d+\.json$/.test(n));
    } catch {
      names = [];
    }
    const parsed: Omit<RegistryEntry, 'alive'>[] = [];
    await Promise.all(
      names.map(async (name) => {
        const file = path.join(this.dir, name);
        try {
          const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
          const e = parseRegistryEntry(raw, file);
          if (e) parsed.push(e);
        } catch {
          /* being written; next tick */
        }
      }),
    );
    await this.verifyStarts(parsed);
    const next = new Map<number, RegistryEntry>();
    for (const e of parsed) next.set(e.pid, { ...e, alive: this.isAlive(e.pid, e.procStart) });
    const changed = new Set<string>();
    for (const [pid, e] of next) {
      const prev = this.entries.get(pid);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(e)) {
        changed.add(e.sessionId);
        if (prev && prev.sessionId !== e.sessionId) changed.add(prev.sessionId);
      }
    }
    for (const [pid, prev] of this.entries) if (!next.has(pid)) changed.add(prev.sessionId);
    this.entries.clear();
    for (const [pid, e] of next) this.entries.set(pid, e);
    if (changed.size) {
      log.debug(`registry changed: ${[...changed].join(', ')}`);
      this.emit('change', [...changed]);
    }
  }
}
