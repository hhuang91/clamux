/**
 * Platform-agnostic path helpers (usable in the browser). Paths may come from any
 * machine, so both separators are handled.
 */

export function splitPath(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

export function baseName(p: string | undefined): string {
  if (!p) return '';
  const parts = splitPath(p);
  return parts[parts.length - 1] ?? p;
}

export function dirName(p: string): string {
  const m = /^(.*)[\\/][^\\/]+[\\/]?$/.exec(p);
  return m ? m[1]! : p;
}

export function pathSep(p: string): '\\' | '/' {
  return /^[a-zA-Z]:\\/.test(p) || (p.includes('\\') && !p.includes('/')) ? '\\' : '/';
}

export function joinPath(base: string, ...parts: string[]): string {
  const sep = pathSep(base);
  let out = base.replace(/[\\/]+$/, '');
  for (const part of parts) {
    if (!part) continue;
    out += sep + part.replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]+/g, sep);
  }
  return out;
}

/** Replace the home dir with ~ and keep the last `keep` segments when long. */
export function shortPath(p: string | undefined, home?: string, keep = 4): string {
  if (!p) return '';
  let s = p;
  if (home && s.toLowerCase().startsWith(home.toLowerCase())) {
    s = '~' + s.slice(home.length);
  }
  const sep = pathSep(p);
  const parts = s.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= keep + 1) return s;
  const head = parts[0] === '~' || /^[a-zA-Z]:$/.test(parts[0]!) ? parts[0] + sep : '';
  return head + '…' + sep + parts.slice(-keep).join(sep);
}

/** Relative path of `child` inside `parent` ('' if equal, undefined if not inside). Case-insensitive for Windows paths. */
export function relativeInside(parent: string, child: string): string | undefined {
  const norm = (s: string) => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const ci = /^[a-zA-Z]:/.test(parent) || /^[a-zA-Z]:/.test(child);
  const p = norm(parent);
  const c = norm(child);
  const pc = ci ? p.toLowerCase() : p;
  const cc = ci ? c.toLowerCase() : c;
  if (cc === pc) return '';
  if (cc.startsWith(pc + '/')) return c.slice(p.length + 1);
  return undefined;
}

/** Short, human-friendly address for clamux messaging, e.g. `web-app-f1df`. */
export function makeHandle(nameHint: string | undefined, sessionId: string): string {
  const slug = (nameHint ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  const tail = sessionId.replace(/[^a-f0-9]/gi, '').slice(0, 4).toLowerCase();
  return slug ? `${slug}-${tail}` : `session-${tail}`;
}
