import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type SessionView } from '../src/shared/types.js';
import { attentionOf, buildLanes, statusOf, titleOf } from '../web/src/lib/model.js';

const NOW = Date.UTC(2026, 11, 7, 12);
const MIN = 60_000;

function session(p: Partial<SessionView>): SessionView {
  return { key: 'm|s', sessionId: 's', machineId: 'm', presence: 'live', activity: 'idle', cwd: '/x', cwdExists: true, meta: {}, suggestions: [], handle: 'x-0000', ...p };
}

describe('attention', () => {
  it('waiting sessions need you', () => {
    expect(attentionOf(session({ activity: 'waiting' }), DEFAULT_SETTINGS, NOW)).toBe('needs-you');
  });
  it('a finished turn with a warm cache is "done" until seen', () => {
    const s = session({ turnEndedAt: NOW - 5 * MIN, cacheExpiresAt: NOW + 55 * MIN, cacheTtlSec: 3600 });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('done');
    expect(attentionOf({ ...s, meta: { ackAt: NOW - MIN } }, DEFAULT_SETTINGS, NOW)).toBeNull();
  });
  it('warns before the cache expires, even after it was seen', () => {
    const s = session({ turnEndedAt: NOW - 50 * MIN, cacheExpiresAt: NOW + 10 * MIN, meta: { ackAt: NOW - 40 * MIN } });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('cache');
  });
  it('unseen idle sessions with a cold cache are forgotten', () => {
    expect(attentionOf(session({ turnEndedAt: NOW - 3 * 60 * MIN, cacheExpiresAt: NOW - 2 * 60 * MIN }), DEFAULT_SETTINGS, NOW)).toBe('forgotten');
  });
  it('interrupted sessions stay until dismissed', () => {
    const s = session({ presence: 'interrupted', endedAt: NOW - 60 * MIN });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('interrupted');
    expect(attentionOf({ ...s, meta: { dismissedAt: NOW } }, DEFAULT_SETTINGS, NOW)).toBeNull();
  });
  it('working and ended sessions do not ask for attention', () => {
    expect(attentionOf(session({ activity: 'working' }), DEFAULT_SETTINGS, NOW)).toBeNull();
    expect(attentionOf(session({ presence: 'ended' }), DEFAULT_SETTINGS, NOW)).toBeNull();
  });
});

describe('labels', () => {
  it('prefers the user label, then names, then titles, then prompts', () => {
    expect(titleOf(session({ aiTitle: 'AI', agentName: 'named', meta: { label: 'mine' } }))).toBe('mine');
    expect(titleOf(session({ aiTitle: 'AI', agentName: 'named' }))).toBe('named');
    expect(titleOf(session({ aiTitle: 'AI', firstPrompt: 'p' }))).toBe('AI');
    expect(titleOf(session({ firstPrompt: 'p' }))).toBe('p');
  });
  it('labels statuses', () => {
    expect(statusOf(session({ activity: 'working' }), DEFAULT_SETTINGS, NOW).tone).toBe('working');
    expect(statusOf(session({ cacheExpiresAt: NOW - 1 }), DEFAULT_SETTINGS, NOW).tone).toBe('cold');
    expect(statusOf(session({ presence: 'interrupted' }), DEFAULT_SETTINGS, NOW).label).toBe('Interrupted');
    expect(statusOf(session({ presence: 'ended' }), DEFAULT_SETTINGS, NOW).tone).toBe('ended');
    // a disconnected machine's sessions all get the cross, ended ones too
    for (const presence of ['live', 'interrupted', 'ended'] as const) expect(statusOf(session({ presence, machineOffline: true }), DEFAULT_SETTINGS, NOW).tone).toBe('offline');
    expect(statusOf(session({ presence: 'ended', machineOffline: true }), DEFAULT_SETTINGS, NOW).label).toBe('Machine offline · ended');
  });
});

describe('map arrangement', () => {
  const wt = (id: string, extra: Record<string, unknown> = {}) => ({ id, machineId: 'm', repoId: 'r', path: `/w/${id}`, branch: id, isMain: false, exists: true, ...extra });
  function lanes(settings: Partial<typeof DEFAULT_SETTINGS>, sessions: SessionView[], showArchived: Record<string, boolean> = {}) {
    return buildLanes({
      machines: { m: { id: 'm', hostname: 'pc', label: 'pc', platform: 'win32', user: 'u', homeDir: '/', claudeDir: '/.claude', agentVersion: '0.3.0', capabilities: { git: true, gh: false, claude: true, terminal: true, editor: false }, online: true, isHub: true, lastSeen: NOW, hue: 0 } },
      repos: { r: { id: 'r', name: 'app', checkouts: [{ machineId: 'm', mainPath: '/w/main' }] } } as never,
      worktrees: { main: wt('main', { isMain: true }), a: wt('a'), b: wt('b') } as never,
      sessions: Object.fromEntries(sessions.map((s) => [s.key, s])),
      prs: {},
      settings: { ...DEFAULT_SETTINGS, ...settings },
      now: NOW,
      expandedRepos: {},
      hub: undefined,
      showArchived,
    });
  }
  const s = (key: string, wtId: string, extra: Partial<SessionView> = {}) => session({ key, sessionId: key, machineId: 'm', worktreeId: wtId, repoId: 'r', presence: 'live', activity: 'idle', lastActivityAt: NOW - MIN, ...extra });

  it('puts worktrees and sessions in the order the user arranged', () => {
    const list = [s('s1', 'a'), s('s2', 'a'), s('s3', 'b')];
    const repo = lanes({ order: { 'wt:m|r': ['b', 'a'], 's:a': ['s2', 's1'] } }, list)[0]!.repos[0]!;
    expect(repo.groups.map((g) => g.wt.id)).toEqual(['b', 'a']);
    expect(repo.groups.find((g) => g.wt.id === 'a')!.sessions.map((x) => x.key)).toEqual(['s2', 's1']);
  });

  it('keeps archived worktrees and sessions off the map unless asked, but never hides running work', () => {
    const idle = [s('s1', 'a', { meta: { hidden: true } }), s('s2', 'a'), s('s3', 'b', { presence: 'ended', activity: 'unknown' })];
    let repo = lanes({ archivedWorktrees: ['b'] }, idle)[0]!.repos[0]!;
    expect(repo.groups.map((g) => g.wt.id)).toEqual(['a']);
    expect(repo.groups[0]!.sessions.map((x) => x.key)).toEqual(['s2']);
    // the machine counts what it keeps off the map: the archived session and the archived worktree
    expect(lanes({ archivedWorktrees: ['b'] }, idle)[0]!.counts.archived).toBe(2);
    // shown per machine: another machine's switch changes nothing here
    repo = lanes({ archivedWorktrees: ['b'] }, idle, { other: true })[0]!.repos[0]!;
    expect(repo.groups.map((g) => g.wt.id)).toEqual(['a']);
    // shown on request, marked as archived
    repo = lanes({ archivedWorktrees: ['b'] }, idle, { m: true })[0]!.repos[0]!;
    expect(repo.groups.map((g) => [g.wt.id, !!g.archived])).toEqual([['a', false], ['b', true]]);
    expect(repo.groups[0]!.sessions.map((x) => x.key).sort()).toEqual(['s1', 's2']);
    // a running session brings its archived worktree back
    repo = lanes({ archivedWorktrees: ['b'] }, [s('s3', 'b', { activity: 'working' })])[0]!.repos[0]!;
    expect(repo.groups.map((g) => [g.wt.id, !!g.archived])).toEqual([['b', true]]);
  });

  it('keeps a worktree that has been on the map until it is archived', () => {
    const old = (key: string, wtId: string) => s(key, wtId, { presence: 'ended', activity: 'unknown', lastActivityAt: NOW - 10 * 24 * 3_600_000 });
    // its only session ended long ago: folded away, unless kept
    expect(lanes({}, [s('s1', 'a'), old('s2', 'b')])[0]!.repos[0]!.groups.map((g) => g.wt.id)).toEqual(['a']);
    const repo = lanes({ keptWorktrees: ['b'] }, [s('s1', 'a'), old('s2', 'b')])[0]!.repos[0]!;
    expect(repo.groups.map((g) => [g.wt.id, g.sessions.length, g.past.length])).toEqual([
      ['a', 1, 0],
      ['b', 0, 1],
    ]);
    // its session archived: the worktree stays
    expect(lanes({ keptWorktrees: ['b'] }, [s('s1', 'a'), s('s2', 'b', { meta: { hidden: true } })])[0]!.repos[0]!.groups.map((g) => g.wt.id)).toEqual(['a', 'b']);
    // no sessions left in the whole repo: the repo comes back with it
    expect(lanes({ keptWorktrees: ['b'] }, [])[0]!.repos.map((r) => r.groups.map((g) => g.wt.id))).toEqual([['b']]);
    // archived: gone
    expect(lanes({ keptWorktrees: ['b'], archivedWorktrees: ['b'] }, [s('s1', 'a'), old('s2', 'b')])[0]!.repos[0]!.groups.map((g) => g.wt.id)).toEqual(['a']);
  });
});

describe('pull request of a branch', () => {
  it('shows the open PR, else the latest merged or closed one', async () => {
    const { prForBranch } = await import('../web/src/lib/model.js');
    const pr = (n: number, state: string, extra: Record<string, unknown> = {}) => ({ id: `r!${n}`, repoId: 'r', number: n, title: `#${n}`, state, url: '', headRefName: 'b', isDraft: false, closingIssues: [], ...extra });
    const prs = { a: pr(1, 'CLOSED', { closedAt: 100 }), b: pr(2, 'MERGED', { mergedAt: 200 }) };
    expect(prForBranch('r', 'b', prs)?.number).toBe(2);
    expect(prForBranch('r', 'b', { ...prs, c: pr(3, 'OPEN') })?.number).toBe(3);
    expect(prForBranch('r', 'other', prs)).toBeUndefined();
  });
});

describe('moved on since the PR', () => {
  it("needs a commit other than the PR's, made after the merge", async () => {
    const { movedSincePr } = await import('../web/src/lib/model.js');
    const merged = { id: 'r!1', repoId: 'r', number: 1, title: '', state: 'MERGED', url: '', headRefName: 'b', isDraft: false, closingIssues: [], headOid: '5f3c2a91b7d04e68a1c9f2b3d4e5f60718293a4b', mergedAt: 1_000 };
    expect(movedSincePr(merged, '5f3c2a91b', { at: 2_000 })).toBe(false); // the same commit, shortened
    expect(movedSincePr(merged, '0123abcd9', { at: 2_000 })).toBe(true); // committed after the merge
    expect(movedSincePr(merged, '0123abcd9', { at: 500 })).toBe(false); // older: behind the PR, not new work
    expect(movedSincePr(merged, '0123abcd9')).toBe(false); // nothing to go by
    expect(movedSincePr({ ...merged, state: 'OPEN' }, '0123abcd9', { at: 2_000 })).toBe(false);
    expect(movedSincePr(merged, undefined, { at: 2_000 })).toBe(false);
  });
});

describe('plan limits to show', () => {
  it('takes the latest reading, leaves out older ones of the same account, keeps another account', async () => {
    const { planReadings, planWindowReset } = await import('../web/src/lib/model.js');
    const m = (id: string, limits?: unknown) => ({ id, label: id, limits }) as never;
    const now = 1_000_000_000;
    const H = 3_600_000;
    const a = { fiveHour: { usedPct: 62, resetsAt: now + 2 * H }, sevenDay: { usedPct: 18, resetsAt: now + 80 * H }, at: now - 60_000 };
    const aOld = { fiveHour: { usedPct: 57, resetsAt: now + 2 * H + 30_000 }, sevenDay: { usedPct: 17, resetsAt: now + 80 * H }, at: now - 25 * 60_000 };
    const other = { fiveHour: { usedPct: 10, resetsAt: now + 4 * H }, sevenDay: { usedPct: 70, resetsAt: now + 20 * H }, at: now - 30 * 60_000 };
    const gone = { fiveHour: { usedPct: 90, resetsAt: now - H }, at: now - 6 * H };
    const r = planReadings({ a: m('a', a), b: m('b', aOld), c: m('c', other), d: m('d', gone), e: m('e') }, now);
    expect(r.latest?.machine.id).toBe('a');
    expect(r.others.map((x) => x.machine.id)).toEqual(['c']);
    expect(planReadings({ e: m('e') }, now)).toEqual({ others: [] });
    expect(planWindowReset(gone.fiveHour, now)).toBe(true);
    expect(planWindowReset(a.fiveHour, now)).toBe(false);
  });
});

describe('messages about actions outside the machine', () => {
  it('spots commit, push, merge, pull requests, issues, comments and deploys, as words', async () => {
    const { outwardActions } = await import('../web/src/lib/outward.js');
    expect(outwardActions('yes, commit and push')).toEqual(['a commit', 'a push']);
    expect(outwardActions('Please open a PR for this and comment on the issue')).toEqual(['a pull request', 'a comment']);
    expect(outwardActions('file an issue about the flaky test')).toEqual(['an issue']);
    expect(outwardActions('merge it into main, then deploy')).toEqual(['a merge', 'a deploy or publish']);
    // words that only contain them, and issues that are only talked about
    for (const fine of ['the commitment stands', 'pushover', 'the issue is the cache', 'what does this PR change?', 'add a unit test']) expect(outwardActions(fine)).toEqual([]);
  });

  it('flags a reply only when it ends asking for one', async () => {
    const { asksToAct, listActions } = await import('../web/src/lib/outward.js');
    expect(asksToAct('All 100 tests pass.\n\nCommit the README note and push it to main on GitHub?')).toEqual(['a commit', 'a push']);
    expect(asksToAct('I committed and pushed it as f5c1113.')).toEqual([]);
    expect(asksToAct('I pushed it.\n\nShould I also update the docs?')).toEqual([]);
    expect(listActions(['a commit', 'a push', 'a merge'])).toBe('a commit, a push and a merge');
  });
});

describe('a reply still waiting for approval', () => {
  it('stays waiting through notes Claude Code adds later, not through anything else', async () => {
    const { pendingAsk } = await import('../web/src/lib/outward.js');
    const ask = { kind: 'assistant', text: 'Done.\n\nCommit it and push to main?' };
    expect(pendingAsk([ask])).toEqual(['a commit', 'a push']);
    // the "while you were away" recap and compaction notes come later: still waiting
    expect(pendingAsk([ask, { kind: 'system', text: 'While you were away: …' }])).toEqual(['a commit', 'a push']);
    // an answer, a queued message or more work: moved on
    expect(pendingAsk([ask, { kind: 'clamux', text: 'yes' }])).toEqual([]);
    expect(pendingAsk([ask, { kind: 'pending' }])).toEqual([]);
    expect(pendingAsk([ask, { kind: 'tools' }])).toEqual([]);
    expect(pendingAsk([])).toEqual([]);
  });
});
