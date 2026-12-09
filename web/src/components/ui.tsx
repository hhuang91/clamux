import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, GitMerge, GitPullRequest, GitPullRequestClosed, Laptop, Monitor, Server, X } from 'lucide-react';
import type { PullRequest, SessionView } from '@shared/types';
import { ago, agoLong, clock, copyText, duration } from '../lib/format';
import { movedSincePr, type Tone } from '../lib/model';
import { toast, useStore } from '../store';

export function StatusDot({ tone, title }: { tone: Tone; title?: string }) {
  return <span className="dot" data-tone={tone} title={title} />;
}

export function TimeAgo({ ts, prefix = '' }: { ts?: number; prefix?: string }) {
  const now = useStore((s) => s.now);
  if (!ts) return null;
  return <span title={`${clock(ts)} · ${agoLong(ts, now)}`}>{prefix + ago(ts, now)}</span>;
}

/** Ring that empties as the prompt cache's TTL runs out. */
export function CacheRing({ s, size = 16 }: { s: SessionView; size?: number }) {
  const now = useStore((st) => st.now);
  const warn = useStore((st) => st.settings.cacheWarnMinutes);
  if (!s.cacheExpiresAt || !s.cacheTtlSec) return null;
  const ttl = s.cacheTtlSec * 1000;
  const left = s.cacheExpiresAt - now;
  const frac = Math.max(0, Math.min(1, left / ttl));
  const r = size / 2 - 2;
  const c = 2 * Math.PI * r;
  const color = left <= 0 ? 'var(--c-cold)' : left < warn * 60_000 ? 'var(--c-cache)' : 'var(--c-done)';
  const title =
    left > 0
      ? `Prompt cache warm for ${duration(left)} more. Continuing before then reuses the cached context (faster, cheaper).`
      : `Prompt cache expired ${duration(-left)} ago: the next message re-sends the whole context.`;
  return (
    <span className="row" style={{ gap: 5 }} title={title}>
      <svg className="cache-ring" width={size} height={size}>
        <circle className="track" cx={size / 2} cy={size / 2} r={r} strokeWidth={2.5} fill="none" />
        <circle className="bar" cx={size / 2} cy={size / 2} r={r} strokeWidth={2.5} fill="none" stroke={color} strokeDasharray={c} strokeDashoffset={c * (1 - frac)} strokeLinecap="round" />
      </svg>
      <span style={{ color: left > 0 && left < warn * 60_000 ? 'var(--c-cache)' : undefined }}>{left > 0 ? `${duration(left)} warm` : 'cache cold'}</span>
    </span>
  );
}

export function GitHubMark({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M24 10h-6l-4 6 4 6h6M8 10h6M8 22h6" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="14" cy="16" r="2.2" fill="#fff" />
    </svg>
  );
}

export function MachineIcon({ platform, size = 15 }: { platform: string; size?: number }) {
  const Icon = platform === 'darwin' ? Laptop : platform === 'linux' ? Server : Monitor;
  return <Icon size={size} className="m-icon" />;
}

/** A branch's pull request: open (draft / approved), merged or closed. `head` / `last`: the worktree's commit and its latest commit, to tell when it moved on after the merge. */
export function PrChip({ pr, head, last, prefix = '' }: { pr: PullRequest; head?: string; last?: { at: number }; prefix?: string }) {
  const merged = pr.state === 'MERGED';
  const closed = pr.state === 'CLOSED';
  const done = merged || closed;
  const moved = movedSincePr(pr, head, last);
  const when = merged ? pr.mergedAt : closed ? pr.closedAt : undefined;
  const title = [pr.title, merged ? `Merged${when ? ` on ${new Date(when).toLocaleDateString()}` : ''}` : closed ? 'Closed without merging' : '', moved ? 'This worktree has commits after that.' : '']
    .filter(Boolean)
    .join('\n');
  return (
    <a
      className={`chip pr${pr.isDraft && !done ? ' draft' : ''}${merged ? ' merged' : ''}${closed ? ' closed' : ''}`}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={title}
      onClick={(e) => e.stopPropagation()}
    >
      {merged ? <GitMerge size={11} /> : closed ? <GitPullRequestClosed size={11} /> : <GitPullRequest size={11} />}
      {prefix}#{pr.number}
      {merged ? ' merged' : closed ? ' closed' : pr.isDraft ? ' draft' : pr.reviewDecision === 'APPROVED' ? ' ✓' : ''}
      {moved ? '+' : ''}
    </a>
  );
}

export function CopyButton({ text, title = 'Copy', small = true }: { text: string; title?: string; small?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className={`icon-btn${small ? ' small' : ''}`}
      title={title}
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(text)) {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } else toast({ level: 'error', title: 'Could not copy' });
      }}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

export function Toggle({ on, onChange, title }: { on: boolean; onChange: (v: boolean) => void; title?: string }) {
  return <button className={`toggle${on ? ' on' : ''}`} title={title} role="switch" aria-checked={on} onClick={() => onChange(!on)} />;
}

export function Modal({ title, onClose, children, footer, wide, icon }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; icon?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    const first = ref.current?.querySelector<HTMLElement>('[autofocus], input, textarea, select');
    first?.focus();
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' wide' : ''}`} ref={ref} role="dialog" aria-label={title}>
        <div className="modal-head">
          {icon}
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label style={{ display: 'block' }}>
      <span className="label">{label}</span>
      {children}
      {hint && <div className="hint" style={{ marginTop: 4 }}>{hint}</div>}
    </label>
  );
}

export function Code({ text }: { text: string }) {
  return (
    <div className="codeblock">
      {text}
      <CopyButton text={text} />
    </div>
  );
}

export function ProgressBar({ value, max }: { value: number; max: number }) {
  const pct = max ? Math.round((value / max) * 100) : 0;
  return (
    <div className="progress" title={`${value} of ${max} done`}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}
