/** Files, pages and plans a session produced: thumbnails, previews, open on its machine. */
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileText, FolderOpen, Image as ImageIcon, ListChecks, Loader2, MessagesSquare, X } from 'lucide-react';
import type { ArtifactPreview } from '@shared/protocol';
import type { Artifact, SessionView } from '@shared/types';
import { baseName } from '@shared/paths';
import { api } from '../api';
import { ago, copyText } from '../lib/format';
import { Markdown } from '../lib/markdown';
import { toast, ui, useStore } from '../store';
import { CopyButton } from './ui';

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
const MARKDOWN = /\.(md|markdown)$/i;
/** files the agent previews as text (keep in step with src/agent/artifacts.ts) */
const TEXT = /\.(md|markdown|txt|csv|tsv|json|log|html?|xml|ya?ml|toml|ini|py|ts|tsx|js|mjs|cjs|css|sh|ps1|bat|cmd|ipynb)$/i;
const THUMB_BYTES = 1500;

/** The first lines of a document, drawn as a small page. */
function DocThumb({ name, preview }: { name: string; preview: Extract<ArtifactPreview, { type: 'text' }> }) {
  let text = preview.text;
  // a cut-off read can end mid-line (or mid-character): stop at the last whole line
  if (preview.truncated && text.lastIndexOf('\n') > 0) text = text.slice(0, text.lastIndexOf('\n'));
  return (
    <span className="doc-thumb" aria-hidden>
      <span className="doc-page">{MARKDOWN.test(name) ? <Markdown text={text} /> : <pre>{text}</pre>}</span>
    </span>
  );
}

function useVisible(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

function Viewer({ name, preview, onClose }: { name: string; preview: ArtifactPreview; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="viewer" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="viewer-bar">
        <b>{name}</b>
        <span className="spacer" />
        <button className="icon-btn" onClick={onClose} title="Close (Esc)">
          <X size={16} />
        </button>
      </div>
      {preview.type === 'image' && <img className="viewer-img" src={`data:${preview.mime};base64,${preview.data}`} alt={name} />}
      {preview.type === 'text' && (
        <div className="viewer-text">
          {MARKDOWN.test(name) ? <Markdown text={preview.text} /> : <pre>{preview.text}</pre>}
          {preview.truncated && <div className="hint">Only the beginning of the file is shown.</div>}
        </div>
      )}
      {preview.type === 'none' && <div className="viewer-text">{preview.reason}</div>}
    </div>
  );
}

/** One file a session shared or wrote. */
export function ArtifactFile({ sessionKey, path, caption, at, compact }: { sessionKey: string; path: string; caption?: string; at?: number; compact?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useVisible(ref);
  const online = useStore((st) => !!st.machines[st.sessions[sessionKey]?.machineId ?? '']?.online);
  const [preview, setPreview] = useState<ArtifactPreview | 'loading' | 'error' | null>(null);
  /** what the tile shows: the image itself, or the first lines of a document */
  const [thumb, setThumb] = useState<ArtifactPreview | null>(null);
  const [viewing, setViewing] = useState(false);
  const isImage = IMAGE.test(path);
  const isText = !isImage && TEXT.test(path);
  const name = baseName(path);
  const load = async (): Promise<ArtifactPreview | undefined> => {
    if (preview && typeof preview === 'object') return preview;
    if (thumb?.type === 'image' || (thumb?.type === 'text' && !thumb.truncated)) {
      setPreview(thumb);
      return thumb;
    }
    setPreview('loading');
    try {
      const p = (await api.artifactPreview(sessionKey, path)) as ArtifactPreview;
      setPreview(p);
      return p;
    } catch (err) {
      setPreview('error');
      toast({ level: 'error', title: 'Could not preview', body: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };
  useEffect(() => {
    if (!visible || !online || thumb || !(isImage || isText)) return;
    let live = true;
    api
      .artifactPreview(sessionKey, path, isText ? THUMB_BYTES : undefined)
      .then((p) => live && setThumb(p as ArtifactPreview))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [visible, online, thumb, isImage, isText, sessionKey, path]);
  const open = async () => {
    const p = await load();
    if (p) setViewing(true);
  };
  return (
    <div className={`artifact-file${compact ? ' compact' : ''}`} ref={ref}>
      <button className="thumb" onClick={() => void open()} title={isImage ? 'View' : 'Preview'} disabled={!online}>
        {thumb?.type === 'image' ? (
          <img src={`data:${thumb.mime};base64,${thumb.data}`} alt={name} loading="lazy" />
        ) : thumb?.type === 'text' && thumb.text.trim() ? (
          <DocThumb name={name} preview={thumb} />
        ) : preview === 'loading' ? (
          <Loader2 size={18} className="spin" />
        ) : isImage ? (
          <ImageIcon size={20} />
        ) : (
          <FileText size={20} />
        )}
      </button>
      <div className="meta">
        <div className="name" title={path}>
          {name}
        </div>
        {caption && <div className="caption">{caption}</div>}
        <div className="acts">
          {at ? <span className="hint">{ago(at)} ago</span> : null}
          <span className="spacer" />
          <button className="icon-btn small" title="Open with its app on that machine" onClick={() => void api.artifactOpen(sessionKey, path)} disabled={!online}>
            <FolderOpen size={13} />
          </button>
          <CopyButton text={path} title="Copy path" />
        </div>
      </div>
      {viewing && preview && typeof preview === 'object' && <Viewer name={name} preview={preview} onClose={() => setViewing(false)} />}
    </div>
  );
}

function LinkRow({ a }: { a: Artifact }) {
  return (
    <a className="artifact-link" href={a.url} target="_blank" rel="noreferrer" title={a.url}>
      <ExternalLink size={14} />
      <span className="ellipsis">{a.title ?? a.url?.replace(/^https:\/\//, '')}</span>
      <span className="hint">{ago(a.at)} ago</span>
    </a>
  );
}

/** The drawer's "Artifacts" section. */
export function ArtifactsSection({ s }: { s: SessionView }) {
  const arts = [...(s.artifacts ?? [])].reverse();
  if (!arts.length) return <div className="muted">Nothing shared yet. Files Claude sends you, documents it writes, published pages and plans show up here.</div>;
  const files = arts.filter((a) => a.kind === 'file' && a.path);
  const links = arts.filter((a) => a.kind === 'link' && a.url);
  const plans = arts.filter((a) => a.kind === 'plan');
  return (
    <div className="artifacts">
      {files.length > 0 && (
        <div className="artifact-grid">
          {files.slice(0, 12).map((a) => (
            <ArtifactFile key={a.path} sessionKey={s.key} path={a.path!} caption={a.title} at={a.at} compact />
          ))}
        </div>
      )}
      {links.map((a) => (
        <LinkRow key={a.url} a={a} />
      ))}
      {plans.slice(0, 3).map((a) => (
        <button key={a.at} className="artifact-link" onClick={() => ui.openChat(s.key)} title="Read the plan in the chat">
          <ListChecks size={14} />
          <span className="ellipsis">Plan: {a.title}</span>
          <MessagesSquare size={13} />
        </button>
      ))}
    </div>
  );
}

export { copyText };
