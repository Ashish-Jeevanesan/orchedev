// tests/test_gemini_resume_resilience.js
// Verification suite for BUG-018: Gemini session resumption resilience,
// current-session protection, empty session filtering, and exit 42 recovery.

import { WorkbenchServer } from '../server/server.js';
import { CliSessionRegistry } from '../server/cli_session_registry.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { WebSocket } from 'ws';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'fake_gemini_cli.js');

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

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCondition(fn, timeoutMs = 5000, intervalMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await delay(intervalMs);
  }
  return false;
}

async function run() {
  console.log('===============================================================');
  console.log('  BUG-018: Gemini Session Resumption Resilience Test Suite');
  console.log('===============================================================\n');

  const tmpBase = path.join(os.tmpdir(), `test_bug018_${Date.now()}`);
  const tmpProject = path.join(tmpBase, 'project');
  const tmpHome = path.join(tmpBase, 'home');
  fs.mkdirSync(tmpProject, { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });

  const slug = 'project';
  const slugDir = path.join(tmpHome, '.gemini', 'tmp', slug);
  const chatsDir = path.join(slugDir, 'chats');
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, '.project_root'), tmpProject, 'utf8');

  // Prepare test sessions:
  // 1. Valid session with 2 user turns
  const validId = 'valid-session-1111-2222-333344445555';
  const validFile = path.join(chatsDir, `session-2026-12-05T10-00-${validId.slice(0, 8)}.jsonl`);
  const validLines = [
    JSON.stringify({ sessionId: validId, cwd: tmpProject, createdAt: new Date().toISOString() }),
    JSON.stringify({ type: 'user', content: [{ text: 'Write a unit test' }], timestamp: new Date().toISOString() }),
    JSON.stringify({ type: 'model', content: [{ text: 'Here is the test' }], timestamp: new Date().toISOString() }),
    JSON.stringify({ type: 'user', content: [{ text: 'Now run it' }], timestamp: new Date().toISOString() })
  ];
  fs.writeFileSync(validFile, validLines.join('\n') + '\n', 'utf8');

  // 2. Empty session with 0 user messages
  const emptyId = 'empty-session-aaaa-bbbb-ccccddddeeee';
  const emptyFile = path.join(chatsDir, `session-2026-12-05T10-10-${emptyId.slice(0, 8)}.jsonl`);
  // Real Gemini CLI stores its own <session_context> setup message as "type":"user" in a
  // session nobody has typed into yet; that must still count as empty.
  const emptyLines = [
    JSON.stringify({ sessionId: emptyId, cwd: tmpProject, createdAt: new Date().toISOString() }),
    JSON.stringify({ type: 'user', content: [{ text: '<session_context>\nThis is the Gemini CLI.\n</session_context>' }], timestamp: new Date().toISOString() })
  ];
  fs.writeFileSync(emptyFile, emptyLines.join('\n') + '\n', 'utf8');

  // 3. Ghost session that will be deleted after listing
  const ghostId = 'ghost-session-9999-8888-777766665555';
  const ghostFile = path.join(chatsDir, `session-2026-12-05T10-20-${ghostId.slice(0, 8)}.jsonl`);
  const ghostLines = [
    JSON.stringify({ sessionId: ghostId, cwd: tmpProject, createdAt: new Date().toISOString() }),
    JSON.stringify({ type: 'user', content: [{ text: 'A prompt' }], timestamp: new Date().toISOString() })
  ];
  fs.writeFileSync(ghostFile, ghostLines.join('\n') + '\n', 'utf8');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 1: CliSessionRegistry filtering and validation
  // ──────────────────────────────────────────────────────────────────────────
  console.log('--- Part 1: CliSessionRegistry Filtering ---');

  const registry = new CliSessionRegistry({ cwd: tmpProject, homeDir: tmpHome });
  const initialList = await registry.list('gemini');

  const hasValid = initialList.some((s) => s.id === validId);
  const hasEmpty = initialList.some((s) => s.id === emptyId);
  const hasGhost = initialList.some((s) => s.id === ghostId);

  assert(hasValid, '1.1 Valid session with user messages is listed');
  assert(!hasEmpty, '1.2 Empty session with 0 user messages is NOT listed');
  assert(hasGhost, '1.3 Ghost session with user messages is initially listed');

  assert(registry.isSessionResumable('gemini', validId) === true, '1.4 isSessionResumable returns true for valid session');
  assert(registry.isSessionResumable('gemini', emptyId) === false, '1.5 isSessionResumable returns false for empty session');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 2: Server REST API and Current Session Protection
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 2: Server REST API & Current Session Protection ---');

  const server = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0 });
  server.homeDir = tmpHome;
  server.cliSessionRegistry.home = tmpHome;
  const { port, sessionToken } = await server.start();

  // Override terminal manager config to use our fake Gemini CLI
  server.terminalManager.getTerminalConfig = (id, targetCwd, sessionOpts) => {
    const extraArgs = [];
    if (sessionOpts?.resumeSessionId) {
      extraArgs.push('--resume', sessionOpts.resumeSessionId);
    } else if (sessionOpts?.sessionId) {
      extraArgs.push('--session-id', sessionOpts.sessionId);
    }
    return {
      file: process.execPath,
      args: [FIXTURE_PATH, ...extraArgs],
      env: { USERPROFILE: tmpHome, HOME: tmpHome }
    };
  };

  try {
    // 2.1 Start gemini terminal
    const startRes = await (await fetch(`http://127.0.0.1:${port}/api/terminals/gemini/start`, {
      method: 'POST',
      headers: { 'X-Session-Token': sessionToken }
    })).json();

    assert(startRes.status === 'RUNNING', '2.1 Gemini terminal started');
    const runningSessionId = startRes.cliSessionId;
    assert(typeof runningSessionId === 'string' && runningSessionId.length > 0, '2.1 Terminal has active cliSessionId');

    // 2.2 Query GET /api/sessions -> running session must have current: true
    const sessionsRes = await (await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { 'X-Session-Token': sessionToken }
    })).json();

    const terminals = sessionsRes.terminals;
    const geminiTerm = terminals.find((t) => t.id === 'gemini');
    assert(geminiTerm && geminiTerm.currentSessionId === runningSessionId, '2.2 Terminal info reflects currentSessionId');

    // 2.3 Attempt to resume the terminal's OWN currently running session -> 409 ERR_SESSION_CURRENT
    const resumeCurrentRes = await fetch(`http://127.0.0.1:${port}/api/sessions/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agent: 'gemini', sessionId: runningSessionId, terminalId: 'gemini' })
    });
    assert(resumeCurrentRes.status === 409, '2.3 Resuming terminal own current session returned 409');
    const resumeCurrentData = await resumeCurrentRes.json();
    assert(resumeCurrentData.code === 'ERR_SESSION_CURRENT', '2.3 Returned ERR_SESSION_CURRENT code');
    assert(server.terminalManager.getStatus('gemini').status === 'RUNNING', '2.3 Running terminal was NOT disturbed');

    // 2.4 Delete ghost file, then attempt to resume it -> 404 ERR_SESSION_NOT_FOUND without killing terminal
    fs.unlinkSync(ghostFile);
    assert(!fs.existsSync(ghostFile), '2.4 Ghost session file deleted from disk');

    const oldPid = server.terminalManager.getStatus('gemini').pid;
    const resumeGhostRes = await fetch(`http://127.0.0.1:${port}/api/sessions/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agent: 'gemini', sessionId: ghostId, terminalId: 'gemini' })
    });
    assert(resumeGhostRes.status === 404, '2.4 Resuming missing session returned 404');
    const resumeGhostData = await resumeGhostRes.json();
    assert(resumeGhostData.code === 'ERR_SESSION_NOT_FOUND', '2.4 Returned ERR_SESSION_NOT_FOUND code');
    assert(server.terminalManager.getStatus('gemini').status === 'RUNNING', '2.4 Running terminal remains RUNNING');
    assert(server.terminalManager.getStatus('gemini').pid === oldPid, '2.4 Running terminal PID unchanged');

    // 2.5 Resume valid session -> success, stays RUNNING
    const resumeValidRes = await fetch(`http://127.0.0.1:${port}/api/sessions/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agent: 'gemini', sessionId: validId, terminalId: 'gemini' })
    });
    assert(resumeValidRes.status === 200, '2.5 Resuming valid session returned 200 OK');
    const validTermStatus = server.terminalManager.getStatus('gemini');
    assert(validTermStatus.status === 'RUNNING', '2.5 Terminal is RUNNING after resuming valid session');
    assert(validTermStatus.cliSessionId === validId, '2.5 Terminal cliSessionId set to valid session id');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 3: CLI Exit 42 Auto-Recovery
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 3: CLI Exit 42 Automatic Fresh Restart ---');

    // Connect events socket to listen for toast and workbench_event
    const wsEvents = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, [`token.${sessionToken}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    let gotResumeFailedToast = false;
    let gotResumeFailedEvent = false;

    wsEvents.on('message', (d) => {
      try {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'toast' && msg.payload?.message?.includes('failed (exit 42)')) {
          gotResumeFailedToast = true;
        }
        if (msg.type === 'workbench_event' && msg.payload?.eventType === 'TERMINAL_RESUME_FAILED') {
          gotResumeFailedEvent = true;
        }
      } catch (e) {}
    });

    await new Promise((resolve) => wsEvents.on('open', resolve));
    wsEvents.send(JSON.stringify({ type: 'auth', token: sessionToken }));

    // Force restart with a non-existent session ID directly on terminalManager to trigger exit 42
    const nonExistentId = 'corrupt-session-1234-5678-999900001111';
    await server.terminalManager.restartTerminal('gemini', { resumeSessionId: nonExistentId });

    // The fake CLI will exit 42 because session file does not exist
    // TerminalManager must catch this, log TERMINAL:RESUME_FAILED, and spawn a fresh terminal automatically
    const recovered = await waitForCondition(() => {
      const st = server.terminalManager.getStatus('gemini');
      return st.status === 'RUNNING' && st.cliSessionId !== nonExistentId;
    }, 6000);

    assert(recovered, '3.1 TerminalManager automatically recovered and spawned fresh terminal after exit 42');

    const gotToast = await waitForCondition(() => gotResumeFailedToast, 3000);
    assert(gotToast, '3.2 Broadcasted warning toast explaining resume failure and fresh start');

    const gotEvent = await waitForCondition(() => gotResumeFailedEvent, 3000);
    assert(gotEvent, '3.3 Broadcasted TERMINAL_RESUME_FAILED workbench event for Activity feed');

    wsEvents.close();
  } catch (err) {
    console.error('Part 2/3 error:', err);
    failed++;
  } finally {
    await server.shutdown();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Part 5: A resumed terminal that OrcheDev itself stops within 10 s is NOT a resume
  // failure. Windows reports a killed process with a non-zero exit code; recovery must
  // not start a second process next to the one restartTerminal() starts.
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 5: Stopping a just-resumed terminal does not trigger recovery ---');
  {
    const tm = new TerminalManager({ cwd: tmpProject, homeDir: tmpHome });
    tm.getTerminalConfig = (id, targetCwd, sessionOpts) => ({
      file: process.execPath,
      args: [FIXTURE_PATH, ...(sessionOpts?.resumeSessionId ? ['--resume', sessionOpts.resumeSessionId] : [])],
      env: { USERPROFILE: tmpHome, HOME: tmpHome }
    });
    let failures = 0;
    tm.onResumeFailure(() => { failures++; });
    let out = '';
    try {
      const resumed = tm.startTerminal('gemini', { resumeSessionId: validId }, (d) => { out += d; });
      const up = await waitForCondition(() => out.includes('Resumed session'), 5000);
      assert(up, '5.1 Fake Gemini resumed the valid session and is running');
      const restarted = await tm.restartTerminal('gemini');
      await delay(1500);
      assert(failures === 0, '5.2 restartTerminal() within 10 s of a resume does not fire a resume failure');
      const current = tm.terminals.get('gemini');
      assert(current && current.pid === restarted.pid && current.pid !== resumed.pid && current.status === 'RUNNING',
        '5.3 Exactly the restarted process is running (no second fresh start)');
      await tm.terminate('gemini');
      await delay(300);
      assert(failures === 0, '5.4 Stopping a fresh (non-resumed) terminal never fires a resume failure');
    } catch (err) {
      console.error('Part 5 error:', err);
      failed++;
    } finally {
      try { await tm.terminate('gemini'); } catch (e) {}
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Part 4: Code Inspection for stray ^L and UI safeguards
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 4: Stray ^L and UI safeguards inspection ---');

  const termViewContent = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal_view.js'), 'utf8');
  const sessViewContent = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'sessions_view.js'), 'utf8');

  // Verify clearBuffer only sends \x0c when session is running
  assert(termViewContent.includes('if (sess.isRunning && sess.ws && sess.ws.readyState === WebSocket.OPEN) {\n        sess.ws.send(JSON.stringify({ type: \'input\', data: \'\\x0c\' }));'), '4.1 clearBuffer guards \\x0c with sess.isRunning');

  // Verify btn-term-restart does not call clearBuffer or send \x0c
  assert(!termViewContent.includes('this.clearBuffer(id);\n        this._callTermAction(id, \'restart\');'), '4.2 Restart button does not send \\x0c before restart');

  // Verify sessions_view renders Current badge and blocks clicking resume on active session
  assert(sessViewContent.includes('session-current-badge') && sessViewContent.includes('Current'), '4.3 sessions_view.js renders Current badge for active session');
  assert(sessViewContent.includes('t.currentSessionId !== sessionId'), '4.4 sessions_view.js filters out currently running terminal from resume targets');

  // Clean up tmp files
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch (e) {}

  console.log('\n===============================================================');
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

run().catch((e) => {
  console.error('Fatal test error:', e);
  process.exit(1);
});
