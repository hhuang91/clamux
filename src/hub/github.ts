/**
 * GitHub issues and pull requests, from GitHub's GraphQL API with the user's own gh login.
 *
 * gh is only asked for the login's token (`gh auth token`, again when GitHub rejects it), not
 * run for every refresh: on Windows a gh process now and then flashes a terminal window, even
 * when it is started hidden, and the hub refreshes every few minutes.
 */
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

/** What the service needs from the outside (tests replace it). */
export interface GitHubDeps {
  /** The gh login's token for a host; undefined when gh is not logged in there. */
  token(host: string): Promise<string | undefined>;
  fetch: typeof fetch;
  hasGh(): boolean;
}

async function ghToken(host: string): Promise<string | undefined> {
  const r = await run('gh', ['auth', 'token', '--hostname', host], { timeoutMs: 20_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
  const token = r.code === 0 ? r.stdout.trim() : '';
  return /^\S{20,}$/.test(token) ? token : undefined;
}

const defaultDeps: GitHubDeps = { token: ghToken, fetch: (input, init) => fetch(input, init), hasGh: () => !!which('gh') };

/** Where GitHub's GraphQL API answers for a host (github.com or GitHub Enterprise). */
export function graphqlUrl(host: string): string {
  return host === 'github.com' ? 'https://api.github.com/graphql' : `https://${host}/api/graphql`;
}

interface GraphQLResult {
  data?: any;
  errors?: { message?: string; type?: string }[];
}

const ISSUE_FIELDS = 'number title state url updatedAt author { login } milestone { title } labels(first: 20) { nodes { name color } } assignees(first: 10) { nodes { login } }';
const prFields = (closing: boolean) => `number title state url headRefName headRefOid isDraft reviewDecision updatedAt mergedAt closedAt author { login }${closing ? ' closingIssuesReferences(first: 10) { nodes { number } }' : ''}`;

function toTime(s: unknown): number | undefined {
  if (typeof s !== 'string') return undefined;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : undefined;
}

/** A GraphQL connection ({ nodes }) or a plain list. */
function list(v: any): any[] {
  return Array.isArray(v) ? v : Array.isArray(v?.nodes) ? v.nodes : [];
}

function mapIssue(repoId: string, o: Record<string, any>): Issue {
  return {
    id: `${repoId}#${o.number}`,
    repoId,
    number: o.number,
    title: String(o.title ?? ''),
    state: String(o.state ?? 'OPEN').toUpperCase(),
    url: String(o.url ?? ''),
    labels: list(o.labels).map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined })),
    assignees: list(o.assignees).map((a: any) => String(a.login)),
    author: o.author?.login,
    milestone: o.milestone?.title ? String(o.milestone.title) : undefined,
    updatedAt: toTime(o.updatedAt),
  };
}

function mapPr(repoId: string, o: Record<string, any>): PullRequest {
  return {
    id: `${repoId}!${o.number}`,
    repoId,
    number: o.number,
    title: String(o.title ?? ''),
    state: String(o.state ?? 'OPEN').toUpperCase(),
    url: String(o.url ?? ''),
    headRefName: String(o.headRefName ?? ''),
    isDraft: !!o.isDraft,
    reviewDecision: o.reviewDecision || undefined,
    closingIssues: list(o.closingIssuesReferences)
      .map((c: any) => Number(c.number))
      .filter(Boolean),
    author: o.author?.login,
    updatedAt: toTime(o.updatedAt),
    mergedAt: toTime(o.mergedAt),
    closedAt: toTime(o.closedAt),
    headOid: typeof o.headRefOid === 'string' ? o.headRefOid : undefined,
  };
}

export class GitHubService extends EventEmitter {
  status: GitHubStatus = { available: false };
  readonly issues = new Map<string, Issue[]>(); // repoId -> open issues
  readonly prs = new Map<string, PullRequest[]>(); // repoId -> open and recently merged / closed PRs
  readonly extra = new Map<string, Issue | null>(); // issueId -> individually fetched (null = not an issue)
  private targets = new Map<string, RepoTarget>();
  private fetchedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private inflight = new Map<string, Promise<void>>();
  private tokens = new Map<string, string>();
  private prFieldsOk = true;
  /** Demo mode: fixed made-up data, never calls gh or GitHub. */
  private demo = false;

  constructor(private readonly deps: GitHubDeps = defaultDeps) {
    super();
  }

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
    if (!this.deps.hasGh()) {
      this.status = { available: false, error: 'GitHub CLI (gh) not found on the hub machine' };
      this.emit('status');
      return;
    }
    const token = await this.deps.token('github.com');
    if (token) this.tokens.set('github.com', token);
    this.status = token ? { available: true } : { available: false, error: 'gh is not logged in (run: gh auth login)' };
    if (token) {
      // who is logged in (best effort: GitHub may be unreachable right now)
      const r = await this.graphql('github.com', 'query { viewer { login } }').catch(() => undefined);
      if (r?.data?.viewer?.login) this.status = { ...this.status, user: String(r.data.viewer.login) };
    }
    this.emit('status');
    this.setInterval(refreshSec);
    if (this.status.available) void this.refreshAll(); // repos may have registered while auth was being checked
  }

  setInterval(refreshSec: number): void {
    if (this.timer) clearInterval(this.timer);
    // a NaN delay would make Node fire every millisecond and query GitHub nonstop
    const sec = Number.isFinite(refreshSec) ? Math.max(60, refreshSec) : 180;
    this.timer = setInterval(() => void this.refreshAll(), sec * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One GraphQL request; a rejected token is fetched from gh again once. */
  private async graphql(host: string, query: string, variables: Record<string, unknown> = {}, retried = false): Promise<GraphQLResult> {
    let token = this.tokens.get(host);
    if (!token) {
      token = await this.deps.token(host);
      if (!token) throw new Error(`gh is not logged in to ${host} (run: gh auth login --hostname ${host})`);
      this.tokens.set(host, token);
    }
    const res = await limit(() =>
      this.deps.fetch(graphqlUrl(host), {
        method: 'POST',
        headers: { authorization: `bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'clamux' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      }),
    );
    if (res.status === 401 && !retried) {
      this.tokens.delete(host);
      return this.graphql(host, query, variables, true);
    }
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return (await res.json()) as GraphQLResult;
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
    const { host, owner, name } = t.github;
    const where = `${owner}/${name}`;
    try {
      const issues: any[] = [];
      let prs: any[] | undefined;
      let after: string | null = null;
      let missing = false;
      // up to 300 open issues (3 pages); the first page also brings the open PRs
      for (let page = 0; page < 3; ) {
        const first = page === 0;
        const query = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { issues(states: OPEN, first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { hasNextPage endCursor } nodes { ${ISSUE_FIELDS} } }${first ? ` open: pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${prFields(this.prFieldsOk)} } } done: pullRequests(states: [MERGED, CLOSED], first: 40, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${prFields(this.prFieldsOk)} } }` : ''} } }`;
        const r = await this.graphql(host, query, { owner, name, after });
        if (first && this.prFieldsOk && r.errors?.some((e) => /closingIssuesReferences/.test(e.message ?? ''))) {
          this.prFieldsOk = false; // an older GitHub Enterprise: ask again without it
          continue;
        }
        const repo = r.data?.repository;
        if (!repo) {
          missing = !!r.errors?.some((e) => e.type === 'NOT_FOUND');
          log.debug(`issues ${where}: ${r.errors?.map((e) => e.message).join('; ') ?? 'no data'}`);
          break;
        }
        issues.push(...list(repo.issues));
        // open PRs, plus the recently merged or closed ones (so a branch shows it was merged)
        if (first) prs = [...list(repo.open), ...list(repo.done)];
        if (!repo.issues?.pageInfo?.hasNextPage) break;
        after = repo.issues.pageInfo.endCursor;
        page++;
      }
      if (missing) this.issues.set(repoId, []);
      else if (issues.length || prs) this.issues.set(repoId, issues.map((o) => mapIssue(repoId, o)));
      if (prs) this.prs.set(repoId, prs.map((o) => mapPr(repoId, o)));
    } catch (err) {
      log.debug(`refresh ${where}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.fetchedAt.set(repoId, Date.now());
    this.status = { ...this.status, fetching: this.inflight.size > 1, lastFetchAt: Date.now(), fetched: [...this.fetchedAt.keys()] };
    this.emit('status');
    this.emit('change', repoId);
  }

  /** Look up a single issue (closed ones are not in the open list). */
  async fetchIssue(repoId: string, number: number): Promise<Issue | null> {
    if (this.demo) return null;
    const id = `${repoId}#${number}`;
    if (this.extra.has(id)) return this.extra.get(id) ?? null;
    const t = this.targets.get(repoId);
    if (!t || !this.status.available) return null;
    const query = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) { __typename ... on Issue { ${ISSUE_FIELDS} } } } }`;
    const r = await this.graphql(t.github.host, query, { owner: t.github.owner, name: t.github.name, number }).catch(() => undefined);
    const node = r?.data?.repository?.issueOrPullRequest;
    // the number can belong to a pull request: that is not an issue
    this.extra.set(id, node?.__typename === 'Issue' ? mapIssue(repoId, node) : null);
    this.emit('change', repoId);
    return this.extra.get(id) ?? null;
  }

  findIssue(repoId: string, number: number): Issue | undefined {
    return this.issues.get(repoId)?.find((i) => i.number === number) ?? this.extra.get(`${repoId}#${number}`) ?? undefined;
  }

  allIssues(): Issue[] {
    const out: Issue[] = [];
    for (const l of this.issues.values()) out.push(...l);
    for (const i of this.extra.values()) if (i && !out.some((o) => o.id === i.id)) out.push(i);
    return out;
  }

  allPrs(): PullRequest[] {
    const out: PullRequest[] = [];
    for (const l of this.prs.values()) out.push(...l);
    return out;
  }

  isLoaded(repoId: string): boolean {
    return this.fetchedAt.has(repoId);
  }
}
