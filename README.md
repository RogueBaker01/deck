# /deck — Native TUI Multiplexer for AI CLI Agents

A native terminal multiplexer for **Linux (kitty)** inspired by **cmux** and **wmux**, built with `node-pty` and `@xterm/headless` (TrueColor, no browser) to orchestrate multiple **AI agent CLI** sessions — **Devin (`devin`)**, **Claude Code (`claude`)**, **Google Antigravity (`agy`)**, **OpenCode (`opencode`)** — plus plain POSIX terminals (`$SHELL`).

## Features

- **Native TUI in your terminal**: Opens directly in a kitty tab (`kitten @ launch --type=tab`, via remote control) when running `deck open` or `/deck` inside an agent. Falls back to a new window of your `$TERMINAL`.
- **Five agent modes** (spawn flags / prefix keys):
  | Agent | CLI | Key | Spawn flag | Resume |
  |---|---|---|---|---|
  | Devin CLI (default) | `devin` | `d` | `--devin` | `devin --resume <id>` / `--continue` |
  | Devin Cloud | `devin --cloud` | `v` | `--cloud` | `devin --cloud -r <id>` (id parsed from the `app.devin.ai/sessions/` URL) |
  | Antigravity | `agy` | `a` | `--agy` | `agy --conversation <id>` / `--continue` |
  | Antigravity RC | `agy --remote-control` | `r` | `--remote-control` | same as `agy` |
  | Claude Code | `claude` | `c` | `--claude` | `claude --resume <id>` / `--continue` |
  | OpenCode | `opencode` | `o` | `--opencode` | `opencode --session <id>` / `--continue` |

  `devin --cloud` sessions run on a cloud VM and appear in the Devin web/mobile app — steer them from your phone with the same account; closing the terminal does not stop them. Inside a local devin pane, `/handoff` moves the session to the cloud and `/pickup` brings a cloud session's PR branch back local.
- **Sidebar + Split Grid (up to 4 visible panes)**:
  - Cards with pane number, editable role, color group, status (`Running` / `Waiting` / `Done`), last line, agent badge and Git branch.
  - **Visual & sound indicators**: pulsing **green** border on turn end (`Done`) with a desktop notification via `ai-notify`/`notify-send` and bell (`\x07`); **blue** border while awaiting confirmation (`Waiting`).
  - **Per-pane scrollback**: mouse wheel to review history (`[HISTORY]`); typing snaps back to the bottom.
- **Isolation by default + color Groups**:
  - `Isolated` (Gray) — **default mode**, no cross-communication.
  - `Group A` (Emerald), `Group B` (Amber), `Group C` (Violet), `Group D` (Rose).
- **Autonomous peer messaging within the same group**:
  - `deck send <role> "<message>"` injects the message straight into the target PTY (or queues it while `Running`) and instructs the target agent to confirm/reply when done via `--reply` (avoiding infinite reply loops).
  - Agent type is auto-detected from PTY output (OSC titles, banners) so any pane running an agent gets the prompt-style message format.
- **Session restore**:
  - Saves state to `.deck-state.json` (roles, groups, cwd, agent type and per-agent `sessionId`, detected by scanning each agent's session store) and on reopen asks `[S]` to restore or `[N]` to start fresh.
  - Claude sessions are matched via `~/.claude/projects/<cwd-slug>/*.jsonl`, Devin via `~/.local/share/devin/cli/transcripts/*.json`, OpenCode via `~/.local/share/opencode/opencode.db` (sqlite, needs `sqlite3`), Antigravity via `~/.gemini/*/brain/`.

## Requirements & Installation

- **Node.js** (v18+ recommended)
- **kitty** with `allow_remote_control yes` and `listen_on unix:/tmp/kitty-rc` for native tab opening with `--tab` (or any supported `$TERMINAL` as fallback: wezterm, alacritty, foot, ghostty, gnome-terminal, konsole, xterm)
- **Agent CLIs** in `PATH`: `devin`, `agy`, `claude`, `opencode` (install the ones you use)
- **`ai-notify`** in `PATH` (dotfiles notification helper; optional — set `DECK_NO_NOTIFY=1` to disable)
- **`sqlite3`** (optional, only for OpenCode session-id detection)
- **Build tools** (`base-devel`: python3, make, g++) only if `node-pty` needs to compile the native module

```bash
git clone <repo-url> ~/Personal/deck
cd ~/Personal/deck
npm install

# Expose the `deck` command globally (no sudo):
ln -sf ~/Personal/deck/bin/deck.js ~/.local/bin/deck
# or with npm: npm link (needs write access to the global prefix)
```

## Quick Start

```bash
# Open in the current terminal
npm start
# or with the global CLI:
deck open

# Open in a new kitty tab
deck open --tab
```

By default `/deck` boots with a `devin` pane (`Main Agent`). Spawn other agents with `Ctrl+B` + key or `deck spawn`.

## Shortcuts & Mouse in the TUI

Commands use a **tmux-style prefix**: press `Ctrl+B`, release, then the command key. While armed, the bottom bar shows the available keys.

| Prefix + | Function |
|---|---|
| `t` | New POSIX terminal (`$SHELL`, isolated) |
| `d` | New `devin` session (Isolated) |
| `v` | New `devin --cloud` session (Isolated) — visible/steerable from the Devin app |
| `a` | New `agy` session (Isolated) |
| `r` | New `agy --remote-control` session (Isolated) |
| `c` | New `claude` session (Isolated) |
| `o` | New `opencode` session (Isolated) |
| `g` or click group pill | Switch group (`Isolated` → `A` → `B` → `C` → `D`) |
| `n` | Rename focused pane's role |
| `x` | Close focused pane |
| `1-9` | Jump to pane number N |
| `q` | Save session and quit |
| `?` / `h` | Help overlay with all keys |
| `Ctrl+B` (again) | Send a literal `^B` byte to the focused pane |

| Direct key / action | Function |
|---|---|
| `Ctrl+1-9` | Jump straight to pane N (kitty keyboard protocol) |
| `Tab` / `Alt+Tab` | Next terminal |
| `Shift+Tab` | Previous terminal |
| `Ctrl+Q` | Save session and quit |
| Click card or pane | Focus pane |
| Mouse wheel | Scroll pane history |

## CLI Reference

> Note: Inside each pane, `/deck` injects `DECK_PORT`, `DECK_PANE_ID`, `DECK_ROLE` and `DECK_GROUP` automatically so `peers`, `role`, `group` and `send` identify the sender.

| Command | Description |
|---|---|
| `deck open [--tab]` | Open the TUI (aliases: `tui`, `ui`). `--tab` forces a new kitty tab. |
| `deck list` | List all active panes with agent, group, status and directory. |
| `deck peers` | List only the peers in the current pane's group. |
| `deck spawn [role] [options]` | Create a new pane (alias: `split`). Options: `--role <role>`, `--group <A..D>`, `--cwd <path>`, `--devin`, `--cloud`, `--agy`, `--claude`, `--opencode`, `--remote-control`, `--prompt "<text>"`. |
| `deck role [pane] <new-role>` | Change a pane's role/label (defaults to current pane). |
| `deck link <role1> <role2> [A\|B\|C\|D]` | Link two panes into the same color group (default `A`). |
| `deck group [pane] <A\|B\|C\|D\|isolated>` | Assign a pane to a group or move it back to `isolated`. |
| `deck isolate [pane]` | Set a pane to `Isolated` mode. |
| `deck send <role> "<message>" [--reply] [--force]` | Send a message to a same-group peer (`--reply` marks it as a response and skips confirmation request; `--force` sends outside PTY context). |

### Examples

```bash
# Create panes in Group A with different agents
deck spawn --role "api" --group A --devin
deck spawn --role "ui" --group A --claude
deck spawn --role "reviewer" --group A --opencode

# Cloud Devin (steerable from the Devin mobile/web app)
deck spawn --role "cloud-runner" --cloud

# Rename and link existing panes
deck role "api" "backend"
deck link "backend" "ui" A

# Send a message to a same-group peer
deck send "ui" "Endpoint /users is ready"

# Move a pane back to isolated
deck isolate "backend"
```

## Environment Variables

| Variable | Default | Use |
|---|---|---|
| `DECK_PORT` | `4777` | HTTP/WebSocket port of the local `/deck` server. |
| `DECK_NO_NOTIFY` | `0` | Set to `1` to disable desktop notifications (`ai-notify`) and sound alerts. |
| `DECK_NOTIFY_BIN` | `ai-notify` | Alternative notification binary (receives `deck notification` + JSON on stdin). |
| `DECK_SHELL` | `$SHELL` | Shell to use inside panes (defaults to your login shell, `bash` if unset). |
| `DECK_NO_STATE` | `0` | Set to `1` to skip reading/writing `.deck-state.json`. |
| `DECK_NO_DEFAULT_PANE` | `0` | Set to `1` to start the server without the initial `devin` pane. |

## Project Structure

- `bin/deck.js` — CLI (`open`, `list`, `peers`, `spawn`, `role`, `link`, `group`, `isolate`, `send`).
- `bin/deck` — POSIX (`sh`) wrapper to invoke the CLI from panes/PATH; `bin/deck.cmd` is the Windows equivalent.
- `tui.js` — Native TUI (ANSI TrueColor rendering, SGR mouse, `@xterm/headless`, shortcuts).
- `server.js` — HTTP/WebSocket daemon, PTY management (`node-pty`), `AGENTS` registry (detect/start/resume per agent), groups, message queue, notifications and `.deck-state.json`.
- `notify.ps1` — Native toast notification (Windows only; Linux uses `ai-notify`).
- `public/index.html` — Auxiliary web view served at `http://127.0.0.1:4777`.
- `test.js` — Unit tests for isolation, groups, messaging and session restore.

## Adding a new agent

`server.js` keeps an `AGENTS` registry. Each entry defines:

```js
myagent: {
  label: 'myagent',
  detect: (raw, clean) => /signature/i.test(raw),       // PTY output signature
  sessionId: (pane) => /* find newest session id */ ,   // optional, for resume
  startCmd: (pane, opts) => `myagent${opts.sessionId ? ` --resume ${opts.sessionId}` : (opts.continueSession ? ' --continue' : '')}`
}
```

Then wire a spawn flag in `bin/deck.js` and a prefix key in `tui.js`.

## Tests

```bash
npm test
# or directly:
node test.js
```
