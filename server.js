const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawn } = require('child_process');
const EventEmitter = require('events');
const { WebSocketServer } = require('ws');
const events = new EventEmitter();

let pty = null;
try {
  pty = require('node-pty');
} catch {
  // fall back to child_process pipes if the node-pty addon isn't built
}

const PORT = Number(process.env.DECK_PORT || 4777);
const PUBLIC_DIR = path.join(__dirname, 'public');
const AGY_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const BRAIN_DIRS = [
  path.join(AGY_DIR, 'brain'),
  path.join(os.homedir(), '.gemini', 'antigravity', 'brain')
];
const DEVIN_TRANSCRIPTS_DIR = path.join(os.homedir(), '.local', 'share', 'devin', 'cli', 'transcripts');
function devinLocksDir() {
  return process.env.DECK_DEVIN_LOCKS_DIR || path.join(os.homedir(), '.local', 'share', 'devin', 'cli', 'session_locks');
}
const DEVIN_OSC_RE = /\](?:0|30);devin:/i;
const DEVIN_CLOUD_URL_RE = /app\.devin\.ai\/sessions\/([A-Za-z0-9-]+)/i;
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const CLAUDE_RE = /code\.claude\.com|claude code/i;
const OPENCODE_DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const OPENCODE_RE = /\bopencode\b/i;
const QUOTA_FILE = path.join(__dirname, '.deck-quota.json');
const DEVIN_CREDENTIALS_FILE = path.join(os.homedir(), '.local', 'share', 'devin', 'credentials.toml');
const CLAUDE_CREDENTIALS_FILE = path.join(os.homedir(), '.claude', '.credentials.json');
const MAX_SAVED_WORKSPACES = 25;

// Mid-task interrupt signatures in PTY output (only trusted while a command is running).
const CANCEL_RE = /(?:\^C\b|KeyboardInterrupt|interrupt(?:ed)? by user|cancel(?:led|ed) by user|SIGINT)/i;
// Idle re-check for a genuinely pending decision. Bare input chevrons (>, ›, ❯) don't count:
// an agent sitting at its input box is standby, not waiting.
const DECISION_RE = /(\[y\/n\]|\(y\/n\)|yes\/no|\bconfirm|\ballow|\bapprove|waiting for|press enter|\?\s*$)/i;
// Shell job-control lines: "[1] 12345" (launched &), "[1]+ Stopped" (Ctrl+Z), "[1]+ Done/Exit/…".
// Line-anchored: a "[n] <digits>" mention inside markdown/log text must not count.
const BG_JOB_START_RE = /^\[(\d+)\]\s*\+?\s*Stopped|^\[(\d+)\]\s+(\d{2,})/gm;
const BG_JOB_DONE_RE = /\[(\d+)\]\s*[+\-]?\s*(?:Done|Exit(?:ed)?|Killed|Terminated)/g;

function stateFile() { return process.env.DECK_STATE_FILE || path.join(__dirname, '.deck-state.json'); }
function instancesFile() { return process.env.DECK_INSTANCES_FILE || path.join(__dirname, '.deck-instances.json'); }
function workspaceKey() { return process.env.DECK_WORKSPACE || process.cwd(); }

// Workspaces the user deleted this run. Live panes keep re-saving every few
// seconds — without this tombstone a deleted session resurrects on the next tick.
const deletedWorkspaces = new Set();

function deleteSavedSession(workspace) {
  try {
    const store = readSessionsStore();
    if (!store.workspaces[workspace]) return false;
    delete store.workspaces[workspace];
    deletedWorkspaces.add(workspace);
    writeSessionsStore(store);
    return true;
  } catch {
    return false;
  }
}

function listRunningInstances() {
  try {
    if (!fs.existsSync(instancesFile())) return [];
    const data = JSON.parse(fs.readFileSync(instancesFile(), 'utf8'));
    const list = Array.isArray(data.instances) ? data.instances : [];
    const alive = list.filter(i => {
      if (!i || typeof i.pid !== 'number') return false;
      if (i.pid === process.pid) return true; // self is alive
      try { process.kill(i.pid, 0); return true; } catch { return false; }
    });
    if (alive.length !== list.length) {
      try { fs.writeFileSync(instancesFile(), JSON.stringify({ instances: alive }, null, 2)); } catch {}
    }
    return alive;
  } catch {
    return [];
  }
}

function registerInstance() {
  try {
    const instances = listRunningInstances().filter(i => i.pid !== process.pid);
    instances.push({ pid: process.pid, port: PORT, workspace: workspaceKey(), startedAt: Date.now() });
    fs.writeFileSync(instancesFile(), JSON.stringify({ instances }, null, 2));
  } catch {}
}

function unregisterInstance() {
  try {
    const instances = listRunningInstances().filter(i => i.pid !== process.pid);
    fs.writeFileSync(instancesFile(), JSON.stringify({ instances }, null, 2));
  } catch {}
}

const GROUPS = {
  isolated: { id: 'isolated', label: 'Isolated', color: '#52525b' },
  A: { id: 'A', label: 'Group A', color: '#10b981' },
  B: { id: 'B', label: 'Group B', color: '#f59e0b' },
  C: { id: 'C', label: 'Group C', color: '#a855f7' },
  D: { id: 'D', label: 'Group D', color: '#f43f5e' }
};

const panes = new Map();
const clients = new Set();
const commLog = [];
let nextNum = 1;

function slugify(str) {
  return String(str || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function getGitBranch(cwd) {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 800 })
      .toString().trim();
  } catch {
    return '';
  }
}

function stripAnsi(str) {
  return String(str || '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(\x07|\x1B\\)/g, '')
    .replace(/[\r\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

function detectAttention(cleanText) {
  const lines = cleanText.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const last = lines[lines.length - 1];
  // DECISION_RE terms plus the bare-chevron prompt the idle re-check excludes.
  const waits = DECISION_RE.test(last) || />\s*$/.test(last);
  return { lastLine: last.slice(0, 140), needsAttention: waits };
}

function isShellPromptLine(line) {
  if (process.platform === 'win32') return /^[A-Z]:\\.*>$/i.test(line);
  // POSIX bare prompts: "[user@host ~]$", "user@host:~$", "[~]>", "dir ❯", etc.
  // A bare ">" is NOT excluded so agy-style input prompts still flag attention.
  return /[\$#%❯»›]\s*$/.test(line) || /^[\w@:.\-\/\[\]()~ ]+>\s*$/.test(line);
}

// Cached 10s — this reads up to 8 transcript files and runs inside
// broadcastState(), which fires on every PTY output chunk.
let agySubScan = { at: 0, results: [] };
function scanAntigravitySubagents() {
  const now = Date.now();
  if (now - agySubScan.at < 10000) return agySubScan.results;
  agySubScan.at = now;
  const brainDir = path.join(AGY_DIR, 'brain');
  const results = [];
  if (!fs.existsSync(brainDir)) { agySubScan.results = results; return results; }
  try {
    const convs = fs.readdirSync(brainDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        const tPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        let mtime = 0;
        try { mtime = fs.statSync(tPath).mtimeMs; } catch {}
        return { id: d.name, tPath, mtime };
      })
      .filter(c => c.mtime > 0)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 8);

    for (const c of convs) {
      const content = fs.readFileSync(c.tPath, 'utf8');
      const subagents = [];
      const regex = /"invoke_subagent"[^}]*"Role"\s*:\s*"([^"]+)"/g;
      let m;
      while ((m = regex.exec(content)) !== null) {
        if (!subagents.includes(m[1])) subagents.push(m[1]);
      }
      results.push({ conversationId: c.id, mtime: c.mtime, subagents: subagents.slice(-5) });
    }
  } catch {}
  agySubScan.results = results;
  return results;
}

const usageFileCache = new Map();
let cachedUsageResult = null;
let lastUsageScanAt = 0;

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(num);
}

function formatModelName(rawModel) {
  const id = String(rawModel || '').trim();
  if (!id) return { label: 'Unknown', family: 'other' };
  const tierMap = { low: 'L', medium: 'M', high: 'H', xhigh: 'XH' };
  let family = 'other';
  if (/hydrogen/i.test(id)) family = 'hydrogen';
  else if (/carbon/i.test(id)) family = 'carbon';
  else if (/argon/i.test(id)) family = 'argon';
  else if (/neon/i.test(id)) family = 'neon';
  else if (/claude|sonnet|opus/i.test(id)) family = 'claude';
  else if (/flash/i.test(id)) family = 'flash';

  const g4 = id.match(/^gemini-4-([a-z]+)-(low|medium|high|xhigh)$/i);
  if (g4) {
    const name = g4[1].charAt(0).toUpperCase() + g4[1].slice(1);
    return { label: `G4 ${name} (${tierMap[g4[2].toLowerCase()]})`, family };
  }
  const gFlash = id.match(/^gemini-([\d.]+)-flash-(low|medium|high|xhigh)$/i);
  if (gFlash) {
    return { label: `G${gFlash[1]} Flash (${tierMap[gFlash[2].toLowerCase()]})`, family: 'flash' };
  }
  const claude = id.match(/^claude-(opus|sonnet)-(\d+)-(\d+)-(low|medium|high)$/i);
  if (claude) {
    const name = claude[1].charAt(0).toUpperCase() + claude[1].slice(1);
    return { label: `${name} ${claude[2]}.${claude[3]} (${tierMap[claude[4].toLowerCase()]})`, family: 'claude' };
  }
  if (/orchestrator/i.test(id)) {
    const sub = id.match(/orchestrator-([a-z]+)/i);
    return { label: sub ? `Orch (${sub[1].charAt(0).toUpperCase() + sub[1].slice(1)})` : 'Orchestrator', family };
  }
  return { label: id.replace(/^gemini-/i, 'G-').slice(0, 20), family };
}

function buildUsageSummary(totalsMap) {
  let totalIn = 0, totalOut = 0, totalCache = 0, totalTurns = 0;
  const models = [];
  for (const [id, s] of totalsMap.entries()) {
    const activeTokens = s.in + s.out;
    totalIn += s.in;
    totalOut += s.out;
    totalCache += s.cache;
    totalTurns += s.turns;
    const { label, family } = formatModelName(id);
    models.push({
      id,
      label,
      family,
      turns: s.turns,
      inputTokens: s.in,
      outputTokens: s.out,
      cacheTokens: s.cache,
      activeTokens,
      totalTokens: activeTokens + s.cache
    });
  }
  models.sort((a, b) => b.activeTokens - a.activeTokens || b.turns - a.turns);
  const maxActive = models.length ? Math.max(1, models[0].activeTokens) : 1;
  for (const m of models) m.share = Math.min(1, m.activeTokens / maxActive);
  return { totalIn, totalOut, totalCache, totalActive: totalIn + totalOut, totalTurns, models };
}

function addUsageBucket(map, model, stats) {
  const cur = map.get(model) || { turns: 0, in: 0, out: 0, cache: 0 };
  cur.turns += stats.turns;
  cur.in += stats.in;
  cur.out += stats.out;
  cur.cache += stats.cache;
  map.set(model, cur);
}

function scanModelUsage(opts = {}) {
  const now = Date.now();
  const customDirs = Array.isArray(opts.brainDirs) ? opts.brainDirs : null;
  if (!customDirs && !opts.force && cachedUsageResult && now - lastUsageScanAt < 5000) {
    return cachedUsageResult;
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const todayStartMs = opts.sinceMs !== undefined ? opts.sinceMs : startOfDay.getTime();
  const weekStartMs = opts.weekSinceMs !== undefined ? opts.weekSinceMs : (now - 7 * 86400000);
  const dayKey = `${startOfDay.getFullYear()}-${startOfDay.getMonth()}-${startOfDay.getDate()}`;
  const dirs = customDirs || BRAIN_DIRS;
  const todayTotals = new Map();
  const weekTotals = new Map();

  for (const brainDir of dirs) {
    if (!fs.existsSync(brainDir)) continue;
    let convDirs = [];
    try { convDirs = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { continue; }

    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const tPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(tPath).mtimeMs; } catch { continue; }
      if (mtimeMs < weekStartMs) continue;

      let fileSummary = !customDirs ? usageFileCache.get(tPath) : null;
      if (!fileSummary || fileSummary.mtimeMs !== mtimeMs || fileSummary.dayKey !== dayKey) {
        const todayPerModel = {};
        const weekPerModel = {};
        try {
          const lines = fs.readFileSync(tPath, 'utf8').split('\n');
          for (const line of lines) {
            if (!line.includes('"model"')) continue;
            let entry;
            try { entry = JSON.parse(line); } catch { continue; }
            if (!entry || !entry.model) continue;
            const ts = entry.created_at ? Date.parse(entry.created_at) : mtimeMs;
            if (!Number.isNaN(ts) && ts < weekStartMs) continue;

            const m = entry.model;
            const add = (target) => {
              if (!target[m]) target[m] = { turns: 0, in: 0, out: 0, cache: 0 };
              target[m].turns += 1;
              target[m].in += Number(entry.input_tokens || 0);
              target[m].out += Number(entry.output_tokens || 0);
              target[m].cache += Number(entry.cache_read_tokens || 0);
            };
            add(weekPerModel);
            if (Number.isNaN(ts) || ts >= todayStartMs) add(todayPerModel);
          }
        } catch { continue; }
        fileSummary = { mtimeMs, dayKey, todayPerModel, weekPerModel };
        if (!customDirs) usageFileCache.set(tPath, fileSummary);
      }

      for (const [m, s] of Object.entries(fileSummary.todayPerModel)) addUsageBucket(todayTotals, m, s);
      for (const [m, s] of Object.entries(fileSummary.weekPerModel)) addUsageBucket(weekTotals, m, s);
    }
  }

  const todaySummary = buildUsageSummary(todayTotals);
  const weekSummary = buildUsageSummary(weekTotals);
  const res = { ...todaySummary, week: weekSummary };
  if (!customDirs) {
    cachedUsageResult = res;
    lastUsageScanAt = now;
  }
  return res;
}

// Per-pane token usage, parsed from the session transcript bound to each pane
// and cached by transcript mtime so serializePane stays cheap on broadcasts.
const paneUsageCache = new Map(); // paneId -> { key, stamp, usage }
const OPENCODE_USAGE_REFRESH_MS = 4000;

function paneTranscriptPath(pane) {
  if (!pane.sessionId) return null;
  if (pane.agent === 'agy') {
    for (const brainDir of BRAIN_DIRS) {
      const t = path.join(brainDir, pane.sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(t)) return t;
    }
  } else if (pane.agent === 'devin' || pane.agent === 'devin-cloud') {
    const t = path.join(DEVIN_TRANSCRIPTS_DIR, `${pane.sessionId}.json`);
    if (fs.existsSync(t)) return t;
  } else if (pane.agent === 'claude') {
    const t = path.join(CLAUDE_PROJECTS_DIR, claudeDirSlug(pane.cwd), `${pane.sessionId}.jsonl`);
    if (fs.existsSync(t)) return t;
  }
  return null;
}

function readAgyUsage(tPath) {
  const u = { in: 0, out: 0, cache: 0, turns: 0 };
  try {
    for (const line of fs.readFileSync(tPath, 'utf8').split('\n')) {
      if (!line.includes('"model"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || !e.model) continue;
      u.turns += 1;
      u.in += Number(e.input_tokens || 0);
      u.out += Number(e.output_tokens || 0);
      u.cache += Number(e.cache_read_tokens || 0);
    }
  } catch { return null; }
  return u.turns ? u : null;
}

function readDevinUsage(tPath) {
  try {
    const d = JSON.parse(fs.readFileSync(tPath, 'utf8'));
    const fm = d && d.final_metrics;
    if (fm) {
      return {
        in: Number(fm.total_prompt_tokens || 0),
        out: Number(fm.total_completion_tokens || 0),
        cache: Number(fm.total_cached_tokens || 0),
        turns: Number(fm.total_steps || 0)
      };
    }
    const u = { in: 0, out: 0, cache: 0, turns: 0 };
    for (const s of d.steps || []) {
      if (!s.metrics) continue;
      u.turns += 1;
      u.in += Number(s.metrics.prompt_tokens || 0);
      u.out += Number(s.metrics.completion_tokens || 0);
    }
    return u.turns ? u : null;
  } catch { return null; }
}

function readClaudeUsage(tPath) {
  const u = { in: 0, out: 0, cache: 0, turns: 0 };
  try {
    for (const line of fs.readFileSync(tPath, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const us = e && e.message && e.message.usage;
      if (!us) continue;
      u.turns += 1;
      u.in += Number(us.input_tokens || 0) + Number(us.cache_creation_input_tokens || 0);
      u.out += Number(us.output_tokens || 0);
      u.cache += Number(us.cache_read_input_tokens || 0);
    }
  } catch { return null; }
  return u.turns ? u : null;
}

// execSync('sqlite3 …') every 4s per opencode pane when the binary is missing
// would be pure waste — probe once and remember.
let sqlite3Available = null;
function hasSqlite3() {
  if (sqlite3Available === null) {
    try { execSync('command -v sqlite3', { stdio: 'ignore' }); sqlite3Available = true; }
    catch { sqlite3Available = false; }
  }
  return sqlite3Available;
}

function readOpencodeUsage(sessionId) {
  if (!hasSqlite3()) return null;
  try {
    const sid = String(sessionId).replace(/'/g, "''");
    const out = execSync(
      `sqlite3 "file:${OPENCODE_DB}?mode=ro" "SELECT data FROM message WHERE session_id = '${sid}' AND data LIKE '%"tokens"%'"`,
      { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
    ).toString();
    const u = { in: 0, out: 0, cache: 0, turns: 0 };
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      const t = d && d.tokens;
      if (!t) continue;
      u.turns += 1;
      u.in += Number(t.input || 0);
      u.out += Number(t.output || 0) + Number(t.reasoning || 0);
      u.cache += Number(t.cache && t.cache.read || 0) + Number(t.cache && t.cache.write || 0);
    }
    return u.turns ? u : null;
  } catch { return null; }
}

function paneUsage(pane) {
  if (!pane.sessionId) return null;
  const now = Date.now();
  const cached = paneUsageCache.get(pane.id);

  if (pane.agent === 'opencode') {
    if (!fs.existsSync(OPENCODE_DB)) return null;
    if (cached && cached.key === pane.sessionId && now - cached.stamp < OPENCODE_USAGE_REFRESH_MS) return cached.usage;
    const usage = readOpencodeUsage(pane.sessionId);
    paneUsageCache.set(pane.id, { key: pane.sessionId, stamp: now, usage });
    return usage;
  }

  const tPath = paneTranscriptPath(pane);
  if (!tPath) return null;
  let mtime = 0;
  try { mtime = fs.statSync(tPath).mtimeMs; } catch { return null; }
  if (cached && cached.key === tPath && cached.stamp === mtime) return cached.usage;
  const usage = pane.agent === 'agy' ? readAgyUsage(tPath)
    : pane.agent === 'claude' ? readClaudeUsage(tPath)
    : readDevinUsage(tPath);
  paneUsageCache.set(pane.id, { key: tPath, stamp: mtime, usage });
  return usage;
}

let cachedQuotaState = null;
let lastQuotaFetchAt = 0;
let quotaFetchInFlight = false;
let lastEndpointScanAt = 0;
let discoveredEndpoint = null;

// agy exports ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN into the
// environment of the processes it spawns — the pane's parent shell never sees
// them, so scan /proc for any local process that carries the pair.
function discoverAgyQuotaEndpoint() {
  const now = Date.now();
  if (now - lastEndpointScanAt < 15000) return discoveredEndpoint;
  lastEndpointScanAt = now;
  discoveredEndpoint = null;
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      let env;
      try { env = fs.readFileSync(`/proc/${d}/environ`, 'latin1'); } catch { continue; }
      if (!env.includes('ANTIGRAVITY_LS_ADDRESS')) continue;
      const pick = (k) => {
        const m = env.match(new RegExp(`(?:^|\\x00)${k}=([^\\x00]*)`));
        return m ? m[1] : '';
      };
      const lsAddress = pick('ANTIGRAVITY_LS_ADDRESS');
      const csrfToken = pick('ANTIGRAVITY_CSRF_TOKEN');
      if (lsAddress && csrfToken) {
        discoveredEndpoint = { lsAddress, csrfToken };
        saveQuotaEndpoint(lsAddress, csrfToken);
        return discoveredEndpoint;
      }
    }
  } catch {}
  return null;
}

function formatResetEta(isoStr) {
  if (!isoStr) return '';
  const diffMs = Date.parse(isoStr) - Date.now();
  if (Number.isNaN(diffMs) || diffMs <= 0) return 'now';
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hrs = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d${hrs}h`;
  if (hrs > 0) return `${hrs}h${mins}m`;
  return `${mins}m`;
}

function summarizeQuotaPayload(payload) {
  const us = payload && payload.userStatus;
  if (!us) return null;
  const planName = us.planStatus?.planInfo?.planName || '';
  const promptCredits = us.planStatus?.availablePromptCredits ?? null;
  const flowCredits = us.planStatus?.availableFlowCredits ?? null;
  const cfgs = us.cascadeModelConfigData?.clientModelConfigs || [];

  const buckets = new Map();
  for (const c of cfgs) {
    const q = c.quotaInfo;
    if (!q || typeof q.remainingFraction !== 'number') continue;
    const label = String(c.label || '');
    let groupName = 'Other';
    let family = 'other';
    if (/^Gemini 4|^Gemini [\d.]+ Flash|^Orchestrator/i.test(label)) {
      groupName = 'Gemini 4 / Flash';
      family = 'hydrogen';
    } else if (/^Claude|^GPT/i.test(label)) {
      groupName = 'Claude / GPT';
      family = 'claude';
    } else {
      groupName = label.split('(')[0].trim().slice(0, 18) || 'Other';
    }
    const existing = buckets.get(groupName);
    if (!existing || q.remainingFraction < existing.remainingFraction) {
      buckets.set(groupName, {
        label: groupName,
        source: 'Antigravity',
        family,
        remainingFraction: q.remainingFraction,
        remainingPct: Math.max(0, Math.min(100, Math.round(q.remainingFraction * 100))),
        resetTime: q.resetTime || null
      });
    }
  }

  return {
    planName,
    promptCredits,
    flowCredits,
    updatedAt: Date.now(),
    pools: Array.from(buckets.values())
  };
}

function loadSavedQuotaCache() {
  if (cachedQuotaState) return cachedQuotaState;
  try {
    if (fs.existsSync(QUOTA_FILE)) {
      const data = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
      if (data && data.summary) cachedQuotaState = data.summary;
      return data;
    }
  } catch {}
  return null;
}

function saveQuotaEndpoint(lsAddress, csrfToken, summary) {
  if (!lsAddress || !csrfToken) return;
  try {
    const prev = loadSavedQuotaCache() || {};
    const next = {
      lsAddress,
      csrfToken,
      summary: summary || prev.summary || cachedQuotaState || null
    };
    fs.writeFileSync(QUOTA_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch {}
}

// resolves { status, json } and never throws — a dead endpoint yields status 0.
function requestJson(method, urlStr, headers, body, timeoutMs = 3000) {
  return new Promise((resolve) => {
    try {
      const transport = urlStr.startsWith('https') ? https : http;
      // Connect servers reject chunked bodies — always send a Content-Length.
      const hdrs = body != null ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers;
      const req = transport.request(urlStr, { method, timeout: timeoutMs, headers: hdrs }, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode || 0, json: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode || 0, json: null }); }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null }); });
      req.on('error', () => resolve({ status: 0, json: null }));
      req.on('response', (res) => res.on('error', () => resolve({ status: 0, json: null })));
      if (body != null) req.write(body);
      req.end();
    } catch { resolve({ status: 0, json: null }); }
  });
}

function fetchAgyQuota(lsAddress, csrfToken) {
  return requestJson('POST', `http://${lsAddress}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-codeium-csrf-token': csrfToken,
    'x-antigravity-csrf-token': csrfToken
  }, '{}').then(({ status, json }) => status === 200 && json ? summarizeQuotaPayload(json) : null);
}

function readDevinCredentials() {
  try {
    const raw = fs.readFileSync(DEVIN_CREDENTIALS_FILE, 'utf8');
    const apiKey = (raw.match(/^windsurf_api_key\s*=\s*["']?([^"'\n]+)/m) || [])[1]?.trim();
    const apiUrl = ((raw.match(/^api_server_url\s*=\s*["']?([^"'\n]+)/m) || [])[1] || '').trim() || 'https://server.codeium.com';
    return apiKey ? { apiKey, apiUrl } : null;
  } catch { return null; }
}

// devin shares the Codeium user-status proto over SeatManagementService; CLI
// accounts get daily/weekly quota percents rather than per-model configs.
function summarizeDevinQuota(payload) {
  const us = payload && payload.userStatus;
  if (!us) return null;
  const ps = us.planStatus || {};
  const pi = ps.planInfo || {};
  const pools = [];
  const addPool = (scope, pct, resetUnix) => {
    if (typeof pct !== 'number' || pct < 0) return;
    pools.push({
      label: 'Devin', source: 'devin', scope, family: 'other',
      remainingFraction: pct / 100,
      remainingPct: Math.max(0, Math.min(100, Math.round(pct))),
      resetTime: resetUnix ? new Date(resetUnix * 1000).toISOString() : null
    });
  };
  addPool('day', ps.dailyQuotaRemainingPercent, ps.dailyQuotaResetAtUnix);
  if (!pi.hideWeeklyQuota) addPool('Wk', ps.weeklyQuotaRemainingPercent, ps.weeklyQuotaResetAtUnix);
  const credits = (v) => (typeof v === 'number' && v >= 0 ? v : null);
  return {
    planName: pi.planName || '',
    promptCredits: credits(ps.availablePromptCredits),
    flowCredits: credits(ps.availableFlowCredits),
    pools
  };
}

function fetchDevinQuota() {
  const creds = readDevinCredentials();
  if (!creds) return Promise.resolve(null);
  const body = JSON.stringify({ metadata: {
    ideName: 'devin', ideVersion: '3000.18.2', extensionVersion: '3000.18.2',
    requestId: '1', apiKey: creds.apiKey
  }});
  const attempt = () => requestJson('POST', `${creds.apiUrl}/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'Authorization': `Bearer ${creds.apiKey}`,
    // The gateway 500s on plain node clients — a UA string keeps it happy.
    'User-Agent': 'connect-es/1.7.0'
  }, body);
  // The endpoint is load-balanced and flaky — identical requests 200 or 500 at
  // random, so retry once on failure.
  return attempt().then(r => r.status === 200 ? r : new Promise(res => setTimeout(res, 400)).then(attempt))
    .then(({ status, json }) => {
      if (process.env.DECK_DEBUG_QUOTA) console.error(`[quota] devin status=${status} keys=${json ? Object.keys(json).join(',') : 'none'}`);
      return status === 200 && json ? summarizeDevinQuota(json) : null;
    });
}

function readClaudeOauthToken() {
  try {
    const d = JSON.parse(fs.readFileSync(CLAUDE_CREDENTIALS_FILE, 'utf8'));
    return (d.claudeAiOauth && d.claudeAiOauth.accessToken) || null;
  } catch { return null; }
}

// Claude Code OAuth users get 5h/weekly utilization from the oauth endpoint;
// API-key accounts have no rate-limit buckets and are skipped (null token).
function summarizeClaudeQuota(payload) {
  const pools = [];
  const addPool = (scope, bucket) => {
    const u = bucket && typeof bucket.utilization === 'number' ? bucket.utilization : null;
    if (u == null) return;
    const remaining = Math.max(0, 1 - u);
    pools.push({
      label: 'Claude', source: 'claude', scope, family: 'claude',
      remainingFraction: remaining,
      remainingPct: Math.round(remaining * 100),
      resetTime: bucket.resets_at || null
    });
  };
  addPool('5h', payload.five_hour);
  addPool('Wk', payload.seven_day);
  return pools.length ? { pools } : null;
}

function fetchClaudeQuota() {
  const token = readClaudeOauthToken();
  if (!token) return Promise.resolve(null);
  return requestJson('GET', 'https://api.anthropic.com/api/oauth/usage', {
    'Authorization': `Bearer ${token}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'Content-Type': 'application/json'
  }, null).then(({ status, json }) => status === 200 && json ? summarizeClaudeQuota(json) : null);
}

function refreshModelQuota(opts = {}) {
  const now = Date.now();
  if (!opts.force && quotaFetchInFlight) return Promise.resolve(cachedQuotaState);
  if (!opts.force && cachedQuotaState && now - lastQuotaFetchAt < 45000) {
    return Promise.resolve(cachedQuotaState);
  }

  const saved = loadSavedQuotaCache();
  const discovered = discoverAgyQuotaEndpoint();
  const lsAddress = opts.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || discovered?.lsAddress || saved?.lsAddress;
  const csrfToken = opts.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || discovered?.csrfToken || saved?.csrfToken;

  const jobs = [];
  if (lsAddress && csrfToken) jobs.push(fetchAgyQuota(lsAddress, csrfToken));
  jobs.push(fetchDevinQuota());
  jobs.push(fetchClaudeQuota());
  if (!jobs.length) return Promise.resolve(cachedQuotaState);

  quotaFetchInFlight = true;
  lastQuotaFetchAt = now;

  return Promise.all(jobs).then((summaries) => {
    quotaFetchInFlight = false;
    const pools = [];
    let planName = '', promptCredits = null, flowCredits = null;
    for (const s of summaries) {
      if (!s) continue;
      pools.push(...s.pools);
      if (!planName && s.planName) planName = s.planName;
      if (promptCredits == null && s.promptCredits != null) promptCredits = s.promptCredits;
      if (flowCredits == null && s.flowCredits != null) flowCredits = s.flowCredits;
    }
    if (pools.length) {
      cachedQuotaState = { planName, promptCredits, flowCredits, updatedAt: Date.now(), pools };
      if (lsAddress && csrfToken) saveQuotaEndpoint(lsAddress, csrfToken, cachedQuotaState);
      broadcastState();
    }
    return cachedQuotaState;
  }).catch(() => {
    quotaFetchInFlight = false;
    return cachedQuotaState;
  });
}

function getModelQuota() {
  if (!cachedQuotaState) loadSavedQuotaCache();
  return cachedQuotaState;
}

function debugLog(...args) {
  if (process.env.DECK_DEBUG || process.env.DECK_DEBUG_QUOTA) console.error('[deck]', ...args);
}

const IS_WIN = process.platform === 'win32';

const AGY_LOGO_PATH = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs', 'Antigravity IDE', 'resources', 'app', 'extensions', 'agy', 'img', 'logo.png'
);

const NOTIFY_SCRIPT = path.join(__dirname, 'notify.ps1');
const AI_NOTIFY = process.env.DECK_NOTIFY_BIN || 'ai-notify';

function notifyDesktop(summary, message, kind = 'done') {
  if (process.env.DECK_NO_NOTIFY === '1') return;
  const safeSummary = String(summary || 'Task finished').slice(0, 80);
  const safeMsg = String(message || '').slice(0, 140);
  try {
    if (IS_WIN) {
      const logoArg = fs.existsSync(AGY_LOGO_PATH) ? AGY_LOGO_PATH : '';
      const cp = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', NOTIFY_SCRIPT,
        '-Title', 'Antigravity',
        '-Summary', safeSummary,
        '-Detail', safeMsg,
        '-LogoPath', logoArg,
        '-Kind', kind === 'waiting' ? 'waiting' : 'done'
      ], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      cp.on('error', () => {});
      cp.unref();
      return;
    }
    const cp = spawn(AI_NOTIFY, ['deck', 'notification'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore']
    });
    cp.on('error', () => {});
    cp.stdin.end(JSON.stringify({
      cwd: process.cwd(),
      title: safeSummary,
      message: safeMsg
    }));
    cp.unref();
  } catch {}
}

function serializePane(p) {
  return {
    id: p.id,
    num: p.num,
    role: p.role,
    slug: slugify(p.role),
    cwd: p.cwd,
    branch: p.branch,
    group: GROUPS[p.group] ? p.group : 'isolated',
    groupMeta: GROUPS[p.group] || GROUPS.isolated,
    status: p.status,
    attention: p.attention,
    done: Boolean(p.done),
    remoteControl: p.remoteControl,
    agent: p.agent || 'shell',
    lastLine: p.lastLine,
    subagents: p.subagents,
    usage: paneUsage(p),
    outputBytes: p.outputBytes,
    bgJobs: Array.from(p.bgJobs || []),
    queueLength: p.queue.length,
    createdAt: p.createdAt
  };
}

function broadcast(msg) {
  events.emit(msg.type, msg);
  const data = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(data);
  }
}

// True when the file's first bytes mention the pane's cwd — used to bind a session
// transcript to the pane that actually spawned it, so a pane never claims a
// transcript that belongs to a different workspace.
function fileHeadMentionsCwd(filePath, cwd, maxBytes = 262144) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = fs.readSync(fd, buf, 0, maxBytes, 0);
      const head = buf.slice(0, n).toString('utf8');
      const esc = cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(esc + '(?:\\s*\\(cwd\\)|[^\\w/.\\-]|$)').test(head);
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function detectAgySessionId(pane) {
  const brainDir = path.join(AGY_DIR, 'brain');
  if (!fs.existsSync(brainDir)) return null;
  const used = usedSessionIds('agy');
  try {
    const candidates = fs.readdirSync(brainDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !used.has(d.name))
      .map(d => {
        const dirPath = path.join(brainDir, d.name);
        const tPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
        let mtime = 0, dirMtime = 0;
        try { mtime = fs.statSync(tPath).mtimeMs; } catch {}
        try { dirMtime = fs.statSync(dirPath).mtimeMs; } catch {}
        if (!mtime) mtime = dirMtime;
        return { id: d.name, mtime, dirMtime, tPath };
      })
      .sort((a, b) => b.mtime - a.mtime);
    const inWindow = candidates.filter(c => c.mtime >= pane.createdAt - 2000);
    const own = inWindow.find(c => fileHeadMentionsCwd(c.tPath, pane.cwd))
      || candidates.find(c => fileHeadMentionsCwd(c.tPath, pane.cwd))
      // A conversation dir born with this pane can only be its own — bind it so
      // the usage tag works before the transcript mentions cwd. Older dirs are
      // foreign sessions; never guess between them.
      || (inWindow.filter(c => c.dirMtime >= pane.createdAt - 2000).length === 1
          ? inWindow.find(c => c.dirMtime >= pane.createdAt - 2000)
          : null);
    if (own) return own.id;
  } catch {}
  return null;
}

// pid -> ppid map of the whole process table; one /proc sweep lets any number
// of ancestry checks run in memory instead of walking files per lock.
function procPpidMap() {
  const map = new Map();
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        if (close === -1) continue;
        const ppid = Number(stat.slice(close + 1).trim().split(' ')[1]);
        if (ppid) map.set(Number(d), ppid);
      } catch {}
    }
  } catch {}
  return map;
}

// Walks the /proc ppid chain: true when `pid` descends from `ancestorPid`.
// Proves which pane's shell spawned a given agent process.
function isDescendantPid(pid, ancestorPid, ppids) {
  const map = ppids || procPpidMap();
  let cur = Number(pid);
  const target = Number(ancestorPid);
  if (!cur || !target) return false;
  for (let hops = 0; hops < 64 && cur > 1; hops++) {
    if (cur === target) return true;
    const ppid = map.get(cur);
    if (!ppid || ppid === cur) return false;
    cur = ppid;
  }
  return false;
}

let devinProcScan = { at: 0, dir: '', locks: new Map(), ppids: new Map() };
// pid -> sessionId for every devin session lock, plus a fresh process table;
// memoized briefly so a save touching several panes scans once, not per pane.
function devinProcScanData() {
  const now = Date.now();
  const dir = devinLocksDir();
  if (devinProcScan.dir === dir && now - devinProcScan.at < 1000) return devinProcScan;
  const locks = new Map();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.lock')) continue;
      const pid = Number(fs.readFileSync(path.join(dir, f), 'utf8').trim());
      if (pid) locks.set(pid, f.slice(0, -5));
    }
  } catch {}
  devinProcScan = { at: now, dir, locks, ppids: procPpidMap() };
  return devinProcScan;
}

// Live pid holding a devin session's lock, or 0 when the session isn't running.
// devin keeps session_locks/<id>.lock files containing the frontend's pid.
function devinSessionLockPid(sessionId) {
  try {
    const pid = Number(fs.readFileSync(path.join(devinLocksDir(), `${sessionId}.lock`), 'utf8').trim());
    if (pid) { try { process.kill(pid, 0); return pid; } catch {} }
  } catch {}
  return 0;
}

function detectDevinSessionId(pane) {
  // Exact binding: the lock's pid descends from this pane's shell only when this
  // pane actually owns that devin session — no guessing between sibling panes.
  const shellPid = pane.proc && pane.proc.pid;
  if (shellPid && fs.existsSync(devinLocksDir())) {
    const { locks, ppids } = devinProcScanData();
    for (const [lockPid, id] of locks) {
      if (isDescendantPid(lockPid, shellPid, ppids)) return id;
    }
    // /proc works → a miss means no devin runs in this pane; never fall back to
    // a transcript guess or we re-introduce the wrong-session bug.
    if (ppids.size) return null;
  }
  if (!fs.existsSync(DEVIN_TRANSCRIPTS_DIR)) return null;
  const used = usedSessionIds('devin');
  try {
    const candidates = fs.readdirSync(DEVIN_TRANSCRIPTS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const tPath = path.join(DEVIN_TRANSCRIPTS_DIR, f);
        let mtime = 0, birth = 0;
        try { const st = fs.statSync(tPath); mtime = st.mtimeMs; birth = st.birthtimeMs; } catch {}
        return { id: f.slice(0, -5), mtime, birth, tPath };
      })
      .filter(c => !used.has(c.id))
      .sort((a, b) => b.mtime - a.mtime);
    // Prefer transcripts that name this pane's cwd (devin embeds
    // "Current workspace directories: <path> (cwd)" in the system step). The mtime
    // window ranks, it does not exclude — a transcript naming this cwd is never a
    // foreign workspace's session. A sole transcript born after the pane spawned
    // is unambiguous too (birthtime keeps old-but-active sessions out).
    const inWindow = candidates.filter(c => c.mtime >= pane.createdAt - 2000);
    const own = inWindow.find(c => fileHeadMentionsCwd(c.tPath, pane.cwd))
      || candidates.find(c => fileHeadMentionsCwd(c.tPath, pane.cwd))
      || (inWindow.filter(c => c.birth >= pane.createdAt - 2000).length === 1
          ? inWindow.find(c => c.birth >= pane.createdAt - 2000)
          : null);
    if (own) return own.id;
  } catch {}
  return null;
}

// claude stores project transcripts under a slug of the cwd — every
// non-alphanumeric char becomes a dash ("/a/b.c" → "-a-b-c").
function claudeDirSlug(cwd) { return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'); }

function detectClaudeSessionId(pane) {
  const projDir = path.join(CLAUDE_PROJECTS_DIR, claudeDirSlug(pane.cwd));
  if (!fs.existsSync(projDir)) return null;
  const used = usedSessionIds('claude');
  try {
    const candidates = fs.readdirSync(projDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => {
        let mtime = 0;
        try { mtime = fs.statSync(path.join(projDir, f)).mtimeMs; } catch {}
        return { id: f.slice(0, -6), mtime };
      })
      .filter(c => c.mtime >= pane.createdAt - 2000 && !used.has(c.id))
      .sort((a, b) => b.mtime - a.mtime);
    if (candidates.length) return candidates[0].id;
  } catch {}
  return null;
}

function detectDevinCloudSessionId(pane) {
  const matches = pane.buffer.match(/app\.devin\.ai\/sessions\/[A-Za-z0-9-]+/gi);
  return matches ? matches[matches.length - 1].split('/').pop() : null;
}

function detectOpencodeSessionId(pane) {
  if (!hasSqlite3() || !fs.existsSync(OPENCODE_DB)) return null;
  const used = usedSessionIds('opencode');
  try {
    const dir = pane.cwd.replace(/'/g, "''");
    const out = execSync(
      `sqlite3 "file:${OPENCODE_DB}?mode=ro" "SELECT id FROM session WHERE directory = '${dir}' AND time_updated >= ${pane.createdAt - 2000} ORDER BY time_updated DESC LIMIT 5"`,
      { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
    ).toString().trim();
    for (const id of out.split('\n').map(s => s.trim()).filter(Boolean)) {
      if (!used.has(id)) return id;
    }
  } catch {}
  return null;
}

function usedSessionIds(agentName) {
  return new Set(Array.from(panes.values())
    .filter(p => p.agent === agentName && p.sessionId)
    .map(p => p.sessionId));
}

const AGENTS = {
  agy: {
    label: 'agy',
    detect: (raw, clean) => /Antigravity CLI/i.test(clean),
    sessionId: detectAgySessionId,
    startCmd: (pane, opts) => `agy${opts.sessionId ? ` --conversation ${opts.sessionId}` : (opts.continueSession ? ' --continue' : '')}${pane.remoteControl ? ' --remote-control' : ''}`
  },
  devin: {
    label: 'devin',
    detect: (raw) => DEVIN_OSC_RE.test(raw),
    sessionId: detectDevinSessionId,
    startCmd: (pane, opts) => `devin${opts.sessionId ? ` --resume ${opts.sessionId}` : (opts.continueSession ? ' --continue' : '')}`
  },
  'devin-cloud': {
    label: 'devin-cloud',
    detect: (raw) => DEVIN_CLOUD_URL_RE.test(raw),
    sessionId: detectDevinCloudSessionId,
    startCmd: (pane, opts) => `devin --cloud${opts.sessionId ? ` -r ${opts.sessionId}` : (opts.continueSession ? ' -r' : '')}`
  },
  claude: {
    label: 'claude',
    detect: (raw) => CLAUDE_RE.test(raw),
    sessionId: detectClaudeSessionId,
    startCmd: (pane, opts) => `claude${opts.sessionId ? ` --resume ${opts.sessionId}` : (opts.continueSession ? ' --continue' : '')}`
  },
  opencode: {
    label: 'opencode',
    detect: (raw) => OPENCODE_RE.test(raw),
    sessionId: detectOpencodeSessionId,
    startCmd: (pane, opts) => `opencode${opts.sessionId ? ` --session ${opts.sessionId}` : (opts.continueSession ? ' --continue' : '')}`
  }
};

function detectAgentFromBuffer(buffer) {
  for (const [name, def] of Object.entries(AGENTS)) {
    try { if (def.detect(buffer, buffer)) return name; } catch {}
  }
  return null;
}

// Launch signatures strong enough to switch the badge of a pane that already
// has an agent — the user typed another CLI's name inside it. devin's OSC title
// comes from the app itself, so it is always trusted; text signatures (URLs,
// banners) only count within ~10s of an Enter keystroke — otherwise output
// quoting "Antigravity CLI" or a devin.ai URL would swap the badge mid-task.
// One flip per command start: a launch banner then re-printed names can't flap.
function detectAgentFlip(raw, clean, pane) {
  const osc = pane.agent !== 'devin-cloud' && DEVIN_OSC_RE.test(raw);
  const recentCmd = pane.commandStartedAt && Date.now() - pane.commandStartedAt < 10000
    && !(pane.lastFlipAt && pane.lastFlipAt >= pane.commandStartedAt);
  if (recentCmd && DEVIN_CLOUD_URL_RE.test(raw)) return 'devin-cloud';
  if (osc) return 'devin';
  if (!recentCmd) return null;
  if (/^\s*Antigravity CLI\b/im.test(clean)) return 'agy';
  if (/code\.claude\.com/i.test(clean)) return 'claude';
  return null;
}

function readSessionsStore() {
  try {
    if (!fs.existsSync(stateFile())) return { workspaces: {} };
    const data = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (data && data.workspaces && typeof data.workspaces === 'object') {
      return { workspaces: data.workspaces, lastWorkspace: data.lastWorkspace || null };
    }
    // Legacy schema { savedAt, panes } — wrap as a workspace keyed by the majority pane cwd
    if (data && Array.isArray(data.panes) && data.panes.length) {
      const counts = {};
      for (const p of data.panes) if (p.cwd) counts[p.cwd] = (counts[p.cwd] || 0) + 1;
      const key = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || '(unknown)';
      return { workspaces: { [key]: { savedAt: data.savedAt || 0, panes: data.panes } }, lastWorkspace: key };
    }
  } catch {}
  return { workspaces: {} };
}

function writeSessionsStore(store) {
  const entries = Object.entries(store.workspaces)
    .filter(([, v]) => v && Array.isArray(v.panes) && v.panes.length)
    .sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0))
    .slice(0, MAX_SAVED_WORKSPACES);
  const trimmed = { version: 2, lastWorkspace: store.lastWorkspace || null, workspaces: Object.fromEntries(entries) };
  const tmp = `${stateFile()}.${process.pid}.tmp`; // unique per instance so concurrent deck processes don't collide
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2));
  fs.renameSync(tmp, stateFile());
}

function saveSessionState() {
  if (process.env.DECK_NO_STATE === '1') return;
  try {
    const snapshot = Array.from(panes.values()).map(p => {
      const agent = p.agent || detectAgentFromBuffer(p.buffer);
      // devin ids come from process-lock binding, so re-detecting is safe and
      // keeps pace when a pane quits one session and opens another. Other agents
      // use heuristics — those only run once to avoid churning the binding.
      if (agent && (!p.sessionId || agent === 'devin')) {
        const sid = AGENTS[agent].sessionId(p);
        if (sid) p.sessionId = sid;
      }
      return {
        role: p.role,
        cwd: p.cwd,
        group: p.group,
        remoteControl: Boolean(p.remoteControl),
        agent,
        sessionId: p.sessionId || null
      };
    });
    if (snapshot.length > 0) {
      // Key by where the panes actually run, not where deck was launched —
      // restoring workspace X from a different cwd must update X's entry, not
      // clobber the launch dir's own saved session.
      const counts = {};
      for (const p of snapshot) if (p.cwd) counts[p.cwd] = (counts[p.cwd] || 0) + 1;
      const majorityCwd = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
      const key = process.env.DECK_WORKSPACE || majorityCwd || workspaceKey();
      const store = readSessionsStore();
      if (!deletedWorkspaces.has(key)) {
        store.workspaces[key] = { savedAt: Date.now(), panes: snapshot };
        store.lastWorkspace = key;
      }
      writeSessionsStore(store);
    }
  } catch (err) {
    debugLog('saveSessionState failed:', err && err.message);
  }
}

function listSavedSessions() {
  if (process.env.DECK_NO_STATE === '1') return [];
  const store = readSessionsStore();
  return Object.entries(store.workspaces)
    .map(([workspace, v]) => ({ workspace, savedAt: v.savedAt || 0, panes: v.panes }))
    .filter(s => s.panes.length)
    .sort((a, b) => (b.workspace === workspaceKey()) - (a.workspace === workspaceKey()) || b.savedAt - a.savedAt);
}

function loadPreviousSession() {
  const match = listSavedSessions().find(s => s.workspace === workspaceKey());
  return match ? { savedAt: match.savedAt, panes: match.panes } : null;
}

function restorePreviousSession(saved) {
  if (!saved || !Array.isArray(saved.panes) || !saved.panes.length) return 0;
  for (const existing of Array.from(panes.values())) {
    clearTimeout(existing.idleTimer);
    existing.kill();
    panes.delete(existing.id);
  }
  const usedContinue = new Set();
  // --continue resumes the CLI's globally-latest session, so only allow it when the
  // workspace had exactly ONE pane of that agent — otherwise it can grab a session
  // that belongs to a sibling pane or a different workspace entirely.
  const agentCounts = {};
  for (const it of saved.panes) {
    const a = it.agent && AGENTS[it.agent] ? it.agent
      : (it.wasDevin ? 'devin' : (it.wasAgy || it.remoteControl ? 'agy' : null));
    if (a) agentCounts[a] = (agentCounts[a] || 0) + 1;
  }
  for (const item of saved.panes) {
    // Accept both the current schema (agent/sessionId) and the legacy one (wasAgy/conversationId/wasDevin/devinSessionId)
    const agent = item.agent && AGENTS[item.agent] ? item.agent
      : (item.wasDevin ? 'devin' : (item.wasAgy || item.remoteControl ? 'agy' : null));
    const sessionId = item.sessionId || item.devinSessionId || item.conversationId || null;
    const shouldContinue = Boolean(agent && !sessionId && !usedContinue.has(agent) && agentCounts[agent] === 1);
    if (shouldContinue) usedContinue.add(agent);
    createPane({
      role: item.role,
      cwd: item.cwd,
      group: item.group || 'isolated',
      remoteControl: Boolean(item.remoteControl),
      agent,
      sessionId,
      continueSession: shouldContinue,
      skipSave: true
    });
  }
  saveSessionState();
  return saved.panes.length;
}

function broadcastState() {
  broadcast({
    type: 'state',
    groups: GROUPS,
    panes: Array.from(panes.values()).map(serializePane),
    agySessions: scanAntigravitySubagents(),
    modelQuota: getModelQuota()
  });
}

function swapPanes(idA, idB) {
  if (!idA || !idB || idA === idB || !panes.has(idA) || !panes.has(idB)) return false;
  const entries = Array.from(panes.entries());
  const idxA = entries.findIndex(([k]) => k === idA);
  const idxB = entries.findIndex(([k]) => k === idB);
  if (idxA === -1 || idxB === -1) return false;
  [entries[idxA], entries[idxB]] = [entries[idxB], entries[idxA]];
  panes.clear();
  for (const [k, v] of entries) panes.set(k, v);
  saveSessionState();
  broadcastState();
  return true;
}

function findPane(target) {
  if (!target) return null;
  if (panes.has(target)) return panes.get(target);
  const tSlug = slugify(target);
  for (const p of panes.values()) {
    if (p.role.toLowerCase() === String(target).toLowerCase() || slugify(p.role) === tSlug || String(p.num) === String(target)) {
      return p;
    }
  }
  return null;
}

const DECK_CLI = path.join(__dirname, 'bin', 'deck.js');

function formatDeckMessage(receiver, fromName, text, opts = {}) {
  const isAgent = Boolean(receiver.agent || receiver.remoteControl || detectAgentFromBuffer(receiver.buffer));
  const grp = GROUPS[receiver.group]?.label || receiver.group;
  if (isAgent) {
    const canReply = !opts.reply && fromName && fromName !== 'deck';
    const replyHint = canReply
      ? ` [When done, confirm or reply by running: node "${DECK_CLI}" send "${fromName}" "<your reply or confirmation>" --reply]`
      : '';
    return `[DECK from ${fromName} (${grp})]: ${text}${replyHint}`;
  }
  return `# [DECK MSG from ${fromName} (${grp})]: ${text}`;
}

function flushQueue(pane) {
  if (!pane.queue.length || !pane.proc) return;
  const next = pane.queue.shift();
  const formatted = formatDeckMessage(pane, next.from, next.text, { reply: next.reply });
  pane.markCommandStart();
  pane.write(`\r\n${formatted}\r\n`);
  const queuedEntry = commLog.find(e => e.to === pane.role && e.from === next.from && e.queued);
  if (queuedEntry) queuedEntry.queued = false;
  broadcastState();
}

function createPane(opts = {}) {
  const num = nextNum++;
  const id = `pane-${num}`;
  const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd();
  const role = opts.role || path.basename(cwd) || `Agent ${num}`;
  const group = GROUPS[opts.group] ? opts.group : 'isolated';
  const remoteControl = Boolean(opts.remoteControl);
  const shell = IS_WIN
    ? (process.env.COMSPEC || 'powershell.exe')
    : (process.env.DECK_SHELL || process.env.SHELL || '/bin/bash');
  const shellArgs = IS_WIN ? ['-NoLogo'] : ['-i'];

  const env = {
    ...process.env,
    DECK_PORT: String(PORT),
    DECK_PANE_ID: id,
    DECK_ROLE: role,
    DECK_GROUP: group,
    PATH: `${path.join(__dirname, 'bin')}${path.delimiter}${process.env.PATH || ''}`
  };

  const pane = {
    id,
    num,
    role,
    cwd,
    branch: getGitBranch(cwd),
    group,
    status: 'Running',
    attention: false,
    done: false,
    hasCommand: false,
    turnOutputBytes: 0,
    outputBytes: 0,
    notified: false,
    remoteControl,
    agent: AGENTS[opts.agent] ? opts.agent
      : (opts.autoDevin ? 'devin' : (opts.autoAgy || remoteControl ? 'agy' : null)),
    sessionId: opts.sessionId || opts.devinSessionId || opts.conversationId || null,
    lastLine: 'Starting terminal...',
    subagents: Array.isArray(opts.subagents) ? opts.subagents : [],
    buffer: '',
    queue: [],
    bgJobs: new Set(),   // job numbers the shell reported running/stopped in background
    commandStartedAt: 0, // last Enter keystroke — gates text agent-flip signatures
    lastFlipAt: 0,       // last agent flip; one flip allowed per command start
    kittyKeys: false,      // inner app pushed kitty keyboard protocol (\x1b[>Nu) — forward CSI-u input raw
    modifyOtherKeys: 0,    // inner app pushed xterm modifyOtherKeys (\x1b[>4;Nm) — encode as CSI 27;mod;key~
    createdAt: Date.now(),
    proc: null,
    idleTimer: null,
    markCommandStart: () => {
      pane.hasCommand = true;
      pane.commandStartedAt = Date.now();
      pane.turnOutputBytes = 0;
      pane.done = false;
      pane.attention = false;
      pane.notified = false;
    },
    clearAlerts: () => {
      pane.attention = false;
      pane.done = false;
      pane.notified = false;
      pane.hasCommand = false;
      pane.turnOutputBytes = 0;
      if (pane.status === 'Cancelled') pane.status = 'Ready';
    },
    write: () => {},
    resize: () => {},
    kill: () => {}
  };

  let startupCmd = null;
  if (opts.cmd) {
    startupCmd = opts.cmd;
  } else if (pane.agent) {
    startupCmd = AGENTS[pane.agent].startCmd(pane, {
      sessionId: pane.sessionId,
      continueSession: opts.continueSession
    });
  }

  let startupSent = false;
  let startupFallback = null;
  const sendStartupCmd = () => {
    if (startupSent || !startupCmd || !panes.has(pane.id) || !pane.proc) return;
    startupSent = true;
    if (startupFallback) clearTimeout(startupFallback);
    pane.write(`${startupCmd}\r`);
    if (opts.prompt) {
      setTimeout(() => {
        pane.markCommandStart();
        pane.write(`${opts.prompt}\r`);
      }, 1200);
    }
  };

  const onOutput = (raw) => {
    pane.buffer = (pane.buffer + raw).slice(-40000);
    pane.outputBytes += raw.length;
    const clean = stripAnsi(raw);
    if (pane.hasCommand) {
      pane.turnOutputBytes += clean.trim().length;
      pane.status = 'Running';
    }
    pane.done = false;
    if (!pane.agent) {
      const detected = detectAgentFromBuffer(raw);
      if (detected) pane.agent = detected;
    } else if (pane.agent === 'devin' && DEVIN_CLOUD_URL_RE.test(raw)) {
      pane.agent = 'devin-cloud';
    } else {
      const flip = detectAgentFlip(raw, clean, pane);
      if (flip && flip !== pane.agent) {
        pane.agent = flip;
        pane.lastFlipAt = Date.now();
        pane.sessionId = null;   // the bound session belonged to the previous agent
        pane.subagents = [];
        pane.bgJobs.clear();
        paneUsageCache.delete(pane.id);
      }
    }
    // Keyboard-protocol modes the pane's app opted into (e.g. claude pushes >5u, opencode pushes >4;1m).
    // Apps often emit <u (pop) then >Nu (push) in the same chunk — last writer wins.
    let m, lastKeySeq, lastMok;
    const keySeqRe = /\x1b\[(>\d+u|<u)/g;
    while ((m = keySeqRe.exec(raw))) lastKeySeq = m[1];
    if (lastKeySeq) pane.kittyKeys = lastKeySeq.startsWith('>');
    const mokRe = /\x1b\[>4;(\d+)m/g;
    while ((m = mokRe.exec(raw))) lastMok = +m[1];
    if (lastMok !== undefined) pane.modifyOtherKeys = lastMok;
    if (startupCmd && !startupSent && (IS_WIN ? /PS [^\r\n]*>\s*$/ : /[\$#%❯»›]\s*$/).test(clean)) {
      setTimeout(sendStartupCmd, 80);
    }
    const det = detectAttention(clean);
    if (det && det.lastLine) {
      pane.lastLine = det.lastLine;
      if (det.needsAttention && !isShellPromptLine(det.lastLine)) {
        pane.attention = true;
        pane.status = 'Waiting';
        if (!pane.notified) {
          pane.notified = true;
          events.emit('alert', { id: pane.id, kind: 'waiting' });
          notifyDesktop(`${pane.role} (${GROUPS[pane.group]?.label || 'Isolated'}) is waiting for confirmation`, pane.lastLine, 'waiting');
        }
      }
    }
    const subMatch = clean.match(/(?:invoke_subagent|subagent|Subagent)\s*[:\-]?\s*([a-zA-Z0-9_-]+)/);
    if (subMatch && !pane.subagents.includes(subMatch[1])) {
      pane.subagents.push(subMatch[1]);
    }

    if (pane.hasCommand && CANCEL_RE.test(clean)) {
      pane.hasCommand = false;
      pane.status = 'Cancelled';
      pane.attention = false;
    }
    let ppids = null;
    for (const m of clean.matchAll(BG_JOB_START_RE)) {
      // "[n] pid" only counts when the pid is a real child of this pane's shell —
      // otherwise any echoed "[1] 99999" would pin the pane in Background forever.
      if (m[3]) {
        if (!pane.proc) continue;
        ppids = ppids || procPpidMap();
        if (!isDescendantPid(Number(m[3]), pane.proc.pid, ppids)) continue;
      }
      pane.bgJobs.add(m[1] || m[2]);
    }
    for (const m of clean.matchAll(BG_JOB_DONE_RE)) pane.bgJobs.delete(m[1]);

    clearTimeout(pane.idleTimer);
    pane.idleTimer = setTimeout(() => {
      const tail = stripAnsi(pane.buffer.slice(-3000)).split('\n').map(l => l.trim()).filter(Boolean).slice(-3);
      const stillWaiting = tail.some(l => DECISION_RE.test(l) && !isShellPromptLine(l));
      if (stillWaiting) {
        if (pane.status === 'Waiting') return;
        pane.status = 'Waiting';
        pane.attention = true;
        broadcastState();
        return;
      }
      const completedCommand = pane.hasCommand && pane.turnOutputBytes > 120;
      pane.status = pane.status === 'Cancelled' ? 'Cancelled'
        : completedCommand ? 'Done'
        : pane.bgJobs.size ? 'Background' : 'Ready';
      pane.done = completedCommand;
      pane.attention = false;
      if (completedCommand && !pane.notified) {
        pane.notified = true;
        events.emit('alert', { id: pane.id, kind: 'done' });
        notifyDesktop(`${pane.role} (${GROUPS[pane.group]?.label || 'Isolated'}) finished its task`, pane.lastLine || 'CLI ready for review', 'done');
      }
      flushQueue(pane);
      broadcastState();
    }, 3500);

    broadcast({ type: 'output', id: pane.id, data: raw });
    broadcastState();
  };

  if (pty) {
    const ptyProc = pty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols: opts.cols || 100,
      rows: opts.rows || 28,
      cwd,
      env
    });
    pane.proc = ptyProc;
    pane.write = (d) => ptyProc.write(d);
    pane.resize = (cols, rows) => {
      try { ptyProc.resize(Math.max(20, cols), Math.max(5, rows)); } catch {}
    };
    pane.kill = () => {
      try { ptyProc.kill(); } catch {}
    };
    ptyProc.onData(onOutput);
    ptyProc.onExit(() => {
      pane.status = 'Stopped';
      pane.attention = true;
      pane.lastLine = 'Process exited';
      broadcastState();
    });
  } else {
    const cp = IS_WIN
      ? spawn(shell, ['-NoLogo', '-NoExit', '-Command', '-'], { cwd, env, stdio: 'pipe' })
      : spawn(shell, ['-i'], { cwd, env, stdio: 'pipe' });
    pane.proc = cp;
    pane.write = (d) => cp.stdin.write(d);
    pane.kill = () => cp.kill();
    cp.stdout.on('data', (b) => onOutput(b.toString()));
    cp.stderr.on('data', (b) => onOutput(b.toString()));
    cp.on('exit', () => {
      pane.status = 'Stopped';
      pane.attention = true;
      broadcastState();
    });
  }

  panes.set(id, pane);
  if (!opts.skipSave) saveSessionState();

  if (startupCmd) {
    startupFallback = setTimeout(sendStartupCmd, 2000);
  } else if (opts.prompt) {
    setTimeout(() => {
      if (!panes.has(pane.id) || !pane.proc) return; // pane may be gone by then
      pane.markCommandStart();
      pane.write(`${opts.prompt}\r`);
    }, 1200);
  }

  broadcastState();
  return pane;
}

function sendGroupMessage({ fromId, toTarget, text, force = false, reply = false }) {
  const sender = findPane(fromId);
  const receiver = findPane(toTarget);
  if (!receiver) return { ok: false, error: `Pane or role "${toTarget}" does not exist` };
  if (sender && receiver.id === sender.id) {
    return { ok: false, error: `Blocked: "${sender.role}" cannot send a message to itself.` };
  }

  if (!force) {
    if (!sender) return { ok: false, error: 'Sender not identified' };
    if (sender.group === 'isolated' || receiver.group === 'isolated') {
      return { ok: false, error: 'Blocked: One or both panes are in Isolated mode.' };
    }
    if (sender.group !== receiver.group) {
      return {
        ok: false,
        error: `Blocked: "${sender.role}" (${GROUPS[sender.group].label}) and "${receiver.role}" (${GROUPS[receiver.group].label}) are not in the same group.`
      };
    }
  }

  const fromName = sender ? sender.role : 'deck';
  const isQueued = receiver.status === 'Running';
  commLog.push({ from: fromName, to: receiver.role, group: receiver.group, text: text.slice(0, 80), queued: isQueued, at: Date.now() });
  if (commLog.length > 12) commLog.shift();

  receiver.attention = true;
  receiver.lastLine = `Message from ${fromName}: ${text.slice(0, 80)}`;

  if (isQueued) {
    receiver.queue.push({ from: fromName, text, reply: Boolean(reply), at: Date.now() });
    broadcastState();
    return { ok: true, queued: true, to: receiver.role, group: receiver.group };
  }

  const formatted = formatDeckMessage(receiver, fromName, text, { reply: Boolean(reply) });
  receiver.markCommandStart();
  receiver.write(`${formatted}\r`);
  broadcastState();
  return { ok: true, queued: false, to: receiver.role, group: receiver.group, formatted };
}

function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    let done = false;
    req.on('data', (c) => {
      body += c;
      if (!done && body.length > 1e6) { // bound memory on oversized posts
        done = true;
        resolve({});
        req.destroy();
      }
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // Mutating endpoints spawn shells — reject browser cross-origin calls so a
  // random webpage can't CSRF-drive the daemon (non-browser clients send no
  // Origin/Sec-Fetch-Site and pass through).
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const secSite = req.headers['sec-fetch-site'];
    const origin = req.headers.origin || '';
    if (secSite === 'cross-site' || (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }
  }

  if (url.pathname === '/api/state' && req.method === 'GET') {
    const groupFilter = url.searchParams.get('group');
    let list = Array.from(panes.values()).map(serializePane);
    if (groupFilter) {
      list = groupFilter === 'isolated' ? [] : list.filter(p => p.group === groupFilter);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, groups: GROUPS, panes: list, agySessions: scanAntigravitySubagents(), modelQuota: getModelQuota() }));
  }

  if (url.pathname === '/api/quota-endpoint' && req.method === 'POST') {
    const body = await readJson(req);
    if (body.lsAddress && body.csrfToken) {
      saveQuotaEndpoint(body.lsAddress, body.csrfToken);
      refreshModelQuota({ force: true, lsAddress: body.lsAddress, csrfToken: body.csrfToken });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, modelQuota: getModelQuota() }));
  }

  if (url.pathname === '/api/panes' && req.method === 'POST') {
    const body = await readJson(req);
    const pane = createPane(body);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, pane: serializePane(pane) }));
  }

  if (url.pathname.startsWith('/api/panes/') && req.method === 'PATCH') {
    const target = decodeURIComponent(url.pathname.replace('/api/panes/', ''));
    const pane = findPane(target);
    if (!pane) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'Pane not found' }));
    }
    const body = await readJson(req);
    if (typeof body.role === 'string' && body.role.trim()) pane.role = body.role.trim();
    if (typeof body.group === 'string' && GROUPS[body.group]) pane.group = body.group;
    if (typeof body.attention === 'boolean') pane.attention = body.attention;
    if (typeof body.remoteControl === 'boolean') pane.remoteControl = body.remoteControl;
    if (Array.isArray(body.subagents)) pane.subagents = body.subagents;
    pane.branch = getGitBranch(pane.cwd);
    saveSessionState();
    broadcastState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, pane: serializePane(pane) }));
  }

  if (url.pathname.startsWith('/api/panes/') && req.method === 'DELETE') {
    const target = decodeURIComponent(url.pathname.replace('/api/panes/', ''));
    const pane = findPane(target);
    if (pane) {
      clearTimeout(pane.idleTimer);
      pane.kill();
      panes.delete(pane.id);
      saveSessionState();
      broadcastState();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === '/api/send' && req.method === 'POST') {
    const body = await readJson(req);
    const result = sendGroupMessage(body);
    res.writeHead(result.ok ? 200 : 403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  if (url.pathname === '/api/remote-control' && req.method === 'POST') {
    const body = await readJson(req);
    const action = body.action === 'start' ? 'start' : body.action === 'stop' ? 'stop' : 'status';
    try {
      const out = execSync(`agy remote-control ${action}`, { timeout: 5000 }).toString().trim();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, output: out }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, output: (e.stdout || e.message || '').toString().trim() }));
    }
  }

  // Static files
  const filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain' });
    return fs.createReadStream(filePath).pipe(res);
  }

  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });
wss.on('error', () => {}); // listen() failures surface on the http server; startServer reports them
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({
    type: 'state',
    groups: GROUPS,
    panes: Array.from(panes.values()).map(serializePane),
    agySessions: scanAntigravitySubagents(),
    modelUsage: scanModelUsage(),
    modelQuota: getModelQuota()
  }));
  for (const p of panes.values()) {
    if (p.buffer) ws.send(JSON.stringify({ type: 'output', id: p.id, data: p.buffer }));
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input') {
        const p = panes.get(msg.id);
        if (p) {
          if (String(msg.data || '').includes('\r') || String(msg.data || '').includes('\n')) {
            p.markCommandStart();
            p.status = 'Running';
          } else {
            p.clearAlerts();
          }
          p.write(msg.data);
          broadcastState();
        }
      } else if (msg.type === 'focus') {
        const p = panes.get(msg.id);
        if (p && (p.attention || p.done)) {
          p.clearAlerts();
          broadcastState();
        }
      } else if (msg.type === 'resize') {
        const p = panes.get(msg.id);
        if (p) p.resize(msg.cols, msg.rows);
      }
    } catch {}
  });

  ws.on('close', () => clients.delete(ws));
});

function startServer(port = PORT, opts = {}) {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`/deck is already running at http://127.0.0.1:${port} — switch to its tab or stop the process on port ${port} first.`);
        process.exit(1);
      }
      reject(err);
    });
    server.listen(port, '127.0.0.1', () => {
      if (panes.size === 0 && !opts.noDefaultPane && process.env.DECK_NO_DEFAULT_PANE !== '1') {
        createPane({ role: 'Main Agent', cwd: process.cwd(), group: 'isolated', agent: 'agy' });
      }
      resolve(server);
    });
  });
}

if (require.main === module) {
  startServer().then(() => {
    console.log(`/deck daemon running at http://127.0.0.1:${PORT}`);
  });
}

module.exports = { startServer, createPane, sendGroupMessage, findPane, swapPanes, panes, GROUPS, events, commLog, saveSessionState, loadPreviousSession, restorePreviousSession, listSavedSessions, readSessionsStore, deleteSavedSession, listRunningInstances, registerInstance, unregisterInstance, notifyDesktop, scanModelUsage, paneUsage, formatModelName, formatCompactTokens, refreshModelQuota, getModelQuota, summarizeQuotaPayload, formatResetEta, saveQuotaEndpoint, fetchAgyQuota, fetchDevinQuota, fetchClaudeQuota, summarizeDevinQuota, summarizeClaudeQuota, devinSessionLockPid, isDescendantPid, detectDevinSessionId };
