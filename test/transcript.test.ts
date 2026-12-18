import { describe, expect, it } from 'vitest';
import { applyEntry, cleanPrompt, emptyMeta, parseLines, summarizeTool, toConversation } from '../src/agent/transcriptParse.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 7, 12, min)).toISOString();
const base = { sessionId: 's1', cwd: 'C:\\repo', gitBranch: 'feature/123-x', version: '2.1.337', entrypoint: 'cli', isSidechain: false };

function feed(entries: Record<string, unknown>[]) {
  const m = emptyMeta();
  for (const e of entries) applyEntry(m, e);
  return m;
}

describe('cleanPrompt', () => {
  it('turns slash commands into /name args', () => {
    expect(cleanPrompt('<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>max</command-args>')).toEqual({ text: '/effort max', isCommand: true });
  });
  it('drops harness wrappers and keeps the human text', () => {
    expect(cleanPrompt('<system-reminder>ctx</system-reminder>\nFix the login bug')?.text).toBe('Fix the login bug');
  });
  it('ignores text a human did not type', () => {
    expect(cleanPrompt('<task-notification><task-id>x</task-id></task-notification>')).toBeUndefined();
    expect(cleanPrompt('<local-command-stdout>ok</local-command-stdout>')).toBeUndefined();
    expect(cleanPrompt('<agent-message from="a">hi</agent-message>')).toBeUndefined();
  });
  it('marks ! shell input', () => {
    expect(cleanPrompt('<bash-input>git status</bash-input>')).toEqual({ text: '!git status', isCommand: true });
  });
});

describe('applyEntry', () => {
  it('tracks prompts, titles, cwd, branch and timestamps', () => {
    const m = feed([
      { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'Work on #42 please' } },
      { type: 'ai-title', aiTitle: 'Login bug', sessionId: 's1' },
      { ...base, type: 'user', timestamp: at(5), cwd: 'C:\\repo\\sub', message: { role: 'user', content: [{ type: 'text', text: 'and also this' }] } },
      { type: 'agent-name', agentName: 'issue-42', sessionId: 's1' },
    ]);
    expect(m.firstPrompt).toBe('Work on #42 please');
    expect(m.lastPrompt).toBe('and also this');
    expect(m.promptCount).toBe(2);
    expect(m.aiTitle).toBe('Login bug');
    expect(m.agentName).toBe('issue-42');
    expect(m.originCwd).toBe('C:\\repo');
    expect(m.cwd).toBe('C:\\repo\\sub');
    expect(m.gitBranch).toBe('feature/123-x');
    expect(m.issueMentions).toEqual([42]);
    expect(m.lastAt! - m.firstAt!).toBe(5 * 60_000);
  });

  it('does not count compaction summaries, meta lines or sidechains as prompts', () => {
    const m = feed([
      { ...base, type: 'user', timestamp: at(0), isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued…' } },
      { ...base, type: 'user', timestamp: at(1), isMeta: true, message: { role: 'user', content: 'meta' } },
      { ...base, type: 'user', timestamp: at(2), isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
    ]);
    expect(m.promptCount).toBe(0);
    expect(m.firstPrompt).toBeUndefined();
  });

  it('follows tools, todos, SendMessage, usage and the cache TTL', () => {
    const m = feed([
      {
        ...base,
        type: 'assistant',
        timestamp: at(1),
        message: {
          model: 'claude-opus-5-5',
          usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, cache_creation: { ephemeral_1h_input_tokens: 90 } },
          content: [
            { type: 'text', text: 'Running the tests now.' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the test suite' } },
          ],
        },
      },
      { ...base, type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' }] } },
      {
        ...base,
        type: 'assistant',
        timestamp: at(3),
        message: {
          content: [
            { type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress', activeForm: 'Doing b' }] } },
            { type: 'tool_use', id: 't3', name: 'SendMessage', input: { to: 'web-1a', summary: 'ask', message: 'hello' } },
          ],
        },
      },
    ]);
    expect(m.model).toBe('claude-opus-5-5');
    expect(m.contextTokens).toBe(1100);
    expect(m.cacheTtlSec).toBe(3600);
    expect(m.lastApiAt).toBe(Date.parse(at(1)));
    expect(m.lastAssistantText).toBe('Running the tests now.');
    expect(m.toolCount).toBe(3);
    expect(m.todos?.map((t) => t.status)).toEqual(['completed', 'in_progress']);
    expect(m.sentMessages).toEqual([{ to: 'web-1a', summary: 'ask', at: Date.parse(at(3)) }]);
    expect(m.lastTool).toMatchObject({ name: 'SendMessage', done: false });
  });

  it('marks the last tool done (and failed) when its result arrives', () => {
    const m = feed([
      { ...base, type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 'x', name: 'Read', input: { file_path: 'C:\\repo\\src\\app.ts' } }] } },
      { ...base, type: 'user', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true }] } },
    ]);
    expect(m.lastTool).toMatchObject({ name: 'Read', summary: 'app.ts', done: true, isError: true });
    expect(m.promptCount).toBe(0);
  });

  it('reads system lines: away summary, turn end, remote control', () => {
    const m = feed([
      { ...base, type: 'system', subtype: 'away_summary', content: 'Committed the fix.', timestamp: at(4) },
      { ...base, type: 'system', subtype: 'turn_duration', durationMs: 100, timestamp: at(5) },
      { ...base, type: 'system', subtype: 'bridge_status', url: 'https://claude.ai/code/session_1', timestamp: at(6) },
      { type: 'bridge-session', bridgeSessionId: 'cse_1', sessionId: 's1' },
      { type: 'permission-mode', permissionMode: 'auto', sessionId: 's1' },
    ]);
    expect(m.awaySummary).toBe('Committed the fix.');
    expect(m.turnEndedAt).toBe(Date.parse(at(5)));
    expect(m.remoteUrl).toBe('https://claude.ai/code/session_1');
    expect(m.bridgeSessionId).toBe('cse_1');
    expect(m.permissionMode).toBe('auto');
  });

  it('survives junk', () => {
    const entries = parseLines('{"type":"user"\nnot json\n\n{"type":"ai-title","aiTitle":"ok"}\n');
    expect(entries).toHaveLength(1);
    expect(feed(entries).aiTitle).toBe('ok');
  });
});

describe('conversation', () => {
  it('builds a readable timeline', () => {
    const items = toConversation([
      { ...base, type: 'user', timestamp: at(0), message: { content: '<command-name>/compact</command-name>\n<command-args></command-args>' } },
      { ...base, type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 969749, postTokens: 22023 }, timestamp: at(1) },
      { ...base, type: 'user', timestamp: at(1), isCompactSummary: true, message: { content: 'This session is being continued' } },
      { ...base, type: 'user', timestamp: at(2), message: { content: 'Now fix it' } },
      { ...base, type: 'assistant', timestamp: at(3), message: { content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', id: 'q', name: 'mcp__cs-search__search', input: { query: 'x' } }] } },
      { ...base, type: 'user', timestamp: at(4), message: { content: [{ type: 'tool_result', tool_use_id: 'q', is_error: true }] } },
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'system', 'user', 'assistant', 'tool']);
    expect(items[0]!.text).toBe('/compact');
    expect(items[1]!.text).toContain('970k → 22k');
    expect(items[4]).toMatchObject({ toolName: 'cs-search · search', isError: true });
  });
});

describe('summarizeTool', () => {
  it('describes common tools in one line', () => {
    expect(summarizeTool('Bash', { command: 'npm test\nmore' })).toBe('npm test');
    expect(summarizeTool('Grep', { pattern: 'foo', path: '/a/b/src' })).toBe('"foo" in src');
    expect(summarizeTool('SendMessage', { to: 'x', summary: 'hi' })).toBe('→ x: hi');
    expect(summarizeTool('WebFetch', { url: 'https://example.com/a' })).toBe('example.com/a');
  });
});

describe('clamux messages and artifacts', () => {
  const delivered =
    '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "SessionStart:resume": [clamux] Message from the user, sent from the clamux dashboard:\n\nThe lab machine sessions do not show up.\n(You are "web-1a". `clamux-msg peers` lists every session clamux knows about.)\n\n</system-reminder>';

  it('parses messages clamux delivered as hook output', async () => {
    const { parseClamuxMessages } = await import('../src/agent/transcriptParse.js');
    expect(parseClamuxMessages(delivered)).toEqual([{ from: 'the user, sent from the clamux dashboard', text: 'The lab machine sessions do not show up.' }]);
    const two =
      '[clamux] Message from the Claude session "api-2b" (API work) on LAPTOP, app @ main, folder C:\dev\app:\n\nfirst\n\nReply with: clamux-msg send api-2b "<your reply>"\n(You are "web-1a". x)\n\n-----\n\n[clamux] Message from the user, sent from the clamux dashboard:\n\nsecond';
    expect(parseClamuxMessages(two).map((m) => m.text)).toEqual(['first', 'second']);
    expect(parseClamuxMessages(two)[0]!.from).toContain('"api-2b"');
    expect(parseClamuxMessages('nothing here')).toEqual([]);
  });

  it('shows delivered messages in the conversation and never counts them as prompts', () => {
    const entries = [{ ...base, type: 'user', timestamp: at(1), origin: { kind: 'task-notification' }, message: { role: 'user', content: delivered } }];
    expect(toConversation(entries)).toEqual([{ kind: 'clamux', from: 'the user, sent from the clamux dashboard', text: 'The lab machine sessions do not show up.', at: Date.parse(at(1)) }]);
    expect(feed(entries).promptCount).toBe(0);
  });

  it('shows what arrived while Claude was working (recorded as a queued command), once', () => {
    const queued = (prompt: string, min: number, kind: string) => ({ ...base, type: 'attachment', timestamp: at(min), attachment: { type: 'queued_command', prompt, commandMode: kind === 'human' ? 'prompt' : 'task-notification', origin: { kind }, timestamp: at(min) } });
    const busy = { ...base, type: 'assistant', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } };
    const entries = [
      busy,
      queued(delivered.replace('SessionStart:resume', 'UserPromptSubmit'), 2, 'task-notification'),
      queued('also run the linter', 3, 'human'),
      queued('<agent-message from="api-2b">hi</agent-message>', 4, 'peer'), // other sessions' messages stay hidden
      queued('<task-notification><summary>Background command finished</summary></task-notification>', 5, 'task-notification'),
      queued('typed twice', 6, 'human'),
      { ...base, type: 'user', timestamp: at(7), message: { role: 'user', content: 'typed twice' } },
      { ...base, type: 'attachment', timestamp: at(8), attachment: { type: 'queued_command', prompt: { odd: true } } },
    ];
    expect(toConversation(entries).map((i) => [i.kind, i.text, i.at])).toEqual([
      ['assistant', 'Working on it.', Date.parse(at(1))],
      ['clamux', 'The lab machine sessions do not show up.', Date.parse(at(2))],
      ['user', 'also run the linter', Date.parse(at(3))],
      ['user', 'typed twice', Date.parse(at(7))],
    ]);
  });

  it('collects shared files, written documents, published pages and plans', () => {
    const m = feed([
      {
        ...base,
        type: 'assistant',
        timestamp: at(1),
        message: {
          content: [
            { type: 'tool_use', id: 'a', name: 'SendUserFile', input: { files: ['C:\\out\\chart.png', 'C:\\out\\table.png'], caption: 'Results' } },
            { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: 'C:\\repo\\docs\\report.md', content: '# R' } },
            { type: 'tool_use', id: 'c', name: 'Write', input: { file_path: 'C:\\repo\\src\\app.ts', content: 'x' } },
            { type: 'tool_use', id: 'd', name: 'ExitPlanMode', input: { plan: '## Ship the cart\n1. a' } },
          ],
        },
      },
      { ...base, type: 'user', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 'z', content: [{ type: 'text', text: 'published: https://claude.ai/artifact/AbC123' }] }] } },
      { ...base, type: 'assistant', timestamp: at(3), message: { content: [{ type: 'text', text: 'See https://claude.ai/artifact/AbC123 and https://claude.ai/public/artifacts/Zz9' }] } },
    ]);
    const kinds = m.artifacts.map((a) => `${a.kind}:${a.path ?? a.url ?? a.title}`);
    expect(kinds).toEqual([
      'file:C:\\out\\chart.png',
      'file:C:\\out\\table.png',
      'file:C:\\repo\\docs\\report.md',
      'plan:Ship the cart',
      'link:https://claude.ai/artifact/AbC123',
      'link:https://claude.ai/public/artifacts/Zz9',
    ]);
    expect(m.artifacts[0]).toMatchObject({ title: 'Results', source: 'SendUserFile' });
    const convo = toConversation([
      { ...base, type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 'a', name: 'SendUserFile', input: { files: ['C:\\out\\chart.png'], caption: 'Results' } }] } },
    ]);
    expect(convo).toEqual([{ kind: 'artifact', files: ['C:\\out\\chart.png'], text: 'Results', at: Date.parse(at(1)) }]);
  });
});

describe('conversation text length', () => {
  it('keeps long replies whole, and says so when one is too long to show', () => {
    const reply = (text: string) => toConversation([{ type: 'assistant', timestamp: '2026-12-08T10:00:00Z', message: { content: [{ type: 'text', text }] } }])[0]!.text;
    const long = `${'word '.repeat(2000)}and the last sentence.`;
    expect(reply(long)).toBe(long.trim());
    const huge = 'x'.repeat(120_000);
    const shown = reply(huge);
    expect(shown.startsWith('x'.repeat(100_000))).toBe(true);
    expect(shown).toMatch(/first 100,000 of 120,000 characters/);
  });
});
