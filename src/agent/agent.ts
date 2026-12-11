/**
 * The per-machine agent: watches Claude Code's local state (live registry, transcripts,
 * hook events), resolves every session to a repo / worktree, and executes actions
 * (terminals, resume, new sessions, worktrees) for the hub.
 */
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentDelta, AgentEntities, AgentEvent, BranchList, MachinePatch, PeerInfo } from '../shared/protocol.js';
import type { MachineInfo, RepoInfo, SessionActivity, SessionInfo, SessionPlugin, SessionPresence, SessionUsage, WorktreeInfo } from '../shared/types.js';
import { baseName, relativeInside } from '../shared/paths.js';
import type { ClamuxConfig } from '../util/config.js';
import { VERSION, clamuxHome } from '../util/config.js';
import { which } from '../util/exec.js';
import { JsonStore } from '../util/jsonFile.js';
import { logger } from '../util/log.js';
import { git, normPath, pathKey, RepoScanner, type DirMemory } from './git.js';
import { HookIngest, type HookEnvelope } from './hooks.js';
import { assertUuid, Launcher, logLaunch, sanitizeEffort, sanitizeModel, sanitizeName, writePromptFile, type ClaudeCommand } from './launcher.js';
import { Mailbox } from './mailbox.js';
import { previewFile } from './artifacts.js';
import { installStatusLine, LIMITS_FILE, readPlanLimits, statusLineSetup } from './planLimits.js';
import { bundledPluginVersion, readPluginInstall, type PluginInstall } from './pluginState.js';
import { isBgId, lastLine, notTrusted, parseBackgrounded, sshAttachCommand, sshShellCommand, startupQuestion } from './background.js';
import { sshTarget } from '../shared/ssh.js';
import { SessionRegistry, type RegistryEntry } from './registry.js';
import { TranscriptIndex } from './transcripts.js';
import { UsageIndex } from './usage.js';

const log = logger('agent');

interface AgentMemory {
  /** Sessions seen live, so a crash / forced reboot can be detected on the next start. */
  live: Record<string, { pid: number; cwd: string; lastSeen: number; name?: string }>;
  /** Sessions that exited cleanly. */
  ended: Record<string, { at: number; reason?: string }>;
  /** Interrupted sessions the user dismissed. */
  forgotten: Record<string, number>;
  dirs: Record<string, DirMemory>;
  /** Sessions the clamux plugin has been heard from (hook events, mailbox polls), with its version. */
  plugin: Record<string, { v?: string; at: number }>;
  /** Background sessions (claude --bg) and their short ids, kept after they stop. */
  bg: Record<string, { id: string; at: number }>;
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

/** Claude Code's registry status → activity. */
export function mapStatus(status: string | undefined): SessionActivity {
  switch (status) {
    case 'busy':
      return 'working';
    // the turn is over and only a background task still runs: finished, as far as the user is
    // concerned (Claude picks up again by itself when the task ends; the session shows a note)
    case 'shell':
    case 'idle':
      return 'idle';
    case 'waiting':
    case 'blocked':
      return 'waiting';
    default:
      // missing, or a status this clamux does not know yet: decided from hook events instead,
      // never "needs you" by guess (permission prompts and questions also arrive as hooks)
      return 'unknown';
  }
}

const DAY = 86_400_000;

export class Agent extends EventEmitter {
  readonly machine: MachineInfo;
  readonly registry: SessionRegistry;
  readonly transcripts: TranscriptIndex;
  readonly repos: RepoScanner;
  readonly hooks: HookIngest;
  readonly usage: UsageIndex;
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
  /** plan-limits.json, which clamux's status line writes, and when it last changed */
  private limitsFile = '';
  private limitsMtime = 0;
  /**
   * Background sessions clamux started that Claude Code has not registered yet: a question at
   * startup (a new MCP server, say) holds them there, before any hook runs.
   */
  private readonly pendingBg = new Map<string, { bgId: string; cwd: string; name?: string; startedAt: number; question?: string; checkedAt?: number; checking?: boolean }>();
  private started = false;
  private pluginInstall: PluginInstall = { installed: false, enabled: false };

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
      claudePath: which('claude') ?? undefined,
      pwsh: process.platform === 'win32' ? !!which('pwsh') : undefined,
      capabilities: {
        git: !!which('git'),
        gh: !!which('gh'),
        claude: !!which('claude'),
        terminal: process.platform === 'win32' || process.platform === 'darwin' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY,
        terminalName: this.launcher.terminalName,
        editor: this.launcher.hasEditor,
      },
    };
    this.memory = new JsonStore<AgentMemory>(path.join(home, 'agent-memory.json'), { live: {}, ended: {}, forgotten: {}, dirs: {}, plugin: {}, bg: {} }, 1500);
    const mem = this.memory.data;
    mem.live ??= {};
    mem.ended ??= {};
    mem.forgotten ??= {};
    mem.dirs ??= {};
    mem.plugin ??= {};
    mem.bg ??= {};
    for (const [k, v] of Object.entries(mem.dirs)) this.dirMemory.set(k, v);
    this.registry = new SessionRegistry(path.join(claudeDir, 'sessions'));
    this.transcripts = new TranscriptIndex(path.join(claudeDir, 'projects'), path.join(home, 'transcript-cache.json'));
    this.repos = new RepoScanner(this.machine.id, this.dirMemory);
    this.hooks = new HookIngest(path.join(home, 'spool'));
    this.usage = new UsageIndex(path.join(claudeDir, 'projects'), path.join(home, 'usage-cache.json'));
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
      this.notePlugin(sessionId, this.hooks.states.get(sessionId)?.pluginVersion);
      this.markDirty([sessionId]);
      this.onHook(sessionId, event);
    });
    this.hooks.on('replay', (sessionId: string) => this.markDirty([sessionId]));
    this.mailbox.on('state', (sessionId: string) => this.markDirty([sessionId]));
    this.mailbox.on('delivered', (sessionId: string, ids: string[]) => {
      void this.hub?.call('message.delivered', { sessionId, machineId: this.machine.id, messageIds: ids }).catch(() => undefined);
    });

    this.pluginInstall = readPluginInstall(this.opts.claudeDir);
    // plan limits: the status line script in clamux's folder (kept current), and what it saved
    this.machine.statusLineScript = installStatusLine(clamuxHome());
    this.limitsFile = path.join(clamuxHome(), LIMITS_FILE);
    this.checkLimits(true);
    await this.hooks.replaySpool();
    await Promise.all([this.registry.start(), this.transcripts.start()]);
    for (const e of this.registry.entries.values()) if (e.alive) this.seenLive.add(e.sessionId);
    this.repos.start();
    const extra = (this.opts.config.extraRepos ?? []).filter((d) => existsSync(d));
    await this.repos.resolveDirs([...this.allDirs(), ...extra]);
    this.markAll();
    this.flush();
    this.timers.push(setInterval(() => this.markAll(), 10_000));
    this.timers.push(setInterval(() => this.checkPlugin(), 30_000));
    this.timers.push(setInterval(() => this.checkLimits(), 10_000));
    this.timers.push(setInterval(() => this.checkPendingBg(), 4_000));
    // background sessions are remembered for a while after they stop (to show or restart them)
    for (const [k, v] of Object.entries(this.memory.data.bg)) if (Date.now() - v.at > 90 * 86_400_000) delete this.memory.data.bg[k];
    // usage reads whole transcripts the first time: in the background, then refresh the sessions
    void this.usage.start().then(() => this.markAll(), (err) => log.warn('usage scan failed', err));
    void this.repos.refreshStatusesNow();
    log.info(`watching ${this.sessions.size} sessions in ${this.repos.repos.size} repos`);
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.usage.stop();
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
    const ids = new Set<string>([...this.transcripts.sessionIds(), ...this.registry.sessionIds(), ...Object.keys(this.memory.data.live), ...this.sessions.keys(), ...this.pendingBg.keys()]);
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
    const pending = live ? undefined : this.pendingBg.get(sessionId);
    // Sessions that only ever saw slash commands (e.g. "/effort max", then /resume elsewhere) are noise.
    const hasContent = !!t && (!!t.firstPrompt || !!t.aiTitle || !!t.agentName);
    if (!live && !stale && !mem && !hasContent && !pending) return undefined;

    let presence: SessionPresence = 'ended';
    if (live) presence = 'live';
    else if (pending) presence = 'live';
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
      [pending?.cwd, pending?.startedAt ?? 0],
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
    } else if (pending) activity = pending.question ? 'waiting' : 'working';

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
      peerName: live?.name ?? stale?.name ?? mem?.name ?? pending?.name,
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
      startedAt: live?.startedAt ?? t?.firstAt ?? stale?.startedAt ?? pending?.startedAt,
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
      bgId: this.bgIdOf(sessionId, live),
      promptCount: t?.promptCount,
      toolCount: t?.toolCount,
      countsPartial: t?.partial || undefined,
      contextTokens: t?.contextTokens,
      cacheTtlSec: t?.cacheTtlSec,
      cacheExpiresAt: t?.lastApiAt ? t.lastApiAt + (t.cacheTtlSec ?? 300) * 1000 : undefined,
      lastTool: t?.lastTool,
      todos: t?.todos,
      sentMessages: t?.sentMessages.slice(-12),
      artifacts: t?.artifacts?.length ? t.artifacts.slice(-20) : undefined,
      issueMentions: t?.issueMentions.length ? t.issueMentions.slice(0, 12) : undefined,
      remote: bridge || remoteUrl ? { bridgeSessionId: bridge, url: remoteUrl } : undefined,
      pendingNotice: pending?.question ? { kind: 'question', message: pending.question, at: pending.checkedAt ?? Date.now() } : noticeFresh && presence === 'live' ? notice : undefined,
      subagentsActive: this.transcripts.subagentsActive(sessionId) || undefined,
      background: live?.status === 'shell' || undefined,
      usage: this.usageOf(sessionId),
      hooked: h || this.memory.data.plugin[sessionId] ? true : undefined,
      mailbox: this.mailbox.hasWaiter(sessionId) || undefined,
      plugin: live ? this.pluginFor(sessionId, live.startedAt, h?.pluginVersion) : undefined,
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
        delete mem.plugin[id];
      } else if (now - mem.live[id]!.lastSeen > 14 * DAY) {
        delete mem.live[id];
        changed = true;
        rebuild.push(id);
      }
    }
    for (const [id, p] of Object.entries(mem.plugin)) {
      if (now - p.at > 30 * DAY && !this.registry.liveBySession(id)) {
        delete mem.plugin[id];
        changed = true;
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

  private usageCache: { at: number; map: Map<string, SessionUsage> } | undefined;

  /** A session's weighted usage (totals are computed at most every few seconds, for all sessions at once). */
  private usageOf(sessionId: string): SessionUsage | undefined {
    if (!this.usageCache || Date.now() - this.usageCache.at > 5_000) this.usageCache = { at: Date.now(), map: this.usage.totals() };
    const u = this.usageCache.map.get(sessionId);
    if (!u) return undefined;
    // rounded, so a sliding window does not send a delta for every fraction of a cent
    const r = (w: { cost: number; tokens: number }) => ({ cost: Math.round(w.cost * 1000) / 1000, tokens: w.tokens });
    return { h5: r(u.h5), d7: r(u.d7) };
  }

  /** The clamux plugin was heard from in a session (a hook event or a mailbox poll). */
  notePlugin(sessionId: string, version: string | undefined): void {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return;
    const v = version && /^[\w.+-]{1,32}$/.test(version) ? version : undefined;
    const mem = this.memory.data.plugin;
    const prev = mem[sessionId];
    if (prev && (prev.v === v || !v) && Date.now() - prev.at < DAY) return;
    mem[sessionId] = { v: v ?? prev?.v, at: Date.now() };
    this.memory.save();
    this.markDirty([sessionId]);
  }

  /** A valid ssh target, on a PC that has ssh. */
  private sshFrom(raw: unknown): string {
    const target = sshTarget(raw);
    if (!target) throw new Error('not an ssh target: use an alias from ~/.ssh/config, user@host or user@host:port');
    if (!which('ssh')) throw new Error('ssh is not installed on this PC (Windows: Settings → Optional features → OpenSSH Client)');
    return target;
  }

  /** A background session by id, with its short id; `notBg` is the error for any other session. */
  private bgSession(raw: unknown, notBg: string): { id: string; s?: SessionInfo; bgId: string } {
    const id = String(raw);
    assertUuid(id);
    const s = this.sessions.get(id);
    const bgId = s?.bgId ?? this.memory.data.bg[id]?.id ?? this.pendingBg.get(id)?.bgId;
    if (!isBgId(bgId)) throw new Error(notBg);
    return { id, s, bgId };
  }

  /** A session's background id: from the registry while it runs (and remembered), else from memory. */
  private bgIdOf(sessionId: string, live?: RegistryEntry): string | undefined {
    if (live?.kind === 'bg') {
      // the short id the CLI prints is the session id's first characters; the registry's jobId when it has one
      const id = isBgId(live.jobId) ? live.jobId.toLowerCase() : sessionId.slice(0, 8);
      if (this.memory.data.bg[sessionId]?.id !== id) {
        this.memory.data.bg[sessionId] = { id, at: Date.now() };
        this.memory.save();
      }
      return id;
    }
    return this.memory.data.bg[sessionId]?.id ?? this.pendingBg.get(sessionId)?.bgId;
  }

  /** Background sessions still starting: dropped once registered; meanwhile, read what they ask. */
  private checkPendingBg(): void {
    const now = Date.now();
    for (const [id, p] of this.pendingBg) {
      if (this.registry.liveBySession(id) || now - p.startedAt > 30 * 60_000) {
        this.pendingBg.delete(id);
        this.markAll();
        continue;
      }
      if (p.checking || now - p.startedAt < 5_000 || (p.checkedAt && now - p.checkedAt < 8_000)) continue;
      p.checking = true;
      void this.launcher
        .runClaude(existsSync(p.cwd) ? p.cwd : os.homedir(), { args: ['logs', p.bgId] }, 20_000)
        .then(
          (r) => {
            // stopped or removed before it ever started: nothing to show any more
            if (r.code !== 0) this.pendingBg.delete(id);
            else {
              p.question = startupQuestion(r.out);
              p.checkedAt = Date.now();
            }
            this.markAll();
          },
          () => undefined,
        )
        .finally(() => (p.checking = false));
    }
  }

  /** A new background session's full id: `claude agents --json` lists it from the start. */
  private async bgSessionId(bgId: string, cwd: string): Promise<string | undefined> {
    const r = await this.launcher.runClaude(cwd, { args: ['agents', '--json'] }, 30_000);
    try {
      const list = JSON.parse(r.stdout) as { id?: unknown; sessionId?: unknown }[];
      const hit = Array.isArray(list) ? list.find((x) => x?.id === bgId && typeof x.sessionId === 'string') : undefined;
      if (hit) return String(hit.sessionId);
    } catch {
      /* not JSON: try the registry */
    }
    for (const id of this.registry.sessionIds()) if (id.startsWith(bgId)) return id;
    return undefined;
  }

  /**
   * claude --bg (start or resume): a background session, or, in a folder Claude Code has not
   * been told to trust, the same command in a terminal, where it asks once and then goes on.
   */
  private async startBackground(cwd: string, title: string, cmd: ClaudeCommand): Promise<{ sessionId?: string; bgId?: string; trust?: boolean }> {
    const bg: ClaudeCommand = { ...cmd, background: true };
    const r = await this.launcher.runClaude(cwd, bg, 120_000);
    const bgId = parseBackgrounded(r.out);
    if (!bgId) {
      if (notTrusted(r.out)) {
        logLaunch('background, trust first', await this.launcher.open(cwd, title, bg));
        return { trust: true };
      }
      throw new Error(lastLine(r.out) ?? `claude --bg did not start (exit ${r.code})`);
    }
    // a resume continues the same session, unless it was running and Claude Code made a copy
    const sessionId = cmd.resume && !/\bcopy\b/i.test(r.out) ? cmd.resume : await this.bgSessionId(bgId, cwd);
    logLaunch('background', `claude --bg${cmd.resume ? ' --resume' : ''}: ${bgId}`);
    if (sessionId) {
      this.memory.data.bg[sessionId] = { id: bgId, at: Date.now() };
      this.memory.save();
      if (!this.registry.liveBySession(sessionId)) this.pendingBg.set(sessionId, { bgId, cwd, name: cmd.name, startedAt: Date.now() });
      this.markAll();
    }
    return { sessionId, bgId };
  }

  /** Restart a stopped background session a message waits for: its mailbox hook then picks it up. */
  private respawn(sessionId: string, bgId: string): void {
    if (this.pendingBg.has(sessionId)) return;
    const s = this.sessions.get(sessionId);
    const cwd = [s?.cwd, s?.originCwd].find((d): d is string => !!d && existsSync(d)) ?? os.homedir();
    this.pendingBg.set(sessionId, { bgId, cwd, name: s?.peerName, startedAt: Date.now() });
    this.markAll();
    void this.launcher.runClaude(cwd, { args: ['respawn', bgId] }, 120_000).then(
      (r) => {
        logLaunch('respawn', `claude respawn ${bgId}: ${r.code === 0 ? 'ok' : (lastLine(r.out) ?? r.code)}`);
        if (r.code !== 0) this.pendingBg.delete(sessionId);
        this.markAll();
      },
      () => {
        this.pendingBg.delete(sessionId);
        this.markAll();
      },
    );
  }

  /**
   * Plan limits saved by clamux's status line, and whether Claude Code's settings run it (the user
   * may add it at any time): to the hub when they change. `first`: also the script's path.
   */
  private checkLimits(first = false): void {
    if (!this.limitsFile) return;
    const patch: MachinePatch = first ? { statusLineScript: this.machine.statusLineScript } : {};
    const setup = statusLineSetup(this.opts.claudeDir, this.machine.statusLineScript);
    if (first || setup !== this.machine.statusLine) patch.statusLine = this.machine.statusLine = setup;
    const st = statSync(this.limitsFile, { throwIfNoEntry: false });
    if (st && st.mtimeMs !== this.limitsMtime) {
      this.limitsMtime = st.mtimeMs;
      const limits = readPlanLimits(this.limitsFile);
      if (limits && limits.at !== this.machine.limits?.at) patch.limits = this.machine.limits = limits;
    }
    if (Object.keys(patch).length) this.emit('event', { type: 'machine', patch } satisfies AgentEvent);
  }

  /** Re-read whether the plugin is installed / enabled (the user may install it at any time). */
  private checkPlugin(): void {
    const next = readPluginInstall(this.opts.claudeDir);
    const prev = this.pluginInstall;
    if (next.installed === prev.installed && next.enabled === prev.enabled && next.version === prev.version && next.installedAt === prev.installedAt) return;
    this.pluginInstall = next;
    this.markAll();
  }

  /** Can clamux messages reach this live session, and if not, why. */
  private pluginFor(sessionId: string, startedAt: number | undefined, hookVersion: string | undefined): SessionPlugin {
    const inst = this.pluginInstall;
    const heard = this.memory.data.plugin[sessionId];
    // its hooks ran, or it started after the plugin was installed (so SessionStart armed them)
    const active = !!heard || !!this.hooks.states.get(sessionId) || (!!inst.installedAt && !!startedAt && startedAt > inst.installedAt);
    const state: SessionPlugin['state'] = this.mailbox.hasWaiter(sessionId) ? 'listening' : !inst.installed ? 'missing' : !inst.enabled ? 'disabled' : active ? 'waiting' : 'reload';
    return { state, version: hookVersion ?? heard?.v, installed: inst.version, bundled: bundledPluginVersion() };
  }

  /** A file the session itself shared or wrote (per its transcript): the only files previews may read. */
  private artifactPath(sessionId: string, p: unknown): string {
    assertUuid(sessionId);
    if (typeof p !== 'string' || !p) throw new Error('missing path');
    const want = pathKey(p);
    const hit = (this.transcripts.bySession(sessionId)?.meta.artifacts ?? []).find((a) => a.kind === 'file' && !!a.path && pathKey(a.path) === want);
    if (!hit?.path) throw new Error('not a file this session shared or wrote');
    return hit.path;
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
        const resume: ClaudeCommand = { resume: id, model: sanitizeModel(p.model), effort: sanitizeEffort(p.effort), remoteControl: p.remoteControl === true };
        if (this.memory.data.forgotten[id]) delete this.memory.data.forgotten[id];
        if (p.background === true) return { ok: true, cwd, ...(await this.startBackground(cwd, `↻ ${title}`, resume)) };
        logLaunch('resume', await this.launcher.open(cwd, `↻ ${title}`, resume));
        return { ok: true, cwd };
      }
      case 'session.start': {
        const id = String(p.sessionId);
        assertUuid(id);
        const cwd = this.knownDir(p.cwd);
        const text = typeof p.prompt === 'string' && p.prompt.trim() ? p.prompt : undefined;
        // a prompt that starts with "-" would be read as an option
        const prompt = text && /^\s*-/.test(text) ? ` ${text}` : text;
        const promptFile = prompt ? writePromptFile(id, this.launcher.preparePrompt(prompt)) : undefined;
        const name = sanitizeName(typeof p.name === 'string' ? p.name : undefined);
        const title = String(p.title ?? name ?? baseName(cwd));
        const start: ClaudeCommand = { sessionId: id, name, promptFile, model: sanitizeModel(p.model), effort: sanitizeEffort(p.effort), remoteControl: p.remoteControl === true };
        if (p.background === true) {
          const r = await this.startBackground(cwd, title, start);
          return { ok: true, ...r, key: r.sessionId ? `${this.machine.id}|${r.sessionId}` : undefined };
        }
        logLaunch('new session', await this.launcher.open(cwd, title, start));
        return { ok: true, sessionId: id, key: `${this.machine.id}|${id}` };
      }
      case 'session.show': {
        const { id, s, bgId } = this.bgSession(p.sessionId, 'only background sessions open from clamux: this one runs in its own terminal');
        const cwd = [s?.cwd, s?.originCwd].find((d): d is string => !!d && existsSync(d)) ?? os.homedir();
        const title = String(p.title ?? s?.agentName ?? s?.aiTitle ?? baseName(cwd));
        // leaving it (Ctrl+Z) closes the terminal; attaching restarts a stopped session
        logLaunch('show', await this.launcher.open(cwd, title, { attach: bgId }, { keepOpen: false }));
        return { ok: true, id };
      }
      case 'ssh.attach': {
        // the hub PC showing a background session of another machine: a terminal here, ssh to there
        const target = this.sshFrom(p.target);
        if (!isBgId(p.bgId)) throw new Error('not a background session id');
        const remote = sshAttachCommand(p.bgId, typeof p.platform === 'string' ? p.platform : undefined, typeof p.claudePath === 'string' ? p.claudePath : undefined);
        logLaunch('show over ssh', await this.launcher.open(os.homedir(), String(p.title ?? target), { ssh: { target, remote } }, { keepOpen: false }));
        return { ok: true };
      }
      case 'ssh.shell': {
        // the hub PC opening a terminal in a folder of another machine: here, logged in there
        const target = this.sshFrom(p.target);
        const remote = sshShellCommand(String(p.cwd ?? ''), typeof p.platform === 'string' ? p.platform : undefined, p.pwsh === true);
        logLaunch('terminal over ssh', await this.launcher.open(os.homedir(), String(p.title ?? target), { ssh: { target, remote } }, { keepOpen: false }));
        return { ok: true };
      }
      case 'session.close': {
        const { id, bgId } = this.bgSession(p.sessionId, 'this session runs in its own terminal: close it there');
        const r = await this.launcher.runClaude(os.homedir(), { args: ['stop', bgId] }, 60_000);
        if (r.code !== 0) throw new Error(lastLine(r.out) ?? 'claude stop did not work');
        this.pendingBg.delete(id);
        this.markAll();
        return { ok: true };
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
        return this.transcripts.conversation(id, { limit: typeof p.limit === 'number' ? p.limit : 80, before: typeof p.before === 'number' ? p.before : undefined });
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
      case 'git.branches':
        return this.branches(this.worktreeAt(p.path));
      case 'worktree.checkout':
        return this.checkout(p);
      case 'mailbox.cancel':
        return { result: this.mailbox.cancel(String(p.sessionId ?? ''), String(p.messageId ?? '')) };
      case 'artifact.preview':
        return previewFile(this.artifactPath(String(p.sessionId), p.path), typeof p.head === 'number' ? p.head : undefined);
      case 'artifact.open':
        await this.launcher.openFile(this.artifactPath(String(p.sessionId), p.path));
        return { ok: true };
      case 'mailbox.deliver': {
        const id = String(p.sessionId);
        const state = this.mailbox.deliver(id, { messageId: String(p.messageId), text: String(p.text), at: Date.now() });
        // a stopped background session (Claude Code stops idle ones after about an hour): restart
        // it, and its mailbox hook picks the message up
        const bgId = this.memory.data.bg[id]?.id;
        if (state === 'queued' && isBgId(bgId) && !this.registry.liveBySession(id)) this.respawn(id, bgId);
        return { state };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  /** A worktree this agent knows, by its path. */
  private worktreeAt(p: unknown): WorktreeInfo {
    if (typeof p !== 'string' || !p.trim()) throw new Error('missing worktree path');
    const wt = this.repos.worktrees.get(this.repos.wtId(normPath(p.trim())));
    if (!wt?.exists) throw new Error(`not a worktree clamux knows about: ${p}`);
    return wt;
  }

  private async branches(wt: WorktreeInfo): Promise<BranchList> {
    const [loc, rem] = await Promise.all([
      git(wt.path, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(worktreepath)%09%(committerdate:unix)', 'refs/heads']),
      git(wt.path, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes']),
    ]);
    if (!loc.ok) throw new Error(loc.err.trim() || 'could not list branches');
    const local = loc.out
      .split('\n')
      .filter((l) => l.trim())
      .slice(0, 500)
      .map((l) => {
        const [name, worktree, at] = l.split('\t');
        return { name: name!.trim(), worktree: worktree?.trim() || undefined, at: at ? Number(at) * 1000 || undefined : undefined };
      });
    // "origin/HEAD" shortens to "origin": only real branches contain a slash
    const remote = rem.ok ? rem.out.split('\n').map((l) => l.trim()).filter((l) => l.includes('/') && !l.endsWith('/HEAD')).slice(0, 500) : [];
    return { current: wt.branch, local, remote };
  }

  /** The other worktree (if any) that has `branch` checked out. */
  private async checkedOutElsewhere(wt: WorktreeInfo, branch: string): Promise<string | undefined> {
    const r = await git(wt.path, ['worktree', 'list', '--porcelain']);
    if (!r.ok) return undefined;
    let current: string | undefined;
    for (const line of r.out.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice(9).trim();
      else if (line.trim() === `branch refs/heads/${branch}` && current && pathKey(current) !== pathKey(wt.path)) return current;
    }
    return undefined;
  }

  /** Switch an existing worktree to another branch, or to a new one. */
  private async checkout(p: Record<string, unknown>): Promise<unknown> {
    const wt = this.worktreeAt(p.path);
    const branch = String(p.branch ?? '').trim();
    if (!branch || branch.startsWith('-')) throw new Error('branch name required');
    const exists = async (ref: string) => (await git(wt.path, ['rev-parse', '--verify', '--quiet', ref])).ok;
    if (p.create === true) {
      if (!(await git(wt.path, ['check-ref-format', '--branch', branch])).ok) throw new Error(`invalid branch name: ${branch}`);
      if (await exists(`refs/heads/${branch}`)) throw new Error(`a branch called "${branch}" already exists: switch to it instead, or pick another name`);
      const base = typeof p.base === 'string' && p.base.trim() ? p.base.trim() : undefined;
      if (base && (base.startsWith('-') || !(await exists(`${base}^{commit}`)))) throw new Error(`"${base}" is not a branch or commit (try fetching first)`);
      // --no-track: a new branch from origin/main should not have main as its upstream
      await this.switchBranch(wt, ['switch', '--no-track', '-c', branch, ...(base ? [base] : [])], branch);
      return { ok: true, branch };
    }
    if (await exists(`refs/heads/${branch}`)) {
      if (wt.branch === branch) return { ok: true, branch, unchanged: true };
      const other = await this.checkedOutElsewhere(wt, branch);
      if (other) throw new Error(branchBusy(branch, other));
      await this.switchBranch(wt, ['switch', branch], branch);
      return { ok: true, branch };
    }
    if (branch.includes('/') && (await exists(`refs/remotes/${branch}`))) {
      // a remote branch: check it out as a local branch that tracks it
      const name = branch.slice(branch.indexOf('/') + 1);
      if (await exists(`refs/heads/${name}`)) throw new Error(`there is already a local branch "${name}": switch to that one instead`);
      await this.switchBranch(wt, ['switch', '--track', branch], name);
      return { ok: true, branch: name };
    }
    throw new Error(`no branch called "${branch}" in this repo (fetch first if it is new on the remote)`);
  }

  private async switchBranch(wt: WorktreeInfo, args: string[], branch: string): Promise<void> {
    const r = await git(wt.path, args, 60_000);
    if (!r.ok) {
      const err = r.err.trim();
      const busy = /already (?:checked out|used by worktree) at '([^']+)'/.exec(err);
      if (busy) throw new Error(branchBusy(branch, busy[1]!));
      if (/would be overwritten|commit your changes or stash them/i.test(err)) {
        throw new Error(`this worktree has uncommitted changes that clash with "${branch}": commit or stash them first (git refuses to switch)`);
      }
      throw new Error(err || 'git switch failed');
    }
    // re-read the worktree list (its branch changed) of every clone of that repo here (usually one)
    for (const repo of [...this.repos.repos.values()].filter((x) => x.id === wt.repoId)) await this.repos.refreshRepo(repo.commonDir, repo.mainPath);
    await this.repos.refreshStatus(wt.id);
    log.info(`switched ${wt.path} to ${branch}`);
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

function branchBusy(branch: string, where: string): string {
  return `branch "${branch}" is checked out in another worktree (${where}). Git lets a branch be checked out in only one worktree at a time: create a new branch instead, or switch that worktree to a different branch first.`;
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
