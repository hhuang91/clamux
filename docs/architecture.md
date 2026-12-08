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
| `transcripts.ts` | indexes `~/.claude/projects/*/*.jsonl`: head + tail scan with a size/mtime cache (`~/.clamux/transcript-cache.json`), then incremental tailing by byte offset; counts active subagents; serves conversation previews. |
| `transcriptParse.ts` | pure reducer from transcript lines to `TranscriptMeta` (titles, prompts, tools, todos, usage → context size and cache TTL, SendMessage, away summaries). |
| `git.ts` | dir → repo / worktree (`rev-parse`, `worktree list --porcelain`), remotes → a repo id shared across machines (`github.com/owner/name`), status polling (hot worktrees every 20 s). Remembers removed worktrees and Claude's own `.claude/worktrees/*`. |
| `hooks.ts` | folds plugin hook events into per-session state (pending permission / question, turn end, clean exit); replays events spooled while the agent was down. |
| `mailbox.ts` | long-poll endpoint the plugin's mailbox hook waits on; delivering a message = answering the poll. |
| `agent.ts` | merges the sources into `SessionInfo` (presence, activity, cwd, repo / worktree / sub-folder, timings…), diffs and emits deltas, persists `~/.clamux/agent-memory.json` (sessions seen live, clean exits) to detect crashes across restarts, and executes RPCs. |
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
- `github.ts`: `gh issue list` / `gh pr list` per repo, refreshed every 3 min, single lookups
  for referenced closed issues.
- `store.ts`: `~/.clamux/hub.json` + per-machine caches so offline machines still show.
- `server.ts`: static UI, `/clamux.mjs` (the helper for other machines), WS `/ws` (UI) and WS
  `/agent` (token).

Wire protocol: `src/shared/protocol.ts`. Data model: `src/shared/types.ts`.

## UI (`web/`)

React + zustand, no component library. `lib/model.ts` derives everything (attention, titles,
statuses, the lane / repo / worktree tree, conflicts); `components/map/connectors.tsx` draws
the SVG edges from registered DOM nodes. Views: Map, Issues, Sessions; plus drawer, palette,
dialogs. Deep links: `#map`, `#issues`, `#sessions`, `&s=<session key>`.

## Plugin (`plugin/`)

A local marketplace (`plugin/.claude-plugin/marketplace.json`) with one plugin:

- async hooks (SessionStart, UserPromptSubmit, Notification, PermissionRequest, Stop,
  StopFailure, CwdChanged; SessionEnd synchronous, 3 s) → `scripts/clamux-hook.mjs` → agent.
- `async` + `asyncRewake` mailbox hook on SessionStart and Stop → `scripts/clamux-mailbox.mjs`.
  Exit code 2 wakes Claude with the message. One small node process waits per session.
- `bin/clamux-msg` (+ `.cmd`) on the Bash PATH; identifies its session through
  `CLAUDE_CODE_MESSAGING_SOCKET`.
- `skills/clamux-messaging`: tells Claude how and when to use it.

The hub bundles these files (`__CLAMUX_PLUGIN_FILES__`); `clamux plugin install` writes them to
`~/.clamux/claude-plugin` and registers that folder as a marketplace.
