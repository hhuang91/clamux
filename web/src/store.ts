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
  | { kind: 'message'; to: string }
  | { kind: 'link-issue'; key: string }
  | { kind: 'add-machine' }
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
  now: number;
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
    return JSON.parse(localStorage.getItem('clamux.ui') ?? '{}') as Partial<Pick<Store, 'view' | 'railOpen' | 'expandedRepos' | 'collapsedGroups' | 'collapsedLanes'>>;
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
  now: Date.now(),
}));

useStore.subscribe((s, prev) => {
  if (
    s.view !== prev.view ||
    s.railOpen !== prev.railOpen ||
    s.expandedRepos !== prev.expandedRepos ||
    s.collapsedGroups !== prev.collapsedGroups ||
    s.collapsedLanes !== prev.collapsedLanes
  ) {
    localStorage.setItem(
      'clamux.ui',
      JSON.stringify({ view: s.view, railOpen: s.railOpen, expandedRepos: s.expandedRepos, collapsedGroups: s.collapsedGroups, collapsedLanes: s.collapsedLanes }),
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
};

// ───────────── deep links: #map | #issues | #sessions, plus &s=<session key> ─────────────
function readHash(): { view?: View; selected?: string } {
  const h = new URLSearchParams(location.hash.replace(/^#/, '').replace(/^(map|issues|sessions)&?/, (m, v: string) => `view=${v}&`));
  const view = h.get('view') as View | null;
  return { view: view && ['map', 'issues', 'sessions'].includes(view) ? view : undefined, selected: h.get('s') ?? undefined };
}

const initial = readHash();
if (initial.view || initial.selected) useStore.setState({ ...(initial.view ? { view: initial.view } : {}), ...(initial.selected ? { selected: initial.selected } : {}) });

window.addEventListener('hashchange', () => {
  const h = readHash();
  useStore.setState({ ...(h.view ? { view: h.view } : {}), selected: h.selected });
});

useStore.subscribe((s, prev) => {
  if (s.view === prev.view && s.selected === prev.selected) return;
  const hash = `#${s.view}${s.selected ? `&s=${encodeURIComponent(s.selected)}` : ''}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
});
