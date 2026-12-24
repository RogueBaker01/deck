const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
process.env.DECK_NO_DEFAULT_PANE = '1';
process.env.DECK_NO_STATE = '1';
const { createPane, sendGroupMessage, findPane, swapPanes, restorePreviousSession, startServer, panes, GROUPS, commLog, scanModelUsage, formatModelName, formatCompactTokens, summarizeQuotaPayload, saveSessionState, listSavedSessions, loadPreviousSession, readSessionsStore, deleteSavedSession, listRunningInstances, registerInstance, unregisterInstance, detectDevinSessionId, devinSessionLockPid, isDescendantPid } = require('./server');

// 1. Default isolation check
const pUsb = createPane({ role: 'Resetear USB', group: 'isolated' });
const pResearch = createPane({ role: 'Investigar Paper', group: 'isolated' });
assert.strictEqual(pUsb.group, 'isolated');
assert.strictEqual(pResearch.group, 'isolated');
assert.strictEqual(pUsb.done, false, 'Fresh pane must not be marked done');
assert.strictEqual(pUsb.hasCommand, false, 'Fresh pane must not have an active command');
pUsb.markCommandStart();
assert.strictEqual(pUsb.hasCommand, true);
pUsb.clearAlerts();
assert.strictEqual(pUsb.hasCommand, false);
assert.strictEqual(pUsb.done, false);

// 2. Blocked message between isolated panes
const blocked1 = sendGroupMessage({ fromId: pUsb.id, toTarget: 'Investigar Paper', text: 'hola' });
assert.strictEqual(blocked1.ok, false, 'Isolated panes must NEVER communicate');

// 3. Group color linking (Grupo A vs Grupo B)
const pFront = createPane({ role: 'front', group: 'A' });
const pBack = createPane({ role: 'back', group: 'A' });
const pOther = createPane({ role: 'otro', group: 'B' });

assert.strictEqual(GROUPS[pFront.group].color, '#10b981');
assert.strictEqual(GROUPS[pOther.group].color, '#f59e0b');

// 4. Cross-group communication blocked
const blockedCross = sendGroupMessage({ fromId: pFront.id, toTarget: 'otro', text: 'leak' });
assert.strictEqual(blockedCross.ok, false, 'Different groups must not communicate');

// 5. Same-group communication succeeds without /btw and includes autonomous reply hint
pBack.status = 'Waiting';
pBack.agent = 'agy';
const allowed = sendGroupMessage({ fromId: pFront.id, toTarget: 'back', text: 'Necesito endpoint /users' });
assert.strictEqual(allowed.ok, true, 'Same group panes must communicate');
assert.strictEqual(allowed.to, 'back');
assert.ok(!allowed.formatted.startsWith('/btw'), 'agent panes must NOT receive /btw prefix');
assert.ok(allowed.formatted.startsWith('[DECK from front (Group A)]: '), 'agent panes must receive direct DECK prompt');
assert.ok(allowed.formatted.includes('send "front"') && allowed.formatted.includes('--reply'), 'agent panes must receive autonomous reply instruction');
assert.ok(commLog.some(e => e.from === 'front' && e.to === 'back'), 'commLog must record peer messages');

// 5a. Reply messages omit the reply hint to avoid infinite ping-pong
pFront.status = 'Waiting';
pFront.agent = 'agy';
const replyMsg = sendGroupMessage({ fromId: pBack.id, toTarget: 'front', text: 'Listo, endpoint creado', reply: true });
assert.strictEqual(replyMsg.ok, true);
assert.ok(!replyMsg.formatted.includes('--reply'), 'Reply messages must not ask for another reply');

// 5b. Self-send is blocked
const selfBlocked = sendGroupMessage({ fromId: pFront.id, toTarget: 'front', text: 'eco' });
assert.strictEqual(selfBlocked.ok, false, 'Self-send must be blocked');

// 5c. Swapping panes updates order in-place
const swapped = swapPanes(pFront.id, pBack.id);
assert.strictEqual(swapped, true);
const idsAfterSwap = Array.from(panes.keys());
assert.ok(idsAfterSwap.indexOf(pBack.id) < idsAfterSwap.indexOf(pFront.id), 'swapPanes must reorder panes');

// 5d. devin panes are treated as agent panes for messaging (direct DECK prompt + reply hint)
const pDev = createPane({ role: 'devin peer', group: 'A', agent: 'devin' });
assert.strictEqual(pDev.agent, 'devin');
pDev.status = 'Waiting';
const devMsg = sendGroupMessage({ fromId: pFront.id, toTarget: 'devin peer', text: 'hola devin' });
assert.strictEqual(devMsg.ok, true);
assert.ok(devMsg.formatted.startsWith('[DECK from front (Group A)]: '), 'devin panes must receive direct DECK prompt');
assert.ok(devMsg.formatted.includes('--reply'), 'devin panes must receive autonomous reply instruction');

// 6. Restore preserves sessionId per pane without duplicating --continue (new schema)
const restoredCount = restorePreviousSession({
  panes: [
    { role: 'A1', cwd: process.cwd(), group: 'A', agent: 'agy', sessionId: 'conv-111' },
    { role: 'A2', cwd: process.cwd(), group: 'A', agent: 'agy', sessionId: 'conv-222', remoteControl: true },
    { role: 'C1', cwd: process.cwd(), group: 'A', agent: 'claude', sessionId: 'sess-ccc' },
    { role: 'DC1', cwd: process.cwd(), group: 'A', agent: 'devin-cloud', sessionId: 'devin-abc123' }
  ]
});
assert.strictEqual(restoredCount, 4);
const restoredList = Array.from(panes.values());
assert.strictEqual(restoredList[0].agent, 'agy');
assert.strictEqual(restoredList[0].sessionId, 'conv-111');
assert.strictEqual(restoredList[1].sessionId, 'conv-222');
assert.strictEqual(restoredList[1].remoteControl, true);
assert.strictEqual(restoredList[2].agent, 'claude');
assert.strictEqual(restoredList[2].sessionId, 'sess-ccc');
assert.strictEqual(restoredList[3].agent, 'devin-cloud');
assert.strictEqual(restoredList[3].sessionId, 'devin-abc123');

// 6b. Legacy state fields (wasAgy/conversationId, wasDevin/devinSessionId) still restore correctly
const restoredLegacy = restorePreviousSession({
  panes: [
    { role: 'L1', cwd: process.cwd(), group: 'A', wasAgy: true, conversationId: 'conv-old' },
    { role: 'L2', cwd: process.cwd(), group: 'B', wasDevin: true, devinSessionId: 'sess-old' }
  ]
});
assert.strictEqual(restoredLegacy, 2);
const legacyList = Array.from(panes.values());
assert.strictEqual(legacyList[0].agent, 'agy');
assert.strictEqual(legacyList[0].sessionId, 'conv-old');
assert.strictEqual(legacyList[1].agent, 'devin');
assert.strictEqual(legacyList[1].sessionId, 'sess-old');

// 6c. Only one pane per agent gets --continue when no sessionId is known
restorePreviousSession({
  panes: [
    { role: 'D1', cwd: process.cwd(), group: 'A', agent: 'devin', sessionId: 'sess-aaa' },
    { role: 'D2', cwd: process.cwd(), group: 'B', agent: 'devin' },
    { role: 'D3', cwd: process.cwd(), group: 'B', agent: 'devin' }
  ]
});
const devinList = Array.from(panes.values());
assert.strictEqual(devinList[0].agent, 'devin');
assert.strictEqual(devinList[0].sessionId, 'sess-aaa');
assert.strictEqual(devinList[1].agent, 'devin');
assert.strictEqual(devinList[1].sessionId, null);

// 7. Model usage scanner aggregates today's and 7-day weekly tokens per model accurately
const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-brain-'));
const convLogDir = path.join(tmpBrain, 'conv-test-1', '.system_generated', 'logs');
fs.mkdirSync(convLogDir, { recursive: true });
const nowMs = Date.now();
const nowIso = new Date(nowMs).toISOString();
const threeDaysAgoIso = new Date(nowMs - 3 * 86400000).toISOString();
const tenDaysAgoIso = new Date(nowMs - 10 * 86400000).toISOString();
fs.writeFileSync(path.join(convLogDir, 'transcript.jsonl'), [
  JSON.stringify({ model: 'gemini-4-carbon-medium', input_tokens: 12000, output_tokens: 3000, cache_read_tokens: 50000, created_at: nowIso }),
  JSON.stringify({ model: 'gemini-4-carbon-medium', input_tokens: 8000, output_tokens: 2000, cache_read_tokens: 60000, created_at: nowIso }),
  JSON.stringify({ model: 'gemini-4-hydrogen-high', input_tokens: 4000, output_tokens: 1000, cache_read_tokens: 0, created_at: nowIso }),
  JSON.stringify({ model: 'gemini-4-hydrogen-high', input_tokens: 9000, output_tokens: 1000, cache_read_tokens: 0, created_at: threeDaysAgoIso }),
  JSON.stringify({ model: 'gemini-4-argon-medium', input_tokens: 50000, output_tokens: 5000, cache_read_tokens: 0, created_at: tenDaysAgoIso })
].join('\n'));
const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
const usage = scanModelUsage({ brainDirs: [tmpBrain], sinceMs: startOfToday.getTime(), weekSinceMs: nowMs - 7 * 86400000 });
assert.strictEqual(usage.models.length, 2, 'Today should detect 2 distinct models');
assert.strictEqual(usage.models[0].label, 'G4 Carbon (M)');
assert.strictEqual(usage.models[0].turns, 2);
assert.strictEqual(usage.models[0].activeTokens, 25000);
assert.strictEqual(usage.models[1].label, 'G4 Hydrogen (H)');
assert.strictEqual(usage.models[1].activeTokens, 5000);
assert.strictEqual(usage.week.models.length, 2, '7-day week should exclude 10-day-old entries');
assert.strictEqual(usage.week.totalActive, 40000, '7-day week should total 40k active tokens');
assert.strictEqual(formatCompactTokens(25000), '25k');
assert.strictEqual(formatModelName('claude-sonnet-5-5-medium').label, 'Sonnet 5.5 (M)');
fs.rmSync(tmpBrain, { recursive: true, force: true });

// 7b. Quota summarizer computes remaining percentages and pools accurately
const quotaSummary = summarizeQuotaPayload({
  userStatus: {
    planStatus: { planInfo: { planName: 'Pro' }, availablePromptCredits: 500, availableFlowCredits: 100 },
    cascadeModelConfigData: {
      clientModelConfigs: [
        { label: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.3899, resetTime: '2026-11-25T02:55:47Z' } },
        { label: 'Claude Sonnet 5.5 (Medium)', quotaInfo: { remainingFraction: 0.3408, resetTime: '2026-11-30T19:35:34Z' } }
      ]
    }
  }
});
assert.strictEqual(quotaSummary.planName, 'Pro');
assert.strictEqual(quotaSummary.promptCredits, 500);
assert.strictEqual(quotaSummary.pools[0].label, 'Gemini 4 / Flash');
assert.strictEqual(quotaSummary.pools[0].remainingPct, 39);
assert.strictEqual(quotaSummary.pools[1].label, 'Claude / GPT');
assert.strictEqual(quotaSummary.pools[1].remainingPct, 34);

// 8. Per-workspace session registry: workspaces don't clobber each other
const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-state-'));
const statePath = path.join(tmpStateDir, 'state.json');
process.env.DECK_STATE_FILE = statePath;
delete process.env.DECK_NO_STATE;

process.env.DECK_WORKSPACE = '/tmp/deck-ws-a';
saveSessionState();
process.env.DECK_WORKSPACE = '/tmp/deck-ws-b';
createPane({ role: 'B-only', group: 'isolated' });
saveSessionState();

let store = readSessionsStore();
assert.strictEqual(Object.keys(store.workspaces).length, 2, 'Both workspace sessions must coexist');
assert.strictEqual(store.workspaces['/tmp/deck-ws-a'].panes.length, 3, 'ws-a keeps its own 3 panes');
assert.strictEqual(store.workspaces['/tmp/deck-ws-b'].panes.length, 4, 'ws-b has its own 4 panes');
assert.strictEqual(store.lastWorkspace, '/tmp/deck-ws-b');
assert.deepStrictEqual(fs.readdirSync(tmpStateDir).filter(f => f.endsWith('.tmp')), [], 'atomic write must not leave tmp files');

let saved = listSavedSessions();
assert.strictEqual(saved[0].workspace, '/tmp/deck-ws-b', 'current workspace sorts first');
assert.strictEqual(saved[1].workspace, '/tmp/deck-ws-a');
process.env.DECK_WORKSPACE = '/tmp/deck-ws-a';
saved = listSavedSessions();
assert.strictEqual(saved[0].workspace, '/tmp/deck-ws-a', 'current workspace sorts first after switch');
assert.strictEqual(loadPreviousSession().panes.length, 3, 'loadPreviousSession returns only ws-a panes');

// 8b. Legacy { savedAt, panes } state file migrates into the workspace registry
fs.writeFileSync(statePath, JSON.stringify({
  savedAt: 5,
  panes: [{ role: 'L', cwd: '/tmp/legacy-ws', agent: 'claude', sessionId: 's1' }]
}));
saved = listSavedSessions();
assert.strictEqual(saved.length, 1);
assert.strictEqual(saved[0].workspace, '/tmp/legacy-ws', 'legacy file keys by majority pane cwd');
assert.strictEqual(saved[0].panes[0].sessionId, 's1');

// 8c. Missing/corrupt file yields empty list
fs.rmSync(statePath);
assert.deepStrictEqual(listSavedSessions(), []);
fs.writeFileSync(statePath, 'not json{');
assert.deepStrictEqual(listSavedSessions(), []);

// 8d. Instance registry tracks running decks and prunes dead pids
process.env.DECK_INSTANCES_FILE = path.join(tmpStateDir, 'instances.json');
registerInstance();
let inst = listRunningInstances();
assert.strictEqual(inst.length, 1, 'self registers');
assert.strictEqual(inst[0].pid, process.pid);
const instData = JSON.parse(fs.readFileSync(process.env.DECK_INSTANCES_FILE, 'utf8'));
instData.instances.push({ pid: 99999999, port: 9999, workspace: '/tmp/dead' });
fs.writeFileSync(process.env.DECK_INSTANCES_FILE, JSON.stringify(instData));
assert.strictEqual(listRunningInstances().length, 1, 'dead pid is pruned');
unregisterInstance();
assert.deepStrictEqual(listRunningInstances(), [], 'unregister removes self');
delete process.env.DECK_INSTANCES_FILE;

// 8e. deleteSavedSession removes only that workspace
process.env.DECK_WORKSPACE = '/dir/a';
saveSessionState();
process.env.DECK_WORKSPACE = '/dir/b';
saveSessionState();
assert.strictEqual(listSavedSessions().length, 2);
assert.strictEqual(deleteSavedSession('/dir/a'), true);
const remaining = listSavedSessions();
assert.strictEqual(remaining.length, 1, 'only /dir/a deleted');
assert.strictEqual(remaining[0].workspace, '/dir/b');
assert.strictEqual(deleteSavedSession('/nope'), false, 'missing workspace is a no-op');

// 8f. Entries key by the panes' majority cwd — restoring a workspace from a
// different launch dir updates that workspace instead of clobbering cwd's own
// entry; and a deleted workspace stays deleted while its panes are still live
for (const p of panes.values()) p.kill();
panes.clear();
fs.mkdirSync('/tmp/deck-maj', { recursive: true });
delete process.env.DECK_WORKSPACE;
createPane({ role: 'maj-1', cwd: '/tmp/deck-maj', group: 'isolated' });
createPane({ role: 'maj-2', cwd: '/tmp/deck-maj', group: 'isolated' });
createPane({ role: 'solo', cwd: process.cwd(), group: 'isolated' });
saveSessionState();
store = readSessionsStore();
assert.strictEqual(store.workspaces['/tmp/deck-maj'].panes.length, 3, 'session keyed by majority pane cwd');
assert.ok(!store.workspaces[process.cwd()], 'launch cwd must not steal foreign panes');
assert.strictEqual(deleteSavedSession('/tmp/deck-maj'), true);
saveSessionState();
assert.ok(!readSessionsStore().workspaces['/tmp/deck-maj'], 'deleted session must not resurrect while panes live');

// 8g. devin session binding follows the session_locks pid, not transcript guessing
if (fs.existsSync('/proc/self/stat')) {
  const tmpLocks = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-locks-'));
  process.env.DECK_DEVIN_LOCKS_DIR = tmpLocks;
  const child = spawn('sleep', ['30']);
  fs.writeFileSync(path.join(tmpLocks, 'bound-session.lock'), String(child.pid));
  assert.strictEqual(isDescendantPid(child.pid, process.pid), true, 'spawned child descends from us');
  assert.strictEqual(isDescendantPid(process.pid, child.pid), false, 'parent is not a descendant');
  const shellPane = { proc: { pid: process.pid }, createdAt: Date.now(), cwd: '/nope' };
  assert.strictEqual(detectDevinSessionId(shellPane), 'bound-session', 'lock pid under the pane shell binds its session');
  const foreignPane = { proc: { pid: 999999 }, createdAt: Date.now(), cwd: '/nope' };
  assert.strictEqual(detectDevinSessionId(foreignPane), null, 'unrelated shell gets no guessed session');
  assert.strictEqual(devinSessionLockPid('bound-session'), child.pid, 'live lock pid reported');
  assert.strictEqual(devinSessionLockPid('ghost-session'), 0, 'missing lock reports 0');
  child.kill();
  fs.rmSync(tmpLocks, { recursive: true, force: true });
  delete process.env.DECK_DEVIN_LOCKS_DIR;
}

process.env.DECK_NO_STATE = '1';
delete process.env.DECK_STATE_FILE;
delete process.env.DECK_WORKSPACE;
fs.rmSync(tmpStateDir, { recursive: true, force: true });

// 9. startServer with noDefaultPane leaves panes empty until the user picks a session
(async () => {
  for (const p of panes.values()) p.kill();
  panes.clear();
  delete process.env.DECK_NO_DEFAULT_PANE;
  const srv = await startServer(0, { noDefaultPane: true });
  assert.strictEqual(panes.size, 0, 'noDefaultPane must not spawn a default pane');
  srv.close();
  console.log('ALL TESTS PASSED: isolation, roles, group colors, same-group messaging, and session restore verified.');
  process.exit(0);
})();
