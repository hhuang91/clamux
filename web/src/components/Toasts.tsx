import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { dismissToast, ui, useStore } from '../store';

const ICON = {
  success: <CheckCircle2 size={16} color="var(--c-done)" />,
  error: <XCircle size={16} color="var(--c-waiting)" />,
  warning: <AlertTriangle size={16} color="var(--c-waiting)" />,
  info: <Info size={16} color="var(--c-info)" />,
};

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-level={t.level}>
          {ICON[t.level]}
          <div className="grow">
            <b title={t.title}>{t.title}</b>
            {t.body && <div className="body">{t.body}</div>}
          </div>
          {t.sessionKey && (
            <button
              className="btn small"
              onClick={() => {
                ui.select(t.sessionKey);
                dismissToast(t.id);
              }}
            >
              Open
            </button>
          )}
          <button className="icon-btn small" onClick={() => dismissToast(t.id)} title="Dismiss">
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
