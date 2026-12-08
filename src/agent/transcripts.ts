/**
 * Index of Claude Code transcripts (~/.claude/projects/<encoded-cwd>/<session-id>.jsonl).
 *
 * - Initial scan reads only the head and tail of each file (transcripts can be 10+ MB)
 *   and caches the result keyed by size+mtime, so restarts are instant.
 * - Afterwards files are tailed incrementally from a byte offset.
 * - Subagent transcripts (<session-id>/subagents/*.jsonl) are only used to count
 *   subagents that are currently active.
 */
import { EventEmitter } from 'node:events';
import { promises as fsp, watch, existsSync, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { applyEntry, conversationItems, emptyMeta, parseLines, type TranscriptMeta } from './transcriptParse.js';
import type { ConversationPage } from '../shared/protocol.js';
import { JsonStore } from '../util/jsonFile.js';
import { logger } from '../util/log.js';

const log = logger('transcripts');

const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 384 * 1024;
const TAIL_BYTES_MAX = 3 * 1024 * 1024;
const MAX_INCREMENT = 6 * 1024 * 1024;
const SUBAGENT_ACTIVE_MS = 90_000;
const CACHE_VERSION = 5;

export interface TranscriptFile {
  path: string;
  projectDir: string;
  sessionId: string;
  size: number;
  mtimeMs: number;
  offset: number;
  meta: TranscriptMeta;
}

interface CacheShape {
  version: number;
  files: Record<string, { size: number; mtimeMs: number; meta: TranscriptMeta }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

const PAGE_CHUNK = 2 * 1024 * 1024;
/** How far back one conversation page may read before it returns what it has. */
const PAGE_SCAN = 32 * 1024 * 1024;

interface Located {
  entry: Record<string, unknown>;
  /** byte offset of the line */
  pos: number;
}

/** Parse the complete lines of buf from `from` on; `base` is buf's offset in the file. */
function locatedLines(buf: Buffer, from: number, base: number): Located[] {
  const out: Located[] = [];
  let i = from;
  while (i < buf.length) {
    let nl = buf.indexOf(0x0a, i);
    if (nl < 0) nl = buf.length;
    if (nl > i && buf[i] === 0x7b /* { */) {
      try {
        out.push({ entry: JSON.parse(buf.toString('utf8', i, nl)) as Record<string, unknown>, pos: base + i });
      } catch {
        /* partial or corrupt line */
      }
    }
    i = nl + 1;
  }
  return out;
}

/** Parse a buffer that may start and/or end mid-line. */
function linesOf(buf: Buffer, dropFirst: boolean, dropLast: boolean): Record<string, unknown>[] {
  let start = 0;
  let end = buf.length;
  if (dropFirst) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return [];
    start = nl + 1;
  }
  if (dropLast) {
    const nl = buf.lastIndexOf(0x0a);
    if (nl < start) return [];
    end = nl + 1;
  }
  return parseLines(buf.subarray(start, end).toString('utf8'));
}

export async function scanTranscript(file: string, size: number): Promise<{ meta: TranscriptMeta; offset: number }> {
  const meta = emptyMeta();
  if (size <= HEAD_BYTES + TAIL_BYTES) {
    const buf = await readRange(file, 0, size);
    const lastNl = buf.lastIndexOf(0x0a);
    const complete = lastNl >= 0 ? buf.subarray(0, lastNl + 1) : Buffer.alloc(0);
    for (const e of parseLines(complete.toString('utf8'))) applyEntry(meta, e);
    return { meta, offset: complete.length };
  }
  const head = await readRange(file, 0, HEAD_BYTES);
  for (const e of linesOf(head, false, true)) applyEntry(meta, e);
  const headMeta = { firstAt: meta.firstAt, originCwd: meta.originCwd, firstPrompt: meta.firstPrompt };
  let tailBytes = TAIL_BYTES;
  let tailEntries: Record<string, unknown>[] = [];
  let tailEnd = size;
  for (;;) {
    const start = Math.max(HEAD_BYTES, size - tailBytes);
    const tail = await readRange(file, start, size - start);
    const lastNl = tail.lastIndexOf(0x0a);
    tailEnd = start + lastNl + 1;
    tailEntries = linesOf(tail, true, true);
    const hasTitle = tailEntries.some((e) => e.type === 'ai-title' || e.type === 'agent-name' || e.type === 'last-prompt');
    if (hasTitle || tailBytes >= TAIL_BYTES_MAX || start === HEAD_BYTES) break;
    tailBytes *= 3;
  }
  for (const e of tailEntries) applyEntry(meta, e);
  // keep what only the head can know
  if (headMeta.firstAt !== undefined) meta.firstAt = headMeta.firstAt;
  if (headMeta.originCwd) meta.originCwd = headMeta.originCwd;
  if (headMeta.firstPrompt) meta.firstPrompt = headMeta.firstPrompt;
  meta.partial = true;
  return { meta, offset: tailEnd };
}

export class TranscriptIndex extends EventEmitter {
  readonly files = new Map<string, TranscriptFile>();
  private readonly subagents = new Map<string, Map<string, number>>(); // sessionId -> file -> mtime
  private readonly cache: JsonStore<CacheShape>;
  private watcher: FSWatcher | undefined;
  private timers: NodeJS.Timeout[] = [];
  private pending = new Map<string, NodeJS.Timeout>();
  private busy = new Map<string, Promise<void>>();
  private changed = new Set<string>();
  private flushTimer: NodeJS.Timeout | undefined;
  private lastSubagentCounts = new Map<string, number>();

  constructor(
    readonly projectsDir: string,
    cacheFile: string,
  ) {
    super();
    this.cache = new JsonStore<CacheShape>(cacheFile, { version: CACHE_VERSION, files: {} }, 2000);
    if (this.cache.data.version !== CACHE_VERSION) this.cache.data = { version: CACHE_VERSION, files: {} };
  }

  async start(): Promise<void> {
    const t0 = Date.now();
    await this.sweep(true);
    log.info(`indexed ${this.files.size} transcripts in ${Date.now() - t0} ms`);
    this.cache.save();
    this.startWatching();
    this.timers.push(setInterval(() => void this.sweep(false), 20_000));
    this.timers.push(setInterval(() => this.tickSubagents(), 15_000));
  }

  stop(): void {
    this.watcher?.close();
    for (const t of this.timers) clearInterval(t);
    for (const t of this.pending.values()) clearTimeout(t);
    this.cache.flush();
  }

  /** sessionId -> transcript paths (usually one; more if a transcript was copied). */
  private readonly bySessionIndex = new Map<string, Set<string>>();

  private track(file: string, f: TranscriptFile): void {
    this.files.set(file, f);
    let set = this.bySessionIndex.get(f.sessionId);
    if (!set) this.bySessionIndex.set(f.sessionId, (set = new Set()));
    set.add(file);
  }

  private untrack(file: string): void {
    const f = this.files.get(file);
    this.files.delete(file);
    if (!f) return;
    const set = this.bySessionIndex.get(f.sessionId);
    set?.delete(file);
    if (set && !set.size) this.bySessionIndex.delete(f.sessionId);
  }

  /** The transcript a session is written to (the most recently modified, if copies exist). */
  bySession(sessionId: string): TranscriptFile | undefined {
    let best: TranscriptFile | undefined;
    for (const file of this.bySessionIndex.get(sessionId) ?? []) {
      const f = this.files.get(file);
      if (f && (!best || f.mtimeMs > best.mtimeMs)) best = f;
    }
    return best;
  }

  sessionIds(): Set<string> {
    return new Set([...this.files.values()].map((f) => f.sessionId));
  }

  subagentsActive(sessionId: string): number {
    const m = this.subagents.get(sessionId);
    if (!m) return 0;
    const now = Date.now();
    let n = 0;
    for (const t of m.values()) if (now - t < SUBAGENT_ACTIVE_MS) n++;
    return n;
  }

  /**
   * The newest `limit` conversation items, or the `limit` items before byte offset `before`
   * (a page's `start`). Reads backwards in chunks until it has enough, so very long
   * transcripts (big tool outputs) still page all the way back.
   */
  async conversation(sessionId: string, opts: { limit?: number; before?: number } = {}): Promise<ConversationPage> {
    const f = this.bySession(sessionId);
    if (!f) return { items: [], start: 0, more: false };
    const size = (await fsp.stat(f.path)).size;
    const end = typeof opts.before === 'number' && Number.isFinite(opts.before) ? Math.max(0, Math.min(Math.floor(opts.before), size)) : size;
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 80), 500));
    let cut = end; // a line start: every line in [cut, end) has been read
    let chunk = PAGE_CHUNK;
    let located: Located[] = [];
    while (cut > 0 && end - cut < PAGE_SCAN) {
      const readStart = Math.max(0, cut - chunk);
      const buf = await readRange(f.path, readStart, cut - readStart);
      let lineStart = 0;
      if (readStart > 0) {
        // the first line that starts inside this chunk (the newline at its very end only
        // closes the line before `cut`)
        const nl = buf.indexOf(0x0a);
        if (nl < 0 || nl >= buf.length - 1) {
          // one line longer than the chunk (a huge tool result): read further back
          if (chunk >= PAGE_SCAN) break;
          chunk *= 2;
          continue;
        }
        lineStart = nl + 1;
      }
      located = [...locatedLines(buf, lineStart, readStart), ...located];
      cut = readStart + lineStart;
      chunk = PAGE_CHUNK;
      if (conversationItems(located.map((l) => l.entry)).items.length >= limit) break;
    }
    const { items, entryOf } = conversationItems(located.map((l) => l.entry));
    for (let i = 0; i < items.length; i++) items[i]!.pos = located[entryOf[i]!]!.pos;
    if (items.length <= limit) return { items, start: cut, more: cut > 0 };
    // keep the newest `limit`, starting on an entry boundary (one entry can make several items)
    const first = entryOf[items.length - limit]!;
    const from = entryOf.indexOf(first);
    return { items: items.slice(from), start: located[first]!.pos, more: true };
  }

  private startWatching(): void {
    if (!existsSync(this.projectsDir)) return;
    try {
      this.watcher = watch(this.projectsDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = filename.toString();
        if (!rel.endsWith('.jsonl')) return;
        const parts = rel.split(/[\\/]/);
        const full = path.join(this.projectsDir, rel);
        if (parts.length === 2) this.schedule(full);
        else if (parts.length >= 4 && parts[parts.length - 2] === 'subagents') this.touchSubagent(parts[1]!, full);
      });
      this.watcher.on('error', (err) => log.warn('watch error', err));
    } catch (err) {
      log.warn('recursive watch unavailable; relying on polling', err);
    }
  }

  private touchSubagent(sessionId: string, file: string): void {
    if (!UUID_RE.test(sessionId)) return;
    let m = this.subagents.get(sessionId);
    if (!m) this.subagents.set(sessionId, (m = new Map()));
    m.set(file, Date.now());
    this.markChanged(sessionId);
  }

  private tickSubagents(): void {
    const now = Date.now();
    for (const [sessionId, files] of [...this.subagents]) {
      const n = this.subagentsActive(sessionId);
      if ((this.lastSubagentCounts.get(sessionId) ?? 0) !== n) {
        this.lastSubagentCounts.set(sessionId, n);
        this.markChanged(sessionId);
      }
      // forget subagent files that have been quiet for a while
      for (const [file, t] of files) if (now - t > 10 * 60_000) files.delete(file);
      if (!files.size) {
        this.subagents.delete(sessionId);
        this.lastSubagentCounts.delete(sessionId);
      }
    }
  }

  private schedule(file: string): void {
    const existing = this.pending.get(file);
    if (existing) clearTimeout(existing);
    this.pending.set(
      file,
      setTimeout(() => {
        this.pending.delete(file);
        void this.update(file);
      }, 150),
    );
  }

  private markChanged(sessionId: string): void {
    this.changed.add(sessionId);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      const ids = [...this.changed];
      this.changed.clear();
      this.emit('change', ids);
    }, 120);
  }

  /** Serialize work per file. */
  private update(file: string): Promise<void> {
    const prev = this.busy.get(file) ?? Promise.resolve();
    const next = prev.then(() => this.updateNow(file)).catch((err) => log.debug(`update ${file}`, err));
    this.busy.set(file, next);
    void next.finally(() => {
      if (this.busy.get(file) === next) this.busy.delete(file);
    });
    return next;
  }

  private async updateNow(file: string): Promise<void> {
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch {
      const f = this.files.get(file);
      if (f) {
        this.untrack(file);
        delete this.cache.data.files[file];
        this.markChanged(f.sessionId);
      }
      return;
    }
    const sessionId = path.basename(file, '.jsonl');
    if (!UUID_RE.test(sessionId)) return;
    let f = this.files.get(file);
    if (f && f.size === stat.size && f.mtimeMs === stat.mtimeMs) return;

    if (!f) {
      const cached = this.cache.data.files[file];
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        f = { path: file, projectDir: path.basename(path.dirname(file)), sessionId, size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size, meta: cached.meta };
        this.track(file, f);
        this.markChanged(sessionId);
        return;
      }
      const { meta, offset } = await scanTranscript(file, stat.size);
      f = { path: file, projectDir: path.basename(path.dirname(file)), sessionId, size: stat.size, mtimeMs: stat.mtimeMs, offset, meta };
      this.track(file, f);
    } else if (stat.size < f.offset) {
      // rewritten / truncated: rescan
      const { meta, offset } = await scanTranscript(file, stat.size);
      Object.assign(f, { size: stat.size, mtimeMs: stat.mtimeMs, offset, meta });
    } else {
      let start = f.offset;
      if (stat.size - start > MAX_INCREMENT) {
        start = stat.size - 1024 * 1024;
        f.meta.partial = true;
      }
      const buf = await readRange(file, start, stat.size - start);
      const dropFirst = start !== f.offset;
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        for (const e of linesOf(buf.subarray(0, lastNl + 1), dropFirst, false)) applyEntry(f.meta, e);
        f.offset = start + lastNl + 1;
      }
      f.size = stat.size;
      f.mtimeMs = stat.mtimeMs;
    }
    this.cache.data.files[file] = { size: f.size, mtimeMs: f.mtimeMs, meta: f.meta };
    this.cache.save();
    this.markChanged(sessionId);
  }

  /** List every transcript; pick up new / changed / deleted files. */
  private async sweep(initial: boolean): Promise<void> {
    let projects: string[] = [];
    try {
      projects = await fsp.readdir(this.projectsDir);
    } catch {
      return;
    }
    const seen = new Set<string>();
    const jobs: string[] = [];
    for (const proj of projects) {
      const dir = path.join(this.projectsDir, proj);
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          const full = path.join(dir, e.name);
          seen.add(full);
          jobs.push(full);
        } else if (initial && e.isDirectory() && UUID_RE.test(e.name)) {
          // subagent folders: record recent activity
          const sub = path.join(dir, e.name, 'subagents');
          try {
            for (const s of await fsp.readdir(sub)) {
              if (!s.endsWith('.jsonl')) continue;
              const st = await fsp.stat(path.join(sub, s));
              if (Date.now() - st.mtimeMs < SUBAGENT_ACTIVE_MS) {
                let m = this.subagents.get(e.name);
                if (!m) this.subagents.set(e.name, (m = new Map()));
                m.set(path.join(sub, s), st.mtimeMs);
              }
            }
          } catch {
            /* no subagents */
          }
        }
      }
    }
    // process with modest parallelism
    const queue = [...jobs];
    const workers = Array.from({ length: initial ? 6 : 3 }, async () => {
      for (;;) {
        const file = queue.shift();
        if (!file) return;
        await this.update(file);
      }
    });
    await Promise.all(workers);
    for (const [file, f] of this.files) {
      if (!seen.has(file)) {
        this.untrack(file);
        delete this.cache.data.files[file];
        this.markChanged(f.sessionId);
      }
    }
    if (initial) {
      for (const file of Object.keys(this.cache.data.files)) if (!seen.has(file)) delete this.cache.data.files[file];
    }
  }
}
