/** GitHub issues and pull requests through the `gh` CLI (uses the user's own gh login). */
import { EventEmitter } from 'node:events';
import type { GitHubRef, GitHubStatus, Issue, PullRequest } from '../shared/types.js';
import { limiter, run, which } from '../util/exec.js';
import { logger } from '../util/log.js';

const log = logger('github');
const limit = limiter(2);

interface RepoTarget {
  id: string;
  github: GitHubRef;
}

function repoArg(g: GitHubRef): string {
  return g.host === 'github.com' ? `${g.owner}/${g.name}` : `${g.host}/${g.owner}/${g.name}`;
}

async function gh(args: string[], timeoutMs = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
  return limit(async () => {
    const r = await run('gh', args, { timeoutMs, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
    return { ok: r.code === 0, out: r.stdout, err: r.stderr.trim() || (r.timedOut ? 'timed out' : '') };
  });
}

function toTime(s: unknown): number | undefined {
  if (typeof s !== 'string') return undefined;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : undefined;
}

function mapIssue(repoId: string, o: Record<string, any>): Issue {
  return {
    id: `${repoId}#${o.number}`,
    repoId,
    number: o.number,
    title: String(o.title ?? ''),
    state: String(o.state ?? 'OPEN').toUpperCase(),
    url: String(o.url ?? ''),
    labels: Array.isArray(o.labels) ? o.labels.map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined })) : [],
    assignees: Array.isArray(o.assignees) ? o.assignees.map((a: any) => String(a.login)) : [],
    author: o.author?.login,
    milestone: o.milestone?.title ? String(o.milestone.title) : undefined,
    updatedAt: toTime(o.updatedAt),
  };
}

export class GitHubService extends EventEmitter {
  status: GitHubStatus = { available: false };
  readonly issues = new Map<string, Issue[]>(); // repoId -> open issues
  readonly prs = new Map<string, PullRequest[]>(); // repoId -> open PRs
  readonly extra = new Map<string, Issue | null>(); // issueId -> individually fetched (null = not an issue)
  private targets = new Map<string, RepoTarget>();
  private fetchedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private inflight = new Map<string, Promise<void>>();
  private prFieldsOk = true;
  /** Demo mode: fixed made-up data, never calls gh. */
  private demo = false;

  setDemo(issues: Issue[], prs: PullRequest[]): void {
    this.demo = true;
    if (this.timer) clearInterval(this.timer);
    this.issues.clear();
    this.prs.clear();
    for (const i of issues) this.issues.set(i.repoId, [...(this.issues.get(i.repoId) ?? []), i]);
    for (const p of prs) this.prs.set(p.repoId, [...(this.prs.get(p.repoId) ?? []), p]);
    for (const id of new Set([...issues.map((i) => i.repoId), ...prs.map((p) => p.repoId)])) this.fetchedAt.set(id, Date.now());
    this.status = { available: true, user: 'alex', lastFetchAt: Date.now(), fetched: [...this.fetchedAt.keys()] };
    this.emit('status');
    this.emit('change');
  }

  async init(refreshSec: number): Promise<void> {
    if (!which('gh')) {
      this.status = { available: false, error: 'GitHub CLI (gh) not found on the hub machine' };
      this.emit('status');
      return;
    }
    const r = await gh(['auth', 'status'], 20_000);
    const text = `${r.out}\n${r.err}`;
    const user = /account (\S+)/.exec(text)?.[1] ?? /as (\S+)/.exec(text)?.[1];
    this.status = r.ok ? { available: true, user } : { available: false, error: 'gh is not logged in (run: gh auth login)' };
    this.emit('status');
    this.setInterval(refreshSec);
    if (this.status.available) void this.refreshAll(); // repos may have registered while auth was being checked
  }

  setInterval(refreshSec: number): void {
    if (this.timer) clearInterval(this.timer);
    // a NaN delay would make Node fire every millisecond and run gh nonstop
    const sec = Number.isFinite(refreshSec) ? Math.max(60, refreshSec) : 180;
    this.timer = setInterval(() => void this.refreshAll(), sec * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Repos that have a GitHub remote; new ones are fetched right away. */
  setRepos(targets: RepoTarget[]): void {
    if (this.demo) return;
    for (const t of targets) {
      if (!this.targets.has(t.id)) {
        this.targets.set(t.id, t);
        if (this.status.available) void this.refresh(t.id);
      }
    }
  }

  async refreshAll(): Promise<void> {
    if (this.demo) return;
    if (!this.status.available) return;
    await Promise.all([...this.targets.keys()].map((id) => this.refresh(id)));
  }

  refresh(repoId: string): Promise<void> {
    if (this.demo) return Promise.resolve();
    const existing = this.inflight.get(repoId);
    if (existing) return existing;
    const p = this.doRefresh(repoId).finally(() => this.inflight.delete(repoId));
    this.inflight.set(repoId, p);
    return p;
  }

  private async doRefresh(repoId: string): Promise<void> {
    const t = this.targets.get(repoId);
    if (!t || !this.status.available) return;
    this.status = { ...this.status, fetching: true };
    this.emit('status');
    const repo = repoArg(t.github);
    const [iss, pr] = await Promise.all([
      gh(['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '300', '--json', 'number,title,state,url,labels,assignees,updatedAt,author,milestone']),
      this.fetchPrs(repo),
    ]);
    if (iss.ok) {
      try {
        this.issues.set(repoId, (JSON.parse(iss.out) as any[]).map((o) => mapIssue(repoId, o)));
      } catch (err) {
        log.warn(`bad issue json for ${repo}`, err);
      }
    } else {
      log.debug(`issues ${repo}: ${iss.err}`);
      if (/Could not resolve|not found|disabled/i.test(iss.err)) this.issues.set(repoId, []);
    }
    if (pr) {
      this.prs.set(
        repoId,
        pr.map((o) => ({
          id: `${repoId}!${o.number}`,
          repoId,
          number: o.number,
          title: String(o.title ?? ''),
          state: String(o.state ?? 'OPEN').toUpperCase(),
          url: String(o.url ?? ''),
          headRefName: String(o.headRefName ?? ''),
          isDraft: !!o.isDraft,
          reviewDecision: o.reviewDecision || undefined,
          closingIssues: Array.isArray(o.closingIssuesReferences) ? o.closingIssuesReferences.map((c: any) => Number(c.number)).filter(Boolean) : [],
          author: o.author?.login,
          updatedAt: toTime(o.updatedAt),
        })),
      );
    }
    this.fetchedAt.set(repoId, Date.now());
    this.status = { ...this.status, fetching: this.inflight.size > 1, lastFetchAt: Date.now(), fetched: [...this.fetchedAt.keys()] };
    this.emit('status');
    this.emit('change', repoId);
  }

  private async fetchPrs(repo: string): Promise<any[] | undefined> {
    const base = 'number,title,state,url,headRefName,isDraft,reviewDecision,updatedAt,author';
    if (this.prFieldsOk) {
      const r = await gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '150', '--json', `${base},closingIssuesReferences`]);
      if (r.ok) return safeParse(r.out);
      if (/closingIssuesReferences|Unknown JSON field/i.test(r.err)) this.prFieldsOk = false;
      else {
        log.debug(`prs ${repo}: ${r.err}`);
        return undefined;
      }
    }
    const r = await gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '150', '--json', base]);
    return r.ok ? safeParse(r.out) : undefined;
  }

  /** Look up a single issue (closed ones are not in the open list). */
  async fetchIssue(repoId: string, number: number): Promise<Issue | null> {
    if (this.demo) return null;
    const id = `${repoId}#${number}`;
    if (this.extra.has(id)) return this.extra.get(id) ?? null;
    const t = this.targets.get(repoId);
    if (!t || !this.status.available) return null;
    const r = await gh(['issue', 'view', String(number), '--repo', repoArg(t.github), '--json', 'number,title,state,url,labels,assignees,updatedAt,author,milestone']);
    const issue = r.ok ? mapIssue(repoId, safeParse(r.out) ?? {}) : null;
    // gh issue view also answers for pull requests: those are not issues
    this.extra.set(id, issue && issue.title && !issue.url.includes('/pull/') ? issue : null);
    this.emit('change', repoId);
    return this.extra.get(id) ?? null;
  }

  findIssue(repoId: string, number: number): Issue | undefined {
    return this.issues.get(repoId)?.find((i) => i.number === number) ?? this.extra.get(`${repoId}#${number}`) ?? undefined;
  }

  allIssues(): Issue[] {
    const out: Issue[] = [];
    for (const list of this.issues.values()) out.push(...list);
    for (const i of this.extra.values()) if (i && !out.some((o) => o.id === i.id)) out.push(i);
    return out;
  }

  allPrs(): PullRequest[] {
    const out: PullRequest[] = [];
    for (const list of this.prs.values()) out.push(...list);
    return out;
  }

  isLoaded(repoId: string): boolean {
    return this.fetchedAt.has(repoId);
  }
}

function safeParse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
