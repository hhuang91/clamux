/**
 * Which sessions use the most, over the last 5 hours and 7 days. The top bar shows a pill with
 * the 5-hour total; it opens ranked bars (one hue, largest first) of each session's share,
 * weighted by API list price. A ranked list reads "which one is the biggest" more exactly than
 * slices of a pie, and names every part.
 *
 * Above them, the plan's own 5-hour and weekly limits as meters, when clamux's status line reports
 * them (README: "Plan limits"); the pill then shows the 5-hour one.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AlertTriangle, BarChart3 } from 'lucide-react';
import type { Machine, PlanWindow, SessionView, UsageWindow } from '@shared/types';
import { cmpVersion } from '@shared/version';
import { agoLong, clock, duration } from '../lib/format';
import { planReadings, planWindowReset, titleOf, type PlanReading } from '../lib/model';
import { ui, useStore } from '../store';
import { CopyButton } from './ui';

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

/** Close to a limit: amber from 75%, red from 90%, always with an icon and words (not color alone). */
function planLevel(pct: number): 'ok' | 'warning' | 'critical' {
  return pct >= 90 ? 'critical' : pct >= 75 ? 'warning' : 'ok';
}

/** One window of the plan as a meter: share used, and when it resets. */
function PlanMeter({ label, w, now }: { label: string; w?: PlanWindow; now: number }) {
  if (!w) return null;
  const reset = planWindowReset(w, now);
  const pct = Math.round(w.usedPct);
  const level = reset ? 'reset' : planLevel(w.usedPct);
  return (
    <div className={`plan-meter ${level}`}>
      <div className="plan-meter-head">
        <span className="label">{label}</span>
        <b>{reset ? '–' : `${pct}%`}</b>
      </div>
      <div className="plan-meter-track" role="meter" aria-label={`${label} limit used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={reset ? undefined : pct}>
        <span style={{ width: reset ? 0 : `${Math.max(1.5, Math.min(100, w.usedPct))}%` }} />
      </div>
      <div className="plan-meter-foot">
        {(level === 'warning' || level === 'critical') && (
          <>
            <AlertTriangle size={12} /> {level === 'critical' ? 'Nearly used up' : 'Getting close'}
            {' · '}
          </>
        )}
        {reset ? `Reset at ${clock(w.resetsAt)}: the next reply updates it` : w.resetsAt ? `Resets ${clock(w.resetsAt)}, in ${duration(w.resetsAt - now)}` : null}
      </div>
    </div>
  );
}

/**
 * The command for a machine's Claude Code settings: ~/.clamux/statusline.mjs when that is where
 * its script is (Claude Code expands ~, also on Windows), else the full path with forward slashes
 * (Git Bash drops backslashes).
 */
export function statusLineCommand(m?: Pick<Machine, 'homeDir' | 'statusLineScript'>): string {
  const script = m?.statusLineScript?.replace(/\\/g, '/');
  const home = m?.homeDir.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  return !script || script.toLowerCase() === `${home}/.clamux/statusline.mjs` ? 'node ~/.clamux/statusline.mjs' : `node "${script}"`;
}

/** No reading yet: how to set clamux's status line up, or that it is waiting for a reply. */
function PlanSetup({ machines }: { machines: Machine[] }) {
  const here = machines.find((m) => m.isHub) ?? machines[0];
  const snippet = `"statusLine": { "type": "command", "command": ${JSON.stringify(statusLineCommand(here))} }`;
  const ready = machines.filter((m) => m.statusLine === 'clamux');
  const other = machines.filter((m) => m.statusLine === 'other');
  return (
    <section className="usage-win plan-limits">
      <div className="usage-win-head">
        <span className="label">Plan limits</span>
      </div>
      {ready.length > 0 ? (
        <p className="usage-note first">
          clamux's status line is set up on {ready.map((m) => m.label).join(', ')}. The 5-hour and weekly limits show here once a session there replies (Claude Code reports them for Pro, Max and
          Ultra plans).
        </p>
      ) : (
        <>
          <p className="usage-note first">
            To see your plan's 5-hour and weekly limits here, add clamux's status line to Claude Code: put this in <code>~/.claude/settings.json</code> on each machine. clamux does not change your
            settings itself.
          </p>
          <div className="plan-snippet">
            <code>{snippet}</code>
            <CopyButton text={snippet} title="Copy" />
          </div>
          <p className="usage-note">New sessions use it. Pro, Max and Ultra plans only. More under "Plan limits" in clamux's README.</p>
        </>
      )}
      {other.length > 0 && (
        <p className="usage-note">
          {other.map((m) => m.label).join(', ')} {other.length === 1 ? 'runs' : 'run'} another status line: have it pass its input on to clamux's too (README, "Plan limits").
        </p>
      )}
    </section>
  );
}

/** The plan's 5-hour and weekly limits, from whichever machine reported them last. */
function PlanLimitsSection({ plan, machines, now }: { plan: { latest?: PlanReading; others: PlanReading[] }; machines: Machine[]; now: number }) {
  if (!plan.latest) return <PlanSetup machines={machines} />;
  const { machine, limits } = plan.latest;
  const short = (l: PlanReading['limits']) =>
    [l.fiveHour && `5-hour ${Math.round(l.fiveHour.usedPct)}%`, l.sevenDay && `weekly ${Math.round(l.sevenDay.usedPct)}%`].filter(Boolean).join(' · ');
  return (
    <section className="usage-win plan-limits">
      <div className="usage-win-head">
        <span className="label">Plan limits</span>
        <span className="plan-from" title={`As Claude Code's status line on ${machine.label} last reported them: ${new Date(limits.at).toLocaleString()}`}>
          {machine.label} · {agoLong(limits.at, now)}
        </span>
      </div>
      <div className="plan-meters">
        <PlanMeter label="5-hour" w={limits.fiveHour} now={now} />
        <PlanMeter label="Weekly" w={limits.sevenDay} now={now} />
      </div>
      {plan.others.map((o) => (
        <p key={o.machine.id} className="usage-note">
          Another account on {o.machine.label}: {short(o.limits)} ({agoLong(o.limits.at, now)}).
        </p>
      ))}
    </section>
  );
}

/** The pill in the top bar (the plan's 5-hour limit, else the weighted 5-hour total) and what it opens. */
export function UsagePill() {
  const { sessions, machines, now } = useStore(useShallow((s) => ({ sessions: s.sessions, machines: s.machines, now: s.now })));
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
  const plan = useMemo(() => planReadings(machines, now), [machines, now]);
  const five = plan.latest?.limits.fiveHour;
  const fiveNow = five && !planWindowReset(five, now) ? five : undefined;
  const week = plan.latest?.limits.sevenDay;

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

  if (!data.reporting && !data.silent.length && !plan.latest) return null;
  const pick = (key: string) => {
    setOpen(false);
    ui.select(key);
  };
  const level = fiveNow ? planLevel(fiveNow.usedPct) : undefined;
  const title = fiveNow
    ? `Plan: ${Math.round(fiveNow.usedPct)}% of the 5-hour limit used${fiveNow.resetsAt ? ` (resets ${clock(fiveNow.resetsAt)})` : ''}${week && !planWindowReset(week, now) ? `, ${Math.round(week.usedPct)}% of the weekly` : ''}. Click for usage by session.`
    : 'Usage by session (weighted by API price)';
  return (
    <div className="usage-pill-wrap" ref={wrap}>
      <button className={`pill button${open ? ' on' : ''}`} data-level={level} onClick={() => setOpen(!open)} title={title} aria-expanded={open}>
        {level && level !== 'ok' ? <AlertTriangle size={13} /> : <BarChart3 size={13} />}
        {fiveNow ? (
          <>
            5h {Math.round(fiveNow.usedPct)}%
            <span className="pill-meter" aria-hidden>
              <span style={{ width: `${Math.max(4, Math.min(100, fiveNow.usedPct))}%` }} />
            </span>
          </>
        ) : data.reporting ? (
          `5h ${money(data.h5.total)}`
        ) : (
          'Usage'
        )}
      </button>
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Plan limits and usage by session">
          <PlanLimitsSection plan={plan} machines={Object.values(machines)} now={now} />
          <Window title="Last 5 hours" rows={data.h5.rows} total={data.h5.total} multiMachine={data.multiMachine} onPick={pick} />
          <Window title="Last 7 days" rows={data.d7.rows} total={data.d7.total} multiMachine={data.multiMachine} onPick={pick} />
          <p className="usage-note">
            Each session's share, weighted by what its tokens would cost at Anthropic's API list prices: heavier models, output and cache writes count for more, cache reads for little.
            Subagents count toward their session. Not a bill, and not your plan's limits (those are the meters above).
          </p>
          {data.silent.length > 0 && <p className="usage-note">No usage from {data.silent.map((m) => m.label).join(', ')}: its clamux is older than 0.3.</p>}
        </div>
      )}
    </div>
  );
}
