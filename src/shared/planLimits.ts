/**
 * The plan's usage limits (5-hour and weekly windows) as clamux's status line saves them and
 * agents send them: checked the same way on both sides. No Node APIs.
 */
import type { PlanLimits, PlanWindow } from './types.js';

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function planWindow(v: unknown): PlanWindow | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const used = num(o.usedPct);
  if (used === undefined) return undefined;
  const resetsAt = num(o.resetsAt);
  return { usedPct: Math.min(100, Math.max(0, used)), ...(resetsAt !== undefined && resetsAt > 0 ? { resetsAt } : {}) };
}

/** A usable reading, or undefined (no time, or neither window). */
export function parsePlanLimits(v: unknown): PlanLimits | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const at = num(o.at);
  const fiveHour = planWindow(o.fiveHour);
  const sevenDay = planWindow(o.sevenDay);
  if (!at || at <= 0 || (!fiveHour && !sevenDay)) return undefined;
  return { at, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}
