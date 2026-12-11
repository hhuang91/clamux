import { useShallow } from 'zustand/react/shallow';
import { ArrowLeft, CircleDot, History, Moon, Network, PanelLeft, Plus, Search, Settings, Sun, SunMoon } from 'lucide-react';
import { api } from '../api';
import { useStore, ui, type View } from '../store';
import type { Attention } from '../lib/model';
import type { SessionView } from '@shared/types';
import { BrandMark, StatusDot } from './ui';
import { UsagePill } from './Usage';

export function TopBar({ attention, theme }: { attention: Record<Attention, SessionView[]>; theme: 'light' | 'dark' }) {
  const { view, connected, hub, working, openIssues, railOpen, canGoBack } = useStore(
    useShallow((s) => ({
      view: s.view,
      canGoBack: s.canGoBack,
      connected: s.connected,
      hub: s.hub,
      railOpen: s.railOpen,
      working: Object.values(s.sessions).filter((x) => x.presence === 'live' && x.activity === 'working' && !x.machineOffline).length,
      openIssues: Object.values(s.issues).filter((i) => i.state === 'OPEN').length,
    })),
  );
  const needs = attention['needs-you'];
  const done = attention.done.length;
  const tabs: { id: View; label: string; icon: typeof Network; count?: number }[] = [
    { id: 'map', label: 'Map', icon: Network },
    { id: 'issues', label: 'Issues', icon: CircleDot, count: openIssues || undefined },
    { id: 'sessions', label: 'Sessions', icon: History },
  ];
  return (
    <header className="topbar">
      <div className="brand">
        <BrandMark />
        clamux
        {hub && <small>v{hub.version}</small>}
      </div>
      <button className={`icon-btn${railOpen ? ' active' : ''}`} title="Toggle the attention list ( [ )" onClick={ui.toggleRail}>
        <PanelLeft size={16} />
      </button>
      <button className="icon-btn" title="Back to where you were (Alt+←)" onClick={() => history.back()} disabled={!canGoBack}>
        <ArrowLeft size={16} />
      </button>
      <nav className="seg" aria-label="Views">
        {tabs.map((t) => (
          <button key={t.id} className={view === t.id ? 'on' : ''} onClick={() => ui.setView(t.id)}>
            <t.icon size={14} />
            {t.label}
            {t.count ? <span className="count">{t.count}</span> : null}
          </button>
        ))}
      </nav>
      <button className="search-trigger" onClick={() => ui.openPalette()} title="Jump to a session, folder or issue (Ctrl K)">
        <Search size={14} />
        <span>Jump to a session, folder or issue…</span>
        <kbd>Ctrl</kbd>
        <kbd>K</kbd>
      </button>
      <span className="spacer" />
      <div className="pulse-summary">
        {working > 0 && (
          <span className="pill" title="Sessions working right now">
            <StatusDot tone="working" /> {working} working
          </span>
        )}
        {needs.length > 0 && (
          <button className="pill alert button" onClick={() => ui.select(needs[0]!.key)} title="Open the session that has waited longest">
            <StatusDot tone="waiting" /> {needs.length} need{needs.length === 1 ? 's' : ''} you
          </button>
        )}
        {done > 0 && (
          <button className="pill button" onClick={() => ui.select(attention.done[0]!.key)} title="Finished, not reviewed yet">
            <StatusDot tone="done" /> {done} done
          </button>
        )}
        <UsagePill />
      </div>
      <button className="btn small primary" onClick={() => ui.open({ kind: 'new-session' })}>
        <Plus size={14} /> New session
      </button>
      <span className="conn" title={connected ? 'Connected to the clamux hub' : 'Reconnecting to the hub…'}>
        <StatusDot tone={connected ? 'done' : 'waiting'} />
        {connected ? '' : 'offline'}
      </span>
      <ThemeButton shown={theme} />
      <button className="icon-btn" title="Settings" onClick={() => ui.open({ kind: 'settings' })}>
        <Settings size={16} />
      </button>
    </header>
  );
}

const NEXT_THEME = { system: 'light', light: 'dark', dark: 'system' } as const;

/**
 * The theme setting, shown as it is (system, light or dark: not what a click would do), and a
 * click moves to the next one, back to following the system too. `shown`: what is on screen now.
 */
function ThemeButton({ shown }: { shown: 'light' | 'dark' }) {
  const pref = useStore((s) => s.settings.theme);
  const next = NEXT_THEME[pref] ?? 'system';
  const now = pref === 'system' ? `follows the system (${shown} now)` : pref;
  return (
    <button className="icon-btn" title={`Theme: ${now}. Click for ${next === 'system' ? 'the system theme' : next}`} onClick={() => void api.settings({ theme: next })}>
      {pref === 'system' ? <SunMoon size={16} /> : pref === 'light' ? <Sun size={16} /> : <Moon size={16} />}
    </button>
  );
}
