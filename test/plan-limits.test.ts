import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installStatusLine, readPlanLimits, statusLineScript, statusLineSetup } from '../src/agent/planLimits.js';
import { parsePlanLimits } from '../src/shared/planLimits.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'clamux-plan-'));
  dirs.push(d);
  return d;
}

/** Runs the installed script the way Claude Code does: the session's state as JSON on stdin. */
function run(dir: string, input: unknown, args: string[] = []) {
  const r = spawnSync(process.execPath, [path.join(dir, 'statusline.mjs'), ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  return { out: r.stdout, code: r.status };
}

describe('status line script', () => {
  it('saves the plan limits next to itself and prints a short line', () => {
    const dir = tmp();
    installStatusLine(dir);
    const resets = Math.round(Date.now() / 1000) + 3600;
    const input = {
      model: { display_name: 'Opus' },
      context_window: { used_percentage: 33.6 },
      rate_limits: { five_hour: { used_percentage: 41.96, resets_at: resets }, seven_day: { used_percentage: 92 } },
      something_new: { field: true },
    };
    const r = run(dir, input);
    expect(r.code).toBe(0);
    // close to the weekly limit: red
    expect(r.out).toMatch(/^Opus · ctx 34% · 5h 42% \(resets [^)]+\) · \u001b\[31mweek 92%\u001b\[0m\n$/);
    const file = path.join(dir, 'plan-limits.json');
    expect(readPlanLimits(file)).toMatchObject({ fiveHour: { usedPct: 42, resetsAt: resets * 1000 }, sevenDay: { usedPct: 92 } });
    // the same numbers again within a minute: not rewritten; new numbers: rewritten
    const at = JSON.parse(readFileSync(file, 'utf8')).at;
    run(dir, input);
    expect(JSON.parse(readFileSync(file, 'utf8')).at).toBe(at);
    run(dir, { rate_limits: { five_hour: { used_percentage: 50, resets_at: resets } } });
    expect(readPlanLimits(file)?.fiveHour?.usedPct).toBe(50);
  });

  it('saves nothing without limits, prints nothing with --quiet, and takes bad input in stride', () => {
    const dir = tmp();
    installStatusLine(dir);
    const file = path.join(dir, 'plan-limits.json');
    expect(run(dir, { model: { display_name: 'Sonnet' } }).out).toBe('Sonnet\n');
    expect(existsSync(file)).toBe(false);
    expect(run(dir, { rate_limits: { five_hour: { used_percentage: 10 } } }, ['--quiet']).out).toBe('');
    expect(readPlanLimits(file)?.fiveHour?.usedPct).toBe(10);
    for (const bad of ['not json', 'null', '[]', '', JSON.stringify({ rate_limits: { five_hour: { used_percentage: 'x' } } })]) expect(run(dir, bad).code).toBe(0);
  });
});

describe('plan limits on the agent', () => {
  it('installs the script and keeps it current', () => {
    const dir = tmp();
    const file = installStatusLine(dir)!;
    expect(readFileSync(file, 'utf8')).toBe(statusLineScript());
    writeFileSync(file, '// an older version');
    installStatusLine(dir);
    expect(readFileSync(file, 'utf8')).toBe(statusLineScript());
  });

  it("tells whether Claude Code's settings run it, reading them only", () => {
    const claude = tmp();
    const settings = path.join(claude, 'settings.json');
    const set = (command: string) => writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command } }));
    expect(statusLineSetup(claude)).toBe('none');
    set('node ~/.clamux/statusline.mjs');
    expect(statusLineSetup(claude)).toBe('clamux');
    set('node "D:/scratch/statusline.mjs"');
    expect(statusLineSetup(claude, String.raw`D:\scratch\statusline.mjs`)).toBe('clamux');
    set('npx ccstatusline@latest');
    expect(statusLineSetup(claude)).toBe('other');
    writeFileSync(settings, '{ not json');
    expect(statusLineSetup(claude)).toBe('none');
  });

  it('accepts only usable readings', () => {
    expect(parsePlanLimits({ at: 5, fiveHour: { usedPct: 150, resetsAt: 9 }, extra: 1 })).toEqual({ at: 5, fiveHour: { usedPct: 100, resetsAt: 9 } });
    expect(parsePlanLimits({ at: 5 })).toBeUndefined();
    expect(parsePlanLimits({ fiveHour: { usedPct: 1 } })).toBeUndefined();
    expect(parsePlanLimits({ at: 5, sevenDay: { usedPct: '3' } })).toBeUndefined();
    expect(parsePlanLimits('x')).toBeUndefined();
  });
});
