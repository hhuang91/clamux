/**
 * Shared data model for clamux.
 *
 * Agents (one per machine) produce MachineInfo, RepoInfo, WorktreeInfo and SessionInfo.
 * The hub merges them, adds its own persisted metadata (labels, issue links, acks,
 * session links) plus GitHub data, and streams the result to the UI.
 *
 * All timestamps are epoch milliseconds.
 */

export type Platform = 'win32' | 'darwin' | 'linux' | (string & {});

// ───────────────────────────── machines ─────────────────────────────

export interface MachineCapabilities {
  git: boolean;
  gh: boolean;
  claude: boolean;
  /** Can open terminal windows / tabs (has a desktop). */
  terminal: boolean;
  /** Name of the terminal launcher that will be used, e.g. "wt", "Terminal.app". */
  terminalName?: string;
  /** VS Code (`code`) is on PATH. */
  editor: boolean;
}

export interface MachineInfo {
  /** Stable id, generated once and stored in ~/.clamux/config.json */
  id: string;
  hostname: string;
  /** User-facing label (defaults to hostname). */
  label: string;
  platform: Platform;
  user: string;
  homeDir: string;
  claudeDir: string;
  agentVersion: string;
  capabilities: MachineCapabilities;
  /** Port of the agent's localhost hook receiver. */
  hookPort?: number;
  /** The plan's usage limits, as clamux's status line last saved them on this machine. */
  limits?: PlanLimits;
  /** clamux's status line script on this machine (~/.clamux/statusline.mjs). */
  statusLineScript?: string;
  /** Whether Claude Code's user settings run it. */
  statusLine?: StatusLineSetup;
  /** Where its agent found claude (for ssh from the hub PC: no login shell needed). */
  claudePath?: string;
  /** Windows: PowerShell 7 is installed (a terminal over ssh starts it rather than Windows PowerShell). */
  pwsh?: boolean;
}

/** One usage window of a claude.ai plan (Pro, Max, Ultra), as Claude Code's status line reports it. */
export interface PlanWindow {
  /** Share of the window's limit used, 0-100. */
  usedPct: number;
  /** When the window resets (ms since epoch). */
  resetsAt?: number;
}

/** The plan's 5-hour and weekly limits (either may be absent), and when a session reported them. */
export interface PlanLimits {
  fiveHour?: PlanWindow;
  sevenDay?: PlanWindow;
  at: number;
}

/** clamux's status line in Claude Code's user settings: set up, another command there, or none. */
export type StatusLineSetup = 'clamux' | 'other' | 'none';

export interface Machine extends MachineInfo {
  online: boolean;
  /** This machine runs the hub (the command center). */
  isHub: boolean;
  /** How the hub PC reaches it with ssh (set in Settings): Show opens its background sessions on the hub PC. */
  ssh?: string;
  lastSeen: number;
  connectedAt?: number;
  address?: string;
  /** Accent color (hsl hue 0-360) used for lanes and cross-machine links. */
  hue: number;
}

// ───────────────────────────── git ─────────────────────────────

export interface GitHubRef {
  host: string;
  owner: string;
  name: string;
}

/** A repository clone as seen from one machine (its main checkout there). */
export interface RepoInfo {
  /** Unique per clone: `${machineId}|${commonDir}` */
  key: string;
  /**
   * Repo id, shared across machines when the repo has a remote:
   * "github.com/owner/name" (lower-cased). Repos without a remote get
   * "local:<machineId>:<commonDir>".
   */
  id: string;
  machineId: string;
  name: string;
  mainPath: string;
  commonDir: string;
  remoteUrl?: string;
  github?: GitHubRef;
  defaultBranch?: string;
}

export interface WorktreeStatus {
  /** Changed tracked files (staged or not). */
  changed: number;
  untracked: number;
  ahead: number;
  behind: number;
  upstream?: string;
  checkedAt: number;
}

export interface WorktreeInfo {
  /** `${machineId}|${normalized path}` */
  id: string;
  machineId: string;
  repoId: string;
  path: string;
  branch?: string;
  head?: string;
  isMain: boolean;
  detached?: boolean;
  locked?: boolean;
  prunable?: boolean;
  exists: boolean;
  status?: WorktreeStatus;
  lastCommit?: { sha: string; subject: string; at: number };
}

// ───────────────────────────── sessions ─────────────────────────────

/** live: a claude process is running it. interrupted: its process died without exiting (crash, forced reboot). ended: history. */
export type SessionPresence = 'live' | 'interrupted' | 'ended';
/** Only meaningful while live. waiting = blocked on a permission prompt or a question. */
export type SessionActivity = 'working' | 'waiting' | 'idle' | 'unknown';

export interface ToolActivity {
  id?: string;
  name: string;
  summary: string;
  at: number;
  done: boolean;
  isError?: boolean;
}

export interface TodoItem {
  content: string;
  status: string; // pending | in_progress | completed
  activeForm?: string;
}

export interface SentMessage {
  to: string;
  summary?: string;
  at: number;
}

/** Something a session made for the user: a shared file, a published page, a plan. */
export interface Artifact {
  kind: 'file' | 'link' | 'plan';
  /** file: path on the session's machine */
  path?: string;
  /** link: e.g. a published claude.ai artifact */
  url?: string;
  /** a caption, or a plan's first line */
  title?: string;
  at: number;
  /** SendUserFile, Write, link, ExitPlanMode */
  source: string;
}

export interface PendingNotice {
  kind: 'permission' | 'question' | 'idle' | 'error' | 'other';
  message: string;
  at: number;
}

export interface SessionInfo {
  /** `${machineId}|${sessionId}` */
  key: string;
  sessionId: string;
  machineId: string;
  presence: SessionPresence;
  activity: SessionActivity;
  pid?: number;
  /** Latest working directory. */
  cwd: string;
  /** Directory the session started in (owns the transcript folder). */
  originCwd?: string;
  cwdExists: boolean;
  transcriptPath?: string;
  transcriptBytes?: number;

  // where it works (resolved by the agent)
  repoId?: string;
  worktreeId?: string;
  /** cwd relative to the worktree root ('' when at the root). Monorepo sub-project. */
  subpath?: string;

  // naming
  /** Name other sessions use to reach it with SendMessage (from Claude Code's live registry). */
  peerName?: string;
  peerNameSource?: string;
  /** Name set with /rename or --name. */
  agentName?: string;
  /** Title Claude Code generates from the conversation. */
  aiTitle?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  lastPromptAt?: number;
  lastAssistantText?: string;
  lastAssistantAt?: number;
  awaySummary?: string;
  awaySummaryAt?: number;

  // time
  startedAt?: number;
  lastActivityAt?: number;
  statusSince?: number;
  turnEndedAt?: number;
  endedAt?: number;
  endReason?: string;

  // context
  gitBranch?: string;
  model?: string;
  permissionMode?: string;
  version?: string;
  entrypoint?: string;
  kind?: string;
  /**
   * A Claude Code background session (claude --bg): its short id, which claude attach / stop /
   * respawn take. Kept after it stops, so it can be shown (restarted) again.
   */
  bgId?: string;
  promptCount?: number;
  toolCount?: number;
  /** Counts come from part of a very large transcript, so they are lower bounds. */
  countsPartial?: boolean;
  /** Tokens in the context window as of the last model call. */
  contextTokens?: number;
  /** Prompt-cache TTL observed in the session's API usage (300 or 3600). */
  cacheTtlSec?: number;
  /** When the prompt cache goes cold if the session stays idle. */
  cacheExpiresAt?: number;
  lastTool?: ToolActivity;
  todos?: TodoItem[];
  sentMessages?: SentMessage[];
  /** Newest last: files shared with the user, published links, plans. */
  artifacts?: Artifact[];
  issueMentions?: number[];
  remote?: { bridgeSessionId?: string; url?: string };
  pendingNotice?: PendingNotice;
  subagentsActive?: number;
  /** Its turn ended but a background task still runs; Claude picks up again when it finishes. */
  background?: boolean;
  /** Token use of the session and its subagents, weighted by API list price (agents from 0.3). */
  usage?: SessionUsage;
  /** clamux hook events have been received for this session. */
  hooked?: boolean;
  /** The session can receive clamux messages right now (its mailbox hook is listening). */
  mailbox?: boolean;
  /** Live sessions: whether clamux messages can reach it, and why not (set by agents from v0.2). */
  plugin?: SessionPlugin;
  /** Set by the hub: the machine is offline, so this is the last known state. */
  machineOffline?: boolean;
}

export interface UsageWindow {
  /** USD at API list prices: a weight, not a bill */
  cost: number;
  tokens: number;
}

/** Usage over the last 5 hours and the last 7 days (rolling). */
export interface SessionUsage {
  h5: UsageWindow;
  d7: UsageWindow;
}

/**
 * The clamux plugin as seen from one live session.
 * listening: its mailbox hook waits, messages arrive right away.
 * waiting: the plugin runs in the session but its mailbox is not armed; it re-arms when a turn
 *   ends (or a prompt is sent), and queued messages go out then.
 * reload: the plugin was installed after the session started: /reload-plugins in it.
 * disabled / missing: the plugin is disabled / not installed on that machine.
 */
export interface SessionPlugin {
  state: 'listening' | 'waiting' | 'reload' | 'disabled' | 'missing';
  /** Plugin version the session's hooks run (none: hooks older than 0.2, or no hooks seen). */
  version?: string;
  /** Version installed in the machine's Claude Code. */
  installed?: string;
  /** Version this clamux ships (`clamux plugin install` installs it). */
  bundled?: string;
}

// ───────────────────────────── hub-side ─────────────────────────────

export interface IssueKey {
  repoId: string;
  number: number;
}

export interface SessionMeta {
  /** User label shown instead of the generated title. */
  label?: string;
  /** Confirmed GitHub issue. null = explicitly "no issue". */
  issue?: IssueKey | null;
  pinned?: boolean;
  hidden?: boolean;
  /** Last time the user looked at / acknowledged this session. */
  ackAt?: number;
  /** User dismissed the "interrupted" state. */
  dismissedAt?: number;
  notes?: string;
}

export type IssueSuggestionSource = 'pr' | 'branch' | 'folder' | 'prompt' | 'name';

export interface IssueSuggestion extends IssueKey {
  source: IssueSuggestionSource;
  /** 0..1 */
  confidence: number;
}

export interface SessionView extends SessionInfo {
  meta: SessionMeta;
  suggestions: IssueSuggestion[];
  /** clamux handle: short, stable address for clamux messaging. */
  handle: string;
}

export interface Repo {
  id: string;
  name: string;
  github?: GitHubRef;
  remoteUrl?: string;
  checkouts: { machineId: string; mainPath: string; defaultBranch?: string }[];
}

export interface Issue {
  id: string; // `${repoId}#${number}`
  repoId: string;
  number: number;
  title: string;
  state: string;
  url: string;
  labels: { name: string; color?: string }[];
  assignees: string[];
  author?: string;
  milestone?: string;
  updatedAt?: number;
}

export interface PullRequest {
  id: string; // `${repoId}!${number}`
  repoId: string;
  number: number;
  title: string;
  state: string;
  url: string;
  headRefName: string;
  isDraft: boolean;
  reviewDecision?: string;
  closingIssues: number[];
  author?: string;
  updatedAt?: number;
  /** set once merged / closed (open PRs and the recently merged or closed ones are listed) */
  mergedAt?: number;
  closedAt?: number;
  /** the commit the PR's branch pointed at (to tell a worktree that moved on since) */
  headOid?: string;
}

export interface SessionLink {
  id: string;
  a: string; // session key
  b: string; // session key
  kind: 'user' | 'messages';
  note?: string;
  createdAt: number;
  messageCount?: number;
  lastMessageAt?: number;
}

export interface ClamuxMessage {
  id: string;
  /** session key, or 'user' for messages typed in the UI. */
  from: string;
  to: string;
  text: string;
  at: number;
  state: 'queued' | 'delivered' | 'failed' | 'cancelled';
  deliveredAt?: number;
  cancelledAt?: number;
  error?: string;
  /** The target machine's agent has the message (delivered or queued there). */
  handedOff?: boolean;
  /** Cancelled while the agent holding it was unreachable: it is told when it reconnects. */
  cancelPending?: boolean;
}

export interface RepoPrefs {
  /** Where new worktrees go. Tokens: {repoPath} {repoParent} {repoName} {name} {issue} {slug} */
  worktreePathTemplate?: string;
  /** Branch name template. Tokens: {issue} {slug} {Slug} {date} {yymmdd} {user} */
  branchTemplate?: string;
}

export interface HubSettings {
  theme: 'system' | 'light' | 'dark';
  /** The UI's font: clamux's own choice, the bundled Comic Shanns Mono, or the names below. */
  font?: 'default' | 'comic' | 'custom';
  /** font: 'custom': names of fonts installed where the browser runs, for text and for code. */
  customFont?: string;
  customMono?: string;
  groupBy: 'machine' | 'repo';
  notifyNeedsYou: boolean;
  notifyDone: boolean;
  /** Warn when an idle session's prompt cache expires within this many minutes. */
  cacheWarnMinutes: number;
  /** Show ended sessions on the map if active within this many hours. */
  recentHours: number;
  /** Hide sessions started with -p / the SDK. */
  hideHeadless: boolean;
  githubRefreshSec: number;
  repoPrefs: Record<string, RepoPrefs>;
  /** Repo ids in the order the user arranged them on the map (others follow). */
  repoOrder?: string[];
  /**
   * Other orders the user arranged on the map: "wt:<machine>|<repo>" -> worktree ids,
   * "s:<worktree id>" -> session keys (what is not listed follows).
   */
  order?: Record<string, string[]>;
  /** Worktrees archived from the map (they still show while one of their sessions runs). */
  archivedWorktrees?: string[];
  /**
   * Worktrees that have been on the map: they stay there, with their earlier sessions, until
   * archived (or deleted), also once their sessions ended or were archived. Kept by the hub.
   */
  keptWorktrees?: string[];
}

export const DEFAULT_SETTINGS: HubSettings = {
  theme: 'system',
  groupBy: 'machine',
  notifyNeedsYou: true,
  notifyDone: true,
  cacheWarnMinutes: 15,
  recentHours: 48,
  hideHeadless: true,
  githubRefreshSec: 180,
  repoPrefs: {},
};

export interface GitHubStatus {
  available: boolean;
  user?: string;
  error?: string;
  lastFetchAt?: number;
  fetching?: boolean;
  /** Repo ids whose issues / PRs have been fetched at least once. */
  fetched?: string[];
}

export interface HubInfo {
  version: string;
  machineId: string;
  startedAt: number;
  port: number;
  host: string;
  /** LAN URLs remote agents can use. */
  urls: string[];
  lanEnabled: boolean;
  /** Token remote agents need (only sent to local UI clients). */
  token?: string;
  bundleAvailable: boolean;
  /**
   * Where this browser is: on the hub PC, on another computer with the token (LAN, a proxy), or on
   * another computer through remote access. Windows and terminals always open on the PCs, so
   * only "local" may say "here".
   */
  client?: 'local' | 'remote' | 'tunnel';
}

/** A computer allowed to use remote access: its tailcat client key (`tailcat genkey --client`). */
export interface RemoteDevice {
  /** nodekey:<64 hex> */
  key: string;
  name: string;
  addedAt: number;
}

/** Remote access (hub/remote.ts): this dashboard on the user's other computers, over tailcat. */
export interface RemoteAccessView {
  /** the tailcat program the hub runs, if it found one */
  tailcat?: string;
  enabled: boolean;
  state: 'off' | 'starting' | 'on' | 'error';
  /** the tailcat address (a secret: only paired devices can use it) */
  address?: string;
  error?: string;
  /** the tunnel's port, on this PC and on the other computer */
  port: number;
  devices: RemoteDevice[];
}

export interface UiState {
  hub: HubInfo;
  remote: RemoteAccessView;
  machines: Machine[];
  repos: Repo[];
  worktrees: WorktreeInfo[];
  sessions: SessionView[];
  issues: Issue[];
  prs: PullRequest[];
  links: SessionLink[];
  messages: ClamuxMessage[];
  settings: HubSettings;
  github: GitHubStatus;
}

export type CollectionName = 'machines' | 'repos' | 'worktrees' | 'sessions' | 'issues' | 'prs' | 'links' | 'messages';

export interface UiPatch {
  upsert?: Partial<{ [K in CollectionName]: UiState[K] }>;
  remove?: Partial<Record<CollectionName, string[]>>;
  settings?: HubSettings;
  github?: GitHubStatus;
  hub?: HubInfo;
  remote?: RemoteAccessView;
}

export interface UiEvent {
  kind: 'toast' | 'session-transition' | 'message';
  level?: 'info' | 'success' | 'warning' | 'error';
  title: string;
  body?: string;
  sessionKey?: string;
  /** For session-transition: the new attention state. */
  attention?: 'needs-you' | 'done' | 'interrupted';
  at: number;
}
