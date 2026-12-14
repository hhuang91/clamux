import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AppWindow, Check, ChevronDown, ChevronRight, CircleCheck, Globe, MonitorUp, Plus, RotateCcw, SquareTerminal } from 'lucide-react';
import type { SessionView } from '@shared/types';
import { baseName } from '@shared/paths';
import { api } from '../api';
import { ago, duration, hueColor } from '../lib/format';
import { ATTENTION_LABEL, ATTENTION_ORDER, attentionOf, cacheLeftMs, repoFullName, statusOf, titleOf, type Attention } from '../lib/model';
import { ui, useStore } from '../store';
import { StatusDot } from './ui';

const TONE: Record<Attention, string> = {
  'needs-you': 'waiting',
  done: 'done',
  cache: 'cache',
  interrupted: 'interrupted',
  forgotten: 'cold',
};

export function useAttention(): Record<Attention, SessionView[]> {
  const { sessions, settings, now } = useStore(useShallow((s) => ({ sessions: s.sessions, settings: s.settings, now: s.now })));
  return useMemo(() => {
    const out: Record<Attention, SessionView[]> = { 'needs-you': [], done: [], cache: [], interrupted: [], forgotten: [] };
    for (const s of Object.values(sessions)) {
      const a = attentionOf(s, settings, now);
      if (a) out[a].push(s);
    }
    out['needs-you'].sort((a, b) => (a.pendingNotice?.at ?? a.statusSince ?? 0) - (b.pendingNotice?.at ?? b.statusSince ?? 0));
    out.done.sort((a, b) => (b.turnEndedAt ?? b.lastActivityAt ?? 0) - (a.turnEndedAt ?? a.lastActivityAt ?? 0));
    out.cache.sort((a, b) => cacheLeftMs(a, now) - cacheLeftMs(b, now));
    out.interrupted.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    out.forgotten.sort((a, b) => (a.lastActivityAt ?? 0) - (b.lastActivityAt ?? 0));
    return out;
  }, [sessions, settings, now]);
}

function why(s: SessionView, a: Attention, now: number): string {
  switch (a) {
    case 'needs-you':
      return s.pendingNotice?.message ?? 'Waiting for your answer or approval';
    case 'done':
      return (s.lastAssistantText ?? 'Finished its turn').replace(/\s+/g, ' ').replace(/[#*`]/g, '');
    case 'cache':
      return `Prompt cache expires in ${duration(cacheLeftMs(s, now))}: reply before then to keep it cheap.`;
    case 'interrupted':
      return `Its claude process died${s.endedAt ? ` ${ago(s.endedAt, now)} ago` : ''} (crash or restart).`;
    case 'forgotten':
      return `Idle for ${duration(now - (s.lastActivityAt ?? now))}; the cache is cold.`;
  }
}

function RailItem({ s, a }: { s: SessionView; a: Attention }) {
  const selected = useStore((st) => st.selected === s.key);
  const now = useStore((st) => st.now);
  const settings = useStore((st) => st.settings);
  const machine = useStore((st) => st.machines[s.machineId]);
  const repo = useStore((st) => (s.repoId ? st.repos[s.repoId] : undefined));
  const wt = useStore((st) => (s.worktreeId ? st.worktrees[s.worktreeId] : undefined));
  const status = statusOf(s, settings, now);
  const where = [machine?.label, repo ? (repo.github?.name ?? repoFullName(repo)) : baseName(s.cwd), wt && !wt.isMain ? (wt.branch ?? baseName(wt.path)) : undefined].filter(Boolean).join(' · ');
  return (
    <div className={`rail-item${selected ? ' selected' : ''}`} data-att={a} onClick={() => ui.select(s.key)} onMouseEnter={() => ui.hover(`s:${s.key}`)} onMouseLeave={() => ui.hover(undefined)}>
      <div className="t">
        <StatusDot tone={status.tone} />
        <span title={titleOf(s)}>{titleOf(s)}</span>
        <span className="spacer" />
        <span className="muted" style={{ fontWeight: 500, fontSize: 11.5 }}>
          {ago(a === 'needs-you' ? (s.pendingNotice?.at ?? s.statusSince) : a === 'interrupted' ? s.endedAt : s.lastActivityAt, now)}
        </span>
      </div>
      <div className="w">
        <span style={{ color: machine ? hueColor(machine.hue, 45) : undefined }}>●</span> {where}
      </div>
      <div className="why">{why(s, a, now)}</div>
      <div className="acts" onClick={(e) => e.stopPropagation()}>
        {a === 'interrupted' ? (
          <>
            <button className="btn small violet" onClick={() => void api.resume(s.key)}>
              <RotateCcw size={12} /> Resume
            </button>
            <button className="btn small ghost" onClick={() => void api.forget(s.key)}>
              Dismiss
            </button>
          </>
        ) : (
          <>
            {s.bgId ? (
              <button className="btn small" onClick={() => void api.show(s.key)} title="Open it in a terminal (to answer it, say); Ctrl+Z leaves it running">
                <AppWindow size={12} /> Show
              </button>
            ) : (
              <button className="btn small" onClick={() => void api.terminal(s.key)} title="Open a terminal in the session's folder">
                <SquareTerminal size={12} /> Terminal
              </button>
            )}
            {a !== 'needs-you' && (
              <button className="btn small ghost" onClick={() => void api.ack(s.key)} title="Mark as seen">
                <Check size={12} /> Seen
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function Rail() {
  const groups = useAttention();
  const collapsed = useStore((s) => s.collapsedGroups);
  const machines = useStore(useShallow((s) => Object.values(s.machines).sort((a, b) => Number(b.isHub) - Number(a.isHub) || a.label.localeCompare(b.label))));
  const liveCounts = useStore(
    useShallow((s) => {
      const out: Record<string, number> = {};
      for (const x of Object.values(s.sessions)) if (x.presence === 'live') out[x.machineId] = (out[x.machineId] ?? 0) + 1;
      return out;
    }),
  );
  const now = useStore((s) => s.now);
  const remote = useStore((s) => s.remote);
  const total = ATTENTION_ORDER.reduce((n, a) => n + groups[a].length, 0);
  const urgent = groups['needs-you'].length + groups.done.length + groups.cache.length + groups.interrupted.length;
  return (
    <aside className="rail">
      <div className="rail-head">
        <h2>Attention</h2>
        <span className="spacer" />
        {groups.done.length > 1 && (
          <button className="btn small ghost" onClick={() => groups.done.forEach((s) => void api.ack(s.key))} title="Mark every finished session as seen">
            <Check size={12} /> All seen
          </button>
        )}
      </div>
      <div className="rail-scroll">
        {!urgent && (
          <div className="rail-empty">
            <CircleCheck size={22} color="var(--c-done)" style={{ marginBottom: 6 }} />
            <b>Nothing needs you</b>
            Sessions that finish, ask for permission or crash show up here.
          </div>
        )}
        {ATTENTION_ORDER.map((a) => {
          const list = groups[a];
          if (!list.length) return null;
          const key = `att:${a}`;
          const isCollapsed = collapsed[key] ?? a === 'forgotten';
          return (
            <div key={a}>
              <button className="group-head" data-tone={TONE[a]} onClick={() => ui.toggleGroup(key)}>
                {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                {ATTENTION_LABEL[a]}
                <span className="count">{list.length}</span>
              </button>
              {!isCollapsed && list.map((s) => <RailItem key={s.key} s={s} a={a} />)}
            </div>
          );
        })}
        {total === 0 && null}
      </div>
      <div className="rail-foot">
        {machines.map((m) => (
          <div
            key={m.id}
            className="machine-row"
            role="button"
            tabIndex={0}
            onClick={() => ui.focusLane(m.id)}
            onKeyDown={(e) => e.key === 'Enter' && ui.focusLane(m.id)}
            title={`Show ${m.label} on the map · ${m.hostname} · ${m.platform}${m.address ? ` · ${m.address}` : ''}`}
          >
            <span className="swatch" style={{ background: hueColor(m.hue) }} />
            <span className="ellipsis" style={{ fontWeight: 600 }}>
              {m.label}
            </span>
            {m.isHub && <span className="muted">hub</span>}
            <span className="spacer" />
            {m.online ? <span className="muted">{liveCounts[m.id] ?? 0} live</span> : <span className="muted">offline {ago(m.lastSeen, now)}</span>}
            <StatusDot tone={m.online ? 'done' : 'offline'} />
          </div>
        ))}
        <button className="btn small ghost" style={{ justifyContent: 'flex-start' }} onClick={() => ui.open({ kind: 'add-machine' })}>
          <MonitorUp size={13} /> Add another machine
        </button>
        <button className="btn small ghost" style={{ justifyContent: 'flex-start' }} onClick={() => ui.open({ kind: 'remote-access' })} title="Use this dashboard from your other computers">
          <Globe size={13} /> Remote access
          {remote?.enabled && (
            <>
              <span className="spacer" />
              <StatusDot tone={remote.state === 'on' ? 'done' : remote.state === 'error' ? 'waiting' : 'offline'} />
            </>
          )}
        </button>
        <button className="btn small ghost" style={{ justifyContent: 'flex-start' }} onClick={() => ui.open({ kind: 'new-session' })}>
          <Plus size={13} /> New session
        </button>
      </div>
    </aside>
  );
}
