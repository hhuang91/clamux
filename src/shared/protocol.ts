import type { MachineInfo, RepoInfo, SessionInfo, WorktreeInfo, UiState, UiPatch, UiEvent, PendingNotice } from './types.js';

export const PROTOCOL_VERSION = 1;

export const DEFAULT_HUB_PORT = 7370;
export const DEFAULT_AGENT_PORT = 7371;

// ───────────────────────────── RPC ─────────────────────────────

export interface RpcCall {
  t: 'call';
  id: number;
  method: string;
  params?: unknown;
}

export interface RpcReply {
  t: 'reply';
  id: number;
  ok: boolean;
  data?: unknown;
  error?: string;
}

// ───────────────────────────── agent <-> hub ─────────────────────────────

export interface AgentEntities {
  sessions: SessionInfo[];
  repos: RepoInfo[];
  worktrees: WorktreeInfo[];
}

export type AgentCollection = keyof AgentEntities;

export interface AgentHello {
  t: 'hello';
  protocol: number;
  machine: MachineInfo;
}

export interface AgentSnapshot extends AgentEntities {
  t: 'snapshot';
}

export interface AgentDelta {
  t: 'delta';
  upsert: Partial<AgentEntities>;
  remove: Partial<Record<AgentCollection, string[]>>;
}

export type AgentEvent =
  | { type: 'hook'; sessionKey: string; event: string; notice?: PendingNotice; at: number; detail?: string }
  | { type: 'send'; fromKey: string; to: string; text: string; at: number };

export interface AgentEventMsg {
  t: 'event';
  event: AgentEvent;
}

export type AgentToHub = AgentHello | AgentSnapshot | AgentDelta | AgentEventMsg | RpcReply;

export interface HubWelcome {
  t: 'welcome';
  hubVersion: string;
  hubMachineId: string;
}

export interface HubReject {
  t: 'reject';
  reason: string;
}

export type HubToAgent = HubWelcome | HubReject | RpcCall;

/** Methods the hub can call on an agent. */
export interface AgentMethods {
  'terminal.open': { cwd: string; title?: string };
  'session.resume': { sessionId: string; cwd?: string; title?: string };
  'session.start': { cwd: string; sessionId: string; name?: string; prompt?: string; title?: string };
  'folder.open': { path: string };
  'editor.open': { path: string };
  'worktree.create': { repoId: string; path: string; branch: string; base?: string; createBranch: boolean };
  'session.conversation': { sessionId: string; limit?: number };
  'git.refresh': { worktreeId?: string };
  'mailbox.deliver': { sessionId: string; messageId: string; text: string };
  'peers.update': { peers: PeerInfo[] };
}

/** What a session sees when it lists its clamux peers. */
export interface PeerInfo {
  handle: string;
  key: string;
  machine: string;
  title: string;
  repo?: string;
  branch?: string;
  cwd: string;
  status: string;
  peerName?: string;
  issue?: string;
}

// ───────────────────────────── hub <-> UI ─────────────────────────────

export type HubToUi =
  | { t: 'state'; state: UiState }
  | { t: 'patch'; patch: UiPatch }
  | { t: 'event'; event: UiEvent }
  | RpcReply;

export type UiToHub = RpcCall;

// ───────────────────────────── conversation preview ─────────────────────────────

export interface ConversationItem {
  kind: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  at?: number;
  toolName?: string;
  isError?: boolean;
}
