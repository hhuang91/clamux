import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  AppWindow,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDot,
  Code2,
  ExternalLink,
  Folder,
  Archive,
  ArchiveRestore,
  FolderGit2,
  GripVertical,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  House,
  Link2,
  Loader2,
  Plus,
  Radio,
  RotateCcw,
  Send,
  SquareTerminal,
} from 'lucide-react';
import type { SessionView } from '@shared/types';
import { baseName, shortPath } from '@shared/paths';
import { api } from '../../api';
import { ago, plural, tokens } from '../../lib/format';
import {
  buildLanes,
  issueConflicts,
  issueId,
  issueUrl,
  sessionIssue,
  statusOf,
  titleOf,
  visibleOnMap,
  worktreeLabel,
  type FolderGroup,
  type Lane,
  type RepoGroup,
  type SessionIssue,
  type WtGroup,
} from '../../lib/model';
import { toast, ui, useStore } from '../../store';
import { CacheRing, GitHubMark, MachineIcon, PrChip, ProgressBar, StatusDot, TimeAgo } from '../ui';
import { ConnectorLayer, RegistryProvider, useCreateRegistry, useRegistry, type EdgeSpec } from './connectors';

/** An issue badge that opens the issue on GitHub (without selecting the card under it). */
function IssueLink({ si, className, title }: { si: SessionIssue; className: string; title: string }) {
  const url = issueUrl(si);
  const body = (
    <>
      {si.issue?.state === 'CLOSED' ? <CircleCheck size={11} /> : <CircleDot size={11} />}#{si.key.number}
    </>
  );
  if (!url) {
    return (
      <span className={className} title={title}>
        {body}
      </span>
    );
  }
  return (
    <a className={className} href={url} target="_blank" rel="noreferrer" title={`${title}
Open on GitHub`} onClick={(e) => e.stopPropagation()}>
      {body}
    </a>
  );
}

function setWorktreeArchived(id: string, archived: boolean): void {
  const cur = useStore.getState().settings.archivedWorktrees ?? [];
  void api.settings({ archivedWorktrees: archived ? [...new Set([...cur, id])] : cur.filter((x) => x !== id) });
}

/**
 * "Archived (n)" in a machine's header: shows or hides that machine's archived worktrees and
 * sessions (all of them count: archived earlier sessions are listed again when shown). In the
 * header, not at the right of the map: the session panel covers that side.
 */
function ArchivedToggle({ machineId, count }: { machineId: string; count: number }) {
  const show = useStore((st) => !!st.showArchived[machineId]);
  if (!count && !show) return null;
  return (
    <button
      className={`btn small ghost${show ? ' on' : ''}`}
      onClick={() => ui.toggleArchived(machineId)}
      title={show ? 'Hide the archived worktrees and sessions of this machine again' : 'Show the archived worktrees and sessions of this machine (dimmed)'}
    >
      <Archive size={13} /> {show ? 'Hide archived' : `Archived (${count})`}
    </button>
  );
}

function stop(fn: () => void) {
  return (e: MouseEvent) => {
    e.stopPropagation();
    fn();
  };
}

function Act({ title, onClick, children }: { title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button className="icon-btn small" title={title} onClick={stop(onClick)}>
      {children}
    </button>
  );
}

// ───────────────────────────── session card ─────────────────────────────

function Activity({ s }: { s: SessionView }) {
  const settings = useStore((st) => st.settings);
  const now = useStore((st) => st.now);
  if (s.presence === 'interrupted') {
    return (
      <div className="s-activity">
        <AlertTriangle size={13} color="var(--c-interrupted)" />
        <span className="txt">Stopped unexpectedly{s.endedAt ? ` · ${ago(s.endedAt, now)} ago` : ''}. Resume picks up where it left off.</span>
      </div>
    );
  }
  if (s.presence === 'live' && s.activity === 'waiting') {
    return (
      <div className="s-activity waiting" title={s.pendingNotice?.message}>
        <AlertTriangle size={13} />
        <span className="txt">{s.pendingNotice?.message ?? 'Waiting for your answer or approval'}</span>
      </div>
    );
  }
  if (s.machineOffline) {
    return (
      <div className="s-activity">
        <span className="txt" style={{ color: 'var(--text-3)' }}>
          Last known state; the machine is offline.
        </span>
      </div>
    );
  }
  if (s.presence === 'live' && s.activity === 'working') {
    const inProgress = s.todos?.find((t) => t.status === 'in_progress');
    return (
      <div className="s-activity" title={s.lastTool ? `${s.lastTool.name}: ${s.lastTool.summary}` : undefined}>
        <Loader2 size={13} className="spin" color="var(--c-working)" />
        {inProgress ? (
          <span className="txt">{inProgress.activeForm ?? inProgress.content}</span>
        ) : s.lastTool ? (
          <>
            <span className="tool">{s.lastTool.name.replace(/^mcp__/, '')}</span>
            <span className="txt">{s.lastTool.summary}</span>
          </>
        ) : (
          <span className="txt">Thinking…</span>
        )}
      </div>
    );
  }
  const text = s.lastAssistantText ?? s.lastPrompt;
  if (!text) return null;
  const tone = statusOf(s, settings, now).tone;
  return (
    <div className="s-activity" title={text}>
      <span className="txt" style={{ color: tone === 'ended' ? 'var(--text-3)' : undefined }}>
        {text.replace(/\s+/g, ' ').replace(/[#*`]/g, '')}
      </span>
    </div>
  );
}

const SessionCard = memo(function SessionCard({ s, grip }: { s: SessionView; grip?: ReactNode }) {
  const reg = useRegistry();
  const settings = useStore((st) => st.settings);
  const now = useStore((st) => st.now);
  const selected = useStore((st) => st.selected === s.key);
  const issues = useStore((st) => st.issues);
  const linkCount = useStore((st) => Object.values(st.links).filter((l) => l.a === s.key || l.b === s.key).length);
  const status = statusOf(s, settings, now);
  const title = titleOf(s);
  const si = sessionIssue(s, issues);
  const todos = s.todos ?? [];
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div
      ref={reg.ref(`s:${s.key}`)}
      className={`node session${selected ? ' selected' : ''}${s.meta.hidden ? ' archived' : ''}`}
      data-tone={status.tone}
      tabIndex={0}
      onClick={() => ui.select(s.key)}
      onKeyDown={(e) => e.key === 'Enter' && ui.select(s.key)}
      onMouseEnter={() => ui.hover(`s:${s.key}`)}
      onMouseLeave={() => ui.hover(undefined)}
    >
      <div className="s-top">
        {grip}
        <StatusDot tone={status.tone} title={status.label} />
        <div className="s-title" title={title}>
          {title}
        </div>
        <div className="s-when">
          <TimeAgo ts={s.lastActivityAt} />
        </div>
      </div>
      <div className="s-meta">
        {s.subpath ? (
          <span className="chip mono" title={`Folder inside the worktree: ${s.subpath}`}>
            <Folder size={11} />
            {s.subpath.length > 34 ? '…' + s.subpath.slice(-33) : s.subpath}
          </span>
        ) : null}
        {si && (
          <IssueLink
            si={si}
            className={`chip issue${si.confirmed ? '' : ' suggested'}${si.issue?.state === 'CLOSED' ? ' closed' : ''}`}
            title={si.issue ? `#${si.key.number} ${si.issue.title}${si.issue.state === 'CLOSED' ? ' (closed)' : ''}${si.confirmed ? '' : ` (guessed from the ${si.source})`}` : `#${si.key.number}`}
          />
        )}
        {linkCount > 0 && (
          <span className="chip link" title="Connected sessions">
            <Link2 size={11} />
            {linkCount}
          </span>
        )}
        {s.remote?.url && s.presence === 'live' && (
          <span className="chip" title="Remote Control is on: also reachable from claude.ai and the app">
            <Radio size={11} />
            RC
          </span>
        )}
        {s.subagentsActive ? (
          <span className="chip accent" title="Subagents working right now">
            <Bot size={11} />
            {s.subagentsActive}
          </span>
        ) : null}
      </div>
      <Activity s={s} />
      {(s.presence === 'live' || todos.length > 0) && (
        <div className="s-foot">
          {s.presence === 'live' && s.activity !== 'working' && <CacheRing s={s} />}
          {todos.length > 0 && (
            <>
              <ProgressBar value={done} max={todos.length} />
              <span>
                {done}/{todos.length}
              </span>
            </>
          )}
          <span className="spacer" />
          {s.peerName && s.presence === 'live' && (
            <span className="mono" style={{ fontSize: 11 }} title="Name other Claude sessions use to reach this one (SendMessage)">
              @{s.peerName}
            </span>
          )}
          {s.contextTokens ? <span title="Tokens in the context window">{tokens(s.contextTokens)} ctx</span> : null}
        </div>
      )}
      {s.presence === 'interrupted' && (
        <div className="s-resume">
          <button className="btn small violet" onClick={stop(() => void api.resume(s.key))}>
            <RotateCcw size={13} /> Resume
          </button>
          <button className="btn small ghost" onClick={stop(() => void api.forget(s.key))}>
            Dismiss
          </button>
        </div>
      )}
      <div className="hover-acts">
        <Act title="Chat with this session" onClick={() => ui.openChat(s.key)}>
          <Send size={14} />
        </Act>
        {s.bgId && (
          <Act title="Show: open it in a terminal (Ctrl+Z leaves it running)" onClick={() => void api.show(s.key)}>
            <AppWindow size={14} />
          </Act>
        )}
        <Act title="Open a terminal in this session's folder" onClick={() => void api.terminal(s.key)}>
          <SquareTerminal size={14} />
        </Act>
        {s.presence !== 'live' && (
          <Act title="Resume this conversation (in the background unless turned off in Resume with…)" onClick={() => void api.resume(s.key)}>
            <RotateCcw size={14} />
          </Act>
        )}
        <Act title="Connect with another session" onClick={() => ui.open({ kind: 'connect', from: s.key })}>
          <Link2 size={14} />
        </Act>
        {s.meta.hidden ? (
          <Act title="Unarchive: show it on the map again" onClick={() => void api.meta(s.key, { hidden: false })}>
            <ArchiveRestore size={14} />
          </Act>
        ) : (
          <Act title="Archive: take it off the map (the machine's Archived button shows it again)" onClick={() => void api.meta(s.key, { hidden: true })}>
            <Archive size={14} />
          </Act>
        )}
      </div>
    </div>
  );
});

/** Over, or on a machine that is disconnected (the cross, as everywhere else). */
const pastDot = (s: SessionView) => (s.machineOffline ? { tone: 'offline' as const, title: `Machine offline · ${s.presence}` } : { tone: 'ended' as const, title: 'Ended' });

function PastSessions({ id, past }: { id: string; past: SessionView[] }) {
  const open = useStore((st) => !!st.expandedPast[id]);
  const now = useStore((st) => st.now);
  if (!past.length) return null;
  // the ones not archived yet (archived ones are listed only while archived items are shown)
  const active = past.filter((s) => !s.meta.hidden);
  const archiveAll = () => {
    void Promise.all(active.map((s) => api.meta(s.key, { hidden: true }))).then(() =>
      toast({ level: 'success', title: `Archived ${plural(active.length, 'earlier session')}`, body: "The machine's Archived button shows them again." }),
    );
  };
  return (
    <>
      <div className="past-head">
        <button className="past-toggle" onClick={() => ui.togglePast(id)}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {plural(past.length, 'earlier session')}
        </button>
        {open && active.length > 0 && (
          <button className="past-toggle" onClick={archiveAll} title="Archive every earlier session of this worktree (the machine's Archived button shows them again)">
            <Archive size={12} /> Archive all {active.length}
          </button>
        )}
      </div>
      {open &&
        past.slice(0, 12).map((s) => (
          <div key={s.key} className={`past-row${s.meta.hidden ? ' archived' : ''}`} onClick={() => ui.select(s.key)} title={titleOf(s)}>
            <StatusDot {...pastDot(s)} />
            <span className="ellipsis">{titleOf(s)}</span>
            <span className="muted">{ago(s.lastActivityAt, now)}</span>
            <button className="icon-btn small" title="Resume" onClick={stop(() => void api.resume(s.key))}>
              <RotateCcw size={13} />
            </button>
            {s.meta.hidden ? (
              <button className="icon-btn small" title="Unarchive" onClick={stop(() => void api.meta(s.key, { hidden: false }))}>
                <ArchiveRestore size={13} />
              </button>
            ) : (
              <button className="icon-btn small" title="Archive (the machine's Archived button shows it again)" onClick={stop(() => void api.meta(s.key, { hidden: true }))}>
                <Archive size={13} />
              </button>
            )}
          </div>
        ))}
      {open && past.length > 12 && (
        <button className="past-toggle" onClick={() => ui.setView('sessions')}>
          All {past.length} in Sessions →
        </button>
      )}
    </>
  );
}

// ───────────────────────────── worktree / repo ─────────────────────────────

function WorktreeNode({ g, rg, grip }: { g: WtGroup; rg: RepoGroup; grip?: ReactNode }) {
  const reg = useRegistry();
  const home = useStore((st) => st.machines[g.wt.machineId]?.homeDir);
  const canEdit = useStore((st) => !!st.machines[g.wt.machineId]?.capabilities.editor);
  const issues = useStore((st) => st.issues);
  const others = useStore(
    useShallow((st) =>
      Object.values(st.worktrees)
        .filter((w) => w.repoId === g.wt.repoId && w.branch && w.branch === g.wt.branch && w.machineId !== g.wt.machineId && w.exists)
        .map((w) => st.machines[w.machineId]?.label ?? '?'),
    ),
  );
  const wt = g.wt;
  const st = wt.status;
  const issueSet = new Map<number, ReturnType<typeof sessionIssue>>();
  for (const s of g.sessions) {
    const si = sessionIssue(s, issues);
    if (si?.confirmed) issueSet.set(si.key.number, si);
  }
  const branch = wt.branch ?? (wt.detached ? `detached @ ${wt.head ?? ''}` : baseName(wt.path));
  return (
    <div ref={reg.ref(`wt:${wt.id}`)} className={`node wt-node${wt.isMain ? ' is-main' : ''}${!wt.exists ? ' gone' : ''}${!g.sessions.length ? ' empty-wt' : ''}`} onMouseEnter={() => ui.hover(`wt:${wt.id}`)} onMouseLeave={() => ui.hover(undefined)}>
      <div className="branch" title={branch}>
        {grip}
        <GitBranch size={14} />
        <span>{branch}</span>
      </div>
      <div className="where" title={wt.path}>
        {wt.isMain ? <House size={12} /> : <FolderGit2 size={12} />}
        <span>{worktreeLabel(wt, rg.repo, home)}</span>
      </div>
      <div className="chips">
        {!wt.exists && <span className="chip danger">folder removed</span>}
        {st && st.changed > 0 && (
          <span className="chip warn" title="Changed tracked files">
            ● {st.changed} changed
          </span>
        )}
        {st && st.untracked > 0 && <span className="chip" title="Untracked files">+{st.untracked} new</span>}
        {st && st.ahead > 0 && <span className="chip" title={`Ahead of ${st.upstream ?? 'upstream'}`}>↑{st.ahead}</span>}
        {st && st.behind > 0 && <span className="chip" title={`Behind ${st.upstream ?? 'upstream'}`}>↓{st.behind}</span>}
        {g.pr && <PrChip pr={g.pr} head={wt.head} last={wt.lastCommit} />}
        {[...issueSet.values()].map((si) => (
          // green while open, purple once closed: as on the session cards (and GitHub)
          <IssueLink
            key={si!.key.number}
            si={si!}
            className={`chip issue${si!.issue?.state === 'CLOSED' ? ' closed' : ''}`}
            title={si!.issue ? `#${si!.key.number} ${si!.issue.title}${si!.issue.state === 'CLOSED' ? ' (closed)' : ''}` : `#${si!.key.number}`}
          />
        ))}
        {others.length > 0 && (
          <span className="chip outline" title={`The same branch is checked out on ${others.join(', ')}`}>
            also on {others.join(', ')}
          </span>
        )}
      </div>
      {wt.exists && (
        <div className="hover-acts">
          <Act title="Open a terminal here" onClick={() => void api.wtTerminal(wt.id)}>
            <SquareTerminal size={14} />
          </Act>
          <Act title="Start a new Claude session here" onClick={() => ui.open({ kind: 'new-session', preset: { machineId: wt.machineId, repoId: wt.repoId, worktreeId: wt.id } })}>
            <Plus size={14} />
          </Act>
          <Act title="Open folder" onClick={() => void api.folder(wt.machineId, wt.path)}>
            <FolderOpen size={14} />
          </Act>
          {canEdit && (
            <Act title="Open in editor" onClick={() => void api.editor(wt.machineId, wt.path)}>
              <Code2 size={14} />
            </Act>
          )}
          <Act title={g.archived ? 'Unarchive this worktree' : 'Archive: take this worktree off the map (it still shows while a session in it runs)'} onClick={() => setWorktreeArchived(wt.id, !g.archived)}>
            {g.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          </Act>
        </div>
      )}
    </div>
  );
}

function RepoNode({ rg, grip }: { rg: RepoGroup; grip?: ReactNode }) {
  const reg = useRegistry();
  const expanded = useStore((st) => !!st.expandedRepos[rg.key]);
  const counts = useStore(
    useShallow((st) => ({
      issues: Object.values(st.issues).filter((i) => i.repoId === rg.repo.id && i.state === 'OPEN').length,
      prs: Object.values(st.prs).filter((p) => p.repoId === rg.repo.id && p.state === 'OPEN').length,
      home: st.machines[rg.machineId]?.homeDir,
      loaded: st.github.available && !!st.github.fetched?.includes(rg.repo.id),
    })),
  );
  const repo = rg.repo;
  const checkout = repo.checkouts.find((c) => c.machineId === rg.machineId);
  const ghUrl = repo.github ? `https://${repo.github.host}/${repo.github.owner}/${repo.github.name}` : undefined;
  const extra = rg.hidden.length;
  return (
    <div ref={reg.ref(`repo:${rg.key}`)} className="node repo-node" onMouseEnter={() => ui.hover(`repo:${rg.key}`)} onMouseLeave={() => ui.hover(undefined)}>
      <div className="name" title={repo.id}>
        {grip}
        {repo.github ? <GitHubMark size={16} /> : <FolderGit2 size={16} />}
        <span>{repo.github?.name ?? repo.name}</span>
      </div>
      <div className="owner" title={checkout?.mainPath}>
        {repo.github ? repo.github.owner : shortPath(checkout?.mainPath, counts.home, 2)}
      </div>
      {repo.github && counts.loaded && (
        <div className="chips">
          <button className="chip issue button" title="Open issues" onClick={() => ui.openIssues(rg.repo.id)}>
            <CircleDot size={11} />
            {counts.issues}
          </button>
          <button className="chip pr button" title="Open pull requests" onClick={() => ui.openIssues(rg.repo.id)}>
            <GitPullRequest size={11} />
            {counts.prs}
          </button>
        </div>
      )}
      {(extra > 0 || expanded) && (
        <button className="btn ghost small more" onClick={() => ui.toggleRepo(rg.key)}>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {expanded ? 'Only worktrees with sessions' : `${plural(extra, 'more worktree')}`}
        </button>
      )}
      <div className="hover-acts">
        <Act title="Start a new Claude session in this repo" onClick={() => ui.open({ kind: 'new-session', preset: { machineId: rg.machineId, repoId: repo.id } })}>
          <Plus size={14} />
        </Act>
        {checkout && (
          <Act title="Open folder" onClick={() => void api.folder(rg.machineId, checkout.mainPath)}>
            <FolderOpen size={14} />
          </Act>
        )}
        {ghUrl && (
          <Act title="Open on GitHub" onClick={() => window.open(ghUrl, '_blank', 'noreferrer')}>
            <ExternalLink size={14} />
          </Act>
        )}
      </div>
    </div>
  );
}

/** What is being dragged, and in which list (drag data is unreadable during dragover). */
let dragging: { scope: string; id: string } | undefined;

/** `ids` with `moved` placed before or after `target`. */
function placeIn(ids: string[], moved: string, target: string, after: boolean): string[] {
  const out = ids.filter((id) => id !== moved);
  const at = out.indexOf(target);
  out.splice(at < 0 ? out.length : at + (after ? 1 : 0), 0, moved);
  return out;
}

/**
 * Drag to reorder within one list: a lane's repos, a repo's worktrees or a worktree's sessions.
 * `grip` goes on the handle, `drop` on the element that takes the drop; lists nest, so events
 * stop at the list they belong to.
 */
function useReorder(scope: string, id: string, ids: string[], save: (order: string[]) => void, dragImage: string) {
  const [side, setSide] = useState<'before' | 'after' | null>(null);
  const grip = {
    draggable: true,
    onClick: (e: MouseEvent) => e.stopPropagation(),
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.stopPropagation();
      dragging = { scope, id };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
      const el = e.currentTarget.closest(dragImage);
      if (el) e.dataTransfer.setDragImage(el, 24, 20);
    },
    onDragEnd: () => (dragging = undefined),
  };
  const drop = {
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!dragging || dragging.scope !== scope) return;
      e.preventDefault();
      e.stopPropagation();
      if (dragging.id === id) return;
      e.dataTransfer.dropEffect = 'move';
      const r = e.currentTarget.getBoundingClientRect();
      setSide(e.clientY < r.top + r.height / 2 ? 'before' : 'after');
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSide(null);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!dragging || dragging.scope !== scope) return;
      e.preventDefault();
      e.stopPropagation();
      const moved = dragging.id;
      const at = side;
      setSide(null);
      dragging = undefined;
      if (moved !== id && at) save(placeIn(ids, moved, id, at === 'after'));
    },
  };
  return { grip, drop, dropClass: side ? ` drop-${side}` : '' };
}

function Grip({ title, props }: { title: string; props: ReturnType<typeof useReorder>['grip'] }) {
  return (
    <span className="grip" title={title} {...props}>
      <GripVertical size={13} />
    </span>
  );
}

function saveOrder(scope: string) {
  return (order: string[]) => void api.settings({ order: { [scope]: order } });
}

function RepoBlock({ rg, laneIds }: { rg: RepoGroup; laneIds: string[] }) {
  const { grip, drop, dropClass } = useReorder(
    `repo:${rg.machineId}`,
    rg.repo.id,
    laneIds,
    (lane) => {
      // this lane's order first, then the rest of the saved order (other machines' repos)
      const saved = useStore.getState().settings.repoOrder ?? [];
      void api.settings({ repoOrder: [...lane, ...saved.filter((id) => !lane.includes(id))] });
    },
    '.repo-block',
  );
  const wtIds = rg.groups.map((g) => g.wt.id);
  return (
    <div className={`repo-block${dropClass}`} {...drop}>
      <div>
        <RepoNode rg={rg} grip={<Grip title="Drag to reorder repos" props={grip} />} />
      </div>
      <div className="wt-list">
        {rg.groups.map((g) => (
          <WorktreeRow key={g.wt.id} g={g} rg={rg} wtIds={wtIds} />
        ))}
      </div>
    </div>
  );
}

function WorktreeRow({ g, rg, wtIds }: { g: WtGroup; rg: RepoGroup; wtIds: string[] }) {
  const { grip, drop, dropClass } = useReorder(`wt:${rg.key}`, g.wt.id, wtIds, saveOrder(`wt:${rg.key}`), '.wt-row');
  const sessionKeys = g.sessions.map((s) => s.key);
  return (
          <div className={`wt-row${g.archived ? ' archived' : ''}${dropClass}`} {...drop}>
            <WorktreeNode g={g} rg={rg} grip={<Grip title="Drag to reorder worktrees" props={grip} />} />
            <div className="sessions">
              {g.sessions.map((s) => (
                <OrderedSession key={s.key} s={s} scope={`s:${g.wt.id}`} keys={sessionKeys} />
              ))}
              {!g.sessions.length && g.wt.exists && (
                <div className="no-sessions">
                  No recent sessions
                  <span className="spacer" />
                  <button className="btn small ghost" onClick={() => ui.open({ kind: 'new-session', preset: { machineId: g.wt.machineId, repoId: g.wt.repoId, worktreeId: g.wt.id } })}>
                    <Plus size={13} /> Start one
                  </button>
                </div>
              )}
              <PastSessions id={g.wt.id} past={g.past} />
            </div>
          </div>
  );
}

/** A session card that can be dragged to another place within its worktree. */
function OrderedSession({ s, scope, keys }: { s: SessionView; scope: string; keys: string[] }) {
  const { grip, drop, dropClass } = useReorder(scope, s.key, keys, saveOrder(scope), '.node.session');
  return (
    <div className={`s-slot${dropClass}`} {...drop}>
      <SessionCard s={s} grip={keys.length > 1 ? <Grip title="Drag to reorder sessions" props={grip} /> : undefined} />
    </div>
  );
}

function FolderBlock({ f, machineId }: { f: FolderGroup; machineId: string }) {
  const reg = useRegistry();
  const home = useStore((st) => st.machines[machineId]?.homeDir);
  return (
    <div className="repo-block folders-block">
      <div>
        <div ref={reg.ref(`folder:${f.key}`)} className="node repo-node folder-node">
          <div className="name" title={f.cwd}>
            <Folder size={16} />
            <span>{baseName(f.cwd) || f.cwd}</span>
          </div>
          <div className="owner" title={f.cwd}>
            {shortPath(f.cwd, home, 3)}
          </div>
          <div className="chips">
            <span className="chip outline">not a git repo</span>
          </div>
        </div>
      </div>
      <div className="sessions">
        {f.sessions.map((s) => (
          <SessionCard key={s.key} s={s} />
        ))}
        <PastSessions id={f.key} past={f.past} />
      </div>
    </div>
  );
}

function MachineLane({ lane }: { lane: Lane }) {
  const m = lane.machine;
  const now = useStore((st) => st.now);
  const recentHours = useStore((st) => st.settings.recentHours);
  const collapsed = useStore((st) => !!st.collapsedLanes[m.id]);
  const empty = !lane.repos.length && !lane.folders.length;
  const sessionCount = lane.repos.reduce((n, r) => n + r.groups.reduce((k, g) => k + g.sessions.length, 0), 0) + lane.folders.reduce((n, f) => n + f.sessions.length, 0);
  return (
    <section id={`lane-${m.id}`} className={`lane${m.online ? '' : ' offline'}${collapsed ? ' collapsed' : ''}`} style={{ ['--hue' as string]: m.hue }}>
      <div className="lane-head">
        <button className="lane-badge" title={`${collapsed ? 'Show' : 'Fold'} ${m.label} · ${m.hostname} · ${m.platform} · clamux ${m.agentVersion}`} onClick={() => ui.toggleLane(m.id)}>
          {collapsed ? <ChevronRight size={14} className="lane-chevron" /> : <ChevronDown size={14} className="lane-chevron" />}
          <MachineIcon platform={m.platform} />
          {m.label}
          {m.isHub && <small>this PC</small>}
          {!m.online && <small>offline · seen {ago(m.lastSeen, now)} ago</small>}
        </button>
        {lane.counts.working > 0 && (
          <span className="chip" style={{ color: 'var(--c-working)' }}>
            <StatusDot tone="working" /> {lane.counts.working} working
          </span>
        )}
        {lane.counts.waiting > 0 && (
          <span className="chip danger">
            <StatusDot tone="waiting" /> {lane.counts.waiting} need you
          </span>
        )}
        {lane.counts.interrupted > 0 && <span className="chip" style={{ color: 'var(--c-interrupted)' }}>{lane.counts.interrupted} interrupted</span>}
        <span className="chip outline">{plural(lane.counts.live, 'live session')}</span>
        <ArchivedToggle machineId={m.id} count={lane.counts.archived} />
        {m.online && (
          <button className="btn small ghost" onClick={() => ui.open({ kind: 'new-session', preset: { machineId: m.id } })}>
            <Plus size={13} /> New session
          </button>
        )}
      </div>
      {collapsed ? (
        <button className="lane-folded" onClick={() => ui.toggleLane(m.id)}>
          {plural(lane.repos.length + lane.folders.length, 'folder')} · {plural(sessionCount, 'session')} on the map · show
        </button>
      ) : (
        <div className="lane-body">
          {lane.repos.map((rg) => (
            <RepoBlock key={rg.key} rg={rg} laneIds={lane.repos.map((x) => x.repo.id)} />
          ))}
          {lane.folders.map((f) => (
            <FolderBlock key={f.key} f={f} machineId={m.id} />
          ))}
          {empty && <div className="lane-empty">No Claude sessions on {m.label} in the last {recentHours} hours.</div>}
        </div>
      )}
    </section>
  );
}

/** One chip per machine at the top of the map: where everything is, and a jump to it. */
function MachineBar({ lanes }: { lanes: Lane[] }) {
  if (lanes.length < 2) return null;
  return (
    <nav className="machine-bar" aria-label="Machines">
      {lanes.map((l) => {
        const m = l.machine;
        return (
          <button key={m.id} className={`machine-chip${m.online ? '' : ' offline'}`} style={{ ['--hue' as string]: m.hue }} onClick={() => ui.focusLane(m.id)} title={`Jump to ${m.label}`}>
            <span className="swatch" />
            <MachineIcon platform={m.platform} size={13} />
            <b>{m.label}</b>
            {m.online ? <span className="muted">{l.counts.live} live</span> : <span className="muted">offline</span>}
            {l.counts.working > 0 && <StatusDot tone="working" title={`${l.counts.working} working`} />}
            {l.counts.waiting > 0 && <span className="chip danger">{l.counts.waiting}</span>}
          </button>
        );
      })}
    </nav>
  );
}

// ───────────────────────────── edges ─────────────────────────────

function useEdges(lanes: Lane[]): EdgeSpec[] {
  const { links, sessions, issues, settings, now, worktrees } = useStore(
    useShallow((st) => ({ links: st.links, sessions: st.sessions, issues: st.issues, settings: st.settings, now: st.now, worktrees: st.worktrees })),
  );
  return useMemo(() => {
    const edges: EdgeSpec[] = [];
    const shown = new Set<string>();
    for (const lane of lanes) {
      for (const rg of lane.repos) {
        for (const g of rg.groups) {
          const tones = g.sessions.map((s) => statusOf(s, settings, now).tone);
          const groupTone = tones.includes('waiting') ? 'waiting' : tones.includes('working') ? 'working' : tones.length ? tones[0] : 'ended';
          edges.push({ id: `rw:${g.wt.id}`, from: `repo:${rg.key}`, to: `wt:${g.wt.id}`, kind: 'tree', tone: groupTone, touches: [`wt:${g.wt.id}`, ...g.sessions.map((s) => `s:${s.key}`), `repo:${rg.key}`] });
          for (const s of g.sessions) {
            shown.add(s.key);
            edges.push({ id: `ws:${s.key}`, from: `wt:${g.wt.id}`, to: `s:${s.key}`, kind: 'tree', tone: statusOf(s, settings, now).tone, touches: [`s:${s.key}`, `wt:${g.wt.id}`, `repo:${rg.key}`] });
          }
        }
      }
      for (const f of lane.folders) {
        for (const s of f.sessions) {
          shown.add(s.key);
          edges.push({ id: `fs:${s.key}`, from: `folder:${f.key}`, to: `s:${s.key}`, kind: 'tree', tone: statusOf(s, settings, now).tone, touches: [`s:${s.key}`, `folder:${f.key}`] });
        }
      }
    }
    // session ↔ session: user links and clamux message traffic
    const pairs = new Set<string>();
    for (const l of Object.values(links)) {
      if (!shown.has(l.a) || !shown.has(l.b)) continue;
      pairs.add([l.a, l.b].sort().join('~'));
      edges.push({ id: `l:${l.id}`, from: `s:${l.a}`, to: `s:${l.b}`, kind: 'link', label: l.messageCount ? `✉ ${l.messageCount}` : 'linked', touches: [`s:${l.a}`, `s:${l.b}`] });
    }
    // Claude's own SendMessage traffic, matched by peer name
    const byPeer = new Map<string, SessionView>();
    for (const s of Object.values(sessions)) if (s.peerName && shown.has(s.key)) byPeer.set(s.peerName.toLowerCase(), s);
    for (const s of Object.values(sessions)) {
      if (!shown.has(s.key)) continue;
      const counts = new Map<string, number>();
      for (const m of s.sentMessages ?? []) {
        const t = byPeer.get(m.to.toLowerCase());
        if (t && t.key !== s.key) counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
      }
      for (const [tk, n] of counts) {
        const pk = [s.key, tk].sort().join('~');
        if (pairs.has(pk)) continue;
        pairs.add(pk);
        edges.push({ id: `sm:${pk}`, from: `s:${s.key}`, to: `s:${tk}`, kind: 'link', label: `✉ ${n}`, touches: [`s:${s.key}`, `s:${tk}`] });
      }
    }
    // same branch checked out on two machines
    const wtShown = new Set<string>();
    for (const lane of lanes) for (const rg of lane.repos) for (const g of rg.groups) wtShown.add(g.wt.id);
    const byBranch = new Map<string, string[]>();
    for (const id of wtShown) {
      const w = worktrees[id];
      if (!w?.branch || w.isMain) continue;
      const k = `${w.repoId}|${w.branch}`;
      byBranch.set(k, [...(byBranch.get(k) ?? []), id]);
    }
    for (const ids of byBranch.values()) {
      for (let i = 1; i < ids.length; i++) {
        if (worktrees[ids[0]!]?.machineId === worktrees[ids[i]!]?.machineId) continue;
        edges.push({ id: `br:${ids[0]}~${ids[i]}`, from: `wt:${ids[0]}`, to: `wt:${ids[i]}`, kind: 'branch', label: 'same branch', touches: [`wt:${ids[0]}`, `wt:${ids[i]}`] });
      }
    }
    // the same issue worked on in two places
    for (const [id, list] of issueConflicts({ sessions, issues, settings, now })) {
      const vis = list.filter((s) => shown.has(s.key) && visibleOnMap(s, settings, now));
      for (let i = 1; i < vis.length; i++) {
        const num = id.split('#').pop();
        edges.push({ id: `cf:${id}:${i}`, from: `s:${vis[0]!.key}`, to: `s:${vis[i]!.key}`, kind: 'conflict', label: `⚠ #${num} twice`, touches: [`s:${vis[0]!.key}`, `s:${vis[i]!.key}`] });
      }
    }
    return edges;
  }, [lanes, links, sessions, issues, settings, now, worktrees]);
}

// ───────────────────────────── view ─────────────────────────────

/** Is the element fully inside the scroll container's visible area? */
function inView(el: Element, scroller: Element): boolean {
  const r = el.getBoundingClientRect();
  const v = scroller.getBoundingClientRect();
  return r.top >= v.top + 40 && r.bottom <= v.bottom - 8 && r.left >= v.left && r.right <= v.right;
}

/**
 * Keep the map in step with the rest of the UI: picking a session anywhere (side panel, search,
 * notification, link) scrolls the map to its card and flashes it; the machine bar scrolls to a lane.
 */
function useMapFocus(scrollRef: RefObject<HTMLDivElement | null>, registry: ReturnType<typeof useCreateRegistry>) {
  const selected = useStore((s) => s.selected);
  const laneFocus = useStore((s) => s.laneFocus);
  const machineOfSelected = useStore((s) => (s.selected ? s.sessions[s.selected]?.machineId : undefined));
  const laneCollapsed = useStore((s) => (machineOfSelected ? !!s.collapsedLanes[machineOfSelected] : false));

  useEffect(() => {
    if (!laneFocus) return;
    const t = setTimeout(() => document.getElementById(`lane-${laneFocus.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30);
    return () => clearTimeout(t);
  }, [laneFocus]);

  useEffect(() => {
    if (!selected) return;
    // a folded lane opens first; this effect runs again once it has rendered
    if (machineOfSelected && laneCollapsed) {
      ui.toggleLane(machineOfSelected);
      return;
    }
    const t = setTimeout(() => {
      const el = registry.get(`s:${selected}`);
      const scroller = scrollRef.current;
      if (!el || !scroller) return;
      if (!inView(el, scroller)) el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      el.classList.remove('flash');
      void el.offsetWidth; // restart the animation
      el.classList.add('flash');
    }, 60);
    return () => clearTimeout(t);
  }, [selected, machineOfSelected, laneCollapsed, registry, scrollRef]);
}

export function MapView() {
  const registry = useCreateRegistry();
  const canvasRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useMapFocus(scrollRef, registry);
  // a selected session's panel covers the right of the map: the machine headers wrap clear of it
  // (map.css: --map-w is the visible width of the map, --covered-w what the panel takes of it)
  const covered = useStore((s) => !!(s.selected && s.sessions[s.selected]));
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const fit = () => el.style.setProperty('--map-w', `${el.clientWidth}px`);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const st = useStore(
    useShallow((s) => ({
      machines: s.machines,
      repos: s.repos,
      worktrees: s.worktrees,
      sessions: s.sessions,
      prs: s.prs,
      settings: s.settings,
      now: s.now,
      expandedRepos: s.expandedRepos,
      hub: s.hub,
      showArchived: s.showArchived,
    })),
  );
  const hovered = useStore((s) => s.hovered);
  const lanes = useMemo(() => buildLanes(st), [st]);
  const edges = useEdges(lanes);
  const conflicts = edges.filter((e) => e.kind === 'conflict').length;
  return (
    <div className={`map-scroll${covered ? ' covered' : ''}`} ref={scrollRef}>
      <div className="map" ref={canvasRef}>
        <MachineBar lanes={lanes} />
        <div className="map-toolbar">
          <h1>Map</h1>
          {/* at the left, like every map control: the session panel covers the right of the map */}
          {conflicts > 0 && (
            <span className="chip danger" title="The same issue is being worked on in more than one place (the red dotted lines on the map)">
              <AlertTriangle size={12} /> {plural(conflicts, 'issue conflict')}
            </span>
          )}
          <div className="legend">
            <span>
              <StatusDot tone="working" /> working
            </span>
            <span>
              <StatusDot tone="waiting" /> needs you
            </span>
            <span>
              <StatusDot tone="done" /> done
            </span>
            <span>
              <StatusDot tone="idle" /> idle
            </span>
            <span>
              <StatusDot tone="cold" /> cache cold
            </span>
            <span>
              <StatusDot tone="interrupted" /> interrupted
            </span>
            <span>
              <StatusDot tone="ended" /> ended
            </span>
            <span>
              <StatusDot tone="offline" /> machine offline
            </span>
          </div>
        </div>
        <RegistryProvider value={registry}>
          {lanes.map((lane) => (
            <MachineLane key={lane.machine.id} lane={lane} />
          ))}
          {!lanes.length && (
            <div className="empty">
              <h3>Waiting for the first machine…</h3>
              <div>The local agent is still scanning ~/.claude.</div>
            </div>
          )}
          <ConnectorLayer canvasRef={canvasRef} edges={edges} hovered={hovered} />
        </RegistryProvider>
      </div>
    </div>
  );
}

export { issueId };
