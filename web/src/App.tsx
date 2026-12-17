import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Loader2 } from 'lucide-react';
import { fontPrefixes } from '@shared/fonts';
import { socket } from './api';
import { setBadge } from './lib/notify';
import { ui, useStore } from './store';
import { Drawer } from './components/Drawer';
import { Dialogs } from './components/dialogs';
import { IssuesView } from './components/IssuesView';
import { MapView } from './components/map/MapView';
import { Palette } from './components/Palette';
import { Rail, useAttention } from './components/Rail';
import { SessionsView } from './components/SessionsView';
import { TopBar } from './components/TopBar';
import { Toasts } from './components/Toasts';
import { ChatWindow } from './components/Chat';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BrandMark } from './components/ui';

function useTheme(): 'light' | 'dark' {
  const pref = useStore((s) => s.settings.theme);
  const [system, setSystem] = useState(() => (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => setSystem(mq.matches ? 'dark' : 'light');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const theme = pref === 'system' ? system : pref;
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return theme as 'light' | 'dark';
}

/** Settings → Font: the chosen fonts go before clamux's own (base.css). */
function useFont(): void {
  const { text, mono } = useStore(useShallow((s) => fontPrefixes(s.settings)));
  useEffect(() => {
    const st = document.documentElement.style;
    for (const [name, v] of [['--user-font', text], ['--user-mono', mono]] as const) {
      if (v) st.setProperty(name, v);
      else st.removeProperty(name);
    }
  }, [text, mono]);
}

function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

export function App() {
  const loaded = useStore((s) => s.loaded);
  const connected = useStore((s) => s.connected);
  const view = useStore((s) => s.view);
  const railOpen = useStore((s) => s.railOpen);
  const attention = useAttention();
  const theme = useTheme();
  useFont();

  useEffect(() => {
    socket.connect();
    return () => socket.close();
  }, []);

  useEffect(() => {
    setBadge(attention['needs-you'].length, attention.done.length);
  }, [attention]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useStore.getState();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        ui.openPalette(!st.paletteOpen);
        return;
      }
      if (st.chatWith) {
        if (e.key === 'Escape') ui.closeChat();
        return;
      }
      if (st.paletteOpen || st.dialog || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape' && st.selected) ui.select(undefined);
      else if (e.key === '1') ui.setView('map');
      else if (e.key === '2') ui.setView('issues');
      else if (e.key === '3') ui.setView('sessions');
      else if (e.key === '[') ui.toggleRail();
      else if (e.key === 'n') ui.open({ kind: 'new-session' });
      else if (e.key === '/') {
        e.preventDefault();
        ui.openPalette();
      } else if (e.key === 'j' || e.key === 'k') {
        const order = [...attention['needs-you'], ...attention.done, ...attention.cache, ...attention.interrupted];
        if (!order.length) return;
        const i = order.findIndex((s) => s.key === st.selected);
        const next = e.key === 'j' ? order[(i + 1) % order.length] : order[(i - 1 + order.length) % order.length];
        ui.select(next?.key);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [attention]);

  if (!loaded) {
    return (
      <div className="empty" style={{ height: '100vh' }}>
        <div style={{ display: 'grid', placeItems: 'center', gap: 12 }}>
          <BrandMark />
          <h3>{connected ? 'Loading…' : 'Connecting to clamux…'}</h3>
          <Loader2 className="spin" size={18} />
        </div>
      </div>
    );
  }
  return (
    <div className="app">
      <TopBar attention={attention} theme={theme} />
      <div className={`app-main${railOpen ? '' : ' rail-closed'}`}>
        <Rail />
        <main className="content">
          <ErrorBoundary name={view} key={view}>
            {view === 'map' && <MapView />}
            {view === 'issues' && <IssuesView />}
            {view === 'sessions' && <SessionsView />}
          </ErrorBoundary>
        </main>
      </div>
      <ErrorBoundary name="details panel">
        <Drawer />
      </ErrorBoundary>
      <ErrorBoundary name="dialog">
        <Dialogs />
      </ErrorBoundary>
      <ErrorBoundary name="chat">
        <ChatWindow />
      </ErrorBoundary>
      <Palette />
      <Toasts />
    </div>
  );
}
