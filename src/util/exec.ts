import { spawn, type SpawnOptions } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxBuffer?: number;
}

/** Run a program (no shell) and capture its output. Never throws for non-zero exits. */
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const max = opts.maxBuffer ?? 32 * 1024 * 1024;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        windowsHide: true,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err), timedOut: false });
      return;
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      if (stdout.length < max) stdout += d;
    });
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < max) stderr += d;
    });
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || String(err), timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Start a program fully detached from us (terminal windows, editors). */
export function launchDetached(cmd: string, args: string[], opts: SpawnOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false, ...opts });
      let settled = false;
      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.once('spawn', () => {
        if (!settled) {
          settled = true;
          child.unref();
          resolve();
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}

const whichCache = new Map<string, string | null>();

/** Locate an executable on PATH (honours PATHEXT on Windows). */
export function which(cmd: string): string | null {
  if (whichCache.has(cmd)) return whichCache.get(cmd)!;
  const isWin = process.platform === 'win32';
  const exts = isWin ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.toLowerCase()) : [''];
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (isWin) dirs.push(path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps'));
  let found: string | null = null;
  outer: for (const dir of dirs) {
    for (const ext of isWin && !path.extname(cmd) ? exts : ['']) {
      const candidate = path.join(dir, cmd + ext);
      try {
        // lstat, not stat: Windows app execution aliases (WindowsAppswt.exe) are reparse points stat cannot follow
        if (!lstatSync(candidate).isDirectory()) {
          found = candidate;
          break outer;
        }
      } catch {
        /* not here */
      }
    }
  }
  whichCache.set(cmd, found);
  return found;
}

/** Simple concurrency limiter. */
export function limiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    if (active >= max) return;
    const job = queue.shift();
    if (job) job();
  };
  return function limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job = () => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          next();
        });
      };
      queue.push(job);
      next();
    });
  };
}
