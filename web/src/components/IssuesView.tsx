import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AlertTriangle, ExternalLink, GitPullRequest, Play, RefreshCw } from 'lucide-react';
import type { Issue, SessionView } from '@shared/types';
import { api } from '../api';
import { ago, hueColor, plural } from '../lib/format';
import { issueConflicts, issueId, repoFullName, sessionIssue, statusOf, titleOf } from '../lib/model';
import { ui, useStore } from '../store';
import { GitHubMark, StatusDot } from './ui';

function labelStyle(hex?: string): React.CSSProperties {
  const c = (hex ?? '8b949e').replace('#', '');
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return { color: lum > 0.72 ? 'var(--text-2)' : `#${c}`, borderColor: `#${c}88`, background: `#${c}22` };
}

function WorkChip({ s, suggested }: { s: SessionView; suggested?: boolean }) {
  const machine = useStore((st) => st.machines[s.machineId]);
  const settings = useStore((st) => st.settings);
  const now = useStore((st) => st.now);
  const status = statusOf(s, settings, now);
  return (
    <button className={`work-chip${suggested ? ' suggested' : ''}`} onClick={() => ui.select(s.key)} title={`${titleOf(s)} · ${status.label} on ${machine?.label ?? '?'}${suggested ? ' (guessed link)' : ''}`}>
      <span className="m" style={{ background: machine ? hueColor(machine.hue) : 'var(--border)' }} />
      <StatusDot tone={status.tone} />
      <span>{titleOf(s)}</span>
      <span className="muted">{machine?.label}</span>
    </button>
  );
}

type Filter = 'all' | 'active' | 'untouched' | 'conflicts';

export function IssuesView() {
  const { repos, issues, prs, sessions, github, settings, now } = useStore(
    useShallow((s) => ({ repos: s.repos, issues: s.issues, prs: s.prs, sessions: s.sessions, github: s.github, settings: s.settings, now: s.now })),
  );
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const work = useMemo(() => {
    const out = new Map<string, { confirmed: SessionView[]; suggested: SessionView[] }>();
    for (const s of Object.values(sessions)) {
      if (s.meta.hidden) continue;
      const si = sessionIssue(s, issues);
      if (!si) continue;
      const id = issueId(si.key);
      const entry = out.get(id) ?? { confirmed: [], suggested: [] };
      (si.confirmed ? entry.confirmed : entry.suggested).push(s);
      out.set(id, entry);
    }
    for (const e of out.values()) {
      const rank = (s: SessionView) => (s.presence === 'live' ? 0 : s.presence === 'interrupted' ? 1 : 2);
      e.confirmed.sort((a, b) => rank(a) - rank(b) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
      e.suggested.sort((a, b) => rank(a) - rank(b) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    }
    return out;
  }, [sessions, issues]);
  const conflicts = useMemo(() => issueConflicts({ sessions, issues, settings, now }), [sessions, issues, settings, now]);
  const ghRepos = Object.values(repos)
    .filter((r) => r.github)
    .sort((a, b) => a.name.localeCompare(b.name));
  const needle = q.trim().toLowerCase();
  const matches = (i: Issue) => {
    if (needle && !`#${i.number} ${i.title} ${i.labels.map((l) => l.name).join(' ')}`.toLowerCase().includes(needle)) return false;
    const w = work.get(i.id);
    const active = !!w && [...w.confirmed, ...w.suggested].some((s) => s.presence !== 'ended' || now - (s.lastActivityAt ?? 0) < 3 * 86_400_000);
    if (filter === 'active') return active;
    if (filter === 'untouched') return !w;
    if (filter === 'conflicts') return conflicts.has(i.id);
    return true;
  };
  return (
    <div className="page">
      <div className="page-head">
        <h1>Issues</h1>
        <input className="input filter-input" placeholder="Filter issues…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="seg">
          {(['all', 'active', 'untouched', 'conflicts'] as Filter[]).map((f) => (
            <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All open' : f === 'active' ? 'Being worked on' : f === 'untouched' ? 'No session yet' : 'Conflicts'}
              {f === 'conflicts' && conflicts.size > 0 && <span className="count">{conflicts.size}</span>}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="hint">{github.lastFetchAt ? (ago(github.lastFetchAt, now) === 'now' ? 'updated just now' : `updated ${ago(github.lastFetchAt, now)} ago`) : ''}</span>
        <button className="btn small" onClick={() => void api.refreshGitHub()} disabled={!github.available}>
          <RefreshCw size={13} className={github.fetching ? 'spin' : ''} /> Refresh
        </button>
      </div>
      {!github.available && (
        <div className="banner" style={{ margin: '0 0 16px' }}>
          <AlertTriangle size={15} color="var(--c-cache)" />
          GitHub is not connected{github.error ? `: ${github.error}` : ''}. Issues and pull requests come from the GitHub CLI on the hub machine.
        </div>
      )}
      {!ghRepos.length && <div className="empty">No GitHub repos among your sessions yet.</div>}
      {ghRepos.map((repo) => {
        const list = Object.values(issues)
          .filter((i) => i.repoId === repo.id && i.state === 'OPEN' && matches(i))
          .sort((a, b) => Number(conflicts.has(b.id)) - Number(conflicts.has(a.id)) || Number(work.has(b.id)) - Number(work.has(a.id)) || b.number - a.number);
        const repoPrs = Object.values(prs).filter((p) => p.repoId === repo.id);
        const total = Object.values(issues).filter((i) => i.repoId === repo.id && i.state === 'OPEN').length;
        const url = `https://${repo.github!.host}/${repo.github!.owner}/${repo.github!.name}`;
        return (
          <section key={repo.id} className="repo-section">
            <div className="repo-section-head">
              <GitHubMark size={16} />
              <h2>{repoFullName(repo)}</h2>
              <span className="chip issue">{plural(total, 'open issue')}</span>
              <span className="chip pr">
                <GitPullRequest size={11} /> {repoPrs.length}
              </span>
              <span className="spacer" />
              <a className="btn small ghost" href={`${url}/issues`} target="_blank" rel="noreferrer">
                GitHub <ExternalLink size={12} />
              </a>
              <button className="btn small" onClick={() => ui.open({ kind: 'new-session', preset: { repoId: repo.id } })}>
                <Play size={12} /> New session
              </button>
            </div>
            {!list.length && (
              <div className="hint" style={{ padding: '12px 16px' }}>
                {!github.fetched?.includes(repo.id) ? (github.available ? 'Loading issues…' : 'GitHub not connected.') : total ? 'No issues match.' : 'No open issues.'}
              </div>
            )}
            {list.slice(0, 150).map((issue) => {
              const w = work.get(issue.id);
              const conflict = conflicts.get(issue.id);
              const closing = repoPrs.filter((p) => p.closingIssues.includes(issue.number));
              return (
                <div key={issue.id} className={`issue-row${conflict ? ' conflict' : ''}`}>
                  <div style={{ minWidth: 0 }}>
                    <div className="issue-title">
                      <span className="num">#{issue.number}</span>
                      <a href={issue.url} target="_blank" rel="noreferrer">
                        {issue.title}
                      </a>
                    </div>
                    <div className="issue-labels">
                      {issue.labels.map((l) => (
                        <span key={l.name} className="gh-label" style={labelStyle(l.color)}>
                          {l.name}
                        </span>
                      ))}
                      {issue.assignees.length > 0 && <span className="hint">→ {issue.assignees.join(', ')}</span>}
                      {issue.updatedAt && <span className="hint">· updated {ago(issue.updatedAt, now)} ago</span>}
                    </div>
                  </div>
                  <div className="issue-work">
                    {conflict && (
                      <span className="chip danger" title="Sessions on more than one machine (or several live ones) work on this issue">
                        <AlertTriangle size={11} /> {new Set(conflict.map((s) => s.machineId)).size > 1 ? 'on two machines' : 'two live sessions'}
                      </span>
                    )}
                    {closing.map((p) => (
                      <a key={p.id} className={`chip pr${p.isDraft ? ' draft' : ''}`} href={p.url} target="_blank" rel="noreferrer" title={p.title}>
                        <GitPullRequest size={11} />#{p.number}
                      </a>
                    ))}
                    {w?.confirmed.slice(0, 4).map((s) => <WorkChip key={s.key} s={s} />)}
                    {w?.suggested.slice(0, 2).map((s) => <WorkChip key={s.key} s={s} suggested />)}
                    <button className="btn small" title="Start a Claude session for this issue" onClick={() => ui.open({ kind: 'new-session', preset: { repoId: repo.id, issue: { repoId: repo.id, number: issue.number } } })}>
                      <Play size={12} /> Start
                    </button>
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
