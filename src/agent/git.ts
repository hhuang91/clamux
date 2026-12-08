/**
 * Git discovery: which repo / worktree a directory belongs to, every worktree of a
 * repo, and a cheap status (dirty files, ahead/behind) per worktree.
 */
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { GitHubRef, RepoInfo, WorktreeInfo, WorktreeStatus } from '../shared/types.js';
import { relativeInside } from '../shared/paths.js';
import { limiter, run } from '../util/exec.js';
import { logger } from '../util/log.js';

const log = logger('git');
const limit = limiter(3);

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

export function git(cwd: string, args: string[], timeoutMs = 20_000): Promise<GitResult> {
  return limit(async () => {
    const r = await run('git', ['-C', cwd, '--no-pager', ...args], {
      timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    });
    return { ok: r.code === 0, out: r.stdout, err: r.stderr || (r.timedOut ? 'timed out' : '') };
  });
}

/** Normalize a path for this machine (resolved, native separators, upper-case drive letter). */
export function normPath(p: string): string {
  let out = path.resolve(p);
  if (process.platform === 'win32' && /^[a-z]:/.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
  return out.replace(/[\\/]+$/, '') || out;
}

export function pathKey(p: string): string {
  const n = normPath(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? n.toLowerCase() : n;
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
}

export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | undefined;
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9).trim(), detached: false, locked: false, prunable: false, bare: false };
    } else if (!cur) {
      continue;
    } else if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
    else if (line === 'bare') cur.bare = true;
  }
  if (cur) out.push(cur);
  return out;
}

export function parseStatusV2(text: string): WorktreeStatus {
  const st: WorktreeStatus = { changed: 0, untracked: 0, ahead: 0, behind: 0, checkedAt: Date.now() };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('# branch.upstream ')) st.upstream = line.slice(18).trim();
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        st.ahead = Number(m[1]);
        st.behind = Number(m[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) st.changed++;
    else if (line.startsWith('? ')) st.untracked++;
  }
  return st;
}

export interface ParsedRemote {
  host: string;
  owner: string;
  name: string;
  key: string;
  github?: GitHubRef;
}

/** git@github.com:Owner/Repo.git | https://github.com/Owner/Repo | ssh://git@host:22/owner/repo.git */
export function parseRemoteUrl(url: string | undefined): ParsedRemote | undefined {
  if (!url) return undefined;
  const u = url.trim();
  let host: string | undefined;
  let rest: string | undefined;
  let m = /^[\w.-]+@([^:/]+):(.+)$/.exec(u); // scp-like
  if (m) {
    host = m[1];
    rest = m[2];
  } else {
    m = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
    if (m) {
      host = m[1];
      rest = m[2];
    }
  }
  if (!host || !rest) return undefined;
  const parts = rest.replace(/\.git\/?$/, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const name = parts[parts.length - 1]!;
  const owner = parts.slice(0, -1).join('/');
  const h = host.toLowerCase();
  const key = `${h}/${owner}/${name}`.toLowerCase();
  const github = h === 'github.com' || h.includes('github') ? { host: h, owner, name } : undefined;
  return { host: h, owner, name, key, github };
}

interface DirResolution {
  toplevel: string;
  commonDir: string;
  at: number;
}

/** Remembered mapping for directories that no longer exist (removed worktrees). */
export interface DirMemory {
  repoId: string;
  worktreePath: string;
  branch?: string;
}

export class RepoScanner extends EventEmitter {
  readonly repos = new Map<string, RepoInfo>(); // by commonDir key
  readonly worktrees = new Map<string, WorktreeInfo>(); // by id
  private readonly dirCache = new Map<string, DirResolution | null>();
  private readonly noRepoAt = new Map<string, number>();
  private readonly dirPending = new Map<string, Promise<void>>();

  private noRepo(k: string): void {
    this.dirCache.set(k, null);
    this.noRepoAt.set(k, Date.now());
  }
  private readonly hot = new Set<string>(); // worktree ids with live sessions
  private readonly warm = new Set<string>(); // worktree ids with any session
  private timers: NodeJS.Timeout[] = [];
  private statusAt = new Map<string, number>();
  private changedFlag = false;

  constructor(
    readonly machineId: string,
    readonly dirMemory: Map<string, DirMemory>,
  ) {
    super();
  }

  start(): void {
    this.timers.push(setInterval(() => void this.refreshAllRepos(), 60_000));
    this.timers.push(setInterval(() => void this.refreshStatuses(), 15_000));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
  }

  wtId(p: string): string {
    return `${this.machineId}|${pathKey(p)}`;
  }

  setTemperature(hot: Iterable<string>, warm: Iterable<string>): void {
    this.hot.clear();
    for (const h of hot) this.hot.add(h);
    this.warm.clear();
    for (const w of warm) this.warm.add(w);
  }

  /** Make sure every directory is resolved to a repo (runs git once per new dir). */
  async resolveDirs(dirs: Iterable<string>): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const d of dirs) {
      if (!d) continue;
      const k = pathKey(d);
      // "not a repo" is re-checked after a while: the folder may have been cloned / git init'ed since
      if (this.dirCache.has(k) && (this.dirCache.get(k) !== null || Date.now() - (this.noRepoAt.get(k) ?? 0) < 300_000)) continue;
      let p = this.dirPending.get(k);
      if (!p) {
        p = this.resolveDir(d).finally(() => this.dirPending.delete(k));
        this.dirPending.set(k, p);
      }
      jobs.push(p);
    }
    await Promise.all(jobs);
    this.flushChanged();
  }

  private async resolveDir(dir: string): Promise<void> {
    const k = pathKey(dir);
    if (!existsSync(dir)) {
      this.noRepo(k);
      return;
    }
    // (no --path-format=absolute: keeps working with git < 2.31; common dir may be relative to `dir`)
    const r = await git(dir, ['rev-parse', '--show-toplevel', '--git-common-dir']);
    if (!r.ok) {
      this.noRepo(k);
      return;
    }
    const [toplevelRaw, commonRaw] = r.out.split(/\r?\n/).map((s) => s.trim());
    if (!toplevelRaw || !commonRaw) {
      this.noRepo(k);
      return;
    }
    const toplevel = normPath(toplevelRaw);
    const commonDir = normPath(path.resolve(dir, commonRaw));
    this.dirCache.set(k, { toplevel, commonDir, at: Date.now() });
    const ck = pathKey(commonDir);
    if (!this.repos.has(ck)) await this.refreshRepo(commonDir, toplevel);
  }

  /** Re-read the worktree list, remote and default branch of a repo. */
  async refreshRepo(commonDir: string, anyCheckout?: string): Promise<void> {
    const ck = pathKey(commonDir);
    const existing = this.repos.get(ck);
    const probe = anyCheckout ?? existing?.mainPath ?? path.dirname(commonDir);
    const list = await git(probe, ['worktree', 'list', '--porcelain']);
    if (!list.ok) {
      log.debug(`worktree list failed in ${probe}: ${list.err.trim()}`);
      return;
    }
    const entries = parseWorktreeList(list.out).filter((e) => !e.bare);
    if (!entries.length) return;
    const main = entries[0]!;
    const mainPath = normPath(main.path);
    const remoteName = (await git(mainPath, ['remote'])).out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const preferred = remoteName.includes('origin') ? 'origin' : remoteName[0];
    const remoteUrl = preferred ? (await git(mainPath, ['remote', 'get-url', preferred])).out.trim() || undefined : undefined;
    const parsed = parseRemoteUrl(remoteUrl);
    const repoId = parsed?.key ?? `local:${this.machineId}:${pathKey(commonDir).replace(/\\/g, '/')}`;
    let defaultBranch: string | undefined;
    if (preferred) {
      const d = await git(mainPath, ['symbolic-ref', '--short', `refs/remotes/${preferred}/HEAD`]);
      if (d.ok) defaultBranch = d.out.trim().replace(new RegExp(`^${preferred}/`), '') || undefined;
    }
    const repo: RepoInfo = {
      key: `${this.machineId}|${ck}`,
      id: repoId,
      machineId: this.machineId,
      name: parsed?.name ?? path.basename(mainPath),
      mainPath,
      commonDir,
      remoteUrl,
      github: parsed?.github,
      defaultBranch,
    };
    if (JSON.stringify(existing) !== JSON.stringify(repo)) {
      this.repos.set(ck, repo);
      this.changedFlag = true;
    }
    const seen = new Set<string>();
    for (const e of entries) {
      const p = normPath(e.path);
      const id = this.wtId(p);
      seen.add(id);
      const prev = this.worktrees.get(id);
      const wt: WorktreeInfo = {
        id,
        machineId: this.machineId,
        repoId,
        path: p,
        branch: e.branch,
        head: e.head?.slice(0, 9),
        isMain: p === mainPath,
        detached: e.detached || undefined,
        locked: e.locked || undefined,
        prunable: e.prunable || undefined,
        exists: existsSync(p),
        status: prev?.status,
        lastCommit: prev?.lastCommit,
      };
      if (JSON.stringify(prev) !== JSON.stringify(wt)) {
        this.worktrees.set(id, wt);
        this.changedFlag = true;
      }
      if (!this.dirCache.has(pathKey(p)) && wt.exists) this.dirCache.set(pathKey(p), { toplevel: p, commonDir, at: Date.now() });
      this.dirMemory.set(pathKey(p), { repoId, worktreePath: p, branch: e.branch });
    }
    // worktrees that disappeared from this repo
    for (const [id, wt] of this.worktrees) {
      if (wt.repoId === repoId && !seen.has(id) && wt.exists) {
        this.worktrees.set(id, { ...wt, exists: false, status: undefined });
        this.changedFlag = true;
      }
    }
    this.flushChanged();
  }

  async refreshAllRepos(): Promise<void> {
    for (const repo of [...this.repos.values()]) {
      await this.refreshRepo(repo.commonDir, repo.mainPath);
    }
  }

  async refreshStatus(id: string): Promise<void> {
    const wt = this.worktrees.get(id);
    if (!wt || !wt.exists) return;
    this.statusAt.set(id, Date.now());
    const [st, last] = await Promise.all([
      git(wt.path, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'], 30_000),
      git(wt.path, ['log', '-1', '--format=%h%x1f%s%x1f%ct']),
    ]);
    const next: WorktreeInfo = { ...wt };
    if (st.ok) next.status = parseStatusV2(st.out);
    if (last.ok && last.out.trim()) {
      const [sha, subject, ct] = last.out.trim().split('\x1f');
      next.lastCommit = { sha: sha ?? '', subject: subject ?? '', at: Number(ct) * 1000 };
    }
    const branchLine = st.ok ? /# branch\.head (.+)/.exec(st.out)?.[1]?.trim() : undefined;
    if (branchLine && branchLine !== '(detached)') next.branch = branchLine;
    const strip = (w: WorktreeInfo) => JSON.stringify({ ...w, status: w.status ? { ...w.status, checkedAt: 0 } : undefined });
    if (strip(next) !== strip(wt)) {
      this.worktrees.set(id, next);
      this.changedFlag = true;
      this.flushChanged();
    } else {
      this.worktrees.set(id, next);
    }
  }

  /** Status for every worktree that has sessions, right away (used at startup). */
  async refreshStatusesNow(): Promise<void> {
    await Promise.all([...this.worktrees.keys()].filter((id) => this.hot.has(id) || this.warm.has(id)).map((id) => this.refreshStatus(id)));
  }

  private async refreshStatuses(): Promise<void> {
    const now = Date.now();
    const jobs: Promise<void>[] = [];
    for (const id of this.worktrees.keys()) {
      const age = now - (this.statusAt.get(id) ?? 0);
      const due = this.hot.has(id) ? 20_000 : this.warm.has(id) ? 180_000 : Infinity;
      if (age >= due) jobs.push(this.refreshStatus(id));
    }
    await Promise.all(jobs);
  }

  /** repo / worktree / subpath for a session directory. */
  locate(dir: string): { repoId: string; worktreeId: string; subpath: string } | undefined {
    let best: WorktreeInfo | undefined;
    let bestRel: string | undefined;
    for (const wt of this.worktrees.values()) {
      const rel = relativeInside(wt.path, dir);
      if (rel !== undefined && (!best || wt.path.length > best.path.length)) {
        best = wt;
        bestRel = rel;
      }
    }
    if (best) {
      // A worktree Claude Code made itself (EnterWorktree: <repo>/.claude/worktrees/<name>) that is gone now.
      const m = /^(?:(.*?)\/)?\.claude\/worktrees\/([^/]+)(?:\/(.*))?$/.exec(bestRel ?? '');
      if (m) {
        const wtPath = normPath(path.join(best.path, m[1] ?? '', '.claude', 'worktrees', m[2]!));
        const id = this.wtId(wtPath);
        if (!this.worktrees.has(id)) {
          this.worktrees.set(id, { id, machineId: this.machineId, repoId: best.repoId, path: wtPath, isMain: false, exists: existsSync(wtPath) });
          this.changedFlag = true;
        }
        return { repoId: best.repoId, worktreeId: id, subpath: m[3] ?? '' };
      }
      return { repoId: best.repoId, worktreeId: best.id, subpath: bestRel ?? '' };
    }
    // removed worktree we saw before?
    let memBest: DirMemory | undefined;
    let memRel: string | undefined;
    for (const mem of this.dirMemory.values()) {
      const rel = relativeInside(mem.worktreePath, dir);
      if (rel !== undefined && (!memBest || mem.worktreePath.length > memBest.worktreePath.length)) {
        memBest = mem;
        memRel = rel;
      }
    }
    if (memBest) {
      const id = this.wtId(memBest.worktreePath);
      if (!this.worktrees.has(id)) {
        this.worktrees.set(id, {
          id,
          machineId: this.machineId,
          repoId: memBest.repoId,
          path: memBest.worktreePath,
          branch: memBest.branch,
          isMain: false,
          exists: existsSync(memBest.worktreePath),
        });
        this.changedFlag = true;
      }
      return { repoId: memBest.repoId, worktreeId: id, subpath: memRel ?? '' };
    }
    return undefined;
  }

  repoById(repoId: string): RepoInfo | undefined {
    for (const r of this.repos.values()) if (r.id === repoId) return r;
    return undefined;
  }

  private flushChanged(): void {
    if (!this.changedFlag) return;
    this.changedFlag = false;
    this.emit('change');
  }
}
