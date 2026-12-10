// tests/test_manual_pickup.js
// Verification suite for BUG-014: Manual task pick-up for idle terminals.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { WorkDispatcher } from '../server/work_dispatcher.js';
import { IntercomService, DelegationState } from '../server/intercom_service.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { WorkStore } from '../server/work_store.js';
import { WorkbenchServer } from '../server/server.js';

let passed = 0;
let failed = 0;

function assert(condition, desc) {
  if (condition) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

async function runTests() {
  console.log('===============================================================');
  console.log('  Testing Manual Pick-up Suite (BUG-014)');
  console.log('===============================================================');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_pickup_test_'));
  const serverCwd = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(serverCwd, { recursive: true });

  const storePath = path.join(tmpRoot, 'pickup_test.db');
  const store = new WorkStore({ dbPath: storePath });
  const intercom = new IntercomService({ cwd: serverCwd, store });

  // Setup fake terminal manager for dispatcher unit tests
  let injected = [];
  const fakeActivity = new Map();
  const fakeScreenTails = new Map();
  const fakeInstances = new Map();

  const fakeTerminals = {
    hasInstance: (id) => fakeInstances.has(id),
    getInstance: (id) => fakeInstances.get(id),
    listAgentInstances: () => Array.from(fakeInstances.values()),
    getActivity: (id) => fakeActivity.get(id) || { status: 'RUNNING', lastOutputAt: 0, lastUserInputAt: 0, lastInjectAt: 0 },
    getScreenTail: (id) => fakeScreenTails.get(id) || '',
    injectInput: async (id, msg) => {
      injected.push({ id, msg });
    }
  };

  const dispatcher = new WorkDispatcher({
    intercom,
    terminals: fakeTerminals,
    store,
    broadcast: null,
    opts: { tickMs: 100000 }
  });

  try {
    // Register worker and create tasks
    const workerId = 'atlas';
    fakeInstances.set(workerId, {
      id: workerId,
      name: 'Atlas',
      label: 'Atlas',
      integration: 'gemini',
      isAgent: true,
      role: 'worker',
      autoPickup: false // auto-run is OFF
    });
    fakeActivity.set(workerId, { status: 'RUNNING', lastOutputAt: 0, lastUserInputAt: 0, lastInjectAt: 0 });

    intercom.registerAgent({ agentId: workerId, sessionId: 'S_ATLAS', cwd: serverCwd });
    intercom.activePeers.set(workerId, { status: 'ONLINE', cwd: serverCwd, sessionId: 'S_ATLAS' });
    intercom.agentApprovalPolicy = () => 'auto';

    // ──────────────────────────────────────────────────────────────────────────
    // 1. pickUpNow with no tasks in queue -> ERR_NOTHING_CLAIMABLE
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 1] Empty queue handling');
    const emptyRes = await dispatcher.pickUpNow(workerId);
    assert(emptyRes.ok === false && emptyRes.code === 'ERR_NOTHING_CLAIMABLE', 'pickUpNow on empty queue returns ERR_NOTHING_CLAIMABLE');

    // ──────────────────────────────────────────────────────────────────────────
    // 2. pickUpNow on an idle worker with autoPickup:false succeeds
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 2] pickUpNow on idle worker with autoPickup:false');
    const t1 = intercom.createDelegation({
      fromAgent: 'parent',
      toAgent: workerId,
      instructions: 'First task in queue',
      cwd: serverCwd,
      requiresApproval: false
    });
    const t2 = intercom.createDelegation({
      fromAgent: 'parent',
      toAgent: workerId,
      instructions: 'Second task in queue',
      cwd: serverCwd,
      requiresApproval: false
    });

    injected = [];
    let emittedEvent = null;
    const unsub = intercom.events.on('task:state_changed', () => {}); // listener
    const originalEmitEvent = intercom._emitEvent.bind(intercom);
    intercom._emitEvent = (evt) => {
      if (evt.eventType === 'PICKUP_REQUESTED') emittedEvent = evt;
      return originalEmitEvent(evt);
    };

    const res1 = await dispatcher.pickUpNow(workerId, { requestedBy: 'user' });
    assert(res1.ok === true && res1.correlationId === t1.correlationId, 'pickUpNow targets oldest claimable task (t1)');
    assert(injected.length === 1 && injected[0].id === workerId, 'Wake message was injected into worker terminal');
    assert(injected[0].msg.includes(t1.correlationId), 'Wake message contains correlationId of task t1');
    assert(injected[0].msg.includes('1 more waiting'), 'Wake message mentions remaining tasks in queue');
    assert(emittedEvent && emittedEvent.eventType === 'PICKUP_REQUESTED', 'Emitted PICKUP_REQUESTED event');
    assert(emittedEvent?.summary?.includes('Pick-up requested by you'), 'Event summary records user request');

    // Check timeline recording on task
    const t1Reloaded = intercom.getDelegation(t1.correlationId);
    assert(t1Reloaded.stateHistory?.some(h => h.reason?.includes('Pick-up requested by you')), 'Task stateHistory records pick-up event for timeline');

    // Check store events
    const events = store.listEvents(t1.correlationId);
    assert(events.some(e => e.type === 'PICKUP_REQUESTED'), 'Database store contains PICKUP_REQUESTED event');

    // Verify autoPickup was NOT turned on
    assert(fakeInstances.get(workerId).autoPickup === false, 'autoPickup was not modified by manual pick-up');

    // ──────────────────────────────────────────────────────────────────────────
    // 3. Debounce: second call within 5 s -> ERR_DEBOUNCED
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 3] Debounce prevention');
    const debouncedRes = await dispatcher.pickUpNow(workerId);
    assert(debouncedRes.ok === false && debouncedRes.code === 'ERR_DEBOUNCED', 'Second call within 5 seconds returns ERR_DEBOUNCED');

    // Reset debounce timestamp for next test
    dispatcher._lastPickupRequests.delete(workerId);
    t1.lastWakeAt = 0;

    // ──────────────────────────────────────────────────────────────────────────
    // 4. pickUpNow targeting specific correlationId
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 4] Specific correlationId targeting');
    injected = [];
    const specificRes = await dispatcher.pickUpNow(workerId, { correlationId: t2.correlationId });
    assert(specificRes.ok === true && specificRes.correlationId === t2.correlationId, 'pickUpNow with correlationId targets specified task (t2)');
    assert(injected.length === 1 && injected[0].msg.includes(t2.correlationId), 'Injected message contains t2 correlationId');

    // ──────────────────────────────────────────────────────────────────────────
    // 5. Hard blockers: stopped terminal & busy terminal
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 5] Hard blockers: stopped & active task');
    dispatcher._lastPickupRequests.delete(workerId);
    t2.lastWakeAt = 0;

    // 5a. Terminal stopped
    fakeActivity.set(workerId, { status: 'STOPPED' });
    const stoppedRes = await dispatcher.pickUpNow(workerId);
    assert(stoppedRes.ok === false && stoppedRes.code === 'ERR_TERMINAL_STOPPED', 'Stopped terminal returns ERR_TERMINAL_STOPPED');
    fakeActivity.set(workerId, { status: 'RUNNING' });

    // 5b. Terminal busy (active task running)
    intercom.claimTask({ agentId: workerId, sessionId: 'S_ATLAS', correlationId: t1.correlationId, cwd: serverCwd });
    const busyRes = await dispatcher.pickUpNow(workerId);
    assert(busyRes.ok === false && busyRes.code === 'ERR_TERMINAL_BUSY', 'Busy terminal with active task returns ERR_TERMINAL_BUSY');

    // ──────────────────────────────────────────────────────────────────────────
    // 6. REST API: POST /api/terminals/:id/pickup
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 6] REST endpoint POST /api/terminals/:id/pickup');
    const tmpHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(tmpHome, { recursive: true });
    const stubPath = fileURLToPath(new URL('./helpers/stub_cli.mjs', import.meta.url));
    const server = new WorkbenchServer({
      cwd: serverCwd,
      port: 0,
      dbPath: path.join(tmpRoot, 'server_pickup.db'),
      profileStorePath: path.join(tmpRoot, 'profiles.json'),
      dispatch: true,
      usageScan: false,
      agentApproval: 'auto',
      homeDir: tmpHome,
      cliOverrides: { claude: stubPath, gemini: stubPath }
    });

    const { port, sessionToken } = await server.start();
    const H = { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken };
    const api = async (method, url, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: H,
        body: body ? JSON.stringify(body) : undefined
      });
      let data = null;
      try { data = await r.json(); } catch (e) {}
      return { status: r.status, data };
    };

    try {
      // 6a. 404 for unknown terminal
      const notFoundRes = await api('POST', '/api/terminals/nonexistent/pickup');
      assert(notFoundRes.status === 404 && notFoundRes.data?.code === 'ERR_NO_TERMINAL', 'POST /api/terminals/:id/pickup for unknown terminal returns 404');

      // 6b. 400 for malformed correlationId
      const badIdRes = await api('POST', '/api/terminals/claude/pickup', { correlationId: 'bad id with spaces!' });
      assert(badIdRes.status === 400 && badIdRes.data?.code === 'ERR_INVALID_PARAMETERS', 'POST /api/terminals/:id/pickup with invalid correlationId returns 400');

      // 6c. 409 for hard blocker (e.g. terminal not running)
      const stoppedTermRes = await api('POST', '/api/terminals/claude/pickup');
      assert(stoppedTermRes.status === 409 && stoppedTermRes.data?.code === 'ERR_TERMINAL_STOPPED', 'POST /api/terminals/:id/pickup on stopped terminal returns 409 ERR_TERMINAL_STOPPED');

      // 6d. 200 on running terminal with queued task
      // Create a task for claude and mock active peer and running activity
      server.terminalManager.terminals.set('claude', { status: 'RUNNING', pid: 9999, cwd: serverCwd, scrollbackBuffer: '' });
      server.intercomService.activePeers.set('claude', { status: 'ONLINE', cwd: serverCwd, sessionId: 'S_CLAUDE' });
      let mockInjected = null;
      server.terminalManager.injectInput = async (id, msg) => {
        mockInjected = { id, msg };
      };

      const serverTask = server.intercomService.createDelegation({
        fromAgent: 'parent',
        toAgent: 'claude',
        instructions: 'Execute pickup over REST',
        cwd: serverCwd,
        requiresApproval: false
      });

      const successRes = await api('POST', '/api/terminals/claude/pickup', { correlationId: serverTask.correlationId });
      assert(successRes.status === 200 && successRes.data?.ok === true, 'POST /api/terminals/:id/pickup returns 200 on success');
      assert(successRes.data?.correlationId === serverTask.correlationId, 'Response returns correlationId of picked up task');
      assert(mockInjected && mockInjected.id === 'claude' && mockInjected.msg.includes(serverTask.correlationId), 'Injected wake message into claude via server');

    } finally {
      await server.shutdown();
    }

  } finally {
    dispatcher.stop();
    store.close();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Test suite uncaught error:', e);
  process.exit(1);
});
