// tests/test_gemini_turn_stall.js
// BUG-040: Stall detection when Gemini stops mid-task & turn nudge in Sleep Mode

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { DelegationState } from '../server/intercom_service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB_CLI = path.join(__dirname, 'helpers', 'stub_cli.mjs');

let passed = 0;
let failed = 0;

function assert(cond, desc) {
  if (cond) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (e) {}
    await delay(step);
  }
  return false;
}

async function main() {
  console.log('=== test_gemini_turn_stall.js ===');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_stall_test_'));
  const tmpHome = path.join(tmpBase, 'home');
  const tmpProj = path.join(tmpBase, 'project');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpProj, { recursive: true });

  const events = [];
  const server = new WorkbenchServer({
    cwd: tmpProj,
    homeDir: tmpHome,
    port: 0,
    cliOverrides: { gemini: STUB_CLI }
  });

  const origBroadcast = server.broadcastEvent.bind(server);
  server.broadcastEvent = (type, payload) => {
    events.push({ type, payload });
    return origBroadcast(type, payload);
  };

  await server.start();

  try {
    const term = server.terminalManager.startTerminal('gemini', { cwd: tmpProj });
    assert(term.status === 'RUNNING', 'Setup: Gemini terminal running with stub CLI');
    // (Apollo) The stub has no MCP bridge; register a peer as the bridge would, so the
    // dispatcher can deliver to it (otherwise its "MCP bridge not online" blocker holds).
    server.intercomService.registerAgent({ agentId: 'gemini', sessionId: 's_stub_gemini', pid: term.pid, cwd: tmpProj });

    // Create a RUNNING task for gemini
    const task1 = {
      correlationId: 'CORR_TEST_STALL_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Fix memory leak',
      cwd: tmpProj,
      state: DelegationState.RUNNING,
      startedAt: Date.now() - 10000,
      createdAt: Date.now() - 12000,
      executionTimeoutMs: 1800000,
      pausedMs: 0,
      humanWaitSince: null
    };
    server.intercomService.delegations.set(task1.correlationId, task1);

    // ── 2.1 Title working -> ready plus error line -> GEMINI:TURN_ABORTED ──
    console.log('\n--- 2.1 API error mid-task with title ready ---');
    server.terminalManager.write('gemini', 'title working\r\n');
    const titleWorkingOk = await waitFor(() => server.terminalManager.getActivity('gemini')?.titleState === 'working', 3000);
    assert(titleWorkingOk, '2.1 Title updated to working');

    server.terminalManager.write('gemini', 'apierror EBUSY: resource locked, open chat.jsonl\r\n');
    await delay(200);

    server.terminalManager.write('gemini', 'title ready\r\n');
    const titleReadyOk = await waitFor(() => server.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    assert(titleReadyOk, '2.1 Title updated to ready');

    // Fast-forward titleAt to simulate 5.5s of ready state
    const termRec = server.terminalManager.terminals.get('gemini');
    termRec.geminiTitleAt = Date.now() - 5500;

    server._checkGeminiTurnEnd('gemini');

    const stall1 = server._geminiStalls.get('gemini');
    assert(!!stall1, '2.1 Stall detected and recorded in _geminiStalls');
    assert(stall1?.error.includes('EBUSY: resource locked'), `2.1 Stall error captured: ${stall1?.error}`);

    const act = server.activity.compute('gemini');
    assert(act.state === 'waiting', '2.1 Activity state became waiting');
    assert(act.reason && act.reason.includes('EBUSY: resource locked'), `2.1 Activity reason includes error: ${act.reason}`);

    // ── 2.2 Clock pauses (humanWaitSince set) ──
    console.log('\n--- 2.2 Task execution clock pauses ---');
    server.intercomService._checkLifecycleTimeouts();
    assert(!!task1.humanWaitSince, '2.2 task1.humanWaitSince set while waiting on human');

    // ── 2.3 In Sleep Mode, exactly one turn_nudge queued in outbox ──
    console.log('\n--- 2.3 Sleep Mode turn nudge ---');
    server._geminiSleepMode = true;
    // Clear stall state so we test Sleep Mode stall detection flow
    server._geminiStalls.delete('gemini');
    delete task1._turnNudged;
    termRec.geminiTitleAt = Date.now() - 5500;

    server._checkGeminiTurnEnd('gemini');

    const pendingDeliveries = server.store.pendingDeliveries();
    const nudge = pendingDeliveries.find((d) => d.terminalId === 'gemini' && d.kind === 'turn_nudge');
    assert(!!nudge, '2.3 Exactly one turn_nudge delivery queued in outbox');
    assert(nudge?.message.includes('Continue it where you stopped'), `2.3 Nudge message formatted: ${nudge?.message}`);
    // (Apollo) The design asks for the nudge to be TYPED into the worker, not only queued
    const typed = await waitFor(() => (server.terminalManager.getScreenTail('gemini', 4000) || '').includes('[Echo] [OrcheDev] Your last turn ended'), 15000); // submitted (Enter sent), not just typed
    assert(typed, '2.3 Nudge was typed into the stub CLI by the dispatcher');

    // ── 2.4 Title back to working -> TURN_RESUMED and clock resumes ──
    console.log('\n--- 2.4 Title working resumes turn and clock ---');
    server.terminalManager.write('gemini', 'title working\r\n');
    await delay(200);

    server._checkGeminiTurnEnd('gemini');
    assert(!server._geminiStalls.has('gemini'), '2.4 Stall cleared after title became working');

    server.intercomService._checkLifecycleTimeouts();
    assert(!task1.humanWaitSince, '2.4 task1.humanWaitSince cleared and clock resumed');

    // ── 2.5 Second stall after nudge -> no second nudge, TURN_STALLED_AGAIN ──
    console.log('\n--- 2.5 Second stall after nudge ---');
    server.terminalManager.write('gemini', 'apierror EBUSY second error\r\n');
    await delay(100);
    server.terminalManager.write('gemini', 'title ready\r\n');
    await delay(100);
    termRec.geminiTitleAt = Date.now() - 5500;

    const outboxCountBefore = server.store.pendingDeliveries().filter((d) => d.kind === 'turn_nudge').length;
    server._checkGeminiTurnEnd('gemini');

    const outboxCountAfter = server.store.pendingDeliveries().filter((d) => d.kind === 'turn_nudge').length;
    assert(outboxCountAfter === outboxCountBefore, '2.5 Second stall does NOT queue a second turn_nudge');
    assert(server._geminiStalls.has('gemini'), '2.5 Second stall recorded and remains waiting for human');

    // ── 2.6 Sleep Mode off -> no nudge, notification only ──
    console.log('\n--- 2.6 Sleep Mode off: notification only ---');
    task1.state = DelegationState.COMPLETED;
    server._geminiSleepMode = false;
    server._geminiStalls.delete('gemini');

    const task2 = {
      correlationId: 'CORR_TEST_STALL_2',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Second task',
      cwd: tmpProj,
      state: DelegationState.RUNNING,
      startedAt: Date.now() - 10000,
      createdAt: Date.now() - 12000,
      executionTimeoutMs: 1800000,
      pausedMs: 0,
      humanWaitSince: null
    };
    server.intercomService.delegations.set(task2.correlationId, task2);

    // Ready without apierror line
    termRec.geminiTitleAt = Date.now() - 5500;
    termRec.scrollbackBuffer = 'clean prompt without api error\n';
    await delay(100);

    const outboxBefore26 = server.store.pendingDeliveries().filter((d) => d.kind === 'turn_nudge').length;
    server._checkGeminiTurnEnd('gemini');

    const outboxAfter26 = server.store.pendingDeliveries().filter((d) => d.kind === 'turn_nudge').length;
    assert(outboxAfter26 === outboxBefore26, '2.6 Sleep Mode off: no turn_nudge queued');
    const stall2 = server._geminiStalls.get('gemini');
    assert(stall2?.error === 'ended its turn without reporting', `2.6 Default error text when no API error: ${stall2?.error}`);

    // ── 2.7 An MCP tool call after title change -> no stall ──
    console.log('\n--- 2.7 MCP call after title change prevents stall ---');
    server._geminiStalls.delete('gemini');
    const peer = { lastToolCallAt: Date.now() };
    server.intercomService.activePeers.set('gemini', peer);
    termRec.geminiTitleAt = Date.now() - 6000; // older than tool call

    server._checkGeminiTurnEnd('gemini');
    assert(!server._geminiStalls.has('gemini'), '2.7 Recent MCP tool call after title ready prevents stall');

    // ── 2.8 No RUNNING task -> no stall ──
    console.log('\n--- 2.8 No RUNNING task -> no stall ---');
    task2.state = DelegationState.COMPLETED;
    peer.lastToolCallAt = 0;
    termRec.geminiTitleAt = Date.now() - 6000;

    server._checkGeminiTurnEnd('gemini');
    assert(!server._geminiStalls.has('gemini'), '2.8 No stall when agent has no RUNNING task');

    // ── 2.9 / 2.10 (Apollo) A worker that ended its turn to WAIT is not stalled ──
    console.log('--- 2.9 / 2.10 Waiting worker is not stalled ---');
    const task3 = {
      correlationId: 'CORR_TEST_STALL_3', fromAgent: 'claude', toAgent: 'gemini', instructions: 'Coordinate',
      cwd: tmpProj, state: DelegationState.RUNNING, startedAt: Date.now() - 10000, createdAt: Date.now() - 12000,
      executionTimeoutMs: 1800000, pausedMs: 0, humanWaitSince: null
    };
    server.intercomService.delegations.set(task3.correlationId, task3);
    const sub = {
      correlationId: 'CORR_TEST_STALL_SUB', fromAgent: 'gemini', toAgent: 'claude', instructions: 'Sub-task',
      cwd: tmpProj, state: DelegationState.QUEUED_FOR_CLAIM, createdAt: Date.now() - 5000
    };
    server.intercomService.delegations.set(sub.correlationId, sub);
    termRec.geminiTitleAt = Date.now() - 6000;
    server._checkGeminiTurnEnd('gemini');
    assert(!server._geminiStalls.has('gemini'), '2.9 No stall while the task has an open sub-task it delegated');
    sub.state = DelegationState.COMPLETED;
    task3.adviceStatus = 'PENDING';
    server._checkGeminiTurnEnd('gemini');
    assert(!server._geminiStalls.has('gemini'), '2.10 No stall while the worker waits for an answer from its parent');
    task3.adviceStatus = null;
    server._checkGeminiTurnEnd('gemini');
    assert(server._geminiStalls.has('gemini'), '2.10 Once nothing is awaited, the same state is a stall');
    task3.state = DelegationState.COMPLETED;

  } finally {
    await server.shutdown();
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
