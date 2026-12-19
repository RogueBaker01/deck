#!/usr/bin/env node
const http = require('http');
const net = require('net');
const fs = require('fs');
const { execFileSync, spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.DECK_PORT || 4777);
const BASE = `http://127.0.0.1:${PORT}`;
const QUOTA_FILE = path.join(__dirname, '..', '.deck-quota.json');

function persistAgyQuotaEndpoint() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return null;
  try {
    let prev = {};
    if (fs.existsSync(QUOTA_FILE)) prev = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    fs.writeFileSync(QUOTA_FILE, JSON.stringify({ ...prev, lsAddress, csrfToken }, null, 2));
  } catch {}
  return { lsAddress, csrfToken };
}

function apiRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(`${BASE}${urlPath}`, {
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, (res) => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch { resolve({ ok: false, raw: buf }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function isDaemonUp() {
  try {
    await apiRequest('GET', '/api/state');
    return true;
  } catch {
    return false;
  }
}

// 'a'/'B'/'Group C'/... -> 'A'..'D' | 'isolated'; null if not a valid group
function normGroupId(g) {
  const s = String(g || '').trim().toLowerCase().replace(/^group[-_\s]*/, '');
  if (s === 'isolated' || s === 'aislado' || s === '') return 'isolated';
  const up = s.toUpperCase();
  return ['A', 'B', 'C', 'D'].includes(up) ? up : null;
}

function hasBinary(name) {
  try {
    execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function terminalSpawnArgs(term, tuiPath) {
  const node = process.execPath;
  const name = path.basename(term);
  const prog = process.env.DECK_PORT ? ['env', `DECK_PORT=${process.env.DECK_PORT}`, node, tuiPath] : [node, tuiPath];
  const args = {
    kitty: ['--title', '/deck', ...prog],
    wezterm: ['start', '--', ...prog],
    alacritty: ['-e', ...prog],
    foot: ['--title', '/deck', ...prog],
    ghostty: ['-e', ...prog],
    'gnome-terminal': ['--', ...prog],
    konsole: ['-e', ...prog],
    xterm: ['-T', '/deck', '-e', ...prog]
  }[name] || ['-e', ...prog];
  return { cmd: term, args };
}

function spawnLinuxTerminal(tuiPath) {
  const candidates = [process.env.TERMINAL, 'kitty', 'wezterm', 'alacritty', 'foot', 'ghostty', 'gnome-terminal', 'konsole', 'xterm'];
  for (const term of candidates) {
    if (!term || !hasBinary(term)) continue;
    const { cmd, args } = terminalSpawnArgs(term, tuiPath);
    try {
      spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: process.cwd() }).unref();
      return true;
    } catch {}
  }
  return false;
}

function findFreePort(start, end) {
  return new Promise((resolve) => {
    let p = start;
    const tryPort = () => {
      if (p > end) return resolve(0);
      const srv = net.createServer();
      srv.once('error', () => { p += 1; tryPort(); });
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p)));
    };
    tryPort();
  });
}

function focusDeckTab() {
  const sockets = [process.env.KITTY_LISTEN_ON, 'unix:/tmp/kitty-rc', ''];
  for (const to of sockets) {
    try {
      const args = ['@'];
      if (to) args.push('--to', to);
      args.push('focus-tab', '--match', 'title:/deck');
      execFileSync('kitten', args, { stdio: 'ignore' });
      return true;
    } catch {}
  }
  return false;
}

function launchTerminalTUI() {
  const tuiPath = path.join(__dirname, '..', 'tui.js');
  // If invoked interactively directly from a user shell (not captured by agy tool), run TUI inline
  if (process.stdout.isTTY && process.stdin.isTTY && !process.argv.includes('--tab')) {
    require(tuiPath);
    return;
  }
  if (process.platform === 'win32') {
    // When invoked from inside `agy` via `/deck`, synchronously ask Windows Terminal to open a tab
    try {
      execFileSync('wt.exe', ['-w', '0', 'new-tab', '--title', '/deck', 'node', tuiPath], { stdio: 'ignore' });
    } catch {
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `Start-Process node -ArgumentList '${tuiPath}'`], { stdio: 'ignore' });
    }
    return;
  }
  // Linux: prefer a new tab in the running kitty instance via remote control
  const sockets = [process.env.KITTY_LISTEN_ON, 'unix:/tmp/kitty-rc', ''];
  for (const to of sockets) {
    try {
      const args = ['@'];
      if (to) args.push('--to', to);
      args.push('launch', '--type=tab', '--tab-title=/deck', `--cwd=${process.cwd()}`);
      if (process.env.DECK_PORT) args.push(`--env=DECK_PORT=${process.env.DECK_PORT}`);
      args.push(process.execPath, tuiPath);
      execFileSync('kitten', args, { stdio: 'ignore' });
      return;
    } catch {}
  }
  // Fallback: spawn a fresh terminal window running the TUI
  spawnLinuxTerminal(tuiPath);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'open';
  const ep = persistAgyQuotaEndpoint();

  if (cmd === 'open' || cmd === 'tui' || cmd === 'ui' || cmd.startsWith('--')) {
    const up = await isDaemonUp();
    if (up && ep) {
      apiRequest('POST', '/api/quota-endpoint', ep).catch(() => {});
    }
    const wantNew = args.includes('--new') || args.includes('-n');
    if (up && !wantNew) {
      // A second TUI on the same port would crash with EADDRINUSE — the daemon lives in the running TUI process
      if (focusDeckTab()) {
        console.log('/deck is already running — focused its tab.');
      } else {
        console.log(`/deck is already running at http://127.0.0.1:${PORT} — switch to its terminal tab, or run \`deck open --new\` for a second instance.`);
      }
      return;
    }
    if (up && wantNew) {
      const freePort = await findFreePort(PORT + 1, PORT + 20);
      if (!freePort) {
        console.error('No free port found for a new /deck instance.');
        process.exit(1);
      }
      process.env.DECK_PORT = String(freePort);
      console.log(`Starting a new /deck instance on port ${freePort}.`);
    }
    launchTerminalTUI();
    if (!process.stdout.isTTY || args.includes('--tab')) {
      console.log('/deck opened in a new tab of your terminal.');
    }
    return;
  }

  if (!(await isDaemonUp())) {
    console.error('/deck is not active yet. Run `deck open` first to start the terminal multiplexer.');
    process.exit(1);
  }

  if (cmd === 'list' || cmd === 'peers') {
    const groupFilter = cmd === 'peers' ? (process.env.DECK_GROUP || 'isolated') : '';
    const res = await apiRequest('GET', `/api/state${groupFilter ? '?group=' + encodeURIComponent(groupFilter) : ''}`);
    if (!res.panes || !res.panes.length) {
      console.log(cmd === 'peers' ? 'No peers in this group (pane is Isolated or has no peers).' : 'No active panes.');
      return;
    }
    for (const p of res.panes) {
      if (cmd === 'peers' && p.id === process.env.DECK_PANE_ID) continue;
      const selfTag = p.id === process.env.DECK_PANE_ID ? ' [YOU]' : '';
      const agentTag = p.agent && p.agent !== 'shell' ? ` <${p.agent}>` : '';
      console.log(`[${p.num}] ${p.role}${selfTag}${agentTag} (${p.groupMeta.label}) - ${p.status}${p.attention ? ' [ATTENTION]' : ''} - ${p.cwd}`);
    }
    return;
  }

  if (cmd === 'spawn' || cmd === 'split') {
    const roleIdx = args.indexOf('--role');
    const groupIdx = args.indexOf('--group');
    const cwdIdx = args.indexOf('--cwd');
    const promptIdx = args.indexOf('--prompt');
    const rc = args.includes('--remote-control');
    const agent = args.includes('--opencode') || args.includes('--oc') ? 'opencode'
      : args.includes('--claude') ? 'claude'
      : args.includes('--agy') || rc ? 'agy'
      : args.includes('--cloud') || args.includes('--devin-cloud') ? 'devin-cloud'
      : args.includes('--devin') ? 'devin'
      : undefined;

    const role = roleIdx !== -1 ? args[roleIdx + 1] : (args[1] && !args[1].startsWith('--') ? args[1] : undefined);
    const group = groupIdx !== -1 ? normGroupId(args[groupIdx + 1]) : (process.env.DECK_GROUP || 'isolated');
    if (group === null) { console.error(`Invalid group "${args[groupIdx + 1]}" — use A, B, C, D or isolated.`); process.exit(1); }
    const cwd = cwdIdx !== -1 ? path.resolve(args[cwdIdx + 1]) : process.cwd();
    const prompt = promptIdx !== -1 ? args[promptIdx + 1] : undefined;

    const res = await apiRequest('POST', '/api/panes', { role, group, cwd, prompt, agent, remoteControl: rc });
    if (!res.ok) { console.error(res.error); process.exit(1); }
    console.log(`Pane created: [${res.pane.num}] ${res.pane.role} (${res.pane.groupMeta.label})`);
    return;
  }

  if (cmd === 'role') {
    const target = args.length > 2 ? args[1] : (process.env.DECK_PANE_ID || '1');
    const newRole = args.length > 2 ? args[2] : args[1];
    if (!newRole) { console.error('Usage: deck role [pane] <new-role>'); process.exit(1); }
    const res = await apiRequest('PATCH', `/api/panes/${encodeURIComponent(target)}`, { role: newRole });
    if (!res.ok) { console.error(res.error); process.exit(1); }
    console.log(`Role updated: [${res.pane.num}] -> ${res.pane.role}`);
    return;
  }

  if (cmd === 'group' || cmd === 'link' || cmd === 'isolate') {
    if (cmd === 'isolate') {
      const target = args[1] || process.env.DECK_PANE_ID || '1';
      const res = await apiRequest('PATCH', `/api/panes/${encodeURIComponent(target)}`, { group: 'isolated' });
      if (!res.ok) { console.error(res.error); process.exit(1); }
      console.log(`Pane [${res.pane?.role || target}] set to Isolated mode.`);
      return;
    }
    if (cmd === 'link' && args.length >= 3) {
      const p1 = args[1];
      const p2 = args[2];
      const grp = normGroupId(args[3] || 'A');
      if (grp === null || grp === 'isolated') { console.error(`Invalid group "${args[3]}" — use A, B, C or D.`); process.exit(1); }
      for (const target of [p1, p2]) {
        const r = await apiRequest('PATCH', `/api/panes/${encodeURIComponent(target)}`, { group: grp });
        if (!r.ok) { console.error(`Link failed for "${target}": ${r.error}`); process.exit(1); }
      }
      console.log(`Linked "${p1}" and "${p2}" in Group ${grp}.`);
      return;
    }
    const target = args.length > 2 ? args[1] : (process.env.DECK_PANE_ID || '1');
    const grp = normGroupId(args.length > 2 ? args[2] : args[1] || 'isolated');
    if (grp === null) { console.error(`Invalid group — use A, B, C, D or isolated.`); process.exit(1); }
    const res = await apiRequest('PATCH', `/api/panes/${encodeURIComponent(target)}`, { group: grp });
    if (!res.ok) { console.error(res.error); process.exit(1); }
    console.log(`Group updated: [${res.pane.role}] -> ${res.pane.groupMeta.label}`);
    return;
  }

  if (cmd === 'send') {
    const toTarget = args[1];
    const reply = args.includes('--reply');
    const text = args.slice(2).filter(a => a !== '--force' && a !== '--reply').join(' ');
    const fromId = process.env.DECK_PANE_ID;
    const force = !fromId || args.includes('--force');
    if (!toTarget || !text) { console.error('Usage: deck send <target-role> "<message>" [--reply]'); process.exit(1); }
    const res = await apiRequest('POST', '/api/send', { fromId, toTarget, text, force, reply });
    if (!res.ok) {
      console.error(res.error);
      process.exit(1);
    }
    console.log(res.queued ? `Message queued for ${res.to} (${res.group})` : `Message sent to ${res.to}`);
    return;
  }

  console.log(`/deck commands (native terminal TUI):
  deck open [--tab] [--new]          Open /deck (focus the running one, or --new for a 2nd instance)
  deck list                          List all panes and their status
  deck peers                         List only peers in your same group
  deck spawn <role> [--group A..D] [--devin|--cloud|--agy|--claude|--opencode]
                                     Create a new pane (isolated by default)
  deck role [pane] <new-role>        Set or rename a pane's role/label
  deck link <role1> <role2> [A|B|C|D]  Link two panes into a color group
  deck isolate <role>                Move a pane back to Isolated
  deck send <target-role> "message"  Send a message to another pane in your group`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
