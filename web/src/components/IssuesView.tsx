import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, GitBranch, GitPullRequest, Play, RefreshCw, X } from 'lucide-react';
import type { Issue, PullRequest, Repo, SessionView } from '@shared/types';
import { api } from '../api';
import { ago, hueColor, plural } from '../lib/format';
import { issueConflicts, issueId, repoFullName, sessionIssue, statusOf, titleOf } from '../lib/model';
import { ui, useStore, type IssueFilter } from '../store';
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
type Work = Map<string, { confirmed: SessionView[]; suggested: SessionView[] }>;

const PAGE = 30;

/** Options for a quick-filter select: value -> label with counts. */
function counted(values: (string | undefined)[], noneLabel: string): { value: string; label: string }[] {
  const counts = new Map<string, number>();
  let none = 0;
  for (const v of values) {
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    else none++;
  }
  const opts = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([value, n]) => ({ value, label: `${value} (${n})` }));
  if (none) opts.push({ value: '-', label: `${noneLabel} (${none})` });
  return opts;
}

function matchesFilter(i: Issue, f: IssueFilter | undefined): boolean {
  if (!f) return true;
  if (f.assignee === '-' ? i.assignees.length > 0 : f.assignee && !i.assignees.includes(f.assignee)) return false;
  if (f.milestone === '-' ? !!i.milestone : f.milestone && i.milestone !== f.milestone) return false;
  if (f.label && !i.labels.some((l) => l.name === f.label)) return false;
  return true;
}

function PrList({ repo, prs }: { repo: Repo; prs: PullRequest[] }) {
  const [open, setOpen] = useState(false);
  const { worktrees, machines, sessions } = useStore(useShallow((s) => ({ worktrees: s.worktrees, machines: s.machines, sessions: s.sessions })));
  if (!prs.length) return null;
  return (
    <div className="pr-block">
      <button className="pr-toggle" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <GitPullRequest size={13} /> {plural(prs.length, 'open pull request')}
      </button>
      {open &&
        prs.map((pr) => {
          const wts = Object.values(worktrees).filter((w) => w.repoId === repo.id && w.branch === pr.headRefName);
          const ss = Object.values(sessions).filter((s) => s.worktreeId && wts.some((w) => w.id === s.worktreeId) && s.presence !== 'ended');
          return (
            <div key={pr.id} className="issue-row">
              <div style={{ minWidth: 0 }}>
                <div className="issue-title">
                  <span className="num">#{pr.number}</span>
                  <a href={pr.url} target="_blank" rel="noreferrer">
                    {pr.title}
                  </a>
                </div>
                <div className="issue-labels">
                  <span className="chip mono">
                    <GitBranch size={11} /> {pr.headRefName}
                  </span>
                  {pr.isDraft && <span className="chip pr draft">draft</span>}
                  {pr.reviewDecision === 'APPROVED' && <span className="chip ok">approved</span>}
                  {pr.reviewDecision === 'CHANGES_REQUESTED' && <span className="chip danger">changes requested</span>}
                  {pr.closingIssues.length > 0 && <span className="hint">closes {pr.closingIssues.map((n) => `#${n}`).join(', ')}</span>}
                  {pr.author && <span className="hint">· {pr.author}</span>}
                </div>
              </div>
              <div className="issue-work">
                {wts.map((w) => {
                  const m = machines[w.machineId];
                  return (
                    <span key={w.id} className="chip outline" title={w.path}>
                      checked out on {m?.label ?? '?'}
                    </span>
                  );
                })}
                {ss.slice(0, 3).map((s) => (
                  <WorkChip key={s.key} s={s} />
                ))}
              </div>
            </div>
          );
        })}
    </div>
  );
}

function RepoSection({ repo, query, filter, work, conflicts }: { repo: Repo; query: string; filter: Filter; work: Work; conflicts: Map<string, SessionView[]> }) {
  const { issues, prs, github, now, collapsed, qf } = useStore(
    useShallow((s) => ({ issues: s.issues, prs: s.prs, github: s.github, now: s.now, collapsed: !!s.collapsedIssueRepos[repo.id], qf: s.issueFilters[repo.id] })),
  );
  const [showAll, setShowAll] = useState(false);
  const open = Object.values(issues).filter((i) => i.repoId === repo.id && i.state === 'OPEN');
  const repoPrs = Object.values(prs).filter((p) => p.repoId === repo.id && p.state === 'OPEN');
  const needle = query.trim().toLowerCase();
  const list = open
    .filter((i) => {
      if (!matchesFilter(i, qf)) return false;
      if (needle && !`#${i.number} ${i.title} ${i.labels.map((l) => l.name).join(' ')} ${i.assignees.join(' ')} ${i.milestone ?? ''}`.toLowerCase().includes(needle)) return false;
      const w = work.get(i.id);
      const active = !!w && [...w.confirmed, ...w.suggested].some((s) => s.presence !== 'ended' || now - (s.lastActivityAt ?? 0) < 3 * 86_400_000);
      if (filter === 'active') return active;
      if (filter === 'untouched') return !w;
      if (filter === 'conflicts') return conflicts.has(i.id);
      return true;
    })
    .sort((a, b) => Number(conflicts.has(b.id)) - Number(conflicts.has(a.id)) || Number(work.has(b.id)) - Number(work.has(a.id)) || b.number - a.number);
  const assignees = useMemo(() => counted(open.flatMap((i) => (i.assignees.length ? i.assignees : [undefined])), 'Unassigned'), [open]);
  const milestones = useMemo(() => counted(open.map((i) => i.milestone), 'No milestone'), [open]);
  const labels = useMemo(() => counted(open.flatMap((i) => i.labels.map((l) => l.name)), 'No label').filter((o) => o.value !== '-'), [open]);
  const url = repo.github ? `https://${repo.github.host}/${repo.github.owner}/${repo.github.name}` : undefined;
  const filtered = !!(qf?.assignee || qf?.milestone || qf?.label);
  const fetched = github.fetched?.includes(repo.id);
  const shown = showAll ? list : list.slice(0, PAGE);
  return (
    <section className={`repo-section${collapsed ? ' collapsed' : ''}`} id={`issues-${repo.id}`}>
      <div className="repo-section-head">
        <button className="icon-btn small" onClick={() => ui.toggleIssueRepo(repo.id)} title={collapsed ? 'Show issues' : 'Fold this repo'}>
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </button>
        <GitHubMark size={16} />
        <h2 onClick={() => ui.toggleIssueRepo(repo.id)} style={{ cursor: 'pointer' }}>
          {repoFullName(repo)}
        </h2>
        <span className="chip issue">{filtered || needle || filter !== 'all' ? `${list.length} of ${open.length}` : plural(open.length, 'open issue')}</span>
        <span className="chip pr" title="Open pull requests">
          <GitPullRequest size={11} /> {repoPrs.length}
        </span>
        <span className="spacer" />
        {!collapsed && open.length > 0 && (
          <div className="quick-filters">
            <select className="select mini" value={qf?.assignee ?? ''} onChange={(e) => ui.setIssueFilter(repo.id, { assignee: e.target.value || undefined })} title="Assignee">
              <option value="">Any assignee</option>
              {assignees.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {milestones.length > 0 && !(milestones.length === 1 && milestones[0]!.value === '-') && (
              <select className="select mini" value={qf?.milestone ?? ''} onChange={(e) => ui.setIssueFilter(repo.id, { milestone: e.target.value || undefined })} title="Milestone">
                <option value="">Any milestone</option>
                {milestones.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
            {labels.length > 0 && (
              <select className="select mini" value={qf?.label ?? ''} onChange={(e) => ui.setIssueFilter(repo.id, { label: e.target.value || undefined })} title="Label">
                <option value="">Any label</option>
                {labels.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
            {filtered && (
              <button className="icon-btn small" title="Clear filters" onClick={() => ui.setIssueFilter(repo.id, { assignee: undefined, milestone: undefined, label: undefined })}>
                <X size={13} />
              </button>
            )}
          </div>
        )}
        {url && (
          <a className="btn small ghost" href={`${url}/issues`} target="_blank" rel="noreferrer">
            GitHub <ExternalLink size={12} />
          </a>
        )}
        <button className="btn small" onClick={() => ui.open({ kind: 'new-session', preset: { repoId: repo.id } })}>
          <Play size={12} /> New session
        </button>
      </div>
      {!collapsed && (
        <>
          {!list.length && (
            <div className="hint" style={{ padding: '12px 16px' }}>
              {!fetched ? (github.available ? 'Loading issues…' : 'GitHub not connected.') : open.length ? 'No issues match.' : 'No open issues.'}
            </div>
          )}
          {shown.map((issue) => {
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
                      <button key={l.name} className="gh-label" style={labelStyle(l.color)} title="Filter by this label" onClick={() => ui.setIssueFilter(repo.id, { label: l.name })}>
                        {l.name}
                      </button>
                    ))}
                    {issue.milestone && (
                      <button className="chip outline" title="Filter by this milestone" onClick={() => ui.setIssueFilter(repo.id, { milestone: issue.milestone })}>
                        ◇ {issue.milestone}
                      </button>
                    )}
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
          {list.length > PAGE && (
            <button className="show-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? `Show the first ${PAGE}` : `Show all ${list.length} issues`}
            </button>
          )}
          <PrList repo={repo} prs={repoPrs} />
        </>
      )}
    </section>
  );
}

export function IssuesView() {
  const { repos, issues, sessions, github, settings, now, focus } = useStore(
    useShallow((s) => ({ repos: s.repos, issues: s.issues, sessions: s.sessions, github: s.github, settings: s.settings, now: s.now, focus: s.issuesRepo })),
  );
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const work = useMemo<Work>(() => {
    const out: Work = new Map();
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
  const openCount = (id: string) => Object.values(issues).filter((i) => i.repoId === id && i.state === 'OPEN').length;
  const visible = focus ? ghRepos.filter((r) => r.id === focus) : ghRepos;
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
      {ghRepos.length > 1 && (
        <nav className="repo-picker" aria-label="Repositories">
          <button className={!focus ? 'on' : ''} onClick={() => ui.openIssues(undefined)}>
            All repos
          </button>
          {ghRepos.map((r) => (
            <button key={r.id} className={focus === r.id ? 'on' : ''} onClick={() => ui.openIssues(focus === r.id ? undefined : r.id)} title={repoFullName(r)}>
              {r.github?.name ?? r.name}
              <span className="count">{openCount(r.id)}</span>
            </button>
          ))}
        </nav>
      )}
      {!github.available && (
        <div className="banner" style={{ margin: '0 0 16px' }}>
          <AlertTriangle size={15} color="var(--c-cache)" />
          GitHub is not connected{github.error ? `: ${github.error}` : ''}. Issues and pull requests come from the GitHub CLI on the hub machine.
        </div>
      )}
      {!ghRepos.length && <div className="empty">No GitHub repos among your sessions yet.</div>}
      {visible.map((repo) => (
        <RepoSection key={repo.id} repo={repo} query={q} filter={filter} work={work} conflicts={conflicts} />
      ))}
    </div>
  );
}
