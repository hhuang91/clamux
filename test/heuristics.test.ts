import { describe, expect, it } from 'vitest';
import { expandTemplate, issueMentionsFromText, issueNumbersFromBranch, issueNumbersFromFolder, slugify } from '../src/shared/issues.js';
import { baseName, joinPath, makeHandle, relativeInside, shortPath } from '../src/shared/paths.js';
import { parseRemoteUrl, parseStatusV2, parseWorktreeList } from '../src/agent/git.js';
import { isSessionProcess, parseRegistryEntry, startTicks } from '../src/agent/registry.js';

const nums = (hits: { number: number }[]) => hits.map((h) => h.number);

describe('issue heuristics', () => {
  it('finds issue numbers in branch names', () => {
    expect(nums(issueNumbersFromBranch('fix/123-login'))).toContain(123);
    expect(nums(issueNumbersFromBranch('issue-45'))).toContain(45);
    expect(nums(issueNumbersFromBranch('gh_7_thing'))).toContain(7);
    expect(nums(issueNumbersFromBranch('feature/login-#88'))).toContain(88);
    expect(nums(issueNumbersFromBranch('123-foo'))).toContain(123);
  });
  it('ignores dates and plain branches', () => {
    expect(issueNumbersFromBranch('261202_AB_Planner_update_in_web_app')).toEqual([]);
    expect(issueNumbersFromBranch('main')).toEqual([]);
    expect(issueNumbersFromBranch('local-b-mode-postprocessing')).toEqual([]);
  });
  it('reads worktree folder names', () => {
    expect(issueNumbersFromFolder('262')[0]).toMatchObject({ number: 262, confidence: 0.6 });
    expect(issueNumbersFromFolder('262_chat_search')[0]?.number).toBe(262);
    expect(issueNumbersFromFolder('Web_UI')).toEqual([]);
  });
  it('finds mentions and URLs in prompts', () => {
    const m = issueMentionsFromText('see #12 and https://github.com/Acme/App/pull/34, also acme/app#56; not abc#7 or &#38;');
    expect(m.map((x) => x.number).sort((a, b) => a - b)).toEqual([12, 34, 56]);
    expect(m.find((x) => x.number === 34)?.kind).toBe('pull');
  });
  it('expands templates and tidies separators', () => {
    const now = new Date(2026, 11, 7);
    expect(expandTemplate('{issue}-{slug}', { issue: 42, title: 'Fix the Login bug!', now })).toBe('42-fix-the-login-bug');
    expect(expandTemplate('{issue}-{slug}', { title: 'Only title', now })).toBe('only-title');
    expect(expandTemplate('{yymmdd}_AB_{Slug}', { title: 'Planner update', now })).toBe('261207_AB_Planner_update');
    expect(expandTemplate('C:\\dev\\x-worktree\\{name}', { issue: 7, now })).toBe('C:\\dev\\x-worktree\\7');
  });
  it('slugifies', () => {
    expect(slugify('Ünïcode & Stuff -- here')).toBe('unicode-stuff-here');
  });
});

describe('paths', () => {
  it('handles Windows and POSIX paths', () => {
    expect(baseName('C:\\dev\\app-worktree\\262')).toBe('262');
    expect(relativeInside('C:\\dev\\app', 'c:\\DEV\\app\\projects\\a')).toBe('projects/a');
    expect(relativeInside('C:\\dev\\app', 'C:\\dev\\app-worktree\\x')).toBeUndefined();
    expect(relativeInside('/home/u/repo', '/home/u/repo')).toBe('');
    expect(joinPath('C:\\a', 'b/c')).toBe('C:\\a\\b\\c');
    expect(shortPath('C:\\Users\\me\\Lib\\Git\\a\\b\\c\\d', 'C:\\Users\\me', 2)).toBe('~\\…\\c\\d');
  });
  it('makes stable handles', () => {
    expect(makeHandle('p0042_web_app', 'f1df0000-0000-4000-8000-000000000000')).toBe('p0042-web-app-f1df');
    expect(makeHandle('', 'abcd0000-0000-0000-0000-000000000000')).toBe('session-abcd');
  });
});

describe('git parsing', () => {
  it('parses worktree list --porcelain', () => {
    const out = parseWorktreeList(
      'worktree C:/dev/app\nHEAD aaaa1111b\nbranch refs/heads/main\n\nworktree C:/dev/app-worktree/262\nHEAD bbbb2222c\nbranch refs/heads/261106_AB_chat_search\nlocked\n\nworktree C:/x\nHEAD 1\ndetached\nprunable gitdir file points to non-existent location\n',
    );
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ path: 'C:/dev/app', branch: 'main', detached: false });
    expect(out[1]).toMatchObject({ branch: '261106_AB_chat_search', locked: true });
    expect(out[2]).toMatchObject({ detached: true, prunable: true });
  });
  it('parses status --porcelain=v2 --branch', () => {
    const st = parseStatusV2('# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b src/x.ts\n2 R. N... 1 1 1 a b R100 new old\n? untracked.txt\n? other\n');
    expect(st).toMatchObject({ changed: 2, untracked: 2, ahead: 2, behind: 1, upstream: 'origin/main' });
  });
  it('normalizes remotes so one repo matches across machines', () => {
    const ssh = parseRemoteUrl('git@github.com:Acme/monorepo.git');
    const https = parseRemoteUrl('https://github.com/Acme/monorepo');
    expect(ssh?.key).toBe('github.com/acme/monorepo');
    expect(https?.key).toBe(ssh?.key);
    expect(ssh?.github).toEqual({ host: 'github.com', owner: 'Acme', name: 'monorepo' });
    expect(parseRemoteUrl('ssh://git@gitlab.example.com:2222/group/sub/proj.git')).toMatchObject({ key: 'gitlab.example.com/group/sub/proj', github: undefined });
    expect(parseRemoteUrl('not a url')).toBeUndefined();
  });
});

describe('is a pid still the session', () => {
  const exe = '/home/me/.local/share/claude/versions/2.1.352';
  it('reads the start time from /proc/<pid>/stat, whatever the process is called', () => {
    const rest = 'S 1 54598 54598 0 -1 4194304 1 2 3 4 5 6 7 8 20 0 12 0 8812345 900 100';
    expect(startTicks(`54598 (2.1.352) ${rest}`)).toBe('8812345');
    expect(startTicks(`54598 (odd ) name) ${rest}`)).toBe('8812345');
    expect(startTicks('')).toBeUndefined();
  });
  it('knows a Linux background session, which ps calls by its version', () => {
    expect(isSessionProcess({ image: '2.1.352', exe, started: '8812345' }, '8812345')).toBe(true);
    expect(isSessionProcess({ image: '2.1.352', exe })).toBe(true);
    expect(isSessionProcess({ image: '2.1.352', exe: `${exe} (deleted)` })).toBe(true); // updated while it ran
    expect(isSessionProcess({ image: '2.1.352', started: '8812345' }, '8812345')).toBe(true);
  });
  it('still tells a reused pid', () => {
    expect(isSessionProcess({ image: 'bash', exe: '/usr/bin/bash', started: '99' }, '8812345')).toBe(false);
    expect(isSessionProcess({ image: 'vim', exe: '/home/claude/bin/vim' })).toBe(false);
    expect(isSessionProcess({ image: 'svchost.exe' }, '134420110865580620')).toBe(false);
  });
  it('goes by the name elsewhere', () => {
    expect(isSessionProcess({ image: 'claude.exe' }, '134420110865580620')).toBe(true);
    expect(isSessionProcess({ image: '/Users/me/.local/share/claude/versions/2.1.352' })).toBe(true); // macOS: ps gives the path
    expect(isSessionProcess({})).toBe(true); // not listed yet
  });
});

describe('registry', () => {
  it('parses a live-session file and rejects incomplete ones', () => {
    const e = parseRegistryEntry(
      { pid: 2352, sessionId: '0c1a0000-1111-4222-8333-444455556666', cwd: 'C:\\x', name: 'clamux-64', nameSource: 'derived', status: 'busy', updatedAt: 1, messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-1' },
      'f.json',
    );
    expect(e).toMatchObject({ pid: 2352, name: 'clamux-64', status: 'busy' });
    expect(parseRegistryEntry({ pid: 1 }, 'f.json')).toBeUndefined();
  });
});
