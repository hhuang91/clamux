import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type SessionView } from '../src/shared/types.js';
import { attentionOf, statusOf, titleOf } from '../web/src/lib/model.js';

const NOW = Date.UTC(2026, 11, 7, 12);
const MIN = 60_000;

function session(p: Partial<SessionView>): SessionView {
  return { key: 'm|s', sessionId: 's', machineId: 'm', presence: 'live', activity: 'idle', cwd: '/x', cwdExists: true, meta: {}, suggestions: [], handle: 'x-0000', ...p };
}

describe('attention', () => {
  it('waiting sessions need you', () => {
    expect(attentionOf(session({ activity: 'waiting' }), DEFAULT_SETTINGS, NOW)).toBe('needs-you');
  });
  it('a finished turn with a warm cache is "done" until seen', () => {
    const s = session({ turnEndedAt: NOW - 5 * MIN, cacheExpiresAt: NOW + 55 * MIN, cacheTtlSec: 3600 });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('done');
    expect(attentionOf({ ...s, meta: { ackAt: NOW - MIN } }, DEFAULT_SETTINGS, NOW)).toBeNull();
  });
  it('warns before the cache expires, even after it was seen', () => {
    const s = session({ turnEndedAt: NOW - 50 * MIN, cacheExpiresAt: NOW + 10 * MIN, meta: { ackAt: NOW - 40 * MIN } });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('cache');
  });
  it('unseen idle sessions with a cold cache are forgotten', () => {
    expect(attentionOf(session({ turnEndedAt: NOW - 3 * 60 * MIN, cacheExpiresAt: NOW - 2 * 60 * MIN }), DEFAULT_SETTINGS, NOW)).toBe('forgotten');
  });
  it('interrupted sessions stay until dismissed', () => {
    const s = session({ presence: 'interrupted', endedAt: NOW - 60 * MIN });
    expect(attentionOf(s, DEFAULT_SETTINGS, NOW)).toBe('interrupted');
    expect(attentionOf({ ...s, meta: { dismissedAt: NOW } }, DEFAULT_SETTINGS, NOW)).toBeNull();
  });
  it('working and ended sessions do not ask for attention', () => {
    expect(attentionOf(session({ activity: 'working' }), DEFAULT_SETTINGS, NOW)).toBeNull();
    expect(attentionOf(session({ presence: 'ended' }), DEFAULT_SETTINGS, NOW)).toBeNull();
  });
});

describe('labels', () => {
  it('prefers the user label, then names, then titles, then prompts', () => {
    expect(titleOf(session({ aiTitle: 'AI', agentName: 'named', meta: { label: 'mine' } }))).toBe('mine');
    expect(titleOf(session({ aiTitle: 'AI', agentName: 'named' }))).toBe('named');
    expect(titleOf(session({ aiTitle: 'AI', firstPrompt: 'p' }))).toBe('AI');
    expect(titleOf(session({ firstPrompt: 'p' }))).toBe('p');
  });
  it('labels statuses', () => {
    expect(statusOf(session({ activity: 'working' }), DEFAULT_SETTINGS, NOW).tone).toBe('working');
    expect(statusOf(session({ cacheExpiresAt: NOW - 1 }), DEFAULT_SETTINGS, NOW).tone).toBe('cold');
    expect(statusOf(session({ presence: 'interrupted' }), DEFAULT_SETTINGS, NOW).label).toBe('Interrupted');
  });
});
