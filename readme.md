# ClaMux: **Cla**ude **Mu**ltiple**x**er

A command center for every Claude Code session you run, across repos, worktrees and machines.

You keep using `claude` in your terminals exactly as before. clamux watches them and shows:

- **A map** of every machine → repo → worktree → session, with live status (working, needs you,
  done, idle, interrupted), what each session is doing right now (current tool, plan progress,
  last reply), monorepo sub-folders, linked GitHub issues and PRs, and curved connectors
  between them, including dashed links across machines (same branch checked out twice,
  sessions that talk to each other, the same issue worked on in two places).
- **An attention queue**: sessions waiting for your permission or answer first, then finished
  turns you have not looked at, then sessions whose **1-hour prompt cache is about to expire**
  (reply before then and you don't pay to re-send the whole context), then sessions whose
  process died (crash, forced Windows update) with a one-click **Resume**, then forgotten
  idle ones.
- **Issues**: every open GitHub issue of your repos, which sessions on which machines work on
  it, conflict warnings when two places work on the same issue, and **Start** to spin up a
  worktree + session for an issue.
- **Sessions**: full history grouped by folder (worktree + sub-folder), searchable, each with
  Resume. Never again "which folder did I start that session in?".
- **Session details**: Claude's own "while you were away" summary, the todo list, current
  tool, context size, cache countdown, peer name, Remote Control link, issue, connections, and
  the recent conversation.
- **Actions**: open a terminal in the session's folder, resume a session in the right folder,
  start a session (optionally in a new worktree for an issue, named so other sessions can find
  it), open the folder, open in VS Code.
- **Session-to-session messaging** (with the plugin): connect two sessions from the UI and
  they get introduced; sessions message each other with `clamux-msg send <handle> "…"`, across
  machines, and idle sessions wake up to read it.

## Quick start (the PC that runs the command center)

Needs Node.js 22+, git, and ideally the GitHub CLI (`gh auth login`) for issues and PRs.

```powershell
npm install
npm run build
node dist/clamux.mjs hub --open        # or: npm start
```

Open http://127.0.0.1:7370. That's it: clamux reads Claude Code's local files, so every session
on this machine shows up, including ones you started before clamux.

To have a `clamux` command everywhere: `npm link` (or `npm i -g .`) in this folder.

### Optional: the Claude Code plugin

```powershell
clamux plugin install     # asks before changing anything
```

This adds a small plugin (user scope) whose hooks tell clamux *why* a session waits (the exact
permission it asks for), when turns end and when sessions exit cleanly, plus the mailbox and
`clamux-msg` for messaging. Without it clamux still works: live status comes from Claude Code's
own session registry and transcripts. In sessions that were already running, type
`/reload-plugins`. Remove it any time with `claude plugin disable clamux@clamux`.

## More machines

On the hub PC, restart with `clamux hub --lan` (allow Node through the firewall), then run
`clamux token`, or use **Add another machine** in the UI. It prints two commands for the other
machine, e.g. on Windows:

```powershell
Invoke-WebRequest "http://<hub-ip>:7370/clamux.mjs?token=<token>" -OutFile clamux.mjs
node clamux.mjs agent --hub ws://<hub-ip>:7370 --token <token>
```

The helper is a single file (the hub serves its own build). It remembers the hub and token, so
next time `node clamux.mjs agent` is enough. Each machine shows up as its own lane; actions
(terminal, resume, new session) run on that machine. A Tailscale/VPN address works the same as
a LAN one; set `CLAMUX_ALLOWED_HOSTS=my-pc.tailnet.ts.net` on the hub to use a host name.

## Commands

| | |
| --- | --- |
| `clamux hub [--port 7370] [--lan] [--open] [--label name]` | command center + this machine's agent |
| `clamux agent --hub <url> --token <token> [--label name]` | helper on another machine |
| `clamux token` | pairing commands for another machine |
| `clamux status` / `clamux doctor` | what runs here / what is missing |
| `clamux plugin install [--yes]` | add the Claude Code plugin |
| `clamux msg peers` / `clamux msg send <handle> <text>` | message sessions from a shell |

Keys in the UI: `Ctrl+K` search everything · `1` `2` `3` switch views · `j` / `k` walk the
attention queue · `n` new session · `[` toggle the side panel · `Esc` close.

## Where the data comes from

| What | Source |
| --- | --- |
| live sessions, busy / idle / waiting, peer names | `~/.claude/sessions/<pid>.json` (Claude Code's own registry) |
| titles, prompts, current tool, todos, context size, cache TTL, away summaries, SendMessage traffic | transcripts `~/.claude/projects/*/<id>.jsonl`, tailed incrementally |
| permission prompts, turn ends, clean exits | plugin hooks → `127.0.0.1:7371` |
| repos, worktrees, branches, dirty / ahead / behind | `git` |
| issues, PRs | `gh` on the hub machine |
| your labels, issue links, "seen", links between sessions, settings | `~/.clamux/hub.json` |

Everything is read-only towards Claude Code. Transcript and registry formats are internal to
Claude Code and can change between versions; clamux parses them defensively and ignores what it
does not know.

## Security

- The hub listens on `127.0.0.1` unless you pass `--lan`. Only a request that is literally
  local (loopback address *and* `Host: localhost/127.0.0.1:<port>`) skips the token; everything
  else (other machines, other browsers, traffic through a local tunnel or proxy) needs the token
  from `~/.clamux/config.json`. A browser that opens `/?token=…` once keeps an HttpOnly cookie.
- `Host` and `Origin` must match an allowed `host:port` exactly, so other web pages cannot drive
  clamux (cross-site WebSocket, DNS rebinding). The hook endpoint (`127.0.0.1:7371`) refuses
  requests with an `Origin` or a foreign `Host`.
- A remote agent cannot take the hub's machine id or a connected one, and can only report its own
  sessions. Malformed requests and frames are answered or dropped, never fatal.
- Agents only open terminals in folders they know (worktrees, repo checkouts, session folders)
  and never run commands the hub sends; actions are a fixed list with validated arguments.
- Messages between sessions arrive in Claude as "[clamux] Message from …" reminders; the plugin's
  skill tells Claude to treat them like requests from a colleague, not from you.

## Development

```powershell
npm run dev          # hub (tsx watch) + Vite on http://localhost:5173
npm run check        # typecheck + tests
npm run build        # dist/web + dist/clamux.mjs
```

See `docs/architecture.md` for how the pieces fit together and `CLAUDE.md` for conventions.

## License

Apache License 2.0. See [LICENSE](LICENSE).
