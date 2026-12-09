/**
 * Which sessions use the most, over the last 5 hours and 7 days. The top bar shows a pill with
 * the 5-hour total; it opens ranked bars (one hue, largest first) of each session's share,
 * weighted by API list price. A ranked list reads "which one is the biggest" more exactly than
 * slices of a pie, and names every part.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { BarChart3 } from 'lucide-react';
import type { SessionView, UsageWindow } from '@shared/types';
import { cmpVersion } from '@shared/version';
import { titleOf } from '../lib/model';
import { ui, useStore } from '../store';

/** Rows per window before the rest folds into "Others". */
const ROWS = 6;

interface Row {
  key?: string;
  label: string;
  machine?: string;
  cost: number;
  tokens: number;
  others?: number;
}

export function money(v: number): string {
  return v >= 100 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`;
}

export function share(part: number, total: number): string {
  if (!total) return '0%';
  const p = (part / total) * 100;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
}

function tokens(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

/** Total weighted usage of every session in a window. */
export function usageTotal(sessions: Record<string, SessionView>, w: 'h5' | 'd7'): number {
  let t = 0;
  for (const s of Object.values(sessions)) t += s.usage?.[w].cost ?? 0;
  return t;
}

function rank(sessions: SessionView[], pick: (s: SessionView) => UsageWindow | undefined, machineLabel: (id: string) => string | undefined): { rows: Row[]; total: number } {
  const used = sessions.map((s) => ({ s, w: pick(s) })).filter((x): x is { s: SessionView; w: UsageWindow } => !!x.w && x.w.cost > 0);
  used.sort((a, b) => b.w.cost - a.w.cost);
  const total = used.reduce((a, x) => a + x.w.cost, 0);
  const top = used.length > ROWS + 1 ? used.slice(0, ROWS) : used;
  const rows: Row[] = top.map(({ s, w }) => ({ key: s.key, label: titleOf(s), machine: machineLabel(s.machineId), cost: w.cost, tokens: w.tokens }));
  const rest = used.slice(top.length);
  if (rest.length) rows.push({ label: `Others (${rest.length})`, cost: rest.reduce((a, x) => a + x.w.cost, 0), tokens: rest.reduce((a, x) => a + x.w.tokens, 0), others: rest.length });
  return { rows, total };
}

function Window({ title, rows, total, multiMachine, onPick }: { title: string; rows: Row[]; total: number; multiMachine: boolean; onPick: (key: string) => void }) {
  return (
    <section className="usage-win">
      <div className="usage-win-head">
        <span className="label">{title}</span>
        <span className="usage-total" title="All sessions together, at API list prices">
          {money(total)}
        </span>
      </div>
      {!rows.length && <div className="hint">No Claude usage in this window.</div>}
      <ol className="usage-rows">
        {rows.map((r) => (
          <li key={r.key ?? 'others'}>
            <button
              className={`usage-row${r.others ? ' others' : ''}`}
              disabled={!r.key}
              onClick={() => r.key && onPick(r.key)}
              title={`${r.label}${r.machine ? ` on ${r.machine}` : ''}\n${money(r.cost)} at API prices · ${tokens(r.tokens)} tokens (input, cache and output)`}
            >
              <span className="usage-name ellipsis">
                {r.label}
                {multiMachine && r.machine ? <span className="usage-machine"> · {r.machine}</span> : null}
              </span>
              <span className="usage-share">{share(r.cost, total)}</span>
              <span className="usage-cost">{money(r.cost)}</span>
              <span className="usage-bar" aria-hidden>
                <span style={{ width: `${Math.max(1.5, (r.cost / (total || 1)) * 100)}%` }} />
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The pill in the top bar (5-hour total) and the ranked lists it opens. */
export function UsagePill() {
  const { sessions, machines } = useStore(useShallow((s) => ({ sessions: s.sessions, machines: s.machines })));
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const data = useMemo(() => {
    const list = Object.values(sessions);
    const label = (id: string) => machines[id]?.label;
    const h5 = rank(list, (s) => s.usage?.h5, label);
    const d7 = rank(list, (s) => s.usage?.d7, label);
    const reporting = list.some((s) => s.usage);
    const multiMachine = new Set(list.filter((s) => s.usage?.d7.cost).map((s) => s.machineId)).size > 1;
    // machines whose clamux is too old to report usage
    const silent = Object.values(machines).filter((m) => m.online && cmpVersion(m.agentVersion, '0.3.0') < 0 && !list.some((s) => s.machineId === m.id && s.usage));
    return { h5, d7, reporting, multiMachine, silent };
  }, [sessions, machines]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  if (!data.reporting && !data.silent.length) return null;
  const pick = (key: string) => {
    setOpen(false);
    ui.select(key);
  };
  return (
    <div className="usage-pill-wrap" ref={wrap}>
      <button className={`pill button${open ? ' on' : ''}`} onClick={() => setOpen(!open)} title="Usage by session (weighted by API price)" aria-expanded={open}>
        <BarChart3 size={13} />
        {data.reporting ? `5h ${money(data.h5.total)}` : 'Usage'}
      </button>
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Usage by session">
          <Window title="Last 5 hours" rows={data.h5.rows} total={data.h5.total} multiMachine={data.multiMachine} onPick={pick} />
          <Window title="Last 7 days" rows={data.d7.rows} total={data.d7.total} multiMachine={data.multiMachine} onPick={pick} />
          <p className="usage-note">
            Each session's share, weighted by what its tokens would cost at Anthropic's API list prices: heavier models, output and cache writes count for more, cache reads for little.
            Subagents count toward their session. Not a bill, and not your plan's 5-hour or weekly limit, which clamux cannot read yet.
          </p>
          {data.silent.length > 0 && <p className="usage-note">No usage from {data.silent.map((m) => m.label).join(', ')}: its clamux is older than 0.3.</p>}
        </div>
      )}
    </div>
  );
}
