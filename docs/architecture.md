# clamux architecture

```
 PC 1 (command center)                                   PC 2 … PC n
┌───────────────────────────────────────────┐          ┌──────────────────────────────┐
│ clamux hub                                │          │ clamux agent                 │
│  ┌─────────────┐   in-process   ┌───────┐ │  WS /agent│  watches ~/.claude, git     │
│  │ Agent (PC 1)│ ─────────────▶ │  Hub  │◀├──────────┤  runs terminals / resume     │
│  └─────────────┘                │       │ │  token   │  127.0.0.1:7371 for hooks    │
│        ▲ 127.0.0.1:7371         │       │ │          └──────────────────────────────┘
│        │ hooks / mailbox        │       │ │
│  claude sessions (+ plugin)     │       │─┼── gh (issues, PRs)
│                                 └───┬───┘ │
│                         WS /ws + HTTP│     │
│                              ┌──────▼───┐ │
│                              │  web UI  │ │
│                              └──────────┘ │
└───────────────────────────────────────────┘
```

## Agent (`src/agent/`) — one per machine

| file | role |
| --- | --- |
| `registry.ts` | `~/.claude/sessions/<pid>.json`: which sessions run, busy / idle / waiting, peer name, messaging socket. Checks pids (and the process image, against pid reuse). A file whose process is gone = interrupted session. |
| `transcripts.ts` | indexes `~/.claude/projects/*/*.jsonl`: head + tail scan with a size/mtime cache (`~/.clamux/transcript-cache.json`), then incremental tailing by byte offset; counts active subagents; serves the conversation in pages, reading backwards in 2 MB chunks (items carry the byte offset of their line, so the UI asks for `before: <offset>` and merges a re-read tail with what it has). |
| `transcriptParse.ts` | pure reducer from transcript lines to `TranscriptMeta` (titles, prompts, tools, todos, usage → context size and cache TTL, SendMessage, away summaries, artifacts: `SendUserFile` files with their caption, documents and images written with `Write`, `ExitPlanMode` plans, claude.ai artifact links), plus the conversation view (clamux messages delivered by the plugin come back out of the `task-notification` entries they are recorded as). |
| `pluginState.ts` | reads (never writes) Claude Code's `plugins/installed_plugins.json` and `settings.json`: is the clamux plugin installed, enabled, which version, since when. With the plugin versions that hooks report, this gives each live session a `plugin` state: listening, waiting (armed again when a turn ends), reload (installed after the session started), disabled, missing. |
| `planLimits.ts`, `statusline.mjs` | plan limits (5-hour and weekly). The agent installs `statusline.mjs` (bundled, plain JS) as `~/.clamux/statusline.mjs`; once the user adds it to Claude Code's settings as the status line (README), Claude Code runs it after each reply with the session state on stdin, and it saves `rate_limits` to `~/.clamux/plan-limits.json` (when they change, else once a minute) and prints a short status line. The agent checks that file and whether `settings.json` runs the script (read only) every 10 s, and sends changes to the hub as a `machine` event (`limits`, `statusLine`, `statusLineScript` on `MachineInfo`); both sides check readings with `shared/planLimits.ts`. |
| `usage.ts` | token use per session (its subagents included) over 7 days in 10-minute buckets, weighted by API list price (`shared/pricing.ts`): each response counted once (its content blocks are separate transcript lines with the same usage), files read from a byte offset and cached in `~/.clamux/usage-cache.json`. |
| `artifacts.ts` | previews for the UI: images (up to 8 MB) as base64, text files up to 512 KB or just their head for thumbnails. The agent only serves paths found among the session's own transcript artifacts. |
| `git.ts` | dir → repo / worktree (`rev-parse`, `worktree list --porcelain`), remotes → a repo id shared across machines (`github.com/owner/name`), status polling (hot worktrees every 20 s). Remembers removed worktrees and Claude's own `.claude/worktrees/*`. |
| `hooks.ts` | folds plugin hook events into per-session state (pending permission / question, turn end, clean exit); replays events spooled while the agent was down. |
| `mailbox.ts` | long-poll endpoint the plugin's mailbox hook waits on; delivering a message = answering the poll. |
| `agent.ts` | merges the sources into `SessionInfo` (presence, activity, cwd, repo / worktree / sub-folder, timings…), diffs and emits deltas, persists `~/.clamux/agent-memory.json` (sessions seen live, clean exits, sessions the plugin was heard from) to detect crashes across restarts, and executes RPCs, including switching an existing worktree to another or a new branch (`git switch`; a branch checked out in another worktree is refused with the reason). |
| `background.ts` | Claude Code background sessions (`claude --bg`), which clamux starts and resumes by default: reads the CLI's output (the short id it prints, "Workspace not trusted", and from `claude logs` the question a session that has not started yet waits on, such as a new MCP server). The agent runs `claude --bg` / `stop` / `respawn` / `logs` / `agents --json` without a terminal (`Launcher.runClaude`, through PowerShell on Windows), learns the new session's id from `claude agents --json`, shows such a session as waiting until Claude Code registers it, opens `claude attach <id>` in a terminal that closes on detach (Show), and restarts a stopped one when a message is queued for it (Claude Code stops idle background sessions after about an hour). A folder Claude Code has not been told to trust gets the same command in a terminal, where Claude Code asks once. The registry's `kind: "bg"` / `jobId` mark them; `agent-memory.json` keeps their ids after they stop. Show for a session on another machine that has an ssh target (Settings → Machines, kept in the hub's machine record) goes to the hub PC's own agent instead (`ssh.attach`), which opens `ssh -t <target> <claude> attach <id>` in a terminal there, with the claude path that machine's agent reported; targets are checked in `shared/ssh.ts`. |
| `launcher.ts` | terminals: Windows Terminal (`wt -w 0 nt -d …`) or `cmd start`, PowerShell `-EncodedCommand`; Terminal.app / iTerm / Ghostty; common Linux terminals; custom argv template. Strips `CLAUDE*` env vars so a hub started inside Claude Code does not leak them. |
| `localServer.ts` | `127.0.0.1:7371`: `/hook`, `/mailbox/wait`, `/send`, `/peers`, `/whoami`. Refuses requests with an `Origin`. |
| `remote.ts` | outbound WebSocket to the hub with reconnect; RPC both ways. |

Session presence: **live** (registry entry with a live process) · **interrupted** (registry file
left behind by a dead process, or seen live before and gone without a clean exit) · **ended**.
Activity (live only): **working** / **waiting** (registry `waiting`, or a fresh permission /
question hook) / **idle**.

## Hub (`src/hub/`)

- `hub.ts`: merges agents' entities (`RepoInfo` per clone → `Repo` across machines), adds the
  user's `SessionMeta` (label, issue, ack, pin, hide), computes issue suggestions (PR closing
  refs, branch names, worktree folder names, prompt mentions; numbers with 6+ digits are dates),
  routes messages (`resolveTarget`: handle, key, session id, peer name), batches UI patches
  (60 ms), raises transition events (needs-you / done / interrupted).
- `github.ts`: open issues (labels, assignees, milestone), open PRs and the 40 most recently
  merged or closed ones (so a branch can show it was merged) per repo from GitHub's GraphQL
  API, one request per repo every 3 min, plus single lookups for referenced closed issues. The
  token comes from `gh auth token` (asked again when GitHub rejects it): running `gh` for every
  refresh made Windows flash a terminal window now and then, even with the process hidden.
- `store.ts`: `~/.clamux/hub.json` + per-machine caches so offline machines still show.
- `server.ts`: static UI, `/clamux.mjs` (the helper for other machines), WS `/ws` (UI) and WS
  `/agent` (token). The same handlers serve two doors: the hub port (token unless literally local)
  and, while remote access is on, the tunnel port (hub port + 2, loopback only): no token, never
  "this PC", `Host` a loopback name with any port and `Origin` the same origin. Each UI client is
  told where it is (`HubInfo.client`: local / remote / tunnel), so the UI never says a terminal
  opened "here" for a browser on another computer.
- `remote.ts`: remote access. Runs `tailcat serve --json --key=<~/.clamux/tailcat/hub.private.json>
  --allow=<paired device keys, or none> <tunnel port>`; the key is made once with
  `--fixed-region` so the address never changes. Device changes restart tailcat (a removed device
  is cut off at once); it restarts with backoff when it exits; its pid file lets the next hub stop
  a tailcat a crashed hub left running. State in `~/.clamux/remote.json`.
- `demo.ts`: `clamux hub --demo`. A made-up world (three machines, two repos, sessions in every
  state, issues, PRs, conversations, artifact previews) fed through in-process fake agent
  connections; GitHub is switched to fixed data and never calls `gh`, and the hub keeps its
  state in a temp folder. Used for trying the UI and for the README screenshots.

Wire protocol: `src/shared/protocol.ts`. Data model: `src/shared/types.ts`.

## UI (`web/`)

React + zustand, no component library. `lib/model.ts` derives everything (attention, titles,
statuses, the lane / repo / worktree tree, conflicts); `components/map/connectors.tsx` draws
the SVG edges from registered DOM nodes. Views: Map, Issues, Sessions; plus drawer, chat window
(`components/Chat.tsx`: the session's conversation with tool runs grouped, your queued
messages, artifacts and plans), palette, dialogs. Deep links: `#map`, `#issues`, `#sessions`,
`&s=<session key>`, `&repo=<repo id>` (Issues scrolled to one repo), `&chat=<session key>`.
Each view, the drawer, dialogs and the chat sit in their own error boundary, so a rendering bug
shows a "Try again" card instead of a blank page.

## Plugin (`plugin/`)

A local marketplace (`plugin/.claude-plugin/marketplace.json`) with one plugin:

- async hooks (SessionStart, UserPromptSubmit, Notification, PermissionRequest, Stop,
  StopFailure, CwdChanged; SessionEnd synchronous, 3 s) → `scripts/clamux-hook.mjs` → agent.
- `async` + `asyncRewake` mailbox hook on SessionStart, UserPromptSubmit and Stop →
  `scripts/clamux-mailbox.mjs`. Exit code 2 wakes Claude with the message. One small node process
  waits per session; a newer one supersedes it (410). Claude Code enforces `timeout` on
  asyncRewake hooks (default 10 minutes), so the hook sets 7 days (604800 s; more than about 24.8
  days would overflow the JS timer). The script retries for as long as its session runs (backoff
  up to a minute, checking Claude Code's registry), so restarting the hub does not cut sessions
  off. Hooks and polls report the plugin version; the agent tells sessions that need
  /reload-plugins.
- Messages wait in the hub until delivered; a queued one can be cancelled (`message.cancel` →
  agent `mailbox.cancel`; an agent that is away is told when it reconnects).
- `bin/clamux-msg` (+ `.cmd`) on the Bash PATH; identifies its session through
  `CLAUDE_CODE_MESSAGING_SOCKET`.
- `skills/clamux-messaging`: tells Claude how and when to use it.

The hub bundles these files (`__CLAMUX_PLUGIN_FILES__`); `clamux plugin install` writes them to
`~/.clamux/claude-plugin` and registers that folder as a marketplace.

## One file (`scripts/build-server.mjs`)

`dist/clamux.mjs` holds everything: server, plugin files, status line script, the built UI
(`__CLAMUX_WEB_FILES__`; its fonts as base64) and the licenses of what is bundled (a comment at
its end). In clamux's own
checkout the hub serves `dist/web` from disk instead, so a rebuilt page needs no hub restart; a
lone file never looks for a UI next to it.
