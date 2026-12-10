// tests/test_timeout_notify.js
// Verification suite for BUG-036: Task timeout worker notification,
// partial work recovery, clock suspend detection, and authentic activity extensions.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { IntercomService, DelegationState, captureWorkspaceBaseline, capturePartialWorkSinceBaseline } from '../server/intercom_service.js';
import { WorkDispatcher } from '../server/work_dispatcher.js';
import { WorkStore } from '../server/work_store.js';
import { WorkbenchServer } from '../server/server.js';
import { evaluate as evaluateGeminiApprovalPrompt } from '../server/gemini_approval_policy.js';
import { makeTempHome } from './helpers/temp_home.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stubCliPath = path.join(__dirname, 'helpers', 'stub_cli.mjs');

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// (Apollo) The timeout decision may take a tick (async git activity check): tick until nothing is pending.
async function settleTimeouts(ic) {
  for (let i = 0; i < 80; i++) {
    ic._checkLifecycleTimeouts();
    if (![...ic.delegations.values()].some((t) => t.activityCheck === 'pending')) { ic._checkLifecycleTimeouts(); return; }
    await sleep(50);
  }
}

async function run() {
  console.log('===============================================================');
  console.log('  BUG-036: Task Timeout Notification & Suspend Detection Suite');
  console.log('===============================================================\n');

  const { homeDir: tmpHome, cleanup: cleanupHome } = makeTempHome('bug036_');
  const tmpProject = path.join(os.tmpdir(), `bug036_proj_${Date.now()}`);
  fs.mkdirSync(tmpProject, { recursive: true });

  try {
    // ── Test 1: Sleep Detection, pausedMs Distribution & Double-Counting Guard (C6a, C6b, C6c, C6e) ──
    console.log('--- Test 1: Sleep Detection & Double-Counting Guard ---');
    const store1 = new WorkStore({ inMemory: true });
    const ic1 = new IntercomService({ cwd: tmpProject, store: store1, executionTimeoutMs: 10000 });
    ic1.registerAgent({ agentId: 'claude', sessionId: 's_c1', pid: 101, cwd: tmpProject });
    ic1.registerAgent({ agentId: 'gemini', sessionId: 's_g1', pid: 102, cwd: tmpProject });

    // Task A: normal active running task
    const taskA = ic1.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Normal task',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 10000
    });
    ic1.claimTask({ agentId: 'gemini', sessionId: 's_g1', correlationId: taskA.correlationId, cwd: tmpProject });

    // Task B: task currently waiting on human (e.g. permission prompt open)
    const taskB = ic1.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Human waiting task',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 10000
    });
    ic1.claimTask({ agentId: 'gemini', sessionId: 's_g1', correlationId: taskB.correlationId, cwd: tmpProject });
    taskB.humanWaitSince = Date.now() - 5000; // Simulated human wait began 5s ago
    ic1.waitingOnHuman = (t) => t.correlationId === taskB.correlationId;

    // Task C: approval requested task (testing approval clock pausedMs deduction)
    const taskC = ic1.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Approval task',
      cwd: tmpProject,
      requiresApproval: true,
      approvalTimeoutMs: 10000
    });

    // Simulate 120-second sleep jump (tickDelta = 122,500 ms > 60,000 ms threshold)
    ic1.lastLifecycleTickAt = Date.now() - 122500;
    ic1._onHeartbeatAndLifecycleTick();

    const tA = ic1.getDelegation(taskA.correlationId);
    const tB = ic1.getDelegation(taskB.correlationId);
    const tC = ic1.getDelegation(taskC.correlationId);

    assert(tA.pausedMs >= 119000, '1.1 Normal running task accumulated sleep duration into pausedMs');
    assert(!tB.pausedMs || tB.pausedMs === 0, '1.2 Task with humanWaitSince was NOT given sleepMs (prevents double-counting)');
    assert(tC.pausedMs >= 119000, '1.3 Approval clock accumulated sleep duration into pausedMs');
    assert(tA.state === DelegationState.RUNNING, '1.4 Task A remained in RUNNING state despite 120s wall-clock jump');

    // ── Test 2: Heartbeat Grace Period on Sleep Resumption (C6d) ──
    console.log('\n--- Test 2: Heartbeat Grace Period on Sleep Resumption ---');
    const store2 = new WorkStore({ inMemory: true });
    const ic2 = new IntercomService({ cwd: tmpProject, store: store2 });
    ic2.registerAgent({ agentId: 'gemini', sessionId: 's_g2', pid: 202, cwd: tmpProject });

    // (Apollo) The real field is lastHeartbeat; the laptop slept 3 hours, so it is 3 hours old.
    const peer2 = ic2.activePeers.get('gemini');
    peer2.lastHeartbeat = Date.now() - 3 * 3600 * 1000;

    // Trigger tick with sleep jump
    ic2.lastLifecycleTickAt = Date.now() - 3 * 3600 * 1000;
    ic2._onHeartbeatAndLifecycleTick();

    assert(peer2.status !== 'OFFLINE' && peer2.status !== 'UNREACHABLE',
      '2.1 Heartbeat check postponed on sleep tick; agent not marked offline');

    // The NEXT normal tick (2.5 s later, before the bridge's 10 s heartbeat) must not mark it offline either.
    ic2._onHeartbeatAndLifecycleTick();
    assert(peer2.status !== 'OFFLINE', '2.2 Next tick after wake: agent still not offline (full grace, not one tick)');

    // ...but an agent that really stays silent for a whole timeout after waking still goes offline.
    peer2.lastHeartbeat = Date.now() - 31000;
    ic2._onHeartbeatAndLifecycleTick();
    assert(peer2.status === 'OFFLINE', '2.3 Agent silent for a full timeout after wake is marked offline');

    // ── Test 3: Stop Notice via Dispatcher & Late Completion Delivery (C1, C2, C8) ──
    console.log('\n--- Test 3: Stop Notice via Dispatcher & Late Completion Delivery ---');
    const store3 = new WorkStore({ inMemory: true });
    const ic3 = new IntercomService({ cwd: tmpProject, store: store3, executionTimeoutMs: 200, taskTimeoutExtension: false });
    ic3.registerAgent({ agentId: 'claude', sessionId: 's_c3', pid: 301, cwd: tmpProject });
    ic3.registerAgent({ agentId: 'gemini', sessionId: 's_g3', pid: 302, cwd: tmpProject });

    const enqueuedDeliveries = [];
    const fakeTerminals3 = {
      hasInstance: () => true,
      getInstance: (id) => ({ id, integration: id, autoPickup: true }),
      listAgentInstances: () => [{ id: 'claude' }, { id: 'gemini' }]
    };
    const disp3 = new WorkDispatcher({ intercom: ic3, terminalManager: fakeTerminals3, store: store3 });
    disp3._enqueue = (d) => { enqueuedDeliveries.push(d); return d; };
    ic3.events.on('task:transition', (e) => disp3._handleTransition(e));
    ic3.events.on('task:late_completed', (e) => disp3._handleLateCompleted(e));

    const task3 = ic3.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Do work',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 100
    });
    ic3.claimTask({ agentId: 'gemini', sessionId: 's_g3', correlationId: task3.correlationId, cwd: tmpProject });

    await sleep(250);
    ic3._checkLifecycleTimeouts();

    assert(ic3.getDelegation(task3.correlationId).state === DelegationState.TIMED_OUT, '3.1 Task transitioned to TIMED_OUT');
    const stopDelivery = enqueuedDeliveries.find(d => d.kind === 'task_timeout_stop' && d.terminalId === 'gemini');
    assert(!!stopDelivery, '3.2 Dispatcher enqueued task_timeout_stop delivery for worker');
    assert(stopDelivery.message.includes("Don't revert anything"), '3.3 Stop notice explicitly instructs worker not to revert');
    assert(stopDelivery.message.includes('report_task_completion (it is recorded as late)'), '3.4 Stop notice instructs worker to report changes as late');

    // Calling reportProgress or requestAdvice throws ERR_TASK_TIMED_OUT
    let progThrew = false;
    try {
      ic3.reportProgress({ agentId: 'gemini', sessionId: 's_g3', correlationId: task3.correlationId, step: 'Late' });
    } catch (e) {
      progThrew = e.code === 'ERR_TASK_TIMED_OUT';
    }
    assert(progThrew, '3.5 reportProgress after timeout throws ERR_TASK_TIMED_OUT');

    let advThrew = false;
    try {
      ic3.requestAdvice({ agentId: 'gemini', sessionId: 's_g3', correlationId: task3.correlationId, question: 'Help?' });
    } catch (e) {
      advThrew = e.code === 'ERR_TASK_TIMED_OUT';
    }
    assert(advThrew, '3.6 requestAdvice after timeout throws ERR_TASK_TIMED_OUT');

    // Calling completeTask records late completion and returns success
    const completeRes = ic3.completeTask({
      agentId: 'gemini',
      sessionId: 's_g3',
      correlationId: task3.correlationId,
      summary: 'Finished work late',
      modifiedFiles: ['file.txt']
    });
    assert(completeRes.success === true && completeRes.lateRecorded === true,
      '3.7 completeTask after timeout returns success true with lateRecorded');
    assert(completeRes.message === 'recorded as late; your parent has it',
      '3.8 completeTask informs worker that parent has late report');

    const lateReportDelivery = enqueuedDeliveries.find(d => d.kind === 'late_report' && d.terminalId === 'claude');
    assert(!!lateReportDelivery, '3.9 Dispatcher enqueued late_report delivery for parent terminal');

    // ── Test 4: Pre-Existing Dirty Files Excluded from Partial Work (C3, C4, D1) ──
    console.log('\n--- Test 4: Pre-Existing Dirty Files Excluded from Partial Work ---');
    const gitDir = path.join(os.tmpdir(), `bug036_git_${Date.now()}`);
    fs.mkdirSync(gitDir, { recursive: true });
    try {
      execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'OrcheDev Test'], { cwd: gitDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@orchedev.local'], { cwd: gitDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(gitDir, '.gitignore'), '.workbench*\n', 'utf8');
      fs.writeFileSync(path.join(gitDir, 'committed.txt'), 'base content', 'utf8');
      execFileSync('git', ['add', '.gitignore', 'committed.txt'], { cwd: gitDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: gitDir, stdio: 'ignore' });

      // Create 3 pre-existing dirty files before task claim
      fs.writeFileSync(path.join(gitDir, 'pre_existing_1.txt'), 'dirty 1', 'utf8');
      fs.writeFileSync(path.join(gitDir, 'pre_existing_2.txt'), 'dirty 2', 'utf8');
      fs.writeFileSync(path.join(gitDir, 'committed.txt'), 'modified base content', 'utf8');

      const store4 = new WorkStore({ inMemory: true });
      const ic4 = new IntercomService({ cwd: gitDir, store: store4, executionTimeoutMs: 150, taskTimeoutExtension: false });
      ic4.registerAgent({ agentId: 'claude', sessionId: 's_c4', pid: 401, cwd: gitDir });
      ic4.registerAgent({ agentId: 'gemini', sessionId: 's_g4', pid: 402, cwd: gitDir });

      const task4 = ic4.createDelegation({
        fromAgent: 'claude',
        toAgent: 'gemini',
        instructions: 'Work in git repo',
        cwd: gitDir,
        requiresApproval: false,
        executionTimeoutMs: 150
      });

      ic4.claimTask({ agentId: 'gemini', sessionId: 's_g4', correlationId: task4.correlationId, cwd: gitDir });
      // Await async baseline snapshot
      const t0 = Date.now();
      while (!task4.baselineSnapshot && Date.now() - t0 < 3000) {
        await sleep(25);
      }

      // Worker now creates ONE file during its task
      fs.writeFileSync(path.join(gitDir, 'worker_file.txt'), 'worker created this', 'utf8');

      await sleep(200);
      ic4._checkLifecycleTimeouts();

      // Wait for async differential capture
      const t1 = Date.now();
      while (!task4.partialWork && Date.now() - t1 < 3000) {
        await sleep(25);
      }

      const t4 = ic4.getDelegation(task4.correlationId);
      assert(t4.state === DelegationState.TIMED_OUT, '4.1 Task 4 timed out');
      assert(t4.partialWork && t4.partialWork.modifiedCount === 1,
        '4.2 Partial work reports exactly 1 modified file (pre-existing dirty files excluded)');
      assert(t4.partialWork.files.includes('worker_file.txt'),
        '4.3 Partial work identifies worker_file.txt as the worker change');
      assert(!t4.partialWork.files.includes('pre_existing_1.txt') && !t4.partialWork.files.includes('pre_existing_2.txt'),
        '4.4 Pre-existing uncommitted files were omitted from partial work');

      // (Apollo) A file that was already dirty at claim and that the worker then changes IS reported.
      const base6 = await captureWorkspaceBaseline(gitDir);
      fs.writeFileSync(path.join(gitDir, 'pre_existing_1.txt'), 'dirty 1, then edited by the worker', 'utf8');
      const pw6 = await capturePartialWorkSinceBaseline(gitDir, base6);
      assert(pw6.files.includes('pre_existing_1.txt') && pw6.modifiedCount === 1,
        '4.5 Already-dirty file edited by the worker is reported (and only it)');

      // (Apollo) No baseline (git failed at claim / server restarted): nothing is blamed on the worker.
      const pw7 = await capturePartialWorkSinceBaseline(gitDir, null);
      assert(pw7.files.length === 0 && pw7.modifiedCount === null && /No claim-time baseline/.test(pw7.summary),
        '4.6 Missing baseline: no files attributed to the worker, summary says why');
      const pw8 = await capturePartialWorkSinceBaseline(gitDir, JSON.parse(JSON.stringify(base6)));
      assert(pw8.files.length === 0 && /No claim-time baseline/.test(pw8.summary),
        '4.7 Baseline that went through the JSON store (Map lost) is treated as missing');
    } finally {
      try { fs.rmSync(gitDir, { recursive: true, force: true }); } catch {}
    }

    // ── Test 5: Authentic Activity Extension vs Idle Timeout (C5, D2) ──
    console.log('\n--- Test 5: Authentic Activity Extension vs Idle Timeout ---');
    const store5 = new WorkStore({ inMemory: true });
    const ic5 = new IntercomService({ cwd: tmpProject, store: store5, executionTimeoutMs: 300 });
    ic5.registerAgent({ agentId: 'claude', sessionId: 's_c5', pid: 501, cwd: tmpProject });
    ic5.registerAgent({ agentId: 'gemini', sessionId: 's_g5', pid: 502, cwd: tmpProject });

    // Active Task: worker calls an MCP tool or reports progress within last 5 minutes
    const taskActive = ic5.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Active job',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 250
    });
    ic5.claimTask({ agentId: 'gemini', sessionId: 's_g5', correlationId: taskActive.correlationId, cwd: tmpProject });

    // Idle Task: worker has no tool activity
    const taskIdle = ic5.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Idle job',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 250
    });
    ic5.claimTask({ agentId: 'gemini', sessionId: 's_g5', correlationId: taskIdle.correlationId, cwd: tmpProject });

    // Worker simulates authentic tool call on taskActive
    const peer5 = ic5.activePeers.get('gemini');
    peer5.lastToolCallAt = Date.now();

    await sleep(350);
    await settleTimeouts(ic5);

    const tActive = ic5.getDelegation(taskActive.correlationId);
    assert(tActive.state === DelegationState.RUNNING, '5.1 Active task was extended (not timed out)');
    assert(tActive.extendedOnce === true && tActive.executionTimeoutMs > 250,
      '5.2 Active task received +15m execution budget extension');

    // Simulate idle: clear lastToolCallAt
    peer5.lastToolCallAt = Date.now() - (10 * 60 * 1000);
    const taskIdle2 = ic5.createDelegation({
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Truly idle job',
      cwd: tmpProject,
      requiresApproval: false,
      executionTimeoutMs: 200
    });
    ic5.claimTask({ agentId: 'gemini', sessionId: 's_g5', correlationId: taskIdle2.correlationId, cwd: tmpProject });
    peer5.lastToolCallAt = Date.now() - (10 * 60 * 1000); // Backdate tool activity

    await sleep(250);
    await settleTimeouts(ic5);
    const tIdle = ic5.getDelegation(taskIdle2.correlationId);
    assert(tIdle.state === DelegationState.TIMED_OUT, '5.3 Truly idle task with no recent tool calls timed out');

    // (Apollo) D2: a worker editing a file that was CLEAN at claim time counts as activity (it isn't in the baseline).
    const gitDir5 = path.join(os.tmpdir(), `bug036_git5_${Date.now()}`);
    fs.mkdirSync(gitDir5, { recursive: true });
    try {
      for (const a of [['init'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@orchedev.local']]) execFileSync('git', a, { cwd: gitDir5, stdio: 'ignore' });
      fs.writeFileSync(path.join(gitDir5, 'clean.txt'), 'v1', 'utf8');
      execFileSync('git', ['add', 'clean.txt'], { cwd: gitDir5, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'c'], { cwd: gitDir5, stdio: 'ignore' });
      const ic5b = new IntercomService({ cwd: gitDir5, store: new WorkStore({ inMemory: true }), executionTimeoutMs: 200 });
      ic5b.registerAgent({ agentId: 'claude', sessionId: 's_c5b', pid: 511, cwd: gitDir5 });
      ic5b.registerAgent({ agentId: 'gemini', sessionId: 's_g5b', pid: 512, cwd: gitDir5 });
      ic5b.activePeers.get('gemini').lastToolCallAt = 0;
      const tEdit = ic5b.createDelegation({ fromAgent: 'claude', toAgent: 'gemini', instructions: 'edits files only', cwd: gitDir5, requiresApproval: false, executionTimeoutMs: 200 });
      ic5b.claimTask({ agentId: 'gemini', sessionId: 's_g5b', correlationId: tEdit.correlationId, cwd: gitDir5 });
      await sleep(100);
      fs.writeFileSync(path.join(gitDir5, 'clean.txt'), 'v2 edited by the worker', 'utf8');
      await sleep(200);
      await settleTimeouts(ic5b);
      const tE = ic5b.getDelegation(tEdit.correlationId);
      assert(tE.state === DelegationState.RUNNING && tE.extendedOnce === true, '5.4 Worker editing a file that was clean at claim is extended (D2)');
      ic5b.stop?.();
    } finally {
      try { fs.rmSync(gitDir5, { recursive: true, force: true }); } catch {}
    }

    // ── Test 6: Approval Policy Recognizes 'timed-out-task' (Step 5) ──
    console.log("\n--- Test 6: Approval Policy Recognizes 'timed-out-task' ---");
    const timedOutList = ic5.getRecentlyTimedOutTasks('gemini');
    assert(timedOutList.some(e => e.correlationId === tIdle.correlationId),
      '6.1 Timed-out task tracked in recentlyTimedOutTasks map');

    const evalResult = evaluateGeminiApprovalPrompt('Edit foo.js\nApply this change?\n1. Allow once\n2. Deny', {
      claimedDelegatedTasks: [],
      recentlyTimedOutTasks: [{ correlationId: tIdle.correlationId, expectedFiles: ['foo.js'] }]
    });

    assert(evalResult.decision === 'ESCALATE' && evalResult.reason === 'timed-out-task',
      "6.2 Approval policy escalated prompt matching timed-out task as 'timed-out-task'");

    // ── Test 7: Live Check via Stub CLI in Running Server (D3) ──
    console.log('\n--- Test 7: Live Check via Stub CLI in Running Server (D3) ---');
    const stubProject = path.join(os.tmpdir(), `bug036_stub_proj_${Date.now()}`);
    fs.mkdirSync(stubProject, { recursive: true });

    const liveServer = new WorkbenchServer({
      cwd: stubProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: true,
      cliOverrides: { gemini: stubCliPath }
    });

    await liveServer.start();

    try {
      // Start gemini terminal with stub CLI
      liveServer.terminalManager.startTerminal('gemini', { cwd: stubProject });
      liveServer.intercomService.taskTimeoutExtension = false;

      // Create short-lived task and claim it
      const stubTask = liveServer.intercomService.createDelegation({
        fromAgent: 'claude',
        toAgent: 'gemini',
        instructions: 'Live stub test task',
        cwd: stubProject,
        requiresApproval: false,
        executionTimeoutMs: 250
      });

      // Register session for gemini and claim
      liveServer.intercomService.registerAgent({ agentId: 'gemini', sessionId: 's_stub_gemini', pid: 777, cwd: stubProject });
      liveServer.intercomService.claimTask({
        agentId: 'gemini',
        sessionId: 's_stub_gemini',
        correlationId: stubTask.correlationId,
        cwd: stubProject
      });

      // Wait for task to time out
      await sleep(400);
      liveServer.intercomService._checkLifecycleTimeouts();

      // Dispatcher ticks and delivers stop notice into terminal
      let delivered = false;
      const startTime = Date.now();
      while (Date.now() - startTime < 5000) {
        await liveServer.dispatcher.tick();
        const buffer = liveServer.terminalManager.getScreenTail('gemini', 2000);
        if (buffer && buffer.includes('Time limit expired: task ' + stubTask.correlationId)) {
          delivered = true;
          break;
        }
        await sleep(200);
      }

      assert(delivered, '7.1 Stop notice typed into running CLI stub screen within 5s');
    } finally {
      await liveServer.shutdown();
      try { fs.rmSync(stubProject, { recursive: true, force: true }); } catch {}
    }

  } catch (err) {
    console.error('Test suite error:', err);
    failed++;
  } finally {
    cleanupHome();
    try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch {}
  }

  console.log('\n===============================================================');
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

run();
