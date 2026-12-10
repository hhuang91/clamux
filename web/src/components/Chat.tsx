/**
 * Chat with a session: its own conversation (prompts typed in its terminal, Claude's replies,
 * tool work, shared files, plans) plus clamux messages, with a composer that sends through
 * clamux. Messages wake an idle session; its answer shows up here as the transcript grows.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AlertTriangle, AppWindow, Bot, ChevronDown, ChevronRight, ChevronUp, ExternalLink, ListChecks, Loader2, PanelRight, Send, Sparkles, SquareTerminal, User, Wrench, X } from 'lucide-react';
import type { ConversationItem } from '@shared/protocol';
import type { ClamuxMessage, SessionView } from '@shared/types';
import { api } from '../api';
import { deliveryOf } from '../lib/delivery';
import { clock, copyText, hueColor } from '../lib/format';
import { asksToAct, listActions, outwardActions } from '../lib/outward';
import { Markdown } from '../lib/markdown';
import { repoFullName, statusOf, titleOf } from '../lib/model';
import { toast, ui, useStore } from '../store';
import { ArtifactFile } from './Artifacts';
import { StatusDot } from './ui';

/** Items per page when opening the chat or loading earlier messages. */
const PAGE = 120;
/** Items re-read when the session moves on (older ones are kept). */
const TAIL = 40;

type Keyed = ConversationItem & { key: string };

type Row =
  | { type: 'item'; item: Keyed; key: string }
  | { type: 'tools'; items: Keyed[]; key: string }
  | { type: 'pending'; msg: ClamuxMessage };

/** Stable keys from the transcript position, so loading earlier messages keeps what is shown. */
function keyed(items: ConversationItem[], prefix: string): Keyed[] {
  const seen = new Map<number, number>();
  return items.map((it, i) => {
    if (typeof it.pos !== 'number') return { ...it, key: `${prefix}${i}` };
    const n = seen.get(it.pos) ?? 0;
    seen.set(it.pos, n + 1);
    return { ...it, key: `${it.pos}.${n}` };
  });
}

/** Consecutive tool calls fold into one row. */
function group(items: Keyed[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    const last = rows[rows.length - 1];
    if (item.kind === 'tool') {
      if (last?.type === 'tools') last.items.push(item);
      else rows.push({ type: 'tools', items: [item], key: item.key });
    } else rows.push({ type: 'item', item, key: item.key });
  }
  return rows;
}

function ToolGroup({ items }: { items: ConversationItem[] }) {
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  for (const t of items) counts.set(t.toolName ?? 'tool', (counts.get(t.toolName ?? 'tool') ?? 0) + 1);
  const errors = items.filter((t) => t.isError).length;
  const summary = [...counts.entries()].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
  return (
    <div className="chat-tools">
      <button className="chat-tools-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <Wrench size={12} />
        <span className="ellipsis">
          {items.length === 1 ? `${items[0]!.toolName}: ${items[0]!.text}` : `${items.length} steps · ${summary}`}
        </span>
        {errors > 0 && (
          <span className="chip danger" title="Steps that failed">
            {errors} failed
          </span>
        )}
      </button>
      {open && (
        <div className="chat-tools-list">
          {items.map((t, i) => (
            <div key={i} className={`msg tool${t.isError ? ' err' : ''}`} title={t.text}>
              <span className="tool">{t.toolName}</span>
              <span className="txt">{t.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PlanCard({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const title = (text.split('\n').find((l) => l.trim()) ?? 'Plan').replace(/^#+\s*/, '');
  return (
    <div className="chat-card plan">
      <button className="chat-tools-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <ListChecks size={13} /> <b className="ellipsis">Plan: {title}</b>
      </button>
      {open && (
        <div className="chat-card-body">
          <Markdown text={text} />
        </div>
      )}
    </div>
  );
}

/** "the Claude session "web-1a" (title) on PC, …" -> "web-1a" */
export function senderName(from: string | undefined): { mine: boolean; label: string } {
  if (!from || /^the user\b/i.test(from)) return { mine: true, label: 'You · via clamux' };
  const handle = /"([^"]+)"/.exec(from)?.[1];
  return { mine: false, label: handle ? `From ${handle}` : `From ${from.slice(0, 60)}` };
}

function Bubble({ item, sessionKey }: { item: ConversationItem; sessionKey: string }) {
  const time = item.at ? clock(item.at) : '';
  switch (item.kind) {
    case 'user':
      return (
        <div className="bubble-row me">
          <div className="bubble me" title={time}>
            <div className="who">
              <User size={11} /> You · in the terminal
            </div>
            <div className="plain">{item.text}</div>
          </div>
        </div>
      );
    case 'clamux': {
      const s = senderName(item.from);
      return (
        <div className={`bubble-row${s.mine ? ' me' : ''}`}>
          <div className={`bubble ${s.mine ? 'me' : 'peer'}`} title={`${time}${item.from ? ` · ${item.from}` : ''}`}>
            <div className="who">{s.label}</div>
            <div className="plain">{item.text}</div>
          </div>
        </div>
      );
    }
    case 'assistant':
      return (
        <div className="bubble-row">
          <div className="avatar" title={time}>
            <Bot size={14} />
          </div>
          <div className="bubble claude">
            <Markdown text={item.text} />
          </div>
        </div>
      );
    case 'artifact':
      return (
        <div className="bubble-row">
          <div className="avatar">
            <Bot size={14} />
          </div>
          <div className="bubble claude files">
            {item.text && <div className="caption">{item.text}</div>}
            <div className="artifact-grid">
              {(item.files ?? []).map((f) => (
                <ArtifactFile key={f} sessionKey={sessionKey} path={f} at={item.at} compact />
              ))}
            </div>
          </div>
        </div>
      );
    case 'plan':
      return (
        <div className="bubble-row">
          <div className="avatar">
            <Bot size={14} />
          </div>
          <PlanCard text={item.text} />
        </div>
      );
    case 'system':
      return (
        <div className="chat-note">
          <Sparkles size={12} /> {item.text}
        </div>
      );
    default:
      return null;
  }
}

function ChatPanel({ s }: { s: SessionView }) {
  // select stable references only; derived arrays come from useMemo (a fresh array inside the
  // selected object would make every read look like a change)
  const { machine, repo, settings, now, messages } = useStore(
    useShallow((st) => ({
      machine: st.machines[s.machineId],
      repo: s.repoId ? st.repos[s.repoId] : undefined,
      settings: st.settings,
      now: st.now,
      messages: st.messages,
    })),
  );
  const outbox = useMemo(
    () =>
      Object.values(messages)
        .filter((m) => m.from === 'user' && m.to === s.key)
        .sort((a, b) => a.at - b.at),
    [messages, s.key],
  );
  const [items, setItems] = useState<Keyed[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** where the oldest loaded page starts (byte offset), and whether there is more before it */
  const [oldest, setOldest] = useState<number | undefined>(undefined);
  const [more, setMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // the unsent text lives in the store per session, so closing the chat or clicking away keeps it
  const text = useStore((st) => st.drafts[s.key] ?? '');
  const setText = (v: string) => ui.setDraft(s.key, v);
  const [sending, setSending] = useState(false);
  /** sending paused: the message asks for something a session will not do on a note (see outward.ts) */
  const [held, setHeld] = useState<string[] | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  /** distance from the bottom to restore after older messages were put on top */
  const keepFromBottom = useRef<number | undefined>(undefined);
  const loaded = useRef(false);
  const online = !!machine?.online;
  const status = statusOf(s, settings, now);
  const delivery = deliveryOf(s, machine);

  useEffect(() => {
    setItems(null);
    setError(null);
    setOldest(undefined);
    setMore(false);
    loaded.current = false;
    stick.current = true;
    inputRef.current?.focus();
  }, [s.key]);

  // the newest messages: a full page at first, then only the tail as the session moves on
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    const first = !loaded.current;
    const t = setTimeout(
      () =>
        api
          .conversation(s.key, { limit: first ? PAGE : TAIL })
          .then((page) => {
            if (cancelled) return;
            setError(null);
            const fresh = keyed(page.items, 't');
            loaded.current = true;
            if (page.start === undefined) {
              // an agent that cannot page (before 0.2): just the newest items
              setItems(fresh);
              setMore(false);
              return;
            }
            const start = page.start;
            setItems((prev) => (first || !prev ? fresh : [...prev.filter((i) => (i.pos ?? -1) < start), ...fresh]));
            if (first) {
              setOldest(start);
              setMore(page.more);
            }
          })
          .catch((e: Error) => !cancelled && setError(e.message)),
      first ? 0 : 500,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [s.key, s.lastActivityAt, online, outbox.length]);

  const loadEarlier = async () => {
    if (oldest === undefined || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api.conversation(s.key, { limit: PAGE, before: oldest });
      const older = keyed(page.items, 'o');
      const el = bodyRef.current;
      keepFromBottom.current = el ? el.scrollHeight - el.scrollTop : undefined;
      stick.current = false;
      setItems((prev) => [...older, ...(prev ?? [])]);
      setOldest(page.start);
      setMore(page.more);
    } catch (err) {
      toast({ level: 'error', title: 'Could not load earlier messages', body: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoadingOlder(false);
    }
  };

  // messages sent from here that the transcript does not show yet
  const pending = useMemo(() => {
    const seen = new Set((items ?? []).filter((i) => i.kind === 'clamux').map((i) => i.text.trim()));
    const lastAt = Math.max(0, ...(items ?? []).map((i) => i.at ?? 0));
    return outbox.filter((m) => m.state !== 'cancelled' && !seen.has(m.text.trim()) && (m.state !== 'delivered' || (m.deliveredAt ?? m.at) > lastAt - 60_000) && Date.now() - m.at < 7 * 86_400_000);
  }, [items, outbox]);

  const rows = useMemo<Row[]>(() => [...group(items ?? []), ...pending.map((msg) => ({ type: 'pending' as const, msg }))], [items, pending]);
  // the latest reply, if it ends asking you to approve a commit, a push…: nothing answered it yet
  const last = rows[rows.length - 1];
  const asking = last?.type === 'item' && last.item.kind === 'assistant' ? asksToAct(last.item.text) : [];

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (keepFromBottom.current !== undefined) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = undefined;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [rows, s.activity]);

  const cancel = async (m: ClamuxMessage) => {
    const r = await api.cancelMessage(m.id);
    if (r?.cancelPending) toast({ level: 'warning', title: 'Taken out of the queue', body: `${machine?.label ?? 'Its machine'} did not confirm yet; it is told again when it reconnects.` });
  };

  // where you can say it as yourself: the session in a terminal (background ones), or its claude.ai page
  const openers: { id: 'show' | 'remote'; run: () => void }[] = [];
  if (s.bgId && online) openers.push({ id: 'show', run: () => void api.show(s.key) });
  if (s.remote?.url) {
    const url = s.remote.url;
    openers.push({ id: 'remote', run: () => void window.open(url, '_blank', 'noreferrer') });
  }

  const copyThen = async (open?: () => void) => {
    const ok = await copyText(text.trim());
    toast({ level: ok ? 'success' : 'error', title: ok ? 'Copied: paste it there' : 'Could not copy it' }, 2600);
    if (!ok) return;
    setHeld(null);
    ui.setDraft(s.key, '');
    open?.();
  };

  const send = async (anyway = false) => {
    const body = text.trim();
    if (!body || sending) return;
    if (!anyway) {
      const acts = outwardActions(body);
      if (acts.length) return setHeld(acts);
    }
    setHeld(null);
    const key = s.key;
    setSending(true);
    stick.current = true;
    const r = await api.message(key, body);
    setSending(false);
    if (r) {
      ui.setDraft(key, '');
      if (inputRef.current) inputRef.current.style.height = 'auto';
    }
    inputRef.current?.focus();
  };

  // a draft from earlier gets its full height back
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.value) el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [s.key]);

  let lastDay = '';
  return (
    <div className="backdrop chat-backdrop" onMouseDown={(e) => e.target === e.currentTarget && ui.closeChat()}>
      <div
        className="chat"
        role="dialog"
        aria-label={`Chat with ${titleOf(s)}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            ui.closeChat();
          }
        }}
      >
        <div className="chat-head">
          <StatusDot tone={status.tone} title={status.label} />
          <div className="chat-title">
            <b title={titleOf(s)}>{titleOf(s)}</b>
            <div className="hint ellipsis">
              {status.label}
              {machine && (
                <>
                  {' · '}
                  <span style={{ color: hueColor(machine.hue, 45) }}>{machine.label}</span>
                </>
              )}
              {repo ? ` · ${repoFullName(repo)}` : ''}
              {s.gitBranch ? ` @ ${s.gitBranch}` : ''}
              {s.subpath ? ` · ${s.subpath}` : ''}
            </div>
          </div>
          <span className="spacer" />
          {s.bgId && (
            <button className="btn small ghost" onClick={() => void api.show(s.key)} disabled={!online} title="Open it in a terminal (claude attach); Ctrl+Z leaves it running">
              <AppWindow size={13} /> Show
            </button>
          )}
          {s.remote?.url && (
            <a
              className="btn small ghost"
              href={s.remote.url}
              target="_blank"
              rel="noreferrer"
              title="Remote Control: this session on claude.ai. What you type there counts like typing in its terminal, so actions auto mode holds back from dashboard messages (commit, push) go through."
            >
              <ExternalLink size={13} /> claude.ai
            </a>
          )}
          <button className="icon-btn" title="Open a terminal in its folder" onClick={() => void api.terminal(s.key)} disabled={!online}>
            <SquareTerminal size={16} />
          </button>
          <button className="icon-btn" title="Details" onClick={() => (ui.closeChat(), ui.select(s.key))}>
            <PanelRight size={16} />
          </button>
          <button className="icon-btn" title="Close (Esc)" onClick={() => ui.closeChat()}>
            <X size={16} />
          </button>
        </div>
        <div
          className="chat-body"
          ref={bodyRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          }}
        >
          {!online && <div className="chat-note">{machine?.label ?? 'The machine'} is offline: showing nothing until it reconnects.</div>}
          {error && <div className="chat-note">Could not read the conversation: {error}</div>}
          {online && !items && !error && (
            <div className="chat-note">
              <Loader2 size={13} className="spin" /> Reading the conversation…
            </div>
          )}
          {items && more && (
            <button className="btn small load-earlier" onClick={() => void loadEarlier()} disabled={loadingOlder}>
              {loadingOlder ? <Loader2 size={13} className="spin" /> : <ChevronUp size={13} />} Load earlier messages
            </button>
          )}
          {items && !more && oldest !== undefined && items.length > 0 && <div className="chat-day">Beginning of the conversation</div>}
          {items && !items.length && <div className="chat-note">No messages yet.</div>}
          {rows.map((row, idx) => {
            const at = row.type === 'pending' ? row.msg.at : row.type === 'tools' ? row.items[0]!.at : row.item.at;
            const day = at ? new Date(at).toDateString() : '';
            const sep = day && day !== lastDay ? <div className="chat-day">{new Date(at!).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}</div> : null;
            if (day) lastDay = day;
            return (
              <Fragment key={row.type === 'pending' ? `p-${row.msg.id}` : `${row.type}-${row.key}`}>
                {sep}
                {row.type === 'tools' && <ToolGroup items={row.items} />}
                {row.type === 'item' && <Bubble item={row.item} sessionKey={s.key} />}
                {row.type === 'pending' && (
                  <div className="bubble-row me">
                    <div className="bubble me pending">
                      <div className="who">You · via clamux</div>
                      <div className="plain">{row.msg.text}</div>
                      <div className="state">
                        <span>
                          {row.msg.state === 'delivered' ? 'delivered · waiting for Claude' : row.msg.state === 'failed' ? `not delivered: ${row.msg.error ?? ''}` : 'queued: delivered when the session listens'}
                        </span>
                        {row.msg.state !== 'delivered' && (
                          <button className="bubble-act" onClick={() => void cancel(row.msg)} title="Take it out of the queue: the session never gets it">
                            <X size={11} /> {row.msg.state === 'failed' ? 'Remove' : 'Cancel'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {idx === rows.length - 1 && null}
              </Fragment>
            );
          })}
          {asking.length > 0 && s.activity !== 'working' && (
            <div className="act-note">
              <AlertTriangle size={13} />
              <span>
                It asks you to approve {listActions(asking)}. An answer from here reaches it as a note, not as you, so answer where you type
                {openers.length ? '.' : ': its terminal.'}
              </span>
              {openers.map((o) => (
                <button key={o.id} className="btn small" onClick={o.run}>
                  {o.id === 'show' ? (
                    <>
                      <AppWindow size={12} /> Show
                    </>
                  ) : (
                    <>
                      <ExternalLink size={12} /> claude.ai
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
          {s.presence === 'live' && s.activity === 'working' && (
            <div className="bubble-row">
              <div className="avatar">
                <Bot size={14} />
              </div>
              <div className="typing">
                <span className="dots">
                  <i />
                  <i />
                  <i />
                </span>
                {s.lastTool && !s.lastTool.done ? `${s.lastTool.name}: ${s.lastTool.summary}` : 'Working…'}
              </div>
            </div>
          )}
          {s.presence === 'live' && s.activity === 'waiting' && (
            <div className="chat-note warn">
              <AlertTriangle size={13} /> {s.pendingNotice?.message ?? 'Waiting for an answer in its terminal.'}
            </div>
          )}
        </div>
        <div className="chat-compose">
          {held && (
            <div className="hold-note" role="alert">
              <div>
                <AlertTriangle size={13} /> <b>Looks like this asks for {listActions(held)}.</b> It reaches the session as a note from clamux, not as you typing,
                so the session (and auto mode) will likely hold back. Say it where you type instead{openers.length ? '' : ': its terminal'}.
              </div>
              <div className="hold-acts">
                {openers.map((o, i) => (
                  <button key={o.id} className={`btn small${i === 0 ? ' primary' : ''}`} onClick={() => void copyThen(o.run)}>
                    {o.id === 'show' ? <AppWindow size={12} /> : <ExternalLink size={12} />} Copy and {o.id === 'show' ? 'show it' : 'open on claude.ai'}
                  </button>
                ))}
                {!openers.length && (
                  <button className="btn small primary" onClick={() => void copyThen()}>
                    Copy
                  </button>
                )}
                <button
                  className="btn small"
                  onClick={() => {
                    setHeld(null);
                    inputRef.current?.focus();
                  }}
                >
                  Edit
                </button>
                <button className="btn small ghost" onClick={() => void send(true)}>
                  Send anyway
                </button>
              </div>
            </div>
          )}
          {delivery.note && (
            <div className={`hint warnline${delivery.ready ? ' soft' : ''}`}>
              <AlertTriangle size={12} />
              {delivery.note}
            </div>
          )}
          <div className="compose-row">
            <textarea
              ref={inputRef}
              className="textarea"
              rows={1}
              value={text}
              placeholder={`Message ${titleOf(s)}…`}
              onChange={(e) => {
                setText(e.target.value);
                if (held) setHeld(null);
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(200, e.target.scrollHeight)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button className="btn primary send" onClick={() => void send()} disabled={!text.trim() || sending} title="Send (Enter)">
              {sending ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
            </button>
          </div>
          <div className="hint">Enter sends · Shift+Enter for a new line · it arrives as "[clamux] Message from the user"</div>
        </div>
      </div>
    </div>
  );
}

export function ChatWindow() {
  const s = useStore((st) => (st.chatWith ? st.sessions[st.chatWith] : undefined));
  if (!s) return null;
  return <ChatPanel s={s} />;
}
