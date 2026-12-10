/**
 * Opening terminals, resuming / starting Claude sessions in them, opening folders and editors.
 *
 * Windows: Windows Terminal (`wt -w 0 nt -d <cwd> ...`) with a PowerShell
 * -EncodedCommand, which sidesteps every quoting problem of wt / cmd / PowerShell.
 * macOS: Terminal.app (or iTerm / Ghostty) via osascript / open.
 * Linux: the first terminal emulator found.
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TerminalConfig } from '../util/config.js';
import { clamuxHome } from '../util/config.js';
import { launchDetached, run, which } from '../util/exec.js';
import { logger } from '../util/log.js';

const log = logger('launcher');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(id: string): void {
  if (!UUID_RE.test(id)) throw new Error(`not a session id: ${id}`);
}

export function assertDir(p: string): void {
  if (!p || !existsSync(p) || !statSync(p).isDirectory()) throw new Error(`folder not found: ${p}`);
}

/** Environment for launched programs: drop variables a parent Claude Code session would leak. */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^CLAUDE/i.test(k) && k !== 'CLAUDE_CONFIG_DIR') continue;
    if (/^npm_/i.test(k) || k === 'INIT_CWD' || k === 'CLAMUX_DEV') continue;
    env[k] = v;
  }
  return env;
}

/** Session display names: keep them simple so they survive every shell. */
export function sanitizeName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const s = name.replace(/[^\w .#:()/+-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 64);
  return s || undefined;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface ClaudeCommand {
  /** resume an existing session */
  resume?: string;
  /** start a new session with this id */
  sessionId?: string;
  name?: string;
  /** claude --model (an alias such as opus, or a full model name) */
  model?: string;
  /** claude --effort */
  effort?: string;
  /** file holding the first prompt */
  promptFile?: string;
  /** claude --remote-control: the session can also be used from claude.ai and the Claude app */
  remoteControl?: boolean;
  /** claude --bg: a background session (Claude Code picks its id; no terminal) */
  background?: boolean;
  /** claude attach <id>: open a background session (everything else is ignored) */
  attach?: string;
  /** a plain subcommand such as ['stop', id] (everything else is ignored); each word is quoted */
  args?: string[];
  /** not claude itself: ssh to another machine and run `remote` there (Show across machines) */
  ssh?: { target: string; remote: string };
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** A model name or alias safe to pass on (letters, digits, . - _ and a [1m]-style suffix). */
export function sanitizeModel(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9][\w.-]{0,63}(\[\w{1,8}\])?$/.test(v.trim()) ? v.trim() : undefined;
}

export function sanitizeEffort(v: unknown): string | undefined {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v) ? v : undefined;
}

function claudeArgsPs(c: ClaudeCommand, legacyPs: boolean): string {
  if (c.ssh) return `ssh -t -- ${psQuote(c.ssh.target)} ${psQuote(c.ssh.remote)}`;
  if (c.attach) return `claude attach ${psQuote(c.attach)}`;
  if (c.args) return ['claude', ...c.args.map(psQuote)].join(' ');
  const parts = ['claude'];
  // --remote-control takes an optional name, which must not swallow the prompt: it goes first,
  // named after the session, and is otherwise followed by --bg / --resume / --session-id
  if (c.remoteControl) parts.push('--remote-control', ...(c.name ? [psQuote(c.name)] : []));
  if (c.background) parts.push('--bg');
  if (c.resume) parts.push('--resume', psQuote(c.resume));
  // --bg picks its own id (and warns about --session-id)
  if (c.sessionId && !c.background) parts.push('--session-id', psQuote(c.sessionId));
  if (c.name) parts.push('--name', psQuote(c.name));
  if (c.model) parts.push('--model', psQuote(c.model));
  if (c.effort) parts.push('--effort', psQuote(c.effort));
  if (c.promptFile) {
    // Windows PowerShell 5.1 mangles embedded double quotes when calling native programs.
    parts.push(legacyPs ? `((Get-Content -Raw -LiteralPath ${psQuote(c.promptFile)}) -replace '"', [char]0x201D)` : `(Get-Content -Raw -LiteralPath ${psQuote(c.promptFile)})`);
  }
  return parts.join(' ');
}

function claudeArgsSh(c: ClaudeCommand): string {
  if (c.ssh) return `ssh -t -- ${shQuote(c.ssh.target)} ${shQuote(c.ssh.remote)}`;
  if (c.attach) return `claude attach ${shQuote(c.attach)}`;
  if (c.args) return ['claude', ...c.args.map(shQuote)].join(' ');
  const parts = ['claude'];
  if (c.remoteControl) parts.push('--remote-control', ...(c.name ? [shQuote(c.name)] : []));
  if (c.background) parts.push('--bg');
  if (c.resume) parts.push('--resume', shQuote(c.resume));
  if (c.sessionId && !c.background) parts.push('--session-id', shQuote(c.sessionId));
  if (c.name) parts.push('--name', shQuote(c.name));
  if (c.model) parts.push('--model', shQuote(c.model));
  if (c.effort) parts.push('--effort', shQuote(c.effort));
  if (c.promptFile) parts.push(`"$(cat ${shQuote(c.promptFile)})"`);
  return parts.join(' ');
}

export function writePromptFile(sessionId: string, prompt: string): string {
  const dir = path.join(clamuxHome(), 'prompts');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.md`);
  writeFileSync(file, prompt, 'utf8');
  return file;
}

/** What a human would type to do the same thing (shown in the UI as "copy command"). */
export function humanCommand(platform: string, cwd: string, c: ClaudeCommand): string {
  if (platform === 'win32') return `cd ${JSON.stringify(cwd)}; ${claudeArgsPs({ ...c, promptFile: undefined }, false)}`;
  return `cd ${shQuote(cwd)} && ${claudeArgsSh({ ...c, promptFile: undefined })}`;
}

export class Launcher {
  constructor(
    private readonly config: TerminalConfig = {},
    private readonly editor?: string[],
  ) {}

  get hasEditor(): boolean {
    return !!this.editor?.length || !!which('code');
  }

  /**
   * Make a first prompt safe to pass on the command line. When `claude` is an npm .cmd/.bat
   * shim on Windows, cmd.exe re-parses the arguments, so a quote plus & | < > ^ % ! in the text
   * (for example from a GitHub issue title) could run commands. The native claude.exe and
   * POSIX shells get the prompt verbatim.
   */
  preparePrompt(prompt: string): string {
    if (process.platform !== 'win32') return prompt;
    const claude = which('claude') ?? '';
    if (!/\.(cmd|bat)$/i.test(claude)) return prompt;
    return prompt.replace(/["&|<>^%!\r]/g, ' ').replace(/\n/g, ' ');
  }

  get terminalName(): string | undefined {
    try {
      return this.pick();
    } catch {
      return undefined;
    }
  }

  private pick(): string {
    const kind = this.config.kind && this.config.kind !== 'auto' ? this.config.kind : undefined;
    if (kind) return kind;
    if (process.platform === 'win32') return which('wt') ? 'wt' : 'cmd';
    if (process.platform === 'darwin') return 'terminal';
    for (const t of ['gnome-terminal', 'konsole', 'kitty', 'wezterm', 'alacritty', 'xfce4-terminal', 'x-terminal-emulator', 'xterm']) {
      if (which(t)) return t;
    }
    throw new Error('no terminal emulator found (set terminal.kind in ~/.clamux/config.json)');
  }

  private winShell(): { exe: string; legacy: boolean } {
    if (this.config.shell) return { exe: this.config.shell, legacy: /powershell(\.exe)?$/i.test(this.config.shell) };
    if (which('pwsh')) return { exe: 'pwsh.exe', legacy: false };
    return { exe: 'powershell.exe', legacy: true };
  }

  /**
   * Run claude without a terminal (background sessions: start, stop, respawn, logs, agents) and
   * capture what it prints. Through PowerShell on Windows, so a claude.cmd shim works as well as
   * claude.exe, with the same quoting as in terminals.
   */
  async runClaude(cwd: string, c: ClaudeCommand, timeoutMs = 60_000): Promise<{ code: number | null; out: string; stdout: string }> {
    assertDir(cwd);
    const env = cleanEnv();
    if (process.platform === 'win32') {
      const shell = this.winShell();
      const script = `${claudeArgsPs(c, shell.legacy)}; exit $LASTEXITCODE`;
      const r = await run(shell.exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { cwd, env, timeoutMs });
      return { code: r.timedOut ? null : r.code, out: `${r.stdout}\n${r.stderr}`, stdout: r.stdout };
    }
    const r = await run('/bin/sh', ['-c', claudeArgsSh(c)], { cwd, env, timeoutMs });
    return { code: r.timedOut ? null : r.code, out: `${r.stdout}\n${r.stderr}`, stdout: r.stdout };
  }

  /**
   * Open a terminal at `cwd`, optionally running claude in it. `keepOpen: false`: the terminal
   * closes when claude exits (as when you detach from a background session), unless it failed.
   */
  async open(cwd: string, title: string, claude?: ClaudeCommand, opts: { keepOpen?: boolean } = {}): Promise<string> {
    assertDir(cwd);
    const env = cleanEnv();
    const kind = this.pick();
    const keep = opts.keepOpen !== false || !claude;
    const safeTitle = title.replace(/[;"\r\n]/g, ' ').slice(0, 60) || 'clamux';
    if (kind === 'custom') return this.openCustom(cwd, safeTitle, claude, env);

    if (process.platform === 'win32') {
      const shell = this.winShell();
      const script = claude ? `${claudeArgsPs(claude, shell.legacy)}${keep ? '' : "; if ($LASTEXITCODE) { Read-Host 'clamux: press Enter to close' }"}` : '';
      const encoded = script ? Buffer.from(script, 'utf16le').toString('base64') : '';
      const shellArgs = script ? [shell.exe, ...(keep ? ['-NoExit'] : []), '-EncodedCommand', encoded] : [shell.exe, '-NoExit'];
      if (kind === 'wt') {
        const esc = (s: string) => s.replace(/;/g, '\\;');
        const args = [...(this.config.newWindow ? ['-w', 'new'] : ['-w', '0']), 'nt', '-d', esc(cwd), '--title', esc(safeTitle), ...shellArgs];
        await launchDetached(which('wt') ?? 'wt.exe', args, { env });
        return `wt ${args.join(' ')}`;
      }
      // classic console window via cmd's start (verbatim command line: start's quoting rules are special)
      if (cwd.includes('"')) throw new Error('unsupported folder name');
      const line = `/d /s /c start "${safeTitle}" /D "${cwd}" ${shellArgs.join(' ')}`;
      await launchDetached('cmd.exe', [line], { env, windowsVerbatimArguments: true });
      return `cmd.exe ${line}`;
    }

    const shellCmd = claude
      ? keep
        ? `${claudeArgsSh(claude)}; exec "\${SHELL:-/bin/bash}" -l`
        : `${claudeArgsSh(claude)} || { printf '\\nclamux: press Enter to close'; read -r _; }`
      : '';
    if (process.platform === 'darwin') {
      if (kind === 'iterm') {
        const cmd = `cd ${shQuote(cwd)}${shellCmd ? ' && ' + shellCmd : ''}`;
        const osa = [
          'tell application "iTerm"',
          'activate',
          'set w to (create window with default profile)',
          `tell current session of w to write text ${JSON.stringify(cmd)}`,
          'end tell',
        ];
        await launchDetached('osascript', osa.flatMap((l) => ['-e', l]), { env });
        return 'osascript (iTerm)';
      }
      if (kind === 'ghostty') {
        const args = ['-na', 'Ghostty', '--args', `--working-directory=${cwd}`];
        if (shellCmd) args.push('-e', '/bin/bash', '-lc', shellCmd);
        await launchDetached('open', args, { env });
        return `open ${args.join(' ')}`;
      }
      if (!shellCmd) {
        await launchDetached('open', ['-a', 'Terminal', cwd], { env });
        return `open -a Terminal ${cwd}`;
      }
      const cmd = `cd ${shQuote(cwd)} && ${shellCmd}`;
      await launchDetached('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(cmd)}`, '-e', 'tell application "Terminal" to activate'], { env });
      return 'osascript (Terminal)';
    }

    // linux
    const inner = shellCmd || 'exec "${SHELL:-/bin/bash}" -l';
    const bash = ['bash', '-lc', inner];
    const table: Record<string, string[]> = {
      'gnome-terminal': [`--working-directory=${cwd}`, `--title=${safeTitle}`, '--', ...bash],
      konsole: ['--workdir', cwd, '-e', ...bash],
      kitty: ['--directory', cwd, '--title', safeTitle, ...bash],
      wezterm: ['start', '--cwd', cwd, '--', ...bash],
      alacritty: ['--working-directory', cwd, '--title', safeTitle, '-e', ...bash],
      'xfce4-terminal': [`--working-directory=${cwd}`, `--title=${safeTitle}`, '-x', ...bash],
      'x-terminal-emulator': ['-e', 'bash', '-lc', `cd ${shQuote(cwd)} && ${inner}`],
      xterm: ['-T', safeTitle, '-e', 'bash', '-lc', `cd ${shQuote(cwd)} && ${inner}`],
    };
    const args = table[kind] ?? table.xterm!;
    await launchDetached(kind, args, { env, cwd });
    return `${kind} ${args.join(' ')}`;
  }

  private async openCustom(cwd: string, title: string, claude: ClaudeCommand | undefined, env: NodeJS.ProcessEnv): Promise<string> {
    const tpl = this.config.custom;
    if (!tpl?.length) throw new Error('terminal.kind is custom but terminal.custom is empty');
    const command = claude ? (process.platform === 'win32' ? claudeArgsPs(claude, false) : claudeArgsSh(claude)) : '';
    // one pass with a function replacer: no "$&"-style patterns, no re-expanding tokens inside values
    const values: Record<string, string> = { cwd, title, command };
    const argv = tpl.map((a) => a.replace(/\{(cwd|title|command)\}/g, (_m, k: string) => values[k] ?? ''));
    await launchDetached(argv[0]!, argv.slice(1), { env, cwd });
    return argv.join(' ');
  }

  /** Open a file with its default app on this machine. */
  async openFile(p: string): Promise<void> {
    if (!existsSync(p) || statSync(p).isDirectory()) throw new Error(`file not found: ${p}`);
    if (process.platform === 'win32') await launchDetached('explorer.exe', [p]);
    else if (process.platform === 'darwin') await launchDetached('open', [p]);
    else await launchDetached('xdg-open', [p]);
  }

  async openFolder(p: string): Promise<void> {
    assertDir(p);
    if (process.platform === 'win32') await launchDetached('explorer.exe', [p]);
    else if (process.platform === 'darwin') await launchDetached('open', [p]);
    else await launchDetached('xdg-open', [p]);
  }

  async openEditor(p: string): Promise<void> {
    assertDir(p);
    const env = cleanEnv();
    if (this.editor?.length) {
      // configured argv, e.g. ["wt.exe", "-w", "0", "nt", "-d", "{path}", "nvim", "."]
      const argv = this.editor.map((a) => a.replace(/\{path\}/g, () => p));
      await launchDetached(argv[0]!, argv.slice(1), { env, cwd: p });
      return;
    }
    if (process.platform === 'win32') {
      if (p.includes('"')) throw new Error('unsupported folder name');
      // code is a .cmd shim: go through cmd with a verbatim, quoted command line
      await launchDetached('cmd.exe', [`/d /s /c code "${p}"`], { env, windowsVerbatimArguments: true, windowsHide: true });
      return;
    }
    if (process.platform === 'darwin' && !which('code')) {
      await launchDetached('open', ['-a', 'Visual Studio Code', p], { env });
      return;
    }
    await launchDetached('code', [p], { env });
  }
}

export function logLaunch(what: string, cmd: string): void {
  log.info(`${what}: ${cmd}`);
}
