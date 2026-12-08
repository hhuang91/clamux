/**
 * The per-machine agent: watches Claude Code's local state (live registry, transcripts,
 * hook events), resolves every session to a repo / worktree, and executes actions
 * (terminals, resume, new sessions, worktrees) for the hub.
 */
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentDelta, AgentEntities, AgentEvent, PeerInfo } from '../shared/protocol.js';
import type { MachineInfo, RepoInfo, SessionActivity, SessionInfo, SessionPresence, WorktreeInfo } from '../shared/types.js';
import { baseName, relativeInside } from '../shared/paths.js';
import type { ClamuxConfig } from '../util/config.js';
import { VERSION, clamuxHome } from '../util/config.js';
import { which } from '../util/exec.js';
import { JsonStore } from '../util/jsonFile.js';
import { logger } from '../util/log.js';
import { git, normPath, pathKey, RepoScanner, type DirMemory } from './git.js';
import { HookIngest, type HookEnvelope } from './hooks.js';
import { assertUuid, Launcher, logLaunch, sanitizeName, writePromptFile } from './launcher.js';
import { Mailbox } from './mailbox.js';
import { SessionRegistry } from './registry.js';
import { TranscriptIndex } from './transcripts.js';

const log = logger('agent');

interface AgentMemory {
  /** Sessions seen live, so a crash / forced reboot can be detected on the next start. */
  live: Record<string, { pid: number; cwd: string; lastSeen: number; name?: string }>;
  /** Sessions that exited cleanly. */
  ended: Record<string, { at: number; reason?: string }>;
  /** Interrupted sessions the user dismissed. */
  forgotten: Record<string, number>;
  dirs: Record<string, DirMemory>;
}

export interface HubLink {
  call(method: string, params: unknown): Promise<unknown>;
}

export interface AgentOptions {
  config: ClamuxConfig;
  isHub: boolean;
  claudeDir: string;
  label?: string;
}

function mapStatus(status: string | undefined): SessionActivity {
  switch (status) {
    case 'busy':
      return 'working';
    case 'idle':
      return 'idle';
    case undefined:
      return 'unknown';
    default:
      return 'waiting'; // 'waiting', 'blocked', ...
  }
}

const DAY = 86_400_000;

export class Agent extends EventEmitter {
  readonly machine: MachineInfo;
  readonly registry: SessionRegistry;
  readonly transcripts: TranscriptIndex;
  readonly repos: RepoScanner;
  readonly hooks: HookIngest;
  readonly mailbox = new Mailbox();
  readonly launcher: Launcher;
  hub: HubLink | undefined;

  private readonly memory: JsonStore<AgentMemory>;
  private readonly dirMemory = new Map<string, DirMemory>();
  private readonly sessions = new Map<string, SessionInfo>(); // by sessionId
  private readonly sent = { sessions: new Map<string, string>(), repos: new Map<string, string>(), worktrees: new Map<string, string>() };
  private readonly seenLive = new Set<string>();
  private dirty = new Set<string>();
  private dirtyAll = true;
  private flushTimer: NodeJS.Timeout | undefined;
  private timers: NodeJS.Timeout[] = [];
  private started = false;

  constructor(readonly opts: AgentOptions) {
    super();
    const home = clamuxHome();
    const claudeDir = opts.claudeDir;
    this.launcher = new Launcher(opts.config.terminal, opts.config.editor);
    this.machine = {
      id: opts.config.machineId,
      hostname: os.hostname(),
      label: opts.label ?? opts.config.machineLabel ?? os.hostname(),
      platform: process.platform,
      user: os.userInfo().username,
      homeDir: os.homedir(),
      claudeDir,
      agentVersion: VERSION,
      hookPort: opts.config.agent.port,
      capabilities: {
        git: !!which('git'),
        gh: !!which('gh'),
        claude: !!which('claude'),
        terminal: process.platform === 'win32' || process.platform === 'darwin' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY,
        terminalName: this.launcher.terminalName,
        editor: this.launcher.hasEditor,
      },
    };
    this.memory = new JsonStore<AgentMemory>(path.join(home, 'agent-memory.json'), { live: {}, ended: {}, forgotten: {}, dirs: {} }, 1500);
    const mem = this.memory.data;
    mem.live ??= {};
    mem.ended ??= {};
    mem.forgotten ??= {};
    mem.dirs ??= {};
    for (const [k, v] of Object.entries(mem.dirs)) this.dirMemory.set(k, v);
    this.registry = new SessionRegistry(path.join(claudeDir, 'sessions'));
    this.transcripts = new TranscriptIndex(path.join(claudeDir, 'projects'), path.join(home, 'transcript-cache.json'));
    this.repos = new RepoScanner(this.machine.id, this.dirMemory);
    this.hooks = new HookIngest(path.join(home, 'spool'));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.registry.on('change', (ids: string[]) => this.markDirty(ids));
    this.transcripts.on('change', (ids: string[]) => this.markDirty(ids));
    this.repos.on('change', () => {
      this.persistDirs();
      this.markAll();
    });
    this.hooks.on('event', (sessionId: string, event: string) => {
      this.markDirty([sessionId]);
      this.onHook(sessionId, event);
    });
    this.hooks.on('replay', (sessionId: string) => this.markDirty([sessionId]));
    this.mailbox.on('state', (sessionId: string) => this.markDirty([sessionId]));
    this.mailbox.on('delivered', (sessionId: string, ids: string[]) => {
      void this.hub?.call('message.delivered', { sessionId, machineId: this.machine.id, messageIds: ids }).catch(() => undefined);
    });

    await this.hooks.replaySpool();
    await Promise.all([this.registry.start(), this.transcripts.start()]);
    for (const e of this.registry.entries.values()) if (e.alive) this.seenLive.add(e.sessionId);
    this.repos.start();
    const extra = (this.opts.config.extraRepos ?? []).filter((d) => existsSync(d));
    await this.repos.resolveDirs([...this.allDirs(), ...extra]);
    this.markAll();
    this.flush();
    this.timers.push(setInterval(() => this.markAll(), 10_000));
    void this.repos.refreshStatusesNow();
    log.info(`watching ${this.sessions.size} sessions in ${this.repos.repos.size} repos`);
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.registry.stop();
    this.transcripts.stop();
    this.repos.stop();
    this.memory.flush();
  }

  snapshot(): AgentEntities {
    return {
      sessions: [...this.sessions.values()],
      repos: [...this.repos.repos.values()],
      worktrees: [...this.repos.worktrees.values()],
    };
  }

  sessionById(sessionId: string): SessionInfo | undefined {
    return this.sessions.get(sessionId);
  }

  // ───────────────────────────── recompute ─────────────────────────────

  private markDirty(ids: Iterable<string>): void {
    for (const id of ids) this.dirty.add(id);
    this.scheduleFlush();
  }

  private markAll(): void {
    this.dirtyAll = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 100);
  }

  private allSessionIds(): Set<string> {
    const ids = new Set<string>([...this.transcripts.sessionIds(), ...this.registry.sessionIds(), ...Object.keys(this.memory.data.live), ...this.sessions.keys()]);
    return ids;
  }

  private allDirs(): Set<string> {
    const dirs = new Set<string>();
    for (const e of this.registry.entries.values()) dirs.add(e.cwd);
    for (const f of this.transcripts.files.values()) {
      if (f.meta.cwd) dirs.add(f.meta.cwd);
      if (f.meta.originCwd) dirs.add(f.meta.originCwd);
    }
    return dirs;
  }

  private flush(): void {
    const ids = this.dirtyAll ? this.allSessionIds() : new Set(this.dirty);
    this.dirtyAll = false;
    this.dirty.clear();
    const upSessions: SessionInfo[] = [];
    const rmSessions: string[] = [];
    const newDirs = new Set<string>();
    for (const id of ids) {
      const s = this.build(id);
      if (!s) {
        if (this.sessions.delete(id)) {
          const key = `${this.machine.id}|${id}`;
          this.sent.sessions.delete(key);
          rmSessions.push(key);
        }
        continue;
      }
      this.sessions.set(id, s);
      if (!s.repoId && s.cwdExists) newDirs.add(s.cwd);
      const json = JSON.stringify(s);
      if (this.sent.sessions.get(s.key) !== json) {
        this.sent.sessions.set(s.key, json);
        upSessions.push(s);
      }
    }
    this.updateMemory();
    const upRepos = diffInto([...this.repos.repos.values()], (r) => r.key, this.sent.repos);
    const upWts = diffInto([...this.repos.worktrees.values()], (w) => w.id, this.sent.worktrees);
    const delta: AgentDelta = { t: 'delta', upsert: {}, remove: {} };
    if (upSessions.length) delta.upsert.sessions = upSessions;
    if (rmSessions.length) delta.remove.sessions = rmSessions;
    if (upRepos.length) delta.upsert.repos = upRepos;
    if (upWts.length) delta.upsert.worktrees = upWts;
    if (upSessions.length || rmSessions.length || upRepos.length || upWts.length) this.emit('delta', delta);
    // temperature for git status polling
    const hot = new Set<string>();
    const warm = new Set<string>();
    const recent = Date.now() - 7 * DAY;
    for (const s of this.sessions.values()) {
      if (!s.worktreeId) continue;
      if (s.presence === 'live') hot.add(s.worktreeId);
      if ((s.lastActivityAt ?? 0) > recent || s.presence !== 'ended') warm.add(s.worktreeId);
    }
    this.repos.setTemperature(hot, warm);
    if (newDirs.size) void this.repos.resolveDirs(newDirs);
  }

  private build(sessionId: string): SessionInfo | undefined {
    const live = this.registry.liveBySession(sessionId);
    const stale = live ? undefined : this.registry.staleBySession(sessionId);
    const tf = this.transcripts.bySession(sessionId);
    const t = tf?.meta;
    const h = this.hooks.states.get(sessionId);
    const mem = this.memory.data.live[sessionId];
    const endedMem = this.memory.data.ended[sessionId];
    const forgotten = this.memory.data.forgotten[sessionId];
    // Sessions that only ever saw slash commands (e.g. "/effort max", then /resume elsewhere) are noise.
    const hasContent = !!t && (!!t.firstPrompt || !!t.aiTitle || !!t.agentName);
    if (!live && !stale && !mem && !hasContent) return undefined;

    let presence: SessionPresence = 'ended';
    if (live) presence = 'live';
    // We watched it run and its registry file is gone (not left behind): a normal exit or /clear.
    else if (this.seenLive.has(sessionId) && !stale) presence = 'ended';
    // A registry file left by a dead process, or live in an earlier run and gone without an exit.
    else if ((stale || mem) && !h?.ended && !endedMem && !forgotten) presence = 'interrupted';

    // latest cwd wins
    const cands: [string | undefined, number][] = [
      [t?.cwd, t?.lastAt ?? 0],
      [h?.cwd, h?.lastEventAt ?? 0],
      [live?.cwd ?? stale?.cwd, live?.startedAt ?? stale?.startedAt ?? 0],
      [mem?.cwd, 1],
    ];
    let cwd = '';
    let best = -1;
    for (const [c, at] of cands) if (c && at > best) [cwd, best] = [c, at];
    if (!cwd) return undefined;
    const cwdExists = existsSync(cwd);

    let activity: SessionActivity = 'unknown';
    const notice = h?.notice;
    const lastTranscriptAt = t?.lastAt ?? 0;
    const noticeFresh = !!notice && notice.at >= lastTranscriptAt - 1500;
    if (live) {
      activity = mapStatus(live.status);
      if (noticeFresh && (notice!.kind === 'permission' || notice!.kind === 'question')) activity = 'waiting';
      if (activity === 'unknown' && h) {
        activity = (h.promptAt ?? 0) > (h.stoppedAt ?? 0) ? 'working' : 'idle';
      }
    }

    const located = this.repos.locate(cwd) ?? (t?.originCwd && t.originCwd !== cwd ? this.repos.locate(t.originCwd) : undefined);
    const lastAssistant =
      h?.lastAssistant && (h.stoppedAt ?? 0) > (t?.lastAssistantAt ?? 0)
        ? { text: h.lastAssistant, at: h.stoppedAt }
        : { text: t?.lastAssistantText, at: t?.lastAssistantAt };
    const bridge = live?.bridgeSessionId ?? stale?.bridgeSessionId;
    const remoteUrl = bridge?.startsWith('session_') ? `https://claude.ai/code/${bridge}` : t?.remoteUrl;

    const s: SessionInfo = {
      key: `${this.machine.id}|${sessionId}`,
      sessionId,
      machineId: this.machine.id,
      presence,
      activity,
      pid: live?.pid ?? stale?.pid,
      cwd,
      originCwd: t?.originCwd,
      cwdExists,
      transcriptPath: tf?.path,
      transcriptBytes: tf?.size,
      repoId: located?.repoId,
      worktreeId: located?.worktreeId,
      subpath: located?.subpath,
      peerName: live?.name ?? stale?.name ?? mem?.name,
      peerNameSource: live?.nameSource,
      agentName: t?.agentName,
      aiTitle: t?.aiTitle ?? h?.title,
      firstPrompt: t?.firstPrompt,
      lastPrompt: t?.lastPrompt,
      lastPromptAt: t?.lastPromptAt ?? h?.promptAt,
      lastAssistantText: lastAssistant.text,
      lastAssistantAt: lastAssistant.at,
      awaySummary: t?.awaySummary,
      awaySummaryAt: t?.awaySummaryAt,
      startedAt: live?.startedAt ?? t?.firstAt ?? stale?.startedAt,
      // registry timestamps also move on heartbeats, so they only count when nothing better is known
      lastActivityAt: maxOf(t?.lastAt, h?.lastEventAt) ?? live?.statusUpdatedAt ?? live?.startedAt,
      statusSince: live?.statusUpdatedAt,
      turnEndedAt: maxOf(t?.turnEndedAt, h?.stoppedAt),
      endedAt: presence === 'live' ? undefined : (h?.ended?.at ?? endedMem?.at ?? stale?.updatedAt ?? mem?.lastSeen ?? t?.lastAt),
      endReason: h?.ended?.reason ?? endedMem?.reason,
      gitBranch: t?.gitBranch,
      model: t?.model,
      permissionMode: t?.permissionMode,
      version: live?.version ?? t?.version,
      entrypoint: live?.entrypoint ?? t?.entrypoint,
      kind: live?.kind,
      promptCount: t?.promptCount,
      toolCount: t?.toolCount,
      countsPartial: t?.partial || undefined,
      contextTokens: t?.contextTokens,
      cacheTtlSec: t?.cacheTtlSec,
      cacheExpiresAt: t?.lastApiAt ? t.lastApiAt + (t.cacheTtlSec ?? 300) * 1000 : undefined,
      lastTool: t?.lastTool,
      todos: t?.todos,
      sentMessages: t?.sentMessages.slice(-12),
      issueMentions: t?.issueMentions.length ? t.issueMentions.slice(0, 12) : undefined,
      remote: bridge || remoteUrl ? { bridgeSessionId: bridge, url: remoteUrl } : undefined,
      pendingNotice: noticeFresh && presence === 'live' ? notice : undefined,
      subagentsActive: this.transcripts.subagentsActive(sessionId) || undefined,
      hooked: h ? true : undefined,
      mailbox: this.mailbox.hasWaiter(sessionId) || undefined,
    };
    return s;
  }

  private updateMemory(): void {
    const mem = this.memory.data;
    const now = Date.now();
    let changed = false;
    const rebuild: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.presence === 'live') {
        this.seenLive.add(s.sessionId);
        const prev = mem.live[s.sessionId];
        if (!prev || prev.pid !== s.pid || prev.cwd !== s.cwd || now - prev.lastSeen > 60_000 || prev.name !== s.peerName) {
          mem.live[s.sessionId] = { pid: s.pid ?? 0, cwd: s.cwd, lastSeen: now, name: s.peerName };
          changed = true;
        }
        // running again (resumed): an earlier clean exit must not hide a later crash
        if (mem.forgotten[s.sessionId] || mem.ended[s.sessionId]) {
          delete mem.forgotten[s.sessionId];
          delete mem.ended[s.sessionId];
          changed = true;
        }
      } else if (this.mailbox.waitingFor(s.sessionId) > 60_000) {
        // a mailbox hook left behind by a session that is gone (crash): release it
        this.mailbox.close(s.sessionId);
      }
    }
    for (const id of Object.keys(mem.live)) {
      if (this.registry.liveBySession(id)) continue;
      const stale = this.registry.staleBySession(id);
      const h = this.hooks.states.get(id);
      // We watched it run and its registry file vanished: it exited normally (or /clear'd).
      if ((this.seenLive.has(id) && !stale) || h?.ended) {
        mem.ended[id] = { at: h?.ended?.at ?? now, reason: h?.ended?.reason };
        delete mem.live[id];
        changed = true;
        rebuild.push(id);
        this.mailbox.close(id);
      } else if (now - mem.live[id]!.lastSeen > 14 * DAY) {
        delete mem.live[id];
        changed = true;
        rebuild.push(id);
      }
    }
    for (const [id, e] of Object.entries(mem.ended)) {
      if (now - e.at > 30 * DAY) {
        delete mem.ended[id];
        changed = true;
      }
    }
    // hook state of sessions that have been quiet for days
    for (const [id, st] of this.hooks.states) {
      if (now - st.lastEventAt > 3 * DAY && !this.registry.liveBySession(id)) this.hooks.states.delete(id);
    }
    if (changed) this.memory.save();
    if (rebuild.length) this.markDirty(rebuild);
  }

  private persistDirs(): void {
    const dirs: Record<string, DirMemory> = {};
    for (const [k, v] of this.dirMemory) dirs[k] = v;
    this.memory.data.dirs = dirs;
    this.memory.save();
  }

  private onHook(sessionId: string, event: string): void {
    const s = this.sessions.get(sessionId) ?? this.build(sessionId);
    const st = this.hooks.states.get(sessionId);
    const ev: AgentEvent = {
      type: 'hook',
      sessionKey: `${this.machine.id}|${sessionId}`,
      event,
      notice: st?.notice,
      at: Date.now(),
      detail: s?.aiTitle ?? s?.lastPrompt,
    };
    this.emit('event', ev);
  }

  // ───────────────────────────── local endpoints ─────────────────────────────

  ingestHook(env: HookEnvelope): void {
    this.hooks.ingest(env);
  }

  /** Identify the session a local helper process belongs to. */
  identify(q: { session?: string; socket?: string; cwd?: string }): SessionInfo | undefined {
    if (q.session && this.sessions.has(q.session)) return this.sessions.get(q.session);
    if (q.socket) {
      const e = this.registry.bySocket(q.socket);
      if (e) return this.sessions.get(e.sessionId);
    }
    if (q.cwd) {
      const live = [...this.sessions.values()].filter((s) => s.presence === 'live' && relativeInside(s.cwd, q.cwd!) !== undefined);
      if (live.length === 1) return live[0];
    }
    return undefined;
  }

  async listPeers(): Promise<PeerInfo[]> {
    if (!this.hub) throw new Error('not connected to a clamux hub');
    return (await this.hub.call('peers.list', {})) as PeerInfo[];
  }

  async sendFrom(fromSessionId: string, to: string, text: string): Promise<unknown> {
    if (!this.hub) throw new Error('not connected to a clamux hub');
    return this.hub.call('message.send', { fromKey: `${this.machine.id}|${fromSessionId}`, to, text });
  }

  // ───────────────────────────── RPC from the hub ─────────────────────────────

  /** A folder actions may target: a known worktree (or inside one), a session folder, or a repo checkout. */
  private knownDir(p: unknown): string {
    if (typeof p !== 'string' || !p) throw new Error('missing folder');
    const dir = normPath(p);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`folder not found: ${dir}`);
    const k = pathKey(dir);
    for (const wt of this.repos.worktrees.values()) if (relativeInside(wt.path, dir) !== undefined) return dir;
    for (const r of this.repos.repos.values()) if (relativeInside(r.mainPath, dir) !== undefined) return dir;
    for (const s of this.sessions.values()) {
      if (pathKey(s.cwd) === k || (s.originCwd && pathKey(s.originCwd) === k)) return dir;
    }
    for (const extra of this.opts.config.extraRepos ?? []) if (relativeInside(extra, dir) !== undefined) return dir;
    throw new Error(`not a folder clamux knows about: ${dir}`);
  }

  async call(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'terminal.open': {
        const cwd = this.knownDir(p.cwd);
        const cmd = await this.launcher.open(cwd, String(p.title ?? baseName(cwd)));
        logLaunch('terminal', cmd);
        return { ok: true };
      }
      case 'session.resume': {
        const id = String(p.sessionId);
        assertUuid(id);
        const s = this.sessions.get(id);
        if (s?.presence === 'live' && !p.force) throw new Error(`this session is still running (pid ${s.pid}); open a terminal instead`);
        const wt = s?.worktreeId ? this.repos.worktrees.get(s.worktreeId) : undefined;
        const candidates = [typeof p.cwd === 'string' && p.cwd ? this.knownDir(p.cwd) : undefined, s?.cwd, s?.originCwd, wt?.path];
        const cwd = candidates.find((d) => !!d && existsSync(d)) ?? os.homedir();
        const title = String(p.title ?? s?.agentName ?? s?.aiTitle ?? baseName(cwd));
        const cmd = await this.launcher.open(cwd, `↻ ${title}`, { resume: id });
        logLaunch('resume', cmd);
        if (this.memory.data.forgotten[id]) delete this.memory.data.forgotten[id];
        return { ok: true, cwd };
      }
      case 'session.start': {
        const id = String(p.sessionId);
        assertUuid(id);
        const cwd = this.knownDir(p.cwd);
        const prompt = typeof p.prompt === 'string' && p.prompt.trim() ? p.prompt : undefined;
        const promptFile = prompt ? writePromptFile(id, this.launcher.preparePrompt(prompt)) : undefined;
        const name = sanitizeName(typeof p.name === 'string' ? p.name : undefined);
        const cmd = await this.launcher.open(cwd, String(p.title ?? name ?? baseName(cwd)), { sessionId: id, name, promptFile });
        logLaunch('new session', cmd);
        return { ok: true, sessionId: id, key: `${this.machine.id}|${id}` };
      }
      case 'folder.open':
        await this.launcher.openFolder(this.knownDir(p.path));
        return { ok: true };
      case 'editor.open':
        await this.launcher.openEditor(this.knownDir(p.path));
        return { ok: true };
      case 'worktree.create':
        return this.createWorktree(p);
      case 'session.conversation': {
        const id = String(p.sessionId);
        assertUuid(id);
        return this.transcripts.conversation(id, typeof p.limit === 'number' ? p.limit : 80);
      }
      case 'git.refresh': {
        if (typeof p.worktreeId === 'string') {
          const wt = this.repos.worktrees.get(p.worktreeId);
          const repo = wt ? this.repos.repoById(wt.repoId) : undefined;
          if (repo) await this.repos.refreshRepo(repo.commonDir, repo.mainPath);
          await this.repos.refreshStatus(p.worktreeId);
        } else {
          await this.repos.refreshAllRepos();
          await Promise.all([...this.repos.worktrees.keys()].map((id) => this.repos.refreshStatus(id)));
        }
        return { ok: true };
      }
      case 'session.forget': {
        const id = String(p.sessionId);
        this.memory.data.forgotten[id] = Date.now();
        delete this.memory.data.live[id];
        this.memory.save();
        this.markDirty([id]);
        return { ok: true };
      }
      case 'mailbox.deliver': {
        const id = String(p.sessionId);
        const state = this.mailbox.deliver(id, { messageId: String(p.messageId), text: String(p.text), at: Date.now() });
        return { state };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  private async createWorktree(p: Record<string, unknown>): Promise<unknown> {
    const repoId = String(p.repoId ?? '');
    const repo = this.repos.repoById(repoId);
    if (!repo) throw new Error(`repo not found on ${this.machine.label}: ${repoId}`);
    const target = typeof p.path === 'string' ? p.path.trim() : '';
    if (!target || !path.isAbsolute(target)) throw new Error('worktree path must be absolute');
    const dest = normPath(target);
    if (existsSync(dest)) throw new Error(`folder already exists: ${dest}`);
    const branch = String(p.branch ?? '').trim();
    if (!branch || branch.startsWith('-')) throw new Error('branch name required');
    const check = await git(repo.mainPath, ['check-ref-format', '--branch', branch]);
    if (!check.ok) throw new Error(`invalid branch name: ${branch}`);
    const base = typeof p.base === 'string' && p.base.trim() ? p.base.trim() : undefined;
    if (base) {
      // must name a commit (and can never be read as an option)
      const ok = !base.startsWith('-') && (await git(repo.mainPath, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])).ok;
      if (!ok) throw new Error(`"${base}" is not a branch or commit in ${repo.name} (try fetching first)`);
    }
    const args = p.createBranch ? ['worktree', 'add', '-b', branch, dest, ...(base ? [base] : [])] : ['worktree', 'add', dest, branch];
    const r = await git(repo.mainPath, args, 120_000);
    if (!r.ok) throw new Error(r.err.trim() || 'git worktree add failed');
    await this.repos.refreshRepo(repo.commonDir, repo.mainPath);
    const id = this.repos.wtId(dest);
    await this.repos.refreshStatus(id);
    log.info(`created worktree ${dest} (${branch})`);
    return { ok: true, path: dest, worktreeId: id };
  }
}

function maxOf(...vals: (number | undefined)[]): number | undefined {
  let m: number | undefined;
  for (const v of vals) if (typeof v === 'number' && (m === undefined || v > m)) m = v;
  return m;
}

function diffInto<T>(items: T[], keyOf: (t: T) => string, sent: Map<string, string>): T[] {
  const out: T[] = [];
  for (const it of items) {
    const k = keyOf(it);
    const json = JSON.stringify(it);
    if (sent.get(k) !== json) {
      sent.set(k, json);
      out.push(it);
    }
  }
  return out;
}

export type { RepoInfo, WorktreeInfo };
