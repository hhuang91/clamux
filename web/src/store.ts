import { create } from 'zustand';
import type { HubToUi } from '@shared/protocol';
import type {
  ClamuxMessage,
  CollectionName,
  GitHubStatus,
  HubInfo,
  HubSettings,
  Issue,
  IssueKey,
  Machine,
  PullRequest,
  RemoteAccessView,
  Repo,
  SessionLink,
  SessionView,
  UiEvent,
  WorktreeInfo,
} from '@shared/types';
import { DEFAULT_SETTINGS } from '@shared/types';

export type View = 'map' | 'issues' | 'sessions';

export interface NewSessionPreset {
  machineId?: string;
  repoId?: string;
  worktreeId?: string;
  cwd?: string;
  subpath?: string;
  issue?: IssueKey;
}

export type Dialog =
  | { kind: 'new-session'; preset?: NewSessionPreset }
  | { kind: 'connect'; from: string; to?: string }
  | { kind: 'link-issue'; key: string }
  | { kind: 'resume'; key: string }
  | { kind: 'add-machine' }
  | { kind: 'remote-access' }
  | { kind: 'settings' }
  | null;

export interface Toast {
  id: number;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  body?: string;
  sessionKey?: string;
  attention?: UiEvent['attention'];
}

type Records = {
  machines: Record<string, Machine>;
  repos: Record<string, Repo>;
  worktrees: Record<string, WorktreeInfo>;
  sessions: Record<string, SessionView>;
  issues: Record<string, Issue>;
  prs: Record<string, PullRequest>;
  links: Record<string, SessionLink>;
  messages: Record<string, ClamuxMessage>;
};

export interface Store extends Records {
  connected: boolean;
  loaded: boolean;
  hub?: HubInfo;
  remote?: RemoteAccessView;
  settings: HubSettings;
  github: GitHubStatus;

  view: View;
  selected?: string;
  hovered?: string;
  railOpen: boolean;
  paletteOpen: boolean;
  dialog: Dialog;
  toasts: Toast[];
  expandedRepos: Record<string, boolean>;
  expandedPast: Record<string, boolean>;
  collapsedGroups: Record<string, boolean>;
  /** Machine lanes folded on the map. */
  collapsedLanes: Record<string, boolean>;
  /** A request to bring a machine's lane into view (from the machine bar or the side panel). */
  laneFocus?: { id: string; at: number };
  /** Issues view: show only this repo (undefined = all repos). */
  issuesRepo?: string;
  /** Issues view: repo sections folded. */
  collapsedIssueRepos: Record<string, boolean>;
  /** Issues view: quick filters per repo. */
  issueFilters: Record<string, IssueFilter>;
  /** Which session the chat window shows. */
  chatWith?: string;
  /** Unsent chat text per session (kept when the chat closes, and across reloads). */
  drafts: Record<string, string>;
  /** There is an earlier place in this tab to go back to. */
  canGoBack: boolean;
  /** Machines whose archived worktrees and sessions the map also shows (dimmed). */
  showArchived: Record<string, boolean>;
  now: number;
}

export interface IssueFilter {
  /** login, '' = any, '-' = unassigned */
  assignee?: string;
  /** milestone title, '' = any, '-' = no milestone */
  milestone?: string;
  label?: string;
}

const COLLS: CollectionName[] = ['machines', 'repos', 'worktrees', 'sessions', 'issues', 'prs', 'links', 'messages'];

function idOf(item: unknown): string {
  const o = item as { key?: string; id?: string };
  return o.key ?? o.id ?? '';
}

function toRecord<T>(list: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const it of list) out[idOf(it)] = it;
  return out;
}

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('clamux.ui') ?? '{}') as Partial<
      Pick<Store, 'view' | 'railOpen' | 'expandedRepos' | 'collapsedGroups' | 'collapsedLanes' | 'collapsedIssueRepos' | 'showArchived'>
    >;
  } catch {
    return {};
  }
})();

export const useStore = create<Store>(() => ({
  machines: {},
  repos: {},
  worktrees: {},
  sessions: {},
  issues: {},
  prs: {},
  links: {},
  messages: {},
  connected: false,
  loaded: false,
  settings: DEFAULT_SETTINGS,
  github: { available: false },
  view: saved.view ?? 'map',
  railOpen: saved.railOpen ?? window.innerWidth > 860,
  paletteOpen: false,
  dialog: null,
  toasts: [],
  expandedRepos: saved.expandedRepos ?? {},
  expandedPast: {},
  collapsedGroups: saved.collapsedGroups ?? {},
  collapsedLanes: saved.collapsedLanes ?? {},
  collapsedIssueRepos: saved.collapsedIssueRepos ?? {},
  issueFilters: {},
  drafts: loadDrafts(),
  canGoBack: false,
  // (an older version saved one switch for all machines: start with all hidden)
  showArchived: saved.showArchived && typeof saved.showArchived === 'object' ? saved.showArchived : {},
  now: Date.now(),
}));

function loadDrafts(): Record<string, string> {
  try {
    const d = JSON.parse(localStorage.getItem('clamux.drafts') ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(d).filter((e): e is [string, string] => typeof e[1] === 'string' && !!e[1]));
  } catch {
    return {};
  }
}

let draftTimer: ReturnType<typeof setTimeout> | undefined;
useStore.subscribe((s, prev) => {
  if (s.drafts === prev.drafts) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => localStorage.setItem('clamux.drafts', JSON.stringify(useStore.getState().drafts)), 300);
});

useStore.subscribe((s, prev) => {
  if (
    s.view !== prev.view ||
    s.railOpen !== prev.railOpen ||
    s.expandedRepos !== prev.expandedRepos ||
    s.collapsedGroups !== prev.collapsedGroups ||
    s.collapsedLanes !== prev.collapsedLanes ||
    s.collapsedIssueRepos !== prev.collapsedIssueRepos ||
    s.showArchived !== prev.showArchived
  ) {
    localStorage.setItem(
      'clamux.ui',
      JSON.stringify({
        view: s.view,
        railOpen: s.railOpen,
        expandedRepos: s.expandedRepos,
        collapsedGroups: s.collapsedGroups,
        collapsedLanes: s.collapsedLanes,
        collapsedIssueRepos: s.collapsedIssueRepos,
        showArchived: s.showArchived,
      }),
    );
  }
});

setInterval(() => useStore.setState({ now: Date.now() }), 5000);

export function applyHubMessage(msg: HubToUi): UiEvent | undefined {
  if (msg.t === 'state') {
    const st = msg.state;
    useStore.setState({
      loaded: true,
      hub: st.hub,
      remote: st.remote,
      settings: st.settings,
      github: st.github,
      machines: toRecord(st.machines),
      repos: toRecord(st.repos),
      worktrees: toRecord(st.worktrees),
      sessions: toRecord(st.sessions),
      issues: toRecord(st.issues),
      prs: toRecord(st.prs),
      links: toRecord(st.links),
      messages: toRecord(st.messages),
    });
    return undefined;
  }
  if (msg.t === 'patch') {
    const p = msg.patch;
    useStore.setState((state) => {
      const next: Partial<Store> = {};
      for (const coll of COLLS) {
        const up = p.upsert?.[coll] as unknown[] | undefined;
        const rm = p.remove?.[coll];
        if (!up?.length && !rm?.length) continue;
        const rec = { ...(state[coll] as Record<string, unknown>) };
        for (const item of up ?? []) rec[idOf(item)] = item;
        for (const id of rm ?? []) delete rec[id];
        (next as Record<string, unknown>)[coll] = rec;
      }
      if (p.settings) next.settings = p.settings;
      if (p.github) next.github = p.github;
      if (p.hub) next.hub = p.hub;
      if (p.remote) next.remote = p.remote;
      return next;
    });
    return undefined;
  }
  if (msg.t === 'event') return msg.event;
  return undefined;
}

let toastId = 1;
export function toast(t: Omit<Toast, 'id'>, ttlMs = 6000): void {
  const id = toastId++;
  useStore.setState((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }));
  if (ttlMs > 0) setTimeout(() => dismissToast(id), ttlMs);
}

export function dismissToast(id: number): void {
  useStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export const ui = {
  select: (key?: string) => useStore.setState({ selected: key }),
  hover: (key?: string) => useStore.setState({ hovered: key }),
  setView: (view: View) => useStore.setState({ view }),
  toggleRail: () => useStore.setState((s) => ({ railOpen: !s.railOpen })),
  openPalette: (open = true) => useStore.setState({ paletteOpen: open }),
  open: (dialog: Dialog) => useStore.setState({ dialog }),
  close: () => useStore.setState({ dialog: null }),
  toggleRepo: (key: string) => useStore.setState((s) => ({ expandedRepos: { ...s.expandedRepos, [key]: !s.expandedRepos[key] } })),
  togglePast: (key: string) => useStore.setState((s) => ({ expandedPast: { ...s.expandedPast, [key]: !s.expandedPast[key] } })),
  toggleGroup: (key: string) => useStore.setState((s) => ({ collapsedGroups: { ...s.collapsedGroups, [key]: !s.collapsedGroups[key] } })),
  toggleLane: (machineId: string) => useStore.setState((s) => ({ collapsedLanes: { ...s.collapsedLanes, [machineId]: !s.collapsedLanes[machineId] } })),
  /** Show the map scrolled to a machine's lane (expanding it if folded). */
  focusLane: (machineId: string) =>
    useStore.setState((s) => ({ view: 'map', collapsedLanes: { ...s.collapsedLanes, [machineId]: false }, laneFocus: { id: machineId, at: Date.now() } })),
  /** Issues view, showing one repo (unfolded), or every repo when repoId is undefined. */
  openIssues: (repoId?: string) =>
    useStore.setState((s) => ({
      view: 'issues',
      issuesRepo: repoId,
      collapsedIssueRepos: repoId ? { ...s.collapsedIssueRepos, [repoId]: false } : s.collapsedIssueRepos,
    })),
  toggleIssueRepo: (repoId: string) => useStore.setState((s) => ({ collapsedIssueRepos: { ...s.collapsedIssueRepos, [repoId]: !s.collapsedIssueRepos[repoId] } })),
  setIssueFilter: (repoId: string, patch: IssueFilter) => useStore.setState((s) => ({ issueFilters: { ...s.issueFilters, [repoId]: { ...s.issueFilters[repoId], ...patch } } })),
  openChat: (key: string) => useStore.setState({ chatWith: key }),
  toggleArchived: (machineId: string) =>
    useStore.setState((s) => {
      const showArchived = { ...s.showArchived };
      if (showArchived[machineId]) delete showArchived[machineId];
      else showArchived[machineId] = true;
      return { showArchived };
    }),
  setDraft: (key: string, text: string) =>
    useStore.setState((s) => {
      const drafts = { ...s.drafts };
      if (text) drafts[key] = text;
      else delete drafts[key];
      return { drafts };
    }),
  closeChat: () => useStore.setState({ chatWith: undefined }),
};

// ───── deep links: #map | #issues | #sessions, plus &s=<session key>, &repo=<repo id>, &chat=<session key> ─────
function readHash(): { view?: View; selected?: string; repo?: string; chat?: string } {
  const h = new URLSearchParams(location.hash.replace(/^#/, '').replace(/^(map|issues|sessions)&?/, (m, v: string) => `view=${v}&`));
  const view = h.get('view') as View | null;
  return {
    view: view && ['map', 'issues', 'sessions'].includes(view) ? view : undefined,
    selected: h.get('s') ?? undefined,
    repo: h.get('repo') ?? undefined,
    chat: h.get('chat') ?? undefined,
  };
}

function applyHash(h: ReturnType<typeof readHash>, initialLoad: boolean): void {
  useStore.setState({
    ...(h.view ? { view: h.view } : {}),
    ...(initialLoad && !h.selected ? {} : { selected: h.selected }),
    ...(h.view === 'issues' ? { issuesRepo: h.repo } : {}),
    ...(initialLoad && !h.chat ? {} : { chatWith: h.chat }),
  });
}

applyHash(readHash(), true);
window.addEventListener('hashchange', () => applyHash(readHash(), false));

// Each place (view, open session, issues repo, chat) is a history entry, so Back returns to where
// you were. history.state.clamux numbers the entries this tab made, to know when Back stays in clamux.
let navIndex = (history.state as { clamux?: number } | null)?.clamux ?? 0;
useStore.setState({ canGoBack: navIndex > 0 });
window.addEventListener('popstate', (e) => {
  navIndex = (e.state as { clamux?: number } | null)?.clamux ?? 0;
  useStore.setState({ canGoBack: navIndex > 0 });
  applyHash(readHash(), false);
});

useStore.subscribe((s, prev) => {
  if (s.view === prev.view && s.selected === prev.selected && s.issuesRepo === prev.issuesRepo && s.chatWith === prev.chatWith) return;
  const parts: string[] = [s.view];
  if (s.selected) parts.push(`s=${encodeURIComponent(s.selected)}`);
  if (s.view === 'issues' && s.issuesRepo) parts.push(`repo=${encodeURIComponent(s.issuesRepo)}`);
  if (s.chatWith) parts.push(`chat=${encodeURIComponent(s.chatWith)}`);
  const hash = `#${parts.join('&')}`;
  if (location.hash === hash) return;
  navIndex++;
  history.pushState({ clamux: navIndex }, '', hash);
  useStore.setState({ canGoBack: true });
});
