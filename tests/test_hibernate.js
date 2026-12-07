// tests/test_hibernate.js
// BUG-021 Phase 3: "Hibernate idle agents" with a REAL process (the fake Gemini CLI, which
// supports --session-id / --resume and exits 42 on a bad resume, like Gemini 0.72) and the real
// WorkbenchServer, intercom and dispatcher. Nothing here stubs startTerminal or restartTerminal.
// The hibernate check is driven with explicit times (checkHibernation({ now })) so the 15-minute
// setting runs in seconds.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
function assert(condition, desc) {
  if (condition) { console.log(`  [PASS] ${desc}`); passed++; }
  else { console.error(`  [FAIL] ${desc}`); failed++; }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return true; await delay(100); }
  return false;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

async function main() {
  console.log('===============================================================');
  console.log('  BUG-021 Phase 3: Hibernate idle agents (real process)');
  console.log('===============================================================');
  const { homeDir, cleanup } = makeTempHome('hibernate_');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_hib_proj_'));
  const argsLog = path.join(homeDir, 'fake_gemini_args.jsonl');
  Object.assign(process.env, {
    WORKBENCH_GEMINI_BIN: path.join(__dirname, 'fixtures', 'fake_gemini_cli.js'),
    FAKE_GEMINI_ARGS_LOG: argsLog,
    USERPROFILE: homeDir, HOME: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'), APPDATA: path.join(homeDir, 'AppData', 'Roaming')
  });
  const launches = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

  const server = new WorkbenchServer({ cwd: proj, homeDir, port: 0, usageScan: false, dispatch: { tickMs: 600000 } });
  await server.start();
  const tm = server.terminalManager;
  const intercom = server.intercomService;
  tm.stopHibernateCheck(); // driven by hand below
  const MIN = 60 * 1000;
  let clock = Date.now() + 20 * MIN; // past any real input time
  // Two checks a full timeout apart: the conditions must hold continuously.
  const twoChecks = async () => { await tm.checkHibernation({ now: clock }); clock += 15 * MIN; await tm.checkHibernation({ now: clock }); clock += MIN; };

  let screen = '';
  const onData = (d) => { screen += d; };
  const startAgent = async () => {
    const t = tm.startTerminal('gemini', { cwd: proj }, onData);
    await waitFor(() => tm.getStatus('gemini').status === 'RUNNING');
    tm.write('gemini', 'hello\r'); // a real user message, so the session can be resumed
    await delay(300);
    await waitFor(() => server.activity.compute('gemini').state === 'idle', 15000);
    return t;
  };

  try {
    console.log('\n[Part 1] Setting');
    assert(tm.getHibernateMinutes() === 0, 'Off by default');
    let first = await startAgent();
    await twoChecks();
    assert(!tm.isHibernating('gemini') && tm.getStatus('gemini').status === 'RUNNING', 'Off: an idle agent is never hibernated');
    tm.setHibernateMinutes(15);

    console.log('\n[Part 2] Never hibernates while something is going on');
    const sub = intercom.createDelegation({ fromAgent: 'gemini', toAgent: 'claude', instructions: 'sub-task', cwd: proj, requiresApproval: false });
    await twoChecks();
    assert(!tm.isHibernating('gemini'), 'An open sub-task it delegated blocks hibernation');
    intercom.cancelDelegation(sub.correlationId, 'test done');
    // Cancelling it queues a report back to gemini (its parent); stand in for the dispatcher delivering it.
    const clearDeliveries = () => { for (const d of server.store.pendingDeliveries()) if (d.terminalId === 'gemini') server.store.markDelivered(d.id); };
    clearDeliveries();

    const dId = server.store.enqueueDelivery({ terminalId: 'gemini', kind: 'report', message: 'a report' });
    await twoChecks();
    assert(!tm.isHibernating('gemini'), 'A pending delivery blocks hibernation');
    server.store.markDropped(dId, 'dropped_test');

    tm.write('gemini', 'typing\r');
    await tm.checkHibernation({ now: Date.now() + MIN });
    await tm.checkHibernation({ now: Date.now() + 5 * MIN });
    assert(!tm.isHibernating('gemini'), 'Recent typing blocks hibernation');

    console.log('\n[Part 3] Hibernates when idle, and the process is gone');
    await waitFor(() => server.activity.compute('gemini').state === 'idle', 15000);
    const sessionId = tm.getStatus('gemini').cliSessionId;
    const pid1 = tm.getStatus('gemini').pid;
    await twoChecks();
    assert(tm.isHibernating('gemini') && tm.getStatus('gemini').hibernating === true, 'Idle for the timeout -> hibernating');
    assert(await waitFor(() => !alive(pid1), 5000), 'Its process tree is stopped (memory freed)');

    console.log('\n[Part 4] A queued task wakes it, resuming the same session; the task waits, never fails');
    screen = '';
    const n0 = launches().length;
    const task = intercom.createDelegation({ fromAgent: 'user', toAgent: 'gemini', instructions: 'do something', cwd: proj, requiresApproval: false });
    assert(await waitFor(() => tm.getStatus('gemini').status === 'RUNNING' && !tm.isHibernating('gemini')), 'Queued task -> terminal woke');
    await waitFor(() => launches().length > n0);
    const wake1 = launches()[launches().length - 1];
    assert(wake1 && wake1.args.includes('--resume') && wake1.args.includes(sessionId), 'Woke with --resume <the same session>');
    assert(await waitFor(() => /Resumed session/.test(screen), 5000), 'The open tab keeps receiving output after the wake');
    await server.dispatcher.tick();
    const t1 = intercom.getDelegation(task.correlationId);
    assert(t1 && !['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(t1.state), `The task is still waiting to be claimed (${t1 && t1.state}), not failed`);
    intercom.cancelDelegation(task.correlationId, 'test done');
    clearDeliveries();

    console.log('\n[Part 5] A report for it wakes it');
    await waitFor(() => server.activity.compute('gemini').state === 'idle', 15000);
    await twoChecks();
    assert(tm.isHibernating('gemini'), 'Hibernated again');
    const dId2 = server.dispatcher._enqueue({ terminalId: 'gemini', correlationId: null, kind: 'report', message: 'report for you' });
    assert(await waitFor(() => tm.getStatus('gemini').status === 'RUNNING' && !tm.isHibernating('gemini')), 'Pending report -> terminal woke');
    server.store.markDropped(dId2, 'dropped_test');

    console.log('\n[Part 6] A failed resume falls back to a fresh start once');
    await waitFor(() => server.activity.compute('gemini').state === 'idle', 15000);
    await twoChecks();
    assert(tm.isHibernating('gemini'), 'Hibernated again');
    const tmpRoot = path.join(homeDir, '.gemini', 'tmp');
    for (const d of fs.readdirSync(tmpRoot)) fs.rmSync(path.join(tmpRoot, d, 'chats'), { recursive: true, force: true });
    const n1 = launches().length;
    tm.wakeTerminal('gemini', 'test');
    assert(await waitFor(() => launches().length >= n1 + 2 && tm.getStatus('gemini').status === 'RUNNING', 15000), 'Resume failed (exit 42) -> started fresh');
    const fresh = launches()[launches().length - 1];
    assert(fresh && !fresh.args.includes('--resume'), 'The fallback launch is a fresh session');

    console.log('\n[Part 7] A terminal you stopped is not woken by work');
    await tm.terminate('gemini');
    assert(!tm.isHibernating('gemini'), 'Stopped by the user: not hibernating');
    const n2 = launches().length;
    const task2 = intercom.createDelegation({ fromAgent: 'user', toAgent: 'gemini', instructions: 'later', cwd: proj, requiresApproval: false });
    await server.dispatcher.tick();
    await delay(1500);
    assert(tm.getStatus('gemini').status !== 'RUNNING' && launches().length === n2, 'Queued work does not start a stopped terminal');
    intercom.cancelDelegation(task2.correlationId, 'test done');
    void first;
  } catch (err) {
    console.error('Test error:', err);
    failed++;
  } finally {
    await server.shutdown();
    cleanup();
    try { fs.rmSync(proj, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('\n===============================================================');
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main();
