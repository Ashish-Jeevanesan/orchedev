// tests/test_sessions_and_timers.js
// Verification suite for BUG-011 (Session discovery & resume) and BUG-012 (Task timer freezing).

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { computeElapsed, getTaskTimelineDurations } from '../public/js/task_time.js';
import { IntercomService, DelegationState } from '../server/intercom_service.js';
import { CliSessionRegistry } from '../server/cli_session_registry.js';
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
  console.log('  Testing Sessions & Timers Suite (BUG-011 & BUG-012)');
  console.log('===============================================================');

  // ──────────────────────────────────────────────────────────────────────────
  // 1. public/js/task_time.js computeElapsed & getTaskTimelineDurations
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 1] Task time elapsed calculation & timeline durations');

  // 1a. A REJECTED task with completedAt produces identical value at T and T+5000
  {
    const task = {
      correlationId: 'TASK_REJ_WITH_COMPLETED_AT',
      state: 'REJECTED',
      createdAt: 10000,
      startedAt: null,
      completedAt: 14000,
      stateHistory: [
        { from: null, to: 'APPROVAL_REQUESTED', timestamp: 10000 },
        { from: 'APPROVAL_REQUESTED', to: 'REJECTED', timestamp: 14000 }
      ]
    };
    const tNow = 20000;
    const e1 = computeElapsed(task, tNow);
    const e2 = computeElapsed(task, tNow + 5000);
    assert(e1 === '4.0s' && e2 === '4.0s', 'REJECTED task with completedAt gives same duration at now=T and now=T+5000');

    const d1 = getTaskTimelineDurations(task, tNow);
    const d2 = getTaskTimelineDurations(task, tNow + 5000);
    assert(d1.length === 2 && d1[0].durationMs === 4000 && d1[0].durStr === '4.0s', 'REJECTED task timeline duration calculates accurate step duration');
    assert(d1[0].isLive === false && d1[1].isLive === false, 'REJECTED task timeline step is never isLive');
    assert(d1[0].durationMs === d2[0].durationMs && d1[1].durationMs === d2[1].durationMs, 'REJECTED task timeline duration remains frozen as now advances');
  }

  // 1b. An old REJECTED task without completedAt but with stateHistory falls back to last history entry
  {
    const oldTask = {
      correlationId: 'TASK_REJ_NO_COMPLETED_AT',
      state: 'REJECTED',
      createdAt: 10000,
      startedAt: null,
      completedAt: null,
      stateHistory: [
        { from: null, to: 'APPROVAL_REQUESTED', timestamp: 10000 },
        { from: 'APPROVAL_REQUESTED', to: 'REJECTED', timestamp: 17000 }
      ]
    };
    const tNow = 25000;
    const e1 = computeElapsed(oldTask, tNow);
    const e2 = computeElapsed(oldTask, tNow + 5000);
    assert(e1 === '7.0s' && e2 === '7.0s', 'Old REJECTED task without completedAt falls back to last stateHistory timestamp and freezes at T and T+5000');

    const d1 = getTaskTimelineDurations(oldTask, tNow);
    const d2 = getTaskTimelineDurations(oldTask, tNow + 5000);
    assert(d1.every(step => step.isLive === false), 'Old REJECTED task timeline steps never have isLive: true');
    assert(d1[0].durStr === '7.0s' && d2[0].durStr === '7.0s', 'Old REJECTED task timeline duration remains 7.0s at T and T+5000');
  }

  // 1c. A RUNNING task grows as now advances
  {
    const runningTask = {
      correlationId: 'TASK_RUNNING_GROWTH',
      state: 'RUNNING',
      createdAt: 10000,
      startedAt: 10000,
      stateHistory: [
        { from: null, to: 'APPROVAL_REQUESTED', timestamp: 10000 },
        { from: 'APPROVAL_REQUESTED', to: 'APPROVED', timestamp: 11000 },
        { from: 'APPROVED', to: 'QUEUED_FOR_CLAIM', timestamp: 11000 },
        { from: 'QUEUED_FOR_CLAIM', to: 'CLAIMED', timestamp: 12000 },
        { from: 'CLAIMED', to: 'RUNNING', timestamp: 12000 }
      ]
    };
    const tNow = 15000;
    const e1 = computeElapsed(runningTask, tNow);
    const e2 = computeElapsed(runningTask, tNow + 5000);
    assert(e1 === '5.0s' && e2 === '10.0s', 'RUNNING task elapsed duration grows as now advances (5.0s -> 10.0s)');

    const d1 = getTaskTimelineDurations(runningTask, tNow);
    const d2 = getTaskTimelineDurations(runningTask, tNow + 5000);
    const lastStep1 = d1[d1.length - 1];
    const lastStep2 = d2[d2.length - 1];
    assert(lastStep1.isLive === true && lastStep2.isLive === true, 'RUNNING task latest timeline step has isLive: true');
    assert(lastStep1.durationMs === 3000 && lastStep2.durationMs === 8000, 'RUNNING task latest step duration grows with now (3000ms -> 8000ms)');
    assert(lastStep1.durStr.endsWith(' active') && lastStep2.durStr.endsWith(' active'), 'RUNNING task latest step duration string includes "active"');
  }

  // 1d. Terminal tasks never isLive across all terminal states
  {
    const terminalStates = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REJECTED', 'EXPIRED'];
    for (const st of terminalStates) {
      const termTask = {
        state: st,
        createdAt: 1000,
        completedAt: 5000,
        stateHistory: [
          { from: null, to: 'RUNNING', timestamp: 1000 },
          { from: 'RUNNING', to: st, timestamp: 5000 }
        ]
      };
      const durs = getTaskTimelineDurations(termTask, 15000);
      assert(durs.every(step => step.isLive === false), `Terminal task in state '${st}' never has isLive: true on any step`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 2. IntercomService.rejectDelegation sets completedAt
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 2] IntercomService.rejectDelegation sets completedAt');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_rej_test_'));
    const intercom = new IntercomService({
      cwd: tmp,
      store: new WorkStore({ dbPath: path.join(tmp, 'queue.db') })
    });
    intercom.registerAgent({ agentId: 'worker', sessionId: 'W1', cwd: tmp });

    // Create an APPROVAL_REQUESTED task through the service API
    const userTask = intercom.createDelegation({
      fromAgent: 'user',
      toAgent: 'worker',
      instructions: 'Review and confirm this plan',
      cwd: tmp,
      requiresApproval: true
    });
    assert(userTask.state === DelegationState.APPROVAL_REQUESTED, 'Task created in APPROVAL_REQUESTED state');
    assert(userTask.completedAt === null || userTask.completedAt === undefined, 'Task has no completedAt while pending approval');

    const rejected = intercom.rejectDelegation({
      correlationId: userTask.correlationId,
      reason: 'Rejected by reviewer for tests',
      rejecter: 'test-runner'
    });

    assert(rejected.state === DelegationState.REJECTED, 'rejectDelegation sets state to REJECTED');
    assert(typeof rejected.rejectedAt === 'number' && rejected.rejectedAt > 0, 'rejectDelegation sets rejectedAt timestamp');
    assert(typeof rejected.completedAt === 'number' && rejected.completedAt > 0, 'rejectDelegation sets completedAt timestamp');
    assert(rejected.rejectedBy === 'test-runner', 'rejectDelegation records rejecter');

    // Verify task_time with this rejected task
    const e1 = computeElapsed(rejected, Date.now() + 5000);
    const e2 = computeElapsed(rejected, Date.now() + 15000);
    assert(e1 === e2, 'computeElapsed on intercom-rejected task freezes duration at completedAt');

    await intercom._persist();
    intercom.store?.close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 3. CliSessionRegistry Codex listing & test session filtering
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 3] CliSessionRegistry Codex listing & "Echo: CONSEC_" filter');
  {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_codex_fixture_'));
    const projectCwd = path.join(tmpHome, 'matching_project');
    const otherCwd = path.join(tmpHome, 'other_project');
    fs.mkdirSync(projectCwd, { recursive: true });
    fs.mkdirSync(otherCwd, { recursive: true });

    const codexSessionsDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '04');
    fs.mkdirSync(codexSessionsDir, { recursive: true });

    // Fixture 1: Matches project cwd
    const f1Path = path.join(codexSessionsDir, 'rollout-x.jsonl');
    const f1Meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-sess-match', cwd: projectCwd, timestamp: '2026-12-04T10:00:00.000Z' }
    });
    const f1User = JSON.stringify({
      payload: { type: 'user_message', message: 'Implement auth workflow and token rotation' }
    });
    const item = JSON.stringify({ type: 'response_item', payload: {
      role: 'user', content: [{ type: 'input_text', text: 'Implement auth workflow and token rotation' }]
    } });
    fs.writeFileSync(f1Path, `${f1Meta}\n${item}\n${f1User}\n`, 'utf8');

    // Fixture 2: Different project cwd
    const f2Path = path.join(codexSessionsDir, 'rollout-y.jsonl');
    const f2Meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-sess-other', cwd: otherCwd, timestamp: '2026-12-04T11:00:00.000Z' }
    });
    const f2User = JSON.stringify({
      payload: { type: 'user_message', message: 'Other workspace conversation' }
    });
    fs.writeFileSync(f2Path, `${f2Meta}\n${f2User}\n`, 'utf8');

    // Fixture 3: Test session with "Echo: CONSEC_" prefix
    const f3Path = path.join(codexSessionsDir, 'rollout-z-echo.jsonl');
    const f3Meta = JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-sess-test-echo', cwd: projectCwd, timestamp: '2026-12-04T12:00:00.000Z' }
    });
    const f3User = JSON.stringify({
      payload: { type: 'user_message', message: 'Echo: CONSEC_78291 automated probe' }
    });
    fs.writeFileSync(f3Path, `${f3Meta}\n${f3User}\n`, 'utf8');

    const registry = new CliSessionRegistry({ cwd: projectCwd, homeDir: tmpHome });
    const sessions = await registry.list('codex');

    assert(sessions.length === 1, 'Only the matching project session is listed, ignoring other cwd and Echo: CONSEC_');
    assert(sessions[0].id === 'codex-sess-match', 'Listed session has id "codex-sess-match"');
    assert(sessions[0].agent === 'codex', 'Listed session has agent "codex"');
    assert(sessions[0].title === 'Implement auth workflow and token rotation', 'Listed session title extracted from user message');
    assert(sessions[0].messageCount === 1, 'Duplicate rollout representations count as one turn');
    await registry.list('codex', { currentSessions: new Set([sessions[0].id]) });
    assert(!(await registry.list('codex'))[0].current, 'Inactive Codex sessions become resumable again');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 4. TerminalManager.getTerminalConfig for a Codex instance with resumeSessionId
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 4] TerminalManager.getTerminalConfig for Codex with resumeSessionId');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_tm_codex_'));
    const oldEnv = process.env.WORKBENCH_CODEX_BIN;
    // Point WORKBENCH_CODEX_BIN to current node executable so resolveCommand succeeds everywhere
    process.env.WORKBENCH_CODEX_BIN = process.execPath;
    try {
      const tm = new TerminalManager({ cwd: tmp, profileStorePath: path.join(tmp, 'profiles.json'), homeDir: path.join(tmp, 'home') });
      const codexInst = tm.createInstance({ profileId: 'codex', name: 'Codex-Worker' });
      assert(codexInst && codexInst.integration === 'codex', 'Created Codex terminal instance');

      const config = tm.getTerminalConfig(codexInst.id, tmp, { resumeSessionId: 'abc' });
      assert(Array.isArray(config.args), 'getTerminalConfig returns args array');
      assert(config.args[0] === 'resume' && config.args[1] === 'abc', 'args begin with ["resume", "abc"]');
    } finally {
      if (oldEnv !== undefined) {
        process.env.WORKBENCH_CODEX_BIN = oldEnv;
      } else {
        delete process.env.WORKBENCH_CODEX_BIN;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 5. REST through WorkbenchServer (/api/sessions and /api/sessions/resume)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 5] REST API /api/sessions and /api/sessions/resume');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_rest_suite_'));
    const serverCwd = path.join(tmp, 'workspace');
    const tmpHome = path.join(tmp, 'home');
    fs.mkdirSync(serverCwd, { recursive: true });
    fs.mkdirSync(tmpHome, { recursive: true });

    const server = new WorkbenchServer({
      cwd: serverCwd,
      port: 0,
      dbPath: path.join(tmp, 'q.db'),
      profileStorePath: path.join(tmp, 'p.json'),
      dispatch: false,
      usageScan: false,
      agentApproval: 'auto',
      homeDir: tmpHome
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

    // Stubs to prevent spawning real terminal processes
    let restartCall = null;
    server.terminalManager.restartTerminal = async (id, opts) => {
      restartCall = { id, opts };
      return {};
    };
    server.transcriptMirror.restoreClaude = (sessionId, projectCwd) => ({
      exists: true,
      copied: false,
      path: path.join(tmp, `${sessionId}.jsonl`)
    });
    server.transcriptMirror.restoreGemini = (sessionId, projectCwd) => ({
      exists: true,
      copied: false,
      path: path.join(tmp, `${sessionId}.jsonl`)
    });

    try {
      // 5a. GET /api/sessions returns {sessions:[], terminals:[...]} with claude/gemini terminals
      const listRes = await api('GET', '/api/sessions');
      assert(listRes.status === 200, 'GET /api/sessions returns 200');
      assert(Array.isArray(listRes.data?.sessions) && listRes.data.sessions.length === 0, 'GET /api/sessions returns { sessions: [] } for clean project cwd');
      assert(Array.isArray(listRes.data?.terminals), 'GET /api/sessions returns terminals array');
      const claudeTerm = listRes.data.terminals.find(t => t.id === 'claude');
      const geminiTerm = listRes.data.terminals.find(t => t.id === 'gemini');
      assert(claudeTerm && claudeTerm.integration === 'claude', 'terminals includes claude terminal');
      assert(geminiTerm && geminiTerm.integration === 'gemini', 'terminals includes gemini terminal');

      // 5b. POST /api/sessions/resume validations
      // agent 'x' -> 400
      const badAgentRes = await api('POST', '/api/sessions/resume', { agent: 'x', sessionId: 'valid-id' });
      assert(badAgentRes.status === 400, "POST /api/sessions/resume: agent 'x' returns 400");

      // sessionId 'a b' -> 400
      const badSessRes = await api('POST', '/api/sessions/resume', { agent: 'claude', sessionId: 'a b' });
      assert(badSessRes.status === 400, "POST /api/sessions/resume: sessionId 'a b' returns 400");

      // agent codex with no codex terminal -> 409 ERR_NO_TERMINAL
      const noCodexRes = await api('POST', '/api/sessions/resume', { agent: 'codex', sessionId: 'codex-session-1' });
      assert(noCodexRes.status === 409 && noCodexRes.data?.code === 'ERR_NO_TERMINAL', "POST /api/sessions/resume: agent codex with no codex terminal returns 409 ERR_NO_TERMINAL");

      // terminalId 'gemini' with agent claude -> 400
      const mismatchRes = await api('POST', '/api/sessions/resume', { agent: 'claude', sessionId: 'valid-id', terminalId: 'gemini' });
      assert(mismatchRes.status === 400, "POST /api/sessions/resume: terminalId 'gemini' with agent claude returns 400");

      // 5c. Active delegation / force handling
      // Put a RUNNING delegation for toAgent 'claude' in intercomService.delegations
      server.intercomService.delegations.set('CORR_RUNNING_CLAUDE', {
        correlationId: 'CORR_RUNNING_CLAUDE',
        toAgent: 'claude',
        state: 'RUNNING',
        cwd: serverCwd,
        createdAt: Date.now()
      });

      // Resume of a claude session -> 409 ERR_TERMINAL_BUSY
      restartCall = null;
      const busyRes = await api('POST', '/api/sessions/resume', { agent: 'claude', sessionId: 'sess-claude-test' });
      assert(busyRes.status === 409 && busyRes.data?.code === 'ERR_TERMINAL_BUSY', 'Resume of busy claude terminal returns 409 ERR_TERMINAL_BUSY');
      assert(restartCall === null, 'restartTerminal not called while terminal is busy');

      // Resume with force:true -> 200 with terminalId 'claude', and restartTerminal stub was called with {resumeSessionId}
      // (BUG-018 added a resumable check before anything is stopped; this suite has no real
      // transcript for this id, so mark it resumable here. tests/test_gemini_resume_resilience.js
      // covers the real check end to end.)
      const realIsResumable = server.cliSessionRegistry.isSessionResumable.bind(server.cliSessionRegistry);
      server.cliSessionRegistry.isSessionResumable = (agent, id) => id === 'sess-claude-test' || realIsResumable(agent, id);
      const forceRes = await api('POST', '/api/sessions/resume', { agent: 'claude', sessionId: 'sess-claude-test', force: true });
      assert(forceRes.status === 200, 'Resume with force:true returns 200');
      assert(forceRes.data?.terminalId === 'claude', "Resume returns terminalId 'claude'");
      assert(restartCall !== null && restartCall.id === 'claude' && restartCall.opts?.resumeSessionId === 'sess-claude-test', 'restartTerminal stub called with terminalId "claude" and { resumeSessionId: "sess-claude-test" }');

    } finally {
      await server.shutdown();
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (e) {}
    }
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
