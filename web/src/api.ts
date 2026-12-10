/** Actions: everything the UI asks the hub to do. Errors surface as toasts. */
import type { BranchList, ConversationPage } from '@shared/protocol';
import type { ClamuxMessage, HubSettings, IssueKey, SessionLink, SessionMeta } from '@shared/types';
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
  /** existing worktree: switch it to another branch (or a new one) before starting */
  worktreeId?: string;
  checkout?: { branch: string; create: boolean; base?: string };
  name?: string;
  label?: string;
  prompt?: string;
  issue?: IssueKey;
}

export const api = {
  ack: (key: string) => socket.call('session.ack', { key }).catch(() => undefined),
  terminal: (key: string) => act('session.terminal', { key }, 'Opened a terminal in the session folder'),
  resume: (key: string, opts: { force?: boolean; model?: string; effort?: string; remoteControl?: boolean } = {}) => act<{ cwd: string }>('session.resume', { key, ...opts }, 'Resuming in a new terminal'),
  forget: (key: string) => act('session.forget', { key }),
  meta: (key: string, patch: Partial<SessionMeta>) => act('session.meta', { key, patch }),
  conversation: (key: string, opts: { limit?: number; before?: number } = {}) => socket.call<ConversationPage>('session.conversation', { key, limit: opts.limit ?? 80, ...(opts.before !== undefined ? { before: opts.before } : {}) }),
  artifactPreview: (key: string, path: string, head?: number) => socket.call('artifact.preview', head ? { key, path, head } : { key, path }),
  artifactOpen: (key: string, path: string) => act('artifact.open', { key, path }, 'Opening it on its machine'),
  wtTerminal: (worktreeId: string, subpath?: string) => act('worktree.terminal', { worktreeId, subpath }, 'Opened a terminal'),
  branches: (worktreeId: string) => socket.call<BranchList>('worktree.branches', { worktreeId }),
  folder: (machineId: string, path: string) => act('folder.open', { machineId, path }),
  editor: (machineId: string, path: string) => act('editor.open', { machineId, path }, 'Opening the editor'),
  start: (p: StartParams) => act<{ key: string; cwd: string }>('session.start', p, 'Starting a new Claude session'),
  refreshGit: (machineId?: string, worktreeId?: string) => act('git.refresh', { machineId, worktreeId }),
  refreshGitHub: (repoId?: string) => act('github.refresh', { repoId }, repoId ? undefined : 'GitHub refreshed'),
  lookupIssue: (repoId: string, number: number) => socket.call('issue.lookup', { repoId, number }),
  link: (a: string, b: string, note?: string) => act<SessionLink>('link.create', { a, b, note }),
  unlink: (id: string) => act('link.delete', { id }),
  message: (to: string, text: string) => act<ClamuxMessage>('message.send', { to, text }),
  cancelMessage: (id: string) => act<ClamuxMessage>('message.cancel', { id }),
  connect: (a: string, b: string, note?: string) => act<SessionLink>('connect', { a, b, note }, 'Connected: both sessions got an introduction'),
  settings: (patch: Partial<HubSettings>) => act<HubSettings>('settings.update', { patch }),
  machine: (machineId: string, patch: { label?: string; hue?: number }) => act('machine.update', { machineId, ...patch }),
  forgetMachine: (machineId: string) => act('machine.forget', { machineId }),
};
