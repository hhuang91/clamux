/**
 * Pure helpers that turn Claude Code transcript lines (JSONL) into session metadata.
 *
 * The transcript format is internal to Claude Code and changes between versions, so
 * everything here is defensive: unknown line types are ignored, every field is optional.
 */
import type { ConversationItem } from '../shared/protocol.js';
import type { SentMessage, TodoItem, ToolActivity } from '../shared/types.js';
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
  /** Only part of the file was read, so counts are lower bounds. */
  partial?: boolean;
}

export function emptyMeta(): TranscriptMeta {
  return { promptCount: 0, assistantCount: 0, toolCount: 0, sentMessages: [], issueMentions: [] };
}

const MAX_TEXT = 600;
const MAX_SENT = 30;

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
          if (block?.type === 'tool_result' && m.lastTool && block.tool_use_id === m.lastTool.id) {
            m.lastTool = { ...m.lastTool, done: true, isError: block.is_error === true };
          }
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
  const items: ConversationItem[] = [];
  const toolIndex = new Map<string, number>();
  for (const entry of entries) {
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
      const c = cleanPrompt(text || (images ? '[image]' : ''));
      if (c) items.push({ kind: 'user', text: c.isCommand ? c.text : clip(text.replace(STRIP_BLOCKS, '').trim() || c.text, 4000), at });
    } else if (entry.type === 'assistant') {
      const msg = entry.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Record<string, unknown>[]) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          items.push({ kind: 'assistant', text: clip(block.text, 6000), at });
        } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
          toolIndex.set(str(block.id), items.length);
          items.push({ kind: 'tool', toolName: displayToolName(block.name), text: summarizeTool(block.name, block.input), at });
        }
      }
    } else if (entry.type === 'system' && entry.subtype === 'away_summary' && typeof entry.content === 'string') {
      items.push({ kind: 'system', text: clip(entry.content, 2000), at });
    } else if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const meta = (entry.compactMetadata ?? {}) as Record<string, unknown>;
      const k = (n: unknown) => (typeof n === 'number' ? `${Math.round(n / 1000)}k` : '?');
      items.push({ kind: 'system', text: `Conversation compacted (${meta.trigger === 'manual' ? '/compact' : 'automatically'}): ${k(meta.preTokens)} → ${k(meta.postTokens)} tokens`, at });
    }
  }
  return items.slice(-limit);
}
