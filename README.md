<p align="center">
  <img src="assets/deck.png" width="160" alt="AI agents">
</p>

<h1 align="center">/deck</h1>

<p align="center">
  A little terminal multiplexer for running a bunch of AI agents side by side.<br>
  Think cmux/wmux, but as a native TUI living in your terminal — no Electron, no browser.
</p>

I got tired of juggling terminal tabs for every agent I had open, so this runs them all in one place: each pane is a real PTY (bash + your agent of choice), with a sidebar that shows who's working, who's waiting on you, and who's done.

Right now it's built for **Linux + kitty** (opens in a kitty tab through remote control). It should mostly work elsewhere, but kitty is where I use it.

## Agents it can drive

| | Agent | Command | Key | Spawn flag |
|---|---|---|---|---|
| <img src="assets/devin.png" width="36"> | **Devin** | `devin` | `Ctrl+B d` | `--devin` |
| <img src="assets/devin.png" width="36"> | **Devin Cloud** | `devin --cloud` | `Ctrl+B v` | `--cloud` |
| <img src="assets/agy.png" width="36"> | **Antigravity** (the default) | `agy` | `Ctrl+B a` | `--agy` |
| <img src="assets/agy.png" width="36"> | **Antigravity RC** | `agy --remote-control` | `Ctrl+B r` | `--remote-control` |
| <img src="assets/claude.png" width="36"> | **Claude Code** | `claude` | `Ctrl+B c` | `--claude` |
| <img src="assets/opencode.png" width="36"> | **OpenCode** | `opencode` | `Ctrl+B o` | `--opencode` |
| | plain terminal | `$SHELL` | `Ctrl+B t` | — |

`devin --cloud` is handy: the session runs on a cloud VM and shows up in the Devin app, so you can keep poking it from your phone and it survives closing the terminal. Inside a regular devin pane, `/handoff` moves it to the cloud and `/pickup` pulls the PR branch back locally.

Agent type gets auto-detected from PTY output, so if you run `claude` by hand inside a plain terminal pane, deck still knows what it's looking at.

## What it does

- **Grid + sidebar.** Panes render 4 at a time in the grid — beyond that they're paged (`Ctrl+B [`/`]` flips pages, and the page follows whatever pane you focus). The sidebar always lists every pane, with role, group, status (`Running`/`Waiting`/`Done`/`Standby`/`Cancelled`/`Background`), last output line, agent badge, git branch.
- **It pings you.** Green pulsing border + desktop notification (`ai-notify`) when an agent finishes; blue pulsing border when it's waiting on a decision from you (y/n, confirm, approve). White border = standby (idle at its prompt, or process exited). Red border = cancelled mid-task (`^C`/`^Z` interrupt) or a background job is still running. Mouse wheel scrolls each pane's history.
- **Isolated by default.** Panes can't talk to each other until you put them in a color group (A–D). Then `deck send <role> "msg"` types a message straight into the other pane's PTY — or queues it while it's busy — so agents in a group can coordinate on their own.
- **Sessions survive restarts — per workspace.** State goes to `.deck-state.json`, which keeps a registry of sessions keyed by the folder where you ran `deck open`. On reopen you get a searchable picker panel (top-right): type to filter, `↑↓` to select, `⏎` resumes that workspace's panes, `Ctrl+D`/`Del` deletes the selected saved session (asks `y`/`n` first), or pick `+ New session` / `esc` to start fresh. Sessions whose workspace already has a deck running are tagged `· open` so you don't open two on the same folder, and sessions with a devin still running elsewhere are tagged `· busy`. Sessions are keyed by where the panes actually run, so working in a different folder never clobbers another folder's session. It finds each agent's session id and resumes with the right flag — for devin it binds the exact session by matching the `session_locks` pid against the pane's process tree; claude's `.jsonl` files, opencode's sqlite db and agy's brain dir get heuristics.
- **Grid + sidebar.** Up to 4 visible panes, cards on the left with role, group, status (`Running`/`Waiting`/`Done`), last output line, agent badge, git branch.
- **It pings you.** Green pulsing border + desktop notification (`ai-notify`) when an agent finishes; blue border when it's waiting for confirmation. Mouse wheel scrolls each pane's history.
- **Isolated by default.** Panes can't talk to each other until you put them in a color group (A–D). Then `deck send <role> "msg"` types a message straight into the other pane's PTY — or queues it while it's busy — so agents in a group can coordinate on their own.
- **Sessions survive restarts.** State goes to `.deck-state.json`; on reopen you get `[S]` to restore or `[N]` for a fresh start. It even finds each agent's session id (claude's `.jsonl` files, devin's transcripts, opencode's sqlite db, agy's brain dir) and resumes with the right flag.

## Setup

You need Node (18+), kitty with `allow_remote_control` + `listen_on`, whichever agent CLIs you use in `PATH`, and optionally `ai-notify` for notifications and `sqlite3` for opencode session ids.

```bash
cd ~/Personal/deck
npm install

# `deck` on your PATH without sudo:
ln -sf ~/Personal/deck/bin/deck.js ~/.local/bin/deck
```

Then:

```bash
deck open          # TUI in this terminal
deck open --tab    # new kitty tab
```

It boots with one `agy` pane called `Main Agent`.

## Keys

Everything hangs off a tmux-style prefix: hit `Ctrl+B`, let go, then the key.

```
t  terminal        d  devin         v  devin --cloud
a  agy             r  agy-RC        c  claude    o  opencode
g  cycle group     n  rename        x  close pane
1-9  jump to pane  [ ] flip page    q  save & quit   ?  help overlay
```

`Ctrl+B` twice sends a literal `^B` to the pane. `Tab`/`Shift+Tab`/`Alt+Tab` switch panes, `Ctrl+Q` saves and quits — no prefix needed for those.

## CLI

Panes get `DECK_PORT`, `DECK_PANE_ID`, `DECK_ROLE` and `DECK_GROUP` in their env, so agents can call `deck` themselves and know who's talking.

| Command | What it does |
|---|---|
| `deck open [--tab] [--new]` / `deck [--new]` | Open the TUI; focuses the running one, `--new` starts a second instance on a free port |
| `deck list` | All panes: agent, group, status, cwd |
| `deck peers` | Just the panes in your group |
| `deck spawn [role] [opts]` | New pane — `--role`, `--group A..D`, `--cwd`, agent flags, `--prompt "..."` |
| `deck role [pane] <name>` | Rename a pane |
| `deck link <r1> <r2> [A-D]` | Put two panes in the same group |
| `deck group [pane] <A-D\|isolated>` | Move a pane to a group |
| `deck isolate [pane]` | Back to isolated |
| `deck send <role> "msg" [--reply]` | Message another pane in your group |

```bash
deck spawn --role api --group A --devin
deck spawn --role ui --group A --claude
deck send ui "Endpoint /users is ready"
```

## Env vars

| Var | Default | What |
|---|---|---|
| `DECK_PORT` | `4777` | Local HTTP/WS port (`deck open --new` picks a free one automatically) |
| `DECK_NO_NOTIFY` | `0` | `1` = no desktop notifications or bell |
| `DECK_NOTIFY_BIN` | `ai-notify` | Custom notifier (gets `deck notification` + JSON on stdin) |
| `DECK_SHELL` | `$SHELL` | Shell inside panes |
| `DECK_NO_STATE` | `0` | `1` = don't read/write `.deck-state.json` |
| `DECK_WORKSPACE` | `$PWD` | Override the workspace key sessions are saved/restored under (e.g. a repo root) |
| `DECK_STATE_FILE` | `.deck-state.json` | Custom path for the session registry |
| `DECK_NO_DEFAULT_PANE` | `0` | `1` = don't spawn the initial pane |

## Layout

- `bin/deck.js` — the CLI
- `bin/deck` — `sh` wrapper used inside panes (`bin/deck.cmd` is the Windows one)
- `tui.js` — the TUI: kitty keyboard protocol, SGR mouse, `@xterm/headless` rendering
- `server.js` — daemon on `127.0.0.1:4777`; PTYs, the `AGENTS` registry, groups, message queue, notifications, session state
- `public/index.html` — bonus web view at `http://127.0.0.1:4777`
- `test.js` — tests

## Adding an agent

There's a registry in `server.js`:

```js
myagent: {
  label: 'myagent',
  detect: (raw, clean) => /signature/i.test(raw),   // how to spot it in PTY output
  sessionId: (pane) => /* newest session id */,     // optional, for resume
  startCmd: (pane, opts) => `myagent${opts.sessionId ? ` --resume ${opts.sessionId}` : ''}`
}
```

Plus a spawn flag in `bin/deck.js` and a prefix key in `tui.js`.

## Small print

- **Shift+Enter works** in panes whose apps ask for it: claude gets kitty-protocol events raw, opencode gets `modifyOtherKeys`, everything else gets `Alt+Enter` (`\x1b\r`).
- `node-pty` compiles a native module — if `npm install` skips scripts, run `npm install-scripts approve node-pty && npm rebuild node-pty`.

```bash
npm test
```

## Made by

<table>
  <tr>
    <td align="center">
      <a href="https://github.com/RogueBaker01"><img src="assets/roguebaker01.jpg" width="80"><br>
      <b>Bernardo Nolasco</b></a><br>
      <a href="https://github.com/RogueBaker01">@RogueBaker01</a> — built the original /deck on Windows
    </td>
    <td align="center">
      <a href="https://github.com/dferram"><img src="assets/dferram.jpg" width="80"><br>
      <b>Fernando Ramírez</b></a><br>
      <a href="https://github.com/dferram">@dferram</a> — Linux/kitty port, added devin/claude/opencode agents
    </td>
  </tr>
</table>
