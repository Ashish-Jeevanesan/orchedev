// tests/test_direct_prompts.js
// BUG-044: Verification suite for direct prompt recording, echo filtering,
// user steering clock pauses, "Track as task", and privacy retention.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WebSocket } from 'ws';
import { WorkbenchServer } from '../server/server.js';
import { WorkStore } from '../server/work_store.js';
import { logger } from '../server/logger.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_PATH = path.join(PROJECT_ROOT, 'server', 'hooks', 'agent_hook.mjs');
// Apollo: both terminals run the stub; the suite must never start a real AI CLI (BUG-034).
const STUB_CLI = path.join(PROJECT_ROOT, 'tests', 'helpers', 'stub_cli.mjs');

let passed = 0;
let failed = 0;

function assert(condition, desc, detail = '') {
  if (condition) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`);
    failed++;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 6000, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function attachTerminal(port, token, id) {
  return new Promise((resolve, reject) => {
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
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      resolve(state);
    });
    ws.on('error', reject);
  });
}

function runHook(args, stdinJson, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK_PATH, ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, ...env }
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify(stdinJson || {}));
  });
}

async function run() {
  console.log('===============================================================');
  console.log('  BUG-044: Direct Prompts & Steering Verification Suite');
  console.log('===============================================================');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_dp_'));
  const dbPath = path.join(tmpDir, 'test_workbench.db');

  let server = null;
  let wsState = null;
  const capturedLogs = [];
  const origInfo = logger.info.bind(logger);
  const origWarn = logger.warn.bind(logger);
  const origDebug = logger.debug.bind(logger);

  logger.info = (tag, msg, meta) => {
    capturedLogs.push({ level: 'info', tag, msg, meta });
    origInfo(tag, msg, meta);
  };
  logger.warn = (tag, msg, meta) => {
    capturedLogs.push({ level: 'warn', tag, msg, meta });
    origWarn(tag, msg, meta);
  };
  logger.debug = (tag, msg, meta) => {
    capturedLogs.push({ level: 'debug', tag, msg, meta });
    origDebug(tag, msg, meta);
  };

  try {
    server = new WorkbenchServer({
      port: 0,
      cwd: tmpDir,
      homeDir: tmpDir,
      dbPath,
      usageScanning: false,
      prePrepare: false,
      cliOverrides: { claude: STUB_CLI, gemini: STUB_CLI }
    });
    const { port, sessionToken } = await server.start();

    // ── Check 1: Claude path (AC1) ──────────────────────────────────────────
    console.log('\n--- Check 1: Claude path (AC1) ---');
    const prompt500 = 'A'.repeat(500);
    const broadcastEvents = [];
    server.broadcastEvent = (type, payload) => {
      if (type === 'workbench_event') broadcastEvents.push(payload);
    };

    const res1 = await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        agentId: 'claude',
        event: 'UserPromptSubmit',
        prompt: prompt500
      })
    });
    assert(res1.status === 200, 'Check 1: POST /api/agent-events returns 200');

    const list1 = server.store.listDirectPrompts();
    const row1 = list1.find((r) => r.text === prompt500);
    assert(
      !!row1 &&
      row1.kind === 'prompt' &&
      row1.source === 'claude_hook' &&
      row1.chars === 500 &&
      row1.truncated === 0,
      'Check 1: Stored direct prompt row matches kind prompt, source claude_hook, chars 500, truncated 0'
    );

    const broadcast1 = broadcastEvents.find((e) => e.eventType === 'USER_DIRECT_PROMPT' && e.details?.directPrompt?.id === row1?.id);
    assert(!!broadcast1, 'Check 1: USER_DIRECT_PROMPT event broadcast to activity feed with directPrompt row');

    // Create a running task for claude and send another prompt
    const task1 = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'claude',
      instructions: 'Test task 1',
      requiresApproval: false
    });
    server.intercomService._transitionTask(task1, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task1, 'RUNNING', 'Starting test', 'user');

    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        agentId: 'claude',
        event: 'UserPromptSubmit',
        prompt: 'Steering instruction while running'
      })
    });

    const taskEvents1 = server.store.listEvents(task1.correlationId);
    const directTaskEvent = taskEvents1.find((e) => e.type === 'USER_DIRECT_PROMPT');
    assert(
      !!directTaskEvent && directTaskEvent.summary === 'Steering instruction while running',
      'Check 1: USER_DIRECT_PROMPT added to task_events when task is RUNNING'
    );
    server.intercomService._transitionTask(task1, 'COMPLETED', 'Finished check 1', 'claude');

    // ── Check 2: Hook script ────────────────────────────────────────────────
    console.log('\n--- Check 2: Hook script ---');
    const hookResult = await runHook([
      '--agent', 'claude',
      '--port', String(port),
      '--token', sessionToken,
      '--event', 'UserPromptSubmit'
    ], { prompt: 'hook_script_prompt_x' });
    assert(hookResult.code === 0, 'Check 2: Hook script exits 0');
    assert(hookResult.out === '', 'Check 2: Hook script stdout is empty on UserPromptSubmit');
    const row2 = server.store.listDirectPrompts().find((r) => r.text === 'hook_script_prompt_x');
    assert(!!row2 && row2.source === 'claude_hook', 'Check 2: Prompt submitted via hook script appears in store');

    // ── Check 3: Gemini path (AC2) ──────────────────────────────────────────
    console.log('\n--- Check 3: Gemini path (AC2) ---');
    // Set up fake Gemini chat file
    const geminiSessionId = 'test-gemini-session-001';
    const chatsDir = path.join(tmpDir, '.gemini', 'tmp', 'test-proj', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const chatFile = path.join(chatsDir, `session-2026-12-10T12-00-${geminiSessionId.slice(0, 8)}.jsonl`);

    // Write an old record before service start (to verify since rule)
    const oldTime = new Date(Date.now() - 3600000).toISOString();
    fs.writeFileSync(chatFile, JSON.stringify({
      id: 'old-user-rec-1',
      timestamp: oldTime,
      type: 'user',
      content: [{ text: 'Old prompt before start' }]
    }) + '\n');

    // Point transcript mirror to return our chat path
    server.transcriptMirror.getGeminiChatPath = (sid, cwd) => chatFile;
    // Mock gemini instance status
    server.terminalManager.getStatus = (id) => {
      if (id === 'gemini') return { status: 'RUNNING', cliSessionId: geminiSessionId };
      return { status: 'RUNNING', cliSessionId: null };
    };

    // Trigger Gemini tail poll
    server.directPrompts._pollGeminiChats();
    const oldPromptRow = server.store.listDirectPrompts().find((r) => r.text === 'Old prompt before start');
    assert(!oldPromptRow, 'Check 3: Old record before start time is skipped by since rule');

    // Write session_context (must be skipped)
    fs.appendFileSync(chatFile, JSON.stringify({
      id: 'context-rec-2',
      timestamp: new Date().toISOString(),
      type: 'user',
      content: [{ text: '<session_context>\nSome system context\n</session_context>' }]
    }) + '\n');

    // Write functionResponse (tool result; must be skipped)
    fs.appendFileSync(chatFile, JSON.stringify({
      id: 'tool-rec-3',
      timestamp: new Date().toISOString(),
      type: 'user',
      content: [{ functionResponse: { name: 'list_dir', response: {} } }]
    }) + '\n');

    // Write valid user prompt
    const userPromptTime = new Date().toISOString();
    const userPromptTimeMs = Date.parse(userPromptTime);
    fs.appendFileSync(chatFile, JSON.stringify({
      id: 'user-rec-4',
      timestamp: userPromptTime,
      type: 'user',
      content: [{ text: 'Hello from direct Gemini prompt!' }]
    }) + '\n');

    server.directPrompts._pollGeminiChats();

    const geminiPromptRow = server.store.listDirectPrompts().find((r) => r.text === 'Hello from direct Gemini prompt!');
    assert(
      !!geminiPromptRow &&
      geminiPromptRow.source === 'gemini_chat' &&
      geminiPromptRow.ts === userPromptTimeMs,
      'Check 3: Valid Gemini user record recorded with source gemini_chat and matching timestamp'
    );
    const contextPromptRow = server.store.listDirectPrompts().find((r) => r.text?.includes('<session_context>'));
    assert(!contextPromptRow, 'Check 3: <session_context> record is skipped');
    const geminiRows3 = server.store.listDirectPrompts().filter((r) => r.terminal_id === 'gemini');
    assert(geminiRows3.length === 1, 'Check 3 (Apollo): functionResponse and session_context records add no row (1 gemini row)', `rows: ${geminiRows3.length}`);

    // ── Check 4: Echo filter (AC3), both paths ──────────────────────────────
    console.log('\n--- Check 4: Echo filter (AC3) ---');
    const injectedText = 'Task instructions injected by OrcheDev';
    const injectTime = Date.now();

    // Call noteInjected (simulating TerminalManager.injectInput after \r)
    server.directPrompts.noteInjected('claude', injectedText, injectTime);

    // Prompt submitted within 10s of injection -> ECHO filtered!
    server.directPrompts.recordPrompt('claude', {
      text: injectedText,
      at: injectTime + 2000,
      source: 'claude_hook'
    });
    const echoRow = server.store.listDirectPrompts().find((r) => r.text === injectedText && r.ts === injectTime + 2000);
    assert(!echoRow, 'Check 4: Echo prompt within 10s of injection is filtered out');

    // Same text submitted 15s later -> recorded as direct prompt!
    server.directPrompts.recordPrompt('claude', {
      text: injectedText,
      at: injectTime + 15000,
      source: 'claude_hook'
    });
    const nonEchoRow = server.store.listDirectPrompts().find((r) => r.text === injectedText && r.ts === injectTime + 15000);
    assert(!!nonEchoRow, 'Check 4: Same text submitted 15s later is recorded as direct prompt');

    // Test Gemini echo with reader lag:
    // When injection happens at T, Gemini writes record with timestamp T + 1000ms.
    // Even if reader reads at T + 12000ms, because record.timestamp is T + 1000ms (within 10s of T),
    // it MUST match the echo filter (mutation b uses read time instead of timestamp).
    const geminiInjected = 'Gemini injected task text';
    const geminiInjTime = Date.now();
    server.directPrompts.noteInjected('gemini', geminiInjected, geminiInjTime);

    fs.appendFileSync(chatFile, JSON.stringify({
      id: 'echo-rec-lag',
      timestamp: new Date(geminiInjTime + 1000).toISOString(),
      type: 'user',
      content: [{ text: geminiInjected }]
    }) + '\n');

    // Simulate reader lag of 12 seconds
    const origNow = server.directPrompts.now;
    server.directPrompts.now = () => geminiInjTime + 12000;
    server.directPrompts._pollGeminiChats();
    server.directPrompts.now = origNow;

    const geminiEchoRow = server.store.listDirectPrompts().find((r) => r.text === geminiInjected);
    assert(!geminiEchoRow, 'Check 4: Gemini echo uses record timestamp, not read time, and is filtered out');

    // ── Check 5: Commands and empty (AC4) ───────────────────────────────────
    console.log('\n--- Check 5: Commands and empty (AC4) ---');
    wsState = await attachTerminal(port, sessionToken, 'claude');
    await waitFor(() => wsState.output.length > 0, 5000);

    // 5a: /compress now\r over terminal websocket
    wsState.ws.send(JSON.stringify({ type: 'input', data: '/compress now\r' }));
    await waitFor(() => server.store.listDirectPrompts().some((r) => r.text === '/compress'));
    const compressRows = server.store.listDirectPrompts().filter((r) => r.text?.startsWith('/compress'));
    assert(
      compressRows.length === 1 && compressRows[0].text === '/compress' && compressRows[0].kind === 'command',
      'Check 5: /compress now\\r stores kind command and text /compress (arguments stripped)'
    );

    // 5b: Dedupe: same command again via Claude hook within 5s
    server.directPrompts.recordPrompt('claude', {
      text: '/compress',
      at: Date.now(),
      source: 'claude_hook'
    });
    const compressRowsAfterHook = server.store.listDirectPrompts().filter((r) => r.text === '/compress');
    assert(compressRowsAfterHook.length === 1, 'Check 5: Same command within 5s is deduped to one row');

    // 5c: An empty \r -> nothing
    const countBeforeEmpty = server.store.listDirectPrompts().length;
    wsState.ws.send(JSON.stringify({ type: 'input', data: '\r' }));
    await sleep(200);
    assert(server.store.listDirectPrompts().length === countBeforeEmpty, 'Check 5: Empty \\r stores nothing');

    // 5d: A line with an arrow key before \r (/model\x1b[A\r) -> nothing (uncertain)
    wsState.ws.send(JSON.stringify({ type: 'input', data: '/model\x1b[A\r' }));
    await sleep(200);
    const modelRow = server.store.listDirectPrompts().find((r) => r.text?.startsWith('/model'));
    assert(!modelRow, 'Check 5: Line with arrow key escape sequence is marked uncertain and dropped');

    // 5e: A paste \x1b[200~/clear\x1b[201~\r -> /clear
    wsState.ws.send(JSON.stringify({ type: 'input', data: '\x1b[200~/clear\x1b[201~\r' }));
    await waitFor(() => server.store.listDirectPrompts().some((r) => r.text === '/clear'));
    const clearRow = server.store.listDirectPrompts().find((r) => r.text === '/clear');
    assert(!!clearRow && clearRow.kind === 'command', 'Check 5: Bracketed paste \\x1b[200~/clear\\x1b[201~\\r records /clear');

    // 5f (Apollo): server-side writes (the approval answers use write()) are not the user's
    // keystrokes. Use a line that WOULD be recorded if it went through the keystroke buffer.
    server.terminalManager.write('claude', '/approvecheck\r');
    await sleep(300);
    const serverWriteRow = server.store.listDirectPrompts().find((r) => r.text === '/approvecheck');
    assert(!serverWriteRow, 'Check 5: TerminalManager.write() from server code is not recorded (a slash line)');
    wsState.ws.send(JSON.stringify({ type: 'input', data: '/approvecheck\r' }));
    await waitFor(() => server.store.listDirectPrompts().some((r) => r.text === '/approvecheck'), 3000);
    assert(server.store.listDirectPrompts().some((r) => r.text === '/approvecheck'), 'Check 5 (positive control): the same line typed over the WebSocket is recorded');

    // 5g (Apollo): a command from the Claude hook keeps only its name, never the arguments
    const hookCmdRes = await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: '/model secret-arg-xyz' })
    });
    assert(hookCmdRes.status === 200, 'Check 5g: hook command accepted');
    const modelRows = server.store.listDirectPrompts().filter((r) => (r.text || '').startsWith('/model'));
    assert(modelRows.length === 1 && modelRows[0].text === '/model' && modelRows[0].kind === 'command',
      'Check 5g: hook command stored as /model only', JSON.stringify(modelRows));
    assert(!server.store.listDirectPrompts().some((r) => (r.text || '').includes('secret-arg-xyz')),
      'Check 5g: hook command arguments are not stored');

    // ── Check 16 (Apollo): echo filter through the REAL injection path ─────
    // Checks 4 called noteInjected() by hand; this proves TerminalManager.injectInput ->
    // onInjected -> noteInjected is wired, for both the plain call and the dispatcher's _inject.
    console.log('\n--- Check 16: Echo filter through injectInput and the dispatcher ---');
    const injText16 = 'OrcheDev typed this through injectInput 16';
    await server.terminalManager.injectInput('claude', injText16, { submitDelayMs: 50 });
    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: injText16 })
    });
    assert(!server.store.listDirectPrompts().some((r) => r.text === injText16),
      'Check 16: text typed by injectInput and echoed by the Claude hook is not recorded');
    const injText16b = 'OrcheDev typed this through the dispatcher 16b';
    await server.dispatcher._inject('claude', injText16b);
    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: injText16b })
    });
    assert(!server.store.listDirectPrompts().some((r) => r.text === injText16b),
      'Check 16: text typed by the dispatcher (_inject) is not recorded');
    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: injText16b })
    });
    assert(server.store.listDirectPrompts().filter((r) => r.text === injText16b).length === 1,
      'Check 16: the same text a second time (one echo per injection) is recorded');

    // 16b (live finding): Claude's hook wraps a long paste as <pasted_content id="..">..</pasted_content id="..">.
    // OrcheDev types everything as a paste, so its long messages come back wrapped.
    const wrap = (t) => '\n\n<pasted_content id="9b26">\n' + t + '\n</pasted_content id="9b26">\n';
    const longInj = 'OrcheDev long report 16b. ' + 'report line '.repeat(120);
    await server.terminalManager.injectInput('claude', longInj, { submitDelayMs: 50 });
    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: wrap(longInj) })
    });
    assert(!server.store.listDirectPrompts().some((r) => (r.text || '').includes('OrcheDev long report 16b')),
      'Check 16b: a long injected message that comes back wrapped in <pasted_content> is not recorded');
    const userPaste = 'User long paste 16b. ' + 'pasted words '.repeat(100);
    await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', event: 'UserPromptSubmit', prompt: wrap(userPaste) })
    });
    const pasteRow = server.store.listDirectPrompts().find((r) => (r.text || '').startsWith('User long paste 16b'));
    assert(!!pasteRow && pasteRow.text === userPaste.trim() && !pasteRow.text.includes('pasted_content'),
      'Check 16b: a user paste is stored without the wrapper', pasteRow ? pasteRow.text.slice(0, 80) : 'no row');

    // ── Check 17 (Apollo): steering when the agent is already busy, and a quiet Gemini ──
    console.log('\n--- Check 17: Steering turn-end detection ---');
    // 17a: Claude already working (hook) when the prompt lands: no idle->working change follows.
    const task17 = server.intercomService.createDelegation({
      fromAgent: 'user', toAgent: 'claude', instructions: 'Task for check 17', requiresApproval: false
    });
    server.intercomService._transitionTask(task17, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task17, 'RUNNING', 'Running task 17', 'user');
    server.activity.recordHook('claude', { event: 'PreToolUse' });
    assert(server.directPrompts.getAgentState('claude') === 'working', 'Check 17a: Claude is working (hook)');
    let clock17 = Date.now();
    server.directPrompts.now = () => clock17;
    server.directPrompts.recordPrompt('claude', { text: 'Correction while busy 17', at: clock17, source: 'claude_hook' });
    assert(!!task17.steeringSince, 'Check 17a: steering started');
    clock17 += 61000;
    server.directPrompts._checkSteeringCaps();
    assert(!!task17.steeringSince, 'Check 17a: still steering after 61 s while the agent works (not ended as "went nowhere")');
    server.activity.recordHook('claude', { event: 'Stop' });
    server.directPrompts._checkSteeringCaps();
    assert(!task17.steeringSince, 'Check 17a: Stop hook (turn end) ends steering');
    server.directPrompts.now = () => Date.now();
    server.intercomService._transitionTask(task17, 'COMPLETED', 'Finished check 17a', 'claude');

    // 17c: busy when the prompt lands, and the turn ends before the next 2 s poll: steering ends
    // at that first idle poll (the starting state counts as "seen working"), not 60 s later.
    const task17c = server.intercomService.createDelegation({
      fromAgent: 'user', toAgent: 'claude', instructions: 'Task for check 17c', requiresApproval: false
    });
    server.intercomService._transitionTask(task17c, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task17c, 'RUNNING', 'Running task 17c', 'user');
    server.activity.recordHook('claude', { event: 'PreToolUse' });
    server.directPrompts.recordPrompt('claude', { text: 'Quick correction 17c', at: Date.now(), source: 'claude_hook' });
    server.activity.recordHook('claude', { event: 'Stop' });
    server.directPrompts._checkSteeringCaps();
    assert(!task17c.steeringSince, 'Check 17c: prompt during a busy turn that then ends: steering ends at the first idle poll');
    server.intercomService._transitionTask(task17c, 'COMPLETED', 'Finished check 17c', 'claude');

    // 17b: Gemini has no hooks. During a task a quiet Gemini shows "working (on task, quiet)",
    // which never changes to idle; the turn end must still be found.
    server.terminalManager.startTerminal('gemini', { cwd: tmpDir });
    const task17b = server.intercomService.createDelegation({
      fromAgent: 'user', toAgent: 'gemini', instructions: 'Task for check 17b', requiresApproval: false
    });
    server.intercomService._transitionTask(task17b, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task17b, 'RUNNING', 'Running task 17b', 'user');
    await sleep(3000); // let the stub's start-up output age past the "recent output" window
    server.activity.tick();
    const snap17b = server.activity.last.get('gemini');
    assert(snap17b && snap17b.state === 'working' && snap17b.source === 'task',
      'Check 17b: quiet Gemini on a task shows working/source task', JSON.stringify(snap17b));
    assert(server.directPrompts.getAgentState('gemini') === 'idle', 'Check 17b: getAgentState maps "quiet on a task" to idle');
    server.directPrompts.recordPrompt('gemini', { text: 'Gemini steer 17b', at: Date.now(), source: 'gemini_chat' });
    assert(!!task17b.steeringSince, 'Check 17b: steering started');
    server.activity.recordHook('gemini', { event: 'PreToolUse' }); // the agent starts its turn
    server.directPrompts._checkSteeringCaps();
    assert(!!task17b.steeringSince, 'Check 17b: still steering while working');
    server.activity.hooks.delete('gemini'); // turn over: back to the quiet-on-task fallback
    server.activity.tick();
    server.directPrompts._checkSteeringCaps();
    assert(!task17b.steeringSince, 'Check 17b: quiet again after working ends steering (no 30-min wait)');
    server.intercomService._transitionTask(task17b, 'COMPLETED', 'Finished check 17b', 'gemini');

    // ── Check 6: Task timeline (AC5) ────────────────────────────────────────
    console.log('\n--- Check 6: Task timeline (AC5) ---');
    const task6 = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'claude',
      instructions: 'Task for timeline check',
      requiresApproval: false
    });
    server.intercomService._transitionTask(task6, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task6, 'RUNNING', 'Running task 6', 'user');

    server.directPrompts.recordPrompt('claude', {
      text: 'Direct steering prompt for task 6',
      at: Date.now(),
      source: 'claude_hook'
    });

    assert(task6.steeringSince !== undefined && task6.steeringSince > 0, 'Check 6: Direct prompt sets task.steeringSince');
    const events6 = server.store.listEvents(task6.correlationId);
    assert(
      events6.some((e) => e.type === 'USER_DIRECT_PROMPT' && e.summary === 'Direct steering prompt for task 6'),
      'Check 6: Direct prompt adds USER_DIRECT_PROMPT to task_events'
    );

    // A command (/status) adds nothing to task_events and does not change steeringSince
    const prevSteering = task6.steeringSince;
    server.directPrompts.recordPrompt('claude', {
      text: '/status',
      at: Date.now(),
      source: 'keystrokes'
    });
    const commandEvents = server.store.listEvents(task6.correlationId).filter((e) => e.summary?.includes('/status'));
    assert(commandEvents.length === 0, 'Check 6: Slash command does NOT add an event to task_events');
    assert(task6.steeringSince === prevSteering, 'Check 6: Slash command does NOT restart steeringSince');
    server.intercomService._transitionTask(task6, 'COMPLETED', 'Finished check 6', 'claude');

    // ── Check 7: Clock (AC6) ────────────────────────────────────────────────
    console.log('\n--- Check 7: Clock (AC6) ---');
    // Ensure pauseClockWhileSteering is on
    server.intercomService.pauseClockWhileSteering = true;
    const task7 = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'gemini',
      instructions: 'Clock pause test task',
      executionTimeoutMs: 2000,
      requiresApproval: false
    });
    server.intercomService._transitionTask(task7, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task7, 'RUNNING', 'Running task 7', 'user');

    // Send direct prompt to trigger steering
    server.directPrompts.recordPrompt('gemini', {
      text: 'Steer gemini task clock',
      at: Date.now(),
      source: 'gemini_chat'
    });
    assert(task7.steeringSince > 0, 'Check 7: Steering active on task 7');

    // Run intercom timeout check tick
    server.intercomService._checkLifecycleTimeouts();
    assert(task7.pauseReason === 'user_steering', 'Check 7: Intercom tick pauses clock with pauseReason user_steering');
    const clockPausedEvent = server.store.listEvents(task7.correlationId).find((e) => e.type === 'TASK_CLOCK_PAUSED');
    assert(!!clockPausedEvent, 'Check 7: TASK_CLOCK_PAUSED event emitted');

    // Wait 500ms to let paused time accumulate
    await sleep(500);

    // Drive onAgentState('gemini', 'working') then 'idle' -> steering ends
    server.directPrompts.onAgentState('gemini', 'working');
    server.directPrompts.onAgentState('gemini', 'idle');
    assert(task7.steeringSince === undefined, 'Check 7: Driving working then idle clears steeringSince');

    // Next intercom tick resumes clock
    server.intercomService._checkLifecycleTimeouts();
    assert(task7.humanWaitSince === null, 'Check 7: Clock resumed: humanWaitSince cleared');
    assert((task7.pausedMs || 0) >= 400, 'Check 7: pausedMs grew by the steering duration');
    const clockResumedEvent = server.store.listEvents(task7.correlationId).find((e) => e.type === 'TASK_CLOCK_RESUMED');
    assert(!!clockResumedEvent, 'Check 7: TASK_CLOCK_RESUMED event emitted with elapsed seconds');
    server.intercomService._transitionTask(task7, 'COMPLETED', 'Finished check 7', 'gemini');

    // Test with setting off:
    server.intercomService.pauseClockWhileSteering = false;
    server.intercomService.taskTimeoutExtension = false;
    const task7b = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'gemini',
      instructions: 'Clock pause disabled test',
      executionTimeoutMs: 200,
      requiresApproval: false
    });
    server.intercomService._transitionTask(task7b, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task7b, 'RUNNING', 'Running task 7b', 'user');
    task7b.startedAt = Date.now() - 1000; // expired budget
    server.directPrompts.recordPrompt('gemini', {
      text: 'Steer with clock pause off',
      at: Date.now(),
      source: 'gemini_chat'
    });
    server.intercomService._checkLifecycleTimeouts();
    assert(task7b.state === 'TIMED_OUT', 'Check 7: With pauseClockWhileSteering off, expired task times out despite steering');
    server.intercomService.pauseClockWhileSteering = true;
    server.intercomService.taskTimeoutExtension = true;

    // ── Check 8: Steering ends without a turn ────────────────────────────────
    console.log('\n--- Check 8: Steering ends without a turn ---');
    const task8 = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'claude',
      instructions: 'Idle timeout test task',
      requiresApproval: false
    });
    server.intercomService._transitionTask(task8, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task8, 'RUNNING', 'Running task 8', 'user');

    // Mock clock on directPrompts
    let mockTime = Date.now();
    server.directPrompts.now = () => mockTime;

    server.directPrompts.recordPrompt('claude', {
      text: 'Steering that goes nowhere',
      at: mockTime,
      source: 'claude_hook'
    });
    assert(task8.steeringSince === mockTime, 'Check 8: Steering starts at mockTime');

    // Advance 61s without seeing 'working'
    mockTime += 61000;
    server.directPrompts.onAgentState('claude', 'idle');
    assert(task8.steeringSince === undefined, 'Check 8: Idle for 60s with no working seen ends steering');
    server.intercomService._transitionTask(task8, 'COMPLETED', 'Finished check 8a', 'claude');

    // Test 30-min cap:
    const task8Cap = server.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: 'claude',
      instructions: 'Cap test task',
      requiresApproval: false
    });
    server.intercomService._transitionTask(task8Cap, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task8Cap, 'RUNNING', 'Running cap task', 'user');
    server.directPrompts.recordPrompt('claude', {
      text: 'Long steering prompt',
      at: mockTime,
      source: 'claude_hook'
    });
    assert(task8Cap.steeringSince === mockTime, 'Check 8: Long steering starts');

    // Advance 31 minutes
    mockTime += 31 * 60 * 1000;
    server.directPrompts._checkSteeringCaps();
    assert(task8Cap.steeringSince === undefined, 'Check 8: 30-min cap ends steering');
    const capLog = capturedLogs.find((l) => l.tag === 'DIRECT:STEERING_CAPPED');
    assert(!!capLog, 'Check 8: DIRECT:STEERING_CAPPED warning logged');
    server.intercomService._transitionTask(task8Cap, 'COMPLETED', 'Finished check 8b', 'claude');

    // Restore real clock
    server.directPrompts.now = () => Date.now();

    // ── Check 9: Track as task (AC8) ────────────────────────────────────────
    console.log('\n--- Check 9: Track as task (AC8) ---');
    // Ensure agent is idle (not busy)
    server.intercomService.getActiveTask = () => null;

    const row9 = server.directPrompts.recordPrompt('claude', {
      text: 'Please investigate the performance issue',
      at: Date.now(),
      source: 'claude_hook'
    });

    const res9 = await fetch(`http://127.0.0.1:${port}/api/direct-prompts/${row9.id}/track`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      }
    });
    assert(res9.status === 200, 'Check 9: POST /api/direct-prompts/:id/track returns 200');
    const data9 = await res9.json();
    assert(!!data9.task && data9.task.state === 'RUNNING', 'Check 9: Created task is in RUNNING state');
    assert(data9.task.trackedFromDirectPrompt === row9.id, 'Check 9: task.trackedFromDirectPrompt matches prompt ID');

    // Verify outbox notice enqueued
    const pendingDeliveries = server.store.pendingDeliveries();
    const notice = pendingDeliveries.find((d) => d.kind === 'tracked_task_notice' && d.correlationId === data9.task.correlationId);
    assert(!!notice && notice.message.includes(data9.task.correlationId), 'Check 9: Outbox has tracked_task_notice delivery');

    // Verify prompt row has tracked_task_id set
    const updatedRow9 = server.store.getDirectPrompt(row9.id);
    assert(updatedRow9.tracked_task_id === data9.task.correlationId, 'Check 9: Prompt row has tracked_task_id set');

    // Mutation (e) check: setDirectPromptTracked must fail if already set
    const overwriteAttempt = server.store.setDirectPromptTracked(row9.id, 'CORR_OVERWRITE_ATTEMPT');
    assert(overwriteAttempt === false, 'Check 9: setDirectPromptTracked on already tracked prompt returns false');
    assert(
      server.store.getDirectPrompt(row9.id).tracked_task_id === data9.task.correlationId,
      'Check 9: tracked_task_id is not overwritten when already set'
    );

    // Second POST -> alreadyTracked: true, task count unchanged
    const taskCountBefore = server.store.taskCount();
    const res9b = await fetch(`http://127.0.0.1:${port}/api/direct-prompts/${row9.id}/track`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      }
    });
    const data9b = await res9b.json();
    assert(data9b.alreadyTracked === true, 'Check 9: Second POST returns alreadyTracked: true');
    assert(server.store.taskCount() === taskCountBefore, 'Check 9: Task count unchanged on duplicate track');

    // Two concurrent POSTs -> exactly one task created
    const row9c = server.directPrompts.recordPrompt('claude', {
      text: 'Concurrent track candidate',
      at: Date.now(),
      source: 'claude_hook'
    });
    const [c1, c2] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/direct-prompts/${row9c.id}/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken }
      }),
      fetch(`http://127.0.0.1:${port}/api/direct-prompts/${row9c.id}/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken }
      })
    ]);
    const json1 = await c1.json();
    const json2 = await c2.json();
    const taskId1 = json1.task?.correlationId;
    const taskId2 = json2.task?.correlationId;
    assert(taskId1 === taskId2 && (json1.alreadyTracked || json2.alreadyTracked), 'Check 9: Concurrent POSTs create exactly one task');

    // A prompt that happened during a task -> 400 ERR_ALREADY_IN_TASK
    const rowInTask = server.store.addDirectPrompt({
      terminal_id: 'claude',
      agent: 'claude',
      ts: Date.now(),
      kind: 'prompt',
      text: 'Prompt in task',
      source: 'claude_hook',
      task_id: 'CORR_EXISTING_123'
    });
    const resInTask = await fetch(`http://127.0.0.1:${port}/api/direct-prompts/${rowInTask}/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken }
    });
    assert(resInTask.status === 400, 'Check 9: Prompt that happened during a task returns 400');

    // Agent busy -> 409 ERR_WORKER_BUSY
    const rowBusy = server.store.addDirectPrompt({
      terminal_id: 'claude',
      agent: 'claude',
      ts: Date.now(),
      kind: 'prompt',
      text: 'Prompt when busy',
      source: 'claude_hook'
    });
    server.intercomService.getActiveTask = (id) => (id === 'claude' ? { correlationId: 'BUSY_TASK' } : null);
    const resBusy = await fetch(`http://127.0.0.1:${port}/api/direct-prompts/${rowBusy}/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken }
    });
    assert(resBusy.status === 409, 'Check 9: When agent is busy, track returns 409');
    delete server.intercomService.getActiveTask;

    // 9 (Apollo): the tracked task is a normal task: the agent's report completes it (AC8)
    const claudePid = server.terminalManager.getStatus('claude')?.pid;
    const reg9 = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ agentId: 'claude', sessionId: 'mcp_claude_dp_9', pid: claudePid, cwd: tmpDir })
    });
    assert(reg9.ok, 'Check 9: claude bridge registered');
    const tracked9 = server.intercomService.getDelegation(data9.task.correlationId);
    assert(tracked9.state === 'RUNNING' && tracked9.stateHistory.some((h) => h.to === 'CLAIMED'),
      'Check 9: tracked task went through CLAIMED to RUNNING (same path as a claim)');
    server.intercomService.completeTask({
      agentId: 'claude', sessionId: 'mcp_claude_dp_9', correlationId: data9.task.correlationId, summary: 'Done tracked 9'
    });
    assert(server.intercomService.getDelegation(data9.task.correlationId).state === 'COMPLETED',
      'Check 9: the agent\'s report completes the tracked task');
    if (taskId1) {
      server.intercomService.completeTask({ agentId: 'claude', sessionId: 'mcp_claude_dp_9', correlationId: taskId1, summary: 'Done 9c' });
    }
    // A task that can't be created gives the prompt back (no row stuck pointing at nothing)
    const row9f = server.store.addDirectPrompt({
      terminal_id: 'nosuchterminal', agent: 'claude', ts: Date.now(), kind: 'prompt', text: 'orphan', chars: 6, source: 'claude_hook'
    });
    const origCreate = server.intercomService.createTrackedTask;
    server.intercomService.createTrackedTask = () => { const e = new Error('boom'); e.code = 'ERR_TEST'; throw e; };
    const res9f = await fetch(`http://127.0.0.1:${port}/api/direct-prompts/${row9f}/track`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken }
    });
    server.intercomService.createTrackedTask = origCreate;
    assert(res9f.status === 400 && server.store.getDirectPrompt(row9f).tracked_task_id === null,
      'Check 9: failed task creation leaves tracked_task_id empty', `status ${res9f.status}`);

    // ── Check 10: Retention (AC9) ───────────────────────────────────────────
    console.log('\n--- Check 10: Retention (AC9) ---');
    const now = Date.now();
    const id29 = server.store.addDirectPrompt({
      terminal_id: 'claude',
      agent: 'claude',
      ts: now - (29 * 86400000),
      kind: 'prompt',
      text: '29 days old text',
      chars: 16,
      source: 'claude_hook'
    });
    const id31 = server.store.addDirectPrompt({
      terminal_id: 'claude',
      agent: 'claude',
      ts: now - (31 * 86400000),
      kind: 'prompt',
      text: '31 days old text',
      chars: 16,
      source: 'claude_hook'
    });

    server.store.addEvent({
      correlationId: 'TASK_RETENTION_TEST',
      type: 'USER_DIRECT_PROMPT',
      actor: 'user',
      summary: '31 days old task event summary'
    });
    // Artificially update event timestamp to 31 days ago
    server.store.db.prepare("UPDATE task_events SET ts = ? WHERE correlation_id = 'TASK_RETENTION_TEST'").run(now - (31 * 86400000));

    // Prune with default 30 days
    server.directPrompts.prune();
    assert(server.store.getDirectPrompt(id29) !== null, 'Check 10: 29-day-old prompt is kept');
    assert(server.store.getDirectPrompt(id31) === null, 'Check 10: 31-day-old prompt is pruned');

    const redactedEvents = server.store.listEvents('TASK_RETENTION_TEST');
    assert(
      redactedEvents[0]?.summary.includes('text removed after 30 days'),
      'Check 10: 31-day-old USER_DIRECT_PROMPT task_event summary is redacted'
    );

    // Change setting to 0 -> text of existing rows becomes NULL
    await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ directPromptRetentionDays: 0 })
    });
    const blankedRow29 = server.store.getDirectPrompt(id29);
    assert(blankedRow29.text === null, 'Check 10: Setting retention to 0 blanks existing rows text');
    const task6Events = server.store.listEvents(task6.correlationId).filter((e) => e.type === 'USER_DIRECT_PROMPT');
    assert(task6Events.length > 0 && task6Events.every((e) => e.summary === '(text not kept)'),
      'Check 10 (Apollo): retention 0 also blanks existing task events', JSON.stringify(task6Events));
    const t6 = server.intercomService.getDelegation(task6.correlationId);
    const t6Hist = (t6.stateHistory || []).filter((h) => h.state === 'USER_DIRECT_PROMPT');
    assert(t6Hist.length > 0 && t6Hist.every((h) => h.reason === '(text not kept)'),
      'Check 10 (Apollo): retention 0 also blanks the task timeline (stateHistory)', JSON.stringify(t6Hist));
    assert(!server.store.loadTasks().some((t) => JSON.stringify(t).includes('Direct steering prompt for task 6')),
      'Check 10 (Apollo): the prompt text is gone from the stored task JSON');

    // New prompt with retention 0 stores text: null and chars: N
    const rowRet0 = server.directPrompts.recordPrompt('claude', {
      text: 'Secret text with retention 0',
      at: Date.now(),
      source: 'claude_hook'
    });
    assert(
      rowRet0.text === null && rowRet0.chars === 'Secret text with retention 0'.length,
      'Check 10: New prompt with retention 0 stores text: null and keeps char count'
    );

    // Reset retention to 30
    await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ directPromptRetentionDays: 30 })
    });

    // ── Check 11: Logs (AC10) ───────────────────────────────────────────────
    console.log('\n--- Check 11: Logs (AC10) ---');
    capturedLogs.length = 0;
    const secretPrompt = 'super_sensitive_api_key_or_password_xyz123';
    server.directPrompts.recordPrompt('claude', {
      text: secretPrompt,
      at: Date.now(),
      source: 'claude_hook'
    });

    const directPromptLog = capturedLogs.find((l) => l.tag === 'DIRECT:PROMPT');
    assert(!!directPromptLog, 'Check 11: DIRECT:PROMPT log tag appears');
    const loggedText = JSON.stringify(capturedLogs);
    assert(
      !loggedText.includes(secretPrompt),
      'Check 11: Server logs NEVER contain the prompt text'
    );

    // ── Check 12: Navigator tooltip (AC7) ───────────────────────────────────
    console.log('\n--- Check 12: Navigator tooltip (AC7) ---');
    server.directPrompts.recordPrompt('claude', {
      text: 'Navigator test prompt',
      at: Date.now(),
      source: 'claude_hook'
    });
    const snap12 = server.activity.compute('claude');
    assert(!!snap12.direct && snap12.direct.kind === 'prompt', 'Check 12: compute(id) includes direct: { at, kind }');

    // After dispatcher delivery (noteInjected newer than prompt)
    server.directPrompts.noteInjected('claude', 'Delivered message', Date.now() + 100);
    const snap12AfterDeliver = server.activity.compute('claude');
    assert(!snap12AfterDeliver.direct, 'Check 12: compute(id) drops direct after dispatcher delivery');

    // ── Check 13: List endpoint ─────────────────────────────────────────────
    console.log('\n--- Check 13: List endpoint ---');
    const res13 = await fetch(`http://127.0.0.1:${port}/api/direct-prompts?limit=5`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(res13.status === 200, 'Check 13: GET /api/direct-prompts returns 200');
    const data13 = await res13.json();
    assert(Array.isArray(data13.items) && data13.items.length <= 5, 'Check 13: Returns items array with limit 5');
    // Verify ascending order
    let isAsc = true;
    for (let i = 1; i < data13.items.length; i++) {
      if (data13.items[i].ts < data13.items[i - 1].ts) isAsc = false;
    }
    assert(isAsc, 'Check 13: Items are returned in ascending chronological order (newest last)');

    // ── Check 14: Body limit ────────────────────────────────────────────────
    console.log('\n--- Check 14: Body limit ---');
    // 16 384 characters of 'é' (2 bytes each in UTF-8 = 32 768 bytes)
    const prompt16k = 'é'.repeat(16384);
    const res14a = await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({
        agentId: 'claude',
        event: 'UserPromptSubmit',
        prompt: prompt16k
      })
    });
    assert(res14a.status === 200, 'Check 14: 16 384-char multi-byte prompt reaches server and returns 200');
    const stored14a = server.store.listDirectPrompts().find((r) => r.chars === 16384);
    assert(!!stored14a && stored14a.truncated === 0, 'Check 14: 16 384-char prompt stored with truncated 0');

    // 20 000 characters from hook -> truncated to 16 384 with truncated: 1
    const prompt20k = 'x'.repeat(20000);
    const res14b = await fetch(`http://127.0.0.1:${port}/api/agent-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({
        agentId: 'claude',
        event: 'UserPromptSubmit',
        prompt: prompt20k.slice(0, 16384),
        promptTruncated: true
      })
    });
    assert(res14b.status === 200, 'Check 14: Truncated prompt returns 200');
    const stored14b = server.store.listDirectPrompts().find((r) => r.chars === 16384 && r.truncated === 1);
    assert(!!stored14b, 'Check 14: 20 000-char prompt stored as 16 384 with truncated 1');

    // ── Check 15: Documentation check (AC11) ────────────────────────────────
    console.log('\n--- Check 15: Documentation check (AC11) ---');
    const privacyMd = fs.readFileSync(path.join(PROJECT_ROOT, 'PRIVACY.md'), 'utf8');
    const privacyHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'website', 'privacy.html'), 'utf8');

    assert(
      privacyMd.includes('direct_prompts') && privacyMd.includes('30 days'),
      'Check 15: PRIVACY.md mentions direct_prompts and 30-day retention'
    );
    assert(
      privacyHtml.includes('direct_prompts') && privacyHtml.includes('30 days'),
      'Check 15: website/privacy.html mentions direct_prompts and 30-day retention'
    );

    // ── Check 18 (Apollo): the time limit isn't consumed while steering (AC6) ──
    console.log('\n--- Check 18: Time limit not consumed while steering ---');
    server.intercomService.pauseClockWhileSteering = true;
    server.intercomService.taskTimeoutExtension = false;
    const task18 = server.intercomService.createDelegation({
      fromAgent: 'user', toAgent: 'gemini', instructions: 'Task for check 18', executionTimeoutMs: 1500, requiresApproval: false
    });
    server.intercomService._transitionTask(task18, 'CLAIMED', 'Claimed (test)', 'user');
    server.intercomService._transitionTask(task18, 'RUNNING', 'Running task 18', 'user');
    task18.startedAt = Date.now();
    server.directPrompts.recordPrompt('gemini', { text: 'Steer 18', at: Date.now(), source: 'gemini_chat' });
    // live finding: a short steered turn can fall between two 2.5 s ticks; the pause must start at once
    assert(task18.pauseReason === 'user_steering' && !!task18.humanWaitSince &&
      server.store.listEvents(task18.correlationId).some((e) => e.type === 'TASK_CLOCK_PAUSED'),
      'Check 18: the clock pauses at the prompt itself, before any tick');
    server.intercomService._checkLifecycleTimeouts();
    await sleep(2200); // longer than the whole budget
    server.intercomService._checkLifecycleTimeouts();
    assert(task18.state === 'RUNNING', 'Check 18: still RUNNING after the budget passed while steering', task18.state);
    server.directPrompts._endSteering(task18);
    assert(!task18.humanWaitSince && server.store.listEvents(task18.correlationId).some((e) => e.type === 'TASK_CLOCK_RESUMED'),
      'Check 18: the clock resumes when steering ends, before any tick');
    server.intercomService._checkLifecycleTimeouts();
    assert(task18.state === 'RUNNING', 'Check 18: still RUNNING right after steering ends (paused time not counted)', task18.state);
    await sleep(1700);
    server.intercomService._checkLifecycleTimeouts();
    assert(task18.state === 'TIMED_OUT', 'Check 18 (control): times out once the unpaused budget is used', task18.state);
    server.intercomService.taskTimeoutExtension = true;

    // ── Check 19 (Apollo): migration from a v3 database ───────────────────
    console.log('\n--- Check 19: Migration from schema v3 ---');
    const v3Path = path.join(tmpDir, 'v3.db');
    const v3 = new WorkStore({ dbPath: v3Path });
    v3.db.exec('DROP TABLE direct_prompts;');
    v3.db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
    v3.saveTasks([{ correlationId: 'CORR_V3_TASK', fromAgent: 'user', toAgent: 'gemini', state: 'COMPLETED', createdAt: 1, instructions: 'old task' }]);
    v3.close();
    const v4 = new WorkStore({ dbPath: v3Path });
    const hasTable = v4.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='direct_prompts'").get();
    const ver = v4.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    assert(!!hasTable, 'Check 19: direct_prompts created on an old database');
    assert(ver && ver.value === '4', 'Check 19: schema_version is 4', JSON.stringify(ver));
    assert(v4.loadTasks().some((t) => t.correlationId === 'CORR_V3_TASK' && t.instructions === 'old task'), 'Check 19: existing task intact');
    v4.close();

    // ── Check 20 (Apollo): direct prompts live in the work-store DB file ──
    // The uninstaller's "Delete app data" removes the folder holding data/orchedev.db
    // (src-tauri/installer/hooks.nsh); prompts must not be in any other file.
    console.log('\n--- Check 20: Stored only in the work-store DB ---');
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    const rawCount = raw.prepare('SELECT COUNT(*) AS n FROM direct_prompts').get().n;
    raw.close();
    assert(rawCount > 0 && rawCount === server.store.db.prepare('SELECT COUNT(*) AS n FROM direct_prompts').get().n,
      'Check 20: the rows are in the server\'s DB file', `raw ${rawCount}`);

    // ── Check 21 (Apollo): restart on the same DB (AC9) ───────────────────
    console.log('\n--- Check 21: Restart keeps direct prompts ---');
    if (wsState?.ws) { try { wsState.ws.close(); } catch (e) {} wsState = null; }
    const countBefore21 = server.store.listDirectPrompts({ limit: 1000 }).length;
    await server.shutdown();
    server = new WorkbenchServer({
      port: 0, cwd: tmpDir, homeDir: tmpDir, dbPath, usageScanning: false, prePrepare: false,
      cliOverrides: { claude: STUB_CLI, gemini: STUB_CLI }
    });
    const started21 = await server.start();
    const res21 = await fetch(`http://127.0.0.1:${started21.port}/api/direct-prompts?limit=500`, {
      headers: { 'X-Session-Token': started21.sessionToken }
    });
    const data21 = await res21.json();
    assert(data21.items.length === Math.min(500, countBefore21), 'Check 21: GET after restart returns the stored prompts', `${data21.items.length} vs ${countBefore21}`);
    assert(data21.items.every((r) => typeof r.name === 'string' && r.name.length > 0), 'Check 21: items carry the terminal name');
    assert(server.store.listEvents(task6.correlationId).some((e) => e.type === 'USER_DIRECT_PROMPT'),
      'Check 21: task timeline still has USER_DIRECT_PROMPT');
  } finally {
    logger.info = origInfo;
    logger.warn = origWarn;
    logger.debug = origDebug;

    if (wsState?.ws) {
      try { wsState.ws.close(); } catch (e) {}
    }
    if (server) {
      await server.shutdown();
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  BUG-044 Suite Complete: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error('Fatal error running test_direct_prompts.js:', err);
  process.exit(1);
});
