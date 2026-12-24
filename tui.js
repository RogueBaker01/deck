#!/usr/bin/env node
const { Terminal } = require('@xterm/headless');
const path = require('path');
const { startServer, createPane, sendGroupMessage, swapPanes, panes, GROUPS, events, commLog, saveSessionState, listSavedSessions, restorePreviousSession, deleteSavedSession, listRunningInstances, registerInstance, unregisterInstance, notifyDesktop, refreshModelQuota, getModelQuota, formatResetEta, devinSessionLockPid, formatCompactTokens, paneUsage } = require('./server');

const GROUP_ORDER = ['isolated', 'A', 'B', 'C', 'D'];
const RGB = {
  isolated: '82;82;91',
  A: '16;185;129',
  B: '245;158;11',
  C: '168;85;247',
  D: '244;63;94',
  blue: '59;130;246',
  green: '16;185;129',
  cyan: '56;189;248',
  amber: '251;191;36',
  violet: '192;132;252',
  coral: '251;113;133',
  muted: '142;146;159',
  red: '239;68;68',
  white: '226;232;240',
  orange: '249;115;22',
  border: '52;56;68',
  focus: '203;213;225',
  bgCard: '23;26;33',
  bgActive: '27;34;52',
  bgTop: '17;19;24'
};

const fg = (rgb, s) => `\x1b[38;2;${rgb}m${s}\x1b[39m`;
const bg = (rgb, s) => `\x1b[48;2;${rgb}m${s}\x1b[49m`;
const bold = (s) => `\x1b[1m${s}\x1b[22m`;
const moveTo = (r, c) => `\x1b[${r};${c}H`;
const trunc = (s, n) => {
  const str = String(s || '');
  return str.length > n ? str.slice(0, Math.max(0, n - 1)) + '…' : str.padEnd(n, ' ');
};

const xterms = new Map(); // id -> Terminal
let focusedId = null;
let gridPage = 0; // grid shows PANES_PER_PAGE panes at a time; page follows focus
const PANES_PER_PAGE = 4;
function setFocused(id) {
  focusedId = id;
  if (id) {
    const idx = Array.from(panes.keys()).indexOf(id);
    if (idx >= 0) gridPage = Math.floor(idx / PANES_PER_PAGE);
  }
}
let promptMode = null; // { kind: 'role'|'send', buffer: '', targetId }
let pendingRestores = null; // [{ workspace, savedAt, panes }] saved sessions offered at startup
let sessionPickIndex = 0;   // picker cursor: 0 = '+ New session', 1..n = saved sessions
let sessionSearch = '';     // picker search filter
let sessionDeleteWs = null; // { ws, at } — workspace awaiting delete confirmation (y/n)
let lastPickerRect = null;  // last painted picker rect, erased when it moves/closes
let statusBanner = '';
let prefixArmed = false; // Ctrl+B pressed, waiting for the command key
let showHelp = false;
let renderTimer = null;
let pulseTimer = null;
let lastGridBoxes = []; // [{ id, r, c, w, h }]
let lastSidebarCards = []; // [{ id, rStart, rEnd }]
let customSidebarW = null;
let splitRatioX = 0.5;
let splitRatioY = 0.5;
let lastLayout = { cols: 120, rows: 32, sidebarW: 28, gridX: 29, gridW: 91, bodyH: 30 };
let dragState = null; // { kind: 'resize-sidebar'|'resize-grid-x'|'resize-grid-y'|'move-pane', ... }

const MODEL_FAMILY_RGB = {
  hydrogen: RGB.cyan,
  carbon: RGB.green,
  argon: RGB.amber,
  neon: RGB.violet,
  claude: RGB.coral,
  flash: RGB.blue,
  other: RGB.focus
};

function lerpRgb(c1, c2, t) {
  const r = Math.round(c1[0] + (c2[0] - c1[0]) * t);
  const g = Math.round(c1[1] + (c2[1] - c1[1]) * t);
  const b = Math.round(c1[2] + (c2[2] - c1[2]) * t);
  return `${r};${g};${b}`;
}

function syncPulseTimer() {
  const active = Array.from(panes.values()).some(p => p.done || p.attention || p.status === 'Waiting');
  if (active && !pulseTimer) {
    pulseTimer = setInterval(() => {
      if (renderTimer) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      render();
    }, 40);
    pulseTimer.unref();
  } else if (!active && pulseTimer) {
    clearInterval(pulseTimer);
    pulseTimer = null;
  }
}

function ensureXterm(pane) {
  if (xterms.has(pane.id)) return xterms.get(pane.id);
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 2000 });
  if (pane.buffer) term.write(pane.buffer);
  xterms.set(pane.id, term);
  return term;
}

events.on('output', ({ id, data }) => {
  const p = panes.get(id);
  if (!p) return;
  const term = ensureXterm(p);
  term.write(data, () => scheduleRender());
});

events.on('alert', () => {
  process.stdout.write('\x07');
});

events.on('state', () => {
  for (const id of xterms.keys()) {
    if (!panes.has(id)) {
      xterms.get(id).dispose();
      xterms.delete(id);
    }
  }
  if (!focusedId || !panes.has(focusedId)) {
    const first = panes.keys().next();
    setFocused(first.done ? null : first.value);
  }
  scheduleRender();
});

function computeGridLayout(paneList, x0, y0, totalW, totalH) {
  const maxPage = Math.max(0, Math.ceil(paneList.length / PANES_PER_PAGE) - 1);
  if (gridPage > maxPage) gridPage = maxPage;
  const visible = paneList.slice(gridPage * PANES_PER_PAGE, gridPage * PANES_PER_PAGE + PANES_PER_PAGE);
  const n = visible.length;
  if (n === 0) return [];
  if (n === 1) return [{ pane: visible[0], r: y0, c: x0, w: totalW, h: totalH }];
  if (n === 2) {
    const w1 = Math.max(12, Math.min(totalW - 12, Math.floor(totalW * splitRatioX)));
    return [
      { pane: visible[0], r: y0, c: x0, w: w1, h: totalH },
      { pane: visible[1], r: y0, c: x0 + w1, w: totalW - w1, h: totalH }
    ];
  }
  if (n === 3) {
    const w1 = Math.max(12, Math.min(totalW - 12, Math.floor(totalW * splitRatioX)));
    const w2 = totalW - w1;
    const h1 = Math.max(5, Math.min(totalH - 5, Math.floor(totalH * splitRatioY)));
    return [
      { pane: visible[0], r: y0, c: x0, w: w1, h: totalH },
      { pane: visible[1], r: y0, c: x0 + w1, w: w2, h: h1 },
      { pane: visible[2], r: y0 + h1, c: x0 + w1, w: w2, h: totalH - h1 }
    ];
  }
  const w1 = Math.max(12, Math.min(totalW - 12, Math.floor(totalW * splitRatioX)));
  const h1 = Math.max(5, Math.min(totalH - 5, Math.floor(totalH * splitRatioY)));
  return [
    { pane: visible[0], r: y0, c: x0, w: w1, h: h1 },
    { pane: visible[1], r: y0, c: x0 + w1, w: totalW - w1, h: h1 },
    { pane: visible[2], r: y0 + h1, c: x0, w: w1, h: totalH - h1 },
    { pane: visible[3], r: y0 + h1, c: x0 + w1, w: totalW - w1, h: totalH - h1 }
  ];
}

function readTermLine(term, rowIdx, maxCols) {
  const buf = term.buffer.active;
  const line = buf.getLine(buf.viewportY + rowIdx);
  if (!line) return ' '.repeat(maxCols);
  let out = '';
  let lastSgr = '';
  let colUsed = 0;

  for (let i = 0; i < maxCols; i++) {
    const cell = line.getCell(i);
    if (!cell) {
      if (lastSgr !== '') { out += '\x1b[0m'; lastSgr = ''; }
      out += ' ';
      colUsed++;
      continue;
    }
    const width = cell.getWidth();
    if (width === 0) continue; // trailing half of wide char
    const ch = cell.getChars() || ' ';

    const parts = [];
    if (cell.isBold()) parts.push('1');
    if (cell.isDim()) parts.push('2');
    if (cell.isItalic()) parts.push('3');
    if (cell.isUnderline()) parts.push('4');
    if (cell.isInverse()) parts.push('7');

    if (cell.isFgRGB()) {
      const c = cell.getFgColor();
      parts.push(`38;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
    } else if (cell.isFgPalette()) {
      parts.push(`38;5;${cell.getFgColor()}`);
    }

    if (cell.isBgRGB()) {
      const c = cell.getBgColor();
      parts.push(`48;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
    } else if (cell.isBgPalette()) {
      parts.push(`48;5;${cell.getBgColor()}`);
    }

    const sgr = parts.length ? `\x1b[${parts.join(';')}m` : '';
    if (sgr !== lastSgr) {
      out += '\x1b[0m' + sgr;
      lastSgr = sgr;
    }
    out += ch;
    colUsed += width;
  }
  if (lastSgr !== '') out += '\x1b[0m';
  if (colUsed < maxCols) out += ' '.repeat(maxCols - colUsed);
  return out;
}

function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, 16);
}

function sessionPickerPanel(cols) {
  const vlen = (l) => l.replace(/\x1b\[[0-9;]*m/g, '').length;
  const pad = (l, n) => l + ' '.repeat(Math.max(0, n - vlen(l)));
  const age = (ts) => {
    const m = Math.max(0, Math.round((Date.now() - ts) / 60000));
    return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
  };
  const q = sessionSearch.toLowerCase();
  const filtered = pendingRestores.filter(s => !q || s.workspace.toLowerCase().includes(q)).slice(0, 8);
  const openByWs = new Map(listRunningInstances().map(i => [i.workspace, i.port]));
  const items = [{ text: '+ New session', sel: sessionPickIndex === 0 }];
  filtered.forEach((s, i) => {
    const counts = {};
    for (const p of s.panes) counts[p.agent || 'shell'] = (counts[p.agent || 'shell'] || 0) + 1;
    const agents = Object.entries(counts).map(([a, c]) => c > 1 ? `${a}x${c}` : a).join(' ').slice(0, 10).padEnd(10);
    const cur = s.workspace === process.cwd() ? '*' : ' ';
    const name = (path.basename(s.workspace) || s.workspace).slice(0, 15).padEnd(15);
    const ageStr = age(s.savedAt).padStart(4);
    const openTag = openByWs.has(s.workspace) ? fg(RGB.green, '· open')
      : s.panes.some(p => p.sessionId && devinSessionLockPid(p.sessionId)) ? fg(RGB.coral, '· busy') : '';
    items.push({ text: `${cur} ${name} ${String(s.panes.length).padStart(2)}p ${agents} ${ageStr} ${openTag}`, sel: sessionPickIndex === i + 1, s });
  });
  const selSess = sessionPickIndex > 0 ? filtered[sessionPickIndex - 1] : null;
  const home = process.env.HOME || '';
  const openPort = selSess ? openByWs.get(selSess.workspace) : null;
  const detail = selSess
    ? [selSess.workspace.replace(home, '~'), selSess.panes.map(p => p.role).slice(0, 4).join(' · ')]
        .concat(openPort ? [`already open on :${openPort} — switch to its tab instead?`] : [])
    : ['Start with a fresh Main Agent pane'];
  const footer = sessionDeleteWs
    ? `Delete '${path.basename(sessionDeleteWs.ws) || sessionDeleteWs.ws}'? [y] yes · [n/esc] cancel`
    : '↑↓ select · ⏎ resume · ^D del · esc new';
  const innerW = Math.min(
    Math.max(38, ...items.map(i => vlen(i.text) + 4), ...detail.map(d => Math.min(d.length + 2, 40)), footer.length + 2),
    Math.max(28, cols - 6)
  );
  const b = (s) => fg(RGB.border, s);
  const body = (content) => b('│') + pad(' ' + content, innerW) + b('│');
  const titleTxt = ` Saved sessions (${pendingRestores.length}) `;
  const lines = [b('╭─') + fg(RGB.focus, bold(titleTxt)) + b('─'.repeat(Math.max(0, innerW - 1 - titleTxt.length))) + b('╮')];
  lines.push(body(fg(RGB.muted, '/' + (sessionSearch || 'search'))));
  lines.push(body(''));
  for (const it of items) {
    lines.push(it.sel
      ? b('│') + bg(RGB.bgActive, bold(pad(' > ' + it.text, innerW))) + b('│')
      : body('  ' + it.text));
  }
  lines.push(body(''));
  for (const d of detail) lines.push(body(fg(RGB.muted, trunc(d, innerW - 2))));
  lines.push(body(sessionDeleteWs ? fg(RGB.coral, bold(footer)) : fg(RGB.muted, footer)));
  lines.push(b('╰' + '─'.repeat(innerW) + '╯'));
  return { lines, w: innerW + 2, h: lines.length };
}

function render() {
  const cols = process.stdout.columns || 120;
  const rows = process.stdout.rows || 32;
  const defaultSidebarW = Math.min(30, Math.max(24, Math.floor(cols * 0.24)));
  const sidebarW = Math.min(Math.max(16, cols - 24), Math.max(16, customSidebarW ?? defaultSidebarW));
  const gridX = sidebarW + 1;
  const gridW = Math.max(20, cols - sidebarW);
  const bodyH = Math.max(10, rows - 2);
  lastLayout = { cols, rows, sidebarW, gridX, gridW, bodyH };

  const paneList = Array.from(panes.values());
  syncPulseTimer();
  const pulseT = (Math.sin(Date.now() / 240) + 1) / 2;
  const donePulseRgb = lerpRgb([14, 54, 38], [74, 255, 178], pulseT);
  const waitPulseRgb = lerpRgb([17, 30, 58], [96, 165, 250], pulseT);
  const doneCardBg = lerpRgb([23, 26, 33], [18, 60, 42], pulseT);
  const doneBorderBg = lerpRgb([17, 19, 24], [14, 48, 34], pulseT);
  const waitingCount = paneList.filter(p => p.attention).length;
  const doneCount = paneList.filter(p => p.done).length;
  const alertCount = paneList.filter(p => p.status === 'Cancelled' || p.status === 'Background').length;
  const runningCount = paneList.filter(p => p.status === 'Running').length;

  let out = '\x1b[?25l'; // hide cursor during paint

  // Erase the previous session-picker rect first if it moved or was dismissed,
  // so panes/sidebar painted later this frame cover it cleanly
  const picker = pendingRestores ? sessionPickerPanel(cols) : null;
  const pickerRect = picker ? { r0: 2, c0: Math.max(1, cols - picker.w - 3), w: picker.w, h: picker.h } : null;
  if (lastPickerRect && (!pickerRect || pickerRect.c0 !== lastPickerRect.c0 || pickerRect.w !== lastPickerRect.w || pickerRect.h !== lastPickerRect.h)) {
    for (let r = lastPickerRect.r0; r < lastPickerRect.r0 + lastPickerRect.h; r++) {
      out += moveTo(r, lastPickerRect.c0) + ' '.repeat(lastPickerRect.w);
    }
  }

  // 1. Topbar (Row 1)
  const badge = (rgb, s) => bg(rgb, fg('17;19;24', bold(s)));
  const alertTxt = (waitingCount > 0 ? badge(RGB.blue, ` ${waitingCount} waiting `) + ' ' : '') +
                   (doneCount > 0 ? badge(RGB.green, ` ${doneCount} done `) + ' ' : '') +
                   (alertCount > 0 ? badge(RGB.red, ` ${alertCount} attn `) + ' ' : '') +
                   (runningCount > 0 ? fg(RGB.muted, ` ${runningCount} running `) : '');
  // computeGridLayout clamps gridPage too, but pageTxt renders first — clamp here
  // so the indicator never shows a stale page the frame a pane closes.
  const effPage = Math.min(gridPage, Math.max(0, Math.ceil(paneList.length / PANES_PER_PAGE) - 1));
  const pageTxt = paneList.length > PANES_PER_PAGE ? fg(RGB.muted, `· ${effPage + 1}/${Math.ceil(paneList.length / PANES_PER_PAGE)} `) : '';
  const topLeft = ` ${bold('/deck')} ${alertTxt}${fg(RGB.muted, '[Ctrl+B]+key · Ctrl+B ? for all keys')}${pageTxt}`;
  out += moveTo(1, 1) + bg(RGB.bgTop, trunc(topLeft, cols + 40));

  // 2. Sidebar (Cols 1..sidebarW, Rows 2..rows-1)
  lastSidebarCards = [];
  let sRow = 2;
  for (const p of paneList) {
    if (sRow + 3 > rows) break;
    const gMeta = GROUPS[p.group] || GROUPS.isolated;
    const gColor = RGB[p.group] || RGB.isolated;
    const isFocus = p.id === focusedId;
    const st0 = p.status;
    const cardBg = p.done ? doneCardBg
      : st0 === 'Waiting' ? '18;26;44'
      : (st0 === 'Cancelled' || st0 === 'Background') ? '44;20;22'
      : (st0 === 'Ready' || st0 === 'Stopped') ? '26;28;34'
      : isFocus ? RGB.bgActive : RGB.bgCard;
    const highlightColor = p.done ? donePulseRgb
      : st0 === 'Cancelled' || st0 === 'Background' ? RGB.red
      : st0 === 'Ready' || st0 === 'Stopped' ? RGB.white
      : (st0 === 'Waiting' || p.attention) ? waitPulseRgb
      : null;
    const bar = highlightColor ? fg(highlightColor, '┃') : (isFocus ? fg(RGB.focus, '┃') : fg(gColor, '┃'));
    const titleStr = `${isFocus ? '▸ ' : ''}[${p.num}] ${p.role}`;
    const pillText = ` ${gMeta.label} `;
    const pill = bg(gColor, pillText);
    const innerW = sidebarW - 2;
    const padTitle = Math.max(1, innerW - gMeta.label.length - 2); // title + pill (" x ") must fill innerW or the right border shifts left
    const pillColStart = 2 + padTitle;
    const pillColEnd = pillColStart + pillText.length - 1;

    out += moveTo(sRow, 1) + bar + bg(cardBg, trunc(titleStr, padTitle) + pill) + fg(RGB.border, '│');
    const subTxt = p.subagents && p.subagents.length ? `↳ ${p.subagents.join(', ')}` : (p.lastLine || 'Ready');
    out += moveTo(sRow + 1, 1) + bar + bg(cardBg, fg(highlightColor || RGB.muted, trunc(subTxt, innerW))) + fg(RGB.border, '│');
    const qTxt = p.queue && p.queue.length ? ` · ${p.queue.length} queued` : '';
    const stLabel = p.status === 'Ready' ? '' : p.status;
    const metaTxt = (`${stLabel}${p.remoteControl ? '·RC' : ''}${qTxt}${stLabel || p.remoteControl || qTxt ? ' ' : ''}${p.branch ? '· ' + p.branch : ''}`).trim();
    out += moveTo(sRow + 2, 1) + bar + bg(cardBg, fg(RGB.muted, trunc(metaTxt, innerW))) + fg(RGB.border, '│');
    out += moveTo(sRow + 3, 1) + fg(highlightColor || RGB.border, '─'.repeat(sidebarW - 1) + '┤');

    lastSidebarCards.push({ id: p.id, rStart: sRow, rEnd: sRow + 3, pillRow: sRow, pillColStart, pillColEnd });
    sRow += 4;
  }
  if (sRow + 2 < rows) {
    const quota = getModelQuota();
    if (quota && quota.pools && quota.pools.length) {
      const planTag = quota.planName ? ` · ${quota.planName}` : '';
      out += moveTo(sRow, 1) + fg(RGB.focus, bold(trunc(` Remaining Quota${planTag}`, sidebarW - 1))) + fg(RGB.border, '│');
      sRow++;
      for (const pool of quota.pools) {
        if (sRow + 1 >= rows) break;
        const pct = pool.remainingPct;
        const qCol = pct > 50 ? RGB.green : pct > 20 ? RGB.amber : RGB.coral;
        const rightTxt = `${pct}%`;
        const barW = 5;
        const filled = Math.max(0, Math.min(barW, Math.round((pct / 100) * barW)));
        const barStr = fg(qCol, '█'.repeat(filled)) + fg(RGB.border, '░'.repeat(barW - filled));
        const eta = formatResetEta(pool.resetTime);
        const isWeekly = pool.resetTime && (Date.parse(pool.resetTime) - Date.now()) > 24 * 3600000;
        const shortPool = pool.label.replace('Gemini 4 / Flash', 'Gemini').replace('Claude / GPT', 'Claude/GPT');
        const scopeLabel = `${pool.scope || (isWeekly ? 'Wk' : '5h')} · ${shortPool}`;
        const nameW = Math.max(4, sidebarW - 4 - rightTxt.length - 1);
        const nameStr = trunc(scopeLabel, nameW);
        const padMid = ' '.repeat(Math.max(1, (sidebarW - 4) - nameStr.length - rightTxt.length));
        out += moveTo(sRow, 1) + ' ' + fg(qCol, '•') + ' ' + fg(RGB.focus, nameStr) + padMid + fg(qCol, bold(rightTxt)) + fg(RGB.border, '│');
        const etaTxt = eta ? ` reset ${eta}` : '';
        out += moveTo(sRow + 1, 1) + '  ' + barStr + fg(RGB.muted, trunc(etaTxt, Math.max(1, sidebarW - 8))) + fg(RGB.border, '│');
        sRow += 2;
      }
      if (sRow < rows && quota.promptCredits != null) {
        out += moveTo(sRow, 1) + fg(RGB.muted, trunc(` Credits: ${quota.promptCredits}P · ${quota.flowCredits ?? 0}F`, sidebarW - 1)) + fg(RGB.border, '│');
        sRow++;
      }
      if (sRow < rows) {
        out += moveTo(sRow, 1) + fg(RGB.border, '─'.repeat(sidebarW - 1) + '┤');
        sRow++;
      }
    }
  }
  // Session tokens summed per agent — the usage readout lives down here with the
  // quota block instead of tagging each card.
  if (sRow + 1 < rows) {
    const agentTotals = new Map();
    for (const p of panes.values()) {
      const u = paneUsage(p);
      if (u && (u.in || u.out) && p.agent) {
        agentTotals.set(p.agent, (agentTotals.get(p.agent) || 0) + u.in + u.out);
      }
    }
    if (agentTotals.size) {
      const txt = Array.from(agentTotals, ([a, t]) => `${a} ${formatCompactTokens(t)}`).join(' · ');
      out += moveTo(sRow, 1) + fg(RGB.muted, trunc(` Session usage · ${txt} tok`, sidebarW - 1)) + fg(RGB.border, '│');
      sRow++;
      if (sRow < rows) {
        out += moveTo(sRow, 1) + fg(RGB.border, '─'.repeat(sidebarW - 1) + '┤');
        sRow++;
      }
    }
  }
  if (sRow + 2 < rows) {
    const innerW = sidebarW - 2;
    out += moveTo(sRow, 1) + fg(RGB.muted, trunc(' Agent messaging', sidebarW - 1)) + fg(RGB.border, '│');
    sRow++;
    const recent = commLog.slice(-Math.max(1, Math.floor((rows - sRow) / 2))).reverse();
    if (!recent.length) {
      out += moveTo(sRow, 1) + fg(RGB.muted, trunc(' No messages yet', sidebarW - 1)) + fg(RGB.border, '│');
      sRow++;
    } else {
      for (const m of recent) {
        if (sRow + 1 >= rows) break;
        const gCol = RGB[m.group] || RGB.muted;
        const hdr = `${m.from} → ${m.to}${m.queued ? ' [queued]' : ''}`;
        out += moveTo(sRow, 1) + fg(gCol, '•') + fg(RGB.focus, trunc(' ' + hdr, innerW)) + fg(RGB.border, '│');
        out += moveTo(sRow + 1, 1) + ' ' + fg(RGB.muted, trunc(m.text, innerW)) + fg(RGB.border, '│');
        sRow += 2;
      }
    }
  }
  while (sRow < rows) {
    out += moveTo(sRow, 1) + ' '.repeat(sidebarW - 1) + fg(RGB.border, '│');
    sRow++;
  }

  // 3. Split Grid (Cols gridX..cols, Rows 2..rows-1)
  const boxes = computeGridLayout(paneList, gridX, 2, gridW, bodyH);
  lastGridBoxes = [];
  let cursorTarget = null;

  for (const b of boxes) {
    const { pane, r, c, w, h } = b;
    lastGridBoxes.push({ id: pane.id, r, c, w, h });
    const term = ensureXterm(pane);
    const innerW = Math.max(10, w - 2);
    const innerH = Math.max(3, h - 2);
    if (term.cols !== innerW || term.rows !== innerH) {
      term.resize(innerW, innerH);
      pane.resize(innerW, innerH);
    }

    const isFocus = pane.id === focusedId;
    const st = pane.status;
    const borderRgb = pane.done ? donePulseRgb
      : (st === 'Cancelled' || st === 'Background') ? RGB.red
      : (st === 'Ready' || st === 'Stopped') ? RGB.white
      : (st === 'Waiting' || pane.attention) ? waitPulseRgb
      : isFocus ? RGB.focus : RGB.border;
    const paintBorder = (s) => pane.done ? bg(doneBorderBg, fg(borderRgb, s)) : fg(borderRgb, s);
    const ch = isFocus
      ? { tl: '╔', tr: '╗', bl: '╚', br: '╝', h: '═', v: '║' }
      : { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃' };
    const gColor = RGB[pane.group] || RGB.isolated;
    const gLabel = (GROUPS[pane.group] || GROUPS.isolated).label;
    const isScrolled = term.buffer.active.viewportY < term.buffer.active.baseY;

    const hdrPrefix = ` [${pane.num}] ${pane.role} `;
    const hdrGroup = `(${gLabel})`;
    const stTag = pane.done ? '[DONE]'
      : st === 'Waiting' ? '[WAITING]'
      : st === 'Cancelled' ? '[CANCELLED]'
      : st === 'Background' ? '[BACKGROUND]'
      : st === 'Stopped' ? '[STOPPED]' : '';
    const hdrTxt = `${hdrPrefix}${hdrGroup}${pane.remoteControl ? ' [RC]' : ''}${pane.agent ? ` [${pane.agent}]` : ''}${stTag ? ' ' + stTag : ''}${isScrolled ? ' [HISTORY]' : ''} `;
    const topLine = ch.tl + hdrTxt.slice(0, innerW).padEnd(innerW, ch.h) + ch.tr;
    const restoreBorder = pane.done ? `\x1b[48;2;${doneBorderBg}m\x1b[38;2;${borderRgb}m` : `\x1b[38;2;${borderRgb}m`;
    let paintedTop = paintBorder(topLine)
      .replace(hdrGroup, fg(gColor, hdrGroup) + restoreBorder);
    if (stTag) {
      paintedTop = paintedTop.replace(stTag, bg(borderRgb, fg('17;19;24', bold(stTag))) + restoreBorder);
    }
    out += moveTo(r, c) + paintedTop;

    lastGridBoxes[lastGridBoxes.length - 1].hdrGroupStart = c + 1 + hdrPrefix.length;
    lastGridBoxes[lastGridBoxes.length - 1].hdrGroupEnd = c + 1 + hdrPrefix.length + hdrGroup.length - 1;

    for (let i = 0; i < innerH; i++) {
      const lineStr = readTermLine(term, i, innerW);
      out += moveTo(r + 1 + i, c) + paintBorder(ch.v) + lineStr + paintBorder(ch.v);
    }
    out += moveTo(r + h - 1, c) + paintBorder(ch.bl + ch.h.repeat(innerW) + ch.br);

    if (isFocus && !promptMode) {
      const curY = r + 1 + Math.min(innerH - 1, term.buffer.active.cursorY);
      const curX = c + 1 + Math.min(innerW - 1, term.buffer.active.cursorX);
      cursorTarget = { r: curY, c: curX };
    }
  }

  // 4. Bottom Status / Prompt Bar (Row rows)
  let bottomTxt = statusBanner || ' Isolated by default · Click or Tab to switch focus · Ctrl+B ? for all keys';
  if (prefixArmed) {
    bottomTxt = ' PREFIX ▸ t term · d devin · v devin-cloud · a agy · r agy-RC · c claude · o opencode · g group · n rename · x close · 1-9 jump · [ ] page · q quit · ? help';
  }
  if (pendingRestores) {
    bottomTxt = sessionDeleteWs
      ? ` Delete '${path.basename(sessionDeleteWs.ws) || sessionDeleteWs.ws}'? [y] confirm · [n/esc] cancel`
      : ` Saved sessions (${pendingRestores.length}) — ↑↓ select · ⏎ resume · ^D del · esc new`;
  } else if (promptMode) {
    const label = promptMode.kind === 'role' ? 'New role: ' : 'Send to peer (role:message): ';
    bottomTxt = ' ' + bold(label) + promptMode.buffer;
  }
  if (showHelp) {
    const help = [
      ' Ctrl+B is the prefix — press it, then one key:',
      '',
      '   t +terminal   d +devin    v +devin --cloud',
      '   a +agy        r +agy-RC   c +claude   o +opencode',
      '   g cycle group   n rename   x close pane',
      '   1-9 jump to pane   [ ] flip page (panes beyond 4)',
      '   q save & quit   ? this help',
      '',
      ' Ctrl+B Ctrl+B  sends a literal ^B to the pane',
      ' Tab / Shift+Tab  switch pane · wheel scroll · Ctrl+Q quit'
    ];
    const w = Math.max(...help.map(l => l.length)) + 4;
    const h = help.length + 2;
    const r0 = Math.max(2, Math.floor((rows - h) / 2));
    const c0 = Math.max(4, Math.floor((cols - w) / 2));
    out += moveTo(r0, c0) + bg(RGB.bgTop, ' '.repeat(w));
    help.forEach((l, i) => {
      out += moveTo(r0 + 1 + i, c0) + bg(RGB.bgTop, '  ' + l + ' '.repeat(Math.max(0, w - 2 - l.length)));
    });
    out += moveTo(r0 + h - 1, c0) + bg(RGB.bgTop, ' '.repeat(w));
  }
  if (picker && pickerRect) {
    picker.lines.forEach((l, i) => {
      out += moveTo(pickerRect.r0 + i, pickerRect.c0) + l;
    });
  }
  lastPickerRect = pickerRect;
  out += moveTo(rows, 1) + (pendingRestores ? bg(RGB.blue, bold(trunc(bottomTxt, cols))) : bg(RGB.bgTop, trunc(bottomTxt, cols)));

  if (promptMode) {
    const pLen = (promptMode.kind === 'role' ? 11 : 29) + promptMode.buffer.length;
    out += moveTo(rows, Math.min(cols, pLen + 1)) + '\x1b[?25h';
  } else if (cursorTarget) {
    out += moveTo(cursorTarget.r, cursorTarget.c) + '\x1b[?25h';
  }

  process.stdout.write(out);
}

function handleMouse(str) {
  // SGR mouse: \x1b[<btn;col;rowM (may arrive batched)
  const regex = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let m;
  let handled = false;
  while ((m = regex.exec(str)) !== null) {
    handled = true;
    const btn = Number(m[1]), col = Number(m[2]), row = Number(m[3]), kind = m[4];

    if (kind === 'm') {
      dragState = null;
      continue;
    }

    // Mouse wheel up (64) / down (65) -> scroll hovered pane
    if (btn === 64 || btn === 65) {
      const box = lastGridBoxes.find(b => col >= b.c && col < b.c + b.w && row >= b.r && row < b.r + b.h)
        || lastGridBoxes.find(b => b.id === focusedId);
      if (box) {
        const term = xterms.get(box.id);
        if (term) {
          term.scrollLines(btn === 64 ? -3 : 3);
          scheduleRender();
        }
      }
      continue;
    }

    // Mouse drag while left button held (btn === 32)
    if (btn === 32 && dragState) {
      if (dragState.kind === 'resize-sidebar') {
        customSidebarW = Math.max(16, Math.min(lastLayout.cols - 24, col));
        statusBanner = ` Sidebar width: ${customSidebarW}`;
        scheduleRender();
      } else if (dragState.kind === 'resize-grid-x') {
        splitRatioX = Math.max(0.2, Math.min(0.8, (col - lastLayout.gridX) / lastLayout.gridW));
        scheduleRender();
      } else if (dragState.kind === 'resize-grid-y') {
        splitRatioY = Math.max(0.2, Math.min(0.8, (row - 2) / lastLayout.bodyH));
        scheduleRender();
      } else if (dragState.kind === 'move-pane') {
        if (Math.abs(col - dragState.startCol) > 1 || Math.abs(row - dragState.startRow) > 0) {
          dragState.moved = true;
        }
        if (dragState.moved) {
          const targetCard = col < lastLayout.sidebarW && lastSidebarCards.find(c => row >= c.rStart && row <= c.rEnd);
          const targetBox = col >= lastLayout.gridX && lastGridBoxes.find(b => col >= b.c && col < b.c + b.w && row >= b.r && row < b.r + b.h);
          const targetId = targetCard ? targetCard.id : (targetBox ? targetBox.id : null);
          if (targetId && targetId !== dragState.paneId && swapPanes(dragState.paneId, targetId)) {
            setFocused(dragState.paneId);
            statusBanner = ' Pane reordered';
            scheduleRender();
          }
        }
      }
      continue;
    }

    if (btn !== 0) continue;

    // 1. Check divider hits for resizing sections
    if (row >= 2 && row < lastLayout.rows) {
      if (Math.abs(col - lastLayout.sidebarW) <= 1) {
        dragState = { kind: 'resize-sidebar' };
        continue;
      }
      if (lastGridBoxes.length >= 2 && Math.abs(col - lastGridBoxes[1].c) <= 1) {
        dragState = { kind: 'resize-grid-x' };
        continue;
      }
      if (lastGridBoxes.length >= 3) {
        const hSplitRow = lastGridBoxes[2].r;
        const hMinCol = lastGridBoxes.length === 3 ? lastGridBoxes[1].c : lastLayout.gridX;
        if (Math.abs(row - hSplitRow) <= 1 && col >= hMinCol) {
          dragState = { kind: 'resize-grid-y' };
          continue;
        }
      }
    }

    for (const card of lastSidebarCards) {
      if (row >= card.rStart && row <= card.rEnd && col < lastLayout.sidebarW) {
        setFocused(card.id);
        dragState = { kind: 'move-pane', paneId: card.id, startCol: col, startRow: row, moved: false };
        const p = panes.get(focusedId);
        if (p) {
          p.clearAlerts();
          if (row === card.pillRow && col >= card.pillColStart && col <= card.pillColEnd) {
            const next = GROUP_ORDER[(GROUP_ORDER.indexOf(p.group) + 1) % GROUP_ORDER.length];
            p.group = next;
            statusBanner = ` [${p.role}] -> ${GROUPS[next].label}`;
            saveSessionState();
          }
        }
        scheduleRender();
        break;
      }
    }
    for (const box of lastGridBoxes) {
      if (col >= box.c && col < box.c + box.w && row >= box.r && row < box.r + box.h) {
        setFocused(box.id);
        if (row === box.r && !(col >= box.hdrGroupStart && col <= box.hdrGroupEnd)) {
          dragState = { kind: 'move-pane', paneId: box.id, startCol: col, startRow: row, moved: false };
        }
        const p = panes.get(focusedId);
        if (p) {
          p.clearAlerts();
          if (row === box.r && col >= box.hdrGroupStart && col <= box.hdrGroupEnd) {
            const next = GROUP_ORDER[(GROUP_ORDER.indexOf(p.group) + 1) % GROUP_ORDER.length];
            p.group = next;
            statusBanner = ` [${p.role}] -> ${GROUPS[next].label}`;
            saveSessionState();
          }
        }
        scheduleRender();
        break;
      }
    }
  }
  return handled;
}

// Translate a kitty-keyboard-protocol CSI-u key event back to legacy bytes for the PTY
function kittyToLegacy(code, mods) {
  const shift = mods & 1, alt = mods & 2, ctrl = mods & 4;
  const a = alt ? '\x1b' : '';
  if (ctrl) {
    if (code >= 97 && code <= 122) return a + String.fromCharCode(code - 96);
    if (code >= 64 && code <= 95) return a + String.fromCharCode(code - 64);
    if (code === 32) return a + '\x00';
    if (code >= 48 && code <= 57) return a + String.fromCharCode(code);
    if (code === 13) return a + '\r';
    if (code === 9) return a + '\t';
    if (code === 27) return a + '\x1b';
    if (code === 127) return a + '\x7f';
    return null;
  }
  if (code === 9) return shift && !alt ? '\x1b[Z' : a + '\t';
  if (code === 13) return (shift || alt) ? '\x1b\r' : '\r';
  if (code === 27) return a + '\x1b';
  if (code === 127) return a + '\x7f';
  if (shift && code >= 97 && code <= 122) code -= 32;
  if (code <= 0x10ffff) return a + String.fromCodePoint(code);
  return null;
}

function handleKeyInput(buf) {
  let str = buf.toString('utf8');
  if (str.includes('\x1b[<') && handleMouse(str)) return;

  // kitty keyboard protocol: decode CSI-u events; forward in the format the pane's app opted into, else translate to legacy bytes
  const km = str.match(/^\x1b\[(\d+)(?::\d+)?(?:;(\d+))?(?::\d+)?u/);
  if (km) {
    const rest = str.slice(km[0].length);
    if (rest) process.nextTick(() => handleKeyInput(Buffer.from(rest, 'utf8')));
    const code = +km[1];
    const mods = km[2] ? +km[2] : 1;
    const bits = mods - 1;
    const p = panes.get(focusedId);
    const deckOwned = code === 9 || ((bits & 4) && (code === 113 || code === 98)); // Tab-mods, Ctrl+Q, Ctrl+B stay deck keys
    const deckCtx = promptMode || pendingRestores || showHelp; // deck's own prompts always take legacy bytes
    if (p && p.kittyKeys && !deckOwned && !deckCtx) {
      str = km[0]; // app speaks kitty protocol (e.g. claude) — pass the raw CSI-u event
    } else if (p && p.modifyOtherKeys && (bits & 1) && !deckOwned && !deckCtx) {
      str = `\x1b[27;${mods};${code}~`; // xterm modifyOtherKeys (opencode) — Shift+Enter = CSI 27;2;13~
    } else {
      const legacy = kittyToLegacy(code, bits);
      if (legacy === null) return;
      str = legacy;
    }
  }

  // Help overlay dismisses on any key
  if (showHelp) { showHelp = false; scheduleRender(); return; }

  // Ctrl+Q exit
  if (str === '\x11') {
    cleanupAndExit();
    return;
  }

  // Saved-session picker (devin-style): ↑↓ navigate, ⏎ resume, type to filter, esc = new session
  if (pendingRestores) {
    // The registry can change under us (other deck instances, deletions) —
    // re-read from disk on every key so the list is never stale.
    pendingRestores = listSavedSessions();
    const pickNew = () => {
      pendingRestores = null;
      sessionPickIndex = 0;
      sessionSearch = '';
      sessionDeleteWs = null;
      if (panes.size === 0) {
        createPane({ role: 'Main Agent', cwd: process.cwd(), group: 'isolated', agent: 'agy' });
      }
      statusBanner = ' Fresh session started with agy.';
      scheduleRender();
    };
    const restore = (s) => {
      const count = restorePreviousSession({ savedAt: s.savedAt, panes: s.panes });
      const busy = s.panes.filter(p => p.sessionId && devinSessionLockPid(p.sessionId)).length;
      pendingRestores = null;
      sessionPickIndex = 0;
      sessionSearch = '';
      sessionDeleteWs = null;
      statusBanner = ` Session restored: ${s.workspace} (${count} panes).` +
        (busy ? ` Heads up: ${busy} devin session(s) still running elsewhere may refuse to resume.` : '');
      scheduleRender();
    };
    if (!pendingRestores.length) { pickNew(); return; }
    const q = sessionSearch.toLowerCase();
    const filtered = pendingRestores.filter(s => !q || s.workspace.toLowerCase().includes(q)).slice(0, 8);
    const total = filtered.length + 1; // row 0 = '+ New session'
    if (sessionPickIndex >= total) sessionPickIndex = 0;
    if (sessionDeleteWs) { // delete confirmation armed: [y] deletes, anything else cancels
      const armed = sessionDeleteWs;
      // Swallow keys that rode in the same input batch as the ^D that armed this —
      // without the window a fast typist confirms without ever seeing the prompt.
      if (Date.now() - armed.at < 150) { scheduleRender(); return; }
      sessionDeleteWs = null;
      if (str === 'y' || str === 'Y') {
        deleteSavedSession(armed.ws);
        pendingRestores = listSavedSessions();
        sessionPickIndex = 0;
        statusBanner = ` Session deleted: ${armed.ws}`;
        if (!pendingRestores.length) { pickNew(); return; }
      }
      scheduleRender();
      return;
    }
    if (/^\x1b\[(?:1;\d+)?A$/.test(str)) { sessionPickIndex = (sessionPickIndex + total - 1) % total; scheduleRender(); return; }
    if (/^\x1b\[(?:1;\d+)?B$/.test(str)) { sessionPickIndex = (sessionPickIndex + 1) % total; scheduleRender(); return; }
    if (str === '\r' || str === '\n') {
      if (sessionPickIndex === 0) pickNew(); else restore(filtered[sessionPickIndex - 1]);
      return;
    }
    if (str === '\x1b') { pickNew(); return; }
    if (str === '\x04' || str === '\x1b[3~') { // Ctrl+D / Del — ask before deleting
      const s = sessionPickIndex > 0 ? filtered[sessionPickIndex - 1] : null;
      if (s) { sessionDeleteWs = { ws: s.workspace, at: Date.now() }; scheduleRender(); }
      return;
    }
    if (str === '\x7f' || str === '\b') { sessionSearch = sessionSearch.slice(0, -1); sessionPickIndex = 0; scheduleRender(); return; }
    if (/^[ -~]+$/.test(str)) { sessionSearch += str; sessionPickIndex = 0; scheduleRender(); return; }
    return;
  }

  // Prompt input mode (rename / send-to-peer)
  if (promptMode) {
    if (str === '\r' || str === '\n') {
      const val = promptMode.buffer.trim();
      const target = panes.get(promptMode.targetId);
      if (val && target) {
        if (promptMode.kind === 'role') {
          target.role = val;
          statusBanner = ` Role updated: ${val}`;
        } else if (promptMode.kind === 'send') {
          const idx = val.indexOf(':');
          if (idx > 0) {
            const toTarget = val.slice(0, idx).trim();
            const text = val.slice(idx + 1).trim();
            const res = sendGroupMessage({ fromId: target.id, toTarget, text });
            statusBanner = res.ok ? ` Sent to ${res.to}` : ` ${res.error}`;
          } else {
            statusBanner = ' Format: target_role:message';
          }
        }
      }
      promptMode = null;
      scheduleRender();
      return;
    }
    if (str === '\x1b') { promptMode = null; scheduleRender(); return; }
    if (str === '\x7f' || str === '\b') { promptMode.buffer = promptMode.buffer.slice(0, -1); scheduleRender(); return; }
    if (str >= ' ') { promptMode.buffer += str; scheduleRender(); return; }
    return;
  }

  // Prefix command mode (Ctrl+B, tmux-style): the next key picks the action
  if (prefixArmed) {
    prefixArmed = false;
    const spawn = (role, opts = {}) => {
      const p = createPane({ role, cwd: process.cwd(), group: 'isolated', ...opts });
      setFocused(p.id);
    };
    const focused = panes.get(focusedId);
    switch (str) {
      case 't': spawn(`Terminal ${panes.size + 1}`); break;
      case 'd': spawn(`devin ${panes.size + 1}`, { agent: 'devin' }); break;
      case 'v': spawn(`devin-cloud ${panes.size + 1}`, { agent: 'devin-cloud' }); break;
      case 'a': spawn(`agy ${panes.size + 1}`, { agent: 'agy' }); break;
      case 'r': spawn(`agy-RC ${panes.size + 1}`, { agent: 'agy', remoteControl: true }); break;
      case 'c': spawn(`claude ${panes.size + 1}`, { agent: 'claude' }); break;
      case 'o': spawn(`opencode ${panes.size + 1}`, { agent: 'opencode' }); break;
      case 'g':
        if (focused) {
          const next = GROUP_ORDER[(GROUP_ORDER.indexOf(focused.group) + 1) % GROUP_ORDER.length];
          focused.group = next;
          statusBanner = ` [${focused.role}] -> ${GROUPS[next].label}`;
        }
        break;
      case 'n':
        if (focusedId) promptMode = { kind: 'role', buffer: '', targetId: focusedId };
        break;
      case 'x':
        if (focused) { clearTimeout(focused.idleTimer); focused.kill(); panes.delete(focused.id); saveSessionState(); events.emit('state'); }
        break;
      case 'q': cleanupAndExit(); return;
      case '?': case 'h': showHelp = true; break;
      case '[': case ']': { // flip to previous / next grid page (focus its first pane)
        const ids = Array.from(panes.keys());
        const maxPage = Math.max(0, Math.ceil(ids.length / PANES_PER_PAGE) - 1);
        const target = ids[Math.min(maxPage, Math.max(0, gridPage + (str === ']' ? 1 : -1))) * PANES_PER_PAGE];
        if (target !== undefined) setFocused(target);
        break;
      }
      case '\x02': if (focused) focused.write('\x02'); return; // Ctrl+B Ctrl+B sends a literal ^B
      default: {
        const jump = Array.from(panes.values()).find(pp => pp.num === Number(str));
        if (jump) { setFocused(jump.id); jump.clearAlerts(); }
        else if (str !== '\x1b') statusBanner = ' Unknown prefix command (Ctrl+B ? for help)';
        break;
      }
    }
    scheduleRender();
    return;
  }
  if (str === '\x02') { prefixArmed = true; scheduleRender(); return; }
  if (str === '\t' || str === '\x1b\t' || str === '\x1b[Z') { // Tab / Alt+Tab / Shift+Tab: switch focus
    const keys = Array.from(panes.keys());
    if (keys.length > 1) {
      const step = str === '\x1b[Z' ? -1 : 1;
      setFocused(keys[(keys.indexOf(focusedId) + step + keys.length) % keys.length]);
      const p = panes.get(focusedId);
      if (p) p.clearAlerts();
      scheduleRender();
    }
    return;
  }

  // Forward keystroke to focused PTY (and snap back to bottom if scrolled)
  const p = panes.get(focusedId);
  if (p) {
    const term = xterms.get(p.id);
    if (term && term.buffer.active.viewportY < term.buffer.active.baseY) {
      term.scrollToBottom();
    }
    if (str.includes('\r') || str.includes('\n')) {
      p.markCommandStart();
      p.status = 'Running';
    } else {
      p.clearAlerts();
    }
    p.write(str);
  }
}

function cleanupAndExit() {
  saveSessionState();
  unregisterInstance();
  process.stdout.write('\x1b[<u\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l');
  for (const p of panes.values()) p.kill();
  process.exit(0);
}

async function main() {
  const saved = listSavedSessions();
  pendingRestores = saved.length ? saved : null;
  await startServer(undefined, { noDefaultPane: Boolean(pendingRestores) });
  registerInstance();
  if (pendingRestores) {
    const s = pendingRestores[0];
    const names = s.panes.map(p => p.role).slice(0, 3).join(', ');
    notifyDesktop('/deck · Saved sessions found', `${saved.length} workspace session(s) — latest: ${path.basename(s.workspace) || s.workspace} (${s.panes.length} panes: ${names}). Pick in /deck.`);
  }
  setInterval(saveSessionState, 15000).unref();
  setInterval(scheduleRender, 5000).unref();
  refreshModelQuota({ force: true });
  setInterval(() => refreshModelQuota(), 45000).unref();
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleKeyInput);
  // Enable alt-screen and SGR button-event mouse tracking AFTER setRawMode(true) so libuv doesn't reset console flags on Windows
  // Also push kitty keyboard protocol flag 0b1 so Ctrl+digit arrives as distinguishable CSI-u sequences
  process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[>1u');
  setTimeout(() => process.stdout.write('\x1b[?1000h\x1b[?1002h\x1b[?1006h'), 300);
  process.stdout.on('resize', scheduleRender);
  process.on('SIGINT', cleanupAndExit);
  process.on('SIGHUP', cleanupAndExit);
  process.on('SIGTERM', cleanupAndExit);
  process.on('exit', saveSessionState);
  process.on('exit', unregisterInstance);
  render();
}

main().catch((err) => {
  cleanupAndExit();
  console.error(err);
});
