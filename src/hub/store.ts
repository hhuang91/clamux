/** The hub's persisted state: everything the user decides (labels, issue links, acks, links, settings). */
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { AgentEntities } from '../shared/protocol.js';
import type { ClamuxMessage, HubSettings, IssueKey, MachineInfo, SessionLink, SessionMeta } from '../shared/types.js';
import { DEFAULT_SETTINGS } from '../shared/types.js';
import { JsonStore, readJson, writeJson } from '../util/jsonFile.js';

export interface MachineRecord {
  info: MachineInfo;
  hue: number;
  lastSeen: number;
  label?: string;
  /** ssh target from the hub PC (Settings → Machines) */
  ssh?: string;
}

export interface HubData {
  version: 1;
  meta: Record<string, SessionMeta>;
  links: SessionLink[];
  messages: ClamuxMessage[];
  settings: HubSettings;
  machines: Record<string, MachineRecord>;
  /** Sessions clamux launched that have not shown up yet: key -> meta to apply. */
  pending: Record<string, { meta: SessionMeta; createdAt: number }>;
}

const MAX_MESSAGES = 600;

export class HubStore {
  private readonly store: JsonStore<HubData>;
  private readonly machinesDir: string;

  constructor(dir: string) {
    this.store = new JsonStore<HubData>(path.join(dir, 'hub.json'), {
      version: 1,
      meta: {},
      links: [],
      messages: [],
      settings: DEFAULT_SETTINGS,
      machines: {},
      pending: {},
    });
    const d = this.store.data;
    d.meta ??= {};
    d.links ??= [];
    d.messages ??= [];
    d.machines ??= {};
    d.pending ??= {};
    d.settings = { ...DEFAULT_SETTINGS, ...(d.settings ?? {}), repoPrefs: { ...(d.settings?.repoPrefs ?? {}) } };
    this.machinesDir = path.join(dir, 'machines');
    mkdirSync(this.machinesDir, { recursive: true });
  }

  get data(): HubData {
    return this.store.data;
  }

  save(): void {
    this.store.save();
  }

  flush(): void {
    this.store.flush();
  }

  meta(key: string): SessionMeta {
    return this.store.data.meta[key] ?? {};
  }

  setMeta(key: string, patch: Partial<SessionMeta>): SessionMeta {
    const cur = { ...(this.store.data.meta[key] ?? {}) } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete cur[k];
      else cur[k] = v;
    }
    const next = cur as SessionMeta;
    if (Object.keys(next).length) this.store.data.meta[key] = next;
    else delete this.store.data.meta[key];
    this.save();
    return next;
  }

  setIssue(key: string, issue: IssueKey | null | undefined): SessionMeta {
    return this.setMeta(key, { issue });
  }

  addMessage(m: ClamuxMessage): void {
    const list = this.store.data.messages;
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) list[i] = m;
    else list.push(m);
    if (list.length > MAX_MESSAGES) list.splice(0, list.length - MAX_MESSAGES);
    this.save();
  }

  /** Last-known entities of a machine (shown while it is offline). */
  loadMachineCache(machineId: string): AgentEntities | undefined {
    return readJson<AgentEntities | undefined>(path.join(this.machinesDir, `${safe(machineId)}.json`), undefined);
  }

  saveMachineCache(machineId: string, entities: AgentEntities): void {
    try {
      writeJson(path.join(this.machinesDir, `${safe(machineId)}.json`), entities, false);
    } catch {
      /* ignore */
    }
  }

  forgetMachine(machineId: string): void {
    delete this.store.data.machines[machineId];
    this.save();
    try {
      for (const f of readdirSync(this.machinesDir)) if (f === `${safe(machineId)}.json`) unlinkSync(path.join(this.machinesDir, f));
    } catch {
      /* ignore */
    }
  }
}

function safe(id: string): string {
  return id.replace(/[^\w.-]/g, '_');
}
