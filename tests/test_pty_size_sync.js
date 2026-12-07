// tests/test_pty_size_sync.js
// Verification suite for BUG-017: PTY size synchronization across start, resize, restart, resume, and tab switch.

import { TerminalManager } from '../server/terminal_manager.js';
import { WorkbenchServer } from '../server/server.js';
import { WebSocket } from 'ws';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'fake_fullscreen_cli.js');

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
  console.log('  BUG-017: PTY Size Sync Test Suite');
  console.log('===============================================================\n');

  const tmpDir = path.join(os.tmpdir(), `test_pty_size_${Date.now()}`);
  const tmpHome = path.join(tmpDir, 'home');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });

  // ──────────────────────────────────────────────────────────────────────────
  // PART 1: Direct TerminalManager + node-pty with fake_fullscreen_cli
  // ──────────────────────────────────────────────────────────────────────────
  console.log('--- Part 1: TerminalManager with node-pty & fake_fullscreen_cli ---');

  const tm = new TerminalManager({ cwd: tmpDir, homeDir: tmpHome });
  // Override getTerminalConfig to run our full-screen fixture with Node
  tm.getTerminalConfig = (id, targetCwd, sessionOpts) => {
    return {
      file: process.execPath,
      args: [FIXTURE_PATH],
      env: {}
    };
  };

  let capturedOutput = '';
  const onData = (chunk) => {
    capturedOutput += chunk;
  };

  try {
    // 1.1 Start with explicit initial client size (120x40)
    capturedOutput = '';
    const term = tm.startTerminal('claude', { cols: 120, rows: 40 }, onData);
    assert(term.status === 'RUNNING', '1.1 Terminal started in RUNNING state');
    assert(term.cols === 120 && term.rows === 40, '1.1 Terminal record initialized with cols=120, rows=40');

    const gotInitSize = await waitForCondition(() => capturedOutput.includes('SIZE 120x40'), 4000);
    assert(gotInitSize, '1.1 Fixture reported initial SIZE 120x40 from PTY');

    // 1.2 Resize to 169x59 while running
    capturedOutput = '';
    tm.resize('claude', 169, 59);
    assert(term.cols === 169 && term.rows === 59, '1.2 Terminal record updated to cols=169, rows=59');
    assert(tm._lastSize.get('claude')?.cols === 169, '1.2 tm._lastSize stored cols=169');
    assert(tm._lastSize.get('claude')?.rows === 59, '1.2 tm._lastSize stored rows=59');

    const gotResized = await waitForCondition(() => capturedOutput.includes('SIZE 169x59'), 4000);
    assert(gotResized, '1.2 Fixture reported SIZE 169x59 on SIGWINCH/resize');

    // 1.3 Restart terminal without specifying size -> must retain 169x59 from _lastSize
    capturedOutput = '';
    const restarted = await tm.restartTerminal('claude', {});
    assert(restarted.status === 'RUNNING', '1.3 Restarted terminal in RUNNING state');
    assert(restarted.cols === 169 && restarted.rows === 59, '1.3 Restarted terminal record preserved cols=169, rows=59');

    const gotRestartSize = await waitForCondition(() => capturedOutput.includes('SIZE 169x59'), 4000);
    assert(gotRestartSize, '1.3 Restarted PTY spawned at 169x59 without client re-sending size');

    // 1.4 Terminate, then resize while stopped, then start without size
    await tm.terminate('claude');
    assert(tm.getStatus('claude').status === 'STOPPED', '1.4 Terminal is STOPPED');

    // Resize while stopped (e.g. client window resized while terminal stopped or restarting)
    tm.resize('claude', 140, 45);
    assert(tm._lastSize.get('claude')?.cols === 140, '1.4 _lastSize recorded cols=140 while stopped');
    assert(tm._lastSize.get('claude')?.rows === 45, '1.4 _lastSize recorded rows=45 while stopped');

    // Start without passing size -> must use the size set while stopped (140x45)
    capturedOutput = '';
    const startedAfterStopped = tm.startTerminal('claude', {}, onData);
    assert(startedAfterStopped.cols === 140 && startedAfterStopped.rows === 45, '1.4 Started terminal used size configured while stopped');

    const gotAfterStoppedSize = await waitForCondition(() => capturedOutput.includes('SIZE 140x45'), 4000);
    assert(gotAfterStoppedSize, '1.4 Fixture reported SIZE 140x45 after start');

    // 1.5 Resume-style restart (e.g. { resumeSessionId: '...' } without size)
    capturedOutput = '';
    const resumed = await tm.restartTerminal('claude', { resumeSessionId: 'resumed-session-123' });
    assert(resumed.cols === 140 && resumed.rows === 45, '1.5 Resume restart preserved 140x45');

    const gotResumedSize = await waitForCondition(() => capturedOutput.includes('SIZE 140x45'), 4000);
    assert(gotResumedSize, '1.5 Fixture reported SIZE 140x45 on resume restart');

    // Clean up tm
    await tm.terminate('claude');
  } catch (err) {
    console.error('Part 1 error:', err);
    failed++;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PART 2: End-to-End Server REST + WebSocket Integration Test
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 2: End-to-End Server REST + WebSocket Sync ---');

  const server = new WorkbenchServer({ cwd: tmpDir, port: 0, homeDir: tmpHome });
  const { port, sessionToken } = await server.start();

  // Override server's terminal manager to use the fixture
  server.terminalManager.getTerminalConfig = (id, targetCwd, sessionOpts) => {
    return {
      file: process.execPath,
      args: [FIXTURE_PATH],
      env: {}
    };
  };

  try {
    // 2.1 Connect WebSocket for 'gemini' terminal
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?id=gemini`, [`token.${sessionToken}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    let wsOutput = '';

    ws.on('message', (d) => {
      try {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'output') wsOutput += msg.data;
      } catch (e) {}
    });

    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'auth', token: sessionToken }));

    // Wait for initial spawn
    const gotWsInit = await waitForCondition(() => wsOutput.includes('SIZE'), 4000);
    assert(gotWsInit, '2.1 Initial output received over WebSocket');

    // 2.2 Client sends resize to 175x62
    wsOutput = '';
    ws.send(JSON.stringify({ type: 'resize', cols: 175, rows: 62 }));

    const gotWsResize = await waitForCondition(() => wsOutput.includes('SIZE 175x62'), 4000);
    assert(gotWsResize, '2.2 PTY resized to 175x62 via WebSocket message');

    const statusAfterResize = server.terminalManager.getStatus('gemini');
    assert(statusAfterResize.cols === 175 && statusAfterResize.rows === 62, '2.2 getStatus reports cols=175, rows=62');

    // Connect events socket before restart to capture terminal_status broadcasts
    const wsEvents = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, [`token.${sessionToken}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    let latestStatuses = null;

    wsEvents.on('message', (d) => {
      try {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'terminal_status') {
          latestStatuses = msg.payload;
        }
      } catch (e) {}
    });

    await new Promise((resolve) => wsEvents.on('open', resolve));
    wsEvents.send(JSON.stringify({ type: 'auth', token: sessionToken }));

    // 2.3 Restart via REST API (POST /api/terminals/gemini/restart)
    wsOutput = '';
    const restartRes = await fetch(`http://127.0.0.1:${port}/api/terminals/gemini/restart`, {
      method: 'POST',
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(restartRes.status === 200, '2.3 REST restart returned 200 OK');

    const statusAfterRestart = server.terminalManager.getStatus('gemini');
    assert(statusAfterRestart.cols === 175 && statusAfterRestart.rows === 62, '2.3 REST restart preserved cols=175, rows=62 in status');

    const gotRestartWsSize = await waitForCondition(() => wsOutput.includes('SIZE 175x62'), 4000);
    assert(gotRestartWsSize, '2.3 Newly spawned PTY after REST restart printed SIZE 175x62');

    // 2.4 Verify events socket broadcast terminal_status with cols=175, rows=62
    const gotStatusBroadcast = await waitForCondition(() => latestStatuses && latestStatuses.gemini, 4000);
    assert(gotStatusBroadcast, '2.4 Received terminal_status broadcast on events WebSocket');
    assert(latestStatuses?.gemini?.cols === 175, '2.4 Broadcast status for gemini has cols=175');
    assert(latestStatuses?.gemini?.rows === 62, '2.4 Broadcast status for gemini has rows=62');

    ws.close();
    wsEvents.close();
  } catch (err) {
    console.error('Part 2 error:', err);
    failed++;
  } finally {
    await server.shutdown();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PART 3: Client terminal_view.js logic verification
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- Part 3: Client terminal_view.js code inspection & verification ---');

  const terminalViewContent = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal_view.js'), 'utf8');

  assert(terminalViewContent.includes('_sendSessionResize(sess)'), '3.1 terminal_view.js contains _sendSessionResize helper');
  assert(terminalViewContent.includes('this._sendSessionResize(activeSess)'), '3.2 switchTab calls _sendSessionResize on tab switch');
  assert(terminalViewContent.includes('if (sess.isRunning && (status.pid !== previousPid || !wasRunning))'), '3.3 updateProcessStatuses detects PID change or start');
  assert(terminalViewContent.includes('if (!sess.isRunning) {\n            sess.isRunning = true;\n            this._sendSessionResize(sess);'), '3.4 ws.onmessage output calls _sendSessionResize when !sess.isRunning');
  assert(terminalViewContent.includes('this._sendSessionResize(sess);\n            } catch (e) {}'), '3.5 window resize handler invokes _sendSessionResize');

  // Clean up tmpDir
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
