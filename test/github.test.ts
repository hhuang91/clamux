// GitHub issues and PRs from the GraphQL API (gh only supplies the token), against a fake GitHub.
import { describe, expect, it } from 'vitest';
import { GitHubService, graphqlUrl, type GitHubDeps } from '../src/hub/github.js';

type Call = { url: string; auth: string; query: string; variables: Record<string, unknown> };

function fakeGitHub(answer: (c: Call, n: number) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  let tokenAsks = 0;
  const deps: GitHubDeps = {
    hasGh: () => true,
    token: async () => `gho_token${++tokenAsks}_xxxxxxxxxxxxxxxx`,
    fetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
      const call = { url, auth: String((init.headers as Record<string, string>).authorization), query: body.query, variables: body.variables };
      calls.push(call);
      const a = answer(call, calls.length);
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 });
    }) as unknown as typeof fetch,
  };
  return { deps, calls, tokenAsks: () => tokenAsks };
}

const issue = (n: number) => ({ number: n, title: `Issue ${n}`, state: 'OPEN', url: `https://github.com/acme/app/issues/${n}`, updatedAt: '2026-12-01T00:00:00Z', author: { login: 'sam' }, milestone: n === 1 ? { title: 'v2' } : null, labels: { nodes: [{ name: 'bug', color: 'd73a4a' }] }, assignees: { nodes: [{ login: 'alex' }] } });

describe('GitHub service', () => {
  it('reads issues (paged) and PRs over GraphQL with the gh token', async () => {
    const gh = fakeGitHub((c) => {
      if (c.query.includes('viewer')) return { body: { data: { viewer: { login: 'octo' } } } };
      if (c.query.includes('closingIssuesReferences')) return { body: { errors: [{ message: "Field 'closingIssuesReferences' doesn't exist on type 'PullRequest'" }] } };
      if (!c.variables.after) {
        return {
          body: {
            data: {
              repository: {
                issues: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [issue(1), issue(2)] },
                open: { nodes: [{ number: 9, title: 'Fix', state: 'OPEN', url: 'https://github.com/acme/app/pull/9', headRefName: 'fix/1', isDraft: true, reviewDecision: null, updatedAt: '2026-12-02T00:00:00Z', author: { login: 'alex' } }] },
                done: { nodes: [{ number: 7, title: 'Old', state: 'MERGED', url: 'https://github.com/acme/app/pull/7', headRefName: 'feat/old', headRefOid: 'abc123', isDraft: false, updatedAt: '2026-12-01T00:00:00Z', mergedAt: '2026-12-01T00:00:00Z', closedAt: '2026-12-01T00:00:00Z' }] },
              },
            },
          },
        };
      }
      return { body: { data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue(3)] } } } } };
    });
    const svc = new GitHubService(gh.deps);
    await svc.init(600);
    svc.stop();
    expect(svc.status).toMatchObject({ available: true, user: 'octo' });
    svc.setRepos([{ id: 'github.com/acme/app', github: { host: 'github.com', owner: 'acme', name: 'app' } }]);
    await svc.refresh('github.com/acme/app');
    expect(svc.issues.get('github.com/acme/app')?.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(svc.issues.get('github.com/acme/app')?.[0]).toMatchObject({ milestone: 'v2', assignees: ['alex'], labels: [{ name: 'bug', color: 'd73a4a' }], author: 'sam' });
    expect(svc.prs.get('github.com/acme/app')).toEqual([
      expect.objectContaining({ number: 9, state: 'OPEN', headRefName: 'fix/1', isDraft: true, closingIssues: [] }),
      // recently merged PRs come along, so a branch can show it was merged
      expect.objectContaining({ number: 7, state: 'MERGED', headRefName: 'feat/old', headOid: 'abc123', mergedAt: Date.parse('2026-12-01T00:00:00Z') }),
    ]);
    expect(gh.calls.every((c) => c.url === 'https://api.github.com/graphql' && c.auth.startsWith('bearer gho_token1'))).toBe(true);
    expect(gh.tokenAsks()).toBe(1);
  });

  it('asks gh for a fresh token once when GitHub rejects it, and handles missing repos and PR numbers', async () => {
    let rejected = false;
    const gh = fakeGitHub((c) => {
      if (!rejected) {
        rejected = true;
        return { status: 401, body: { message: 'Bad credentials' } };
      }
      if (c.query.includes('viewer')) return { body: { data: { viewer: { login: 'octo' } } } };
      if (c.query.includes('issueOrPullRequest')) return { body: { data: { repository: { issueOrPullRequest: c.variables.number === 7 ? { __typename: 'PullRequest' } : { __typename: 'Issue', ...issue(5), state: 'CLOSED' } } } } };
      return { body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] } };
    });
    const svc = new GitHubService(gh.deps);
    await svc.init(600);
    svc.stop();
    expect(svc.status.user).toBe('octo');
    expect(gh.tokenAsks()).toBe(2);
    svc.setRepos([{ id: 'git.example.com/acme/gone', github: { host: 'git.example.com', owner: 'acme', name: 'gone' } }]);
    await svc.refresh('git.example.com/acme/gone');
    expect(svc.issues.get('git.example.com/acme/gone')).toEqual([]);
    expect(gh.calls.at(-1)!.url).toBe('https://git.example.com/api/graphql');
    expect(await svc.fetchIssue('git.example.com/acme/gone', 7)).toBeNull();
    expect(await svc.fetchIssue('git.example.com/acme/gone', 5)).toMatchObject({ number: 5, state: 'CLOSED' });
  });

  it('says so when gh is missing or not logged in', async () => {
    const none = new GitHubService({ hasGh: () => false, token: async () => undefined, fetch: (() => Promise.reject(new Error('no'))) as unknown as typeof fetch });
    await none.init(600);
    expect(none.status).toMatchObject({ available: false, error: expect.stringMatching(/not found/) });
    const out = new GitHubService({ hasGh: () => true, token: async () => undefined, fetch: (() => Promise.reject(new Error('no'))) as unknown as typeof fetch });
    await out.init(600);
    out.stop();
    expect(out.status).toMatchObject({ available: false, error: expect.stringMatching(/not logged in/) });
    expect(graphqlUrl('github.com')).toBe('https://api.github.com/graphql');
  });
});
