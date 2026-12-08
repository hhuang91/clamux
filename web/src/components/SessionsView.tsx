import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FolderOpen, GitBranch, Plus, RotateCcw, SquareTerminal } from 'lucide-react';
import type { SessionView } from '@shared/types';
import { baseName, shortPath } from '@shared/paths';
import { api } from '../api';
import { ago, hueColor, plural } from '../lib/format';
import { isHeadless, repoFullName, statusOf, titleOf, worktreeLabel } from '../lib/model';
import { ui, useStore } from '../store';
import { StatusDot } from './ui';

type Presence = 'all' | 'live' | 'interrupted' | 'ended';

interface Group {
  key: string;
  sessions: SessionView[];
  latest: number;
}

export function SessionsView() {
  const { sessions, machines, repos, worktrees, settings, now, selected } = useStore(
    useShallow((s) => ({ sessions: s.sessions, machines: s.machines, repos: s.repos, worktrees: s.worktrees, settings: s.settings, now: s.now, selected: s.selected })),
  );
  const [q, setQ] = useState('');
  const [presence, setPresence] = useState<Presence>('all');
  const [machine, setMachine] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const by = new Map<string, Group>();
    for (const s of Object.values(sessions)) {
      if (!showHidden && s.meta.hidden) continue;
      if (settings.hideHeadless && isHeadless(s) && s.presence !== 'live') continue;
      if (presence !== 'all' && s.presence !== presence) continue;
      if (machine && s.machineId !== machine) continue;
      if (needle) {
        const hay = `${titleOf(s)} ${s.firstPrompt ?? ''} ${s.lastPrompt ?? ''} ${s.cwd} ${s.gitBranch ?? ''} ${s.peerName ?? ''} ${s.sessionId}`.toLowerCase();
        if (!needle.split(/\s+/).every((w) => hay.includes(w))) continue;
      }
      const key = `${s.machineId}|${s.worktreeId ?? s.cwd}|${s.subpath ?? ''}`;
      const g = by.get(key) ?? { key, sessions: [], latest: 0 };
      g.sessions.push(s);
      g.latest = Math.max(g.latest, s.lastActivityAt ?? 0);
      by.set(key, g);
    }
    const list = [...by.values()];
    for (const g of list) g.sessions.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    return list.sort((a, b) => b.latest - a.latest);
  }, [sessions, q, presence, machine, showHidden, settings.hideHeadless]);
  const count = groups.reduce((n, g) => n + g.sessions.length, 0);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Sessions</h1>
        <input className="input filter-input" placeholder="Search titles, prompts, folders, ids…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <div className="seg">
          {(['all', 'live', 'interrupted', 'ended'] as Presence[]).map((p) => (
            <button key={p} className={presence === p ? 'on' : ''} onClick={() => setPresence(p)}>
              {p === 'all' ? 'All' : p[0]!.toUpperCase() + p.slice(1)}
            </button>
          ))}
        </div>
        <select className="select" style={{ width: 170 }} value={machine} onChange={(e) => setMachine(e.target.value)}>
          <option value="">All machines</option>
          {Object.values(machines).map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <label className="row hint" style={{ gap: 6 }}>
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> hidden
        </label>
        <span className="spacer" />
        <span className="hint">
          {plural(count, 'session')} in {plural(groups.length, 'folder')}
        </span>
      </div>
      {!groups.length && <div className="empty">No sessions match.</div>}
      {groups.map((g) => {
        const first = g.sessions[0]!;
        const m = machines[first.machineId];
        const wt = first.worktreeId ? worktrees[first.worktreeId] : undefined;
        const repo = first.repoId ? repos[first.repoId] : undefined;
        const folder = wt ? (first.subpath ? `${worktreeLabel(wt, repo, m?.homeDir)} / ${first.subpath}` : worktreeLabel(wt, repo, m?.homeDir)) : shortPath(first.cwd, m?.homeDir, 3);
        return (
          <section key={g.key} className="folder-group">
            <div className="folder-group-head">
              {m && <span className="chip" style={{ color: hueColor(m.hue, 40) }}>{m.label}</span>}
              <b>{repo ? repoFullName(repo) : baseName(first.cwd)}</b>
              {wt?.branch && (
                <span className="chip mono">
                  <GitBranch size={11} /> {wt.branch}
                </span>
              )}
              <span className="path" title={first.cwd}>
                {folder}
              </span>
              {wt && !wt.exists && <span className="chip danger">worktree removed</span>}
              <span className="spacer" />
              {m?.online && first.cwdExists && (
                <>
                  <button className="btn small ghost" onClick={() => void api.terminal(first.key)}>
                    <SquareTerminal size={12} /> Terminal
                  </button>
                  <button className="btn small ghost" onClick={() => void api.folder(first.machineId, first.cwd)}>
                    <FolderOpen size={12} />
                  </button>
                  {wt && (
                    <button className="btn small ghost" onClick={() => ui.open({ kind: 'new-session', preset: { machineId: first.machineId, repoId: wt.repoId, worktreeId: wt.id, subpath: first.subpath } })}>
                      <Plus size={12} /> New
                    </button>
                  )}
                </>
              )}
            </div>
            {g.sessions.map((s) => {
              const st = statusOf(s, settings, now);
              return (
                <div key={s.key} className={`hist-row${selected === s.key ? ' selected' : ''}`} onClick={() => ui.select(s.key)}>
                  <StatusDot tone={st.tone} title={st.label} />
                  <div style={{ minWidth: 0 }}>
                    <div className="t">{titleOf(s)}</div>
                    <div className="p">{s.lastPrompt ?? s.firstPrompt ?? ''}</div>
                  </div>
                  <div className="when where-col">
                    {s.startedAt ? new Date(s.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''} → {ago(s.lastActivityAt, now)}
                  </div>
                  <div className="when" title={s.countsPartial ? 'Counted from the end of a very long transcript' : undefined}>
                    {s.promptCount ? `${s.promptCount}${s.countsPartial ? '+' : ''} prompt${s.promptCount === 1 && !s.countsPartial ? '' : 's'}` : ''}
                  </div>
                  <div className="acts" onClick={(e) => e.stopPropagation()}>
                    {s.presence === 'live' ? (
                      <span className="chip ok">live</span>
                    ) : (
                      <button className={`btn small${s.presence === 'interrupted' ? ' violet' : ''}`} onClick={() => void api.resume(s.key)} disabled={!m?.online}>
                        <RotateCcw size={12} /> Resume
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
