# clamux

Command center for Claude Code sessions across repos, worktrees and machines. Read
`readme.md` for what it does and `docs/architecture.md` for how.

## Layout

- `src/shared/` types, wire protocol, path + issue heuristics (used by server and UI; no Node APIs)
- `src/agent/` per-machine agent (registry, transcripts, git, hooks, mailbox, launcher)
- `src/hub/` aggregation, GitHub, persistence, HTTP/WS server
- `src/cli.ts` entry (`hub`, `agent`, `token`, `status`, `doctor`, `plugin`, `msg`)
- `web/` React UI (Vite); imports shared code as `@shared/*`
- `plugin/` Claude Code plugin + local marketplace (hooks, mailbox, `clamux-msg`, skill)
- `test/` vitest; `scripts/` build + screenshot helpers

## Commands

```
npm run check       # tsc (server + web) and vitest — run before calling anything done
npm run build       # dist/web + dist/clamux.mjs (everything in one file, the UI too; releases carry it)
npm run dev         # hub with tsx watch + Vite dev server on :5173
```

## Conventions

- Server code is ESM with explicit `.js` import suffixes (TypeScript `nodenext`). The UI uses
  bundler resolution and `@shared/*`.
- Runtime dependency budget: `ws` only. The plugin scripts must stay dependency-free and start
  fast (they run on every hook).
- Changing anything under `plugin/`: bump the version in `plugin/clamux/.claude-plugin/plugin.json`
  (`claude plugin update` only installs a new version). The mailbox hook is asyncRewake, so Claude
  Code enforces its `timeout`: keep it explicit and long, and below 2147483 s (JS timer overflow).
- Claude Code's transcript and registry formats are internal and change between versions:
  parse defensively, treat every field as optional, ignore unknown line types. Keep that
  parsing in `transcriptParse.ts` / `registry.ts` and cover it with tests.
- `src/agent/statusline.mjs` is bundled, written to `~/.clamux/statusline.mjs` by the agent and run
  by Claude Code after every reply (once the user adds it as their status line): plain JS, node
  built-ins only, fast, every input field optional.
- Never write to `~/.claude`. Changing the user's Claude Code config (plugin install) must ask
  first.
- Spawn with argument arrays and `windowsHide: true`; never interpolate untrusted text into a
  shell string. Terminal commands for Claude go through PowerShell `-EncodedCommand` (Windows) or
  single-quote escaping (POSIX).
- Agents only act on folders they know (`Agent.knownDir`).

## Trying changes against real data without touching the real state

```
CLAMUX_HOME=<scratch dir> node dist/clamux.mjs hub
```

reads `~/.claude` (read-only) but keeps clamux's own state in the scratch dir.
`node scripts/screenshot.mjs --url "http://127.0.0.1:7370/#sessions" --out shot.png` captures
the UI with headless Edge / Chrome (`--js` runs a snippet first, `--dark` / `--light` force a
color scheme; page errors are printed).

`node dist/clamux.mjs hub --demo` (port 7390) serves made-up machines, repos, issues and
conversations (`src/hub/demo.ts`) and reads nothing of the user's. Use it for anything that
leaves the machine (README images in `docs/images/`, issues, PRs): never publish screenshots of
real sessions, repos or issues.
