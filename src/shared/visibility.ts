/**
 * Which sessions the map shows. The dashboard draws the map with it; the hub uses it to remember
 * the worktrees that have been on the map, which then stay until archived. No Node APIs.
 */
import type { HubSettings, SessionView } from './types.js';

/** claude -p and SDK sessions. */
export function isHeadless(s: Pick<SessionView, 'entrypoint'>): boolean {
  return !!s.entrypoint && /^sdk|headless|print/i.test(s.entrypoint);
}

export function visibleOnMap(s: SessionView, settings: HubSettings, now: number): boolean {
  if (s.meta.hidden) return false;
  if (settings.hideHeadless && isHeadless(s) && s.presence !== 'live') return false;
  if (s.meta.pinned) return true;
  if (s.presence === 'live') return true;
  if (s.presence === 'interrupted') return !(s.meta.dismissedAt && s.meta.dismissedAt >= (s.endedAt ?? 0));
  return now - (s.lastActivityAt ?? 0) < settings.recentHours * 3600_000;
}
