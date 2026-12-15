/** Derived view-model: titles, statuses, attention, and the map tree. Pure functions of the store. */
import type { HubSettings, Issue, IssueKey, Machine, PlanLimits, PlanWindow, PullRequest, Repo, SessionView, WorktreeInfo } from '@shared/types';
import { baseName, dirName, relativeInside, shortPath } from '@shared/paths';
import type { Store } from '../store';

export function titleOf(s: SessionView): string {
  return s.meta.label || s.agentName || s.aiTitle || s.firstPrompt || s.lastPrompt || s.peerName || 'Untitled session';
}

// shared with the hub, which keeps the worktrees that have been on the map
export { isHeadless, visibleOnMap } from '@shared/visibility';
import { isHeadless, visibleOnMap } from '@shared/visibility';

export type Tone = 'working' | 'waiting' | 'done' | 'idle' | 'cold' | 'interrupted' | 'ended' | 'offline' | 'unknown';

export type Attention = 'needs-you' | 'done' | 'cache' | 'interrupted' | 'forgotten';

export const ATTENTION_ORDER: Attention[] = ['needs-you', 'done', 'cache', 'interrupted', 'forgotten'];

export const ATTENTION_LABEL: Record<Attention, string> = {
  'needs-you': 'Needs you',
  done: 'Finished, not reviewed',
  cache: 'Cache expiring',
  interrupted: 'Interrupted',
  forgotten: 'Idle and forgotten',
};

export function finishedAt(s: SessionView): number {
  return s.turnEndedAt ?? s.lastAssistantAt ?? s.statusSince ?? s.lastActivityAt ?? 0;
}

export function cacheLeftMs(s: SessionView, now: number): number {
  return (s.cacheExpiresAt ?? 0) - now;
}

export function attentionOf(s: SessionView, settings: HubSettings, now: number): Attention | null {
  if (s.meta.hidden || s.machineOffline) return null;
  if (s.presence === 'interrupted') return s.meta.dismissedAt && s.meta.dismissedAt >= (s.endedAt ?? 0) ? null : 'interrupted';
  if (s.presence !== 'live') return null;
  if (s.activity === 'waiting' || s.pendingNotice?.kind === 'error') return 'needs-you';
  if (s.activity !== 'idle') return null;
  const acked = (s.meta.ackAt ?? 0) >= finishedAt(s) - 1000;
  const left = cacheLeftMs(s, now);
  const warm = left > 0;
  if (!acked && warm) return 'done';
  if (warm && left < settings.cacheWarnMinutes * 60_000) return 'cache';
  if (!warm && (!acked || now - finishedAt(s) > 24 * 3600_000)) return 'forgotten';
  return null;
}

export interface StatusInfo {
  tone: Tone;
  label: string;
}

export function statusOf(s: SessionView, settings: HubSettings, now: number): StatusInfo {
  // the machine is gone, whatever the session last did: nothing here can be opened or resumed now
  if (s.machineOffline) return { tone: 'offline', label: s.presence === 'live' ? 'Machine offline: last known state' : `Machine offline · ${s.presence}` };
  if (s.presence === 'interrupted') return { tone: 'interrupted', label: 'Interrupted' };
  if (s.presence === 'ended') return { tone: 'ended', label: 'Ended' };
  switch (s.activity) {
    case 'working':
      return { tone: 'working', label: 'Working' };
    case 'waiting':
      return { tone: 'waiting', label: s.pendingNotice?.kind === 'question' ? 'Has a question' : 'Needs you' };
    case 'idle': {
      // finished its turn; a background task it started may still run (and wake it later)
      const bg = s.background ? ' · background task running' : '';
      const a = attentionOf(s, settings, now);
      if (a === 'done') return { tone: 'done', label: `Done${bg}` };
      if (cacheLeftMs(s, now) <= 0) return { tone: 'cold', label: `Idle · cache cold${bg}` };
      return { tone: 'idle', label: `Idle${bg}` };
    }
    default:
      return { tone: 'unknown', label: 'Running' };
  }
}


// ───────────────────────────── issues ─────────────────────────────

export function issueId(k: IssueKey): string {
  return `${k.repoId}#${k.number}`;
}

export interface SessionIssue {
  key: IssueKey;
  issue?: Issue;
  confirmed: boolean;
  source?: string;
}

export function sessionIssue(s: SessionView, issues: Record<string, Issue>): SessionIssue | undefined {
  if (s.meta.issue === null) return undefined;
  if (s.meta.issue) return { key: s.meta.issue, issue: issues[issueId(s.meta.issue)], confirmed: true };
  const best = s.suggestions.find((x) => x.confidence >= 0.5);
  if (!best) return undefined;
  return { key: best, issue: issues[issueId(best)], confirmed: false, source: best.source };
}

/** The issue's page on GitHub (also for issues not fetched, from the repo id "host/owner/name"). */
export function issueUrl(si: SessionIssue): string | undefined {
  if (si.issue?.url) return si.issue.url;
  const parts = si.key.repoId.split('/');
  return parts.length === 3 && parts.every(Boolean) && !si.key.repoId.startsWith('local:') ? `https://${si.key.repoId}/issues/${si.key.number}` : undefined;
}

/**
 * Has the worktree moved on since its PR was merged or closed: is it on another commit than the
 * PR's last one (`head` comes shortened from the agent), committed after the merge? Another
 * commit alone is not enough: the worktree may just be behind (the PR got commits from
 * elsewhere), and a branch that tracks main stays "ahead" of it after a squash merge.
 */
export function movedSincePr(pr: PullRequest, head: string | undefined, last?: { at: number }): boolean {
  if (pr.state === 'OPEN' || !head || !pr.headOid) return false;
  if (pr.headOid.startsWith(head) || head.startsWith(pr.headOid)) return false;
  const doneAt = pr.mergedAt ?? pr.closedAt;
  return !!doneAt && !!last?.at && last.at > doneAt;
}

export interface PlanReading {
  machine: Machine;
  limits: PlanLimits;
}

/** A window that has reset since it was read: its number is no longer current. */
export function planWindowReset(w: PlanWindow, now: number): boolean {
  return w.resetsAt !== undefined && w.resetsAt <= now;
}

/**
 * The plan limits to show: the latest reading from any machine, and readings that look like
 * another account (a window still open that resets at another time). Older readings of the same
 * account are left out: its usage only grows until a window resets.
 */
export function planReadings(machines: Record<string, Machine>, now: number): { latest?: PlanReading; others: PlanReading[] } {
  const all = Object.values(machines)
    .flatMap((m) => (m.limits ? [{ machine: m, limits: m.limits }] : []))
    .sort((a, b) => b.limits.at - a.limits.at);
  const [latest, ...rest] = all;
  if (!latest) return { others: [] };
  const near = (x?: number, y?: number) => x !== undefined && y !== undefined && Math.abs(x - y) <= 10 * 60_000;
  const sameAccount = (a: PlanLimits, b: PlanLimits) => near(a.fiveHour?.resetsAt, b.fiveHour?.resetsAt) || near(a.sevenDay?.resetsAt, b.sevenDay?.resetsAt);
  const open = (l: PlanLimits) => [l.fiveHour, l.sevenDay].some((w) => w?.resetsAt !== undefined && w.resetsAt > now);
  return { latest, others: rest.filter((r) => open(r.limits) && !sameAccount(r.limits, latest.limits)) };
}

export function prForBranch(repoId: string | undefined, branch: string | undefined, prs: Record<string, PullRequest>): PullRequest | undefined {
  if (!repoId || !branch) return undefined;
  // its open PR; else the one merged or closed most recently
  let best: PullRequest | undefined;
  const when = (p: PullRequest) => p.mergedAt ?? p.closedAt ?? p.updatedAt ?? 0;
  for (const pr of Object.values(prs)) {
    if (pr.repoId !== repoId || pr.headRefName !== branch) continue;
    if (pr.state === 'OPEN') return pr;
    if (!best || when(pr) > when(best)) best = pr;
  }
  return best;
  return undefined;
}

/** Issues worked on by live / recent sessions on more than one machine, or by several live sessions. */
export function issueConflicts(st: Pick<Store, 'sessions' | 'issues' | 'settings' | 'now'>): Map<string, SessionView[]> {
  const by = new Map<string, SessionView[]>();
  for (const s of Object.values(st.sessions)) {
    if (s.presence === 'ended' && st.now - (s.lastActivityAt ?? 0) > 12 * 3600_000) continue;
    if (s.meta.hidden) continue;
    const si = sessionIssue(s, st.issues);
    if (!si || (!si.confirmed && si.source !== 'pr' && si.source !== 'branch')) continue;
    const id = issueId(si.key);
    by.set(id, [...(by.get(id) ?? []), s]);
  }
  const out = new Map<string, SessionView[]>();
  for (const [id, list] of by) {
    const machines = new Set(list.map((s) => s.machineId));
    const live = list.filter((s) => s.presence === 'live');
    if (machines.size > 1 || live.length > 1) out.set(id, list);
  }
  return out;
}

// ───────────────────────────── tree ─────────────────────────────

export interface WtGroup {
  wt: WorktreeInfo;
  sessions: SessionView[];
  past: SessionView[];
  pr?: PullRequest;
  activeAt: number;
  /** archived by the user (shown while one of its sessions runs, or when archived items are shown) */
  archived?: boolean;
}

export interface RepoGroup {
  key: string;
  repo: Repo;
  machineId: string;
  groups: WtGroup[];
  hidden: WorktreeInfo[];
  live: number;
}

export interface FolderGroup {
  key: string;
  cwd: string;
  sessions: SessionView[];
  past: SessionView[];
}

export interface Lane {
  machine: Machine;
  repos: RepoGroup[];
  folders: FolderGroup[];
  /** archived: archived worktrees and sessions on this machine (each worktree once) */
  counts: { working: number; waiting: number; live: number; interrupted: number; archived: number };
}

const presenceRank = { live: 0, interrupted: 1, ended: 2 } as const;

function sortSessions(list: SessionView[]): SessionView[] {
  return list.sort(
    (a, b) =>
      presenceRank[a.presence] - presenceRank[b.presence] ||
      (a.presence === 'live' ? (a.startedAt ?? 0) - (b.startedAt ?? 0) : (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)),
  );
}

export function buildLanes(st: Pick<Store, 'machines' | 'repos' | 'worktrees' | 'sessions' | 'prs' | 'settings' | 'now' | 'expandedRepos' | 'hub'> & { showArchived?: Record<string, boolean> }): Lane[] {
  const { settings, now } = st;
  const lanes: Lane[] = [];
  const machines = Object.values(st.machines).sort(
    (a, b) => Number(b.isHub) - Number(a.isHub) || Number(b.online) - Number(a.online) || a.label.localeCompare(b.label),
  );
  const allSessions = Object.values(st.sessions);
  const archivedWt = new Set(settings.archivedWorktrees ?? []);
  // worktrees that have been on the map stay, with their earlier sessions, until archived
  const kept = new Set(settings.keptWorktrees ?? []);
  /** the user's arrangement first (what is not in it keeps its default place after) */
  const ranked = <T,>(list: T[], key: string, idOf: (t: T) => string): T[] => {
    const order = settings.order?.[key];
    if (!order?.length) return list;
    const at = new Map(order.map((id, i) => [id, i]));
    return list.sort((a, b) => (at.get(idOf(a)) ?? Number.MAX_SAFE_INTEGER) - (at.get(idOf(b)) ?? Number.MAX_SAFE_INTEGER));
  };
  for (const machine of machines) {
    const mine = allSessions.filter((s) => s.machineId === machine.id);
    // archived items: shown per machine, on request
    const showArchived = !!st.showArchived?.[machine.id];
    const counts = { working: 0, waiting: 0, live: 0, interrupted: 0, archived: 0 };
    for (const wt of Object.values(st.worktrees)) if (wt.machineId === machine.id && wt.exists && archivedWt.has(wt.id)) counts.archived++;
    for (const s of mine) {
      if (s.meta.hidden) counts.archived++;
      if (s.machineOffline) continue;
      if (s.presence === 'live') {
        counts.live++;
        if (s.activity === 'working') counts.working++;
        if (s.activity === 'waiting') counts.waiting++;
      } else if (s.presence === 'interrupted' && visibleOnMap(s, settings, now)) counts.interrupted++;
    }
    const byWt = new Map<string, { visible: SessionView[]; past: SessionView[] }>();
    const byFolder = new Map<string, { visible: SessionView[]; past: SessionView[] }>();
    for (const s of mine) {
      // archived sessions: only when archived items are shown
      if (s.meta.hidden && !showArchived) continue;
      const vis = s.meta.hidden ? visibleOnMap({ ...s, meta: { ...s.meta, hidden: false } }, settings, now) : visibleOnMap(s, settings, now);
      if (!vis && (isHeadless(s) && settings.hideHeadless)) continue;
      const bucketMap = s.worktreeId && st.worktrees[s.worktreeId] ? byWt : byFolder;
      const k = s.worktreeId && st.worktrees[s.worktreeId] ? s.worktreeId : s.cwd.toLowerCase();
      let b = bucketMap.get(k);
      if (!b) bucketMap.set(k, (b = { visible: [], past: [] }));
      (vis ? b.visible : b.past).push(s);
    }
    const repoMap = new Map<string, RepoGroup>();
    for (const [wtId, b] of byWt) {
      const wt = st.worktrees[wtId]!;
      const repo = st.repos[wt.repoId];
      if (!repo) continue;
      const key = `${machine.id}|${repo.id}`;
      let rg = repoMap.get(key);
      if (!rg) repoMap.set(key, (rg = { key, repo, machineId: machine.id, groups: [], hidden: [], live: 0 }));
      const expanded = !!st.expandedRepos[key];
      if (!b.visible.length && !expanded && !(kept.has(wtId) && wt.exists)) continue;
      const archived = archivedWt.has(wtId);
      // an archived worktree stays off the map, unless one of its sessions is running
      if (archived && !showArchived && !b.visible.some((s) => s.presence === 'live')) continue;
      ranked(sortSessions(b.visible), `s:${wtId}`, (s) => s.key);
      sortSessions(b.past);
      rg.live += b.visible.filter((s) => s.presence === 'live').length;
      rg.groups.push({
        wt,
        sessions: b.visible,
        past: b.past,
        pr: prForBranch(repo.id, wt.branch, st.prs),
        activeAt: Math.max(0, ...b.visible.map((s) => s.lastActivityAt ?? 0)),
        archived: archived || undefined,
      });
    }
    // worktrees without visible sessions: kept ones stay, the rest are listed when the repo is expanded
    for (const wt of Object.values(st.worktrees)) {
      if (wt.machineId !== machine.id || !wt.exists) continue;
      if (archivedWt.has(wt.id) && !showArchived) continue;
      const key = `${machine.id}|${wt.repoId}`;
      let rg = repoMap.get(key);
      if (!rg) {
        // a kept worktree with no sessions left anywhere in its repo brings the repo back with it
        const repo = kept.has(wt.id) ? st.repos[wt.repoId] : undefined;
        if (!repo) continue;
        repoMap.set(key, (rg = { key, repo, machineId: machine.id, groups: [], hidden: [], live: 0 }));
      }
      if (rg.groups.some((g) => g.wt.id === wt.id)) continue;
      if (st.expandedRepos[key] || kept.has(wt.id)) {
        rg.groups.push({ wt, sessions: [], past: byWt.get(wt.id)?.past ?? [], pr: prForBranch(wt.repoId, wt.branch, st.prs), activeAt: 0, archived: archivedWt.has(wt.id) || undefined });
      } else rg.hidden.push(wt);
    }
    const repos = [...repoMap.values()].filter((r) => r.groups.length);
    for (const r of repos) {
      r.groups.sort((a, b) => Number(b.wt.isMain) - Number(a.wt.isMain) || Number(b.wt.exists) - Number(a.wt.exists) || a.wt.path.localeCompare(b.wt.path));
      ranked(r.groups, `wt:${r.key}`, (g) => g.wt.id);
    }
    // the order the user arranged first; the rest: repos with live sessions, then by name
    const order = new Map((settings.repoOrder ?? []).map((id, i) => [id, i]));
    const rank = (r: RepoGroup) => order.get(r.repo.id) ?? Number.MAX_SAFE_INTEGER;
    repos.sort((a, b) => rank(a) - rank(b) || Number(b.live > 0) - Number(a.live > 0) || a.repo.name.localeCompare(b.repo.name));
    const folders: FolderGroup[] = [];
    for (const [k, b] of byFolder) {
      if (!b.visible.length) continue;
      folders.push({ key: `${machine.id}|${k}`, cwd: b.visible[0]!.cwd, sessions: sortSessions(b.visible), past: sortSessions(b.past) });
    }
    folders.sort((a, b) => a.cwd.localeCompare(b.cwd));
    lanes.push({ machine, repos, folders, counts });
  }
  return lanes;
}

export function worktreeLabel(wt: WorktreeInfo, repo?: Repo, home?: string): string {
  if (wt.isMain) return 'main checkout';
  const main = repo?.checkouts.find((c) => c.machineId === wt.machineId)?.mainPath;
  if (main) {
    const rel = relativeInside(main, wt.path);
    if (rel) return rel;
    // a sibling of the main checkout: C:\dev\app-worktree\42 → app-worktree/42
    const nextTo = relativeInside(dirName(main), wt.path);
    if (nextTo) return nextTo;
  }
  return shortPath(wt.path, home, 2);
}

export function folderName(p: string): string {
  return baseName(p);
}

export function repoFullName(repo: Repo | undefined): string {
  if (!repo) return '';
  return repo.github ? `${repo.github.owner}/${repo.github.name}` : repo.name;
}
