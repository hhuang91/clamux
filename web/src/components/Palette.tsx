import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { CircleDot, FolderGit2, GitBranch, Globe, History, MonitorUp, Moon, Network, Plus, RefreshCw, Search, Settings } from 'lucide-react';
import { baseName } from '@shared/paths';
import { api } from '../api';
import { ago, hueColor } from '../lib/format';
import { repoFullName, statusOf, titleOf, worktreeLabel } from '../lib/model';
import { ui, useStore } from '../store';
import { GitHubMark, StatusDot } from './ui';

interface Item {
  id: string;
  group: string;
  icon: ReactNode;
  title: string;
  sub?: string;
  hay: string;
  rank: number;
  run: () => void;
  alt?: () => void;
}

function score(hay: string, q: string): number {
  if (!q) return 1;
  let total = 0;
  for (const word of q.split(/\s+/).filter(Boolean)) {
    const i = hay.indexOf(word);
    if (i < 0) {
      // subsequence fallback
      let j = 0;
      for (const ch of hay) if (ch === word[j]) j++;
      if (j < word.length) return 0;
      total += 1;
    } else total += i === 0 || /[\s/#@\\-]/.test(hay[i - 1]!) ? 6 : 3;
  }
  return total;
}

export function Palette() {
  const open = useStore((s) => s.paletteOpen);
  const st = useStore(useShallow((s) => ({ sessions: s.sessions, worktrees: s.worktrees, repos: s.repos, issues: s.issues, machines: s.machines, settings: s.settings, now: s.now })));
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) {
      setQ('');
      setSel(0);
    }
  }, [open]);

  const items = useMemo<Item[]>(() => {
    if (!open) return [];
    const out: Item[] = [];
    const close = () => ui.openPalette(false);
    for (const s of Object.values(st.sessions)) {
      if (s.meta.hidden) continue;
      const m = st.machines[s.machineId];
      const repo = s.repoId ? st.repos[s.repoId] : undefined;
      const wt = s.worktreeId ? st.worktrees[s.worktreeId] : undefined;
      const status = statusOf(s, st.settings, st.now);
      const where = [m?.label, repo?.name ?? baseName(s.cwd), wt?.branch, s.subpath].filter(Boolean).join(' · ');
      out.push({
        id: `s:${s.key}`,
        group: 'Sessions',
        icon: <StatusDot tone={status.tone} />,
        title: titleOf(s),
        sub: `${status.label} · ${where} · ${ago(s.lastActivityAt, st.now)}`,
        hay: `${titleOf(s)} ${s.firstPrompt ?? ''} ${where} ${s.peerName ?? ''} ${s.handle} ${s.cwd} ${s.sessionId}`.toLowerCase(),
        rank: s.presence === 'live' ? 3 : s.presence === 'interrupted' ? 2 : 1,
        run: () => {
          close();
          ui.select(s.key);
        },
        alt: () => {
          close();
          if (s.presence === 'live') void (s.bgId ? api.show(s.key) : api.terminal(s.key));
          else void api.resume(s.key);
        },
      });
    }
    for (const wt of Object.values(st.worktrees)) {
      if (!wt.exists) continue;
      const repo = st.repos[wt.repoId];
      const m = st.machines[wt.machineId];
      out.push({
        id: `w:${wt.id}`,
        group: 'Worktrees',
        icon: <GitBranch size={14} style={{ color: m ? hueColor(m.hue, 45) : undefined }} />,
        title: wt.branch ?? baseName(wt.path),
        sub: `${m?.label ?? ''} · ${repo?.name ?? ''} · ${worktreeLabel(wt, repo, m?.homeDir)}`,
        hay: `${wt.branch ?? ''} ${wt.path} ${repo?.name ?? ''} ${m?.label ?? ''}`.toLowerCase(),
        rank: 1,
        run: () => {
          close();
          void api.wtTerminal(wt.id);
        },
        alt: () => {
          close();
          ui.open({ kind: 'new-session', preset: { machineId: wt.machineId, repoId: wt.repoId, worktreeId: wt.id } });
        },
      });
    }
    for (const repo of Object.values(st.repos)) {
      out.push({
        id: `r:${repo.id}`,
        group: 'Repos',
        icon: repo.github ? <GitHubMark size={14} /> : <FolderGit2 size={14} />,
        title: repoFullName(repo),
        sub: repo.checkouts.map((c) => st.machines[c.machineId]?.label).filter(Boolean).join(', '),
        hay: `${repoFullName(repo)} ${repo.checkouts.map((c) => c.mainPath).join(' ')}`.toLowerCase(),
        rank: 1,
        run: () => {
          close();
          ui.open({ kind: 'new-session', preset: { repoId: repo.id } });
        },
      });
    }
    for (const i of Object.values(st.issues)) {
      if (i.state !== 'OPEN') continue;
      out.push({
        id: `i:${i.id}`,
        group: 'Issues',
        icon: <CircleDot size={14} color="var(--gh-open)" />,
        title: `#${i.number} ${i.title}`,
        sub: st.repos[i.repoId]?.name,
        hay: `#${i.number} ${i.number} ${i.title} ${st.repos[i.repoId]?.name ?? ''}`.toLowerCase(),
        rank: 0,
        run: () => {
          close();
          ui.open({ kind: 'new-session', preset: { repoId: i.repoId, issue: { repoId: i.repoId, number: i.number } } });
        },
      });
    }
    const action = (id: string, icon: ReactNode, title: string, run: () => void) =>
      out.push({ id: `a:${id}`, group: 'Actions', icon, title, hay: title.toLowerCase(), rank: 2, run: () => (close(), run()) });
    action('new', <Plus size={14} />, 'New session…', () => ui.open({ kind: 'new-session' }));
    action('map', <Network size={14} />, 'Go to the map', () => ui.setView('map'));
    action('issues', <CircleDot size={14} />, 'Go to issues', () => ui.setView('issues'));
    action('sessions', <History size={14} />, 'Go to all sessions', () => ui.setView('sessions'));
    action('machine', <MonitorUp size={14} />, 'Add another machine…', () => ui.open({ kind: 'add-machine' }));
    action('remote', <Globe size={14} />, 'Remote access (use this dashboard from another computer)…', () => ui.open({ kind: 'remote-access' }));
    action('gh', <RefreshCw size={14} />, 'Refresh GitHub issues and PRs', () => void api.refreshGitHub());
    action('git', <RefreshCw size={14} />, 'Refresh git status everywhere', () => void api.refreshGit());
    action('theme', <Moon size={14} />, 'Toggle dark mode', () => void api.settings({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' }));
    action('settings', <Settings size={14} />, 'Settings…', () => ui.open({ kind: 'settings' }));
    return out;
  }, [open, st]);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const scored = items.map((it) => ({ it, s: score(it.hay, needle) })).filter((x) => x.s > 0);
    const order = ['Sessions', 'Worktrees', 'Issues', 'Repos', 'Actions'];
    if (!needle) {
      const recent = scored
        .filter((x) => x.it.group === 'Sessions' && x.it.rank >= 2)
        .slice(0, 10)
        .concat(scored.filter((x) => x.it.group === 'Actions'));
      return recent.map((x) => x.it);
    }
    return scored
      .sort((a, b) => order.indexOf(a.it.group) - order.indexOf(b.it.group) || b.s - a.s || b.it.rank - a.it.rank)
      .reduce<Item[]>((acc, x) => {
        if (acc.filter((a) => a.group === x.it.group).length < (x.it.group === 'Sessions' ? 12 : 6)) acc.push(x.it);
        return acc;
      }, []);
  }, [items, q]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('.palette-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;
  let lastGroup = '';
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && ui.openPalette(false)}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <div className="palette-input">
          <Search size={17} color="var(--text-3)" />
          <input
            autoFocus
            placeholder="Search sessions, worktrees, issues, actions…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((i) => Math.min(results.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const it = results[sel];
                if (!it) return;
                if ((e.ctrlKey || e.metaKey) && it.alt) it.alt();
                else it.run();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                ui.openPalette(false);
              }
            }}
          />
        </div>
        <div className="palette-list" ref={listRef}>
          {!results.length && <div className="empty">Nothing found.</div>}
          {results.map((it, i) => {
            const head = it.group !== lastGroup ? <div className="palette-group">{(lastGroup = it.group)}</div> : null;
            return (
              <div key={it.id}>
                {head}
                <button className={`palette-item${i === sel ? ' on' : ''}`} onMouseEnter={() => setSel(i)} onClick={it.run}>
                  <span style={{ width: 18, display: 'grid', placeItems: 'center' }}>{it.icon}</span>
                  <span className="main-t">
                    <div>{it.title}</div>
                    {it.sub && <div className="sub">{it.sub}</div>}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        <div className="palette-foot">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> open
          </span>
          <span>
            <kbd>Ctrl</kbd>+<kbd>Enter</kbd> terminal / resume
          </span>
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
