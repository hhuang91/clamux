/**
 * Pure helpers that turn Claude Code transcript lines (JSONL) into session metadata.
 *
 * The transcript format is internal to Claude Code and changes between versions, so
 * everything here is defensive: unknown line types are ignored, every field is optional.
 */
import type { ConversationItem } from '../shared/protocol.js';
import type { Artifact, SentMessage, TodoItem, ToolActivity } from '../shared/types.js';
import { issueMentionsFromText } from '../shared/issues.js';

export interface TranscriptMeta {
  sessionId?: string;
  firstAt?: number;
  lastAt?: number;
  originCwd?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  entrypoint?: string;
  aiTitle?: string;
  agentName?: string;
  customTitle?: string;
  summary?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  lastPromptAt?: number;
  lastAssistantText?: string;
  lastAssistantAt?: number;
  awaySummary?: string;
  awaySummaryAt?: number;
  model?: string;
  permissionMode?: string;
  promptCount: number;
  assistantCount: number;
  toolCount: number;
  lastTool?: ToolActivity;
  todos?: TodoItem[];
  contextTokens?: number;
  cacheTtlSec?: number;
  lastApiAt?: number;
  bridgeSessionId?: string;
  remoteUrl?: string;
  sentMessages: SentMessage[];
  turnEndedAt?: number;
  issueMentions: number[];
  /** Files shared with the user, published pages, plans, documents written (newest last). */
  artifacts: Artifact[];
  /** Only part of the file was read, so counts are lower bounds. */
  partial?: boolean;
}

export function emptyMeta(): TranscriptMeta {
  return { promptCount: 0, assistantCount: 0, toolCount: 0, sentMessages: [], issueMentions: [], artifacts: [] };
}

const MAX_TEXT = 600;
const MAX_SENT = 30;
const MAX_ARTIFACTS = 40;

/** Files a session writes that are deliverables rather than source code. */
const DOC_FILE = /\.(md|markdown|html?|pdf|png|jpe?g|gif|svg|webp|bmp|csv|tsv|xlsx?|docx?|pptx?|ipynb|txt)$/i;
const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:public\/)?artifacts?\/[A-Za-z0-9_-]+/g;

/** Record an artifact, replacing an older entry for the same file / link. */
export function addArtifact(m: TranscriptMeta, a: Artifact): void {
  const list = (m.artifacts ??= []);
  const same = (x: Artifact) => (a.path && x.path === a.path) || (a.url && x.url === a.url) || (a.kind === 'plan' && x.kind === 'plan' && x.at === a.at);
  const i = list.findIndex(same);
  if (i >= 0) {
    // keep the better description (a caption beats none)
    a = { ...list[i]!, ...a, title: a.title ?? list[i]!.title };
    list.splice(i, 1);
  }
  list.push(a);
  if (list.length > MAX_ARTIFACTS) list.splice(0, list.length - MAX_ARTIFACTS);
}

function linksIn(text: string, at: number | undefined, m: TranscriptMeta): void {
  for (const url of text.match(ARTIFACT_URL) ?? []) addArtifact(m, { kind: 'link', url, at: at ?? Date.now(), source: 'link' });
}

function firstLineOf(text: string): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').trim().slice(0, 120);
}

/**
 * Messages clamux delivered into a session. They are recorded as hook output, e.g.
 *   Stop hook blocking error from command "...": [clamux] Message from the user, sent from …:
 *
 *   <text>
 *   (You are "web-1a". …)
 * several are joined by a "-----" line.
 */
export function parseClamuxMessages(raw: string): { from: string; text: string }[] {
  const start = raw.indexOf('[clamux] Message from');
  if (start < 0) return [];
  const body = raw
    .slice(start)
    .replace(/(<|&lt;)\/system-reminder(>|&gt;)[\s\S]*$/, '')
    .trim();
  const out: { from: string; text: string }[] = [];
  for (const chunk of body.split(/\n-{5,}\n/)) {
    const m = /^\s*\[clamux\] Message from (.+?):\r?\n([\s\S]*)$/.exec(chunk.trim());
    if (!m) continue;
    const text = m[2]!
      .replace(/\n\s*\(You are "[^"]*"\.[^\n]*\)\s*$/, '')
      .replace(/\n\s*Reply with: clamux-msg send [^\n]*\s*$/, '')
      .trim();
    out.push({ from: m[1]!.trim(), text });
  }
  return out;
}

function ts(entry: Record<string, unknown>): number | undefined {
  const t = entry.timestamp;
  if (typeof t === 'string') {
    const n = Date.parse(t);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof t === 'number') return t;
  return undefined;
}

function clip(s: string, n = MAX_TEXT): string {
  const t = s.trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
}

/** Limits for text people read in the conversation (generous: a page holds at most a few hundred items). */
const READ = { reply: 100_000, prompt: 50_000, message: 50_000, plan: 100_000, caption: 4_000, note: 8_000 };

/** Whole text, or the start with a visible note (never a silent cut mid-sentence). */
function clipRead(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n).trimEnd()}\n\n*(clamux shows the first ${n.toLocaleString('en-US')} of ${t.length.toLocaleString('en-US')} characters: the rest is in the terminal.)*` : t;
}

function firstLine(s: string): string {
  const line = s.trim().split(/\r?\n/)[0] ?? '';
  return clip(line, 140);
}

const NON_HUMAN_PREFIX = /^\s*<(task-notification|agent-message|channel|teammate-message|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr|user-memory-input)[\s>]/;
const STRIP_BLOCKS =
  /<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-message|pasted_content[^>]*)>[\s\S]*?<\/(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-message|pasted_content)>/g;

export interface CleanPrompt {
  text: string;
  isCommand: boolean;
}

/** Strip harness wrappers from a user prompt. Returns undefined for text a human did not type. */
export function cleanPrompt(raw: string): CleanPrompt | undefined {
  if (!raw || NON_HUMAN_PREFIX.test(raw)) return undefined;
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(raw);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim();
    const name = (cmd[1] ?? '').trim();
    const text = `${name.startsWith('/') ? name : '/' + name}${args ? ' ' + args : ''}`.trim();
    return text.length > 1 ? { text: clip(text), isCommand: true } : undefined;
  }
  const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(raw);
  if (bash) return { text: clip('!' + (bash[1] ?? '').trim()), isCommand: true };
  const s = raw.replace(STRIP_BLOCKS, '').trim();
  if (!s || NON_HUMAN_PREFIX.test(s)) return undefined;
  return { text: clip(s), isCommand: false };
}

/** The text of a tool result (a string, or an array of content blocks). */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

function textOfContent(content: unknown): { text: string; hasToolResult: boolean; images: number } {
  if (typeof content === 'string') return { text: content, hasToolResult: false, images: 0 };
  if (!Array.isArray(content)) return { text: '', hasToolResult: false, images: 0 };
  let text = '';
  let hasToolResult = false;
  let images = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') text += (text ? '\n' : '') + b.text;
    else if (b.type === 'tool_result') hasToolResult = true;
    else if (b.type === 'image') images++;
  }
  return { text, hasToolResult, images };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** One-line description of a tool call, e.g. "npm test" or "src/app.ts". */
export function summarizeTool(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return firstLine(str(i.description) || str(i.command));
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return baseName(str(i.file_path) || str(i.notebook_path) || str(i.path));
    case 'Grep':
      return clip(`"${str(i.pattern)}"${i.path ? ' in ' + baseName(str(i.path)) : ''}`, 120);
    case 'Glob':
      return clip(str(i.pattern), 120);
    case 'WebFetch':
      return clip(str(i.url).replace(/^https?:\/\//, ''), 120);
    case 'WebSearch':
      return clip(str(i.query), 120);
    case 'Agent':
    case 'Task':
      return clip(str(i.description) || str(i.subagent_type) || 'subagent', 120);
    case 'SendMessage':
      return clip(`→ ${str(i.to)}${i.summary ? ': ' + str(i.summary) : ''}`, 140);
    case 'TodoWrite':
      return 'Updating the plan';
    case 'Skill':
      return str(i.skill) || str(i.name) || 'skill';
    case 'AskUserQuestion':
      return 'Asking you a question';
    case 'ExitPlanMode':
      return 'Plan ready for review';
    default: {
      for (const v of Object.values(i)) {
        if (typeof v === 'string' && v.trim()) return firstLine(v);
      }
      return '';
    }
  }
}

/** "mcp__cs-search__search" -> "cs-search · search" */
export function displayToolName(name: string): string {
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return `${parts[1] ?? 'mcp'} · ${parts.slice(2).join('__') || '?'}`;
  }
  return name;
}

/** Apply one parsed JSONL entry to the metadata (mutates `m`). */
export function applyEntry(m: TranscriptMeta, entry: Record<string, unknown>): void {
  if (!entry || typeof entry !== 'object') return;
  const type = entry.type;
  const at = ts(entry);
  const sidechain = entry.isSidechain === true;

  if (typeof entry.sessionId === 'string' && !m.sessionId) m.sessionId = entry.sessionId;

  if (!sidechain) {
    if (at !== undefined) {
      if (m.firstAt === undefined || at < m.firstAt) m.firstAt = at;
      if (m.lastAt === undefined || at > m.lastAt) m.lastAt = at;
    }
    if (typeof entry.cwd === 'string' && entry.cwd) {
      if (!m.originCwd) m.originCwd = entry.cwd;
      m.cwd = entry.cwd;
    }
    if (typeof entry.gitBranch === 'string' && entry.gitBranch && entry.gitBranch !== 'HEAD') m.gitBranch = entry.gitBranch;
    if (typeof entry.version === 'string') m.version = entry.version;
    if (typeof entry.entrypoint === 'string') m.entrypoint = entry.entrypoint;
  }

  switch (type) {
    case 'ai-title':
      if (typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) m.aiTitle = clip(entry.aiTitle, 120);
      return;
    case 'agent-name':
      if (typeof entry.agentName === 'string' && entry.agentName.trim()) m.agentName = clip(entry.agentName, 80);
      return;
    case 'custom-title':
      if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) m.customTitle = clip(entry.customTitle, 120);
      return;
    case 'summary':
      if (typeof entry.summary === 'string' && entry.summary.trim()) m.summary = clip(entry.summary, 200);
      return;
    case 'last-prompt': {
      if (typeof entry.lastPrompt === 'string') {
        const c = cleanPrompt(entry.lastPrompt);
        if (c) m.lastPrompt = c.text;
      }
      return;
    }
    case 'permission-mode':
      if (typeof entry.permissionMode === 'string') m.permissionMode = entry.permissionMode;
      return;
    case 'bridge-session':
      if (typeof entry.bridgeSessionId === 'string') m.bridgeSessionId = entry.bridgeSessionId;
      return;
    case 'system': {
      if (sidechain) return;
      const sub = entry.subtype;
      if (sub === 'away_summary' && typeof entry.content === 'string') {
        m.awaySummary = clip(entry.content, 800);
        m.awaySummaryAt = at;
      } else if (sub === 'turn_duration') {
        m.turnEndedAt = at;
      } else if (sub === 'bridge_status' && typeof entry.url === 'string') {
        m.remoteUrl = entry.url;
      }
      return;
    }
    case 'user': {
      if (sidechain) return;
      const msg = entry.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      const { text, hasToolResult, images } = textOfContent(content);
      if (hasToolResult && Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block?.type !== 'tool_result') continue;
          if (m.lastTool && block.tool_use_id === m.lastTool.id) {
            m.lastTool = { ...m.lastTool, done: true, isError: block.is_error === true };
          }
          // published pages come back in tool results (e.g. an artifact publish tool)
          if (block.is_error !== true) linksIn(resultText(block.content), at, m);
        }
        return;
      }
      if (entry.isMeta === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return;
      const c = cleanPrompt(text || (images ? '[image]' : ''));
      if (!c) return;
      m.promptCount++;
      if (!c.isCommand) {
        if (!m.firstPrompt) m.firstPrompt = c.text;
        for (const mention of issueMentionsFromText(c.text)) {
          if (!m.issueMentions.includes(mention.number)) m.issueMentions.push(mention.number);
        }
      }
      m.lastPrompt = c.text;
      m.lastPromptAt = at;
      return;
    }
    case 'assistant': {
      if (sidechain) return;
      const msg = entry.message as Record<string, unknown> | undefined;
      if (!msg) return;
      m.assistantCount++;
      if (typeof msg.model === 'string' && msg.model !== '<synthetic>') m.model = msg.model;
      const usage = msg.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage.input_tokens === 'number') {
        const ctx = (usage.input_tokens as number) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
        if (ctx > 0) m.contextTokens = ctx;
        const cc = usage.cache_creation as Record<string, unknown> | undefined;
        if (num(cc?.ephemeral_1h_input_tokens) > 0) m.cacheTtlSec = 3600;
        else if (num(cc?.ephemeral_5m_input_tokens) > 0 && m.cacheTtlSec !== 3600) m.cacheTtlSec = 300;
        if (at !== undefined) m.lastApiAt = at;
      }
      const content = msg.content;
      if (!Array.isArray(content)) return;
      for (const block of content as Record<string, unknown>[]) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          m.lastAssistantText = clip(block.text, 900);
          m.lastAssistantAt = at;
          linksIn(block.text, at, m);
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          m.toolCount++;
          const name = block.name;
          const input = block.input as Record<string, unknown> | undefined;
          m.lastTool = { id: str(block.id), name, summary: summarizeTool(name, input), at: at ?? Date.now(), done: false };
          if (name === 'TodoWrite' && Array.isArray(input?.todos)) {
            m.todos = (input!.todos as Record<string, unknown>[]).slice(0, 50).map((t) => ({
              content: clip(str(t.content), 200),
              status: str(t.status) || 'pending',
              activeForm: t.activeForm ? clip(str(t.activeForm), 200) : undefined,
            }));
          } else if (name === 'SendMessage' && typeof input?.to === 'string') {
            m.sentMessages.push({ to: input.to, summary: input.summary ? clip(str(input.summary), 160) : undefined, at: at ?? Date.now() });
            if (m.sentMessages.length > MAX_SENT) m.sentMessages.splice(0, m.sentMessages.length - MAX_SENT);
          } else if (name === 'SendUserFile') {
            const files = Array.isArray(input?.files) ? (input!.files as unknown[]).filter((f): f is string => typeof f === 'string') : typeof input?.file === 'string' ? [input.file] : [];
            const caption = input?.caption ? clip(str(input.caption), 300) : undefined;
            for (const path of files) addArtifact(m, { kind: 'file', path, title: caption, at: at ?? Date.now(), source: 'SendUserFile' });
          } else if ((name === 'Write' || name === 'NotebookEdit') && typeof (input?.file_path ?? input?.notebook_path) === 'string') {
            const path = str(input!.file_path) || str(input!.notebook_path);
            if (DOC_FILE.test(path)) addArtifact(m, { kind: 'file', path, at: at ?? Date.now(), source: name });
          } else if (name === 'ExitPlanMode' && typeof input?.plan === 'string') {
            addArtifact(m, { kind: 'plan', title: firstLineOf(input.plan) || 'Plan', at: at ?? Date.now(), source: 'ExitPlanMode' });
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Parse a chunk of JSONL text into entries, ignoring malformed lines. */
export function parseLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l || l[0] !== '{') continue;
    try {
      out.push(JSON.parse(l) as Record<string, unknown>);
    } catch {
      /* partial or corrupt line */
    }
  }
  return out;
}

/** Build a readable conversation timeline (newest last) from transcript entries. */
export function toConversation(entries: Record<string, unknown>[], limit = 80): ConversationItem[] {
  return conversationItems(entries).items.slice(-limit);
}

/** Every conversation item, plus the index of the entry each one came from (non-decreasing). */
export function conversationItems(entries: Record<string, unknown>[]): { items: ConversationItem[]; entryOf: number[] } {
  const items: ConversationItem[] = [];
  const entryOf: number[] = [];
  const toolIndex = new Map<string, number>();
  /** A user's text: a message clamux delivered (recorded as hook output), or a prompt. */
  const prompt = (text: string, images: number, at: number | undefined) => {
    const delivered = text.includes('[clamux] Message from') ? parseClamuxMessages(text) : [];
    if (delivered.length) {
      for (const d of delivered) items.push({ kind: 'clamux', from: d.from, text: clipRead(d.text, READ.message), at });
      return;
    }
    const c = cleanPrompt(text || (images ? '[image]' : ''));
    if (c) items.push({ kind: 'user', text: c.isCommand ? c.text : clipRead(text.replace(STRIP_BLOCKS, '').trim() || c.text, READ.prompt), at });
  };
  for (let k = 0; k < entries.length; k++) {
    // items pushed while handling the previous entry belong to it
    while (entryOf.length < items.length) entryOf.push(k - 1);
    const entry = entries[k]!;
    if (entry.isSidechain === true) continue;
    const at = ts(entry);
    if (entry.type === 'user') {
      const msg = entry.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block?.type === 'tool_result' && block.is_error === true) {
            const idx = toolIndex.get(str(block.tool_use_id));
            if (idx !== undefined && items[idx]) items[idx]!.isError = true;
          }
        }
      }
      if (entry.isMeta === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) continue;
      const { text, hasToolResult, images } = textOfContent(content);
      if (hasToolResult) continue;
      prompt(text, images, at);
    } else if (entry.type === 'attachment') {
      // What arrives while Claude is working (a prompt typed then, a message clamux delivered then)
      // is recorded as a queued command, not as a user entry, unless it also is one just after.
      const a = entry.attachment as Record<string, unknown> | undefined;
      if (a?.type !== 'queued_command' || typeof a.prompt !== 'string' || !a.prompt.trim()) continue;
      const queued = a.prompt.trim();
      const again = entries.slice(k + 1, k + 40).some((e) => e.type === 'user' && textOfContent((e.message as Record<string, unknown> | undefined)?.content).text.trim() === queued);
      if (!again) prompt(a.prompt, 0, ts(a) ?? at);
    } else if (entry.type === 'assistant') {
      const msg = entry.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Record<string, unknown>[]) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          items.push({ kind: 'assistant', text: clipRead(block.text, READ.reply), at });
        } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
          const input = (block.input ?? {}) as Record<string, unknown>;
          if (block.name === 'SendUserFile') {
            const files = Array.isArray(input.files) ? (input.files as unknown[]).filter((f): f is string => typeof f === 'string') : typeof input.file === 'string' ? [input.file] : [];
            items.push({ kind: 'artifact', files, text: clipRead(str(input.caption), READ.caption), at });
            continue;
          }
          if (block.name === 'ExitPlanMode' && typeof input.plan === 'string') {
            items.push({ kind: 'plan', text: clipRead(input.plan, READ.plan), at });
            continue;
          }
          toolIndex.set(str(block.id), items.length);
          items.push({ kind: 'tool', toolName: displayToolName(block.name), text: summarizeTool(block.name, block.input), at });
        }
      }
    } else if (entry.type === 'system' && entry.subtype === 'away_summary' && typeof entry.content === 'string') {
      items.push({ kind: 'system', text: clipRead(entry.content, READ.note), at });
    } else if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const meta = (entry.compactMetadata ?? {}) as Record<string, unknown>;
      const kTok = (n: unknown) => (typeof n === 'number' ? `${Math.round(n / 1000)}k` : '?');
      items.push({ kind: 'system', text: `Conversation compacted (${meta.trigger === 'manual' ? '/compact' : 'automatically'}): ${kTok(meta.preTokens)} → ${kTok(meta.postTokens)} tokens`, at });
    }
  }
  while (entryOf.length < items.length) entryOf.push(entries.length - 1);
  return { items, entryOf };
}
