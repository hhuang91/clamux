/**
 * The command center. Merges what every machine's agent reports, adds the user's own
 * decisions (labels, issue links, acks, session links) and GitHub data, routes actions to
 * the right machine and messages between sessions, and streams it all to the UI.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { AgentDelta, AgentEntities, AgentEvent, AgentHello, ConversationItem, ConversationPage, HubToUi, MachinePatch, PeerInfo } from '../shared/protocol.js';
import type {
  ClamuxMessage,
  CollectionName,
  HubInfo,
  HubSettings,
  IssueKey,
  IssueSuggestion,
  Machine,
  MachineInfo,
  Repo,
  RepoInfo,
  SessionInfo,
  SessionLink,
  SessionMeta,
  SessionView,
  UiEvent,
  UiPatch,
  UiState,
  WorktreeInfo,
} from '../shared/types.js';
import { cleanFontNames } from '../shared/fonts.js';
import { issueNumbersFromBranch, issueNumbersFromFolder } from '../shared/issues.js';
import { parsePlanLimits } from '../shared/planLimits.js';
import { sshTarget } from '../shared/ssh.js';
import { visibleOnMap } from '../shared/visibility.js';
import { baseName, joinPath, makeHandle, splitPath } from '../shared/paths.js';
import { VERSION } from '../util/config.js';
import { logger } from '../util/log.js';
import { GitHubService } from './github.js';
import { RemoteAccess, tunnelPortFor } from './remote.js';
import { HubStore } from './store.js';

const log = logger('hub');

export interface AgentConn {
  machineId: string;
  address?: string;
  local: boolean;
  call(method: string, params: unknown): Promise<unknown>;
  close(reason?: string): void;
}

export interface UiClient {
  local: boolean;
  /** where the browser is (HubInfo.client); "local" when not given */
  client?: 'local' | 'remote' | 'tunnel';
  send(msg: HubToUi): void;
  close?(): void;
}

const HUES = [212, 268, 162, 28, 330, 96, 190, 48, 0, 240];

export interface HubOptions {
  dataDir: string;
  /** the demo hub: remote access is shown, never run */
  demo?: boolean;
  machineId: string;
  port: number;
  host: string;
  token: string;
  bundleAvailable: boolean;
}

export class Hub extends EventEmitter {
  readonly store: HubStore;
  readonly remote: RemoteAccess;
  readonly github = new GitHubService();
  readonly machines = new Map<string, Machine>();
  readonly agents = new Map<string, AgentConn>();
  private readonly repoInfos = new Map<string, RepoInfo>(); // by RepoInfo.key
  private readonly worktrees = new Map<string, WorktreeInfo>();
  private readonly sessions = new Map<string, SessionInfo>(); // by key
  private readonly views = new Map<string, SessionView>();
  private readonly repos = new Map<string, Repo>();
  private readonly ui = new Set<UiClient>();
  private patch: UiPatch = {};
  private patchTimer: NodeJS.Timeout | undefined;
  private readonly startedAt = Date.now();
  private readonly lookups = new Set<string>();
  private cacheTimer: NodeJS.Timeout | undefined;
  private readonly dirtyCaches = new Set<string>();

  constructor(readonly opts: HubOptions) {
    super();
    this.store = new HubStore(opts.dataDir);
    this.remote = new RemoteAccess(opts.dataDir, tunnelPortFor(opts.port), () => this.queuePatch({ remote: this.remote.view() }), opts.demo);
    // offline machines: show their last-known state
    for (const [id, rec] of Object.entries(this.store.data.machines)) {
      this.machines.set(id, { ...rec.info, label: rec.label ?? rec.info.label, online: false, isHub: id === opts.machineId, lastSeen: rec.lastSeen, hue: rec.hue, ssh: rec.ssh });
      const cache = this.store.loadMachineCache(id);
      if (cache) this.applySnapshot(id, cache, false);
    }
    this.github.on('change', () => this.onGitHubChange());
    this.github.on('status', () => this.queuePatch({ github: this.github.status }));
  }

  async start(): Promise<void> {
    await this.github.init(this.store.data.settings.githubRefreshSec);
    this.syncGitHubTargets();
  }

  stop(): void {
    this.remote.stop();
    this.github.stop();
    for (const id of this.dirtyCaches) this.persistMachineCache(id);
    this.store.flush();
  }

  hubInfo(local: boolean, client: UiClient['client'] = local ? 'local' : 'remote'): HubInfo {
    const lan = this.opts.host !== '127.0.0.1' && this.opts.host !== 'localhost';
    const urls: string[] = [];
    if (lan) {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list ?? []) {
          if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${this.opts.port}`);
        }
      }
    }
    return {
      version: VERSION,
      machineId: this.opts.machineId,
      startedAt: this.startedAt,
      port: this.opts.port,
      host: this.opts.host,
      urls,
      lanEnabled: lan,
      token: local ? this.opts.token : undefined,
      bundleAvailable: this.opts.bundleAvailable,
      client,
    };
  }

  // ───────────────────────────── machines / agents ─────────────────────────────

  private hueFor(machineId: string): number {
    const rec = this.store.data.machines[machineId];
    if (rec) return rec.hue;
    const used = new Set(Object.values(this.store.data.machines).map((m) => m.hue));
    return HUES.find((h) => !used.has(h)) ?? Math.floor(Math.random() * 360);
  }

  /** Why a remote agent may not attach with this machine id: it is the hub's own, or already connected. */
  attachConflict(machineId: string, local: boolean): 'hub' | 'connected' | undefined {
    if (!local && machineId === this.opts.machineId) return 'hub';
    if (this.agents.has(machineId)) return 'connected';
    return undefined;
  }

  attachAgent(conn: AgentConn, hello: AgentHello): void {
    const info = { ...hello.machine, limits: parsePlanLimits(hello.machine.limits) };
    const prev = this.agents.get(info.id);
    if (prev && prev !== conn) prev.close('replaced by a new connection');
    this.agents.set(info.id, conn);
    const rec = this.store.data.machines[info.id];
    const hue = this.hueFor(info.id);
    const label = rec?.label ?? info.label;
    const machine: Machine = { ...info, label, online: true, isHub: info.id === this.opts.machineId, lastSeen: Date.now(), connectedAt: Date.now(), address: conn.address, hue, ssh: rec?.ssh };
    this.machines.set(info.id, machine);
    // the record keeps what the user set (label, ssh); the rest comes from the agent
    this.store.data.machines[info.id] = { ...rec, info, hue, lastSeen: Date.now(), label: rec?.label };
    this.store.save();
    this.queueUpsert('machines', [machine]);
    log.info(`machine online: ${label} (${info.platform}${conn.local ? ', this PC' : `, ${conn.address ?? 'remote'}`})`);
    this.refreshMachineViews(info.id);
    void this.flushQueuedMessages(info.id);
  }

  /** Sessions of a machine that went on/offline: their "last known state" flag changes. */
  private refreshMachineViews(machineId: string): void {
    this.refreshViews([...this.sessions.values()].filter((s) => s.machineId === machineId).map((s) => s.key));
  }

  detachAgent(conn: AgentConn): void {
    const id = conn.machineId;
    if (this.agents.get(id) !== conn) return;
    this.agents.delete(id);
    const m = this.machines.get(id);
    if (m) {
      const next = { ...m, online: false, lastSeen: Date.now() };
      this.machines.set(id, next);
      const rec = this.store.data.machines[id];
      if (rec) rec.lastSeen = next.lastSeen;
      this.store.save();
      this.queueUpsert('machines', [next]);
      this.persistMachineCache(id);
      log.info(`machine offline: ${m.label}`);
    }
    this.refreshMachineViews(id);
  }

  onSnapshot(machineId: string, snap: AgentEntities): void {
    this.applySnapshot(machineId, snap, true);
  }

  private applySnapshot(machineId: string, snap: Partial<AgentEntities>, live: boolean): void {
    const sessions = owned<SessionInfo>(snap.sessions, machineId, (s) => typeof s.key === 'string');
    const repos = owned<RepoInfo>(snap.repos, machineId, (r) => typeof r.key === 'string' && typeof r.id === 'string');
    const worktrees = owned<WorktreeInfo>(snap.worktrees, machineId, (w) => typeof w.id === 'string');
    const keepS = new Set(sessions.map((s) => s.key));
    const keepR = new Set(repos.map((r) => r.key));
    const keepW = new Set(worktrees.map((w) => w.id));
    const rmS = [...this.sessions.values()].filter((s) => s.machineId === machineId && !keepS.has(s.key)).map((s) => s.key);
    const rmR = [...this.repoInfos.values()].filter((r) => r.machineId === machineId && !keepR.has(r.key)).map((r) => r.key);
    const rmW = [...this.worktrees.values()].filter((w) => w.machineId === machineId && !keepW.has(w.id)).map((w) => w.id);
    this.onDelta(machineId, { t: 'delta', upsert: { sessions, repos, worktrees }, remove: { sessions: rmS, repos: rmR, worktrees: rmW } }, live);
  }

  /** Apply what one machine reports. Entities claiming another machine are ignored. */
  onDelta(machineId: string, d: AgentDelta, live = true): void {
    const up = (d && typeof d.upsert === 'object' && d.upsert) || {};
    const rm = (d && typeof d.remove === 'object' && d.remove) || {};
    const ids = (xs: unknown): string[] => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === 'string') : []);
    const touchedRepos = new Set<string>();
    for (const r of owned<RepoInfo>(up.repos, machineId, (x) => typeof x.key === 'string' && typeof x.id === 'string')) {
      this.repoInfos.set(r.key, r);
      touchedRepos.add(r.id);
    }
    for (const key of ids(rm.repos)) {
      const r = this.repoInfos.get(key);
      if (r && r.machineId === machineId) {
        this.repoInfos.delete(key);
        touchedRepos.add(r.id);
      }
    }
    const wts = owned<WorktreeInfo>(up.worktrees, machineId, (x) => typeof x.id === 'string');
    for (const w of wts) this.worktrees.set(w.id, w);
    if (wts.length) this.queueUpsert('worktrees', wts);
    for (const id of ids(rm.worktrees)) {
      if (this.worktrees.get(id)?.machineId === machineId && this.worktrees.delete(id)) this.queueRemove('worktrees', [id]);
    }
    for (const repoId of touchedRepos) this.rebuildRepo(repoId);
    const changedSessions: string[] = [];
    for (const s of owned<SessionInfo>(up.sessions, machineId, (x) => typeof x.key === 'string' && typeof x.sessionId === 'string')) {
      const prev = this.sessions.get(s.key);
      this.sessions.set(s.key, s);
      changedSessions.push(s.key);
      if (live) this.noticeTransition(prev, s);
      this.applyPending(s);
    }
    for (const key of ids(rm.sessions)) {
      if (this.sessions.get(key)?.machineId === machineId && this.sessions.delete(key)) {
        this.views.delete(key);
        this.queueRemove('sessions', [key]);
      }
    }
    // worktree changes can change issue suggestions (branch names)
    if (wts.length) {
      const wtIds = new Set(wts.map((w) => w.id));
      for (const s of this.sessions.values()) if (s.worktreeId && wtIds.has(s.worktreeId)) changedSessions.push(s.key);
    }
    this.refreshViews(changedSessions);
    if (touchedRepos.size) this.syncGitHubTargets();
    if (live) this.markCacheDirty(machineId);
  }

  onAgentEvent(machineId: string, ev: AgentEvent): void {
    if (ev?.type === 'machine') return this.patchMachine(machineId, ev.patch);
    // Transitions are derived from session state (noticeTransition); hook events only add detail.
    log.debug(`event from ${machineId}: ${ev.type}`);
  }

  /** Details of a machine that change while its agent runs: plan limits, status line setup. */
  private patchMachine(machineId: string, raw: unknown): void {
    const m = this.machines.get(machineId);
    if (!m || !raw || typeof raw !== 'object') return;
    const p = raw as Record<string, unknown>;
    const patch: MachinePatch = {};
    const limits = parsePlanLimits(p.limits);
    if (limits) patch.limits = limits;
    if (p.statusLine === 'clamux' || p.statusLine === 'other' || p.statusLine === 'none') patch.statusLine = p.statusLine;
    if (typeof p.statusLineScript === 'string' && p.statusLineScript.length <= 500) patch.statusLineScript = p.statusLineScript;
    if (!Object.keys(patch).length) return;
    const next = { ...m, ...patch };
    this.machines.set(machineId, next);
    const rec = this.store.data.machines[machineId];
    if (rec) {
      rec.info = { ...rec.info, ...patch };
      this.store.save();
    }
    this.queueUpsert('machines', [next]);
  }

  /** Agent → hub calls (from processes inside sessions on that machine). */
  async handleAgentCall(machineId: string, method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'peers.list':
        return this.peers();
      case 'message.send': {
        const fromKey = String(p.fromKey ?? '');
        const from = this.sessions.get(fromKey);
        if (!from || from.machineId !== machineId) throw new Error('unknown sender');
        const msg = await this.sendMessage(fromKey, String(p.to ?? ''), String(p.text ?? ''));
        const target = this.views.get(msg.to);
        return { id: msg.id, to: target?.handle ?? msg.to, state: msg.state, note: deliveryNote(msg, target) };
      }
      case 'message.delivered': {
        const ids = Array.isArray(p.messageIds) ? (p.messageIds as string[]) : [];
        for (const id of ids) this.markDelivered(id);
        return { ok: true };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  // ───────────────────────────── derived views ─────────────────────────────

  private rebuildRepo(repoId: string): void {
    const infos = [...this.repoInfos.values()].filter((r) => r.id === repoId);
    if (!infos.length) {
      if (this.repos.delete(repoId)) this.queueRemove('repos', [repoId]);
      return;
    }
    const first = infos.find((r) => r.github) ?? infos[0]!;
    const repo: Repo = {
      id: repoId,
      name: first.github?.name ?? first.name,
      github: first.github,
      remoteUrl: first.remoteUrl,
      checkouts: infos.map((r) => ({ machineId: r.machineId, mainPath: r.mainPath, defaultBranch: r.defaultBranch })),
    };
    this.repos.set(repoId, repo);
    this.queueUpsert('repos', [repo]);
  }

  private syncGitHubTargets(): void {
    const targets = [...this.repos.values()].filter((r) => r.github).map((r) => ({ id: r.id, github: r.github! }));
    this.github.setRepos(targets);
  }

  private sentIssueIds = new Set<string>();
  private sentPrIds = new Set<string>();

  private onGitHubChange(): void {
    const issues = this.github.allIssues();
    const prs = this.github.allPrs();
    const issueIds = new Set(issues.map((i) => i.id));
    const prIds = new Set(prs.map((p) => p.id));
    const goneIssues = [...this.sentIssueIds].filter((id) => !issueIds.has(id));
    const gonePrs = [...this.sentPrIds].filter((id) => !prIds.has(id));
    this.sentIssueIds = issueIds;
    this.sentPrIds = prIds;
    if (goneIssues.length) this.queueRemove("issues", goneIssues);
    if (gonePrs.length) this.queueRemove("prs", gonePrs);
    this.queueUpsert("issues", issues);
    this.queueUpsert("prs", prs);
    this.refreshViews([...this.sessions.keys()]);
  }

  private handleFor(s: SessionInfo): string {
    const hint = s.subpath ? baseName(s.subpath) : baseName(s.originCwd ?? s.cwd);
    return makeHandle(hint, s.sessionId);
  }

  private suggestions(s: SessionInfo): IssueSuggestion[] {
    const repoId = s.repoId;
    if (!repoId) return [];
    const repo = this.repos.get(repoId);
    if (!repo?.github) return [];
    const found = new Map<number, IssueSuggestion>();
    const add = (number: number, source: IssueSuggestion['source'], confidence: number) => {
      const prev = found.get(number);
      if (!prev || prev.confidence < confidence) found.set(number, { repoId, number, source, confidence });
      else if (prev) prev.confidence = Math.min(0.99, prev.confidence + 0.1);
    };
    const wt = s.worktreeId ? this.worktrees.get(s.worktreeId) : undefined;
    const branch = wt?.branch ?? s.gitBranch;
    const prs = branch ? (this.github.prs.get(repoId) ?? []).filter((p) => p.headRefName === branch) : [];
    const pr = prs.find((p) => p.state === 'OPEN') ?? prs[0];
    for (const n of pr?.closingIssues ?? []) add(n, 'pr', 0.95);
    for (const h of issueNumbersFromBranch(branch)) add(h.number, 'branch', h.confidence);
    if (wt && !wt.isMain) for (const h of issueNumbersFromFolder(baseName(wt.path))) add(h.number, 'folder', h.confidence);
    for (const seg of splitPath(s.subpath ?? '')) for (const h of issueNumbersFromFolder(seg)) add(h.number, 'folder', h.confidence * 0.8);
    for (const n of s.issueMentions ?? []) add(n, 'prompt', 0.5);
    for (const h of issueNumbersFromBranch(s.agentName)) add(h.number, 'name', h.confidence);
    const loaded = this.github.isLoaded(repoId);
    const out: IssueSuggestion[] = [];
    for (const sug of found.values()) {
      if (pr && sug.number === pr.number) continue; // the branch's own PR, not an issue
      if (loaded && !this.github.findIssue(repoId, sug.number)) {
        const id = `${repoId}#${sug.number}`;
        if (this.github.extra.has(id)) continue; // looked up: not an issue
        if (!this.lookups.has(id) && sug.confidence >= 0.35) {
          this.lookups.add(id);
          void this.github.fetchIssue(repoId, sug.number);
        }
        continue;
      }
      out.push(sug);
    }
    return out.sort((a, b) => b.confidence - a.confidence).slice(0, 3);
  }

  private view(s: SessionInfo): SessionView {
    return {
      ...s,
      meta: this.store.meta(s.key),
      suggestions: this.suggestions(s),
      handle: this.handleFor(s),
      machineOffline: this.agents.has(s.machineId) ? undefined : true,
    };
  }

  private refreshViews(keys: Iterable<string>): void {
    const out: SessionView[] = [];
    for (const key of new Set(keys)) {
      const s = this.sessions.get(key);
      if (!s) continue;
      const v = this.view(s);
      const prev = this.views.get(key);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(v)) {
        this.views.set(key, v);
        out.push(v);
      }
    }
    if (out.length) {
      this.queueUpsert('sessions', out);
      this.keepShown(out);
    }
  }

  /**
   * Worktrees that get on the map stay there until archived: remember each one a shown session is
   * in, so it does not go when its last session ends or is archived.
   */
  private keepShown(views: SessionView[]): void {
    const settings = this.store.data.settings;
    const kept = new Set(settings.keptWorktrees ?? []);
    const archived = new Set(settings.archivedWorktrees ?? []);
    const now = Date.now();
    let added = false;
    for (const v of views) {
      if (!v.worktreeId || kept.has(v.worktreeId) || archived.has(v.worktreeId) || !visibleOnMap(v, settings, now)) continue;
      kept.add(v.worktreeId);
      added = true;
    }
    if (!added) return;
    // worktrees an online machine no longer has are gone for good
    const gone = (id: string) => this.agents.has(id.split('|')[0]!) && !this.worktrees.get(id)?.exists;
    settings.keptWorktrees = [...kept].filter((id) => !gone(id)).slice(-1000);
    this.store.save();
    this.queuePatch({ settings });
  }

  private applyPending(s: SessionInfo): void {
    const pending = this.store.data.pending[s.key];
    if (!pending) return;
    this.store.setMeta(s.key, pending.meta);
    delete this.store.data.pending[s.key];
    this.store.save();
  }

  /** Raise UI events when a session finishes a turn or starts waiting. */
  private noticeTransition(prev: SessionInfo | undefined, s: SessionInfo): void {
    if (!prev) return;
    const title = s.agentName ?? s.aiTitle ?? s.lastPrompt ?? baseName(s.cwd);
    const machine = this.machines.get(s.machineId)?.label ?? '';
    if (s.activity === 'waiting' && prev.activity !== 'waiting') {
      this.broadcastEvent({ kind: 'session-transition', attention: 'needs-you', title, body: s.pendingNotice?.message ?? `Waiting for you · ${machine}`, sessionKey: s.key, at: Date.now() });
    } else if (s.activity === 'idle' && prev.activity === 'working') {
      this.broadcastEvent({ kind: 'session-transition', attention: 'done', title, body: (s.lastAssistantText ?? 'Finished its turn').slice(0, 180), sessionKey: s.key, at: Date.now() });
    } else if (s.presence === 'interrupted' && prev.presence === 'live') {
      this.broadcastEvent({ kind: 'session-transition', attention: 'interrupted', title, body: `The claude process on ${machine} stopped unexpectedly`, sessionKey: s.key, at: Date.now() });
    }
  }

  // ───────────────────────────── messaging ─────────────────────────────

  peers(): PeerInfo[] {
    const now = Date.now();
    const out: PeerInfo[] = [];
    for (const v of this.views.values()) {
      if (v.presence === 'ended' && now - (v.lastActivityAt ?? 0) > 6 * 3600_000) continue;
      if (v.meta.hidden) continue;
      const repo = v.repoId ? this.repos.get(v.repoId) : undefined;
      const wt = v.worktreeId ? this.worktrees.get(v.worktreeId) : undefined;
      const issue = v.meta.issue ?? undefined;
      out.push({
        handle: v.handle,
        key: v.key,
        machine: this.machines.get(v.machineId)?.label ?? v.machineId,
        title: v.meta.label ?? v.agentName ?? v.aiTitle ?? v.lastPrompt ?? '(untitled)',
        repo: repo ? (repo.github ? `${repo.github.owner}/${repo.github.name}` : repo.name) : undefined,
        branch: wt?.branch ?? v.gitBranch,
        cwd: v.cwd,
        status: v.machineOffline ? 'offline' : v.presence === 'live' ? v.activity : v.presence,
        peerName: v.peerName,
        issue: issue ? `#${issue.number}` : undefined,
      });
    }
    const rank = (p: PeerInfo) => (['working', 'waiting', 'idle', 'unknown'].includes(p.status) ? 0 : 1);
    return out.sort((a, b) => rank(a) - rank(b) || a.handle.localeCompare(b.handle));
  }

  /** Find a session by handle, key, session id, peer name or name. Live sessions win. */
  resolveTarget(to: string): SessionView | undefined {
    const q = to.trim().replace(/^@/, '').toLowerCase();
    if (!q) return undefined;
    const all = [...this.views.values()];
    // reachable machines first, then running sessions
    const score = (v: SessionView) => (this.agents.has(v.machineId) ? 4 : 0) + (v.presence === 'live' ? 2 : v.presence === 'interrupted' ? 1 : 0);
    const pick = (list: SessionView[]) => list.sort((a, b) => score(b) - score(a) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
    const exact = all.filter((v) => v.handle === q || v.key.toLowerCase() === q || v.sessionId === q);
    if (exact.length) return pick(exact);
    const named = all.filter((v) => v.peerName?.toLowerCase() === q || v.agentName?.toLowerCase() === q || v.meta.label?.toLowerCase() === q);
    if (named.length) return pick(named);
    const prefix = all.filter((v) => v.sessionId.startsWith(q) || v.handle.startsWith(q));
    return prefix.length === 1 ? prefix[0] : undefined;
  }

  private describe(v: SessionView): string {
    const machine = this.machines.get(v.machineId)?.label ?? 'another machine';
    const repo = v.repoId ? this.repos.get(v.repoId)?.name : undefined;
    const wt = v.worktreeId ? this.worktrees.get(v.worktreeId) : undefined;
    const where = [repo, wt?.branch ?? v.gitBranch].filter(Boolean).join(' @ ');
    const title = v.meta.label ?? v.agentName ?? v.aiTitle;
    return `"${v.handle}"${title ? ` (${title})` : ''} on ${machine}${where ? `, ${where}` : ''}, folder ${v.cwd}`;
  }

  private format(msg: ClamuxMessage): string {
    const target = this.views.get(msg.to);
    const lines: string[] = [];
    if (msg.from === 'user') {
      lines.push('[clamux] Message from the user, sent from the clamux dashboard:');
      lines.push('', msg.text);
    } else {
      const from = this.views.get(msg.from);
      lines.push(`[clamux] Message from the Claude session ${from ? this.describe(from) : msg.from}:`);
      lines.push('', msg.text, '');
      if (from) lines.push(`Reply with: clamux-msg send ${from.handle} "<your reply>"`);
    }
    if (target) lines.push(`(You are "${target.handle}". \`clamux-msg peers\` lists every session clamux knows about.)`);
    return lines.join('\n');
  }

  async sendMessage(fromKey: string, to: string, text: string): Promise<ClamuxMessage> {
    if (!text.trim()) throw new Error('empty message');
    if (text.length > 100_000) throw new Error('message too long');
    const target = this.resolveTarget(to);
    if (!target) throw new Error(`no session called "${to}"; run \`clamux-msg peers\` to see who is around`);
    if (target.key === fromKey) throw new Error('that is this session');
    const msg: ClamuxMessage = { id: randomUUID(), from: fromKey, to: target.key, text, at: Date.now(), state: 'queued' };
    await this.deliver(msg);
    if (fromKey !== 'user') this.touchLink(fromKey, target.key, 'messages');
    return msg;
  }

  private async deliver(msg: ClamuxMessage): Promise<void> {
    const target = this.sessions.get(msg.to);
    const agent = target ? this.agents.get(target.machineId) : undefined;
    if (target && agent) {
      try {
        const r = (await agent.call('mailbox.deliver', { sessionId: target.sessionId, messageId: msg.id, text: this.format(msg) })) as { state?: string };
        // 'queued' here means the agent holds it until the session's mailbox polls; the agent
        // reports message.delivered then. Until that, the hub keeps it and re-sends it when the
        // machine reconnects (the agent's queue does not survive a restart; it drops duplicates).
        if (r?.state === 'delivered') {
          msg.state = 'delivered';
          msg.deliveredAt = Date.now();
        } else msg.state = 'queued';
        msg.handedOff = true;
        msg.error = undefined;
      } catch (err) {
        msg.state = 'queued';
        msg.error = err instanceof Error ? err.message : String(err);
      }
    }
    this.store.addMessage(msg);
    this.queueUpsert('messages', [msg]);
  }

  private markDelivered(messageId: string): void {
    const msg = this.store.data.messages.find((m) => m.id === messageId);
    if (!msg || msg.state === 'delivered') return;
    msg.state = 'delivered';
    msg.deliveredAt = Date.now();
    this.store.addMessage(msg);
    this.queueUpsert('messages', [msg]);
  }

  /** Take an undelivered message out of the queue (the hub's and the target agent's). */
  async cancelMessage(id: string): Promise<ClamuxMessage> {
    const msg = this.store.data.messages.find((m) => m.id === id);
    if (!msg) throw new Error('unknown message');
    if (msg.state === 'cancelled') return msg;
    if (msg.state === 'delivered') throw new Error('already delivered: the session has it');
    const target = this.sessions.get(msg.to);
    if (msg.handedOff && target) {
      const r = await this.cancelAtAgent(msg, target.machineId, target.sessionId);
      if (r === 'delivered') {
        this.markDelivered(msg.id);
        throw new Error('too late: the session picked it up just now');
      }
      msg.cancelPending = r === 'unconfirmed' || undefined;
    }
    msg.state = 'cancelled';
    msg.cancelledAt = Date.now();
    msg.error = undefined;
    this.store.addMessage(msg);
    this.queueUpsert('messages', [msg]);
    return msg;
  }

  /** Ask the agent holding a message to drop it. 'unconfirmed': offline, or too old to know how. */
  private async cancelAtAgent(msg: ClamuxMessage, machineId: string, sessionId: string): Promise<'removed' | 'delivered' | 'unconfirmed'> {
    const agent = this.agents.get(machineId);
    if (!agent) return 'unconfirmed';
    try {
      const r = (await agent.call('mailbox.cancel', { sessionId, messageId: msg.id })) as { result?: string } | undefined;
      return r?.result === 'delivered' ? 'delivered' : r?.result === 'removed' || r?.result === 'absent' ? 'removed' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }

  private readonly flushing = new Set<string>();

  /** (Re)send every undelivered message for sessions on a machine that just connected. */
  private async flushQueuedMessages(machineId: string): Promise<void> {
    if (this.flushing.has(machineId)) return;
    this.flushing.add(machineId);
    try {
      const expired = Date.now() - 7 * 86_400_000;
      for (const m of [...this.store.data.messages]) {
        // cancelled while this machine was away: make sure its agent drops it
        if (m.state === 'cancelled' && m.cancelPending && this.sessions.get(m.to)?.machineId === machineId) {
          const target = this.sessions.get(m.to)!;
          const r = await this.cancelAtAgent(m, machineId, target.sessionId);
          if (r === 'unconfirmed') continue;
          m.cancelPending = undefined;
          if (r === 'delivered') {
            m.state = 'delivered';
            m.deliveredAt = Date.now();
          }
          this.store.addMessage(m);
          this.queueUpsert('messages', [m]);
          continue;
        }
        if (m.state !== 'queued') continue;
        if (m.at < expired) {
          m.state = 'failed';
          m.error = 'expired: the session never picked it up';
          this.store.addMessage(m);
          this.queueUpsert('messages', [m]);
          continue;
        }
        if (this.sessions.get(m.to)?.machineId !== machineId || !this.agents.has(machineId)) continue;
        await this.deliver(m);
      }
    } finally {
      this.flushing.delete(machineId);
    }
  }

  private touchLink(a: string, b: string, kind: SessionLink['kind'], note?: string): SessionLink {
    const links = this.store.data.links;
    let link = links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a));
    if (!link) {
      link = { id: randomUUID(), a, b, kind, createdAt: Date.now(), note };
      links.push(link);
    }
    if (kind === 'messages') {
      link.messageCount = (link.messageCount ?? 0) + 1;
      link.lastMessageAt = Date.now();
    }
    if (kind === 'user') link.kind = 'user';
    if (note) link.note = note;
    this.store.save();
    this.queueUpsert('links', [link]);
    return link;
  }

  // ───────────────────────────── UI ─────────────────────────────

  addUi(c: UiClient): void {
    this.ui.add(c);
    c.send({ t: 'state', state: this.uiState(c.local, c.client) });
  }

  /** Remote access went off: browsers that came through it go too. */
  dropTunnelClients(): void {
    for (const c of [...this.ui]) if (c.client === 'tunnel') c.close?.();
  }

  removeUi(c: UiClient): void {
    this.ui.delete(c);
  }

  uiState(local: boolean, client?: UiClient['client']): UiState {
    return {
      hub: this.hubInfo(local, client),
      remote: this.remote.view(),
      machines: [...this.machines.values()],
      repos: [...this.repos.values()],
      worktrees: [...this.worktrees.values()],
      sessions: [...this.views.values()],
      issues: this.github.allIssues(),
      prs: this.github.allPrs(),
      links: this.store.data.links,
      messages: this.store.data.messages.slice(-300),
      settings: this.store.data.settings,
      github: this.github.status,
    };
  }

  private queuePatch(p: UiPatch): void {
    if (p.github) this.patch.github = p.github;
    if (p.settings) this.patch.settings = p.settings;
    if (p.hub) this.patch.hub = p.hub;
    if (p.remote) this.patch.remote = p.remote;
    this.schedulePatch();
  }

  private queueUpsert<K extends CollectionName>(coll: K, items: UiState[K]): void {
    const up = (this.patch.upsert ??= {});
    const existing = (up[coll] ?? []) as { id?: string; key?: string }[];
    const idOf = (x: { id?: string; key?: string }) => x.key ?? x.id ?? '';
    const map = new Map(existing.map((x) => [idOf(x), x]));
    for (const it of items as { id?: string; key?: string }[]) map.set(idOf(it), it);
    (up as Record<string, unknown>)[coll] = [...map.values()];
    const rm = this.patch.remove?.[coll];
    if (rm) this.patch.remove![coll] = rm.filter((id) => !map.has(id));
    this.schedulePatch();
  }

  private queueRemove(coll: CollectionName, ids: string[]): void {
    const rm = (this.patch.remove ??= {});
    rm[coll] = [...new Set([...(rm[coll] ?? []), ...ids])];
    const up = this.patch.upsert?.[coll] as { id?: string; key?: string }[] | undefined;
    if (up) (this.patch.upsert as Record<string, unknown>)[coll] = up.filter((x) => !ids.includes(x.key ?? x.id ?? ''));
    this.schedulePatch();
  }

  private schedulePatch(): void {
    if (this.patchTimer) return;
    this.patchTimer = setTimeout(() => {
      this.patchTimer = undefined;
      const patch = this.patch;
      this.patch = {};
      for (const c of this.ui) c.send({ t: 'patch', patch });
    }, 60);
  }

  broadcastEvent(event: UiEvent): void {
    for (const c of this.ui) c.send({ t: 'event', event });
  }

  private markCacheDirty(machineId: string): void {
    this.dirtyCaches.add(machineId);
    if (this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = undefined;
      for (const id of this.dirtyCaches) this.persistMachineCache(id);
      this.dirtyCaches.clear();
    }, 15_000);
  }

  private persistMachineCache(machineId: string): void {
    this.store.saveMachineCache(machineId, {
      sessions: [...this.sessions.values()].filter((s) => s.machineId === machineId),
      repos: [...this.repoInfos.values()].filter((r) => r.machineId === machineId),
      worktrees: [...this.worktrees.values()].filter((w) => w.machineId === machineId),
    });
  }

  private agentFor(machineId: string): AgentConn {
    const a = this.agents.get(machineId);
    if (!a) throw new Error(`${this.machines.get(machineId)?.label ?? 'that machine'} is offline`);
    return a;
  }

  private session(key: unknown): SessionInfo {
    const s = this.sessions.get(String(key));
    if (!s) throw new Error('unknown session');
    return s;
  }

  private setMeta(key: string, patch: Partial<SessionMeta>): void {
    this.store.setMeta(key, patch);
    this.refreshViews([key]);
  }

  async handleUiCall(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, any>;
    switch (method) {
      case 'session.ack': {
        const s = this.session(p.key);
        this.setMeta(s.key, { ackAt: Date.now() });
        return { ok: true };
      }
      case 'session.meta': {
        const s = this.session(p.key);
        const allowed: (keyof SessionMeta)[] = ['label', 'issue', 'pinned', 'hidden', 'notes', 'ackAt', 'dismissedAt'];
        const patch: Partial<SessionMeta> = {};
        for (const k of allowed) if (k in (p.patch ?? {})) (patch as Record<string, unknown>)[k] = p.patch[k] === '' ? undefined : p.patch[k];
        this.setMeta(s.key, patch);
        return { ok: true };
      }
      case 'session.terminal': {
        const s = this.session(p.key);
        const wt = s.worktreeId ? this.worktrees.get(s.worktreeId) : undefined;
        const cwd = s.cwdExists ? s.cwd : (wt?.exists ? wt.path : s.cwd);
        return this.openTerminal(s.machineId, cwd, this.views.get(s.key)?.handle);
      }
      case 'session.resume': {
        const s = this.session(p.key);
        const v = this.views.get(s.key);
        const r = await this.agentFor(s.machineId).call('session.resume', { sessionId: s.sessionId, title: v?.meta.label ?? s.agentName ?? s.aiTitle, force: !!p.force, model: p.model, effort: p.effort, remoteControl: p.remoteControl === true, background: p.background === true });
        this.setMeta(s.key, { ackAt: Date.now(), dismissedAt: undefined });
        return r;
      }
      case 'session.show': {
        // a background session, in a terminal (claude attach)
        const s = this.session(p.key);
        const v = this.views.get(s.key);
        const title = v?.meta.label ?? s.agentName ?? s.aiTitle;
        // on another machine the hub PC reaches with ssh: the terminal opens here, on the hub PC
        const ssh = this.store.data.machines[s.machineId]?.ssh;
        if (ssh && s.bgId && s.machineId !== this.opts.machineId && this.agents.has(this.opts.machineId)) {
          const m = this.machines.get(s.machineId);
          return this.agentFor(this.opts.machineId).call('ssh.attach', { target: ssh, bgId: s.bgId, platform: m?.platform, claudePath: m?.claudePath, title });
        }
        return this.agentFor(s.machineId).call('session.show', { sessionId: s.sessionId, title });
      }
      case 'session.close': {
        // a background session (claude stop): its conversation stays
        const s = this.session(p.key);
        return this.agentFor(s.machineId).call('session.close', { sessionId: s.sessionId });
      }
      case 'session.forget': {
        const s = this.session(p.key);
        this.setMeta(s.key, { dismissedAt: Date.now() });
        if (this.agents.has(s.machineId)) await this.agentFor(s.machineId).call('session.forget', { sessionId: s.sessionId });
        return { ok: true };
      }
      case 'session.conversation': {
        const s = this.session(p.key);
        const limit = clampNum(p.limit, 1, 400, 80);
        const before = typeof p.before === 'number' && Number.isFinite(p.before) && p.before >= 0 ? Math.floor(p.before) : undefined;
        const r = await this.agentFor(s.machineId).call('session.conversation', { sessionId: s.sessionId, limit, ...(before !== undefined ? { before } : {}) });
        // agents before 0.2 answer with a plain list and cannot page
        return Array.isArray(r) ? ({ items: r as ConversationItem[], more: false } satisfies ConversationPage) : r;
      }
      case 'artifact.preview':
      case 'artifact.open': {
        const s = this.session(p.key);
        const head = method === 'artifact.preview' && p.head !== undefined ? { head: clampNum(p.head, 256, 64 * 1024, 2048) } : {};
        return this.agentFor(s.machineId).call(method, { sessionId: s.sessionId, path: String(p.path ?? ''), ...head });
      }
      case 'session.start':
        return this.startSession(p);
      case 'worktree.branches': {
        const wt = this.worktrees.get(String(p.worktreeId));
        if (!wt) throw new Error('unknown worktree');
        return this.agentFor(wt.machineId).call('git.branches', { path: wt.path });
      }
      case 'worktree.terminal': {
        const wt = this.worktrees.get(String(p.worktreeId));
        if (!wt) throw new Error('unknown worktree');
        const cwd = p.subpath ? joinPath(wt.path, String(p.subpath)) : wt.path;
        return this.openTerminal(wt.machineId, cwd, wt.branch ?? baseName(wt.path));
      }
      case 'folder.open':
        return this.agentFor(String(p.machineId)).call('folder.open', { path: p.path });
      case 'editor.open':
        return this.agentFor(String(p.machineId)).call('editor.open', { path: p.path });
      case 'git.refresh': {
        const targets = p.machineId ? [String(p.machineId)] : [...this.agents.keys()];
        await Promise.all(targets.map((id) => this.agents.get(id)?.call('git.refresh', { worktreeId: p.worktreeId }).catch(() => undefined)));
        return { ok: true };
      }
      case 'github.refresh':
        if (p.repoId) await this.github.refresh(String(p.repoId));
        else await this.github.refreshAll();
        return { ok: true };
      case 'issue.lookup':
        return this.github.fetchIssue(String(p.repoId), Number(p.number));
      case 'link.create': {
        const a = this.session(p.a);
        const b = this.session(p.b);
        if (a.key === b.key) throw new Error('pick two different sessions');
        return this.touchLink(a.key, b.key, 'user', typeof p.note === 'string' ? p.note : undefined);
      }
      case 'link.delete': {
        const links = this.store.data.links;
        const i = links.findIndex((l) => l.id === p.id);
        if (i >= 0) {
          links.splice(i, 1);
          this.store.save();
          this.queueRemove('links', [String(p.id)]);
        }
        return { ok: true };
      }
      case 'message.send': {
        const target = this.session(p.to);
        const msg = await this.sendMessage('user', target.key, String(p.text ?? ''));
        return msg;
      }
      case 'message.cancel':
        return this.cancelMessage(String(p.id ?? ''));
      case 'connect':
        return this.connectSessions(String(p.a), String(p.b), typeof p.note === 'string' ? p.note : undefined);
      case 'settings.update': {
        const cur = this.store.data.settings;
        const patch = (p.patch && typeof p.patch === 'object' ? p.patch : {}) as Partial<HubSettings>;
        const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
        const next: HubSettings = {
          theme: patch.theme === 'light' || patch.theme === 'dark' || patch.theme === 'system' ? patch.theme : cur.theme,
          font: patch.font === 'default' || patch.font === 'comic' || patch.font === 'custom' ? patch.font : cur.font,
          customFont: 'customFont' in patch ? cleanFontNames(patch.customFont) : cur.customFont,
          customMono: 'customMono' in patch ? cleanFontNames(patch.customMono) : cur.customMono,
          groupBy: patch.groupBy === 'repo' || patch.groupBy === 'machine' ? patch.groupBy : cur.groupBy,
          notifyNeedsYou: bool(patch.notifyNeedsYou, cur.notifyNeedsYou),
          notifyDone: bool(patch.notifyDone, cur.notifyDone),
          cacheWarnMinutes: clampNum(patch.cacheWarnMinutes, 1, 59, cur.cacheWarnMinutes),
          recentHours: clampNum(patch.recentHours, 1, 24 * 30, cur.recentHours),
          hideHeadless: bool(patch.hideHeadless, cur.hideHeadless),
          githubRefreshSec: clampNum(patch.githubRefreshSec, 60, 86_400, cur.githubRefreshSec),
          repoPrefs: { ...cur.repoPrefs },
          // null clears it (back to: repos with live sessions first, then by name)
          repoOrder:
            'repoOrder' in patch
              ? Array.isArray(patch.repoOrder)
                ? [...new Set(patch.repoOrder.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 300))].slice(0, 500)
                : undefined
              : cur.repoOrder,
        };
        const ids = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 300))].slice(0, max) : []);
        next.archivedWorktrees = 'archivedWorktrees' in patch ? ids(patch.archivedWorktrees, 1000) : cur.archivedWorktrees;
        // kept by the hub (not settable); a worktree taken out of the archive is on the map for good again
        const unarchived = (cur.archivedWorktrees ?? []).filter((id) => !next.archivedWorktrees?.includes(id));
        next.keptWorktrees = cur.keptWorktrees || unarchived.length ? [...new Set([...(cur.keptWorktrees ?? []), ...unarchived])] : undefined;
        // orders merge per list; an empty list removes it
        next.order = { ...cur.order };
        if (patch.order && typeof patch.order === 'object') {
          for (const [k, v] of Object.entries(patch.order)) {
            if (k.length > 300) continue;
            const list = ids(v, 200);
            if (list.length) next.order[k] = list;
            else delete next.order[k];
          }
          const keys = Object.keys(next.order);
          for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete next.order[k];
        }
        if (patch.repoPrefs && typeof patch.repoPrefs === 'object') {
          for (const [repoId, prefs] of Object.entries(patch.repoPrefs)) {
            if (!prefs || typeof prefs !== 'object') continue;
            const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined);
            next.repoPrefs[repoId] = { worktreePathTemplate: str(prefs.worktreePathTemplate), branchTemplate: str(prefs.branchTemplate) };
          }
        }
        this.store.data.settings = next;
        this.store.save();
        if (next.githubRefreshSec !== cur.githubRefreshSec) this.github.setInterval(next.githubRefreshSec);
        this.queuePatch({ settings: next });
        return next;
      }
      case 'machine.update': {
        const id = String(p.machineId);
        const rec = this.store.data.machines[id];
        const m = this.machines.get(id);
        if (!rec || !m) throw new Error('unknown machine');
        if (typeof p.label === 'string') rec.label = p.label.trim() || undefined;
        if (typeof p.hue === 'number') rec.hue = p.hue;
        if ('ssh' in p) {
          const raw = typeof p.ssh === 'string' ? p.ssh.trim() : '';
          const target = raw ? sshTarget(raw) : undefined;
          if (raw && !target) throw new Error('not an ssh target: use an alias from ~/.ssh/config, user@host or user@host:port');
          rec.ssh = target;
        }
        this.store.save();
        const next = { ...m, label: rec.label ?? rec.info.label, hue: rec.hue, ssh: rec.ssh };
        this.machines.set(id, next);
        this.queueUpsert('machines', [next]);
        return next;
      }
      case 'remote.update': {
        if (typeof p.tailcatPath === 'string') await this.remote.setTailcatPath(p.tailcatPath);
        if (typeof p.enabled === 'boolean') await this.remote.setEnabled(p.enabled);
        return this.remote.view();
      }
      case 'remote.device.add':
        return this.remote.addDevice(p.key, p.name);
      case 'remote.device.remove':
        return this.remote.removeDevice(p.key);
      case 'remote.newAddress':
        return this.remote.newAddress();
      case 'machine.forget': {
        const id = String(p.machineId);
        if (this.agents.has(id)) throw new Error('machine is online');
        this.store.forgetMachine(id);
        this.machines.delete(id);
        this.queueRemove('machines', [id]);
        this.applySnapshot(id, { sessions: [], repos: [], worktrees: [] }, false);
        return { ok: true };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  /**
   * A terminal in a folder of a machine: on that machine, or, when the hub PC reaches it with ssh,
   * here, logged in there and in that folder.
   */
  private openTerminal(machineId: string, cwd: string, title?: string): Promise<unknown> {
    const ssh = this.store.data.machines[machineId]?.ssh;
    if (ssh && machineId !== this.opts.machineId && this.agents.has(this.opts.machineId)) {
      const m = this.machines.get(machineId);
      return this.agentFor(this.opts.machineId).call('ssh.shell', { target: ssh, cwd, platform: m?.platform, pwsh: m?.pwsh, title });
    }
    return this.agentFor(machineId).call('terminal.open', { cwd, title });
  }

  private async startSession(p: Record<string, any>): Promise<unknown> {
    const machineId = String(p.machineId ?? '');
    const agent = this.agentFor(machineId);
    let cwd = typeof p.cwd === 'string' ? p.cwd : '';
    if (p.checkout && typeof p.worktreeId === 'string') {
      // an existing worktree, switched to another (or a new) branch first
      const wt = this.worktrees.get(p.worktreeId);
      if (!wt || wt.machineId !== machineId) throw new Error('unknown worktree');
      const c = p.checkout as { branch?: unknown; create?: unknown; base?: unknown };
      try {
        await agent.call('worktree.checkout', { path: wt.path, branch: String(c.branch ?? ''), create: c.create === true, base: typeof c.base === 'string' && c.base.trim() ? c.base.trim() : undefined });
      } catch (err) {
        if (/unknown method/.test(String(err))) throw new Error(`clamux on ${this.machines.get(machineId)?.label ?? 'that machine'} is too old to switch branches: update it`);
        throw err;
      }
    }
    if (p.worktree) {
      const w = p.worktree as { repoId: string; path: string; branch: string; base?: string; createBranch: boolean };
      const r = (await agent.call('worktree.create', w)) as { path: string };
      cwd = p.subpath ? joinPath(r.path, String(p.subpath)) : r.path;
    }
    if (!cwd) throw new Error('pick a folder');
    const sessionId = randomUUID();
    const key = `${machineId}|${sessionId}`;
    const meta: SessionMeta = { ackAt: Date.now() };
    if (p.issue && typeof p.issue.number === 'number') meta.issue = { repoId: String(p.issue.repoId), number: p.issue.number } as IssueKey;
    if (typeof p.label === 'string' && p.label.trim()) meta.label = p.label.trim();
    const pending = this.store.data.pending;
    for (const [k, v] of Object.entries(pending)) if (Date.now() - v.createdAt > 86_400_000) delete pending[k]; // starts that never showed up
    pending[key] = { meta, createdAt: Date.now() };
    this.store.save();
    const background = p.background === true;
    const r = (await agent.call('session.start', { cwd, sessionId, name: p.name, prompt: p.prompt, title: p.label ?? p.name, model: p.model, effort: p.effort, remoteControl: p.remoteControl === true, background })) as { key?: unknown; trust?: unknown } | undefined;
    // a background session gets its id from Claude Code: what clamux keeps for it moves there
    // (an older agent starts it in a terminal under the id given, so nothing moves)
    const realKey = typeof r?.key === 'string' ? r.key : undefined;
    if (background && realKey !== key) {
      if (realKey) pending[realKey] = pending[key]!;
      delete pending[key];
      this.store.save();
    }
    return { ok: true, key: background ? realKey : key, cwd, trust: r?.trust === true || undefined };
  }

  private async connectSessions(aKey: string, bKey: string, note?: string): Promise<SessionLink> {
    const a = this.views.get(aKey);
    const b = this.views.get(bKey);
    if (!a || !b) throw new Error('unknown session');
    if (a.key === b.key) throw new Error('pick two different sessions');
    const link = this.touchLink(a.key, b.key, 'user', note);
    const intro = (me: SessionView, other: SessionView) => {
      const same = me.machineId === other.machineId && other.peerName;
      return [
        `The user connected you with another Claude session so the two of you can coordinate: ${this.describe(other)}.`,
        note ? `Why: ${note}` : '',
        `Send it a message with: clamux-msg send ${other.handle} "<message>"`,
        same ? `(It is on this machine, so Claude Code's own SendMessage to "${other.peerName}" works too.)` : '',
        'Messages from it will reach you automatically. Briefly introduce what you are working on, then carry on with your task.',
      ]
        .filter(Boolean)
        .join('\n');
    };
    await this.sendRaw(a, intro(a, b));
    await this.sendRaw(b, intro(b, a));
    return link;
  }

  private async sendRaw(target: SessionView, text: string): Promise<void> {
    const msg: ClamuxMessage = { id: randomUUID(), from: 'user', to: target.key, text, at: Date.now(), state: 'queued' };
    await this.deliver(msg);
  }
}

/** Entries of an untrusted array that are objects owned by `machineId` and pass `check`. */
function owned<T extends { machineId: string }>(xs: unknown, machineId: string, check: (x: T) => boolean): T[] {
  if (!Array.isArray(xs)) return [];
  return xs.filter((x): x is T => !!x && typeof x === 'object' && (x as T).machineId === machineId && check(x as T));
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

function deliveryNote(msg: ClamuxMessage, target: SessionView | undefined): string {
  if (msg.state === 'delivered') return 'delivered';
  if (!target) return 'queued';
  if (target.presence !== 'live') return 'queued: that session is not running; it will get the message when it is resumed with the clamux plugin enabled';
  if (!target.mailbox) return 'queued: that session has no clamux mailbox yet (plugin not enabled there, or it has not finished a turn since); it will get the message when it does';
  return 'queued';
}

export type { MachineInfo };
