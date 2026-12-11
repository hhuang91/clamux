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

/** Machine details that change while the agent runs. */
export type MachinePatch = Partial<Pick<MachineInfo, 'limits' | 'statusLine' | 'statusLineScript'>>;

export type AgentEvent =
  | { type: 'machine'; patch: MachinePatch }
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
  'session.resume': { sessionId: string; cwd?: string; title?: string; model?: string; effort?: string; remoteControl?: boolean; background?: boolean };
  'session.start': { cwd: string; sessionId: string; name?: string; prompt?: string; title?: string; model?: string; effort?: string; remoteControl?: boolean; background?: boolean };
  /** open a background session in a terminal (claude attach) */
  'session.show': { sessionId: string; title?: string };
  /** stop a background session (claude stop); its conversation stays */
  'session.close': { sessionId: string };
  /** on the hub PC: a terminal that opens another machine's background session over ssh */
  'ssh.attach': { target: string; bgId: string; platform?: string; claudePath?: string; title?: string };
  /** on the hub PC: a terminal in a folder of another machine, over ssh */
  'ssh.shell': { target: string; cwd: string; platform?: string; pwsh?: boolean; title?: string };
  'folder.open': { path: string };
  'editor.open': { path: string };
  'worktree.create': { repoId: string; path: string; branch: string; base?: string; createBranch: boolean };
  /** the newest `limit` items, or those before the byte offset `before` */
  'session.conversation': { sessionId: string; limit?: number; before?: number };
  'git.refresh': { worktreeId?: string };
  'mailbox.deliver': { sessionId: string; messageId: string; text: string };
  /** local branches (with the worktree each is checked out in) and remote branches */
  'git.branches': { path: string };
  /** switch an existing worktree to another branch, or to a new one */
  'worktree.checkout': { path: string; branch: string; create: boolean; base?: string };
  /** take a queued message back: removed, already delivered, or not there */
  'mailbox.cancel': { sessionId: string; messageId: string };
  /** head: only the first bytes of a text file (thumbnails) */
  'artifact.preview': { sessionId: string; path: string; head?: number };
  'artifact.open': { sessionId: string; path: string };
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
  /** clamux: a message delivered through clamux; artifact: files shared with the user; plan: a plan for review */
  kind: 'user' | 'assistant' | 'tool' | 'system' | 'clamux' | 'artifact' | 'plan';
  text: string;
  at?: number;
  toolName?: string;
  isError?: boolean;
  /** clamux: who sent it ("the user, sent from the clamux dashboard" or a session) */
  from?: string;
  /** artifact: the files that were shared */
  files?: string[];
  /** byte offset of the transcript line it came from (several items can share one) */
  pos?: number;
}

/** Branches of a repo, seen from one of its worktrees. */
export interface BranchList {
  current?: string;
  /** newest commit first; `worktree`: the worktree that has it checked out */
  local: { name: string; worktree?: string; at?: number }[];
  /** remote-tracking branches, e.g. origin/feature-x */
  remote: string[];
}

/** A slice of a conversation, newest last. */
export interface ConversationPage {
  items: ConversationItem[];
  /** byte offset where this slice starts: ask for `before: start` to get the one before it */
  start?: number;
  /** there is earlier conversation */
  more: boolean;
}

/** What the agent returns when the UI previews an artifact file. */
export type ArtifactPreview =
  | { type: 'image'; mime: string; data: string; size: number }
  | { type: 'text'; text: string; truncated: boolean; size: number }
  | { type: 'none'; size: number; reason: string };
