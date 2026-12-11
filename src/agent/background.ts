/**
 * Claude Code background sessions (`claude --bg`): what clamux reads back from the CLI. Its
 * output is written for people and can change between versions, so every parser here is
 * forgiving, and a miss only costs a less precise message.
 */

/** The short id `claude --bg` prints ("backgrounded · 710c661b · name (idle ...)"). */
export function parseBackgrounded(out: string): string | undefined {
  const m = /backgrounded\s*\S?\s*([0-9a-f]{6,16})\b/i.exec(out);
  return m ? m[1]!.toLowerCase() : undefined;
}

/** `claude --bg` refuses a folder Claude Code has not been told to trust: it cannot ask there. */
export function notTrusted(out: string): boolean {
  return /workspace not trusted/i.test(out);
}

/** A background session's short id, the only form clamux passes to attach / stop / respawn / logs. */
export function isBgId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{6,16}$/i.test(v);
}

/** The last line worth showing from a command's output (for error messages). */
export function lastLine(out: string): string | undefined {
  return plainScreen(out).pop();
}

/**
 * Terminal output as plain lines: moves to another line or position become line breaks, moves
 * along the line become spaces, other control codes go.
 */
export function plainScreen(raw: string): string[] {
  const text = raw
    .replace(/\x1b\[(\d*)C/g, (_m, n: string) => ' '.repeat(Math.min(200, Number(n) || 1)))
    .replace(/\x1b\[[\d;]*[HfBEF]/g, '\n')
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '');
  return text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l && !/^[\s─━╌┄═│|-]+$/.test(l));
}

/**
 * What a background session that has not started yet is waiting for, from `claude logs`: a new
 * MCP server in the project, or otherwise the last question on its screen.
 */
export function startupQuestion(raw: string): string | undefined {
  const lines = plainScreen(raw);
  const mcp = /New MCP server found in this project:\s*(\S+)/i.exec(lines.join(' '));
  if (mcp) return `Asks whether to use a new MCP server from this project: ${mcp[1]}`;
  const asks = [...lines].reverse().find((l) => /\?$/.test(l) && l.length <= 200);
  return asks ? `Asks: ${asks}` : undefined;
}

/**
 * What ssh runs on the other machine to open one of its background sessions: the claude its agent
 * found (a plain path needs no quoting), else claude through a login shell, so the PATH of a login
 * applies (`ssh host command` often lacks ~/.local/bin).
 */
export function sshAttachCommand(bgId: string, platform?: string, claudePath?: string): string {
  if (!isBgId(bgId)) throw new Error('not a background session id');
  const id = bgId.toLowerCase();
  const plain = claudePath && /^[\w:./\\-]+$/.test(claudePath) ? claudePath : undefined;
  if (platform === 'win32') return `${plain ?? 'claude'} attach ${id}`;
  return plain ? `${plain} attach ${id}` : `exec $SHELL -lic 'claude attach ${id}'`;
}

/**
 * What ssh runs on the other machine for a shell in one of its folders: a login shell on macOS /
 * Linux; on Windows PowerShell 7 if it has it, else Windows PowerShell, started so it works whether
 * its ssh server runs commands in cmd or in PowerShell. A Windows folder name with % (cmd expands
 * it even in quotes) or " is refused.
 */
export function sshShellCommand(cwd: string, platform?: string, pwsh?: boolean): string {
  if (!cwd.trim() || /[\r\n\0]/.test(cwd)) throw new Error('no folder to open');
  if (platform === 'win32') {
    if (/["%]/.test(cwd)) throw new Error(`this folder name cannot be passed over ssh: ${cwd}`);
    // no trailing backslash (it would escape the closing quote); a drive root stays a folder
    let dir = cwd.replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(dir)) dir += '\\.';
    return pwsh ? `pwsh -NoLogo -WorkingDirectory "${dir}"` : `powershell -NoLogo -NoExit -Command "Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'"`;
  }
  return `cd '${cwd.replace(/'/g, `'\\''`)}' && exec $SHELL -l`;
}
