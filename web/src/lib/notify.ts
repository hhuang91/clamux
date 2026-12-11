/** Toasts, desktop notifications, tab-title and favicon badges. */
import type { UiEvent } from '@shared/types';
import { toast, ui, useStore } from '../store';
import { userLooking } from './looking';

export function notifyEvent(ev: UiEvent): void {
  const st = useStore.getState();
  if (ev.kind !== 'session-transition') {
    toast({ level: ev.level ?? 'info', title: ev.title, body: ev.body, sessionKey: ev.sessionKey });
    return;
  }
  const s = ev.sessionKey ? st.sessions[ev.sessionKey] : undefined;
  if (s?.meta.hidden) return;
  const wanted = ev.attention === 'needs-you' ? st.settings.notifyNeedsYou : ev.attention === 'done' ? st.settings.notifyDone : true;
  const level = ev.attention === 'needs-you' ? 'warning' : ev.attention === 'interrupted' ? 'error' : 'success';
  const prefix = ev.attention === 'needs-you' ? 'Needs you · ' : ev.attention === 'done' ? 'Done · ' : 'Interrupted · ';
  toast({ level, title: prefix + ev.title, body: ev.body, sessionKey: ev.sessionKey, attention: ev.attention }, ev.attention === 'needs-you' ? 15000 : 8000);
  if (!wanted || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  // you are looking at the dashboard: the toast is enough
  if (userLooking()) return;
  const n = new Notification(prefix + ev.title, { body: ev.body ?? '', tag: ev.sessionKey, icon: '/favicon.svg' });
  n.onclick = () => {
    window.focus();
    if (ev.sessionKey) ui.select(ev.sessionKey);
    n.close();
  };
}

export async function askNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  return Notification.requestPermission();
}

const BASE_ICON =
  '<rect width="32" height="32" rx="8" fill="#D97757"/><path d="M24 10h-6l-4 6 4 6h6M8 10h6M8 22h6" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="14" cy="16" r="2.2" fill="#fff"/>';

let lastBadge = '';
export function setBadge(needsYou: number, done: number): void {
  const key = `${needsYou}|${done}`;
  if (key === lastBadge) return;
  lastBadge = key;
  const total = needsYou + done;
  document.title = total ? `(${total}) clamux` : 'clamux';
  const color = needsYou ? '#E5484D' : done ? '#2F9E6E' : '';
  const dot = color ? `<circle cx="25" cy="7" r="6.5" fill="${color}" stroke="#fff" stroke-width="2"/>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${BASE_ICON}${dot}</svg>`;
  const link = document.getElementById('favicon') as HTMLLinkElement | null;
  if (link) link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
