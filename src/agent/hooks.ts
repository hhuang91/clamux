/**
 * Claude Code hook events (sent by the clamux plugin's hook script to the local agent).
 * They add what the registry and transcripts cannot say: *why* a session waits
 * (permission prompt, question), turn ends, failures and clean exits.
 */
import { EventEmitter } from 'node:events';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import type { PendingNotice } from '../shared/types.js';
import { logger } from '../util/log.js';

const log = logger('hooks');

export interface HookState {
  sessionId: string;
  lastEvent: string;
  lastEventAt: number;
  notice?: PendingNotice;
  ended?: { at: number; reason?: string };
  startedAt?: number;
  startSource?: string;
  promptAt?: number;
  stoppedAt?: number;
  cwd?: string;
  pid?: number;
  socket?: string;
  title?: string;
  lastAssistant?: string;
  /** clamux plugin version that sent the events */
  pluginVersion?: string;
}

export interface HookEnvelope {
  event: string;
  payload: Record<string, unknown>;
  ppid?: number;
  socket?: string;
  at?: number;
  /** plugin version (scripts from 0.2 on) */
  v?: string;
}

function s(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export class HookIngest extends EventEmitter {
  readonly states = new Map<string, HookState>();

  constructor(private readonly spoolDir: string) {
    super();
  }

  /** Replay events the hook script spooled while the agent was down. */
  async replaySpool(): Promise<void> {
    if (!existsSync(this.spoolDir)) return;
    const files = (await fsp.readdir(this.spoolDir)).filter((f) => f.endsWith('.jsonl')).sort();
    let n = 0;
    for (const f of files) {
      const full = path.join(this.spoolDir, f);
      try {
        const text = await fsp.readFile(full, 'utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            this.ingest(JSON.parse(line) as HookEnvelope, true);
            n++;
          } catch {
            /* skip */
          }
        }
        await fsp.unlink(full);
      } catch (err) {
        log.debug(`spool ${f}`, err);
      }
    }
    if (n) log.info(`replayed ${n} spooled hook events`);
  }

  ingest(env: HookEnvelope, replay = false): HookState | undefined {
    const p = env.payload ?? {};
    const sessionId = s(p.session_id);
    if (!sessionId) return undefined;
    const at = typeof env.at === 'number' ? env.at : Date.now();
    const event = env.event || s(p.hook_event_name) || 'unknown';
    let st = this.states.get(sessionId);
    if (!st) this.states.set(sessionId, (st = { sessionId, lastEvent: event, lastEventAt: at }));
    if (at < st.lastEventAt - 60_000 && !replay) return st; // very late / out of order
    st.lastEvent = event;
    st.lastEventAt = at;
    if (env.ppid) st.pid = env.ppid;
    if (env.socket) st.socket = env.socket;
    if (typeof env.v === 'string' && /^[\w.+-]{1,32}$/.test(env.v)) st.pluginVersion = env.v;
    const cwd = s(p.cwd);
    if (cwd) st.cwd = cwd;
    const title = s(p.session_title);
    if (title) st.title = title;

    switch (event) {
      case 'SessionStart':
        st.ended = undefined;
        st.notice = undefined;
        st.startedAt = at;
        st.startSource = s(p.source);
        break;
      case 'UserPromptSubmit':
        st.notice = undefined;
        st.promptAt = at;
        st.ended = undefined;
        break;
      case 'Notification': {
        const type = s(p.notification_type) ?? '';
        const message = s(p.message) ?? 'Claude needs your attention';
        if (type === 'permission_prompt') st.notice = { kind: 'permission', message, at };
        else if (/elicitation|needs_input|question/.test(type)) st.notice = { kind: 'question', message, at };
        else if (type === 'idle_prompt') st.notice = st.notice?.kind === 'permission' ? st.notice : { kind: 'idle', message, at };
        break;
      }
      case 'PermissionRequest': {
        const tool = s(p.tool_name) ?? 'a tool';
        const input = (p.tool_input ?? {}) as Record<string, unknown>;
        const what = s(input.description) ?? s(input.command) ?? s(input.file_path) ?? '';
        st.notice = { kind: 'permission', message: `Wants to use ${tool}${what ? `: ${what.slice(0, 160)}` : ''}`, at };
        break;
      }
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied':
        if (st.notice?.kind === 'permission') st.notice = undefined;
        break;
      case 'Stop':
        st.notice = undefined;
        st.stoppedAt = at;
        st.lastAssistant = s(p.last_assistant_message)?.slice(0, 900);
        break;
      case 'StopFailure':
        st.notice = { kind: 'error', message: s(p.error) ?? 'The turn failed', at };
        st.stoppedAt = at;
        break;
      case 'SessionEnd':
        st.ended = { at, reason: s(p.reason) };
        st.notice = undefined;
        break;
      case 'CwdChanged':
        st.cwd = s(p.new_cwd) ?? s(p.cwd) ?? st.cwd;
        break;
      default:
        break;
    }
    if (!replay) this.emit('event', sessionId, event, st);
    else this.emit('replay', sessionId);
    return st;
  }
}
