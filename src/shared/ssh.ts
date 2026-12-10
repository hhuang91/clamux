/**
 * How the hub PC reaches another machine with ssh, to Show that machine's background sessions in
 * a terminal here: an alias from ~/.ssh/config, `user@host`, or `user@host:port` (kept as
 * `ssh://user@host:port`, which OpenSSH takes). Nothing ssh could read as an option.
 */
export function sshTarget(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 200) return undefined;
  const v = raw.trim().replace(/^ssh:\/\//i, '');
  const m = /^((?:[A-Za-z0-9][\w.-]*@)?[A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?$/.exec(v);
  if (!m) return undefined;
  return m[2] ? `ssh://${m[1]}:${m[2]}` : m[1];
}
