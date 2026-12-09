/**
 * Token usage per session over the last 7 days, weighted by API list price (shared/pricing),
 * from each session's transcript and its subagents' transcripts.
 *
 * - One API response is written as several transcript lines (one per content block), each
 *   repeating the response's final usage: count each message id once.
 * - Files are read incrementally from a byte offset and the result is kept in
 *   ~/.clamux/usage-cache.json, so a restart does not read big transcripts again.
 * - Usage is kept in 10-minute buckets, enough for the 5-hour and 7-day windows.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { costOf, tokensOf, type TokenUsage } from '../shared/pricing.js';
import type { SessionUsage } from '../shared/types.js';
import { JsonStore } from '../util/jsonFile.js';

const BUCKET = 10 * 60_000;
const HOUR = 3_600_000;
const KEEP = 7 * 24 * HOUR;
const CHUNK = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = Buffer.from('"usage":{');
const ASSISTANT = Buffer.from('"type":"assistant"');

interface FileState {
  sessionId: string;
  /** bytes read so far (always a line start) */
  offset: number;
  size: number;
  mtimeMs: number;
  /** the last message ids counted (the lines of one response are adjacent) */
  ids: string[];
  /** bucket start (ms) -> [cost USD, tokens] */
  buckets: Record<string, [number, number]>;
}

interface Cache {
  version: number;
  files: Record<string, FileState>;
}

const CACHE_VERSION = 1;

export class UsageIndex {
  private readonly cache: JsonStore<Cache>;
  private timer: NodeJS.Timeout | undefined;
  private scanning: Promise<void> | undefined;

  constructor(
    private readonly projectsDir: string,
    cacheFile: string,
  ) {
    this.cache = new JsonStore<Cache>(cacheFile, { version: CACHE_VERSION, files: {} }, 5000);
    if (this.cache.data.version !== CACHE_VERSION || !this.cache.data.files) this.cache.data = { version: CACHE_VERSION, files: {} };
  }

  async start(intervalMs = 60_000): Promise<void> {
    await this.scan();
    this.timer = setInterval(() => void this.scan(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.cache.flush();
  }

  /** Read what is new in every transcript written to in the last 7 days. */
  scan(): Promise<void> {
    this.scanning ??= this.doScan().finally(() => (this.scanning = undefined));
    return this.scanning;
  }

  private async doScan(): Promise<void> {
    const now = Date.now();
    const files = await this.transcripts(now - KEEP);
    const seen = new Set<string>();
    for (const [file, sessionId] of files) {
      seen.add(file);
      try {
        await this.read(file, sessionId, now - KEEP);
      } catch {
        /* unreadable right now: next scan */
      }
    }
    const cached = this.cache.data.files;
    for (const f of Object.keys(cached)) if (!seen.has(f)) delete cached[f];
    const oldest = String(Math.floor((now - KEEP) / BUCKET) * BUCKET);
    for (const s of Object.values(cached)) for (const b of Object.keys(s.buckets)) if (Number(b) < Number(oldest)) delete s.buckets[b];
    this.cache.save();
  }

  /** [file, sessionId] of main and subagent transcripts modified since `since`. */
  private async transcripts(since: number): Promise<[string, string][]> {
    const found: [string, string][] = [];
    let projects: string[];
    try {
      projects = await fsp.readdir(this.projectsDir);
    } catch {
      return found;
    }
    for (const p of projects) {
      const dir = path.join(this.projectsDir, p);
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl') && UUID.test(e.name.slice(0, -6))) {
          found.push([path.join(dir, e.name), e.name.slice(0, -6)]);
        } else if (e.isDirectory() && UUID.test(e.name)) {
          try {
            for (const s of await fsp.readdir(path.join(dir, e.name, 'subagents'))) {
              if (s.endsWith('.jsonl')) found.push([path.join(dir, e.name, 'subagents', s), e.name]);
            }
          } catch {
            /* no subagents */
          }
        }
      }
    }
    const recent: [string, string][] = [];
    for (const [f, id] of found) {
      try {
        if ((await fsp.stat(f)).mtimeMs >= since) recent.push([f, id]);
      } catch {
        /* gone */
      }
    }
    return recent;
  }

  private async read(file: string, sessionId: string, since: number): Promise<void> {
    const st = await fsp.stat(file);
    let s: FileState | undefined = this.cache.data.files[file];
    if (s && (st.size < s.offset || s.sessionId !== sessionId)) s = undefined; // rewritten: start over
    if (s && st.size === s.size && st.mtimeMs === s.mtimeMs) return;
    s ??= this.cache.data.files[file] = { sessionId, offset: 0, size: 0, mtimeMs: 0, ids: [], buckets: {} };
    const fh = await fsp.open(file, 'r');
    try {
      let pos = s.offset;
      let rest: Buffer = Buffer.alloc(0);
      while (pos < st.size) {
        const buf = Buffer.alloc(Math.min(CHUNK, st.size - pos));
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const data = rest.length ? Buffer.concat([rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        const last = data.lastIndexOf(0x0a);
        if (last < 0) {
          rest = Buffer.from(data); // one line longer than the chunk: keep reading
          continue;
        }
        this.lines(data.subarray(0, last + 1), s, since);
        rest = Buffer.from(data.subarray(last + 1));
      }
      s.offset = pos - rest.length; // an unfinished last line is read again next time
      s.size = st.size;
      s.mtimeMs = st.mtimeMs;
    } finally {
      await fh.close();
    }
  }

  /** Only assistant lines with usage matter: find them by bytes before decoding (lines can be huge). */
  private lines(data: Buffer, s: FileState, since: number): void {
    let from = 0;
    while (from < data.length) {
      const hit = data.indexOf(USAGE, from);
      if (hit < 0) return;
      const start = data.lastIndexOf(0x0a, hit) + 1;
      let end = data.indexOf(0x0a, hit);
      if (end < 0) end = data.length;
      if (data.subarray(start, end).indexOf(ASSISTANT) >= 0) this.entry(data.toString('utf8', start, end), s, since);
      from = end + 1;
    }
  }

  private entry(line: string, s: FileState, since: number): void {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    const msg = o?.type === 'assistant' ? o.message : undefined;
    const usage = msg?.usage as TokenUsage | undefined;
    if (!usage || typeof usage !== 'object') return;
    const at = Date.parse(String(o.timestamp ?? ''));
    if (!Number.isFinite(at) || at < since) return;
    const id = typeof msg.id === 'string' ? msg.id : typeof o.requestId === 'string' ? o.requestId : undefined;
    if (id) {
      if (s.ids.includes(id)) return;
      s.ids.push(id);
      if (s.ids.length > 64) s.ids.shift();
    }
    const cost = costOf(typeof msg.model === 'string' ? msg.model : undefined, usage);
    const tokens = tokensOf(usage);
    if (!cost && !tokens) return;
    const b = String(Math.floor(at / BUCKET) * BUCKET);
    const cur = s.buckets[b];
    s.buckets[b] = cur ? [cur[0] + cost, cur[1] + tokens] : [cost, tokens];
  }

  /** Weighted usage of every session with any in the last 7 days. */
  totals(now = Date.now()): Map<string, SessionUsage> {
    const out = new Map<string, SessionUsage>();
    const h5 = now - 5 * HOUR;
    const d7 = now - KEEP;
    for (const s of Object.values(this.cache.data.files)) {
      for (const [b, [cost, tokens]] of Object.entries(s.buckets)) {
        const t = Number(b);
        if (t + BUCKET <= d7) continue;
        let u = out.get(s.sessionId);
        if (!u) out.set(s.sessionId, (u = { h5: { cost: 0, tokens: 0 }, d7: { cost: 0, tokens: 0 } }));
        u.d7.cost += cost;
        u.d7.tokens += tokens;
        if (t + BUCKET > h5) {
          u.h5.cost += cost;
          u.h5.tokens += tokens;
        }
      }
    }
    return out;
  }
}
