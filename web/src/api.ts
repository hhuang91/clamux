/** Actions: everything the UI asks the hub to do. Errors surface as toasts. */
import type { BranchList, ConversationPage } from '@shared/protocol';
import type { ClamuxMessage, HubSettings, IssueKey, RemoteAccessView, SessionLink, SessionMeta } from '@shared/types';
import { launchPrefs } from './lib/launchPrefs';
import { notifyEvent } from './lib/notify';
import { applyHubMessage, toast, useStore } from './store';
import { HubSocket } from './ws';

export const socket = new HubSocket(
  (msg) => {
    const ev = applyHubMessage(msg);
    if (ev) notifyEvent(ev);
  },
  (connected) => useStore.setState({ connected }),
);

async function act<T>(method: string, params: unknown, success?: string): Promise<T | undefined> {
  try {
    const r = await socket.call<T>(method, params);
    if (success) toast({ level: 'success', title: success }, 2600);
    return r;
  } catch (err) {
    toast({ level: 'error', title: 'That did not work', body: err instanceof Error ? err.message : String(err) }, 9000);
    return undefined;
  }
}

export interface StartParams {
  machineId: string;
  cwd?: string;
  subpath?: string;
  worktree?: { repoId: string; path: string; branch: string; base?: string; createBranch: boolean };
  /** claude --model / --effort (empty: Claude Code's defaults) */
  model?: string;
  effort?: string;
  /** claude --remote-control: also reachable from claude.ai and the Claude app */
  remoteControl?: boolean;
  /** claude --bg: a background session, without a terminal */
  background?: boolean;
  /** existing worktree: switch it to another branch (or a new one) before starting */
  worktreeId?: string;
  checkout?: { branch: string; create: boolean; base?: string };
  name?: string;
  label?: string;
  prompt?: string;
  issue?: IssueKey;
}

/**
 * Where a terminal opened: here (this PC, or another machine over ssh), or on that machine, which
 * is easy to miss when you sit here: say so, and how to change it.
 */
function opened(machineId: string | undefined, what: string): void {
  const { machines, hub } = useStore.getState();
  const m = machineId ? machines[machineId] : undefined;
  // a browser on another computer (remote access, LAN): it opened on one of the PCs, never here
  if (hub?.client && hub.client !== 'local') {
    const where = !m || m.isHub || m.ssh ? Object.values(machines).find((x) => x.isHub)?.label ?? 'the hub PC' : m.label;
    return toast({ level: 'info', title: `${what} on ${where}, not on this computer`, body: 'This dashboard runs on the hub PC: windows and terminals open on the PCs, not where you are browsing from.' }, 6000);
  }
  if (!m || m.isHub) return toast({ level: 'success', title: what }, 2600);
  if (m.ssh) return toast({ level: 'success', title: `${what}: here, over ssh to ${m.label}` }, 2600);
  toast({ level: 'info', title: `${what} on ${m.label}, not here`, body: `To get it on this PC, give ${m.label} an ssh target in Settings → Machines (README: More machines).` }, 8000);
}

/** What a start or resume did: in the background, in a terminal, or a terminal to trust the folder first. */
function started(background: boolean, trust: boolean | undefined, verb: string): void {
  if (trust) toast({ level: 'info', title: 'Trust this folder first', body: 'Claude Code asks once per folder, in the terminal that just opened; then the session goes on in the background.' }, 9000);
  else toast({ level: 'success', title: background ? `${verb} in the background` : `${verb} in a new terminal`, body: background ? 'Show opens it in a terminal.' : undefined }, 3200);
}

export const api = {
  ack: (key: string) => socket.call('session.ack', { key }).catch(() => undefined),
  terminal: async (key: string) => {
    const r = await act('session.terminal', { key });
    if (r) opened(useStore.getState().sessions[key]?.machineId, 'Opened a terminal in its folder');
    return r;
  },
  /** in the background unless asked otherwise (or turned off in the dialogs) */
  resume: async (key: string, opts: { force?: boolean; model?: string; effort?: string; remoteControl?: boolean; background?: boolean } = {}) => {
    const background = opts.background ?? launchPrefs().background;
    const r = await act<{ cwd: string; trust?: boolean }>('session.resume', { key, ...opts, background });
    if (r) started(background, r.trust, 'Resumed');
    return r;
  },
  /** a background session, in a terminal (leave it with Ctrl+Z; it keeps running) */
  show: async (key: string) => {
    const r = await act('session.show', { key });
    if (r) opened(useStore.getState().sessions[key]?.machineId, 'Opening it in a terminal');
    return r;
  },
  /** stop a background session; its conversation is kept */
  close: (key: string) => act('session.close', { key }, 'Closed, its conversation kept'),
  forget: (key: string) => act('session.forget', { key }),
  meta: (key: string, patch: Partial<SessionMeta>) => act('session.meta', { key, patch }),
  conversation: (key: string, opts: { limit?: number; before?: number } = {}) => socket.call<ConversationPage>('session.conversation', { key, limit: opts.limit ?? 80, ...(opts.before !== undefined ? { before: opts.before } : {}) }),
  artifactPreview: (key: string, path: string, head?: number) => socket.call('artifact.preview', head ? { key, path, head } : { key, path }),
  artifactOpen: (key: string, path: string) => act('artifact.open', { key, path }, 'Opening it on its machine'),
  wtTerminal: async (worktreeId: string, subpath?: string) => {
    const r = await act('worktree.terminal', { worktreeId, subpath });
    if (r) opened(useStore.getState().worktrees[worktreeId]?.machineId, 'Opened a terminal');
    return r;
  },
  branches: (worktreeId: string) => socket.call<BranchList>('worktree.branches', { worktreeId }),
  folder: (machineId: string, path: string) => act('folder.open', { machineId, path }),
  editor: (machineId: string, path: string) => act('editor.open', { machineId, path }, 'Opening the editor'),
  start: async (p: StartParams) => {
    const r = await act<{ key?: string; cwd: string; trust?: boolean }>('session.start', p);
    if (r) started(!!p.background, r.trust, 'Started');
    return r;
  },
  refreshGit: (machineId?: string, worktreeId?: string) => act('git.refresh', { machineId, worktreeId }),
  refreshGitHub: (repoId?: string) => act('github.refresh', { repoId }, repoId ? undefined : 'GitHub refreshed'),
  lookupIssue: (repoId: string, number: number) => socket.call('issue.lookup', { repoId, number }),
  link: (a: string, b: string, note?: string) => act<SessionLink>('link.create', { a, b, note }),
  unlink: (id: string) => act('link.delete', { id }),
  message: (to: string, text: string) => act<ClamuxMessage>('message.send', { to, text }),
  cancelMessage: (id: string) => act<ClamuxMessage>('message.cancel', { id }),
  connect: (a: string, b: string, note?: string) => act<SessionLink>('connect', { a, b, note }, 'Connected: both sessions got an introduction'),
  settings: (patch: Partial<HubSettings>) => act<HubSettings>('settings.update', { patch }),
  machine: (machineId: string, patch: { label?: string; hue?: number; ssh?: string }) => act('machine.update', { machineId, ...patch }),
  forgetMachine: (machineId: string) => act('machine.forget', { machineId }),
  remote: {
    update: (patch: { enabled?: boolean; tailcatPath?: string }) => act<RemoteAccessView>('remote.update', patch),
    addDevice: (key: string, name: string) => act<RemoteAccessView>('remote.device.add', { key, name }, 'Computer added: it can connect now'),
    removeDevice: (key: string) => act<RemoteAccessView>('remote.device.remove', { key }, 'Computer removed: it cannot connect any more'),
    newAddress: () => act<RemoteAccessView>('remote.newAddress', {}, 'New address: the old command no longer works'),
  },
};
