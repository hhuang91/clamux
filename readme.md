<p align="center"><img src="docs/images/logo.svg" width="72" height="72" alt="ClaMux logo"></p>

<h1 align="center">ClaMux</h1>

<p align="center"><b><ins>Cla</ins></b>ude&nbsp;<b><ins>Mu</ins></b>ltiple<b><ins>x</ins></b>er</p>

<p align="center">A command center for every Claude Code session you run, across repos, worktrees and machines.</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/map-dark.png">
  <img src="docs/images/map.png" alt="The clamux map: machines, repos, worktrees and sessions with live status, linked issues and PRs, and dashed links between sessions and across machines">
</picture>

> [!NOTE]
> **clamux changes how you run Claude Code.** Normally each session lives in a terminal, in
> Claude Code's terminal UI. Sessions you start or resume from clamux run in the background
> instead (Claude Code's own `claude --bg`), with no terminal window: you follow them, message
> them and see what they ask in the dashboard. When one needs the terminal UI, to answer a
> permission prompt for example, **Show** opens it in a terminal, and Ctrl+Z leaves it running
> and closes the terminal again. **Close** stops it and keeps its conversation. Sessions you start
> yourself in a terminal are not changed, and the New session dialog turns background starts off.

> [!IMPORTANT]
> **Let background sessions work in the folder you give them.** By default, Claude Code makes a
> background session that edits files in a repo's checkout first move into a new worktree it
> creates for itself. clamux is built around you choosing which session works in which folder,
> and with that rule every background session would add a worktree of its own to the map. To turn
> it off, add this to `~/.claude/settings.json` (clamux never changes it for you):
>
> ```json
> "worktree": { "bgIsolation": "none" }
> ```
>
> The cost: background sessions then edit the folder they run in, as a session in a terminal does,
> so two sessions in the same folder can overwrite each other's changes. Give parallel work its
> own worktree (Start on an issue does that).

Sessions you run in your own terminals work exactly as before. clamux watches them along with
its own and shows:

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
  worktree + session for an issue. Each repo's list folds away and has quick filters
  (assignee, milestone, label); the issue count on a repo in the map jumps straight to that
  repo's list. Open PRs show where their branch is checked out, and a branch whose PR was merged
  (or closed) says so on the map.
- **Sessions**: full history grouped by folder (worktree + sub-folder), searchable, each with
  Resume. Never again "which folder did I start that session in?".
- **Session details**: Claude's own "while you were away" summary, the todo list, current
  tool, context size, cache countdown, peer name, Remote Control link, issue, connections,
  artifacts, and the recent conversation.
- **Chat**: **Message** opens a chat window on the session: its whole history, scrollable
  and paged back to the first prompt (your prompts, Claude's replies, tool runs folded into
  one line, files and plans it shared, messages from you and other sessions). What you type
  reaches the session as a clamux message, waking it if it is idle (needs the plugin). A
  message still in the queue can be cancelled, unsent text is kept per session, and the window
  says why a session is not listening and what fixes it. Claude Code treats a clamux message as
  a note, not as you typing, so in auto mode a session holds back on actions such as push until
  you confirm where you type: its terminal, or, for a session with Remote Control, its page on
  claude.ai (the chat links to it), which counts the same.
- **Artifacts**: files Claude sends you, documents and images it writes, pages it publishes on
  claude.ai and plans it proposes are collected per session, with thumbnails, a preview in the
  browser (images, Markdown, text), and **Open** with the default app on the machine the file
  is on. They also appear in the chat at the point where they were made.
- **Actions**: open a terminal in the session's folder, resume a session in the right folder,
  start a session (in a new worktree for an issue, or in an existing worktree on its branch, a
  new branch or another one; with the model and effort you pick, and Remote Control if you want
  it; named so other sessions can find it), open the folder, open in VS Code. Resume with… picks
  the same. For Remote Control on every session, turn on **Enable Remote Control for all
  sessions** in Claude Code's `/config`; a session already running turns it on with
  `/remote-control`. A branch checked out in another worktree is
  refused up front, with the reason.
- **Usage**: a pill in the top bar; it opens meters of your plan's 5-hour and weekly limits
  (with clamux's status line, see [Plan limits](#optional-plan-limits-5-hour-and-weekly)) and
  which sessions used the most over the last 5 hours and 7 days, ranked by what their tokens
  (subagents included) would cost at API list prices, so heavier models, output and cache writes
  weigh more. Each session's details show its share too. A guide to what to pause, not a bill.
- **Background sessions** (how clamux starts and resumes sessions unless you turn it off in the
  New session dialog): they run under Claude Code's background service (`claude --bg`), with no
  terminal window. **Show** opens one in a terminal (`claude attach`; Ctrl+Z leaves it running
  and closes the terminal), **Close** stops it (`claude stop`), keeping its conversation. A
  permission prompt, or a question before it starts (a new MCP server in the project), shows as
  needs you: Show it, answer, leave. Claude Code stops idle background sessions after about an
  hour; a message from clamux starts it again. A folder Claude Code has not been told to trust
  opens a terminal once, where Claude Code asks. Sessions you start yourself stay as they are.
- **Getting around**: issue badges open the issue on GitHub, Back (top bar, Alt+←) returns to
  where you were, repos, worktrees and sessions can be arranged by dragging their grip, and
  worktrees and sessions can be archived to declutter the map (each machine's Archived button
  shows them again; an archived worktree comes back while one of its sessions runs). A worktree
  that has been on the map stays there, with its earlier sessions, until you archive it.
- **Session-to-session messaging** (with the plugin): connect two sessions from the UI and
  they get introduced; sessions message each other with `clamux-msg send <handle> "…"`, across
  machines, and idle sessions wake up to read it.
- **Your font**: Settings → Font has the default, **Comic** (the bundled Comic Shanns Mono, for
  text and code) and **Custom**, any font installed on the computer you browse from.
- **Remote access**: the dashboard on your other computers through an encrypted tailcat tunnel,
  for the computers you add only ([below](#use-the-dashboard-from-another-computer-remote-access)).

<table>
  <tr>
    <td width="50%"><img src="docs/images/issues.png" alt="Issues view: one section per repo with quick filters for assignee, milestone and label, and the sessions working on each issue"></td>
    <td width="50%"><img src="docs/images/chat.png" alt="Chat window on a session: replies, folded tool runs, a message from another session, a shared chart"></td>
  </tr>
  <tr>
    <td>Issues per repo, with quick filters and who works on what</td>
    <td>Chat with a session, including what it shared</td>
  </tr>
</table>

<img src="docs/images/session.png" alt="Session details: current tool, plan progress, prompt cache, where it runs and how to resume it, artifacts with previews, linked issue">

<sub>The screenshots come from `clamux hub --demo`, which runs the UI on made-up machines, repos
and issues.</sub>

## Quick start (the PC that runs the command center)

Needs Node.js 22.6+, git, and ideally the GitHub CLI (`gh auth login`) for issues and PRs.

clamux is one file, the same for Windows, macOS and Linux: download `clamux.mjs` from the
[latest release](https://github.com/hhuang91/clamux/releases/latest) and run it.

```powershell
# Windows (PowerShell)
Invoke-WebRequest https://github.com/hhuang91/clamux/releases/latest/download/clamux.mjs -OutFile clamux.mjs
node clamux.mjs hub --open
```

```sh
# macOS / Linux
curl -fLO https://github.com/hhuang91/clamux/releases/latest/download/clamux.mjs
node clamux.mjs hub --open
```

Open http://127.0.0.1:7370. That's it: clamux reads Claude Code's local files, so every session
on this machine shows up, including ones you started before clamux.

Below, `clamux …` stands for `node clamux.mjs …`. To update, download the file again and restart
the hub.

**From source** instead: clone this repo, then `npm install`, `npm run build` and
`node dist/clamux.mjs hub --open` (or `npm start`). `npm link` there gives you a `clamux` command
everywhere.

### Optional: the Claude Code plugin

```powershell
clamux plugin install     # asks before changing anything
```

This adds a small plugin (user scope) whose hooks tell clamux *why* a session waits (the exact
permission it asks for), when turns end and when sessions exit cleanly, plus the mailbox and
`clamux-msg` for messaging. Without it clamux still works: live status comes from Claude Code's
own session registry and transcripts. In sessions that were already running, type
`/reload-plugins`. Remove it any time with `claude plugin disable clamux@clamux`.

After updating clamux, run `clamux plugin install` again (on each machine) to update the plugin,
then `/reload-plugins` in running sessions. The session details show when a session still runs
an older plugin.

### Optional: plan limits (5-hour and weekly)

Claude Code tells a status line command how much of your plan's 5-hour and weekly limits you
have used (claude.ai Pro, Max and Ultra plans, from a session's first reply on). clamux comes
with such a command: its agent writes it to `~/.clamux/statusline.mjs` each time it starts
(so start clamux once after installing or updating it). To use it, add a
`statusLine` entry to Claude Code's user settings, `~/.claude/settings.json`, on each machine (next to
whatever is already in that file). clamux never changes your Claude Code settings itself.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.clamux/statusline.mjs"
  }
}
```

New sessions use it. The usage pill in the top bar then shows how much of the 5-hour limit is
used and opens meters for both limits with their reset times, and Claude Code's status line
shows the model, how full the context is and both limits (yellow from 75%, red from 90%).
`~` works on Windows too; write any other path with forward slashes (Git Bash drops
backslashes). If you moved clamux's folder with `CLAMUX_HOME`, point at the `statusline.mjs` there.

Already have a status line? Keep it, and have it pass its input on to clamux's script with
`--quiet`, which saves the limits and prints nothing. In a bash status line script, for example:

```bash
input=$(cat)
printf '%s' "$input" | node ~/.clamux/statusline.mjs --quiet
# ... then your own output, from "$input"
```

`clamux doctor` shows whether it is set up. To stop, remove the `statusLine` entry.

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

### Optional: open their sessions on this PC (ssh)

**Show** opens a background session in a terminal on the machine it runs on, so for a session on
another machine the terminal appears over there. To get it on the hub PC instead, let clamux open
it over ssh: it runs `ssh -t <target> claude attach <id>` in a terminal here, and Ctrl+Z leaves
the session running and closes the connection. clamux never sees a password or key: it runs your
own `ssh`, with your keys and `~/.ssh/config`.

1. **An ssh server on the other machine.** Debian / Ubuntu: `sudo apt install openssh-server`.
   macOS: System Settings → General → Sharing → Remote Login. Windows: Settings → System →
   Optional features → OpenSSH Server, then `Start-Service sshd` in an admin PowerShell.
2. **Key login from the hub PC**, so no password prompt gets in the way. Once, on the hub PC:
   `ssh-keygen -t ed25519` (Enter for the defaults; no need for an administrator shell). Then
   copy the public key to the other machine (you type its password one last time; the very first
   connection also asks whether to trust that machine's key: answer yes):

   - **To macOS / Linux**, from a Windows hub PC (from macOS / Linux, `ssh-copy-id you@other-machine`):

     ```powershell
     type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh you@other-machine "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
     ```

   - **To Windows**: its ssh server runs commands in `cmd.exe`, and for an account in the
     Administrators group it reads keys only from `C:\ProgramData\ssh\administrators_authorized_keys`,
     which nobody but Administrators and SYSTEM may access (`ssh you@other-machine net localgroup
     administrators` lists the administrators). For an administrator account:

     ```powershell
     scp $env:USERPROFILE\.ssh\id_ed25519.pub you@other-machine:hub.pub
     ssh you@other-machine "type hub.pub >> C:\ProgramData\ssh\administrators_authorized_keys && icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F && del hub.pub"
     ```

     For any other account, the second line is
     `ssh you@other-machine "mkdir .ssh 2>nul & type hub.pub >> .ssh\authorized_keys && del hub.pub"`.
3. **Check it:** `ssh you@other-machine claude --version` prints a version without asking for a
   password. (If it says `claude` is not found, the next step still works: clamux runs claude
   where that machine's clamux found it.)
4. **Tell clamux:** Settings → Machines, the ssh field next to that machine. Enter
   `you@other-machine`, `you@other-machine:2222`, or a `Host` alias from `~/.ssh/config`, the
   easiest place for a port, user or key file. Leave it empty to go back to opening there.

From then on, Show opens that machine's background sessions in a terminal on the hub PC, and
Terminal here and a worktree's terminal button open a terminal here too, logged in to that
machine in that folder (on Windows, PowerShell 7 if it is installed there). The hub PC needs an
ssh client: built into Windows 10 and 11 (Settings → Optional features → OpenSSH
Client if it is missing), macOS and Linux. Close, messages and everything else keep going through
the clamux helper on that machine and need no ssh.

**Git on a Windows machine, over ssh.** In these terminals git (and lazygit) may fail with
`Unable to persist credentials with the 'wincredman' credential store`. That is Windows, not
clamux: git's https logins are kept in Windows Credential Manager, which
[is not available in ssh logins](https://github.com/git-ecosystem/git-credential-manager/blob/main/docs/credstores.md).
Ssh keys still work, so let git reach GitHub over ssh. On that machine:

1. If `ssh -T git@github.com` does not greet you by name: `ssh-keygen -t ed25519`, add
   `.ssh\id_ed25519.pub` to your GitHub account (Settings → SSH and GPG keys; authorize it for
   organizations with single sign-on), and try again. On an account other people use too, give the
   key a passphrase: it signs in as you.
2. Use ssh for every GitHub repo there, whatever its remote says:

   ```
   git config --global "url.git@github.com:.insteadOf" "https://github.com/"
   ```

   Undo it with `git config --global --unset "url.git@github.com:.insteadOf"`.

`gh` keeps its login in the same place, so it may say it is not logged in over ssh.

## Use the dashboard from another computer (remote access)

**Remote access**, in the left panel under Add another machine, opens this dashboard on your other
computers: no `--lan`, port forwarding or VPN. It uses [tailcat](https://github.com/tailscale/tailcat)
(WireGuard tunnels over Tailscale's relays, no Tailscale account). Install tailcat on the hub PC
and on each computer you want to use (Scoop on Windows, Homebrew on macOS: tailcat's INSTALL.md).

1. **Turn it on.** The hub runs `tailcat serve` itself, with a key kept in `~/.clamux/tailcat/`,
   so the address stays the same when the hub restarts.
2. **Add each computer, once.** On it, run `tailcat genkey --client --key=client-default`; it
   prints that computer's key (`nodekey:…`). Add it in the dialog. tailcat refuses every computer
   that is not on the list, so the command alone, should it get around, opens nothing.
3. **Open the dashboard there** with the command the dialog shows:

   ```
   tailcat forward --open-browser <address> 7372
   ```

   It opens `http://localhost:7372` and keeps the tunnel open until Ctrl+C. Save it on that
   computer. Removing the computer, or **New address**, ends it at once.

The dashboard there can do everything it does on the hub PC, but windows and terminals still open
on the PCs (the hub PC, or the machine a session runs on), not on the computer you browse from.
Don't point a tunnel at the hub's own port instead (`tailcat serve 7370` with
`tailcat forward … 7370`): the hub cannot tell that from a browser on the hub PC, so it would let
anyone with the address in without the token.

## Commands

| | |
| --- | --- |
| `clamux hub [--port 7370] [--lan] [--open] [--label name]` | command center + this machine's agent |
| `clamux hub --demo [--port 7390] [--open]` | try the UI with made-up data; reads nothing of yours |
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
| artifacts: files sent to you, documents written, claude.ai pages, plans | the same transcripts (`SendUserFile`, `Write`, `ExitPlanMode`, links in replies) |
| permission prompts, turn ends, clean exits | plugin hooks → `127.0.0.1:7371` |
| repos, worktrees, branches, dirty / ahead / behind | `git` |
| issues, PRs | GitHub's GraphQL API, signed in with your `gh` login (gh only hands over the token) |
| plan limits (5-hour, weekly) | what Claude Code passes to clamux's status line, if you add it (`~/.clamux/statusline.mjs` → `~/.clamux/plan-limits.json`) |
| your labels, issue links, "seen", links between sessions, settings | `~/.clamux/hub.json` |

Everything is read-only towards Claude Code. Transcript and registry formats are internal to
Claude Code and can change between versions; clamux parses them defensively and ignores what it
does not know.

## Security

- The hub listens on `127.0.0.1` unless you pass `--lan`. Only a request that is literally
  local (loopback address *and* `Host: localhost/127.0.0.1:<port>`) skips the token; everything
  else (other machines, other browsers, traffic through a local tunnel or proxy) needs the token
  from `~/.clamux/config.json`. A browser that opens `/?token=…` once keeps an HttpOnly cookie.
- Remote access arrives on a port of its own (`127.0.0.1:7372`, open only while it is on).
  tailcat lets only the computers you added through (`--allow`, by their keys), so those browsers
  need no token, but they never count as this PC: they don't get the token, `Host` must be a
  loopback name and `Origin` the same origin. A hub that died with tailcat still running stops it
  on its next start (it would still let in computers removed since).
- `Host` and `Origin` must match an allowed `host:port` exactly, so other web pages cannot drive
  clamux (cross-site WebSocket, DNS rebinding). The hook endpoint (`127.0.0.1:7371`) refuses
  requests with an `Origin` or a foreign `Host`.
- A remote agent cannot take the hub's machine id or a connected one, and can only report its own
  sessions. Malformed requests and frames are answered or dropped, never fatal.
- Agents only open terminals in folders they know (worktrees, repo checkouts, session folders)
  and never run commands the hub sends; actions are a fixed list with validated arguments.
- Artifact previews and **Open** only work on files that the session's own transcript says it
  shared or wrote; any other path is refused.
- Messages between sessions arrive in Claude as "[clamux] Message from …" reminders; the plugin's
  skill tells Claude to treat them like requests from a colleague, not from you.

## Development

```powershell
npm run dev          # hub (tsx watch) + Vite on http://localhost:5173
npm run check        # typecheck + tests
npm run build        # dist/web + dist/clamux.mjs (everything in one file, the UI too)
```

See `docs/architecture.md` for how the pieces fit together and `CLAUDE.md` for conventions.
To refresh the screenshots, run the demo and capture it with headless Edge or Chrome:

```powershell
node dist/clamux.mjs hub --demo
node scripts/screenshot.mjs --url "http://127.0.0.1:7390/#map" --out docs/images/map.png --width 1600 --height 1000 --light
```

## License

Apache License 2.0. See [LICENSE](LICENSE).
