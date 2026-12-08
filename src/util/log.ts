/* Minimal leveled logger. CLAMUX_LOG=debug|info|warn|error */
type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const COLORS: Record<Level, string> = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };
const threshold = ORDER[(process.env.CLAMUX_LOG as Level) ?? 'info'] ?? ORDER.info;
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

function emit(level: Level, scope: string, msg: string, extra?: unknown): void {
  if (ORDER[level] < threshold) return;
  const time = new Date().toLocaleTimeString([], { hour12: false });
  const tag = useColor ? `${COLORS[level]}${level.padEnd(5)}\x1b[0m` : level.padEnd(5);
  const scopeTxt = useColor ? `\x1b[35m${scope}\x1b[0m` : scope;
  const line = `${time} ${tag} ${scopeTxt} ${msg}`;
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  if (extra !== undefined) out(line, extra instanceof Error ? extra.message : extra);
  else out(line);
}

export interface Logger {
  debug(msg: string, extra?: unknown): void;
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
}

export function logger(scope: string): Logger {
  return {
    debug: (m, e) => emit('debug', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    error: (m, e) => emit('error', scope, m, e),
  };
}
