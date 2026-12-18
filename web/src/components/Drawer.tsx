import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  Check,
  AppWindow,
  Circle,
  CircleCheck,
  CircleDot,
  Code2,
  ExternalLink,
  Archive,
  ArchiveRestore,
  FolderOpen,
  GitBranch,
  Link2,
  Loader2,
  Pencil,
  Pin,
  RotateCcw,
  ListChecks,
  Paperclip,
  Send,
  Sparkles,
  SquareTerminal,
  Unlink,
  MessagesSquare,
  Power,
  X,
} from 'lucide-react';
import type { ConversationItem } from '@shared/protocol';
import type { SessionView } from '@shared/types';
import { baseName } from '@shared/paths';
import { api } from '../api';
import { ago, agoLong, clock, duration, hueColor, tokens } from '../lib/format';
import { Markdown } from '../lib/markdown';
import { attentionOf, issueId, prForBranch, repoFullName, sessionIssue, statusOf, titleOf, worktreeLabel } from '../lib/model';
import { deliveryOf } from '../lib/delivery';
import { ui, useStore } from '../store';
import { CacheRing, CopyButton, GitHubMark, PrChip, StatusDot, TimeAgo } from './ui';
import { ArtifactsSection } from './Artifacts';
import { senderName } from './Chat';
import { onLookingChange, userLooking } from '../lib/looking';
import { money, share, usageTotal } from './Usage';

function resumeCommand(platform: string, s: SessionView): string {
  const cwd = s.cwdExists ? s.cwd : (s.originCwd ?? s.cwd);
  return platform === 'win32' ? `cd "${cwd}"; claude --resume ${s.sessionId}` : `cd '${cwd.replace(/'/g, `'\\''`)}' && claude --resume ${s.sessionId}`;
}

function TitleEditor({ s }: { s: SessionView }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const title = titleOf(s);
  if (editing) {
    const save = () => {
      setEditing(false);
      if (value.trim() !== (s.meta.label ?? '')) void api.meta(s.key, { label: value.trim() || undefined });
    };
    return (
      <h2>
        <input
          className="input"
          autoFocus
          value={value}
          placeholder={s.agentName ?? s.aiTitle ?? 'Label'}
          onChange={(e) => setValue(e.target.value)}
          // leaving the field saves it, but not when the whole page lost focus: switching apps (to
          // copy a name, say) kept a half-typed one, and Vieb takes focus back after every click
          onBlur={() => document.hasFocus() && save()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setEditing(false);
            }
          }}
        />
      </h2>
    );
  }
  return (
    <h2 title={title}>
      {title}{' '}
      <button
        className="icon-btn small"
        title="Rename (a label only clamux shows)"
        onClick={() => {
          setValue(s.meta.label ?? title);
          setEditing(true);
        }}
        style={{ verticalAlign: 'middle' }}
      >
        <Pencil size={12} />
      </button>
    </h2>
  );
}

/** This session's share of all sessions' usage (weighted by API price), over 5 hours and 7 days. */
function SessionUsageLine({ s }: { s: SessionView }) {
  const totals = useStore(useShallow((st) => ({ h5: usageTotal(st.sessions, 'h5'), d7: usageTotal(st.sessions, 'd7') })));
  if (!s.usage?.d7.cost) return null;
  return (
    <div className="usage-line" title="Share of all sessions' usage, weighted by API list price (subagents included). Not a bill.">
      <span className="k">Usage</span>
      <span>
        <b>{share(s.usage.h5.cost, totals.h5)}</b> of the last 5 hours ({money(s.usage.h5.cost)}) · <b>{share(s.usage.d7.cost, totals.d7)}</b> of the last 7 days ({money(s.usage.d7.cost)})
      </span>
    </div>
  );
}

/** A message that reached the session through clamux (from you on the dashboard, or another session). */
function ClamuxMsg({ from, text }: { from?: string; text: string }) {
  const who = senderName(from);
  return (
    <div className={`msg ${who.mine ? 'user' : 'peer'} via`}>
      <div className="via-who">
        <Send size={10} /> {who.label}
      </div>
      {text}
    </div>
  );
}

function Conversation({ s }: { s: SessionView }) {
  const [items, setItems] = useState<ConversationItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(40);
  const [more, setMore] = useState(false);
  const online = useStore((st) => st.machines[s.machineId]?.online);
  const endRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    first.current = true;
    setItems(null);
    setError(null);
    setLimit(40);
  }, [s.key]);
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    const t = setTimeout(
      () => {
        api
          .conversation(s.key, { limit })
          .then((r) => {
            if (cancelled) return;
            setItems(r.items);
            setMore(r.more);
          })
          .catch((e: Error) => !cancelled && setError(e.message));
      },
      first.current ? 0 : 900,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [s.key, s.lastActivityAt, limit, online]);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = boxRef.current;
    if (!items || !box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (first.current || nearBottom) box.scrollTop = box.scrollHeight;
    first.current = false;
  }, [items]);
  if (!online) return <div className="muted">The machine is offline.</div>;
  if (error) return <div className="muted">Could not read the transcript: {error}</div>;
  if (!items)
    return (
      <div className="row muted">
        <Loader2 size={14} className="spin" /> Reading the transcript…
      </div>
    );
  if (!items.length) return <div className="muted">Nothing said yet.</div>;
  let lastDay = '';
  return (
    <div className="convo" ref={boxRef}>
      {more && (
        <button className="btn small ghost" onClick={() => setLimit((l) => l + 60)}>
          Show earlier
        </button>
      )}
      {items.map((it, i) => {
        const day = it.at ? new Date(it.at).toDateString() : '';
        const showDay = day && day !== lastDay;
        if (day) lastDay = day;
        return (
          <div key={i}>
            {showDay && <div className="msg-time">{clock(it.at)}</div>}
            {it.kind === 'user' && <div className="msg user">{it.text}</div>}
            {it.kind === 'assistant' && (
              <div className="msg assistant">
                <Markdown text={it.text} />
              </div>
            )}
            {it.kind === 'tool' && (
              <div className={`msg tool${it.isError ? ' err' : ''}`} title={it.text}>
                <span className="tool">{it.toolName}</span>
                <span className="txt">{it.text}</span>
                {it.isError && <AlertTriangle size={12} color="var(--c-waiting)" />}
              </div>
            )}
            {it.kind === 'system' && (
              <div className="msg system">
                <Sparkles size={12} /> {it.text}
              </div>
            )}
            {it.kind === 'clamux' && <ClamuxMsg from={it.from} text={it.text} />}
            {it.kind === 'artifact' && (
              <div className="msg system">
                <Paperclip size={12} /> Shared {(it.files ?? []).map((f) => baseName(f)).join(', ') || 'a file'}
                {it.text ? `: ${it.text}` : ''}
              </div>
            )}
            {it.kind === 'plan' && (
              <button className="msg system plan-link" onClick={() => ui.openChat(s.key)} title="Read the plan in the chat">
                <ListChecks size={12} /> Plan: {it.text.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '') ?? 'proposed a plan'}
              </button>
            )}
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}

function IssueSection({ s }: { s: SessionView }) {
  const issues = useStore((st) => st.issues);
  const repo = useStore((st) => (s.repoId ? st.repos[s.repoId] : undefined));
  const si = sessionIssue(s, issues);
  if (!repo?.github) return <div className="muted">Not a GitHub repo.</div>;
  return (
    <div>
      {si ? (
        <div className="callout" style={{ alignItems: 'center' }}>
          {si.issue?.state === 'CLOSED' ? <CircleCheck size={16} color="var(--gh-pr)" /> : <CircleDot size={16} color="var(--gh-open)" />}
          <div className="grow">
            <div className="row" style={{ gap: 6 }}>
              <b style={{ margin: 0 }}>#{si.key.number}</b>
              {!si.confirmed && <span className="chip suggested issue">guess from {si.source}</span>}
              {si.issue?.state === 'CLOSED' && <span className="chip">closed</span>}
            </div>
            <div>{si.issue?.title ?? 'Issue details not loaded'}</div>
          </div>
          {!si.confirmed && (
            <button className="btn small" onClick={() => void api.meta(s.key, { issue: { repoId: si.key.repoId, number: si.key.number } })}>
              <Check size={12} /> Confirm
            </button>
          )}
          {si.issue?.url && (
            <a className="icon-btn small" href={si.issue.url} target="_blank" rel="noreferrer" title="Open on GitHub">
              <ExternalLink size={13} />
            </a>
          )}
          <button className="icon-btn small" title={si.confirmed ? 'Unlink' : 'Not this one'} onClick={() => void api.meta(s.key, { issue: null })}>
            <X size={13} />
          </button>
        </div>
      ) : (
        <div className="muted" style={{ marginBottom: 8 }}>
          No issue linked.
        </div>
      )}
      <button className="btn small" onClick={() => ui.open({ kind: 'link-issue', key: s.key })}>
        <Link2 size={12} /> {si ? 'Change issue' : 'Link an issue'}
      </button>
    </div>
  );
}

function Connections({ s }: { s: SessionView }) {
  const { links, sessions, messages, machines } = useStore(useShallow((st) => ({ links: st.links, sessions: st.sessions, messages: st.messages, machines: st.machines })));
  const mine = Object.values(links).filter((l) => l.a === s.key || l.b === s.key);
  const msgs = Object.values(messages)
    .filter((m) => m.from === s.key || m.to === s.key)
    .sort((a, b) => a.at - b.at)
    .slice(-8);
  const peers = new Map<string, number>();
  for (const m of s.sentMessages ?? []) peers.set(m.to, (peers.get(m.to) ?? 0) + 1);
  return (
    <div>
      {mine.map((l) => {
        const other = sessions[l.a === s.key ? l.b : l.a];
        const m = other ? machines[other.machineId] : undefined;
        return (
          <div key={l.id} className="link-row" onClick={() => other && ui.select(other.key)}>
            <Link2 size={13} color="var(--c-link)" />
            <span className="ellipsis" style={{ flex: 1 }}>
              {other ? titleOf(other) : 'a session that is gone'}
            </span>
            {m && <span className="chip" style={{ color: hueColor(m.hue, 40) }}>{m.label}</span>}
            {l.messageCount ? <span className="chip link">✉ {l.messageCount}</span> : null}
            <button className="icon-btn small" title="Remove link" onClick={(e) => (e.stopPropagation(), void api.unlink(l.id))}>
              <Unlink size={12} />
            </button>
          </div>
        );
      })}
      {peers.size > 0 && (
        <div className="hint" style={{ margin: '4px 0 8px' }}>
          Claude's own SendMessage went to: {[...peers.entries()].map(([to, n]) => `${to} (${n})`).join(', ')}
        </div>
      )}
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="btn small" onClick={() => ui.open({ kind: 'connect', from: s.key })}>
          <Link2 size={12} /> Connect to another session
        </button>
        <button className="btn small" onClick={() => ui.openChat(s.key)}>
          <Send size={12} /> Message
        </button>
      </div>
      {msgs.length > 0 && (
        <div className="msg-log">
          {msgs.map((m) => {
            const from = m.from === 'user' ? 'You' : m.from === s.key ? 'This session' : titleOf(sessions[m.from] ?? ({ meta: {} } as SessionView));
            const to = m.to === s.key ? 'this session' : sessions[m.to] ? titleOf(sessions[m.to]!) : 'a session';
            return (
              <div key={m.id} className="m">
                <div className="h">
                  <b>{from}</b> → {to} · {ago(m.at)} · {m.state === 'delivered' ? 'delivered' : m.state === 'cancelled' ? 'cancelled' : m.state === 'failed' ? 'not delivered' : 'waiting for delivery'}
                  {(m.state === 'queued' || m.state === 'failed') && (
                    <button className="bubble-act" onClick={() => void api.cancelMessage(m.id)} title="Take it out of the queue">
                      <X size={11} /> Cancel
                    </button>
                  )}
                </div>
                {m.text.length > 400 ? m.text.slice(0, 400) + '…' : m.text}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** How long a finished session's details must be in view before it counts as seen. */
const SEEN_AFTER_MS = 2500;

export function Drawer() {
  const key = useStore((st) => st.selected);
  // something over the details (a dialog, the palette, another session's chat): not being looked at
  const covered = useStore((st) => !!st.dialog || st.paletteOpen || (!!st.chatWith && st.chatWith !== st.selected));
  const s = useStore((st) => (st.selected ? st.sessions[st.selected] : undefined));
  const machine = useStore((st) => (s ? st.machines[s.machineId] : undefined));
  const repo = useStore((st) => (s?.repoId ? st.repos[s.repoId] : undefined));
  const wt = useStore((st) => (s?.worktreeId ? st.worktrees[s.worktreeId] : undefined));
  const prs = useStore((st) => st.prs);
  const settings = useStore((st) => st.settings);
  const now = useStore((st) => st.now);
  const open = !!s;

  // Looking at a session counts as having seen it: its details are open and uncovered, for a
  // moment, while you look at the dashboard (lib/looking.ts: visible, and focused or just clicked
  // in). A dashboard left open in a background tab or on another screen sees nothing (it marked
  // finished sessions seen a second after they finished), and neither do details under a dialog
  // (a reply that came in while you filled in New session was marked seen behind it).
  useEffect(() => {
    if (!s || s.presence !== 'live' || covered) return;
    const a = attentionOf(s, settings, now);
    if (a !== 'done' && a !== 'forgotten' && a !== 'cache') return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (t && userLooking()) return; // already counting
      clearTimeout(t);
      t = undefined;
      if (userLooking()) t = setTimeout(() => userLooking() && void api.ack(s.key), SEEN_AFTER_MS);
    };
    arm();
    const off = onLookingChange(arm);
    return () => {
      clearTimeout(t);
      off();
    };
  }, [s?.key, s?.turnEndedAt, covered]); // eslint-disable-line react-hooks/exhaustive-deps

  void key;
  if (!s) return <div className="drawer" aria-hidden />;
  const status = statusOf(s, settings, now);
  const pr = prForBranch(s.repoId, wt?.branch ?? s.gitBranch, prs);
  const todos = s.todos ?? [];
  const live = s.presence === 'live';
  const platform = machine?.platform ?? 'linux';
  const branch = wt?.branch ?? s.gitBranch;
  return (
    <div className={`drawer${open ? ' open' : ''}`} role="complementary" aria-label="Session details">
      <div className="drawer-head">
        <div className="drawer-title">
          <span style={{ display: 'flex', marginTop: 7 }}>
            <StatusDot tone={status.tone} title={status.label} />
          </span>
          <TitleEditor s={s} />
          <button className="icon-btn" onClick={() => ui.select(undefined)} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>
        <div className="drawer-sub">
          <span className="chip" data-tone={status.tone} style={{ color: 'var(--tone)' }}>
            {status.label}
          </span>
          {machine && (
            <span className="chip" style={{ color: hueColor(machine.hue, 40) }}>
              {machine.label}
            </span>
          )}
          {repo && (
            <span className="chip">
              {repo.github ? <GitHubMark size={11} /> : null} {repoFullName(repo)}
            </span>
          )}
          {branch && (
            <span className="chip mono">
              <GitBranch size={11} /> {branch}
            </span>
          )}
          {s.subpath ? <span className="chip mono">{s.subpath}</span> : null}
          {pr && <PrChip pr={pr} head={wt?.head} last={wt?.lastCommit} prefix="PR " />}
          {s.bgId && (
            <span className="chip" title={`A Claude Code background session (claude --bg, id ${s.bgId}): no terminal. Show opens one; Ctrl+Z leaves it running.`}>
              background
            </span>
          )}
        </div>
        <div className="drawer-actions">
          <button className="btn small" onClick={() => ui.openChat(s.key)}>
            <Send size={13} /> Message
          </button>
          {s.bgId && (
            <button className="btn small primary" onClick={() => void api.show(s.key)} disabled={!machine?.online} title="Open it in a terminal (claude attach). Ctrl+Z leaves it running and closes the terminal.">
              <AppWindow size={13} /> Show
            </button>
          )}
          {s.bgId && live && (
            <button
              className="btn small red"
              onClick={() => {
                if (window.confirm(`Close "${titleOf(s)}"? Claude Code stops it; its conversation is kept, and Show or Resume brings it back.`)) void api.close(s.key);
              }}
              disabled={!machine?.online}
              title="Stop this background session (claude stop). Its conversation is kept."
            >
              <Power size={13} /> Close
            </button>
          )}
          <button className="btn small" onClick={() => void api.terminal(s.key)} disabled={!machine?.online}>
            <SquareTerminal size={13} /> Terminal here
          </button>
          {!live && (
            <>
              <button className={`btn small${s.presence === 'interrupted' ? ' violet' : ' primary'}`} onClick={() => void api.resume(s.key)} disabled={!machine?.online}>
                <RotateCcw size={13} /> Resume
              </button>
              <button className="btn small" onClick={() => ui.open({ kind: 'resume', key: s.key })} disabled={!machine?.online} title="Resume with another model or effort">
                Resume with…
              </button>
            </>
          )}
          <button className="btn small" onClick={() => ui.open({ kind: 'connect', from: s.key })}>
            <Link2 size={13} /> Connect
          </button>
          <button className="icon-btn" title="Open folder" onClick={() => void api.folder(s.machineId, s.cwd)} disabled={!machine?.online}>
            <FolderOpen size={14} />
          </button>
          {machine?.capabilities.editor && (
            <button className="icon-btn" title="Open in editor" onClick={() => void api.editor(s.machineId, s.cwd)} disabled={!machine?.online}>
              <Code2 size={14} />
            </button>
          )}
          <button className={`icon-btn${s.meta.pinned ? ' active' : ''}`} title={s.meta.pinned ? 'Unpin' : 'Pin to the map'} onClick={() => void api.meta(s.key, { pinned: !s.meta.pinned || undefined })}>
            <Pin size={14} />
          </button>
          <button
            className="icon-btn"
            title={s.meta.hidden ? 'Unarchive: show it on the map again' : "Archive: take it off the map (the machine's Archived button shows it again)"}
            onClick={() => (s.meta.hidden ? void api.meta(s.key, { hidden: false }) : (void api.meta(s.key, { hidden: true }), ui.select(undefined)))}
          >
            {s.meta.hidden ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          </button>
        </div>
      </div>
      <div className="drawer-body">
        <div className="section">
          {live && s.activity === 'waiting' && (
            <div className="callout waiting">
              <AlertTriangle size={16} color="var(--c-waiting)" />
              <div className="grow">
                <b>{s.pendingNotice?.kind === 'question' ? 'Claude has a question' : 'Waiting for your approval'}</b>
                {s.pendingNotice?.message ?? 'Answer it in the terminal.'}
                {!s.hooked && <div className="hint">Install the clamux plugin to see exactly what it asks.</div>}
              </div>
            </div>
          )}
          {s.presence === 'interrupted' && (
            <div className="callout interrupted">
              <RotateCcw size={16} color="var(--c-interrupted)" />
              <div className="grow">
                <b>Stopped unexpectedly{s.endedAt ? ` ${agoLong(s.endedAt, now)}` : ''}</b>
                The claude process went away without exiting (crash, forced update, reboot). Resume opens a terminal in <span className="path">{s.cwdExists ? s.cwd : (s.originCwd ?? s.cwd)}</span> and continues the conversation.
              </div>
            </div>
          )}
          {s.awaySummary && (
            <div className="callout">
              <Sparkles size={16} color="var(--accent)" />
              <div className="grow">
                <b>While you were away {s.awaySummaryAt ? <span className="muted">· {ago(s.awaySummaryAt, now)} ago</span> : null}</b>
                {s.awaySummary}
              </div>
            </div>
          )}
          {live && s.activity === 'working' && s.lastTool && (
            <div className="callout">
              <Loader2 size={16} className="spin" color="var(--c-working)" />
              <div className="grow">
                <b>
                  {s.lastTool.name} <span className="muted">· {duration(now - s.lastTool.at)}</span>
                </b>
                <span className="path">{s.lastTool.summary}</span>
              </div>
            </div>
          )}
          {todos.length > 0 && (
            <>
              <h3>
                Plan <span className="spacer" />
                <span className="muted">
                  {todos.filter((t) => t.status === 'completed').length}/{todos.length}
                </span>
              </h3>
              <ul className="todos" style={{ marginBottom: 12 }}>
                {todos.map((t, i) => (
                  <li key={i} data-s={t.status}>
                    {t.status === 'completed' ? <CircleCheck size={14} color="var(--c-done)" /> : t.status === 'in_progress' ? <Loader2 size={14} className="spin" color="var(--c-working)" /> : <Circle size={14} color="var(--text-3)" />}
                    <span>{t.status === 'in_progress' ? (t.activeForm ?? t.content) : t.content}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="stats">
            <div className="stat">
              <div className="k">Last active</div>
              <div className="v">
                <TimeAgo ts={s.lastActivityAt} />
                {s.lastActivityAt ? ' ago' : ''}
              </div>
            </div>
            <div className="stat">
              <div className="k">Started</div>
              <div className="v" title={clock(s.startedAt)}>
                {s.startedAt ? `${ago(s.startedAt, now)} ago` : '–'}
              </div>
            </div>
            <div className="stat">
              <div className="k">Prompt cache</div>
              <div className="v">{s.cacheExpiresAt ? <CacheRing s={s} size={14} /> : '–'}</div>
            </div>
            <div className="stat">
              <div className="k">Context</div>
              <div className="v">{tokens(s.contextTokens)}</div>
            </div>
            <div className="stat">
              <div className="k">Prompts · tools</div>
              <div className="v">
                {s.promptCount ?? 0} · {s.toolCount ?? 0}
              </div>
            </div>
            <div className="stat">
              <div className="k">Model</div>
              <div className="v" title={s.model}>
                {(s.model ?? '–').replace(/^claude-/, '')}
              </div>
            </div>
          </div>
          <SessionUsageLine s={s} />
        </div>

        <div className="section">
          <h3>Where</h3>
          <dl className="kv">
            <dt>Folder</dt>
            <dd className="row" style={{ alignItems: 'flex-start' }}>
              <span className="path" style={{ flex: 1 }}>
                {s.cwd}
                {!s.cwdExists && <span className="chip danger" style={{ marginLeft: 6 }}>missing</span>}
              </span>
              <CopyButton text={s.cwd} title="Copy path" />
            </dd>
            {wt && (
              <>
                <dt>Worktree</dt>
                <dd>{worktreeLabel(wt, repo, machine?.homeDir)}</dd>
              </>
            )}
            {s.originCwd && s.originCwd !== s.cwd && (
              <>
                <dt>Started in</dt>
                <dd className="path">{s.originCwd}</dd>
              </>
            )}
            <dt>Resume</dt>
            <dd className="row" style={{ alignItems: 'flex-start' }}>
              <span className="path" style={{ flex: 1 }}>
                {resumeCommand(platform, s)}
              </span>
              <CopyButton text={resumeCommand(platform, s)} title="Copy the resume command" />
            </dd>
            {s.peerName && (
              <>
                <dt>Peer name</dt>
                <dd className="row">
                  <span className="mono">@{s.peerName}</span>
                  <CopyButton text={s.peerName} />
                  <span className="hint">for Claude's SendMessage</span>
                </dd>
              </>
            )}
            <dt>clamux handle</dt>
            <dd className="row">
              <span className="mono">{s.handle}</span>
              <CopyButton text={s.handle} />
              <span className="hint" title={deliveryOf(s, machine).note}>
                {deliveryOf(s, machine).short}
              </span>
            </dd>
            {s.remote?.url && (
              <>
                <dt>Remote Control</dt>
                <dd>
                  <a href={s.remote.url} target="_blank" rel="noreferrer">
                    Open on claude.ai <ExternalLink size={11} />
                  </a>
                </dd>
              </>
            )}
            <dt>Session id</dt>
            <dd className="row">
              <span className="mono" style={{ fontSize: 11.5 }}>
                {s.sessionId}
              </span>
              <CopyButton text={s.sessionId} />
            </dd>
            {s.permissionMode && (
              <>
                <dt>Mode</dt>
                <dd>
                  {s.permissionMode}
                  {s.version ? ` · Claude Code ${s.version}` : ''}
                </dd>
              </>
            )}
          </dl>
        </div>

        <div className="section">
          <h3>
            Artifacts <span className="spacer" />
            {s.artifacts?.length ? (
              <span className="muted" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>
                {s.artifacts.length}
              </span>
            ) : null}
          </h3>
          <ArtifactsSection s={s} />
        </div>

        <div className="section">
          <h3>Issue</h3>
          <IssueSection s={s} />
        </div>

        <div className="section">
          <h3>Connections</h3>
          <Connections s={s} />
        </div>

        <div className="section">
          <h3>
            Conversation <span className="spacer" />
            <span className="muted" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>
              {s.transcriptBytes ? `${(s.transcriptBytes / 1024 / 1024).toFixed(1)} MB transcript` : ''}
            </span>
            <button className="btn small" onClick={() => ui.openChat(s.key)} style={{ textTransform: 'none', letterSpacing: 0 }}>
              <MessagesSquare size={12} /> Open chat
            </button>
          </h3>
          <Conversation s={s} />
        </div>
      </div>
    </div>
  );
}

export { issueId, baseName };
