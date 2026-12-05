// tests/test_keep_awake.js
// Verification suite for BUG-015: Keep-awake sleep prevention helper and policy evaluator.

import { EventEmitter } from 'events';
import { KeepAwake, KeepAwakeService } from '../server/keep_awake.js';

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

// Fake child process for testing KeepAwake without spawning real OS processes
class FakeChildProcess extends EventEmitter {
  constructor(pid = 12345) {
    super();
    this.pid = pid;
    this.killed = false;
  }

  kill(signal = 'SIGTERM') {
    this.killed = true;
    this.emit('exit', 0, signal);
    return true;
  }
}

async function runTests() {
  console.log('===============================================================');
  console.log('  Testing Keep-Awake & Sleep Prevention (BUG-015)');
  console.log('===============================================================');

  // ──────────────────────────────────────────────────────────────────────────
  // 1. KeepAwake class unit tests with fake spawn
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 1] KeepAwake class helper spawning & lifecycle');

  // 1a. Platform spawn checks
  const spawnCalls = [];
  const fakeSpawn = (file, args, opts) => {
    spawnCalls.push({ file, args, opts });
    return new FakeChildProcess(9001);
  };

  const winAwake = new KeepAwake({ platform: 'win32', spawn: fakeSpawn, pid: 4321 });
  assert(winAwake.isHeld === false, 'Initially not held');
  winAwake.acquire('Agent turn in progress');
  assert(winAwake.isHeld === true, 'isHeld is true after acquire');
  assert(winAwake.reason === 'Agent turn in progress', 'Reason stored');
  assert(spawnCalls.length === 1, 'Spawn called once for win32');
  assert(spawnCalls[0].file === 'powershell.exe', 'win32 spawns powershell.exe');
  assert(spawnCalls[0].args.some(a => a.includes('SetThreadExecutionState')), 'PowerShell command invokes SetThreadExecutionState');
  assert(spawnCalls[0].args.some(a => a.includes('0x80000001')), 'Uses ES_SYSTEM_REQUIRED (0x80000001) without display requirement');
  assert(spawnCalls[0].args.some(a => a.includes('Wait-Process -Id 4321')), 'PowerShell waits on server PID 4321');

  // 1b. Acquire while held is an idempotent no-op (fake spawn called once)
  winAwake.acquire('Another reason');
  assert(spawnCalls.length === 1, 'Acquire while held is a no-op (no extra process spawned)');
  assert(winAwake.reason === 'Another reason', 'Active reason updated');

  // 1c. Release kills helper and marks isHeld = false
  let killedTreePid = null;
  winAwake.killProcessTree = async (pid) => { killedTreePid = pid; };
  winAwake.release();
  assert(winAwake.isHeld === false, 'isHeld is false after release');
  assert(winAwake.reason === null, 'Reason cleared after release');
  assert(killedTreePid === 9001, 'Helper process tree killed on release');

  // 1d. Dispose releases
  spawnCalls.length = 0;
  const macAwake = new KeepAwake({ platform: 'darwin', spawn: fakeSpawn, pid: 7777 });
  macAwake.acquire('Testing macOS');
  assert(macAwake.isHeld === true, 'macOS helper acquired');
  assert(spawnCalls[0].file === 'caffeinate', 'macOS spawns caffeinate');
  assert(spawnCalls[0].args.join(' ') === '-i -w 7777', 'caffeinate arguments are -i -w <pid>');
  macAwake.dispose();
  assert(macAwake.isHeld === false, 'dispose() releases helper');

  // 1e. Linux systemd-inhibit
  spawnCalls.length = 0;
  const linuxAwake = new KeepAwake({ platform: 'linux', spawn: fakeSpawn, pid: 8888 });
  linuxAwake.acquire('Testing Linux');
  assert(spawnCalls[0].file === 'systemd-inhibit', 'Linux spawns systemd-inhibit');
  assert(spawnCalls[0].args.includes('--what=idle'), 'systemd-inhibit prevents idle sleep');

  // 1f. Helper error / unexpected exit handled gracefully and allows re-acquire
  spawnCalls.length = 0;
  let activeFake = null;
  const errorAwake = new KeepAwake({
    platform: 'win32',
    spawn: (f, a, o) => {
      activeFake = new FakeChildProcess(9999);
      spawnCalls.push({ f, a });
      return activeFake;
    },
    pid: 1234
  });
  errorAwake.acquire('Test error');
  assert(errorAwake.isHeld === true, 'Helper held before error');

  // Simulate process error event
  activeFake.emit('error', new Error('Spawn failed'));
  assert(errorAwake.isHeld === false, 'isHeld becomes false after helper error');

  // Throttle allows re-acquire after time passes
  errorAwake._lastErrorAt = 0; // bypass throttle
  errorAwake.acquire('Retry after error');
  assert(errorAwake.isHeld === true, 'Re-acquired successfully after error');

  // 1g. A helper that dies on its own is not respawned on every evaluation (60 s throttle)
  const spawnsBefore = spawnCalls.length;
  activeFake.emit('exit', 1, null);
  assert(errorAwake.isHeld === false, 'isHeld becomes false after unexpected helper exit');
  for (let i = 0; i < 5; i++) errorAwake.acquire('Retry storm');
  assert(spawnCalls.length === spawnsBefore, 'No respawn within 60 s of an unexpected exit');
  errorAwake._lastErrorAt = Date.now() - 61000;
  errorAwake.acquire('Retry after throttle');
  assert(spawnCalls.length === spawnsBefore + 1 && errorAwake.isHeld, 'Respawns once after 60 s');
  errorAwake.release();

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Policy Evaluator & Hysteresis (KeepAwakeService)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 2] Policy evaluator logic & 60-second hysteresis');

  let simulatedTime = 1000000;
  const mockNow = () => simulatedTime;

  const mockSettings = { 'power.keepAwake': true };
  const mockStore = {
    getSetting: (k, def) => (mockSettings[k] !== undefined ? mockSettings[k] : def),
    setSetting: (k, v) => { mockSettings[k] = v; }
  };

  const workingTerminals = new Set();
  const mockActivity = {
    compute: (id) => ({
      state: workingTerminals.has(id) ? 'working' : 'idle'
    }),
    onActivityChange: () => {}
  };

  const agentInstances = [
    { id: 'claude', name: 'Claude', role: 'worker', isAgent: true, autoPickup: true, integration: 'claude' },
    { id: 'gemini', name: 'Gemini', role: 'worker', isAgent: true, autoPickup: true, integration: 'gemini' },
    { id: 'orchestrator', name: 'Orchestrator', role: 'delegator', isAgent: true, autoPickup: false, integration: 'claude' }
  ];

  const mockTerminalManager = {
    listAgentInstances: () => agentInstances,
    getInstance: (id) => agentInstances.find(i => i.id === id)
  };

  const delegations = new Map();
  const queuedInbox = new Map();
  const emittedEvents = [];

  const mockIntercom = {
    delegations,
    events: new EventEmitter(),
    activePeers: new Map(),
    getInbox: (id) => queuedInbox.get(id) || [],
    _emitEvent: (evt) => { emittedEvents.push(evt); }
  };

  const serviceAwake = new KeepAwake({
    platform: 'win32',
    spawn: () => new FakeChildProcess(5555),
    pid: 1111
  });

  const service = new KeepAwakeService({
    keepAwake: serviceAwake,
    store: mockStore,
    intercom: mockIntercom,
    terminalManager: mockTerminalManager,
    activity: mockActivity,
    now: mockNow,
    hysteresisMs: 60000
  });

  // 2a. Initially idle: wanted is false, isHeld is false
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Initially idle: keepAwake not held');

  // 2b. Wanted when terminal is working
  workingTerminals.add('claude');
  service.evaluate();
  assert(serviceAwake.isHeld === true, 'Acquired when terminal is working');
  assert(emittedEvents.some(e => e.eventType === 'KEEP_AWAKE_STARTED'), 'KEEP_AWAKE_STARTED event emitted');
  assert(service.getStatus().held === true, 'getStatus().held is true');
  assert(service.getStatus().agents.includes('Claude'), 'getStatus().agents lists Claude');

  // 2c. Hysteresis: when terminal stops working, release is NOT called immediately
  workingTerminals.clear();
  emittedEvents.length = 0;
  service.evaluate();
  assert(serviceAwake.isHeld === true, 'Still held immediately after terminal becomes idle (hysteresis)');
  assert(!emittedEvents.some(e => e.eventType === 'KEEP_AWAKE_ENDED'), 'KEEP_AWAKE_ENDED not emitted immediately');

  // Advance 30 seconds: still held
  simulatedTime += 30000;
  service.evaluate();
  assert(serviceAwake.isHeld === true, 'Still held after 30 seconds (< 60s)');

  // Advance past 60 seconds (total 65s): release is called
  simulatedTime += 35000;
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Released after 65 seconds (> 60s hysteresis)');
  assert(emittedEvents.some(e => e.eventType === 'KEEP_AWAKE_ENDED'), 'KEEP_AWAKE_ENDED emitted after hysteresis expiry');

  // 2d. Wanted when task is RUNNING
  delegations.set('CORR_1', { correlationId: 'CORR_1', toAgent: 'gemini', state: 'RUNNING' });
  service.evaluate();
  assert(serviceAwake.isHeld === true, 'Acquired when task is RUNNING');
  assert(service.getStatus().agents.includes('Gemini'), 'getStatus().agents lists Gemini');
  delegations.delete('CORR_1');
  service.evaluate();
  simulatedTime += 70000;
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Released after task finishes and hysteresis clears');

  // 2e. Wanted when queued task exists for autoPickup:true worker
  queuedInbox.set('gemini', [{ correlationId: 'QUEUED_1' }]);
  service.evaluate();
  assert(serviceAwake.isHeld === true, 'Acquired when claimable queued tasks exist for autoPickup worker');
  queuedInbox.clear();
  service.evaluate();
  simulatedTime += 70000;
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Released after queue empties');

  // 2f. Not wanted when setting is OFF (even if working)
  mockSettings['power.keepAwake'] = false;
  workingTerminals.add('claude');
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Not acquired when setting is OFF even if terminal is working');
  workingTerminals.clear();
  mockSettings['power.keepAwake'] = true;

  // 2g. Not wanted when only a delegator is running
  workingTerminals.add('orchestrator');
  service.evaluate();
  assert(serviceAwake.isHeld === false, 'Not acquired when only a delegator-role terminal is active');
  workingTerminals.clear();

  service.dispose();
  assert(serviceAwake.isHeld === false, 'Service disposed cleanly');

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
