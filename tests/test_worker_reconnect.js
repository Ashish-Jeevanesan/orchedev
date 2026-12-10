// tests/test_worker_reconnect.js
// BUG-042: Worker restart resilience (exit 199 and planned restarts preserve active tasks)

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { IntercomService, DelegationState } from '../server/intercom_service.js';
import { WorkStore } from '../server/work_store.js';
import { WorkbenchServer } from '../server/server.js';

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
  console.log('=== test_worker_reconnect.js ===');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 1: Unit tests on IntercomService
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 1: Unit IntercomService ---');
  const tmpUnit = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_unit_reconn_'));
  // (Apollo) Part 1 has no try/finally: remove the folder on any exit, including a thrown error.
  process.on('exit', () => fs.rmSync(tmpUnit, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const store = new WorkStore({ inMemory: true });
  const intercom = new IntercomService({
    cwd: tmpUnit,
    store,
    queueMode: true,
    timeouts: { workerReconnectGraceMs: 250 }
  });

  const reconnectedEvents = [];
  intercom.events.on('task:worker_reconnected', (evt) => reconnectedEvents.push(evt));

  // 1.1 Grace disconnect, then re-register with new session -> RUNNING, WORKER_RECONNECTED, completeTask succeeds
  intercom.registerAgent({ agentId: 'gemini', sessionId: 's_init', pid: 1001 });
  const task1 = {
    correlationId: 'CORR_UNIT_1',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_init',
    claimedBySession: 's_init',
    instructions: 'Task 1',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 5000,
    createdAt: Date.now() - 6000,
    executionTimeoutMs: 60000,
    pausedMs: 0,
    humanWaitSince: null
  };
  intercom.delegations.set(task1.correlationId, task1);

  const disconnOk = intercom.disconnectAgent({ agentId: 'gemini', sessionId: 's_init', tasks: 'grace' });
  assert(disconnOk, '1.1 disconnectAgent returned true');
  assert(task1.state === DelegationState.RUNNING, '1.1 Task remains RUNNING during grace disconnect');
  assert(!!task1.reconnectWaitUntil, '1.1 task.reconnectWaitUntil set');
  assert(!!task1.humanWaitSince, '1.1 task.humanWaitSince set to pause execution clock');

  await delay(50);
  intercom.registerAgent({ agentId: 'gemini', sessionId: 's_reconnected', pid: 1002 });
  assert(task1.state === DelegationState.RUNNING, '1.1 Task remains RUNNING after agent re-registration');
  assert(task1.reconnectWaitUntil === null, '1.1 task.reconnectWaitUntil cleared on re-registration');
  assert(task1.humanWaitSince === null, '1.1 task.humanWaitSince cleared and clock resumed');
  assert(task1.pausedMs > 0, `1.1 task.pausedMs accumulated pause duration (${task1.pausedMs}ms)`);
  assert(task1.toSessionId === 's_reconnected', '1.1 task.toSessionId updated to new session');
  assert(reconnectedEvents.length === 1 && reconnectedEvents[0].task.correlationId === 'CORR_UNIT_1', '1.1 task:worker_reconnected event emitted');

  const compRes = intercom.completeTask({
    agentId: 'gemini',
    sessionId: 's_reconnected',
    correlationId: 'CORR_UNIT_1',
    summary: 'Task 1 done',
    modifiedFiles: ['a.txt']
  });
  assert(compRes.state === DelegationState.COMPLETED, '1.1 completeTask with new session succeeds');

  // 1.2 No re-register, deadline passes -> FAILED with "did not reconnect"
  const task2 = {
    correlationId: 'CORR_UNIT_2',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_reconnected',
    claimedBySession: 's_reconnected',
    instructions: 'Task 2',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 5000,
    createdAt: Date.now() - 6000,
    executionTimeoutMs: 60000,
    pausedMs: 0,
    humanWaitSince: null
  };
  intercom.delegations.set(task2.correlationId, task2);

  intercom.disconnectAgent({ agentId: 'gemini', sessionId: 's_reconnected', tasks: 'grace' });
  assert(task2.state === DelegationState.RUNNING, '1.2 Task initially in grace period');
  await delay(300); // Exceeds workerReconnectGraceMs = 250ms
  intercom._checkLifecycleTimeouts();
  assert(task2.state === DelegationState.FAILED, '1.2 Task FAILED after grace deadline expired');
  assert(task2.error && task2.error.includes('did not reconnect'), `1.2 Error specifies did not reconnect: ${task2.error}`);

  // 1.3 'fail' disconnect -> FAILED immediately
  intercom.registerAgent({ agentId: 'gemini', sessionId: 's_fail', pid: 1003 });
  const task3 = {
    correlationId: 'CORR_UNIT_3',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_fail',
    claimedBySession: 's_fail',
    instructions: 'Task 3',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 5000,
    createdAt: Date.now() - 6000,
    executionTimeoutMs: 60000,
    pausedMs: 0,
    humanWaitSince: null
  };
  intercom.delegations.set(task3.correlationId, task3);

  intercom.disconnectAgent({ agentId: 'gemini', sessionId: 's_fail', tasks: 'fail' });
  assert(task3.state === DelegationState.FAILED, '1.3 Task FAILED immediately on tasks: fail disconnect');
  assert(task3.error.includes('disconnected during execution'), `1.3 Error notes disconnected: ${task3.error}`);

  // 1.4 abandonReconnect -> FAILED immediately with given error
  intercom.registerAgent({ agentId: 'gemini', sessionId: 's_ab', pid: 1004 });
  const task4 = {
    correlationId: 'CORR_UNIT_4',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_ab',
    claimedBySession: 's_ab',
    instructions: 'Task 4',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 5000,
    createdAt: Date.now() - 6000,
    executionTimeoutMs: 60000,
    pausedMs: 0,
    humanWaitSince: null
  };
  intercom.delegations.set(task4.correlationId, task4);

  intercom.disconnectAgent({ agentId: 'gemini', sessionId: 's_ab', tasks: 'grace' });
  assert(task4.state === DelegationState.RUNNING, '1.4 Task in grace before abandon');
  const abCount = intercom.abandonReconnect('gemini', 'Process exited (code 1) during execution');
  assert(abCount === 1, '1.4 abandonReconnect returned 1 affected task');
  assert(task4.state === DelegationState.FAILED, '1.4 Task FAILED immediately on abandonReconnect');
  assert(task4.error.includes('exited (code 1)'), `1.4 Error specifies abandon reason: ${task4.error}`);

  // 1.5 expectReconnect, then a 'fail' disconnect -> still grace
  intercom.registerAgent({ agentId: 'gemini', sessionId: 's_exp', pid: 1005 });
  const task5 = {
    correlationId: 'CORR_UNIT_5',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_exp',
    claimedBySession: 's_exp',
    instructions: 'Task 5',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 5000,
    createdAt: Date.now() - 6000,
    executionTimeoutMs: 60000,
    pausedMs: 0,
    humanWaitSince: null
  };
  intercom.delegations.set(task5.correlationId, task5);

  intercom.expectReconnect('gemini', 'approval mode switch');
  intercom.disconnectAgent({ agentId: 'gemini', sessionId: 's_exp', tasks: 'fail' });
  assert(task5.state === DelegationState.RUNNING, '1.5 Task enters grace even with tasks: fail because expectReconnect was called');
  assert(task5.reconnectReason === 'approval mode switch', `1.5 task.reconnectReason captured planned reason: ${task5.reconnectReason}`);

  // 1.6 Task in reconnect wait does not time out past budget
  const task6 = {
    correlationId: 'CORR_UNIT_6',
    fromAgent: 'claude',
    toAgent: 'gemini',
    toSessionId: 's_exp',
    claimedBySession: 's_exp',
    instructions: 'Task 6',
    state: DelegationState.RUNNING,
    startedAt: Date.now() - 200, // Budget is 100ms
    createdAt: Date.now() - 250,
    executionTimeoutMs: 100,
    pausedMs: 0,
    reconnectWaitUntil: Date.now() + 10000,
    reconnectReason: 'long grace test',
    humanWaitSince: null
  };
  intercom.delegations.set(task6.correlationId, task6);
  intercom._checkLifecycleTimeouts();
  assert(task6.state === DelegationState.RUNNING, '1.6 Task in reconnect wait does not time out despite elapsed > budget');

  await intercom.shutdown();
  fs.rmSync(tmpUnit, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

  // ──────────────────────────────────────────────────────────────────────────
  // Part 2: Server integration with real WorkbenchServer and stub CLI
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 2: Server Integration (real ConPTY + stub CLI) ---');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_reconn_srv_'));
  const tmpHome = path.join(tmpBase, 'home');
  const tmpProj = path.join(tmpBase, 'project');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpProj, { recursive: true });

  const server = new WorkbenchServer({
    cwd: tmpProj,
    homeDir: tmpHome,
    port: 0,
    cliOverrides: { gemini: STUB_CLI }
  });

  await server.start();

  try {
    const term = server.terminalManager.startTerminal('gemini', { cwd: tmpProj });
    assert(term.status === 'RUNNING', 'Setup: Gemini terminal running with stub CLI');

    // ── 2.1 Exit 199 relaunch preserves RUNNING task and delivers notice ──
    console.log('\n--- 2.1 Exit 199 relaunch preserves RUNNING task ---');
    const port = server.server.address().port;
    const token = server.sessionToken;

    // Register initial bridge session for gemini via REST API
    const regRes1 = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: 'mcp_gemini_srv_1',
        pid: term.pid,
        cwd: tmpProj
      })
    });
    assert(regRes1.ok, '2.1 Initial bridge registration succeeded');

    const srvTask1 = {
      correlationId: 'CORR_SRV_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: 'mcp_gemini_srv_1',
      claimedBySession: 'mcp_gemini_srv_1',
      instructions: 'Server task 1',
      cwd: tmpProj,
      state: DelegationState.RUNNING,
      startedAt: Date.now() - 5000,
      createdAt: Date.now() - 6000,
      executionTimeoutMs: 60000,
      pausedMs: 0,
      humanWaitSince: null
    };
    server.intercomService.delegations.set(srvTask1.correlationId, srvTask1);

    // Bridge sends disconnect (as Gemini MCP child closing down)
    const disconnRes = await fetch(`http://127.0.0.1:${port}/api/intercom/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: 'mcp_gemini_srv_1' })
    });
    assert(disconnRes.ok, '2.1 Bridge disconnect endpoint accepted');
    assert(srvTask1.state === DelegationState.RUNNING, '2.1 Task remains RUNNING during bridge disconnect grace');

    // Gemini process exits with 199
    server.terminalManager.write('gemini', 'exit 199\r\n');

    // Wait for OrcheDev to relaunch gemini
    const relaunched = await waitFor(() => {
      const st = server.terminalManager.getStatus('gemini');
      return st && st.status === 'RUNNING' && st.pid !== term.pid;
    }, 8000);
    assert(relaunched, '2.1 OrcheDev relaunched gemini after exit 199');
    assert(srvTask1.state === DelegationState.RUNNING, '2.1 Task still RUNNING during relaunch window');

    // New bridge re-registers with new session ID
    const newTerm = server.terminalManager.terminals.get('gemini');
    const regRes2 = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: 'mcp_gemini_srv_2',
        pid: newTerm.pid,
        cwd: tmpProj
      })
    });
    assert(regRes2.ok, '2.1 Relaunched bridge registered with new session ID');
    assert(srvTask1.state === DelegationState.RUNNING, '2.1 Task remains RUNNING after bridge re-registration');
    assert(srvTask1.toSessionId === 'mcp_gemini_srv_2', '2.1 Task updated to new session ID');

    // Wait for WorkDispatcher to deliver the reconnected message into gemini stub
    const echoSeen = await waitFor(() => {
      const tail = server.terminalManager.getScreenTail('gemini', 2000);
      return tail.includes('You were restarted') || tail.includes('worker_reconnected');
    }, 8000);
    assert(echoSeen, '2.1 Reconnected notice typed into relaunched gemini stub');

    // Clean up task 1 and wait for injection to settle
    srvTask1.state = DelegationState.COMPLETED;
    await delay(1200);

    // ── 2.2 Stub exits 1 -> task FAILED with exited (code 1) ──
    console.log('\n--- 2.2 Exit 1 crash fails task immediately ---');
    const srvTask2 = {
      correlationId: 'CORR_SRV_2',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: 'mcp_gemini_srv_2',
      claimedBySession: 'mcp_gemini_srv_2',
      instructions: 'Server task 2',
      cwd: tmpProj,
      state: DelegationState.RUNNING,
      startedAt: Date.now() - 5000,
      createdAt: Date.now() - 6000,
      executionTimeoutMs: 60000,
      pausedMs: 0,
      humanWaitSince: null
    };
    server.intercomService.delegations.set(srvTask2.correlationId, srvTask2);

    // Bridge disconnects with grace first (MCP child shuts down before process exit)
    await fetch(`http://127.0.0.1:${port}/api/intercom/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: 'mcp_gemini_srv_2' })
    });
    assert(srvTask2.state === DelegationState.RUNNING, '2.2 Task initially enters grace on bridge disconnect');

    server.terminalManager.write('gemini', 'exit 1\r\n');
    const failedExit1 = await waitFor(() => {
      return srvTask2.state === DelegationState.FAILED;
    }, 4000);
    assert(failedExit1, '2.2 Task marked FAILED after exit 1');
    assert(srvTask2.error && srvTask2.error.includes('code 1'), `2.2 Error reports exit code 1: ${srvTask2.error}`);
    await waitFor(() => server.terminalManager.getStatus('gemini').status === 'EXITED', 4000);

    // ── 2.3 User restart through POST /api/terminals/gemini/restart -> FAILED at once ──
    console.log('\n--- 2.3 User restart fails task immediately ---');
    const srvTerm3 = server.terminalManager.startTerminal('gemini', { cwd: tmpProj });
    assert(srvTerm3.status === 'RUNNING', '2.3 Fresh gemini terminal started');

    const reg3Res = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: 'mcp_gemini_srv_3',
        pid: srvTerm3.pid,
        cwd: tmpProj
      })
    });
    assert(reg3Res.ok, '2.3 Bridge registration for terminal 3 succeeded');

    const srvTask3 = {
      correlationId: 'CORR_SRV_3',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: 'mcp_gemini_srv_3',
      claimedBySession: 'mcp_gemini_srv_3',
      instructions: 'Server task 3',
      cwd: tmpProj,
      state: DelegationState.RUNNING,
      startedAt: Date.now() - 5000,
      createdAt: Date.now() - 6000,
      executionTimeoutMs: 60000,
      pausedMs: 0,
      humanWaitSince: null
    };
    server.intercomService.delegations.set(srvTask3.correlationId, srvTask3);

    const userRestartRes = await fetch(`http://127.0.0.1:${port}/api/terminals/gemini/restart`, {
      method: 'POST',
      headers: { 'X-Session-Token': token }
    });
    assert(userRestartRes.ok, '2.3 User restart endpoint returned 200');
    assert(srvTask3.state === DelegationState.FAILED, '2.3 Task FAILED immediately on user restart');

    // ── 2.4 (Apollo) Planned restart (approval mode switch) mid-task keeps the task ──
    // expectReconnect -> release (grace) -> restartTerminal kills the old process -> the exit
    // listener runs for that kill. The plan must survive the first disconnect, or the exit
    // listener abandons the task (BUG-035 runs this switch in the middle of a task).
    console.log('--- 2.4 Approval mode switch mid-task keeps the task ---');
    await waitFor(() => (server.terminalManager.getScreenTail('gemini', 500) || '').includes('>'), 8000);
    const term4 = server.terminalManager.terminals.get('gemini');
    const reg4Res = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: 'mcp_gemini_srv_4', pid: term4.pid, cwd: tmpProj })
    });
    assert(reg4Res.ok, '2.4 Bridge registration for terminal 4 succeeded');
    const srvTask4 = {
      correlationId: 'CORR_SRV_4', fromAgent: 'claude', toAgent: 'gemini',
      toSessionId: 'mcp_gemini_srv_4', claimedBySession: 'mcp_gemini_srv_4',
      instructions: 'Server task 4', cwd: tmpProj, state: DelegationState.RUNNING,
      startedAt: Date.now() - 5000, createdAt: Date.now() - 6000, executionTimeoutMs: 60000,
      pausedMs: 0, humanWaitSince: null
    };
    server.intercomService.delegations.set(srvTask4.correlationId, srvTask4);
    await server._switchGeminiApprovalMode('gemini', 'yolo', 'test planned restart');
    await delay(1500); // let the old process's exit listener run
    assert(srvTask4.state === DelegationState.RUNNING, `2.4 Task still RUNNING after the approval switch restart (state: ${srvTask4.state}, error: ${srvTask4.error || '-'})`);
    assert(!!srvTask4.reconnectWaitUntil, '2.4 Task is waiting for the worker to reconnect');
    const term5 = server.terminalManager.terminals.get('gemini');
    await waitFor(() => (server.terminalManager.getScreenTail('gemini', 500) || '').includes('>'), 8000);
    const reg5Res = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: 'mcp_gemini_srv_5', pid: term5.pid, cwd: tmpProj })
    });
    assert(reg5Res.ok && srvTask4.state === DelegationState.RUNNING && !srvTask4.reconnectWaitUntil, '2.4 Worker reconnected; task RUNNING and no longer waiting');
    const notice4 = await waitFor(() => (server.terminalManager.getScreenTail('gemini', 3000) || '').includes('was not run'), 10000);
    assert(notice4, '2.4 Approval-switch notice ("…was not run…") typed into the relaunched worker');
    srvTask4.state = DelegationState.COMPLETED;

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
