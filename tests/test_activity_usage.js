// tests/test_activity_usage.js
// Tab activity states (working / waiting / idle) from agent hooks and from the screen, and
// plan-usage meters (Claude status line relay, Codex session logs, Gemini estimate).
// Uses an "echo agent" terminal and the real hook relay script; no AI model usage.

import { AgentActivity } from '../server/agent_activity.js';
import { WorkbenchServer } from '../server/server.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { UsageTracker, _test as usageInternals } from '../server/usage_tracker.js';
import { IntercomService } from '../server/intercom_service.js';
import { WorkDispatcher } from '../server/work_dispatcher.js';
import { WorkStore } from '../server/work_store.js';
import { WebSocket } from 'ws';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(PROJECT_ROOT, 'server', 'hooks', 'agent_hook.mjs');

let passed = 0;
let failed = 0;
function assert(condition, desc) {
  if (condition) { console.log(`  [PASS] ${desc}`); passed++; }
  else { console.error(`  [FAIL] ${desc}`); failed++; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// BUG-036: a timeout decision may wait a tick for the async "is the worker still editing files?" check.
async function settleTimeout(ic, correlationId) {
  for (let i = 0; i < 60; i++) {
    ic._checkLifecycleTimeouts();
    const t = ic.getDelegation(correlationId);
    if (t.state === 'TIMED_OUT' || t.activityCheck !== 'pending') { ic._checkLifecycleTimeouts(); return; }
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function waitFor(fn, timeoutMs = 10000, stepMs = 150) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

const ECHO_AGENT = `
if (process.stdin.setRawMode) process.stdin.setRawMode(true);
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\\r')) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line === 'ASK') process.stdout.write('Do you want to proceed? (y/n)\\r\\n');
    else if (line === 'WORK') {
      let n = 0;
      setTimeout(() => { const t = setInterval(() => { process.stdout.write('working ' + (n++) + '\\r\\n'); if (n > 12) clearInterval(t); }, 250); }, 1500);
    }
    else process.stdout.write('GOT:' + line + '\\r\\n');
  }
});
process.stdout.write('READY\\r\\n');
setInterval(() => {}, 1 << 30);
`;

function attachTerminal(port, token, id) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?id=${id}`, [`token.${token}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    const state = { ws, output: '' };
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'output') state.output += msg.data;
      } catch (e) {}
    });
    ws.on('open', () => resolve(state));
  });
}

function runHook(args, stdinJson) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify(stdinJson || {}));
  });
}

async function run() {
  console.log('===============================================================');
  console.log('  Tab Activity States & Plan Usage Meters Suite');
  console.log('===============================================================');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_act_'));

  // ── Part 1: Claude launch config carries the hook + status line settings ──
  console.log('\n[Part 1] Claude terminals get activity hooks and the usage relay');
  const tm = new TerminalManager({ cwd: PROJECT_ROOT, profileStorePath: path.join(tmp, 'p0.json'), geminiSettingsPath: path.join(tmp, 'home', '.gemini', 'settings.json'), homeDir: path.join(tmp, 'home') });
  tm.setWorkbenchConnection({ port: 65001, sessionToken: 'b'.repeat(48) });
  const cfg = tm.getTerminalConfig('claude', tmp);
  const si = cfg.args.indexOf('--settings');
  assert(si > -1, 'Claude is launched with --settings');
  const settings = JSON.parse(fs.readFileSync(cfg.args[si + 1], 'utf8'));
  const stopHook = settings.hooks.Stop[0].hooks[0];
  assert(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop'].every(e => settings.hooks[e]), 'Hooks registered for prompt, tools, notifications and stop');
  // BUG-022: exec form (command + args), so no shell (PowerShell or Git Bash) parses it.
  const stopArgs = stopHook.args || [];
  assert(stopHook.command === process.execPath && stopArgs[0].endsWith('agent_hook.mjs') && stopArgs.join(' ').includes('--agent claude') && stopArgs.join(' ').includes('--event Stop'), 'Hook runs node directly (exec form) and targets this terminal');
  assert(settings.statusLine && settings.statusLine.command.includes('--statusline'), 'Status line relays usage');
  await tm.shutdownAll();
  assert(!fs.existsSync(cfg.args[si + 1]), 'Settings file removed on shutdown');

  // ── Part 2: live terminal, hook events and screen heuristics ──
  console.log('\n[Part 2] Activity states from hooks and from the terminal screen');
  const echoScript = path.join(tmp, 'echo_agent.js');
  fs.writeFileSync(echoScript, ECHO_AGENT);
  const server = new WorkbenchServer({
    cwd: PROJECT_ROOT, port: 0, dbPath: path.join(tmp, 'q.db'), profileStorePath: path.join(tmp, 'p.json'),
    dispatch: { tickMs: 60000 }, usageScan: false, homeDir: path.join(tmp, 'home')
  });
  const { port, sessionToken } = await server.start();
  const H = { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken };
  const api = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch (e) {}
    return { status: r.status, data };
  };
  const events = [];
  const evWs = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, [`token.${sessionToken}`], { headers: { Origin: `http://127.0.0.1:${port}` } });
  evWs.on('message', (raw) => { try { const m = JSON.parse(raw.toString()); events.push(m); } catch (e) {} });
  const sockets = [evWs];
  const hookArgs = (id, extra) => ['--agent', id, '--port', String(port), '--token', sessionToken, ...extra];

  try {
    await api('POST', '/api/terminal-profiles', { name: 'Echo Agent', command: process.execPath, args: [echoScript], integration: 'env' });
    const a = (await api('POST', '/api/terminals', { profileId: 'echo-agent', label: 'Atlas' })).data;
    const b = (await api('POST', '/api/terminals', { profileId: 'echo-agent', label: 'Orion' })).data;
    const ta = await attachTerminal(port, sessionToken, a.id);
    const tb = await attachTerminal(port, sessionToken, b.id);
    sockets.push(ta.ws, tb.ws);
    await waitFor(() => ta.output.includes('READY') && tb.output.includes('READY'));

    const act = async () => (await api('GET', '/api/activity')).data;
    assert((await act()).claude.state === 'stopped', 'A terminal that is not running shows as stopped');
    await waitFor(async () => (await act())[a.id].state === 'idle', 6000);
    assert((await act())[a.id].state === 'idle', 'A quiet running terminal is idle');

    let r = await runHook(hookArgs(a.id, ['--event', 'PreToolUse']), { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    assert(r.code === 0 && r.out === '', 'Hook relay exits 0 and prints nothing');
    let s = (await act())[a.id];
    assert(s.state === 'working' && s.source === 'hook', 'PreToolUse hook -> working');
    assert(server.activity.hookBlocker(a.id) === 'agent is working' && server.dispatcher.activity === server.activity, 'Dispatcher will not type into an agent its hooks report as working');

    await runHook(hookArgs(a.id, ['--event', 'Notification']), { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    s = (await act())[a.id];
    assert(s.state === 'waiting' && /permission to use Bash/.test(s.reason), 'Permission notification -> waiting, with the reason');

    const transcript = path.join(tmp, 't.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Design done. Should I send the implementation to Orion?' }] } })
    ].join('\n'));
    await runHook(hookArgs(a.id, ['--event', 'Stop']), { hook_event_name: 'Stop', transcript_path: transcript });
    s = (await act())[a.id];
    assert(s.state === 'waiting' && /question/i.test(s.reason), 'Stop after a question -> waiting ("Asked you a question")');

    await runHook(hookArgs(a.id, ['--event', 'Notification']), { hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    assert((await act())[a.id].state === 'waiting', 'Idle reminder keeps a pending question as waiting');

    fs.appendFileSync(transcript, '\n' + JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] } }));
    await runHook(hookArgs(a.id, ['--event', 'Stop']), { hook_event_name: 'Stop', transcript_path: transcript });
    assert((await act())[a.id].state === 'idle', 'Stop without a question -> idle');

    const bad = await api('POST', '/api/agent-events', { agentId: 'nobody', event: 'Stop' });
    assert(bad.status === 404, 'Events for unknown terminals are rejected');

    // Screen heuristics (no hooks for this terminal)
    tb.ws.send(JSON.stringify({ type: 'input', data: 'WORK\r' }));
    const sawWorking = await waitFor(async () => (await act())[b.id].state === 'working', 5000, 100);
    assert(sawWorking, 'Fresh output (not just echo) -> working');
    await waitFor(async () => (await act())[b.id].state === 'idle', 9000);
    assert((await act())[b.id].state === 'idle', 'Back to idle once the output stops');
    tb.ws.send(JSON.stringify({ type: 'input', data: 'ASK\r' }));
    await waitFor(async () => (await act())[b.id].state === 'waiting', 6000);
    s = (await act())[b.id];
    assert(s.state === 'waiting' && s.source === 'screen', 'Permission-style prompt on screen -> waiting');

    assert(events.some(m => m.type === 'agent_activity' && m.payload[a.id]), 'agent_activity events are broadcast to the UI');

    // ── Part 3: Claude status line -> usage meters ──
    console.log('\n[Part 3] Usage meters');
    const reset = Math.floor(Date.now() / 1000) + 3600;
    r = await runHook(hookArgs(a.id, ['--statusline']), {
      model: { display_name: 'Opus' },
      context_window: { used_percentage: 37.4 },
      rate_limits: { five_hour: { used_percentage: 42, resets_at: reset }, seven_day: { used_percentage: 18.25, resets_at: reset + 86400 } }
    });
    assert(r.code === 0, 'Status line relay exits 0');
    const u = (await api('GET', '/api/usage')).data;
    const claude = u.providers.claude;
    assert(claude && claude.windows[0].label === '5h' && claude.windows[0].pct === 42 && claude.windows[0].resetsAt === reset * 1000, 'Claude 5-hour window recorded with its reset time');
    assert(claude.windows[1].label === 'Week' && claude.windows[1].pct === 18.3, 'Claude weekly window recorded');
    assert(u.context[a.id] && u.context[a.id].pct === 37.4, 'Per-terminal context use recorded');
    assert(events.some(m => m.type === 'usage_status'), 'usage_status events are broadcast');

    const set = await api('POST', '/api/settings', { geminiDailyLimit: 1500 });
    assert(set.status === 200 && set.data.geminiDailyLimit === 1500, 'Gemini daily limit is a setting');
    assert((await api('POST', '/api/settings', { geminiDailyLimit: -3 })).status === 400, 'Invalid daily limit rejected');
  } catch (e) {
    console.error('Unexpected error:', e);
    failed++;
  } finally {
    for (const s of sockets) { try { s.close(); } catch (e) {} }
    await server.shutdown();
  }

  // ── Part 4: Codex and Gemini scanners against a fake home folder ──
  console.log('\n[Part 4] Codex session logs and Gemini estimate');
  const home = path.join(tmp, 'fakehome');
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '03');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'rollout-2026-12-03T10-00-00-abc.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: {} }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 61.5, window_minutes: 300, resets_in_seconds: 1200 }, secondary: { used_percent: 9, window_minutes: 10080, resets_at: 1797000000 } } } })
  ].join('\n'));
  const chats = path.join(home, '.gemini', 'tmp', 'proj', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(chats, 'session-x.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: nowIso }),
    JSON.stringify({ type: 'gemini', timestamp: nowIso, tokens: { total: 1000 } }),
    JSON.stringify({ type: 'gemini', timestamp: nowIso, tokens: { total: 500 } }),
    JSON.stringify({ type: 'gemini', timestamp: '2020-01-01T00:00:00Z', tokens: { total: 9 } })
  ].join('\n'));
  let limit = 100;
  const ut = new UsageTracker({ homeDir: home, getSetting: () => limit });
  ut.scan();
  const snap = ut.snapshot();
  assert(snap.providers.codex && snap.providers.codex.windows[0].label === '5h' && snap.providers.codex.windows[0].pct === 61.5, 'Codex 5-hour window read from the session log');
  assert(snap.providers.codex.windows[1].label === 'Week' && snap.providers.codex.windows[1].resetsAt === 1797000000 * 1000, 'Codex weekly window and reset time');
  const g = snap.providers.gemini;
  assert(g && g.estimate === true && g.windows[0].used === 2 && g.windows[0].pct === 2 && g.tokensToday === 1500, 'Gemini: only today\'s model requests are counted, as an estimate');
  limit = 4;
  ut.scan();
  assert(ut.snapshot().providers.gemini.windows[0].pct === 50, 'Gemini estimate follows the configured daily limit');
  const nm = usageInternals.nextPacificMidnight(Date.now());
  assert(nm > Date.now() && nm - Date.now() <= 25 * 3600 * 1000 && usageInternals.pacificDay(nm) !== usageInternals.pacificDay(Date.now()), 'Gemini reset is the next midnight Pacific');

  // ── Part 5: time limits pause while the worker waits for you; late reports reach the parent ──
  console.log('\n[Part 5] Waiting on you pauses the time limit; late results are forwarded');
  const ws5 = path.join(tmp, 'ws5');
  fs.mkdirSync(ws5, { recursive: true });
  const store5 = new WorkStore({ dbPath: ':memory:' });
  const ic = new IntercomService({ cwd: ws5, store: store5, executionTimeoutMs: 200, eventBroadcaster: () => {} });
  ic.registerAgent({ agentId: 'claude', sessionId: 's_c', pid: 1, cwd: ws5 });
  ic.registerAgent({ agentId: 'gemini', sessionId: 's_g', pid: 2, cwd: ws5 });
  let humanWaiting = true;
  ic.waitingOnHuman = () => humanWaiting;
  const t5 = ic.createDelegation({ fromAgent: 'claude', toAgent: 'gemini', instructions: 'Long job', cwd: ws5, requiresApproval: false, executionTimeoutMs: 200 });
  if (t5.state === 'APPROVAL_REQUESTED') ic.approveDelegation({ correlationId: t5.correlationId });
  ic.claimTask({ agentId: 'gemini', sessionId: 's_g', correlationId: t5.correlationId, cwd: ws5 });
  ic._checkLifecycleTimeouts(); // the periodic check notices the wait as soon as it starts
  await sleep(450);
  ic._checkLifecycleTimeouts();
  assert(['CLAIMED', 'RUNNING'].includes(ic.getDelegation(t5.correlationId).state), 'No timeout while the worker is waiting on the human');
  humanWaiting = false;
  ic._checkLifecycleTimeouts();
  assert(['CLAIMED', 'RUNNING'].includes(ic.getDelegation(t5.correlationId).state) && ic.getDelegation(t5.correlationId).pausedMs >= 400, 'Waiting time is added to the paused time, not the elapsed time');
  await sleep(300);
  // BUG-036: the timeout decision first checks (async git) whether the worker is still editing
  // files, so it can take a tick or two; tick until decided (bounded).
  for (let i = 0; i < 60 && ic.getDelegation(t5.correlationId).state !== 'TIMED_OUT'; i++) {
    ic._checkLifecycleTimeouts();
    if (ic.getDelegation(t5.correlationId).state !== 'TIMED_OUT') await sleep(50);
  }
  assert(ic.getDelegation(t5.correlationId).state === 'TIMED_OUT', 'The limit still applies to actual working time');

  const enqueued = [];
  const fakeTerminals = { hasInstance: () => true, getInstance: (id) => ({ id, integration: 'claude', autoPickup: true }), listAgentInstances: () => [] };
  const disp = new WorkDispatcher({ intercom: ic, terminalManager: fakeTerminals, store: store5 });
  disp._enqueue = (d) => { enqueued.push(d); return 1; };
  disp._isAgentTerminal = () => true;
  ic.events.on('task:late_completed', (e) => disp._handleLateCompleted(e));
  const late = ic.completeTask({ agentId: 'gemini', sessionId: 's_g', correlationId: t5.correlationId, summary: 'Finished anyway', modifiedFiles: ['a.sql'] });
  assert(late.lateRecorded === true, 'Completion after the timeout is recorded');
  const lr = enqueued.find(d => d.kind === 'late_report');
  assert(lr && lr.terminalId === 'claude' && lr.message.includes('Late report') && lr.message.includes('Finished anyway') && lr.message.includes('a.sql'), 'Late report with the summary and files is queued for the delegating terminal');
  ic.completeTask({ agentId: 'gemini', sessionId: 's_g', correlationId: t5.correlationId, summary: 'again' });
  assert(enqueued.filter(d => d.kind === 'late_report').length === 1, 'Only one late report per task');
  await ic.shutdown?.(); // waits for its final save, so the folder can be deleted

  // ── Part 7: a task's time limit pauses while it waits for work it delegated (BUG-004) ──
  console.log('\n[Part 7] Waiting for a delegated sub-task pauses the delegator\'s time limit');
  {
    const ws7 = path.join(tmp, 'ws7');
    fs.mkdirSync(ws7, { recursive: true });
    const store7 = new WorkStore({ dbPath: ':memory:' });
    const ic7 = new IntercomService({ cwd: ws7, store: store7, executionTimeoutMs: 300, eventBroadcaster: () => {} });
    ic7.registerAgent({ agentId: 'claude', sessionId: 's_c7', pid: 1, cwd: ws7 });
    ic7.registerAgent({ agentId: 'gemini', sessionId: 's_g7', pid: 2, cwd: ws7 });
    let claudeBusy = false;
    ic7.agentBusy = (id) => id === 'claude' && claudeBusy;
    const approve = (t) => { if (t.state === 'APPROVAL_REQUESTED') ic7.approveDelegation({ correlationId: t.correlationId }); };
    const state = (t) => ic7.getDelegation(t.correlationId).state;

    // You give Claude a task; Claude starts it, then hands part of it to Gemini
    const parent = ic7.createDelegation({ fromAgent: 'user', toAgent: 'claude', instructions: 'Coordinate', cwd: ws7, requiresApproval: false, executionTimeoutMs: 300 });
    approve(parent);
    ic7.claimTask({ agentId: 'claude', sessionId: 's_c7', correlationId: parent.correlationId, cwd: ws7 });
    await sleep(20);
    const sub = ic7.createDelegation({ fromAgent: 'claude', toAgent: 'gemini', instructions: 'Long analysis', cwd: ws7, requiresApproval: false, executionTimeoutMs: 5000 });
    approve(sub);
    assert(ic7.getOpenSubtasks(ic7.getDelegation(parent.correlationId)).length === 1, 'The hand-off is recognised as a sub-task of the running task');
    ic7.claimTask({ agentId: 'gemini', sessionId: 's_g7', correlationId: sub.correlationId, cwd: ws7 });
    ic7._checkLifecycleTimeouts();
    await sleep(500); // longer than the parent's 300 ms budget
    ic7._checkLifecycleTimeouts();
    assert(['CLAIMED', 'RUNNING'].includes(state(parent)), 'The delegator does not time out while it only waits for the sub-task');
    assert(ic7.getDelegation(parent.correlationId).pauseReason === 'subtasks', 'The pause is recorded as waiting for delegated work');

    // Claude works on something else in parallel: its clock runs again
    claudeBusy = true;
    ic7._checkLifecycleTimeouts();
    const pausedAfterFirstWait = ic7.getDelegation(parent.correlationId).pausedMs;
    assert(pausedAfterFirstWait >= 450, 'The waiting time is added to the paused time');
    await sleep(400);
    await settleTimeout(ic7, parent.correlationId);
    assert(state(parent) === 'TIMED_OUT', 'Time spent working in parallel still counts against the limit');

    // A second delegator, this time blocked in a waiting delegate call: always paused
    const p2 = ic7.createDelegation({ fromAgent: 'user', toAgent: 'claude', instructions: 'Coordinate again', cwd: ws7, requiresApproval: false, executionTimeoutMs: 300 });
    approve(p2);
    ic7.claimTask({ agentId: 'claude', sessionId: 's_c7', correlationId: p2.correlationId, cwd: ws7 });
    await sleep(20);
    const s2 = ic7.createDelegation({ fromAgent: 'claude', toAgent: 'gemini', instructions: 'Inline job', cwd: ws7, requiresApproval: false, executionTimeoutMs: 5000 });
    approve(s2);
    const origInline = ic7.isAwaitedInline.bind(ic7);
    ic7.isAwaitedInline = (t) => t.correlationId === s2.correlationId || origInline(t);
    claudeBusy = true; // the spinner of a waiting tool call looks busy, but it is only waiting
    ic7._checkLifecycleTimeouts();
    await sleep(450);
    ic7._checkLifecycleTimeouts();
    assert(['CLAIMED', 'RUNNING'].includes(state(p2)), 'A delegator blocked in a waiting delegate call is paused even though its spinner is moving');

    // Once the sub-task finishes, the clock runs again
    ic7.claimTask({ agentId: 'gemini', sessionId: 's_g7', correlationId: s2.correlationId, cwd: ws7 });
    ic7.completeTask({ agentId: 'gemini', sessionId: 's_g7', correlationId: s2.correlationId, summary: 'done' });
    ic7._checkLifecycleTimeouts();
    assert(ic7.getDelegation(p2.correlationId).humanWaitSince === null, 'The clock resumes when the sub-task is finished');
    await sleep(400);
    await settleTimeout(ic7, p2.correlationId);
    assert(state(p2) === 'TIMED_OUT', 'After the sub-task the limit applies normally again');
    await ic7.shutdown?.();
  }

  // ── Part 6: an interrupted Claude turn (no Stop hook) must not block the queue ──
  console.log('\n[Part 6] A "working" hook the terminal disproves does not block new work');
  {
    let clock = 1_000_000;
    const term = { status: 'RUNNING', lastOutputAt: clock, lastUserInputAt: clock };
    const fakeTm = { getActivity: () => term, getScreenTail: () => '', listInstances: () => [{ id: 'claude' }] };
    const aa = new AgentActivity({ terminalManager: fakeTm, intercom: null, now: () => clock });
    aa.recordHook('claude', { event: 'UserPromptSubmit' });
    assert(aa.hookBlocker('claude') === 'agent is working', 'Right after a prompt the agent counts as working');
    clock += 30_000; term.lastOutputAt = clock - 500;
    assert(aa.hookBlocker('claude') === 'agent is working', 'Still working while the spinner keeps redrawing');
    clock += 60_000; // turn interrupted: no Stop hook and the screen goes quiet
    assert(aa.hookBlocker('claude') === null, 'A silent terminal clears a stale "working" hook');
    assert(aa.compute('claude').state === 'idle', 'The tab shows idle again');
    aa.recordHook('claude', { event: 'Notification', notificationType: 'permission_prompt', message: 'Needs your permission' });
    clock += 120_000;
    assert(/waiting/.test(aa.hookBlocker('claude') || ''), 'A quiet terminal waiting for permission still counts as waiting');
  }

  // BUG-036: a timeout's async `git status` may still have ws7 as its working folder (locked on Windows).
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  console.log('\n===============================================================');
  console.log(`  ACTIVITY & USAGE SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
